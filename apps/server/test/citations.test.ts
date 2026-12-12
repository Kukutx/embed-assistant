/**
 * Citation numbers across turns, against Postgres (TEST_DATABASE_URL; the schema is dropped and
 * recreated): an earlier answer's markers name the passages of its own search, so the model never
 * sees them in the history, where it could copy one that now names another passage. An answer is
 * stored and sent without markers that name none of its citations.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey, insertMessage } from "../src/db/store.js";
import { runEvalJob } from "../src/evals/evals.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { JobWorker } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest, SourcePassage } from "../src/models/types.js";
import { withoutCitationMarks } from "../src/runs/prompt.js";
import { HANDOFF_TOOL, SEARCH_TOOL } from "../src/runs/tools.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://comune.example";

/** Repeats its previous answer, as a model asked to go on often does, markers included. */
class Repeater implements ChatModel {
  readonly id = "repeater";
  readonly provider = "test";
  readonly model = "repeater";
  readonly seen: string[] = [];
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    const earlier = req.messages.filter((m) => m.role === "assistant" && typeof m.content === "string").at(-1);
    this.seen.push(JSON.stringify(req.messages));
    yield { type: "text", text: earlier ? String(earlier.content) : "Nothing to repeat." };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

/** Answers with a known marker and numbers no passage has. */
class Inventing implements ChatModel {
  readonly id = "inventing";
  readonly provider = "test";
  readonly model = "inventing";
  available() {
    return true;
  }
  async *stream(): AsyncIterable<ChatChunk> {
    yield { type: "text", text: INVENTED };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}
const INVENTED = "The registry office opens on Tuesday at 8 [1]. The tax office opens at 10 [1][7] ([9]).";
const KNOWN_ONLY = "The registry office opens on Tuesday at 8 [1]. The tax office opens at 10 [1].";

/** Writes a numbered sentence, then waits until the run is stopped. */
class Stalling implements ChatModel {
  readonly provider = "test";
  readonly model = "stalling";
  constructor(
    readonly id = "stalling",
    readonly text = "The registry office opens on Tuesday [1, 2] for ages [18, 65]",
  ) {}
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    yield { type: "text", text: this.text };
    await new Promise((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true }));
  }
}

/** Writes a numbered sentence, then fails. */
class Failing implements ChatModel {
  readonly id = "failing";
  readonly provider = "test";
  readonly model = "failing";
  readonly text = `You can book here [1]: ${BOOKING.slice(0, 80)}`;
  available() {
    return true;
  }
  async *stream(): AsyncIterable<ChatChunk> {
    yield { type: "text", text: this.text };
    await new Promise((r) => setTimeout(r, 300));
    throw new Error("provider broke");
  }
}
const BOOKING = "[Book an appointment at the registry office](https://comune.example/servizi/anagrafe/prenotazione-appuntamento?servizio=carta-identita&sede=centro)";
/** Ends with what the stream holds back for its numbers: a run of brackets, a link whose address is not closed, code not closed. */
const stopped = [
  new Stalling(),
  new Stalling("stalling-link", `You can book here [1]: ${BOOKING.slice(0, 80)}`),
  new Stalling("stalling-code", "To book, press `Enter [1]"),
];

/** Writes its pieces, each followed by a pause. */
class Paused implements ChatModel {
  readonly provider = "test";
  readonly model = "paused";
  constructor(
    readonly id: string,
    private readonly pieces: [string, number][],
  ) {}
  available() {
    return true;
  }
  async *stream(): AsyncIterable<ChatChunk> {
    for (const [text, pause] of this.pieces) {
      yield { type: "text", text };
      await new Promise((r) => setTimeout(r, pause));
    }
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}
const REFUSAL = "Non posso rispondere.";
/** A blocked term in two pieces, the first ending in the "[" it starts with (held back: a label may follow). */
const blockedInLabel = new Paused("blocked-in-label", [["Prova [Compet", 400], ["itorX](https://x.example) qui.", 0]]);
/** Ends with markers held back for what follows, then waits: the run is ended from outside meanwhile. */
const takenOver = new Stalling("taken-over", "La carta costa 22 euro [1, 2]");

/** Writes a text that ends inside a link, then calls the handoff tool; after the tool, nothing more. */
class HandsOver implements ChatModel {
  readonly provider = "test";
  readonly model = "hands-over";
  static readonly TEXT = ["Puoi chiedere qui [1] o vedi ", "[la scheda](https://comune.example/x"];
  constructor(readonly id: string) {}
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    if (req.messages.at(-1)!.role !== "tool" && req.tools?.some((t) => t.name === HANDOFF_TOOL)) {
      for (const text of HandsOver.TEXT) {
        yield { type: "text", text };
        await new Promise((r) => setTimeout(r, 30));
      }
      yield { type: "tool_call", call: { id: "h1", name: HANDOFF_TOOL, input: { reason: "wants a person" } } };
    }
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}
/** The handoff with the card the visitor confirms on (handoff.proposed), and without it (handoff.requested). */
const handsOver = [new HandsOver("hands-over-card"), new HandsOver("hands-over-direct")];

/**
 * Before a search, cites two passages of one page and ends inside a link; after it, answers citing them the other way
 * round: the stored answer is the text after the search, its numbers read on their own.
 */
class SearchesFirst implements ChatModel {
  readonly id = "searches-first";
  readonly provider = "test";
  readonly model = "searches-first";
  pair: [number, number] | null = null;
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    if (req.messages.at(-1)!.role === "tool") {
      const [a, b] = this.pair!;
      yield { type: "text", text: `It opens on Tuesday [${a}] and costs 22,21 euro [${b}], see [[${b}]](https://comune.example/anagrafe).` };
    } else {
      const s = req.sources.find((x) => req.sources.some((y) => y !== x && y.url === x.url));
      const o = req.sources.find((y) => y !== s && y.url === s?.url);
      this.pair = s && o ? [s.index, o.index] : null;
      const [a, b] = this.pair ?? [1, 2];
      yield { type: "text", text: `Looking [${b}] and [${a}] and [the page](https://comune.example/anagrafe` };
      yield { type: "tool_call", call: { id: "c1", name: SEARCH_TOOL, input: { query: "registry office Tuesday" } } };
    }
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

/** Cites every passage it gets, one sentence each, in their order, a few characters at a time (a marker in two pieces). */
class CitesAll implements ChatModel {
  readonly id = "cites-all";
  readonly provider = "test";
  readonly model = "cites-all";
  readonly seen: SourcePassage[][] = [];
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    this.seen.push(req.sources);
    for (const piece of req.sources.map((s) => `Fatto ${s.index} [${s.index}].`).join(" ").match(/[\s\S]{1,3}/gu) ?? []) yield { type: "text", text: piece };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

describe.skipIf(!DB)("citations across turns (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let tenantId: string;
  let adminKey: string;
  let assistantId: string;
  let widgetId: string;
  let inventingWidget: string;
  let stallingWidget: string;
  const ownWidgets: Record<string, string> = {};
  let inventingAssistant: string;
  const model = new Repeater();
  const citesAll = new CitesAll();
  const searchesFirst = new SearchesFirst();
  const EARLIER = "The office opens on Monday at 9 [2].";

  const req = (method: string, path: string, o: { token?: string; body?: unknown } = {}) =>
    app.request(path, {
      method,
      headers: {
        origin: ORIGIN,
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
  const json = async (res: Response | Promise<Response>, status: number) => {
    const r = await res;
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body: unknown, status: number) => json(req(method, `/v1/admin${path}`, { token: adminKey, body }), status);

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    models.register(model, ["repeater"]);
    models.register(new Inventing(), ["inventing"]);
    for (const m of [...stopped, new Failing(), searchesFirst, blockedInLabel, takenOver, ...handsOver]) models.register(m, [m.id]);
    models.register(citesAll, ["cites-all"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);
    tenantId = await createTenant(sql, "Citations");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    const src = await admin("POST", "/sources", { name: "Offices", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Registry office", content: "The registry office opens on Tuesday at 8." }, 200);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Tax office", content: "The tax office opens on Tuesday at 10." }, 200);
    const a = await admin("POST", "/assistants", { name: "Offices", modelAlias: "repeater", sourceIds: [src.id], followUps: false, queryRewrite: false }, 201);
    assistantId = a.id;
    widgetId = (await admin("POST", "/widgets", { assistantId, name: "Offices", allowedOrigins: [ORIGIN] }, 201)).widget.id;
    const own = { sourceIds: [src.id], followUps: false, queryRewrite: false, agenticSearch: false };
    inventingAssistant = (await admin("POST", "/assistants", { name: "Inventing", modelAlias: "inventing", ...own }, 201)).id;
    inventingWidget = (await admin("POST", "/widgets", { assistantId: inventingAssistant, name: "Inventing", allowedOrigins: [ORIGIN] }, 201)).widget.id;
    const stalling = (await admin("POST", "/assistants", { name: "Stalling", modelAlias: "stalling", ...own }, 201)).id;
    stallingWidget = (await admin("POST", "/widgets", { assistantId: stalling, name: "Stalling", allowedOrigins: [ORIGIN] }, 201)).widget.id;
    // One page in two documents, for the answer that searches first.
    const office = await admin("POST", "/sources", { name: "Registry office", type: "manual" }, 201);
    for (const [externalId, content] of [["hours", "The registry office opens on Tuesday at 8."], ["costs", "At the registry office the identity card costs 22,21 euro."]]) {
      await admin("PUT", `/sources/${office.id}/documents`, { externalId, title: "Registry office", url: "https://comune.example/anagrafe", content }, 200);
    }
    for (const m of [...stopped.slice(1), new Failing(), searchesFirst, blockedInLabel, takenOver]) {
      const agentic = m === searchesFirst;
      const id = (await admin("POST", "/assistants", { name: m.id, ...own, modelAlias: m.id, ...(agentic ? { sourceIds: [office.id], agenticSearch: true } : {}) }, 201)).id;
      if (m === blockedInLabel) await admin("PATCH", `/assistants/${id}`, { guardrails: { blockedTerms: ["CompetitorX"], refusalMessage: REFUSAL } }, 200);
      ownWidgets[m.id] = (await admin("POST", "/widgets", { assistantId: id, name: m.id, allowedOrigins: [ORIGIN] }, 201)).widget.id;
    }
    for (const m of handsOver) {
      const handoff = { enabled: true, message: "Un operatore ti risponderà al più presto.", url: "https://www.comune.example/contatti", label: null, confirm: m.id === "hands-over-card" };
      const id = (await admin("POST", "/assistants", { name: m.id, ...own, modelAlias: m.id, handoff }, 201)).id;
      ownWidgets[m.id] = (await admin("POST", "/widgets", { assistantId: id, name: m.id, allowedOrigins: [ORIGIN] }, 201)).widget.id;
    }
    await admin("POST", "/webhooks", { url: "https://hooks.example/answers", events: ["message.completed"] }, 201);
  });

  /** A new conversation of the widget, as a visitor. */
  const visitor = async (widget: string) => {
    const token = (await json(req("POST", "/v1/sessions", { body: { widgetId: widget, anonymousId: `citations-${widget}-abcdefghijklmnop` } }), 201)).token as string;
    const conv = (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
    return { token, conv };
  };
  const ask = async (v: { token: string; conv: string }, content: string) =>
    (await json(req("POST", `/v1/conversations/${v.conv}/runs`, { token: v.token, body: { content } }), 202)).run.id as string;
  /** Up to a minute: a loaded machine can be slow. */
  const ended = async (run: string) => {
    for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 30))) {
      const [r] = await sql<{ finished: boolean }[]>`SELECT finished_at IS NOT NULL AS finished FROM runs WHERE id = ${run}`;
      if (r?.finished) return;
    }
    throw new Error(`run ${run} did not end`);
  };

  /** What the widget kept of an answer that ended with `event`, without markers: its deltas, all sent before that event. */
  const kept = async (run: string, event: string) => {
    let events: { type: string; data: { text?: string } }[] = [];
    for (const end = Date.now() + 60_000; Date.now() < end && !events.some((e) => e.type === event); await new Promise((r) => setTimeout(r, 30))) {
      events = await sql<{ type: string; data: { text?: string } }[]>`SELECT type, data FROM run_events WHERE run_id = ${run} ORDER BY seq`;
    }
    const last = events.findIndex((e) => e.type === event);
    expect(last, event).toBeGreaterThan(-1);
    expect(events.slice(last).some((e) => e.type === "message.delta")).toBe(false);
    return withoutCitationMarks(events.filter((e) => e.type === "message.delta").map((e) => e.data.text!).join(""));
  };

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("keeps an earlier answer's markers out of a preview's next answer", async () => {
    const from = model.seen.length;
    const r = await admin("POST", "/assistants/preview", { assistantId, question: "And on Tuesday, when do the offices open?", history: [{ role: "user", content: "When does the office open?" }, { role: "assistant", content: EARLIER }] }, 200);
    expect(model.seen.slice(from).join("\n")).not.toContain("[2]");
    // Repeated without the marker: the second passage of this search is not cited for it.
    expect(r.answer).toBe("The office opens on Monday at 9.");
    expect(r.citations).toEqual([]);
  });

  it("keeps an earlier answer's markers out of a conversation's next answer", async () => {
    const token = (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "citations-visitor-abcdefghijklmnop" } }), 201)).token as string;
    const conv = (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
    await insertMessage(sql, { tenantId, conversationId: conv, role: "user", content: "When does the office open?", status: "complete" });
    await insertMessage(sql, { tenantId, conversationId: conv, role: "assistant", content: EARLIER, status: "complete" });
    const from = model.seen.length;
    const run = (await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content: "And on Tuesday, when do the offices open?" } }), 202)).run.id as string;
    let done: { message: { content: string; citations: unknown[] } } | undefined;
    for (const end = Date.now() + 8000; !done && Date.now() < end; ) {
      const [row] = await sql<{ data: typeof done }[]>`SELECT data FROM run_events WHERE run_id = ${run} AND type = 'message.completed' LIMIT 1`;
      done = row?.data;
      if (!done) await new Promise((r) => setTimeout(r, 30));
    }
    expect(model.seen.slice(from).join("\n")).not.toContain("[2]");
    expect(done?.message.content).toBe("The office opens on Monday at 9.");
    expect(done?.message.citations).toEqual([]);
  });

  it("stores and sends an answer without markers that name no citation", async () => {
    const v = await visitor(inventingWidget);
    const run = await ask(v, "When does the office open on Tuesday?");
    await ended(run);
    const [done] = await sql<{ data: { message: { content: string; citations: { index: number }[] } } }[]>`
      SELECT data FROM run_events WHERE run_id = ${run} AND type = 'message.completed'`;
    // The streamed text left them out already, as the model wrote them before the stream sent them.
    const streamed = await sql<{ data: { text: string } }[]>`SELECT data FROM run_events WHERE run_id = ${run} AND type = 'message.delta' ORDER BY seq`;
    expect(streamed.map((e) => e.data.text).join("")).toBe(KNOWN_ONLY);
    expect(done!.data.message.content).toBe(KNOWN_ONLY);
    expect(done!.data.message.citations.map((c) => c.index)).toEqual([1]);
    const [stored] = await sql<{ content: string }[]>`SELECT content FROM messages WHERE conversation_id = ${v.conv} AND role = 'assistant'`;
    expect(stored!.content).toBe(KNOWN_ONLY);
    const [hook] = await sql<{ body: string }[]>`
      SELECT payload->>'body' AS body FROM jobs WHERE type = 'deliver_webhook' AND payload->>'event' = 'message.completed'
        AND payload->>'body' LIKE ${`%${run}%`}`;
    expect(JSON.parse(hook!.body).data.answer.content).toBe(KNOWN_ONLY);
  }, 90_000);

  it("returns a preview's answer without markers that name no citation", async () => {
    const r = await admin("POST", "/assistants/preview", { assistantId: inventingAssistant, question: "When does the office open on Tuesday?" }, 200);
    expect(r.answer).toBe(KNOWN_ONLY);
    expect(r.citations.map((c: { index: number }) => c.index)).toEqual([1]);
  });

  it("stores a stopped answer without its markers, as it keeps no citation", async () => {
    const v = await visitor(stallingWidget);
    const run = await ask(v, "When does the office open on Tuesday?");
    for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 30))) {
      const [d] = await sql`SELECT 1 FROM run_events WHERE run_id = ${run} AND type = 'message.delta'`;
      if (d) break;
    }
    await json(req("POST", `/v1/runs/${run}/cancel`, { token: v.token }), 202);
    // The run ends before its message is stored; run.cancelled is written after both.
    for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 30))) {
      const [c] = await sql`SELECT 1 FROM run_events WHERE run_id = ${run} AND type = 'run.cancelled'`;
      if (c) break;
    }
    const [stored] = await sql<{ content: string; status: string; citations: unknown[] }[]>`
      SELECT content, status, citations FROM messages WHERE conversation_id = ${v.conv} AND role = 'assistant'`;
    // Its numbers go, loose ones included; brackets that name no source stay.
    expect(stored).toMatchObject({ content: "The registry office opens on Tuesday for ages [18, 65]", status: "cancelled", citations: [] });
    expect(await kept(run, "run.cancelled")).toBe(stored!.content);
  }, 150_000);

  for (const m of [...stopped.slice(1), new Failing()]) {
    it(`sends what it held back for its numbers before an answer ends ${m.id === "failing" ? "failed" : "stopped"}: the widget keeps the stored text, apart from markers (${m.id})`, async () => {
      const v = await visitor(ownWidgets[m.id]!);
      const run = await ask(v, "When does the office open on Tuesday?");
      for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 30))) {
        const [d] = await sql`SELECT 1 FROM run_events WHERE run_id = ${run} AND type = 'message.delta'`;
        if (d) break;
      }
      if (m.id !== "failing") await json(req("POST", `/v1/runs/${run}/cancel`, { token: v.token }), 202);
      const event = m.id === "failing" ? "run.failed" : "run.cancelled";
      // Stored before the run's last event.
      const shown = await kept(run, event);
      const [stored] = await sql<{ content: string; status: string }[]>`SELECT content, status FROM messages WHERE conversation_id = ${v.conv} AND role = 'assistant'`;
      expect(stored!.content).toBe(withoutCitationMarks(m.text));
      expect(shown).toBe(stored!.content);
    }, 150_000);
  }

  it("sends nothing of a blocked term that comes in two pieces, nor what was held back before it", async () => {
    const v = await visitor(ownWidgets[blockedInLabel.id]!);
    const run = await ask(v, "Quanto costa?");
    await ended(run);
    const events = await sql<{ type: string; data: { text?: string; message?: { content: string } } }[]>`SELECT type, data FROM run_events WHERE run_id = ${run} ORDER BY seq`;
    // "[Compet" waited for what follows it; then the term came, and the answer is the refusal.
    expect(events.filter((e) => e.type === "message.delta").map((e) => e.data.text)).toEqual(["Prova"]);
    expect(events.find((e) => e.type === "message.completed")?.data.message?.content).toBe(REFUSAL);
    const [stored] = await sql<{ content: string }[]>`SELECT content FROM messages WHERE conversation_id = ${v.conv} AND role = 'assistant'`;
    expect(stored!.content).toBe(REFUSAL);
  }, 90_000);

  it("sends nothing more, the text it held back neither, once the run was ended elsewhere", async () => {
    const v = await visitor(ownWidgets[takenOver.id]!);
    const run = await ask(v, "Quanto costa?");
    const types = async () => (await sql<{ type: string; data: { text?: string } }[]>`SELECT type, data FROM run_events WHERE run_id = ${run} ORDER BY seq`).map((e) => (e.type === "message.delta" ? `delta ${e.data.text}` : e.type));
    let before: string[] = [];
    for (const end = Date.now() + 60_000; Date.now() < end && !before.some((t) => t.startsWith("delta")); await new Promise((r) => setTimeout(r, 30))) before = await types();
    // The markers at its end wait for what follows them.
    expect(before.filter((t) => t.startsWith("delta"))).toEqual(["delta La carta costa 22 euro"]);
    // Another instance ended it (as when it marks a run lost): the heartbeat notices within 2 seconds and the run stops.
    await sql`UPDATE runs SET status = 'failed', finished_at = now(), error_code = 'executor_lost' WHERE id = ${run}`;
    for (const end = Date.now() + 60_000; Date.now() < end && s.executor.activeCount > 0; ) await new Promise((r) => setTimeout(r, 30));
    expect(s.executor.activeCount).toBe(0);
    expect(await types()).toEqual(before);
  }, 90_000);

  for (const m of handsOver) {
    const event = m.id === "hands-over-card" ? "handoff.proposed" : "handoff.requested";
    it(`sends a link left open before the handoff tool whole, before ${event}, as it is stored`, async () => {
      const v = await visitor(ownWidgets[m.id]!);
      const run = await ask(v, "When does the registry office open on Tuesday? I would also like to talk to a person.");
      await ended(run);
      const events = await sql<{ type: string; data: { text?: string; message?: { content: string } } }[]>`SELECT type, data FROM run_events WHERE run_id = ${run} ORDER BY seq`;
      const at = events.findIndex((e) => e.type === event);
      expect(at, JSON.stringify(events.map((e) => e.type))).toBeGreaterThan(-1);
      const stored = events.find((e) => e.type === "message.completed")?.data.message?.content;
      expect(withoutCitationMarks(stored ?? "")).toBe(withoutCitationMarks(HandsOver.TEXT.join("")));
      // Everything the step wrote went out before the tool ran: the open link too, with the numbers it is stored with.
      expect(events.slice(0, at).filter((e) => e.type === "message.delta").map((e) => e.data.text).join("")).toBe(stored);
      expect(events.slice(at).some((e) => e.type === "message.delta")).toBe(false);
    }, 90_000);
  }

  it("sends a step that ends inside a link whole before a search, and the answer after it with its own numbers", async () => {
    const v = await visitor(ownWidgets[searchesFirst.id]!);
    const run = await ask(v, "When does the registry office open on Tuesday, and what does the card cost?");
    await ended(run);
    const [a, b] = searchesFirst.pair ?? [];
    // The case is real only when two passages of one page came.
    expect(a && b).toBeTruthy();
    const [done] = await sql<{ data: { message: { content: string } } }[]>`SELECT data FROM run_events WHERE run_id = ${run} AND type = 'message.completed'`;
    expect(done!.data.message.content).toBe(`It opens on Tuesday [${a}] and costs 22,21 euro [${a}], see [[${a}]](https://comune.example/anagrafe).`);
    const deltas = await sql<{ data: { text: string } }[]>`SELECT data FROM run_events WHERE run_id = ${run} AND type = 'message.delta' ORDER BY seq`;
    const shown = deltas.map((d) => d.data.text).join("");
    expect(shown).toBe(`Looking [${b}] and [${b}] and [the page](https://comune.example/anagrafe\n\n${done!.data.message.content}`);
  }, 90_000);

  it("gives each page one citation in the chat, the stored answer and the preview, also a page of two sources", async () => {
    const pages = await admin("POST", "/sources", { name: "Pagine", type: "manual" }, 201);
    const api = await admin("POST", "/sources", { name: "Servizi (API)", type: "manual" }, 201);
    const page = "https://comune.example/servizi/carta-identita";
    const sections = ["## Come si richiede", "La carta d'identità elettronica si richiede all'anagrafe su appuntamento.", "## Costi", "La carta d'identità elettronica costa 22,21 euro."];
    const cardDoc = await admin("PUT", `/sources/${pages.id}/documents`, { title: "Carta d'identità elettronica", url: page, content: sections.join("\n\n") }, 200);
    await admin("PUT", `/sources/${pages.id}/documents`, { title: "SPID", url: "https://comune.example/servizi/spid", content: "Con SPID o con la carta d'identità elettronica si accede ai servizi online." }, 200);
    const apiDoc = await admin("PUT", `/sources/${api.id}/documents`, { title: "Carta d'identità elettronica (scheda)", url: "https://Comune.example/servizi/carta-identita/", content: "Scheda del servizio carta d'identità elettronica." }, 200);
    const own = { modelAlias: "cites-all", sourceIds: [pages.id, api.id], followUps: false, queryRewrite: false, agenticSearch: false };
    const assistant = (await admin("POST", "/assistants", { name: "Pagine", ...own }, 201)).id as string;
    const widget = (await admin("POST", "/widgets", { assistantId: assistant, name: "Pagine", allowedOrigins: [ORIGIN] }, 201)).widget.id as string;
    const question = "Carta d'identità elettronica: come si richiede e quanto costa?";
    /** What the answer must say for the passages the model got: each page under the number it has first. */
    const expected = (seen: SourcePassage[]) => {
      const key = (s: SourcePassage) => s.url!.toLowerCase().replace(/\/$/, "");
      const lead = new Map<string, number>();
      for (const s of seen) if (!lead.has(key(s))) lead.set(key(s), s.index);
      // The case is real only when one page came as several passages.
      expect(seen.length).toBeGreaterThan(lead.size);
      return { text: seen.map((s) => `Fatto ${s.index} [${lead.get(key(s))}].`).join(" "), indexes: [...lead.values()].sort((a, b) => a - b) };
    };

    const v = await visitor(widget);
    const from = citesAll.seen.length;
    const run = await ask(v, question);
    await ended(run);
    const want = expected(citesAll.seen[from]!);
    const [done] = await sql<{ data: { message: { content: string; citations: { index: number; url: string | null }[] } } }[]>`
      SELECT data FROM run_events WHERE run_id = ${run} AND type = 'message.completed'`;
    expect(done!.data.message.content).toBe(want.text);
    expect(done!.data.message.citations.map((c) => c.index)).toEqual(want.indexes);
    const [stored] = await sql<{ content: string; citations: { index: number }[] }[]>`SELECT content, citations FROM messages WHERE conversation_id = ${v.conv} AND role = 'assistant'`;
    expect(stored).toMatchObject({ content: want.text, citations: done!.data.message.citations });
    // While it streamed, the same numbers: each page under its first one, also with a marker sent in two pieces.
    const deltas = await sql<{ data: { text: string } }[]>`SELECT data FROM run_events WHERE run_id = ${run} AND type = 'message.delta' ORDER BY seq`;
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.map((d) => d.data.text).join("")).toBe(want.text);

    const r = await admin("POST", "/assistants/preview", { assistantId: assistant, question }, 200);
    const preview = expected(citesAll.seen.at(-1)!);
    expect(r.answer).toBe(preview.text);
    expect(r.citations.map((c: { index: number }) => c.index)).toEqual(preview.indexes);

    // An evaluation finds each section and each source the page's one citation stands for, as before the merge.
    const suite = await admin("POST", "/evals", { name: "Pagine", assistantId: assistant }, 201);
    await admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question, expectedSources: ["Come si richiede", "Costi", page, cardDoc.id, apiDoc.id] }, { question, expectedSources: ["Tributi"] }] }, 201);
    const evalRun = await admin("POST", `/evals/${suite.id}/runs`, {}, 202);
    const worker = new JobWorker(sql, s.log, { ingest_source: async () => {}, deliver_webhook: async () => {}, run_eval: (job) => runEvalJob({ sql, models: s.models, log: s.log }, job) });
    while (await worker.tick()) {}
    const result = await admin("GET", `/eval-runs/${evalRun.id}`, undefined, 200);
    expect(result).toMatchObject({ status: "completed", total: 2, passed: 1 });
    expect(result.results.map((x: { checks: { name: string; passed: boolean; detail: string | null }[] }) => x.checks.find((c) => c.name === "sources"))).toEqual([
      expect.objectContaining({ passed: true, detail: null }),
      expect.objectContaining({ passed: false, detail: "not cited: Tributi" }),
    ]);
    // It shows the citations as the visitor sees them: one per page.
    expect(result.results[0].citations.map((c: { index: number }) => c.index)).toEqual(expected(citesAll.seen.at(-1)!).indexes);
  }, 90_000);
});
