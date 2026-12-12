/**
 * Fixes of the 1.0.42 QA pass against Postgres (TEST_DATABASE_URL; the schema is dropped and
 * recreated): races, rollback safety, stable error codes and the visitor-facing contracts.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ATTACHMENT_MAX_BYTES, DEFAULT_HANDOFF_MESSAGE } from "@m-ai-a/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { createLoginCode, createUser, redeemLoginCode } from "../src/auth/console.js";
import { loadConfig, type Config } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, getAssistant, insertAdminKey, insertMessage } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { messages as texts } from "../src/i18n/messages.js";
import { importAnswers } from "../src/knowledge/answers.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { ModelError, type ChatChunk, type ChatModel, type ChatRequest } from "../src/models/types.js";
import { answerOnce } from "../src/runs/answer.js";
import { noteFailover, noteHelperUsage } from "../src/runs/timings.js";
import { HANDOFF_TOOL } from "../src/runs/tools.js";
import { createServices } from "../src/services.js";
import { listTemplates } from "../src/templates/assistants.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://www.comune.example";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG_BYTES = Uint8Array.from(Buffer.from(PNG, "base64"));
const NUL = String.fromCharCode(0);
const LONE_SURROGATE = String.fromCharCode(0xd800);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isSuggestion = (req: ChatRequest) => (req.system ?? "").startsWith("You suggest follow-up questions");

/** Answers at once; follow-up suggestions take `suggestMs`. Every call reports 10 input and 20 output tokens. */
class TextModel implements ChatModel {
  readonly id = "rec";
  readonly provider = "test";
  readonly model = "rec";
  readonly vision = true;
  suggestMs = 0;
  /** Follow-up suggestion calls started. */
  suggestCalls = 0;
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    if (isSuggestion(req)) {
      this.suggestCalls++;
      for (let waited = 0; waited < this.suggestMs; waited += 50) {
        if (req.signal.aborted) throw req.signal.reason;
        await sleep(50);
      }
      yield { type: "text", text: "How long does it take?\nWhat does it cost?" };
    } else yield { type: "text", text: `Answer to: ${req.question.slice(0, 60)}` };
    yield { type: "usage", inputTokens: 10, outputTokens: 20 };
  }
  available() {
    return true;
  }
}

/** Fails before its first token, every time. */
class BrokenModel implements ChatModel {
  readonly id = "broken";
  readonly provider = "test";
  readonly model = "broken";
  available() {
    return true;
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<ChatChunk> {
    throw new ModelError("upstream 500", true, 500);
  }
}

/** Streams slowly until stopped. */
class SlowModel implements ChatModel {
  readonly id = "slow";
  readonly provider = "test";
  readonly model = "slow";
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    for (let i = 0; i < 400; i++) {
      if (req.signal.aborted) throw req.signal.reason;
      yield { type: "text", text: `part${i} ` };
      await sleep(20);
    }
  }
}

/** Asks for a person once, then answers; keeps the tool results it is given. */
class HandoffModel implements ChatModel {
  readonly id = "handing";
  readonly provider = "test";
  readonly model = "handing";
  readonly results: string[] = [];
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    const given = req.messages.flatMap((m) => (m.role === "tool" ? m.results.map((r) => r.content) : []));
    this.results.push(...given);
    if (!given.length && req.tools?.some((t) => t.name === HANDOFF_TOOL)) yield { type: "tool_call", call: { id: "call-1", name: HANDOFF_TOOL, input: {} } };
    else yield { type: "text", text: "Ok." };
  }
}

/**
 * Says `before` and asks for a person; then, as models often do, repeats the quoted confirmation
 * from the tool result (`repeat`) or writes nothing. Keeps the tool results it is given.
 */
class RepeatingHandoffModel implements ChatModel {
  readonly id = "repeating";
  readonly provider = "test";
  readonly model = "repeating";
  readonly results: string[] = [];
  before = "Ti metto in contatto con un operatore.";
  repeat = true;
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    const last = req.messages.at(-1)!;
    if (last.role === "tool") {
      const result = last.results[0]!.content;
      this.results.push(result);
      if (this.repeat) yield { type: "text", text: /"([^"]+)"/.exec(result)![1]! };
    } else if (req.tools?.some((t) => t.name === HANDOFF_TOOL)) {
      if (this.before) yield { type: "text", text: this.before };
      yield { type: "tool_call", call: { id: "call-r", name: HANDOFF_TOOL, input: { reason: "wants a person" } } };
    } else yield { type: "text", text: "?" };
  }
}

type Ev = { id: string | null; event: string; data: unknown };

/** SSE frames of a streaming response until `until` matches, the stream ends or the time runs out. */
async function readEvents(res: Response, until: (events: Ev[]) => boolean, ms = 5000): Promise<{ events: Ev[]; ended: boolean }> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  const events: Ev[] = [];
  let buf = "";
  let ended = false;
  const deadline = Date.now() + ms;
  try {
    while (Date.now() < deadline && !until(events)) {
      const r = await Promise.race([reader.read(), new Promise<null>((ok) => setTimeout(() => ok(null), deadline - Date.now()))]);
      if (!r) break;
      if (r.done) {
        ended = true;
        break;
      }
      buf += r.value;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const get = (f: string) => block.split("\n").find((l) => l.startsWith(`${f}:`))?.slice(f.length + 1).trim() ?? null;
        const data = get("data");
        events.push({ id: get("id"), event: get("event") ?? "", data: data ? JSON.parse(data) : null });
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return { events, ended };
}

describe.skipIf(!DB)("QA fixes (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let tenantId: string;
  let adminKey: string;
  let secondKey: string;
  const model = new TextModel();
  const handing = new HandoffModel();
  const repeating = new RepeatingHandoffModel();
  const cfg = () => s.cfg as Config & Record<string, unknown>;
  /** Console users by role: their session token and name. */
  const users: Record<string, { token: string; name: string }> = {};
  /** One widget per assistant setup. */
  const sites: Record<string, { assistantId: string; widgetId: string; secret: string }> = {};

  const req = (method: string, path: string, opts: { token?: string; body?: unknown; origin?: string | null; raw?: Uint8Array; type?: string; headers?: Record<string, string> } = {}) =>
    app.request(path, {
      method,
      headers: {
        ...(opts.origin === null ? {} : { origin: opts.origin ?? ORIGIN }),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.raw ? { "content-type": opts.type ?? "application/octet-stream" } : {}),
        ...opts.headers,
      },
      body: opts.raw ? opts.raw : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status?: number, token = adminKey) => json(req(method, `/v1/admin${path}`, { token, body, origin: null }), status);
  const session = async (site: string, anonymousId = `visitor-${Math.random().toString(36).slice(2)}-abcdefghijkl`) =>
    (await json(req("POST", "/v1/sessions", { body: { widgetId: sites[site]!.widgetId, anonymousId } }), 201)).token as string;
  const conversation = async (token: string) => (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
  /** A conversation in which the visitor wrote `question`. */
  const visitorConversation = async (site: string, question = "Where is my parcel?") => {
    const token = await session(site);
    const id = await conversation(token);
    await insertMessage(sql, { tenantId, conversationId: id, role: "user", content: question, status: "complete" });
    return { token, id };
  };
  /** A conversation waiting for a person. */
  const waiting = async () => {
    const c = await visitorConversation("main");
    await json(req("POST", `/v1/conversations/${c.id}/handoff`, { token: c.token, body: { reason: "test" } }), 200);
    return c;
  };
  const assign = (token: string, id: string, body: object) => req("POST", `/v1/admin/conversations/${id}/assign`, { token, body, origin: null });
  const reply = (token: string, id: string, body: object) => req("POST", `/v1/admin/conversations/${id}/reply`, { token, body, origin: null });
  const ask = async (token: string, conv: string, content: string) => (await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content } }), 202)).run.id as string;
  const runEvents = async (token: string, runId: string) => {
    const text = await (await req("GET", `/v1/runs/${runId}/events`, { token })).text();
    return text
      .split("\n\n")
      .map((f) => f.split("\n").find((l) => l.startsWith("data: ")))
      .filter((l): l is string => !!l)
      .map((l) => JSON.parse(l.slice(6)) as { type: string; data: Record<string, any> });
  };
  const settle = async (token: string, runId: string) => {
    for (let i = 0; i < 200; i++) {
      const run = await json(req("GET", `/v1/runs/${runId}`, { token }));
      if (run.status !== "queued" && run.status !== "running") return run;
      await sleep(25);
    }
    throw new Error("run did not end");
  };
  const messagesOf = async (token: string, conv: string) => (await json(req("GET", `/v1/conversations/${conv}/messages`, { token }), 200)).items as Record<string, any>[];
  const userToken = (site: string, claims: Record<string, unknown>) =>
    new SignJWT({ sub: "citizen-1", ...claims }).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode(sites[site]!.secret));

  beforeAll(async () => {
    sql = createSql(DB!, 8);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const c = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", DEFAULT_DAILY_TOKEN_BUDGET: "0" });
    const models = new ModelRegistry(
      { deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], shaky: ["extractive"], quotes: ["extractive"] } },
      { onHelperUsage: (d, i, o) => noteHelperUsage(d, i, o), onFailover: (from, err, helper) => noteFailover(from, err, helper ? "helper" : "answer") },
    );
    models.register(model, ["standard"]);
    models.register(new BrokenModel(), ["shaky"]);
    models.register(new SlowModel(), ["slow"]);
    models.register(handing, ["handing"]);
    models.register(repeating, ["repeating"]);
    s = createServices(c, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune");
    for (const [name, set] of [["test", (k: string) => (adminKey = k)], ["second", (k: string) => (secondKey = k)]] as const) {
      const k = generateAdminKey();
      await insertAdminKey(sql, tenantId, name, k.hash, k.prefix);
      set(k.key);
    }
    for (const role of ["admin", "editor", "analyst", "agent"] as const) {
      const name = `${role[0]!.toUpperCase()}${role.slice(1)} User`;
      const user = await createUser(sql, tenantId, { email: `${role}@comune.example`, name, role });
      users[role] = { token: (await redeemLoginCode(sql, await createLoginCode(sql, user!.id), 1, { ip: null, userAgent: null }))!.token, name };
    }
    const src = await admin("POST", "/sources", { name: "Servizi", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Carta d'identità", content: "# Carta d'identità\n\nLa carta d'identità si richiede all'anagrafe su appuntamento." }, 200);
    // Handed over without asking first (1.0.47 `confirm: false`), as the handoff tests here expect; asking first: handoffConfirm.test.ts.
    const handoff = { enabled: true, message: DEFAULT_HANDOFF_MESSAGE, url: null, label: null, confirm: false };
    const setups: Record<string, Record<string, unknown>> = {
      main: { modelAlias: "standard", followUps: true, redactPii: true },
      budget: { modelAlias: "standard", followUps: false },
      quotes: { modelAlias: "quotes", followUps: false },
      shaky: { modelAlias: "shaky", followUps: false },
      slow: { modelAlias: "slow", followUps: false },
      access: { modelAlias: "standard", followUps: false },
    };
    for (const [site, extra] of Object.entries(setups)) {
      const a = await admin("POST", "/assistants", { name: `Assistant ${site}`, sourceIds: [src.id], queryRewrite: false, handoff, ...extra }, 201);
      const w = await admin("POST", "/widgets", { assistantId: a.id, name: `Site ${site}`, allowedOrigins: [ORIGIN], features: { attachments: site === "main" } }, 201);
      sites[site] = { assistantId: a.id, widgetId: w.widget.id, secret: w.identitySecret };
    }
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  describe("inbox", () => {
    it("lets only one of two parallel take-overs win, with a reason for the other", async () => {
      for (let i = 0; i < 5; i++) {
        const c = await waiting();
        const [a, b] = await Promise.all([assign(adminKey, c.id, { displayName: "Desk A" }), assign(secondKey, c.id, { displayName: "Desk B" })]);
        expect([a.status, b.status].sort()).toEqual([200, 409]);
        const lost = await (a.status === 409 ? a : b).json();
        expect(lost.error.details).toMatchObject({ reason: "already_handled" });
      }
    });

    it("takes replies only from the one handling the conversation", async () => {
      const c = await waiting();
      await json(assign(adminKey, c.id, { displayName: "Desk A" }), 200);
      const other = await json(reply(secondKey, c.id, { content: "Hello", displayName: "Desk B" }), 409);
      expect(other.error.details).toEqual({ reason: "already_handled", assignee: "Desk A" });
      await json(reply(secondKey, c.id, { content: "Hello" }), 409);
      await json(reply(users.agent!.token, c.id, { content: "Hello" }), 409);
      expect((await json(reply(adminKey, c.id, { content: "Hello" }), 201)).author).toEqual({ type: "human", name: "Desk A" });
      // Handed back: the next reply takes it over again.
      await admin("POST", `/conversations/${c.id}/release`, { resolve: false }, 200);
      expect((await json(reply(secondKey, c.id, { content: "Me now", displayName: "Desk B" }), 201)).author.name).toBe("Desk B");
      expect(await admin("GET", `/conversations/${c.id}`)).toMatchObject({ mode: "human", assignee: { name: "Desk B" } });
    });

    it("never stores a reply after a hand-back it did not see", async () => {
      for (let i = 0; i < 5; i++) {
        const c = await waiting();
        await json(assign(adminKey, c.id, { displayName: "Desk A" }), 200);
        const [released, replied] = await Promise.all([
          json(req("POST", `/v1/admin/conversations/${c.id}/release`, { token: secondKey, body: { resolve: true }, origin: null }), 200),
          json(reply(adminKey, c.id, { content: "Late reply", displayName: "Desk A" }), 201),
        ]);
        const after = await admin("GET", `/conversations/${c.id}`);
        if (after.mode === "assistant") {
          // The hand-back came last: it saw the reply.
          expect(released.messageCount).toBe(2);
        } else {
          // The reply came last: it took the conversation over again.
          expect(after.assignee.name).toBe("Desk A");
          expect(replied.author.name).toBe("Desk A");
        }
      }
    });

    it("does not trust a key id kept by an older release after a downgrade", async () => {
      const c = await waiting();
      await json(assign(adminKey, c.id, { displayName: "Desk A" }), 200);
      // 1.0.41 hands it back, then the second key takes it over as Desk B: neither touches the key id.
      await sql`UPDATE conversations SET mode = 'assistant', assignee_id = NULL, assignee_name = NULL, assigned_at = NULL WHERE id = ${c.id}`;
      await sql`UPDATE conversations SET mode = 'human', assignee_name = 'Desk B', assigned_at = now() WHERE id = ${c.id}`;
      const mine = await admin("GET", "/conversations?handoff=active&assignee=me");
      expect(mine.items.map((x: { id: string }) => x.id)).not.toContain(c.id);
      expect((await json(reply(secondKey, c.id, { content: "Hello", displayName: "Desk B" }), 201)).author.name).toBe("Desk B");
      expect((await json(assign(adminKey, c.id, { displayName: "Desk A" }), 409)).error.details.reason).toBe("already_handled");
      await json(assign(secondKey, c.id, { displayName: "Desk B" }), 200);
    });

    it("exports who wrote each message", async () => {
      const c = await waiting();
      await insertMessage(sql, { tenantId, conversationId: c.id, role: "assistant", content: "An answer", status: "complete" });
      await json(assign(adminKey, c.id, { displayName: "Maria" }), 200);
      await json(reply(adminKey, c.id, { content: "Hi, Maria here" }), 201);
      const { subjectId } = await admin("GET", `/conversations/${c.id}`);
      const res = await req("GET", `/v1/admin/conversations/export?subjectId=${encodeURIComponent(subjectId)}`, { token: adminKey, origin: null });
      const line = JSON.parse((await res.text()).trim());
      expect(line.messages.map((m: { role: string; author: unknown }) => [m.role, m.author])).toEqual([
        ["user", null],
        ["assistant", null],
        ["assistant", { type: "human", name: "Maria" }],
      ]);
    });

    it("counts the wait from the last hand-back, and from a new request after it", async () => {
      const c = await waiting();
      const get = () => admin("GET", `/conversations/${c.id}`);
      const first = await get();
      expect(first).toMatchObject({ handoffReleasedAt: null, waitingSince: first.handoffRequestedAt });
      await json(assign(adminKey, c.id, { displayName: "Desk A" }), 200);
      expect((await get()).waitingSince).toBeNull();
      // Asked an hour ago, handed back now without closing: it waits from the hand-back.
      await sql`UPDATE conversations SET handoff_at = now() - interval '1 hour' WHERE id = ${c.id}`;
      const released = await admin("POST", `/conversations/${c.id}/release`, { resolve: false }, 200);
      expect(released.handoffReleasedAt).not.toBeNull();
      expect(released.waitingSince).toBe(released.handoffReleasedAt);
      expect(Date.parse(released.waitingSince) - Date.parse(released.handoffRequestedAt)).toBeGreaterThan(50 * 60_000);
      expect((await admin("GET", "/conversations?handoff=waiting&limit=200")).items.find((x: { id: string }) => x.id === c.id).waitingSince).toBe(released.handoffReleasedAt);
      // Resolved: nobody waits.
      expect((await admin("POST", `/conversations/${c.id}/release`, { resolve: true }, 200)).waitingSince).toBeNull();

      // Asked again five minutes after the last request: a new request, waiting from now.
      await sql`UPDATE conversations SET handoff_at = now() - interval '5 minutes' WHERE id = ${c.id}`;
      const before = Date.now();
      await json(req("POST", `/v1/conversations/${c.id}/handoff`, { token: c.token, body: { reason: "test" } }), 200);
      const again = await get();
      expect(again).toMatchObject({ handoffReleasedAt: null, handoffResolvedAt: null, waitingSince: again.handoffRequestedAt });
      expect(Date.parse(again.handoffRequestedAt)).toBeGreaterThan(before - 60_000);
    });

    it("lists the longest waiting first across pages, from the last hand-back", async () => {
      const ids: string[] = [];
      for (const ago of [30, 90, 60]) {
        const c = await waiting();
        await sql`UPDATE conversations SET handoff_at = now() - ${`${ago} minutes`}::interval WHERE id = ${c.id}`;
        ids.push(c.id);
      }
      // The oldest request was handed back a minute ago: it waits from then.
      await sql`UPDATE conversations SET handoff_released_at = now() - interval '1 minute' WHERE id = ${ids[1]!}`;
      const all = (await admin("GET", "/conversations?handoff=waiting&limit=200")).items as { id: string }[];
      const listed: { id: string; waitingSince: string }[] = [];
      let cursor: string | null = null;
      do {
        const page: { items: { id: string; waitingSince: string }[]; nextCursor: string | null } = await admin(
          "GET",
          `/conversations?handoff=waiting&sort=waiting_oldest&limit=2${cursor ? `&cursor=${cursor}` : ""}`,
          undefined,
          200,
        );
        listed.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      expect(listed.map((x) => x.id).sort()).toEqual(all.map((x) => x.id).sort());
      const times = listed.map((x) => Date.parse(x.waitingSince));
      expect(times).toEqual([...times].sort((a, b) => a - b));
      expect(listed.map((x) => x.id).filter((id) => ids.includes(id))).toEqual([ids[2], ids[0], ids[1]]);
      // Only for the waiting list.
      const bad = await admin("GET", "/conversations?sort=waiting_oldest", undefined, 400);
      expect(bad.error.details).toEqual([expect.objectContaining({ path: "sort", reason: "sort_needs_waiting" })]);
    });

    it("treats one API key as one handler, whatever name it shows", async () => {
      const handoff = (agentName: string | null) => ({ enabled: true, message: DEFAULT_HANDOFF_MESSAGE, url: null, label: null, agentName });
      const a = await admin("POST", "/assistants", { name: "Bridge", handoff: handoff("Support") }, 201);
      const w = await admin("POST", "/widgets", { assistantId: a.id, name: "Bridge", allowedOrigins: [ORIGIN] }, 201);
      sites.bridge = { assistantId: a.id, widgetId: w.widget.id, secret: w.identitySecret };
      const c = await visitorConversation("bridge");
      expect((await json(assign(adminKey, c.id, {}), 200)).assignee.name).toBe("Support");
      // The team name changes: the same key keeps its conversation and its name.
      await admin("PATCH", `/assistants/${a.id}`, { handoff: handoff("Customer care") }, 200);
      expect((await json(assign(adminKey, c.id, {}), 200)).assignee.name).toBe("Support");
      expect((await json(reply(adminKey, c.id, { content: "Hello" }), 201)).author).toEqual({ type: "human", name: "Support" });
      // A helpdesk bridge answering for another person: same handler, new name.
      expect((await json(reply(adminKey, c.id, { content: "Luca here", displayName: "Luca" }), 201)).author.name).toBe("Luca");
      expect((await admin("GET", `/conversations/${c.id}`)).assignee.name).toBe("Luca");
      expect((await json(assign(adminKey, c.id, { displayName: "Maria" }), 200)).assignee.name).toBe("Maria");
      // Another key is still someone else.
      expect((await json(reply(secondKey, c.id, { content: "Me?", displayName: "Maria" }), 409)).error.details.reason).toBe("already_handled");
    });

    it("refuses the waiting order with another filter", async () => {
      const bad = await admin("GET", "/conversations?sort=waiting_oldest&handoff=active", undefined, 400);
      expect(bad.error.details).toEqual([expect.objectContaining({ path: "sort", reason: "sort_needs_waiting" })]);
    });
  });

  it("keeps both of two settings saved at the same time", async () => {
    for (let i = 0; i < 5; i++) {
      await Promise.all([
        admin("PATCH", "/settings", { retentionDays: 30 + i }, 200),
        admin("PATCH", "/settings", { brand: { name: `Org ${i}` } }, 200),
        admin("PATCH", "/settings", { brand: { accentColor: "#1a5fb4" } }, 200),
      ]);
      const now = await admin("GET", "/settings");
      expect(now).toMatchObject({ retentionDays: 30 + i, brand: { name: `Org ${i}`, accentColor: "#1a5fb4" } });
    }
    await admin("PATCH", "/settings", { retentionDays: null, brand: { name: null, accentColor: null } }, 200);
  });

  it("refuses text no database can store, wherever it comes from", async () => {
    const token = await session("main");
    const conv = await conversation(token);
    for (const content of [`a${NUL}b`, `a${LONE_SURROGATE}b`]) {
      const r = await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content } }), 400);
      expect(r.error.details).toEqual([expect.objectContaining({ path: "content", reason: "text_unstorable" })]);
    }
    expect((await admin("GET", "/audit-log?cursor=%00", undefined, 400)).error.details[0]).toMatchObject({ path: "cursor", reason: "text_unstorable" });
    expect((await admin("GET", "/assistants/ast%00x", undefined, 400)).error.details[0]).toMatchObject({ path: "id", reason: "text_unstorable" });
  });

  it("refuses a time zone the database does not know, or a UTC offset, with a reason", async () => {
    for (const tz of ["US/Pacific-New", `UTC${String.fromCharCode(0x2212)}05:00`, "+02:00"]) {
      const r = await admin("GET", `/overview?days=7&tz=${encodeURIComponent(tz)}`, undefined, 400);
      expect(r.error.details[0]).toMatchObject({ path: "tz", reason: "time_zone" });
    }
    await admin("GET", "/overview?days=7&tz=Europe/Rome", undefined, 200);
  });

  it("ends an open event stream once the widget is for signed-in users only", async () => {
    const c = await visitorConversation("access");
    const stream = await req("GET", `/v1/conversations/${c.id}/events`, { token: c.token });
    expect(stream.status).toBe(200);
    await admin("PATCH", `/widgets/${sites.access!.widgetId}`, { access: "signed-in" }, 200);
    // An event for the stream: it checks the visitor may still see it, and ends instead.
    await json(assign(adminKey, c.id, {}), 200);
    const { events, ended } = await readEvents(stream, (e) => e.some((x) => x.event === "conversation.updated"), 4000);
    expect(events.filter((x) => x.event)).toEqual([]);
    expect(ended).toBe(true);
    // Reconnecting says why.
    expect((await json(req("GET", `/v1/conversations/${c.id}/events`, { token: c.token }), 403)).error.code).toBe("sign_in_required");
    await admin("PATCH", `/widgets/${sites.access!.widgetId}`, { access: "everyone" }, 200);
  });

  it("serves the sign-in brand with a weak ETag, its logo by address, and only for the one active organization", async () => {
    const empty = await app.request("/auth/brand");
    expect((await empty.json()).logoUrl).toBeNull();
    expect((await app.request("/auth/brand/logo")).status).toBe(404);

    await admin("PATCH", "/settings", { brand: { logo: `data:image/png;base64,${PNG}` } }, 200);
    const r = await app.request("/auth/brand");
    const brand = await r.json();
    const etag = r.headers.get("etag")!;
    expect(etag.startsWith('W/"')).toBe(true);
    // Both forms of the validator match.
    expect((await app.request("/auth/brand", { headers: { "if-none-match": etag } })).status).toBe(304);
    expect((await app.request("/auth/brand", { headers: { "if-none-match": etag.slice(2) } })).status).toBe(304);
    expect(brand.logoUrl.startsWith("/auth/brand/logo?v=")).toBe(true);
    const logo = await app.request(brand.logoUrl);
    expect(logo.status).toBe(200);
    expect(logo.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await logo.arrayBuffer()).equals(Buffer.from(PNG_BYTES))).toBe(true);
    expect((await app.request(brand.logoUrl, { headers: { "if-none-match": logo.headers.get("etag")! } })).status).toBe(304);

    // A suspended organization does not count; a second active one hides the brand.
    const other = await createTenant(sql, "Other");
    await sql`UPDATE tenants SET status = 'suspended' WHERE id = ${other}`;
    expect((await (await app.request("/auth/brand")).json()).logoUrl).toBe(brand.logoUrl);
    await sql`UPDATE tenants SET status = 'active' WHERE id = ${other}`;
    expect((await (await app.request("/auth/brand")).json()).logoUrl).toBeNull();
    expect((await app.request("/auth/brand/logo")).status).toBe(404);
    await sql`DELETE FROM tenants WHERE id = ${other}`;
    await admin("PATCH", "/settings", { brand: { logo: null } }, 200);
  });

  describe("answers", () => {
    it("counts the helper calls' tokens in the run", async () => {
      const token = await session("main");
      const conv = await conversation(token);
      const runId = await ask(token, conv, "Come richiedo la carta d'identità?");
      const events = await runEvents(token, runId);
      expect(events.at(-1)).toMatchObject({ type: "run.completed", data: { usage: { inputTokens: 20, outputTokens: 40 } } });
      expect(events.find((e) => e.type === "message.suggestions")?.data.suggestions).toEqual(["How long does it take?", "What does it cost?"]);
      const [run] = await sql<{ input_tokens: number; output_tokens: number; timings: { helpers: unknown[] } }[]>`SELECT input_tokens, output_tokens, timings FROM runs WHERE id = ${runId}`;
      expect(run).toMatchObject({ input_tokens: 20, output_tokens: 40 });
      expect(run!.timings.helpers).toEqual([{ deployment: "rec", inputTokens: 10, outputTokens: 20 }]);
    });

    it("takes the next question as soon as the answer is complete, while suggestions are still being written", async () => {
      model.suggestMs = 1500;
      try {
        const token = await session("main");
        const conv = await conversation(token);
        const first = await ask(token, conv, "Come richiedo la carta d'identità?");
        let answer: Record<string, any> | undefined;
        for (let i = 0; i < 100 && answer?.status !== "complete"; i++) {
          answer = (await messagesOf(token, conv)).find((m) => m.role === "assistant");
          if (answer?.status !== "complete") await sleep(20);
        }
        expect(answer).toMatchObject({ status: "complete", runId: first });
        expect((await json(req("GET", `/v1/runs/${first}`, { token }))).status).toBe("running");
        const second = await ask(token, conv, "And how much does it cost?");
        await settle(token, first);
        await settle(token, second);
        const all = await messagesOf(token, conv);
        expect(all.map((m) => [m.role, m.status, m.content])).toEqual([
          ["user", "complete", "Come richiedo la carta d'identità?"],
          ["assistant", "complete", "Answer to: Come richiedo la carta d'identità?"],
          ["user", "complete", "And how much does it cost?"],
          ["assistant", "complete", "Answer to: And how much does it cost?"],
        ]);
        expect(all[1]!.suggestions).toEqual(["How long does it take?", "What does it cost?"]);
      } finally {
        model.suggestMs = 0;
      }
    });

    it("keeps an answer that is complete when its run is stopped while adding suggestions", async () => {
      model.suggestMs = 3000;
      try {
        const token = await session("main");
        const conv = await conversation(token);
        const calls = model.suggestCalls;
        const runId = await ask(token, conv, "Come richiedo la carta d'identità?");
        let before: Record<string, any> | undefined;
        for (let i = 0; i < 100 && before?.status !== "complete"; i++) {
          before = (await messagesOf(token, conv)).find((m) => m.role === "assistant");
          if (before?.status !== "complete") await sleep(20);
        }
        expect(before).toMatchObject({ status: "complete", content: "Answer to: Come richiedo la carta d'identità?" });
        // Stopped while the suggestions are being written (they take 3 s here).
        for (let i = 0; i < 100 && model.suggestCalls === calls; i++) await sleep(20);
        expect(model.suggestCalls).toBe(calls + 1);
        await json(req("POST", `/v1/runs/${runId}/cancel`, { token }), 202);
        await settle(token, runId);
        expect((await messagesOf(token, conv))[1]).toEqual(before);
      } finally {
        model.suggestMs = 0;
      }
    });

    it("names the answer being written, on the conversation and on the message, and refuses a second question meanwhile", async () => {
      const token = await session("slow");
      const conv = await conversation(token);
      expect((await json(req("GET", `/v1/conversations/${conv}`, { token }), 200)).activeRunId).toBeNull();
      const runId = await ask(token, conv, "Tell me a long story");
      let streaming: Record<string, any> | undefined;
      for (let i = 0; i < 100 && !streaming; i++) {
        streaming = (await messagesOf(token, conv)).find((m) => m.role === "assistant");
        if (!streaming) await sleep(20);
      }
      expect(streaming).toMatchObject({ status: "streaming", runId });
      expect((await json(req("GET", `/v1/conversations/${conv}`, { token }), 200)).activeRunId).toBe(runId);
      const busy = await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content: "Hello?" } }), 409);
      expect(busy.error.details).toEqual({ reason: "run_active" });
      await json(req("POST", `/v1/runs/${runId}/cancel`, { token }), 202);
      await settle(token, runId);
      expect((await json(req("GET", `/v1/conversations/${conv}`, { token }), 200)).activeRunId).toBeNull();
    });

    it("says when an answer only quotes the sources, and why, also after a reload", async () => {
      const token = await session("shaky");
      const conv = await conversation(token);
      const runId = await ask(token, conv, "Come richiedo la carta d'identità?");
      const done = (await runEvents(token, runId)).find((e) => e.type === "message.completed")!;
      expect(done.data.message.mode).toBe("quotes_fallback");
      expect((await messagesOf(token, conv)).at(-1)).toMatchObject({ mode: "quotes_fallback", runId });

      // The widget's daily budget used up by the first answer: the next ones quote the sources.
      await admin("PATCH", `/widgets/${sites.budget!.widgetId}`, { dailyTokenBudget: 1 }, 200);
      const visitor = await session("budget");
      const c2 = await conversation(visitor);
      const normal = await ask(visitor, c2, "How do I get an identity card?");
      expect((await runEvents(visitor, normal)).find((e) => e.type === "message.completed")!.data.message.mode).toBeUndefined();
      const quoted = await ask(visitor, c2, "Come richiedo la carta d'identità?");
      expect((await runEvents(visitor, quoted)).find((e) => e.type === "message.completed")!.data.message.mode).toBe("quotes_budget");
      const stored = await messagesOf(visitor, c2);
      expect(stored.filter((m) => m.role === "assistant").map((m) => m.mode)).toEqual([undefined, "quotes_budget"]);
    });

    it("hands over when the visitor types a request for a person, without a language model or past the budget", async () => {
      const token = await session("quotes");
      const conv = await conversation(token);
      const runId = await ask(token, conv, "I want to talk to a person");
      const events = await runEvents(token, runId);
      const handoff = events.find((e) => e.type === "handoff.requested");
      expect(handoff?.data.message).toBe(DEFAULT_HANDOFF_MESSAGE);
      expect(events.find((e) => e.type === "message.completed")!.data.message).toMatchObject({ content: "" });
      expect(events.find((e) => e.type === "message.completed")!.data.message.mode).toBeUndefined();
      const listed = await admin("GET", "/conversations?handoff=waiting");
      expect(listed.items.map((x: { id: string }) => x.id)).toContain(conv);
      // A question about people is answered as usual.
      const other = await ask(token, await conversation(token), "Which documents does a person need for the identity card?");
      expect((await runEvents(token, other)).some((e) => e.type === "handoff.requested")).toBe(false);
      // Past the daily budget (the widget's budget was used up above).
      const visitor = await session("budget");
      const budgetRun = await ask(visitor, await conversation(visitor), "Can I speak to a human?");
      expect((await runEvents(visitor, budgetRun)).some((e) => e.type === "handoff.requested")).toBe(true);
    });
  });

  describe("visitor errors", () => {
    const upload = (token: string, conv: string, data: Uint8Array, name: string, type = "application/octet-stream") =>
      req("POST", `/v1/conversations/${conv}/attachments?name=${encodeURIComponent(name)}`, { token, raw: data, type });

    it("gives uploads stable codes, masks personal data in files, and says when storage is full", async () => {
      const off = await session("budget");
      const offConv = await conversation(off);
      expect((await json(upload(off, offConv, PNG_BYTES, "a.png", "image/png"), 400)).error.code).toBe("files_unavailable");

      const token = await session("main");
      const conv = await conversation(token);
      expect((await json(upload(token, conv, new Uint8Array(), "a.png"), 400)).error.code).toBe("file_empty");
      expect((await json(upload(token, conv, Uint8Array.from([0, 1, 2, 3, 250, 251, 252, 253]), "program.exe"), 400)).error.code).toBe("file_type");
      const big = new Uint8Array(ATTACHMENT_MAX_BYTES + 1);
      big.set(PNG_BYTES);
      expect((await json(upload(token, conv, big, "big.png", "image/png"), 413)).error).toMatchObject({ code: "file_too_large", details: { limit: ATTACHMENT_MAX_BYTES } });
      const huge = new Uint8Array(11 * 1024 * 1024);
      expect((await json(upload(token, conv, huge, "huge.txt", "text/plain"), 413)).error.code).toBe("file_too_large");

      const text = new TextEncoder().encode("Pay to it60x0542811101000000123456 and write to mario.rossi@example.com");
      const file = await json(upload(token, conv, text, "note.txt", "text/plain"), 201);
      const [row] = await sql<{ text: string }[]>`SELECT text FROM attachments WHERE id = ${file.id}`;
      expect(row!.text).toBe("Pay to [iban] and write to [email]");

      const [{ used }] = await sql<{ used: string }[]>`SELECT coalesce(sum(size), 0)::bigint AS used FROM attachments WHERE tenant_id = ${tenantId}`;
      cfg().UPLOAD_STORAGE_PER_TENANT = Number(used);
      try {
        const full = await upload(token, conv, PNG_BYTES, "a.png", "image/png");
        expect(full.headers.get("retry-after")).toBe("3600");
        expect((await json(full, 507)).error.code).toBe("storage_full");
      } finally {
        cfg().UPLOAD_STORAGE_PER_TENANT = 0;
      }

      // Downloads carry CORS and Vary like every public answer.
      const image = await json(upload(token, conv, PNG_BYTES, "a.png", "image/png"), 201);
      const download = await req("GET", `/v1/conversations/${conv}/attachments/${image.id}`, { token });
      expect(download.status).toBe(200);
      expect(download.headers.get("access-control-allow-origin")).toBe(ORIGIN);
      expect(download.headers.get("vary")).toMatch(/Origin/);
    });

    it("sends Vary: Origin on every public answer, errors included", async () => {
      const plain = await req("GET", `/v1/widgets/${sites.main!.widgetId}/config`, { origin: null });
      expect(plain.headers.get("vary")).toMatch(/Origin/);
      const missing = await req("GET", "/v1/widgets/wgt_missing/config");
      expect(missing.status).toBe(404);
      expect(missing.headers.get("vary")).toMatch(/Origin/);
      expect(missing.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    });

    it("says why a user token is refused", async () => {
      const now = Math.floor(Date.now() / 1000);
      const sign = async (userToken: string) => json(req("POST", "/v1/sessions", { body: { widgetId: sites.main!.widgetId, userToken } }), 401);
      expect((await sign(await userToken("main", { exp: now - 120 }))).error.details).toEqual({ reason: "token_expired" });
      expect((await sign(await userToken("main", { exp: now + 7 * 86_400 }))).error.details).toEqual({ reason: "token_lifetime" });
      expect((await sign("not-a-jwt")).error.details).toEqual({ reason: "token_invalid" });
      await json(req("POST", "/v1/sessions", { body: { widgetId: sites.main!.widgetId, userToken: await userToken("main", { exp: now + 600 }) } }), 201);
    });
  });

  describe("console errors", () => {
    it("tells which permission a role lacks, and keeps admin-scope keys to owners", async () => {
      const refused = await admin("POST", "/insights/topics", { days: 7 }, 403, users.analyst!.token);
      expect(refused.error.details).toEqual({ permission: "knowledge:write", role: "analyst" });
      await admin("POST", "/insights/topics", { days: 7 }, 202, users.editor!.token);
      const key = await admin("POST", "/keys", { name: "Bridge", scopes: ["admin"] }, 403, users.admin!.token);
      expect(key.error.details).toEqual({ role: "admin", reason: "owner_only", action: "keys.admin" });
      await admin("POST", "/keys", { name: "Search", scopes: ["mcp"] }, 201, users.admin!.token);
    });

    it("checks allowed websites and saves them in one form", async () => {
      const a = sites.main!.assistantId;
      // A wildcard host covers the subdomains, not the domain itself nor look-alikes.
      const wild = await admin("POST", "/widgets", { assistantId: a, name: "Wild", allowedOrigins: ["HTTPS://*.Example.com/"] }, 201);
      expect(wild.widget.allowedOrigins).toEqual(["https://*.example.com"]);
      expect((await admin("PATCH", `/widgets/${wild.widget.id}`, { allowedOrigins: wild.widget.allowedOrigins }, 200)).allowedOrigins).toEqual(["https://*.example.com"]);
      const visit = (origin: string) => req("POST", "/v1/sessions", { origin, body: { widgetId: wild.widget.id, anonymousId: "wild-visitor-abcdefghijklmnop" } });
      expect((await visit("https://www.example.com")).status).toBe(201);
      expect((await visit("https://a.b.example.com")).status).toBe(201);
      for (const no of ["https://example.com", "https://evil-example.com", "https://example.com.evil.com", "http://www.example.com"]) expect((await visit(no)).status, no).toBe(403);
      for (const shape of ["https://*.com", "*.example.com", "https://www.*.example.com", "https://*example.com"]) {
        const r = await admin("POST", "/widgets", { assistantId: a, name: "Wrong", allowedOrigins: [shape] }, 400);
        expect(r.error.details[0], shape).toMatchObject({ reason: "origin_wildcard" });
      }
      const bad = await admin("POST", "/widgets", { assistantId: a, name: "Bad", allowedOrigins: ["ftp://example.com"] }, 400);
      expect(bad.error.details[0]).toMatchObject({ reason: "origin_format" });
      const ok = await admin("POST", "/widgets", { assistantId: a, name: "Ok", allowedOrigins: ["HTTPS://WWW.Example.COM/", "*"] }, 201);
      expect(ok.widget.allowedOrigins).toEqual(["https://www.example.com", "*"]);
    });

    it("gives conflicts a reason", async () => {
      await admin("POST", "/users", { email: "twice@comune.example", role: "agent" }, 201);
      expect((await admin("POST", "/users", { email: "twice@comune.example", role: "agent" }, 409)).error.details.reason).toBe("user_exists");
      const playbook = { name: "refund_request", title: "Refund", description: "When someone asks for a refund.", instructions: "Ask for the order number." };
      await admin("POST", "/playbooks", playbook, 201);
      expect((await admin("POST", "/playbooks", playbook, 409)).error.details.reason).toBe("name_taken");
    });

    it("says why a webhook test failed", async () => {
      const hook = (await admin("POST", "/webhooks", { url: "http://127.0.0.1:9/hook", events: ["message.completed"] }, 201)).webhook;
      expect(await admin("POST", `/webhooks/${hook.id}/test`, undefined, 200)).toMatchObject({ ok: false, status: 0, code: "blocked_address", error: expect.stringMatching(/OUTBOUND_ALLOW_PRIVATE_NETWORKS=true/) });
      const server: Server = createServer((_q, res) => {
        res.statusCode = 500;
        res.end("secret upstream detail");
      });
      await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
      cfg().OUTBOUND_ALLOW_PRIVATE_NETWORKS = true;
      try {
        expect(await admin("POST", `/webhooks/${hook.id}/test`, undefined, 200)).toMatchObject({ ok: false, status: 0, code: "unreachable" });
        const port = (server.address() as AddressInfo).port;
        await admin("PATCH", `/webhooks/${hook.id}`, { url: `http://127.0.0.1:${port}/hook` }, 200);
        const failed = await admin("POST", `/webhooks/${hook.id}/test`, undefined, 200);
        expect(failed).toMatchObject({ ok: false, status: 500, code: "http_error" });
        expect(failed.error).not.toContain("secret upstream detail");
      } finally {
        cfg().OUTBOUND_ALLOW_PRIVATE_NETWORKS = false;
        server.close();
      }
    });

    it("gives each uploaded knowledge file a code", async () => {
      const src = await admin("POST", "/sources", { name: "Files", type: "manual" }, 201);
      const form = new FormData();
      form.append("file", new File([new Uint8Array()], "empty.txt", { type: "text/plain" }));
      form.append("file", new File([Uint8Array.from([0x50, 0x4b, 3, 4, 0, 0, 0, 0])], "broken.docx", { type: "application/octet-stream" }));
      form.append("file", new File(["# Opening hours\n\nFrom 9 to 12."], "hours.md", { type: "text/markdown" }));
      const r = await app.request(`/v1/admin/sources/${src.id}/files`, { method: "POST", headers: { authorization: `Bearer ${adminKey}` }, body: form });
      const body = await json(r, 200);
      expect(body.results.map((x: { name: string; code: string | null }) => [x.name, x.code])).toEqual([
        ["empty.txt", "file_empty"],
        ["broken.docx", "file_unreadable"],
        ["hours.md", null],
      ]);
    });

    it("imports what it can, lists the rows it left out by line, and refuses binary files", async () => {
      const src = await admin("POST", "/sources", { name: "Answers", type: "answers", url: null }, 201);
      const path = `/sources/${src.id}/answers/import`;
      const r = await admin("POST", path, { items: [{ question: "Opening hours?", answer: "From 9 to 12." }, { question: " ", answer: "Orphan" }], firstLine: 2 }, 200);
      expect(r).toEqual({ created: 1, updated: 0, unchanged: 0, skipped: 1, errors: [{ index: 1, line: 3, code: "question_missing", message: "no question" }] });
      const nul = await admin("POST", path, { items: [{ question: `Q${NUL}`, answer: "A" }] }, 400);
      expect(nul.error).toMatchObject({ code: "file_binary", details: [{ path: "items.0.question", reason: "text_unstorable" }] });
      const control = await admin("POST", path, { items: [{ question: "Q", answer: "A" }, { question: `Q${String.fromCharCode(1)}`, answer: "A" }], firstLine: 2 }, 400);
      expect(control.error).toMatchObject({ code: "file_binary", details: { index: 1, line: 3 } });
      expect((await admin("GET", `/sources/${src.id}/answers`)).length).toBe(1);
    });

    it("embeds imported answers before the write transaction, and only the new ones", async () => {
      const src = await admin("POST", "/sources", { name: "Answers to embed", type: "answers", url: null }, 201);
      const source = { id: src.id as string, tenant_id: tenantId, access: ["public"] };
      const lock = `answers-import:${src.id}`;
      const free: boolean[] = [];
      const embeddings = {
        id: "probe",
        model: "probe-1",
        embed: async (texts: string[]) => {
          // The import's lock is free while it embeds: no transaction is open yet.
          const [r] = await sql.begin((tx) => tx<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext(${lock})) AS ok`);
          free.push(r!.ok);
          return texts.map(() => [1, 0, 0]);
        },
      };
      const deps = { ...s.ingest, embeddings };
      const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ lines: [`Question ${i}?`], answer: `Answer ${i}.` }));
      expect(await importAnswers(deps, source, rows(3), "test")).toEqual({ created: 3, updated: 0, unchanged: 0 });
      expect(free).toEqual([true, true, true]);
      const embedded = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM chunks WHERE source_id = ${src.id} AND embedding_model = 'probe-1'`;
      expect(embedded[0]!.n).toBeGreaterThanOrEqual(3);
      // Unchanged answers are not embedded again; a changed one is.
      expect(await importAnswers(deps, source, [...rows(2), { lines: ["Question 2?"], answer: "A new answer." }], "test")).toEqual({ created: 0, updated: 1, unchanged: 2 });
      expect(free).toHaveLength(4);
    });

    it("tells an empty key from a wrong one", async () => {
      const call = (headers: Record<string, string>) => app.request("/v1/admin/assistants", { headers });
      expect((await json(call({}), 401)).error.code).toBe("unauthorized");
      expect((await json(call({ authorization: "Bearer " }), 400)).error).toMatchObject({ code: "bad_request", message: "the key is empty" });
      expect((await json(call({ authorization: `Bearer ${generateAdminKey().key}` }), 401)).error.code).toBe("invalid_key");
      expect((await json(call({ authorization: "Bearer nonsense" }), 401)).error.code).toBe("invalid_key");
      const made = await admin("POST", "/keys", { name: "Short-lived" }, 201);
      await json(call({ authorization: `Bearer ${made.key}` }), 200);
      await admin("DELETE", `/keys/${made.apiKey.id}`, undefined, 204);
      expect((await json(call({ authorization: `Bearer ${made.key}` }), 401)).error.code).toBe("invalid_key");
    });
  });

  it("records a version of each assistant a deleted source, action or playbook is taken off", async () => {
    const src = await admin("POST", "/sources", { name: "Old FAQ", type: "manual" }, 201);
    const action = await admin("POST", "/actions", { name: "check_status", title: "Check status", description: "Checks a request.", url: "https://api.example.com/status" }, 201);
    const pb = await admin("POST", "/playbooks", { name: "old_steps", title: "Old steps", description: "When someone asks for the old steps.", instructions: "Follow the old steps." }, 201);
    const a = await admin("POST", "/assistants", { name: "Linked", sourceIds: [src.id], actionIds: [action.id], playbookIds: [pb.id] }, 201);
    const untouched = await admin("POST", "/assistants", { name: "Unlinked" }, 201);
    const latest = async (id: string) => (await admin("GET", `/assistants/${id}/versions`)).items[0];

    await admin("DELETE", `/sources/${src.id}`, undefined, 204, users.editor!.token);
    expect(await latest(a.id)).toMatchObject({ version: 2, createdBy: "Editor User", note: 'Removed with the deleted source "Old FAQ"', changes: ["sourceIds"] });
    await admin("DELETE", `/actions/${action.id}`, undefined, 204);
    expect(await latest(a.id)).toMatchObject({ version: 3, createdBy: "test", note: 'Removed with the deleted action "check_status"', changes: ["actionIds"] });
    await admin("DELETE", `/playbooks/${pb.id}`, undefined, 204);
    expect(await latest(a.id)).toMatchObject({ version: 4, note: 'Removed with the deleted playbook "old_steps"', changes: ["playbookIds"] });
    expect(await admin("GET", `/assistants/${a.id}`)).toMatchObject({ version: 4, sourceIds: [], actionIds: [], playbookIds: [] });
    expect((await admin("GET", `/assistants/${untouched.id}/versions`)).items).toHaveLength(1);
  });

  it("stores template texts in English and shows each visitor theirs", async () => {
    const italian = (id: string) => listTemplates("it").find((t) => t.id === id)!.assistant;
    const english = (id: string) => listTemplates("en").find((t) => t.id === id)!.assistant;
    // An Italian console sent the Italian texts.
    const a = await admin("POST", "/assistants", {
      name: "Help desk",
      handoff: italian("it-helpdesk").handoff,
      guardrails: { refusalMessage: italian("public-services").refusalMessage },
    }, 201);
    expect(a.handoff.message).toBe(english("it-helpdesk").handoff.message);
    // No English text of its own: kept as written, so its wording is not lost.
    expect(a.guardrails.refusalMessage).toBe(italian("public-services").refusalMessage);
    expect((await admin("PATCH", `/assistants/${a.id}`, { handoff: italian("public-services").handoff }, 200)).handoff.message).toBe(italian("public-services").handoff.message);
    // The built-in default, in any language: stored in English.
    expect((await admin("PATCH", `/assistants/${a.id}`, { handoff: italian("developer-docs").handoff }, 200)).handoff.message).toBe(DEFAULT_HANDOFF_MESSAGE);
    await admin("PATCH", `/assistants/${a.id}`, { handoff: italian("it-helpdesk").handoff }, 200);

    const w = await admin("POST", "/widgets", { assistantId: a.id, name: "Help desk", allowedOrigins: [ORIGIN] }, 201);
    sites.helpdesk = { assistantId: a.id, widgetId: w.widget.id, secret: w.identitySecret };
    const handoffText = async (question: string) => {
      const c = await visitorConversation("helpdesk", question);
      return (await json(req("POST", `/v1/conversations/${c.id}/handoff`, { token: c.token, body: {} }), 200)).message as string;
    };
    expect(await handoffText("My laptop does not start and I need help with it")).toBe(english("it-helpdesk").handoff.message);
    expect(await handoffText("Il mio portatile non si accende e ho bisogno di aiuto")).toBe(italian("it-helpdesk").handoff.message);
  });

  it("tells the model of a one-off answer the hand-off text in the visitor's language", async () => {
    const a = await admin("POST", "/assistants", { name: "Hand-off", modelAlias: "handing", handoff: { enabled: true, message: DEFAULT_HANDOFF_MESSAGE, url: null, label: null, confirm: false } }, 201);
    const assistant = (await getAssistant(sql, tenantId, a.id))!;
    const done = await answerOnce({ sql, models: s.models, log: s.log }, { tenantId, assistant, question: "Vorrei parlare con una persona dell'ufficio, per favore", access: ["public"] });
    expect(done.handoff).toBe(true);
    expect(texts("it").handoff).not.toBe(DEFAULT_HANDOFF_MESSAGE);
    expect(handing.results.join(" ")).toContain(`"${texts("it").handoff}"`);
  });

  it("tells the model after a handoff that the visitor sees the confirmation, and to go on in the question's language", async () => {
    const question = "我看不懂意大利语，可以和工作人员说话吗？";
    const url = "https://www.comune.example/contatti";
    const a = await admin("POST", "/assistants", { name: "Repeating", modelAlias: "repeating", followUps: false, handoff: { enabled: true, message: DEFAULT_HANDOFF_MESSAGE, url, label: null, confirm: false } }, 201);
    const w = await admin("POST", "/widgets", { assistantId: a.id, name: "Repeating", allowedOrigins: [ORIGIN], defaultLocale: "it" }, 201);
    sites.repeating = { assistantId: a.id, widgetId: w.widget.id, secret: w.identitySecret };
    const token = await session("repeating");
    repeating.results.length = 0;
    repeating.repeat = true;
    const events = await runEvents(token, await ask(token, await conversation(token), question));
    const confirmation = texts("zh").handoff;
    expect(events.find((e) => e.type === "handoff.requested")!.data).toEqual({ message: confirmation, url, lang: "zh" });
    const [result] = repeating.results;
    expect(result).toContain(`"${confirmation}", with a link to ${url}`);
    expect(result).toContain("Do not repeat, paraphrase or translate it");
    expect(result).toContain("in Chinese, the language of their question");
    // A model that repeats it anyway: the answer is the confirmation once (the widget then shows only the link),
    // without the sentence written before the tool call.
    expect(events.find((e) => e.type === "message.completed")!.data.message.content).toBe(confirmation);

    // One-off answers (preview, quality tests, MCP) have no box: an answer left empty after the handoff is the confirmation.
    repeating.repeat = false;
    repeating.before = "";
    const once = await answerOnce({ sql, models: s.models, log: s.log }, { tenantId, assistant: (await getAssistant(sql, tenantId, a.id))!, question, access: ["public"] });
    expect(once.handoff).toBe(true);
    expect(once.answer).toBe(`${confirmation}\n\n${url}`);
  });

  describe("handoff message in other languages", () => {
    const main = "Abbiamo inoltrato la richiesta all'Ufficio Relazioni con il Pubblico: ti risponderemo entro un giorno lavorativo.";
    const zh = "我们已把你的请求转给市民服务办公室，会在一个工作日内回复你。";
    const en = "We passed your request to the public relations office: we will reply within one working day.";
    const chinese = "我看不懂意大利语，可以和工作人员说话吗？";
    // The handoff message is what a handoff shows: handed over without asking first (1.0.47 `confirm: false`).
    const handoff = (messages?: Record<string, string>) => ({ enabled: true, message: main, url: null, label: null, confirm: false, ...(messages ? { messages } : {}) });
    /** A run's event of this type as stored, not as streamed. */
    const storedEvent = async (runId: string, type: string) =>
      (await sql<{ data: { data: Record<string, unknown> } }[]>`SELECT data FROM run_events WHERE run_id = ${runId} AND type = ${type}`)[0]?.data;

    it("keeps them through create, read and update; an update without them keeps them", async () => {
      // Created without: none, read as {}.
      const plain = await admin("POST", "/assistants", { name: "Languages plain", handoff: handoff() }, 201);
      expect(plain.handoff.messages).toEqual({});
      const a = await admin("POST", "/assistants", { name: "Languages", handoff: handoff({ zh: ` ${zh}\n`, en }) }, 201);
      expect(a.handoff.messages).toEqual({ zh, en });
      expect((await admin("GET", `/assistants/${a.id}`)).handoff.messages).toEqual({ zh, en });
      expect((await admin("GET", "/assistants")).find((x: { id: string }) => x.id === a.id).handoff.messages).toEqual({ zh, en });
      // Omitted (an older console or client): unchanged, with the handoff or without it.
      await admin("PATCH", `/assistants/${a.id}`, { handoff: { ...handoff(), label: "Parla con noi" } }, 200);
      await admin("PATCH", `/assistants/${a.id}`, { greeting: "Buongiorno!" }, 200);
      expect((await admin("GET", `/assistants/${a.id}`)).handoff).toMatchObject({ label: "Parla con noi", messages: { zh, en } });
      // Sent: they replace the saved ones; {} removes them.
      expect((await admin("PATCH", `/assistants/${a.id}`, { handoff: handoff({ zh }) }, 200)).handoff.messages).toEqual({ zh });
      expect((await admin("PATCH", `/assistants/${a.id}`, { handoff: handoff({}) }, 200)).handoff.messages).toEqual({});
      // Refused, with the place of the mistake: a region, an empty text.
      const region = await admin("PATCH", `/assistants/${a.id}`, { handoff: handoff({ "pt-BR": "Olá" }) }, 400);
      expect(region.error.details[0].path).toBe("handoff.messages.pt-BR");
      const blank = await admin("PATCH", `/assistants/${a.id}`, { handoff: handoff({ zh: "  " }) }, 400);
      expect(blank.error.details[0]).toMatchObject({ path: "handoff.messages.zh", code: "too_small" });
      // In the OpenAPI document.
      const doc = await json(app.request("/openapi.json"), 200);
      expect(JSON.stringify(doc)).toContain('"messages":{"type":"object","additionalProperties":{"type":"string","minLength":1,"maxLength":1000}');
    });

    it("is a change in the version history, and versions saved before it read as having none", async () => {
      const a = await admin("POST", "/assistants", { name: "Languages history", handoff: handoff() }, 201);
      // As saved by a release without the field.
      await sql`UPDATE assistant_versions SET config = config #- '{handoff,messages}' WHERE assistant_id = ${a.id}`;
      await admin("PATCH", `/assistants/${a.id}`, { greeting: "Buongiorno!" }, 200);
      await admin("PATCH", `/assistants/${a.id}`, { handoff: handoff({ zh }) }, 200);
      const list = await admin("GET", `/assistants/${a.id}/versions`);
      expect(list.items.map((v: { changes: string[] }) => v.changes)).toEqual([["handoff"], ["greeting"], []]);
      expect((await admin("GET", `/assistants/${a.id}/versions/1`)).config.handoff.messages).toEqual({});
      // Restoring an older version restores its messages too.
      expect((await admin("POST", `/assistants/${a.id}/versions/1/restore`, {}, 200)).handoff.messages).toEqual({});
      expect((await admin("POST", `/assistants/${a.id}/versions/3/restore`, {}, 200)).handoff.messages).toEqual({ zh });
    });

    it("hands a Chinese visitor on an Italian assistant the Chinese version, else the main message after a line in Chinese (1.0.46)", async () => {
      const a = await admin("POST", "/assistants", { name: "Languages run", modelAlias: "repeating", followUps: false, handoff: handoff({ zh, en }) }, 201);
      const w = await admin("POST", "/widgets", { assistantId: a.id, name: "Languages run", allowedOrigins: [ORIGIN], defaultLocale: "it" }, 201);
      sites.languages = { assistantId: a.id, widgetId: w.widget.id, secret: w.identitySecret };
      repeating.repeat = false;
      repeating.before = "";
      const handedOver = async (question: string, earlier?: string) => {
        const token = await session("languages");
        const id = await conversation(token);
        if (earlier) await insertMessage(sql, { tenantId, conversationId: id, role: "user", content: earlier, status: "complete" });
        repeating.results.length = 0;
        const runId = await ask(token, id, question);
        const events = await runEvents(token, runId);
        return { shown: events.find((e) => e.type === "handoff.requested")?.data, stored: await storedEvent(runId, "handoff.requested"), told: repeating.results.join(" ") };
      };
      const asked = await handedOver(chinese);
      expect(asked.shown).toEqual({ message: zh, url: null, lang: "zh" });
      expect(asked.stored).toEqual({ message: zh, url: null, lang: "zh" });
      expect(asked.told).toContain(`"${zh}"`);
      // A short reply shows no language: the visitor's message before it decides, as with the button.
      expect((await handedOver("ok", chinese)).shown).toEqual({ message: zh, url: null, lang: "zh" });
      // Italian: no Italian version, so the main message.
      expect((await handedOver("Vorrei parlare con un operatore, per favore")).shown).toEqual({ message: main, url: null, lang: "it" });

      // Without a Chinese version: the main message as written (it may say what to do), after a line in Chinese.
      await admin("PATCH", `/assistants/${a.id}`, { handoff: handoff({ en }) }, 200);
      const without = await handedOver(chinese);
      const kept = `${texts("zh").handoffOriginal}\n${main}`;
      // In parts too (1.0.46), so a client shows the line apart: the line in Chinese, the main message in Italian.
      const parts = { message: kept, url: null, lang: "it", lead: { text: texts("zh").handoffOriginal, lang: "zh" } };
      expect(without.shown).toEqual(parts);
      expect(without.stored).toEqual(parts);
      expect(without.told).toContain(`"${kept}"`);
      expect(without.told).toContain("Do not repeat, paraphrase or translate it");
      // An Italian visitor still reads the admin's own words.
      expect((await handedOver("Vorrei parlare con un operatore, per favore")).shown).toEqual({ message: main, url: null, lang: "it" });
      // The built-in message: in the language the visitor writes in, also after a reply that shows none ("ok"), as with
      // the button (1.0.46; it followed the page's language before).
      await admin("PATCH", `/assistants/${a.id}`, { handoff: { ...handoff({ en }), message: DEFAULT_HANDOFF_MESSAGE } }, 200);
      expect((await handedOver(chinese)).shown).toEqual({ message: texts("zh").handoff, url: null, lang: "zh" });
      expect((await handedOver("ok", chinese)).shown).toEqual({ message: texts("zh").handoff, url: null, lang: "zh" });
    });

    it("gives the same version with the handoff button, by the newest message or, with none, the page's language", async () => {
      const a = await admin("POST", "/assistants", { name: "Languages button", handoff: handoff({ zh }) }, 201);
      const site = async (name: string, defaultLocale: string) => {
        const w = await admin("POST", "/widgets", { assistantId: a.id, name, allowedOrigins: [ORIGIN], defaultLocale }, 201);
        sites[name] = { assistantId: a.id, widgetId: w.widget.id, secret: w.identitySecret };
      };
      await site("button-it", "it");
      await site("button-zh", "zh-CN");
      const pressed = async (c: { token: string; id: string }) => (await json(req("POST", `/v1/conversations/${c.id}/handoff`, { token: c.token, body: {} }), 200)).message as string;
      expect(await pressed(await visitorConversation("button-it", chinese))).toBe(zh);
      const switched = await visitorConversation("button-it", "Buongiorno, ho una domanda sull'anagrafe");
      await insertMessage(sql, { tenantId, conversationId: switched.id, role: "user", content: chinese, status: "complete" });
      expect(await pressed(switched)).toBe(zh);
      expect(await pressed(await visitorConversation("button-it", "Vorrei parlare con un operatore"))).toBe(main);
      // Nothing written yet: the widget's language, Chinese here; an Italian page gets the main message.
      const token = await session("button-zh");
      expect(await pressed({ token, id: await conversation(token) })).toBe(zh);
      const italian = await session("button-it");
      expect(await pressed({ token: italian, id: await conversation(italian) })).toBe(main);
      // Without a Chinese version: in parts, as the event gives it (1.0.46).
      await admin("PATCH", `/assistants/${a.id}`, { handoff: handoff({}) }, 200);
      const c = await visitorConversation("button-it", chinese);
      const r = await json(req("POST", `/v1/conversations/${c.id}/handoff`, { token: c.token, body: {} }), 200);
      expect(r).toEqual({
        message: `${texts("zh").handoffOriginal}\n${main}`,
        url: null,
        lang: "it",
        lead: { text: texts("zh").handoffOriginal, lang: "zh" },
        requestedAt: expect.any(String),
        // The wait's limit (1.0.47).
        expiresAt: expect.any(String),
      });
    });

    it("gives it in the extractive mode's handoff and in one-off answers too", async () => {
      // Without a language model: a typed request for a person.
      const quotes = await admin("POST", "/assistants", { name: "Languages quotes", modelAlias: "quotes", followUps: false, handoff: handoff({ zh }) }, 201);
      const w = await admin("POST", "/widgets", { assistantId: quotes.id, name: "Languages quotes", allowedOrigins: [ORIGIN], defaultLocale: "it" }, 201);
      sites.languagesQuotes = { assistantId: quotes.id, widgetId: w.widget.id, secret: w.identitySecret };
      const token = await session("languagesQuotes");
      const runId = await ask(token, await conversation(token), "转人工");
      expect((await runEvents(token, runId)).find((e) => e.type === "handoff.requested")?.data).toEqual({ message: zh, url: null, lang: "zh" });
      expect(await storedEvent(runId, "handoff.requested")).toEqual({ message: zh, url: null, lang: "zh" });

      // One-off answers (preview, quality tests, MCP): the answer left empty is the version, in the model's tool result too.
      repeating.repeat = false;
      repeating.before = "";
      const a = await admin("POST", "/assistants", { name: "Languages once", modelAlias: "repeating", handoff: handoff({ zh }) }, 201);
      const once = async (question = chinese, history: { role: "user" | "assistant"; content: string }[] = [], locale?: string) => {
        repeating.results.length = 0;
        const r = await answerOnce({ sql, models: s.models, log: s.log }, { tenantId, assistant: (await getAssistant(sql, tenantId, a.id))!, question, history, locale, access: ["public"] });
        return { answer: r.answer, told: repeating.results.join(" ") };
      };
      expect(await once()).toEqual({ answer: zh, told: expect.stringContaining(`"${zh}"`) });
      // A short reply after a Chinese question.
      expect((await once("ok", [{ role: "user", content: chinese }, { role: "assistant", content: "?" }])).answer).toBe(zh);
      // Read as written, also when masked: an address alone shows no words, so the page's language counts.
      await admin("PATCH", `/assistants/${a.id}`, { redactPii: true }, 200);
      expect((await once("mario.rossi@example.com", [], "zh-CN")).answer).toBe(zh);
      // Without a version: the main message as written, after a line in Chinese (1.0.46).
      await admin("PATCH", `/assistants/${a.id}`, { handoff: handoff({}) }, 200);
      const kept = `${texts("zh").handoffOriginal}\n${main}`;
      expect(await once()).toEqual({ answer: kept, told: expect.stringContaining(`"${kept}"`) });
    });
  });

  it("masks the visitor's text for one-off answers (preview, evaluations, MCP) only when the assistant masks", async () => {
    const seen: ChatRequest[] = [];
    s.models.register(
      { id: "recording", provider: "test", model: "recording", available: () => true, async *stream(r: ChatRequest) { seen.push(r); yield { type: "text" as const, text: "Ok." }; } },
      ["recording"],
    );
    const ask = async (redactPii: boolean) => {
      const a = await admin("POST", "/assistants", { name: `Masking ${redactPii}`, modelAlias: "recording", redactPii }, 201);
      seen.length = 0;
      await answerOnce({ sql, models: s.models, log: s.log }, {
        tenantId,
        assistant: (await getAssistant(sql, tenantId, a.id))!,
        question: "Write to mario.rossi@example.com about it",
        history: [{ role: "user", content: "Call me on +39 333 123 4567" }, { role: "assistant", content: "Office: +39 06 1234 5678" }],
        access: ["public"],
      });
      const r = seen.at(-1)!;
      return { r, text: JSON.stringify(r.messages) + r.question };
    };
    const on = await ask(true);
    expect(on.text).not.toContain("mario.rossi@example.com");
    expect(on.text).not.toContain("333 123 4567");
    expect(on.r.question).toContain("[email]");
    expect(on.r.messages[0]).toMatchObject({ role: "user", content: "Call me on [phone]" });
    // The assistant's own earlier answer is kept as it was.
    expect(on.r.messages[1]).toMatchObject({ role: "assistant", content: "Office: +39 06 1234 5678" });
    expect(on.r.system).toContain("placeholders");
    const off = await ask(false);
    expect(off.text).toContain("mario.rossi@example.com");
    expect(off.text).toContain("+39 333 123 4567");
    expect(off.r.system).not.toContain("placeholders");
  });
});
