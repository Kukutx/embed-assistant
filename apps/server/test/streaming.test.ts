/**
 * Streaming answers across instances, against Postgres (TEST_DATABASE_URL; the schema is dropped
 * and recreated): events delivered in the notification, resume, cancel from another instance,
 * lost runs, run timings, compaction of text deltas, maintenance locks, and how many queries
 * one streamed answer costs.
 */
import { appendFileSync } from "node:fs";
import { pino } from "pino";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RunEvent } from "@m-ai-a/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import type { Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, getAssistant, insertAdminKey, insertMessage } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { fewAtATime } from "../src/insights/fewAtATime.js";
import { withMaintenanceLock } from "../src/lib/maintenance.js";
import { compactRunEvents } from "../src/lib/retention.js";
import { ModelRegistry } from "../src/models/registry.js";
import { ModelError, type ChatChunk, type ChatModel, type ChatRequest } from "../src/models/types.js";
import { answerOnce } from "../src/runs/answer.js";
import { RunEventBus, RunEventInbox, type RunAnnouncement } from "../src/runs/events.js";
import { noteFailover } from "../src/runs/timings.js";
import { closeDatabase, createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
/** The connection an instance announces run events on, in its trace of statements. */
const ANNOUNCER = -1;
const ORIGIN = "https://comune.example";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Measurements go to this file when set (vitest keeps the console output of passing tests to itself). */
const report = (line: string) => {
  if (process.env.MEASURE_OUT) appendFileSync(process.env.MEASURE_OUT, `${line}\n`);
};

/** Streams `chunks` pieces `gapMs` apart (the load test's stand-in model: 60 over about 1.2 s). */
class StreamModel implements ChatModel {
  readonly provider = "test";
  readonly model = "stream";
  constructor(
    readonly id: string,
    private readonly chunks: number,
    private readonly gapMs: number,
    private readonly piece = (i: number) => `parola${i} `,
  ) {}
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    for (let i = 0; i < this.chunks; i++) {
      if (req.signal.aborted) throw req.signal.reason;
      yield { type: "text", text: this.piece(i) };
      await sleep(this.gapMs);
    }
    yield { type: "usage", inputTokens: 10, outputTokens: this.chunks };
  }
}

/** Pieces with a pause after each. */
class ScriptModel implements ChatModel {
  readonly id = "script";
  readonly provider = "test";
  readonly model = "script";
  constructor(private readonly script: [string, number][]) {}
  available() {
    return true;
  }
  async *stream(): AsyncIterable<ChatChunk> {
    for (const [text, pause] of this.script) {
      yield { type: "text", text };
      await sleep(pause);
    }
  }
}

/** Fails before its first token: retryable (a server that is down) or not (a rejected request). */
class DownModel implements ChatModel {
  readonly provider = "test";
  readonly model = "down";
  constructor(
    readonly id: string,
    private readonly retryable: boolean,
  ) {}
  available() {
    return true;
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<ChatChunk> {
    throw new ModelError(this.retryable ? "connection refused" : "HTTP 400 bad request", this.retryable);
  }
}

interface Instance {
  sql: Sql;
  s: Services;
  app: ReturnType<typeof createApp>;
  /** Statements sent, and those that sent notifications. */
  queries: { n: number; notify: number; trace: [connection: number, query: string][] | null };
  logs: Record<string, any>[];
  /** Its announcing connection: its application_name, and how many were opened. */
  announcer: { name: string; opened: number };
}

type Ev = { seq: number; runId: string; type: string; data: Record<string, any>; ts: string };

describe.skipIf(!DB)("streaming (postgres)", () => {
  const instances: Instance[] = [];
  let adminKey: string;
  let widgetId: string;
  let assistantId: string;
  let tenantId: string;
  let A: Instance;
  let B: Instance;

  /**
   * One server instance with its own pool, like a replica; it counts its queries and keeps its log lines.
   * `serverAnnouncer`: the announcing connection createServices opens itself (not counted or traced).
   */
  async function instance(opts: { serverAnnouncer?: boolean } = {}): Promise<Instance> {
    const queries: Instance["queries"] = { n: 0, notify: 0, trace: null };
    const logs: Record<string, any>[] = [];
    const announcer = { name: `test-announcer-${instances.length}-${Date.now()}`, opened: 0 };
    const client = (max: number, tag?: number, name?: string) =>
      postgres(DB!, {
        max,
        onnotice: () => {},
        ...(name ? { connection: { application_name: name } } : {}),
        transform: { undefined: null },
        infer: true,
        debug: (connection: number, query: string) => {
          queries.n++;
          if (query.includes("pg_notify(")) queries.notify++;
          queries.trace?.push([tag ?? connection, query]);
        },
      }) as unknown as Sql;
    const sql = client(5);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } }, { onFailover: (from, err, helper) => noteFailover(from, err, helper ? "helper" : "answer") });
    models.register(new StreamModel("stream", 60, 20), ["stream", "flaky"]);
    models.register(new DownModel("down", true), ["flaky"]);
    models.register(new DownModel("rejects", false), ["broken"]);
    models.register(new StreamModel("slow", 400, 20), ["slow"]);
    models.register(new StreamModel("steady", 120, 20), ["steady"]);
    models.register(new StreamModel("long", 1, 0, () => "lungo ".repeat(1500)), ["long"]);
    models.register(new ScriptModel([["Prima ", 20], ["parte ", 600], ["e fine.", 0]]), ["script"]);
    const log = pino({ level: "info" }, { write: (line: string) => void logs.push(JSON.parse(line) as Record<string, any>) });
    // Its announcing connection is counted too, marked ANNOUNCER in the trace.
    const own = () => (announcer.opened++, client(1, ANNOUNCER, announcer.name));
    const s = createServices(cfg, { sql, log, models, ...(opts.serverAnnouncer ? {} : { announcer: own }) });
    await s.bus.listen();
    const inst = { sql, s, app: createApp(s), queries, logs, announcer };
    instances.push(inst);
    return inst;
  }

  const req = (i: Instance, method: string, path: string, opts: { token?: string; body?: unknown; origin?: string | null; headers?: Record<string, string> } = {}) =>
    i.app.request(path, {
      method,
      headers: {
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.origin === null ? {} : { origin: opts.origin ?? ORIGIN }),
        ...opts.headers,
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (i: Instance, method: string, path: string, body?: unknown, status?: number) => json(req(i, method, `/v1/admin${path}`, { token: adminKey, body, origin: null }), status);
  const useModel = (alias: string) => admin(A, "PATCH", `/assistants/${assistantId}`, { modelAlias: alias }, 200);
  const session = async (i: Instance, anonymousId: string) => (await json(req(i, "POST", "/v1/sessions", { body: { widgetId, anonymousId } }), 201)).token as string;
  const conversation = async (i: Instance, token: string) => (await json(req(i, "POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
  const ask = async (i: Instance, token: string, conv: string, content: string) => json(req(i, "POST", `/v1/conversations/${conv}/runs`, { token, body: { content } }), 202);
  const events = async (i: Instance, token: string, runId: string, lastEventId?: number): Promise<Ev[]> => {
    const res = await req(i, "GET", `/v1/runs/${runId}/events`, { token, headers: lastEventId ? { "last-event-id": String(lastEventId) } : {} });
    expect(res.status).toBe(200);
    return parseSse(await res.text());
  };
  const FINAL = ["run.completed", "run.failed", "run.cancelled"];
  /** Waits until the run has ended and its final event is stored (the run is stored as ended just before that event). */
  const settle = async (i: Instance, token: string, runId: string) => {
    for (let n = 0; n < 400; n++) {
      const run = await json(req(i, "GET", `/v1/runs/${runId}`, { token }));
      if (run.status !== "queued" && run.status !== "running" && FINAL.includes((await stored(runId)).at(-1)?.type ?? "")) return run as { status: string };
      await sleep(25);
    }
    throw new Error("run did not end");
  };
  const stored = (runId: string) =>
    A.sql<{ seq: number; type: string; data: Record<string, any> }[]>`SELECT seq, type, data FROM run_events WHERE run_id = ${runId} ORDER BY seq`;
  /** Seqs 1..n with no gap or repeat, one final event at the end. */
  const expectWellFormed = (evs: Ev[]) => {
    expect(evs.map((e) => e.seq)).toEqual(evs.map((_, i) => i + 1));
    expect(evs.filter((e) => FINAL.includes(e.type))).toHaveLength(1);
    expect(FINAL).toContain(evs.at(-1)?.type);
  };

  beforeAll(async () => {
    const setup = postgres(DB!, { max: 1, onnotice: () => {} });
    await setup.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(setup as unknown as Sql);
    await setup.end();
    A = await instance();
    B = await instance();
    tenantId = await createTenant(A.sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(A.sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    const src = await admin(A, "POST", "/sources", { name: "Servizi", type: "manual" }, 201);
    await admin(A, "PUT", `/sources/${src.id}/documents`, { title: "Carta d'identità", content: "# Carta d'identità\n\nLa carta d'identità elettronica si richiede all'ufficio anagrafe su appuntamento." }, 200);
    assistantId = (await admin(A, "POST", "/assistants", { name: "Sportello", sourceIds: [src.id], followUps: false, queryRewrite: false, modelAlias: "stream" }, 201)).id;
    widgetId = (await admin(A, "POST", "/widgets", { assistantId, name: "Portale", allowedOrigins: [ORIGIN] }, 201)).widget.id;
  });

  afterAll(async () => {
    // Every instance is shut down and its pool closed, also after one whose shutdown failed; the first failure is thrown.
    let failed: unknown = null;
    for (const i of instances) {
      try {
        await i.s.executor.shutdown(1000);
      } catch (err) {
        failed ??= err;
      } finally {
        // The bus has its own connection: close it too, then the pool.
        await i.s.bus.close().catch((err: unknown) => {
          failed ??= err;
        });
        await i.sql.end({ timeout: 5 });
      }
    }
    if (failed) throw failed;
  });

  it("costs one query per streamed piece of text, on the answering instance and on another", async () => {
    for (const [label, reader] of [["one instance", A], ["two instances", B]] as const) {
      const token = await session(A, `measure-visitor-${label.replace(" ", "-")}-abcdefgh`);
      const conv = await conversation(A, token);
      await sleep(50);
      const before = A.queries.n + B.queries.n;
      const r = await ask(A, token, conv, "Come richiedo la carta d'identità?");
      const evs = await events(reader, token, r.run.id);
      await sleep(100);
      const used = A.queries.n + B.queries.n - before;
      const deltas = evs.filter((e) => e.type === "message.delta").length;
      report(`${label}: ${used} queries per streamed answer; ${deltas} delta events; ${evs.length} events`);
      expectWellFormed(evs);
      // 60 model chunks over ~1.2 s arrive as a delta every ~150 ms or 400 characters.
      expect(deltas).toBeLessThanOrEqual(16);
      // Before: about 165 (one instance) and 131 (two). Each stream reads the table once to start.
      expect(used).toBeLessThan(60);
    }
  });

  it("streams a run executing on one instance from another, in order, and resumes there", async () => {
    const token = await session(A, "cross-visitor-abcdefghijkl");
    const conv = await conversation(A, token);
    const r = await ask(A, token, conv, "Come richiedo la carta d'identità?");
    const live = await events(B, token, r.run.id);
    expectWellFormed(live);
    expect(live.map((e) => e.type).filter((t) => t !== "message.delta")).toEqual(["run.started", "retrieval.completed", "message.started", "message.completed", "run.completed"]);
    const text = live.filter((e) => e.type === "message.delta").map((e) => e.data.text).join("");
    expect(text).toBe(live.find((e) => e.type === "message.completed")!.data.message.content);
    // Delivered live or read back, an event is the same, its time included.
    expect(await A.s.bus.since(r.run.id, 0)).toEqual(live);
    const resumed = await events(B, token, r.run.id, 3);
    expect(resumed).toEqual(live.slice(3));
    const viaQuery = parseSse(await (await req(A, "GET", `/v1/runs/${r.run.id}/events?after=${live.length - 1}`, { token })).text());
    expect(viaQuery).toEqual(live.slice(-1));
    // Resumed after the final event: the stream ends (after one check) instead of staying open.
    expect(await events(B, token, r.run.id, live.length)).toEqual([]);
  });

  it("cancels from the other instance", async () => {
    await useModel("slow");
    const token = await session(A, "cancel-visitor-abcdefghijk");
    const conv = await conversation(A, token);
    const r = await ask(A, token, conv, "Raccontami una storia lunga");
    const stream = events(B, token, r.run.id);
    await sleep(300);
    expect((await json(req(B, "POST", `/v1/runs/${r.run.id}/cancel`, { token }), 202)).status).toBe("cancelled");
    const evs = await stream;
    expectWellFormed(evs);
    expect(evs.at(-1)?.type).toBe("run.cancelled");
    expect(evs.some((e) => e.type === "message.delta")).toBe(true);
    expect((await settle(A, token, r.run.id)).status).toBe("cancelled");
    await sleep(100);
    expect(A.s.executor.activeCount).toBe(0);
  });

  it("reads an event too large for a notification from the table", async () => {
    await useModel("long");
    const token = await session(A, "long-visitor-abcdefghijklm");
    const conv = await conversation(A, token);
    const r = await ask(A, token, conv, "Una risposta lunga");
    const evs = await events(B, token, r.run.id);
    expectWellFormed(evs);
    // The space at the end waits for what follows it (a marker after it would take it along), so it comes last.
    expect(evs.filter((e) => e.type === "message.delta").map((e) => e.data.text)).toEqual(["lungo ".repeat(1500).trimEnd(), " "]);
  });

  it("sends the first words at once, and words that wait shortly after", async () => {
    await useModel("script");
    const token = await session(A, "first-token-visitor-abcdefg");
    const conv = await conversation(A, token);
    const r = await ask(A, token, conv, "Ciao");
    const evs = await events(A, token, r.run.id);
    const deltas = evs.filter((e) => e.type === "message.delta");
    // "parte " came 20 ms after "Prima ": not sent with it, nor held until the model went on 600 ms later. A space at
    // the end waits for what follows it (a marker after it would take it along).
    expect(deltas.map((e) => e.data.text)).toEqual(["Prima", " parte", " e fine."]);
    const at = (e: Ev) => Date.parse(e.ts);
    expect(at(deltas[1]!) - at(deltas[0]!)).toBeLessThan(400);
    expect(at(deltas[2]!) - at(deltas[1]!)).toBeGreaterThan(300);
  });

  it("sends text often in the answer's first second, then less often", async () => {
    await useModel("steady");
    const token = await session(A, "steady-visitor-abcdefghijk");
    const conv = await conversation(A, token);
    const r = await ask(A, token, conv, "Come richiedo la carta d'identità?");
    const evs = await events(A, token, r.run.id);
    expectWellFormed(evs);
    const at = evs.filter((e) => e.type === "message.delta").map((e) => Date.parse(e.ts));
    const gaps = at.slice(1).map((t, i) => ({ from: at[i]! - at[0]!, gap: t - at[i]! }));
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    const early = gaps.filter((g) => g.from < 800).map((g) => g.gap);
    const later = gaps.filter((g) => g.from > 1200).map((g) => g.gap);
    report(`steady answer: gaps in the first second ${early.join(",")} ms; later ${later.join(",")} ms`);
    expect(early.length).toBeGreaterThanOrEqual(3);
    expect(later.length).toBeGreaterThanOrEqual(3);
    // About 150 ms while the first lines come, about 250 ms after.
    expect(median(early)).toBeLessThan(200);
    expect(median(later)).toBeGreaterThanOrEqual(230);
  });

  it("announces the events stored while a notification is sent together, complete and in order on another instance", async () => {
    const token = await session(A, "batch-visitor-abcdefghijkl");
    const conv = await conversation(A, token);
    const runIds = Array.from({ length: 40 }, (_, k) => `run_batch_${Date.now()}_${k}`);
    for (const id of runIds) {
      await A.sql`
        INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, heartbeat_at)
        VALUES (${id}, ${tenantId}, ${conv}, ${widgetId}, 'msg_none', 'running', 'stream', 1, now())`;
    }
    const got = { a: new Map<string, RunAnnouncement[]>(), b: new Map<string, RunAnnouncement[]>() };
    const keep = (into: Map<string, RunAnnouncement[]>, x: RunAnnouncement) => into.set(x.runId, [...(into.get(x.runId) ?? []), x]);
    const offs = runIds.flatMap((id) => [A.s.bus.subscribe(id, (x) => keep(got.a, x)), B.s.bus.subscribe(id, (x) => keep(got.b, x))]);
    const PER_RUN = 5;
    const seqs = Array.from({ length: PER_RUN }, (_, i) => i + 1);
    const total = runIds.length * PER_RUN;
    try {
      const before = A.queries.notify;
      // Each run appends its events one after another, as its executor does; the runs at the same time.
      await Promise.all(
        runIds.map(async (id) => {
          for (const seq of seqs) await A.s.bus.append(id, seq, "message.delta", { messageId: "msg_x", text: `${id}:${seq} ` });
        }),
      );
      await A.s.bus.flush();
      const statements = A.queries.notify - before;
      report(`${total} events announced in ${statements} statements`);
      // One statement at a time sends notifications: the events stored meanwhile leave together in the next one.
      expect(statements).toBeLessThan(total / 2);
      for (let n = 0; n < 100 && [...got.b.values()].reduce((sum, x) => sum + x.length, 0) < total; n++) await sleep(30);
      for (const id of runIds) {
        expect(got.a.get(id)?.map((x) => x.seq)).toEqual(seqs);
        // On the other instance: every event once, in order, with its content.
        expect(got.b.get(id)?.map((x) => [x.seq, (x.event as unknown as Ev | null)?.data.text])).toEqual(seqs.map((s) => [s, `${id}:${s} `]));
      }
      expect(got.b.get(runIds[7]!)!.map((x) => x.event)).toEqual(await B.s.bus.since(runIds[7]!, 0));
    } finally {
      offs.forEach((off) => off());
      await A.sql`UPDATE runs SET status = 'failed', finished_at = now() WHERE id IN ${A.sql(runIds)}`;
    }
  });

  /** Runs to append events to by hand, in A's conversation of `visitor`. */
  const handRuns = async (visitor: string, prefix: string, n: number) => {
    const conv = await conversation(A, await session(A, visitor));
    const ids = Array.from({ length: n }, (_, k) => `run_${prefix}_${Date.now()}_${k}`);
    for (const id of ids) {
      await A.sql`
        INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, heartbeat_at)
        VALUES (${id}, ${tenantId}, ${conv}, ${widgetId}, 'msg_none', 'running', 'stream', 1, now())`;
    }
    return ids;
  };
  const endRuns = (ids: string[]) => A.sql`UPDATE runs SET status = 'failed', finished_at = now() WHERE id IN ${A.sql(ids)}`;

  it("announces on a connection of its own, so slow queries on the pool do not hold announcements back", async () => {
    const runIds = await handRuns("slow-pool-visitor-abcdefgh", "slowpool", 12);
    const PER_RUN = 10;
    const seqs = Array.from({ length: PER_RUN }, (_, i) => i + 1);
    const stored = new Map<string, number>();
    const received = new Map<string, number>();
    const got = new Map<string, number[]>();
    const offs = runIds.map((id) =>
      B.s.bus.subscribe(id, (x) => {
        got.set(id, [...(got.get(id) ?? []), x.seq ?? -1]);
        received.set(`${id}:${x.seq}`, Date.now());
      }),
    );
    // Meanwhile slow queries take 3 of the pool's 5 connections, again and again (a heavy report, say).
    let slowing = true;
    const slow = Array.from({ length: 3 }, async () => {
      while (slowing) await A.sql`SELECT pg_sleep(2)`;
    });
    await sleep(100);
    A.queries.trace = [];
    let trace: [number, string][] = [];
    try {
      await Promise.all(
        runIds.map(async (id) => {
          for (const seq of seqs) {
            await A.s.bus.append(id, seq, "message.delta", { messageId: "msg_x", text: `${seq} ` });
            stored.set(`${id}:${seq}`, Date.now());
            await sleep(40);
          }
        }),
      );
      await A.s.bus.flush();
      for (let n = 0; n < 100 && received.size < stored.size; n++) await sleep(30);
    } finally {
      trace = A.queries.trace ?? [];
      A.queries.trace = null;
      slowing = false;
      await Promise.all(slow);
      offs.forEach((off) => off());
      await endRuns(runIds);
    }
    for (const id of runIds) expect(got.get(id)).toEqual(seqs);
    // Each announcement reached the other instance soon after its event was stored, never a slow query later
    // (2 s); the bound leaves room for a busy machine, the trace below is the exact check.
    const delays = [...stored].map(([k, t]) => Math.max(0, received.get(k)! - t));
    report(`slow pool: ${delays.length} announcements, delay max ${Math.max(...delays)} ms`);
    expect(Math.max(...delays)).toBeLessThan(1000);
    // Every statement that notifies went over the announcing connection, and nothing else did.
    const notifies = trace.filter(([, q]) => q.includes("pg_notify("));
    expect(notifies.length).toBeGreaterThan(0);
    expect(notifies.filter(([c]) => c !== ANNOUNCER)).toEqual([]);
    expect(trace.filter(([c, q]) => c === ANNOUNCER && !q.includes("pg_notify("))).toEqual([]);
  });

  /** Another transaction holds a run's row: storing an event of that run waits until `release`. */
  const holdRow = async (runId: string) => {
    const blocker = postgres(DB!, { max: 1, onnotice: () => {} });
    let release = () => {};
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holding = blocker.begin(async (tx) => {
      await tx`SELECT id FROM runs WHERE id = ${runId} FOR UPDATE`;
      await new Promise<void>((r) => ((release = r), locked()));
    });
    await Promise.race([isLocked, holding]);
    return {
      release: () => release(),
      end: async () => {
        release();
        await holding.catch(() => {});
        await blocker.end({ timeout: 5 });
      },
    };
  };
  /** Waits up to `ms` until no connection named `name` is open on the database server; returns how many are. */
  const closedWithin = async (name: string, ms: number) => {
    let n = 0;
    for (const until = Date.now() + ms; Date.now() < until; await sleep(50)) {
      [{ n }] = await A.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = ${name}`;
      if (n === 0) break;
    }
    return n;
  };
  /** Waits up to `ms` for `n` announcements: soon after their commit, they are there. */
  const atLeast = async (got: RunAnnouncement[], n: number, ms: number) => {
    for (const until = Date.now() + ms; got.length < n && Date.now() < until; ) await sleep(10);
  };

  it("sends the announcements still waiting before the database closes, waiting for them up to a limit", async () => {
    const C = await instance();
    const [held, ...others] = await handRuns("closing-visitor-abcdefghij", "closing", 6);
    const all = [held!, ...others];
    const got: RunAnnouncement[] = [];
    const offs = all.map((id) => B.s.bus.subscribe(id, (x) => got.push(x)));
    const row = await holdRow(held!);
    try {
      // The statement that stores and announces the held run's event waits; the others are stored meanwhile.
      const first = C.s.bus.append(held!, 1, "run.started", { modelAlias: "stream" });
      await sleep(100);
      for (const id of others) await C.s.bus.append(id, 1, "run.started", { modelAlias: "stream" });
      // Waiting for them has a time limit, and says they are not all sent.
      const t0 = Date.now();
      expect(await C.s.bus.flush(150)).toBe(false);
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(got).toEqual([]);
      setTimeout(row.release, 1000);
      // As when the server stops: the database closes once they are sent, so nothing is left to send after it...
      await C.s.executor.shutdown(0);
      await closeDatabase(C.s);
      expect(await C.s.bus.flush(0)).toBe(true);
      // ...and the other instance has them at once, not only when the row is let go a second later.
      await atLeast(got, all.length, 300);
      expect(got.map((x) => x.runId).sort()).toEqual([...all].sort());
      expect(got.every((x) => x.event?.type === "run.started")).toBe(true);
      await first;
      // Its connection is closed too.
      expect(C.announcer.opened).toBe(1);
      expect(await closedWithin(C.announcer.name, 2000)).toBe(0);
    } finally {
      await row.end();
      offs.forEach((off) => off());
      await endRuns(all);
    }
  });

  it("when the database does not answer, gives up on the announcements after the limit and closes within 10 seconds", async () => {
    const D = await instance();
    const [held, ...others] = await handRuns("stuck-visitor-abcdefghijklm", "stuck", 6);
    const all = [held!, ...others];
    const got: RunAnnouncement[] = [];
    const offs = all.map((id) => B.s.bus.subscribe(id, (x) => got.push(x)));
    // The held run's row stays locked the whole time: its statement, on the announcing connection, never ends.
    const row = await holdRow(held!);
    try {
      const first = D.s.bus.append(held!, 1, "run.started", { modelAlias: "stream" });
      const failed = first.then(() => false, () => true);
      await sleep(100);
      for (const id of others) await D.s.bus.append(id, 1, "run.started", { modelAlias: "stream" });
      const t0 = Date.now();
      await D.s.executor.shutdown(0);
      await closeDatabase(D.s);
      const took = Date.now() - t0;
      report(`closing with the database stuck: ${took} ms`);
      // 5 seconds for the announcements, then the announcing connection is dropped at once, then the pool closes.
      expect(took).toBeGreaterThanOrEqual(4900);
      expect(took).toBeLessThan(8000);
      // The statement that waited is dropped; the announcements that waited behind it went through the pool
      // before it closed, without opening another announcing connection.
      expect(await failed).toBe(true);
      await atLeast(got, others.length, 1000);
      expect(got.map((x) => x.runId).sort()).toEqual([...others].sort());
      expect(D.announcer.opened).toBe(1);
      // Once the row is let go, the server ends that connection's session too.
      await row.end();
      expect(await closedWithin(D.announcer.name, 3000)).toBe(0);
    } finally {
      await row.end();
      offs.forEach((off) => off());
      await endRuns(all);
    }
  }, 30_000);

  it("the server announces on a connection of its own by default", async () => {
    const E = await instance({ serverAnnouncer: true });
    const [runId] = await handRuns("default-announcer-visitor-ab", "defaultann", 1);
    const got: RunAnnouncement[] = [];
    const off = B.s.bus.subscribe(runId!, (x) => got.push(x));
    E.queries.trace = [];
    try {
      // The second is stored while the first is announced, so through the pool.
      await Promise.all([
        E.s.bus.append(runId!, 1, "run.started", { modelAlias: "stream" }),
        E.s.bus.append(runId!, 2, "message.delta", { messageId: "msg_x", text: "ciao " }),
      ]);
      expect(await E.s.bus.flush()).toBe(true);
      await atLeast(got, 2, 1000);
      expect(got.map((x) => x.seq)).toEqual([1, 2]);
      // Stored through the pool, announced elsewhere: no statement on the pool notifies.
      expect(E.queries.trace.some(([, q]) => q.includes("INSERT INTO run_events"))).toBe(true);
      expect(E.queries.trace.filter(([, q]) => q.includes("pg_notify("))).toEqual([]);
    } finally {
      E.queries.trace = null;
      off();
      await endRuns([runId!]);
    }
  });

  it("without a connection of its own, sends the announcements still waiting before the pool ends", async () => {
    // Announcements on the pool: one issued once the pool is ending would be refused.
    const pool = postgres(DB!, { max: 4, onnotice: () => {}, transform: { undefined: null }, infer: true }) as unknown as Sql;
    const bus = new RunEventBus(pool);
    const [held, ...others] = await handRuns("closing-pool-visitor-abcdefg", "closingpool", 6);
    const all = [held!, ...others];
    const got: RunAnnouncement[] = [];
    const offs = all.map((id) => B.s.bus.subscribe(id, (x) => got.push(x)));
    const row = await holdRow(held!);
    try {
      const first = bus.append(held!, 1, "run.started", { modelAlias: "stream" });
      await sleep(100);
      for (const id of others) await bus.append(id, 1, "run.started", { modelAlias: "stream" });
      expect(await bus.flush(0)).toBe(false);
      setTimeout(row.release, 500);
      expect(await bus.close()).toBe(true);
      await pool.end({ timeout: 5 });
      await atLeast(got, all.length, 300);
      expect(got.map((x) => x.runId).sort()).toEqual([...all].sort());
      await first;
    } finally {
      await row.end();
      await pool.end({ timeout: 5 });
      offs.forEach((off) => off());
      await endRuns(all);
    }
  });

  it("streams answers given at the same time, on the answering instance and on another, complete and in order", async () => {
    await useModel("stream");
    const asked = await Promise.all(
      Array.from({ length: 8 }, async (_, k) => {
        const token = await session(A, `together-visitor-${k}-abcdefghij`);
        const conv = await conversation(A, token);
        const r = await ask(A, token, conv, "Come richiedo la carta d'identità?");
        return { token, runId: r.run.id as string, reader: k % 2 ? B : A };
      }),
    );
    const streams = await Promise.all(asked.map((x) => events(x.reader, x.token, x.runId)));
    for (const evs of streams) {
      expectWellFormed(evs);
      expect(evs.at(-1)?.type).toBe("run.completed");
      const text = evs.filter((e) => e.type === "message.delta").map((e) => e.data.text).join("");
      expect(text).toBe(evs.find((e) => e.type === "message.completed")!.data.message.content);
    }
  });

  it("delivers another instance's events with their content, and ignores its own echo", async () => {
    const token = await session(A, "bus-visitor-abcdefghijklmn");
    const conv = await conversation(A, token);
    const runId = `run_bus_${Date.now()}`;
    await A.sql`
      INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, heartbeat_at)
      VALUES (${runId}, ${tenantId}, ${conv}, ${widgetId}, 'msg_none', 'running', 'stream', 1, now())`;
    const got = { a: [] as RunAnnouncement[], b: [] as RunAnnouncement[] };
    const offA = A.s.bus.subscribe(runId, (x) => got.a.push(x));
    const offB = B.s.bus.subscribe(runId, (x) => got.b.push(x));
    try {
      await A.s.bus.append(runId, 1, "run.started", { modelAlias: "stream" });
      await A.s.bus.append(runId, 2, "message.delta", { messageId: "msg_x", text: "x".repeat(9000) });
      await sleep(300);
      // Once each on A (delivered when appended; its own notification ignored) and on B.
      expect(got.a.map((x) => [x.seq, x.event?.type])).toEqual([[1, "run.started"], [2, "message.delta"]]);
      expect(got.b.map((x) => [x.seq, x.event?.type ?? null])).toEqual([[1, "run.started"], [2, null]]);
      expect(got.b[0]!.event).toEqual((await B.s.bus.since(runId, 0))[0]);
      // Older instances notify with the bare run id: a cue to read the table.
      await A.sql`SELECT pg_notify('ga_run_events', ${runId})`;
      await sleep(200);
      expect(got.b.at(-1)).toEqual({ runId, seq: null, event: null });
      // Instances before 1.0.45 notify on ea_run_events (alias until 1.0.48); a copy marked n:1 came from a new instance and is not delivered twice.
      const old = { i: "old-instance", r: runId, s: 7, e: { seq: 7, runId, type: "message.delta", data: { messageId: "msg_x", text: "y" }, ts: new Date().toISOString() } };
      await A.sql`SELECT pg_notify('ea_run_events', ${JSON.stringify(old)})`; // alias until 1.0.48
      await A.sql`SELECT pg_notify('ea_run_events', ${JSON.stringify({ ...old, i: "new-instance", n: 1, s: 8 })})`; // alias until 1.0.48
      await sleep(200);
      expect(got.b.slice(-1).map((x) => [x.seq, x.event?.type])).toEqual([[7, "message.delta"]]);
      // Another writer appends after the last event.
      expect(await B.s.bus.appendNext(runId, "run.failed", { code: "executor_lost", message: "x" })).toBe(3);
    } finally {
      offA();
      offB();
      await A.sql`UPDATE runs SET status = 'failed', finished_at = now() WHERE id = ${runId}`;
    }
  });

  it("notifies instances before 1.0.45 on the old channels too (alias until 1.0.48)", async () => {
    const heard: { channel: string; payload: string }[] = [];
    const listener = postgres(DB!, { max: 1, onnotice: () => {} });
    try {
      for (const channel of ["ea_run_events", "ea_conversation_events"]) await listener.listen(channel, (payload) => heard.push({ channel, payload })); // alias until 1.0.48
      const token = await session(A, "old-channel-visitor-abcdefg");
      const conv = await conversation(A, token);
      const runId = `run_old_${Date.now()}`;
      await A.sql`
        INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, heartbeat_at)
        VALUES (${runId}, ${tenantId}, ${conv}, ${widgetId}, 'msg_none', 'failed', 'stream', 1, now())`;
      await A.s.bus.append(runId, 1, "run.started", { modelAlias: "stream" });
      let woke = false;
      const off = B.s.bus.onConversation(conv, () => (woke = true));
      await A.sql`SELECT pg_notify('ea_conversation_events', ${conv})`; // alias until 1.0.48
      await sleep(300);
      off();
      expect(woke).toBe(true);
      await A.s.bus.appendConversation(conv, "conversation.updated", { conversation: {} } as never);
      await sleep(300);
      const run = heard.find((h) => h.channel === "ea_run_events")!; // alias until 1.0.48
      expect(JSON.parse(run.payload)).toMatchObject({ n: 1, r: runId, s: 1, e: { type: "run.started" } });
      expect(heard.filter((h) => h.channel === "ea_conversation_events").map((h) => h.payload)).toContain(conv); // alias until 1.0.48
    } finally {
      await listener.end({ timeout: 1 });
    }
  });

  it("announces the events stored meanwhile on the old channel too, in order (alias until 1.0.48)", async () => {
    const heard: { s: number; n: unknown; text?: string }[] = [];
    const listener = postgres(DB!, { max: 1, onnotice: () => {} });
    const [runId] = await handRuns("old-batch-visitor-abcdefghij", "oldbatch", 1);
    try {
      await listener.listen("ea_run_events", (p) => { // alias until 1.0.48
        const m = JSON.parse(p) as { r: string; s: number; n: unknown; e: Ev | null };
        if (m.r === runId) heard.push({ s: m.s, n: m.n, text: m.e?.data.text });
      });
      // The first statement notifies; the next ones, one after another as an executor appends, are stored
      // while a statement that notifies is in flight (the second always), and announced together.
      const delta = (seq: number) => A.s.bus.append(runId!, seq, "message.delta", { messageId: "msg_x", text: `${seq} ` });
      const first = delta(1);
      for (const seq of [2, 3, 4]) await delta(seq);
      await first;
      expect(await A.s.bus.flush()).toBe(true);
      for (let n = 0; n < 30 && heard.length < 4; n++) await sleep(20);
      expect(heard).toEqual([1, 2, 3, 4].map((s) => ({ s, n: 1, text: `${s} ` })));
    } finally {
      await listener.end({ timeout: 1 });
      await endRuns([runId!]);
    }
  });

  it("ends a stream whose run ended without its final event, instead of letting the widget wait", async () => {
    await useModel("stream");
    const token = await session(A, "abandoned-visitor-abcdefgh");
    const conv = await conversation(A, token);
    const r = await ask(A, token, conv, "Come richiedo la carta d'identità?");
    await settle(A, token, r.run.id);
    // As if the executor died between storing the run's end and its final event.
    await A.sql`DELETE FROM run_events WHERE run_id = ${r.run.id} AND type = 'run.completed'`;
    await A.sql`UPDATE runs SET finished_at = now() - interval '30 seconds' WHERE id = ${r.run.id}`;
    const left = (await stored(r.run.id)).length;
    // Stored as completed: the answer did complete, so the stream ends it as completed.
    const done = await events(B, token, r.run.id);
    expect(done).toHaveLength(left + 1);
    expect(done.at(-1)).toMatchObject({ seq: left + 1, type: "run.completed", data: { usage: null } });
    // Not completed: the stream ends it as lost, in the question's language.
    await A.sql`UPDATE runs SET status = 'failed' WHERE id = ${r.run.id}`;
    const evs = await events(B, token, r.run.id);
    expect(evs).toHaveLength(left + 1);
    expect(evs.at(-1)).toMatchObject({ seq: left + 1, type: "run.failed", data: { code: "executor_lost" } });
    expect(evs.at(-1)!.data.message).toMatch(/interrott/);
    // Cut off by a pause of the widget (1.0.45): stopped for that reason, in the question's language.
    await A.sql`UPDATE runs SET status = 'cancelled', error_code = 'widget_paused' WHERE id = ${r.run.id}`;
    const paused = await events(B, token, r.run.id);
    expect(paused.at(-1)).toMatchObject({ seq: left + 1, type: "run.cancelled", data: { reason: "widget_paused" } });
    expect(paused.at(-1)!.data.message).toMatch(/sospeso/);
    // Stopped by the visitor: no reason.
    await A.sql`UPDATE runs SET error_code = 'cancelled' WHERE id = ${r.run.id}`;
    expect((await events(B, token, r.run.id)).at(-1)).toEqual(expect.objectContaining({ type: "run.cancelled", data: {} }));
  });

  it("stops a run that another instance marked lost, and writes nothing after it", async () => {
    await useModel("slow");
    const token = await session(A, "takeover-visitor-abcdefghi");
    const conv = await conversation(A, token);
    const r = await ask(A, token, conv, "Raccontami una storia lunga");
    await sleep(400);
    // B's reaper, as after a database stall that kept A's heartbeat out.
    expect(await B.s.executor.reapStale(0)).toBe(1);
    await sleep(2600);
    expect(A.s.executor.activeCount).toBe(0);
    const evs = await stored(r.run.id);
    expect(evs.map((e) => e.seq)).toEqual(evs.map((_, i) => i + 1));
    expect(evs.filter((e) => e.type.startsWith("run.") && e.type !== "run.started")).toHaveLength(1);
    expect(evs.at(-1)).toMatchObject({ type: "run.failed", data: { code: "executor_lost" } });
    const [run] = await A.sql<{ status: string; error_code: string }[]>`SELECT status, error_code FROM runs WHERE id = ${r.run.id}`;
    expect(run).toEqual({ status: "failed", error_code: "executor_lost" });
    await ended(r.run.id);
    expect(A.logs.find((l) => l.msg === "run ended" && l.runId === r.run.id)).toMatchObject({ status: "failed", code: "taken_over" });
  });

  it("marks runs lost after RUN_REAPER_STALE_MS, and closes cancelled runs whose executor died", async () => {
    const token = await session(A, "reaper-visitor-abcdefghijk");
    const conv = await conversation(A, token);
    const insert = (id: string, status: string, ago: number) => A.sql`
      INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, heartbeat_at)
      VALUES (${id}, ${tenantId}, ${conv}, ${widgetId}, 'msg_none', ${status}, 'stream', 1, now() - make_interval(secs => ${ago}))`;
    await insert("run_reap_lost", "running", 13);
    await insert("run_reap_alive", "running", 5);
    await insert("run_reap_cancelled", "cancelled", 20);
    expect(await A.s.executor.reapStale(12_000)).toBe(2);
    const rows = await A.sql<{ id: string; status: string; error_code: string | null; finished: boolean }[]>`
      SELECT id, status, error_code, finished_at IS NOT NULL AS finished FROM runs WHERE id LIKE 'run_reap_%' ORDER BY id`;
    expect(rows).toEqual([
      { id: "run_reap_alive", status: "running", error_code: null, finished: false },
      { id: "run_reap_cancelled", status: "cancelled", error_code: "cancelled", finished: true },
      { id: "run_reap_lost", status: "failed", error_code: "executor_lost", finished: true },
    ]);
    expect((await stored("run_reap_cancelled")).map((e) => e.type)).toEqual(["run.cancelled"]);
    expect((await stored("run_reap_lost")).map((e) => e.type)).toEqual(["run.failed"]);
    await A.sql`UPDATE runs SET status = 'completed', finished_at = now() WHERE id = 'run_reap_alive'`;
    // A visitor waits 12 to 17 seconds at most for an answer whose instance died (was 30 to 45).
    expect(A.s.cfg).toMatchObject({ RUN_REAPER_STALE_MS: 12_000, RUN_REAPER_INTERVAL_MS: 5_000 });
  });

  it("ends each lost run on its own, even when recording another one fails", async () => {
    const token = await session(A, "reaper-isolated-visitor-abc");
    const conv = await conversation(A, token);
    const ids = ["run_iso_1", "run_iso_2"];
    for (const id of ids) {
      const m = await insertMessage(A.sql, { tenantId, conversationId: conv, role: "assistant", content: "", status: "streaming" });
      await A.sql`
        INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, assistant_message_id, status, model_alias, assistant_version, heartbeat_at)
        VALUES (${id}, ${tenantId}, ${conv}, ${widgetId}, 'msg_none', ${m.id}, 'running', 'stream', 1, now() - interval '60 seconds')`;
    }
    const original = A.s.bus.appendNext.bind(A.s.bus);
    let failed = false;
    const spy = vi.spyOn(A.s.bus, "appendNext").mockImplementation(async (...args: Parameters<typeof original>) => {
      if (!failed) {
        failed = true;
        throw new Error("connection lost");
      }
      return original(...args);
    });
    try {
      expect(await A.s.executor.reapStale(12_000)).toBe(2);
    } finally {
      spy.mockRestore();
    }
    expect(await A.sql`SELECT run_id FROM run_events WHERE run_id IN ${A.sql(ids)} AND type = 'run.failed'`).toHaveLength(1);
    const messages = await A.sql<{ status: string }[]>`
      SELECT m.status FROM messages m JOIN runs r ON r.assistant_message_id = m.id WHERE r.id IN ${A.sql(ids)}`;
    expect(messages.map((m) => m.status)).toEqual(["failed", "failed"]);
  });

  /** Wait for the log line written when a run ends on A. */
  const ended = async (runId: string) => {
    for (let n = 0; n < 400; n++) {
      if (A.logs.some((l) => l.msg === "run ended" && l.runId === runId)) return;
      await sleep(25);
    }
    throw new Error("run did not end");
  };

  it("creates no answer message for a run marked lost before it started answering", async () => {
    await useModel("stream");
    const token = await session(A, "fence-visitor-abcdefghijkl");
    const conv = await conversation(A, token);
    const original = A.s.bus.append.bind(A.s.bus);
    let reaped = false;
    const spy = vi.spyOn(A.s.bus, "append").mockImplementation(async (...args: Parameters<typeof original>) => {
      await original(...args);
      // B's reaper ends the run right after its search, as after a database stall.
      if (args[2] === "retrieval.completed" && !reaped) {
        reaped = true;
        await B.s.executor.reapStale(0);
      }
    });
    let runId = "";
    try {
      runId = (await ask(A, token, conv, "Come richiedo la carta d'identità?")).run.id;
      await ended(runId);
    } finally {
      spy.mockRestore();
    }
    expect(reaped).toBe(true);
    expect(await A.sql`SELECT status FROM messages WHERE conversation_id = ${conv} AND role = 'assistant'`).toEqual([]);
    expect((await stored(runId)).map((e) => e.type)).toEqual(["run.started", "retrieval.completed", "run.failed"]);
    expect(A.logs.find((l) => l.msg === "run ended" && l.runId === runId)).toMatchObject({ code: "taken_over" });
  });

  it("still stores run.completed when its first append fails", async () => {
    await useModel("stream");
    const token = await session(A, "completed-retry-visitor-ab");
    const conv = await conversation(A, token);
    const original = A.s.bus.append.bind(A.s.bus);
    let failed = false;
    const spy = vi.spyOn(A.s.bus, "append").mockImplementation(async (...args: Parameters<typeof original>) => {
      if (args[2] === "run.completed" && !failed) {
        failed = true;
        throw new Error("connection lost");
      }
      return original(...args);
    });
    let runId = "";
    try {
      runId = (await ask(A, token, conv, "Come richiedo la carta d'identità?")).run.id;
      await ended(runId);
    } finally {
      spy.mockRestore();
    }
    expect(failed).toBe(true);
    const evs = await stored(runId);
    expect(evs.map((e) => e.seq)).toEqual(evs.map((_, i) => i + 1));
    expect(evs.filter((e) => e.type.startsWith("run.") && e.type !== "run.started").map((e) => e.type)).toEqual(["run.completed"]);
    expect(evs.at(-1)?.type).toBe("run.completed");
  });

  it("records where each run's time went, with failovers, and logs one line when it ends", async () => {
    await useModel("flaky");
    const token = await session(A, "timings-visitor-abcdefghij");
    const conv = await conversation(A, token);
    const res = await req(A, "POST", `/v1/conversations/${conv}/runs`, { token, body: { content: "Come richiedo la carta d'identità?" } });
    const requestId = res.headers.get("x-request-id");
    const r = await json(res, 202);
    expect((await settle(A, token, r.run.id)).status).toBe("completed");
    const traces = (await admin(A, "GET", `/conversations/${conv}/runs`, undefined, 200)).items;
    const timings = traces.at(-1).timings;
    expect(timings).toMatchObject({ failovers: [{ deployment: "down", error: "error" }], extractive: "none", rerankMs: null });
    for (const k of ["queueMs", "rewriteMs", "retrievalMs", "firstTokenMs", "totalMs"]) expect(timings[k]).toBeGreaterThanOrEqual(0);
    expect(timings.totalMs).toBeGreaterThanOrEqual(timings.firstTokenMs);
    // The line is written just after the run is stored as completed: wait for it.
    await ended(r.run.id);
    const line = A.logs.find((l) => l.msg === "run ended" && l.runId === r.run.id);
    expect(line).toMatchObject({ level: 30, requestId, tenantId, status: "completed", code: null, modelAlias: "flaky", model: "stream", timings });

    // A failure says why, with its code.
    await useModel("broken");
    const failed = await ask(A, token, conv, "Ancora?");
    expect((await settle(A, token, failed.run.id)).status).toBe("failed");
    await ended(failed.run.id);
    expect(A.logs.find((l) => l.msg === "run ended" && l.runId === failed.run.id)).toMatchObject({ level: 40, status: "failed", code: "model_error", error: "HTTP 400 bad request" });

    // The extractive mode, because no language model could answer.
    await useModel("standard");
    const quoted = await ask(A, token, conv, "Carta d'identità?");
    await settle(A, token, quoted.run.id);
    expect((await admin(A, "GET", `/conversations/${conv}/runs`, undefined, 200)).items.at(-1).timings.extractive).toBe("model");
  });

  it("answers in the extractive mode past the daily budget, says so once a day, and records why", async () => {
    await useModel("stream");
    await admin(A, "PATCH", `/widgets/${widgetId}`, { dailyTokenBudget: 1 }, 200);
    try {
      const token = await session(A, "budget-visitor-abcdefghijk");
      const conv = await conversation(A, token);
      for (const q of ["Carta d'identità?", "E per mio figlio?"]) {
        const r = await ask(A, token, conv, q);
        await settle(A, token, r.run.id);
      }
      const items = (await admin(A, "GET", `/conversations/${conv}/runs`, undefined, 200)).items;
      expect(items.map((t: { timings: { extractive: string } }) => t.timings.extractive)).toEqual(["budget", "budget"]);
      expect(A.logs.filter((l) => l.msg.startsWith("daily token budget used up") && l.widgetId === widgetId)).toHaveLength(1);
      expect(A.logs.filter((l) => l.msg.startsWith("daily token budget used up"))[0]).toMatchObject({ level: 40 });
    } finally {
      await admin(A, "PATCH", `/widgets/${widgetId}`, { dailyTokenBudget: null }, 200);
    }
  });

  it("deletes text deltas an hour after a run ends, keeping their count for the inspector", async () => {
    await useModel("stream");
    const token = await session(A, "compact-visitor-abcdefghij");
    const conv = await conversation(A, token);
    const old = await ask(A, token, conv, "Carta d'identità?");
    await settle(A, token, old.run.id);
    const recent = await ask(A, token, conv, "E il passaporto?");
    await settle(A, token, recent.run.id);
    const deltas = (await stored(old.run.id)).filter((e) => e.type === "message.delta").length;
    const others = (await stored(old.run.id)).length - deltas;
    expect(deltas).toBeGreaterThan(1);
    const before = (await admin(A, "GET", `/conversations/${conv}/runs`, undefined, 200)).items;
    await A.sql`UPDATE runs SET finished_at = now() - interval '2 hours' WHERE id = ${old.run.id}`;
    await A.sql`UPDATE runs SET finished_at = now() - interval '2 hours' WHERE delta_count IS NULL AND id <> ${recent.run.id}`;
    const all = await A.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM run_events e JOIN runs r ON r.id = e.run_id WHERE e.type = 'message.delta' AND r.id <> ${recent.run.id}`;
    expect(await compactRunEvents(A.sql)).toBe(all[0]!.n);
    expect(await stored(old.run.id)).toHaveLength(others);
    expect((await stored(recent.run.id)).some((e) => e.type === "message.delta")).toBe(true);
    const [row] = await A.sql<{ delta_count: number }[]>`SELECT delta_count FROM runs WHERE id = ${old.run.id}`;
    expect(row!.delta_count).toBe(deltas);
    const after = (await admin(A, "GET", `/conversations/${conv}/runs`, undefined, 200)).items;
    expect(after.map((t: { deltaCount: number }) => t.deltaCount)).toEqual(before.map((t: { deltaCount: number }) => t.deltaCount));
    // A second pass has nothing left to do.
    expect(await compactRunEvents(A.sql)).toBe(0);
  });

  it("runs a maintenance task on one instance at a time", async () => {
    let running = 0;
    let most = 0;
    const task = (name: string) => async () => {
      most = Math.max(most, ++running);
      await sleep(300);
      running--;
      return name;
    };
    const results = await Promise.all([withMaintenanceLock(A.sql, "test-task", task("a")), withMaintenanceLock(B.sql, "test-task", task("b"))]);
    expect(results.filter((x) => x === null)).toHaveLength(1);
    expect(most).toBe(1);
    // Another task, or the same one later, is not held up.
    expect(await withMaintenanceLock(B.sql, "other-task", task("c"))).toBe("c");
    expect(await withMaintenanceLock(B.sql, "test-task", task("d"))).toBe("d");
  });

  it("hands each piece of a one-off answer to onText, so a time limit can keep the answer so far", async () => {
    const deps = { sql: A.sql, models: A.s.models, log: A.s.log };
    const base = { tenantId, question: "Come richiedo la carta d'identità?", access: ["public"] };
    await useModel("stream");
    const pieces: string[] = [];
    const done = await answerOnce(deps, { ...base, assistant: (await getAssistant(A.sql, tenantId, assistantId))!, onText: (p) => pieces.push(p) });
    expect(pieces.join("").trim()).toBe(done.answer);
    expect(pieces.length).toBeGreaterThan(10);

    await useModel("slow");
    const partial: string[] = [];
    const stopped = answerOnce(deps, { ...base, assistant: (await getAssistant(A.sql, tenantId, assistantId))!, signal: AbortSignal.timeout(800), onText: (p) => partial.push(p) });
    await expect(stopped).rejects.toBeTruthy();
    expect(partial.join("")).toMatch(/^parola0 parola1 /);
  });

  it("serves the insights and the overview with the new indexes", async () => {
    const ins = await admin(A, "GET", "/insights?days=7", undefined, 200);
    expect(ins.questions).toBeGreaterThan(5);
    const ov = await admin(A, "GET", "/overview?days=7&tz=Europe/Rome", undefined, 200);
    expect(ov.current.questions).toBe(ins.questions);
    const idx = await A.sql<{ indexname: string }[]>`SELECT indexname FROM pg_indexes WHERE tablename IN ('messages', 'runs') ORDER BY indexname`;
    expect(idx.map((x) => x.indexname)).toEqual(expect.arrayContaining(["messages_feedback", "messages_tenant_created", "runs_uncompacted", "runs_unfinished"]));
  });
});

describe("a stream's inbox", () => {
  const ev = (seq: number, size = 1): RunEvent => ({ seq, runId: "run_1", type: "message.delta", data: { messageId: "m", text: "x".repeat(size) }, ts: "2026-12-01T00:00:00.000Z" }) as RunEvent;
  const got = (seq: number) => ({ runId: "run_1", seq, event: ev(seq) });

  it("sends delivered events in order and reads the table only to catch up", () => {
    const inbox = new RunEventInbox(0);
    inbox.add(got(1));
    inbox.add(got(2));
    expect(inbox.take().map((e) => e.seq)).toEqual([1, 2]);
    expect(inbox.needsRead).toBe(false);
    // A repeat is dropped.
    inbox.add(got(2));
    expect(inbox.take()).toEqual([]);
    expect(inbox.needsRead).toBe(false);
    // A gap (a lost notification): read, then send what was held after it.
    inbox.add(got(5));
    expect(inbox.take()).toEqual([]);
    expect(inbox.needsRead).toBe(true);
    expect(inbox.reading()).toBe(2);
    inbox.sent(3);
    inbox.sent(4);
    expect(inbox.take().map((e) => e.seq)).toEqual([5]);
    expect(inbox.needsRead).toBe(false);
  });

  it("reads the table for an event announced without its content, unless it was already sent", () => {
    const inbox = new RunEventInbox(3);
    inbox.add({ runId: "run_1", seq: 2, event: null });
    expect(inbox.needsRead).toBe(false);
    inbox.add({ runId: "run_1", seq: 4, event: null });
    expect(inbox.needsRead).toBe(true);
    inbox.reading();
    // An announcement during the read may not be in it: read again.
    inbox.add({ runId: "run_1", seq: null, event: null });
    inbox.sent(4);
    expect(inbox.needsRead).toBe(true);
    inbox.reading();
    expect(inbox.needsRead).toBe(false);
    // Events read from the table drop held copies.
    inbox.add(got(5));
    inbox.add(got(7));
    inbox.sent(6);
    inbox.sent(7);
    expect(inbox.take()).toEqual([]);
    expect(inbox.needsRead).toBe(false);
  });

  it("starts after Last-Event-ID", () => {
    const inbox = new RunEventInbox(10);
    inbox.add(got(10));
    inbox.add(got(11));
    expect(inbox.take().map((e) => e.seq)).toEqual([11]);
  });
});

describe("report queries", () => {
  it("run a few at a time, in order", async () => {
    let running = 0;
    let most = 0;
    const task = (v: number) => async () => {
      most = Math.max(most, ++running);
      await sleep(10 + (v % 3) * 5);
      running--;
      return v;
    };
    const out = await fewAtATime(2, [task(1), task(2), task(3), task(4), task(5)]);
    expect(out).toEqual([1, 2, 3, 4, 5]);
    expect(most).toBe(2);
    expect(await fewAtATime(2, [])).toEqual([]);
  });
});

function parseSse(text: string): Ev[] {
  return text
    .split("\n\n")
    .map((f) => f.split("\n").find((l) => l.startsWith("data: ")))
    .filter((l): l is string => !!l)
    .map((l) => JSON.parse(l.slice(6)) as Ev);
}
