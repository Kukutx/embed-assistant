/**
 * Channels beyond the widget, against the simulator adapter: every case of the design note's §6
 * ("Canali oltre il widget"), through the HTTP API and the worker, on a real database.
 */
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { simulatorLog } from "../src/channels/adapters/simulator.js";
import { ChannelService } from "../src/channels/core.js";
import { loadConfig, type Config } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { messages } from "../src/i18n/messages.js";
import { LANGUAGE_FILES } from "../src/i18n/languages/index.js";
import { createLogger } from "../src/lib/log.js";
import { purgeExpired } from "../src/lib/retention.js";
import { ModelRegistry } from "../src/models/registry.js";
import { ModelError, type ChatChunk, type ChatModel, type ChatRequest } from "../src/models/types.js";
import { rotateSecrets } from "../src/ops/rotateSecrets.js";
import { deriveKey, keyring } from "../src/lib/crypto.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const KEY = "test-secret-key-0123456789abcdefghijkl";
const T = messages("en").channel;
/** Short waits for the tests (the design's are seconds; channels/timing.ts). */
const TIMING = { quietMs: 250, batchMaxMs: 1200, refusedForMs: 800, retryBaseMs: 50, retryMaxMs: 200 };

type Handler = (req: ChatRequest) => AsyncIterable<ChatChunk>;

/** A model whose answer each test writes; it records every request. */
class ScriptModel implements ChatModel {
  readonly provider = "test";
  readonly model = "script";
  constructor(readonly id = "script") {}
  requests: ChatRequest[] = [];
  handler: Handler | null = null;
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    this.requests.push(req);
    if (this.handler) {
      yield* this.handler(req);
      return;
    }
    yield { type: "text", text: `Answer to: ${req.question}` };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

const sign = (secret: string, body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 10_000, what = "condition"): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(40);
  }
}

describe.skipIf(!DB)("channels (postgres, simulator)", () => {
  let sql: Sql;
  let s: Services;
  let cfg: Config;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let tenantId: string;
  let assistantId: string;
  let widgetId: string;
  let secret: string;
  let actionServer: Server;
  let actionBase: string;
  const actionCalls: string[] = [];
  const model = new ScriptModel();
  /** A model that fails: its own alias, so failures do not pause the others. */
  const flaky = new ScriptModel("flaky");
  flaky.handler = async function* () {
    throw new ModelError("down", "x", false);
  };
  let seq = 0;

  const req = (method: string, path: string, opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) =>
    app.request(path, {
      method,
      headers: {
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined || opts.raw !== undefined ? { "content-type": "application/json" } : {}),
        ...opts.headers,
      },
      body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    });
  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status?: number, key = adminKey) => json(req(method, `/v1/admin${path}`, { token: key, body }), status);

  /** Play incoming messages as the provider would (signed with the simulator's secret). */
  const play = (msgs: Record<string, unknown>[], opts: { widget?: string; secret?: string; app?: ReturnType<typeof createApp> } = {}) => {
    const raw = JSON.stringify({ messages: msgs });
    return (opts.app ?? app).request(`/v1/channels/${opts.widget ?? widgetId}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-simulator-signature": sign(opts.secret ?? secret, raw) },
      body: raw,
    });
  };
  const msg = (from: string, text: string | null, extra: Record<string, unknown> = {}) => ({ id: `m${++seq}-${Date.now()}`, from, text, ...extra });
  const sentTo = (address: string, widget = widgetId) => simulatorLog.sent(widget).filter((x) => x.address === address).map((x) => x.text);
  const threadOf = async (address: string, widget = widgetId) =>
    (await sql<{ id: string; conversation_id: string | null; opted_out_at: Date | null }[]>`SELECT id, conversation_id, opted_out_at FROM channel_threads WHERE widget_id = ${widget} AND address = ${address}`)[0];

  async function channelWidget(name: string, settings: Record<string, unknown> = {}, assistant = assistantId) {
    const w = await admin("POST", "/widgets", { kind: "channel", assistantId: assistant, name, defaultLocale: "en", theme: { privacyUrl: "https://example.com/privacy" } }, 201);
    const conn = await admin("PUT", `/widgets/${w.widget.id}/channel`, { provider: "simulator", enabled: true, settings: { markup: "stars", ...settings } }, 200);
    return { id: w.widget.id as string, secret: conn.generated.secret as string };
  }

  beforeAll(async () => {
    actionServer = createServer((r, res) => {
      let body = "";
      r.on("data", (c) => (body += c));
      r.on("end", () => {
        actionCalls.push(`${r.url} ${JSON.stringify(r.headers)} ${body}`);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, status: "Booked" }));
      });
    });
    await new Promise<void>((ok) => actionServer.listen(9004, "127.0.0.1", ok));
    actionBase = `http://127.0.0.1:${(actionServer.address() as AddressInfo).port}`;

    sql = createSql(DB!, 8);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    cfg = loadConfig({ SECRET_KEY: KEY, DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", OUTBOUND_ALLOW_PRIVATE_NETWORKS: "true", PUBLIC_BASE_URL: "https://assistant.example.com" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], quotes: ["extractive"] } });
    models.register(model, ["standard"]);
    models.register(flaky, ["flaky"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);
    s.channels!.start({ timing: TIMING });

    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    const a = await admin("POST", "/assistants", { name: "Help", disclaimer: "AI assistant: answers can be wrong.", handoff: { enabled: true, message: "A person will write to you here.", url: null, label: null }, followUps: false, queryRewrite: false }, 201);
    assistantId = a.id;
    const w = await channelWidget("WhatsApp desk");
    widgetId = w.id;
    secret = w.secret;
  });

  afterAll(async () => {
    actionServer?.close();
    if (!sql) return;
    await s.channels?.stop(1000);
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("keeps channel widgets out of the public widget API and website settings out of channels", async () => {
    const pub = await req("GET", `/v1/widgets/${widgetId}/config`, { headers: { origin: "https://example.com" } });
    expect(pub.status).toBe(404);
    const site = await admin("POST", "/widgets", { assistantId, name: "Site", allowedOrigins: ["https://example.com"] }, 201);
    expect(site.widget.kind).toBe("website");
    const conn = await admin("PUT", `/widgets/${site.widget.id}/channel`, { provider: "simulator", enabled: true }, 409);
    expect(conn.error.details.reason).toBe("not_a_channel");
    // A required field missing: the connection cannot be switched on.
    const w = await admin("POST", "/widgets", { kind: "channel", assistantId, name: "Bot" }, 201);
    const refused = await admin("PUT", `/widgets/${w.widget.id}/channel`, { provider: "whatsapp", enabled: true, settings: {} }, 409);
    expect(refused.error.details).toMatchObject({ reason: "missing_fields" });
    expect(refused.error.details.fields).toEqual(expect.arrayContaining(["phoneNumberId", "accessToken", "appSecret"]));
    // Nobody signs in on a messaging service: a channel widget is for everyone.
    expect((await admin("POST", "/widgets", { kind: "channel", assistantId, name: "Signed in", access: "signed-in" }, 400)).error.details[0].reason).toBe("channel_access");
    expect((await admin("PATCH", `/widgets/${w.widget.id}`, { access: "signed-in" }, 400)).error.details[0].reason).toBe("channel_access");
    // The readiness check reads the connection: none saved (the refused PUT stored nothing), then one with required fields missing.
    const channelItem = async (id: string) => (await admin("GET", `/widgets/${id}/readiness`, undefined, 200)).items.find((i: { id: string }) => i.id === "channel");
    expect(await channelItem(w.widget.id)).toMatchObject({ state: "todo", reason: "not_connected" });
    await admin("PUT", `/widgets/${w.widget.id}/channel`, { provider: "whatsapp", enabled: false }, 200);
    expect(await channelItem(w.widget.id)).toMatchObject({ state: "todo", reason: "missing_fields" });
    expect((await admin("GET", `/widgets/${w.widget.id}/readiness`, undefined, 200)).items.find((i: { id: string }) => i.id === "allowed_websites")).toBeUndefined();
    const ok = await admin("GET", `/widgets/${widgetId}/readiness`, undefined, 200);
    expect(ok.items.find((i: { id: string }) => i.id === "channel")).toMatchObject({ state: "ok", params: { provider: "simulator" } });
    // Lists by kind on the server, and the channels with their connections in one answer.
    expect((await admin("GET", "/widgets?kind=website", undefined, 200)).map((x: { kind: string }) => x.kind)).not.toContain("channel");
    expect((await admin("GET", "/widgets?kind=channel", undefined, 200)).map((x: { kind: string }) => x.kind)).not.toContain("website");
    const listed = await admin("GET", "/channels", undefined, 200);
    expect(listed.items.find((x: { widget: { id: string } }) => x.widget.id === widgetId).connection).toMatchObject({ provider: "simulator", enabled: true });
    expect(listed.items.find((x: { widget: { id: string } }) => x.widget.id === w.widget.id).connection).toMatchObject({ provider: "whatsapp", enabled: false });
    const adapters = await admin("GET", "/channels/adapters", undefined, 200);
    expect(adapters.items.map((x: { id: string }) => x.id)).toEqual(["whatsapp", "telegram", "simulator"]);
  });

  it("answers a question with the AI notice and the privacy link first, in one message", async () => {
    model.handler = null;
    expect((await play([msg("+390001", "Hello, what are the opening hours?")])).status).toBe(200);
    const [text] = await waitFor(() => sentTo("+390001").length && sentTo("+390001"), 10_000, "answer");
    expect(text).toBe("AI assistant: answers can be wrong.\nPrivacy notice: https://example.com/privacy\n\nAnswer to: Hello, what are the opening hours?");
    // The notice opens a conversation once.
    await play([msg("+390001", "And on Saturday?")]);
    const both = await waitFor(() => sentTo("+390001").length === 2 && sentTo("+390001"));
    expect(both[1]).toBe("Answer to: And on Saturday?");
    const out = await sql`SELECT kind, state FROM channel_outbound WHERE widget_id = ${widgetId} AND thread_id = (SELECT id FROM channel_threads WHERE address = '+390001')`;
    expect(out.map((r) => [r.kind, r.state])).toEqual([["answer", "sent"], ["answer", "sent"]]);
  });

  it("drops the same message sent twice, and again three days later; retention keeps the row 8 days", async () => {
    const m = msg("+390002", "Is the library open?");
    await Promise.all([play([m]), play([m])]);
    await waitFor(() => sentTo("+390002").length === 1);
    await play([m]);
    await sql`UPDATE channel_inbound SET created_at = now() - interval '3 days' WHERE provider_message_id = ${m.id}`;
    await play([m]);
    await sleep(800);
    expect(sentTo("+390002")).toHaveLength(1);
    expect(await sql`SELECT 1 FROM channel_inbound WHERE provider_message_id = ${m.id}`).toHaveLength(1);
    expect(model.requests.filter((r) => r.question === "Is the library open?")).toHaveLength(1);
    await purgeExpired(sql, 30);
    expect(await sql`SELECT 1 FROM channel_inbound WHERE provider_message_id = ${m.id}`).toHaveLength(1);
    await sql`UPDATE channel_inbound SET created_at = now() - interval '9 days' WHERE provider_message_id = ${m.id}`;
    await purgeExpired(sql, 30);
    expect(await sql`SELECT 1 FROM channel_inbound WHERE provider_message_id = ${m.id}`).toHaveLength(0);
  });

  it("asks three messages written within two seconds as one question", async () => {
    // The design's quiet time: a slow test machine must not split the three messages.
    await s.channels!.stop();
    s.channels!.start({ timing: { ...TIMING, quietMs: 2000, batchMaxMs: 6000 } });
    try {
      model.requests = [];
      await play([msg("+390003", "Hi")]);
      await sleep(80);
      await play([msg("+390003", "I need a certificate")]);
      await sleep(80);
      await play([msg("+390003", "of residence")]);
      await waitFor(() => sentTo("+390003").length === 1);
      expect(model.requests.map((r) => r.question)).toEqual(["Hi\nI need a certificate\nof residence"]);
    } finally {
      await s.channels!.stop();
      s.channels!.start({ timing: TIMING });
    }
  });

  it("asks a message written while an answer is being written afterwards, with the others that came", async () => {
    let release!: () => void;
    const gate = new Promise<void>((ok) => (release = ok));
    model.requests = [];
    model.handler = async function* (r) {
      if (r.question === "First question") await gate;
      yield { type: "text", text: `Answer to: ${r.question}` };
    };
    // Only this person's questions (another test's answer may still be on its way).
    const mine = () => model.requests.filter((r) => /First question|Second|Third/.test(r.question));
    await play([msg("+390004", "First question")]);
    await waitFor(() => mine().length === 1);
    await play([msg("+390004", "Second")]);
    await sleep(400);
    await play([msg("+390004", "Third")]);
    await sleep(700);
    expect(mine().map((r) => r.question)).toEqual(["First question"]);
    release();
    const sent = await waitFor(() => sentTo("+390004").length === 2 && sentTo("+390004"));
    expect(sent[1]).toBe("Answer to: Second\nThird");
    model.handler = null;
  });

  it("hands off to the inbox: the handoff message, a person's reply with their name, messages to them, release", async () => {
    model.handler = async function* (r) {
      if (r.messages.at(-1)?.role === "tool") {
        yield { type: "text", text: "I am passing you to a colleague." };
        return;
      }
      if (/person/i.test(r.question)) {
        yield { type: "tool_call", call: { id: "h1", name: "handoff_to_human", input: { reason: "asked for a person" } } };
        return;
      }
      yield { type: "text", text: `Answer to: ${r.question}` };
    };
    await play([msg("+390005", "I want to talk to a person")]);
    const first = await waitFor(() => sentTo("+390005").length === 1 && sentTo("+390005"));
    expect(first[0]).toContain("I am passing you to a colleague.\n\nA person will write to you here.");
    const t = await threadOf("+390005");
    const conv = t!.conversation_id!;
    const inbox = await admin("GET", "/conversations?handoff=waiting", undefined, 200);
    const mark = inbox.items.find((c: { id: string }) => c.id === conv);
    expect(mark).toMatchObject({ subjectId: `channel:${t!.id}`, subjectKind: "anonymous", channel: { provider: "simulator", threadId: t!.id } });

    await admin("POST", `/conversations/${conv}/reply`, { content: "Hello, I am **Giulia** from the registry office.", displayName: "Giulia" }, 201);
    await waitFor(() => sentTo("+390005").length === 2);
    expect(sentTo("+390005")[1]).toBe("Giulia: Hello, I am *Giulia* from the registry office.");

    // While a person handles it, the person's messages go to them; no AI answer.
    const before = model.requests.length;
    await play([msg("+390005", "Thank you, my request number is 42")]);
    await waitFor(async () => (await sql`SELECT 1 FROM messages WHERE conversation_id = ${conv} AND content = 'Thank you, my request number is 42'`).length);
    await sleep(500);
    expect(model.requests.length).toBe(before);

    await admin("POST", `/conversations/${conv}/release`, { resolve: true }, 200);
    await waitFor(() => sentTo("+390005").length === 3);
    expect(sentTo("+390005")[2]).toBe(T.released);
    const states = await admin("GET", `/conversations/${conv}/channel`, undefined, 200);
    expect(states.items.map((o: { kind: string; state: string }) => [o.kind, o.state])).toEqual([["handoff", "sent"], ["reply", "sent"], ["released", "sent"]]);
    expect(states).toMatchObject({ failed: 0, waitingForContact: false, nextCursor: null });
    // A page at a time, oldest first.
    const page1 = await admin("GET", `/conversations/${conv}/channel?limit=2`, undefined, 200);
    expect(page1.items.map((o: { kind: string }) => o.kind)).toEqual(["handoff", "reply"]);
    const next = await admin("GET", `/conversations/${conv}/channel?limit=2&cursor=${page1.nextCursor}`, undefined, 200);
    expect([next.items.map((o: { kind: string }) => o.kind), next.nextCursor]).toEqual([["released"], null]);
    expect(states.thread.address).toBe("+390005");
    model.handler = null;
  });

  it("returns a handoff nobody answers for 72 hours to the assistant, in the audit log", async () => {
    model.handler = async function* (r) {
      if (r.messages.at(-1)?.role === "tool") return;
      yield { type: "tool_call", call: { id: "h2", name: "handoff_to_human", input: { reason: "x" } } };
    };
    await play([msg("+390006", "A person please")]);
    await waitFor(() => sentTo("+390006").length === 1);
    expect(sentTo("+390006")[0]).toContain("A person will write to you here.");
    const t = await threadOf("+390006");
    const conv = t!.conversation_id!;
    await sql`UPDATE messages SET created_at = created_at - interval '73 hours' WHERE conversation_id = ${conv}`;
    await sql`UPDATE conversations SET handoff_at = handoff_at - interval '73 hours' WHERE id = ${conv}`;
    s.channels!.wake(t!.id);
    await waitFor(() => sentTo("+390006").length === 2, 10_000, "released line");
    expect(sentTo("+390006")[1]).toBe(T.released);
    const [row] = await sql`SELECT mode, handoff_resolved_at FROM conversations WHERE id = ${conv}`;
    expect(row!.handoff_resolved_at).not.toBeNull();
    const audit = await admin("GET", "/audit-log?action=conversations.release", undefined, 200);
    expect(audit.items.find((e: { target: { id: string } }) => e.target.id === conv)).toMatchObject({ actor: { type: "system", name: "channels" }, action: "conversations.release" });
    model.handler = null;
  });

  it("keeps a reply sent after the window and sends it when the person writes again", async () => {
    await play([msg("+390007", "Question one")]);
    await waitFor(() => sentTo("+390007").length === 1);
    const t = await threadOf("+390007");
    await sql`UPDATE channel_threads SET last_in_at = now() - interval '25 hours' WHERE id = ${t!.id}`;
    await admin("POST", `/conversations/${t!.conversation_id}/reply`, { content: "Your document is ready.", displayName: "Marco" }, 201);
    const kept = await waitFor(async () => {
      const c = await admin("GET", `/conversations/${t!.conversation_id}/channel`, undefined, 200);
      return c.waitingForContact && c;
    });
    expect(kept.items.at(-1)).toMatchObject({ kind: "reply", state: "kept" });
    expect(sentTo("+390007")).toHaveLength(1);
    // Releasing the conversation: the next message goes to the assistant again.
    await admin("POST", `/conversations/${t!.conversation_id}/release`, { resolve: true }, 200);
    await play([msg("+390007", "Hello again")]);
    const sent = await waitFor(() => sentTo("+390007").length >= 4 && sentTo("+390007"));
    expect(sent.slice(1)).toEqual(["Marco: Your document is ready.", T.released, "Answer to: Hello again"]);
  });

  it("stores a message that arrives after its window and does not answer it", async () => {
    const before = model.requests.length;
    await play([msg("+390008", "Sent four days ago", { sentAt: new Date(Date.now() - 4 * 86400_000).toISOString() })]);
    const t = await waitFor(async () => {
      const x = await threadOf("+390008");
      return x?.conversation_id && x;
    });
    await waitFor(async () => (await sql`SELECT 1 FROM messages WHERE conversation_id = ${t.conversation_id} AND content = 'Sent four days ago'`).length);
    await sleep(500);
    expect(model.requests.length).toBe(before);
    expect(sentTo("+390008")).toEqual([]);
    expect((await sql`SELECT state FROM channel_inbound WHERE thread_id = ${t.id}`)[0]!.state).toBe("late");
  });

  it("says once per conversation that a kind of message is not read", async () => {
    await play([msg("+390009", null, { kind: "image" })]);
    await play([msg("+390009", null, { kind: "video" })]);
    await play([msg("+390009", null, { kind: "audio" })]);
    await waitFor(() => sentTo("+390009").length === 2);
    await sleep(400);
    expect(sentTo("+390009")).toEqual([T.unread.image, T.unread.audio]);
  });

  it("splits a long answer between paragraphs and lists its sources under it", async () => {
    const src = await admin("POST", "/sources", { name: "Comune", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Registry office hours", url: "https://example.com/registry", content: "The registry office is open from 9 to 12, Monday to Friday." }, 200);
    const a = await admin("POST", "/assistants", { name: "Docs", sourceIds: [src.id], followUps: false, queryRewrite: false }, 201);
    const w = await channelWidget("Docs desk", { maxText: 1000 }, a.id);
    model.handler = async function* (r) {
      if (/long/.test(r.question)) {
        yield { type: "text", text: `${"a".repeat(600)}\n\n${"b".repeat(600)}\n\n${"c".repeat(300)}` };
        return;
      }
      yield { type: "text", text: "It is open from 9 to 12 [1]." };
    };
    await play([msg("+390010", "registry office hours")], { widget: w.id, secret: w.secret });
    const [answer] = await waitFor(() => sentTo("+390010", w.id).length === 1 && sentTo("+390010", w.id));
    expect(answer).toMatch(/It is open from 9 to 12 \[1\]\.\n\n1\. Registry office hours: https:\/\/example\.com\/registry$/);
    await play([msg("+390010", "a long answer please")], { widget: w.id, secret: w.secret });
    const all = await waitFor(() => sentTo("+390010", w.id).length === 3 && sentTo("+390010", w.id));
    expect(all.slice(1)).toEqual(["a".repeat(600), `${"b".repeat(600)}\n\n${"c".repeat(300)}`]);
    model.handler = null;
  });

  it("answers with quotes past the daily budget and with no model, like the widget", async () => {
    const src = await admin("POST", "/sources", { name: "Fees", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Fees", content: "An identity card costs 22 euros at the registry office." }, 200);
    const quotes = await admin("POST", "/assistants", { name: "Quotes", modelAlias: "quotes", sourceIds: [src.id], followUps: false, queryRewrite: false }, 201);
    const w = await channelWidget("No model", {}, quotes.id);
    const before = model.requests.length;
    await play([msg("+390011", "identity card cost")], { widget: w.id, secret: w.secret });
    const [a] = await waitFor(() => sentTo("+390011", w.id).length === 1 && sentTo("+390011", w.id));
    expect(a).toContain("22 euros");
    expect(model.requests.length).toBe(before);

    const budget = await admin("POST", "/assistants", { name: "Budget", sourceIds: [src.id], followUps: false, queryRewrite: false }, 201);
    const wb = await channelWidget("Budget", {}, budget.id);
    await admin("PATCH", `/widgets/${wb.id}`, { dailyTokenBudget: 1 }, 200);
    await sql`INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, input_tokens, output_tokens, finished_at)
      SELECT 'run_budget', ${tenantId}, c.id, ${wb.id}, m.id, 'completed', 'standard', 1, 50, 50, now()
      FROM conversations c JOIN messages m ON m.conversation_id = c.id WHERE c.widget_id = ${w.id} LIMIT 1`;
    await play([msg("+390012", "identity card cost")], { widget: wb.id, secret: wb.secret });
    const [b] = await waitFor(() => sentTo("+390012", wb.id).length === 1 && sentTo("+390012", wb.id));
    expect(b).toContain("22 euros");
    expect(model.requests.length).toBe(before);
  });

  it("sends one line for a failed answer", async () => {
    const a = await admin("POST", "/assistants", { name: "Flaky", modelAlias: "flaky", followUps: false, queryRewrite: false }, 201);
    const f = await channelWidget("Flaky", {}, a.id);
    await play([msg("+390013", "Will this fail?")], { widget: f.id, secret: f.secret });
    await waitFor(() => sentTo("+390013", f.id).length === 1);
    expect(sentTo("+390013", f.id)).toEqual([T.failed]);
  });

  it("sends one line for an answer interrupted by a restart", async () => {
    // A second process answers and is stopped in the middle (a restart).
    const other = createServices(cfg, { sql, log: createLogger("silent"), models: new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } }) });
    const hang = new ScriptModel("hang");
    hang.handler = async function* (r) {
      yield { type: "text", text: "Partial…" };
      await new Promise((_, no) => r.signal.addEventListener("abort", () => no(r.signal.reason)));
    };
    other.models.register(hang, ["standard"]);
    await other.bus.listen();
    const otherApp = createApp(other);
    await s.channels!.stop();
    other.channels!.start({ timing: { quietMs: 100, batchMaxMs: 400 } });
    await play([msg("+390014", "Interrupted?")], { app: otherApp });
    await waitFor(() => hang.requests.length === 1);
    await other.channels!.stop(100);
    await other.executor.shutdown(0);
    s.channels!.start({ timing: TIMING });
    // The stopped process records how the answer ended; if it could not, the reaper of a live one does (as in production).
    await waitFor(
      async () => {
        await s.executor.reapStale(4000);
        return sentTo("+390014").length === 1;
      },
      12_000,
      "failed line after restart",
    );
    expect(sentTo("+390014")).toEqual([T.failed]);
    model.handler = null;
    // Starting a second process and stopping it in the middle takes a while on a slow machine.
  }, 45_000);

  it("sends a text that waited across a restart, and tries a failed send again", async () => {
    simulatorLog.failNext(widgetId, { ok: false, retry: true, error: "HTTP 503" }, { ok: false, retry: true, error: "HTTP 503" });
    await play([msg("+390015", "Retry me")]);
    await waitFor(() => sentTo("+390015").length === 1, 10_000, "retried send");
    const row = await waitFor(async () => {
      const [r] = await sql`SELECT attempts, state FROM channel_outbound WHERE thread_id = (SELECT id FROM channel_threads WHERE address = '+390015')`;
      return r?.state === "sent" && r;
    });
    expect(row).toMatchObject({ attempts: 3, state: "sent" });

    // Waiting rows are sent by whichever process runs next.
    await s.channels!.stop();
    const t = await threadOf("+390015");
    await sql`INSERT INTO channel_outbound (id, tenant_id, widget_id, thread_id, conversation_id, source, kind, text)
      VALUES ('cout_restart', ${tenantId}, ${widgetId}, ${t!.id}, ${t!.conversation_id}, 'test:restart', 'reply', 'Waited across a restart')`;
    const fresh = new ChannelService(s);
    fresh.start({ timing: { quietMs: 250 } });
    await waitFor(() => sentTo("+390015").includes("Waited across a restart"));
    await fresh.stop();
    s.channels!.start({ timing: TIMING });
  });

  it("gives one conversation to a new sender whose messages reach two server processes at once", async () => {
    const other = createServices(cfg, { sql, log: createLogger("silent"), models: s.models });
    await other.bus.listen();
    const otherApp = createApp(other);
    other.channels!.start({ timing: { quietMs: 250, batchMaxMs: 1200 } });
    model.requests = [];
    await Promise.all([play([msg("+390016", "Part one")]), play([msg("+390016", "part two")], { app: otherApp })]);
    await waitFor(() => sentTo("+390016").length === 1);
    await sleep(600);
    expect(await sql`SELECT 1 FROM channel_threads WHERE address = '+390016'`).toHaveLength(1);
    expect(await sql`SELECT 1 FROM conversations WHERE subject_id = (SELECT 'channel:' || id FROM channel_threads WHERE address = '+390016')`).toHaveLength(1);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.question.split("\n").sort()).toEqual(["Part one", "part two"]);
    await other.channels!.stop();
    await other.executor.shutdown(100);
  });

  it("keeps two numbers on two widgets apart", async () => {
    const w2 = await channelWidget("Second number");
    await play([msg("+390017", "To the first")]);
    await play([msg("+390017", "To the second")], { widget: w2.id, secret: w2.secret });
    await waitFor(() => sentTo("+390017").length === 1 && sentTo("+390017", w2.id).length === 1);
    expect(sentTo("+390017")[0]).toContain("Answer to: To the first");
    expect(sentTo("+390017", w2.id)[0]).toContain("Answer to: To the second");
    const convs = await sql`SELECT c.widget_id FROM conversations c JOIN channel_threads t ON c.subject_id = 'channel:' || t.id WHERE t.address = '+390017'`;
    expect(convs.map((r) => r.widget_id).sort()).toEqual([widgetId, w2.id].sort());
  });

  it("refuses a false signature, an unknown widget and a disabled one, storing nothing", async () => {
    const raw = JSON.stringify({ messages: [msg("+390018", "forged")] });
    const forged = await app.request(`/v1/channels/${widgetId}/webhook`, { method: "POST", headers: { "x-simulator-signature": sign("not-the-secret", raw) }, body: raw });
    expect(forged.status).toBe(401);
    const unsigned = await app.request(`/v1/channels/${widgetId}/webhook`, { method: "POST", body: raw });
    expect(unsigned.status).toBe(401);
    expect((await play([msg("+390018", "x")], { widget: "wgt_unknown" })).status).toBe(404);
    const w = await channelWidget("Off");
    await admin("PUT", `/widgets/${w.id}/channel`, { provider: "simulator", enabled: false }, 200);
    expect((await play([msg("+390018", "x")], { widget: w.id, secret: w.secret })).status).toBe(404);
    expect(await sql`SELECT 1 FROM channel_threads WHERE address = '+390018'`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM channel_inbound WHERE text = 'forged'`).toHaveLength(0);
  });

  it("erases a person: conversations, thread, incoming and outgoing rows", async () => {
    await play([msg("+390019", "Delete me later")]);
    await waitFor(() => sentTo("+390019").length === 1);
    const t = await threadOf("+390019");
    const found = await admin("GET", "/channels/threads?address=390019", undefined, 200);
    expect(found.items).toEqual([expect.objectContaining({ id: t!.id, subjectId: `channel:${t!.id}`, address: "+390019" })]);
    const erased = await admin("DELETE", `/subjects/channel:${t!.id}`, undefined, 200);
    expect(erased).toMatchObject({ deletedConversations: 1, deletedChannelThreads: 1 });
    for (const table of ["channel_threads", "channel_inbound", "channel_outbound"]) {
      const rows = await sql`SELECT 1 FROM ${sql(table)} WHERE ${sql(table === "channel_threads" ? "id" : "thread_id")} = ${t!.id}`;
      expect(rows, table).toHaveLength(0);
    }
    expect(await sql`SELECT 1 FROM conversations WHERE subject_id = ${`channel:${t!.id}`}`).toHaveLength(0);
  });

  it("keeps another tenant out of a tenant's channels", async () => {
    await play([msg("+390020", "Tenant one only")]);
    await waitFor(() => sentTo("+390020").length === 1);
    const t = await threadOf("+390020");
    const other = await createTenant(sql, "Other");
    const k = generateAdminKey();
    await insertAdminKey(sql, other, "other", k.hash, k.prefix);
    expect((await admin("GET", "/channels/threads?address=390020", undefined, 200, k.key)).items).toEqual([]);
    await admin("GET", `/conversations/${t!.conversation_id}/channel`, undefined, 404, k.key);
    await admin("GET", `/widgets/${widgetId}/channel`, undefined, 404, k.key);
    await admin("PUT", `/widgets/${widgetId}/channel`, { provider: "simulator", enabled: false }, 404, k.key);
    const erased = await admin("DELETE", `/subjects/channel:${t!.id}`, undefined, 200, k.key);
    expect(erased).toMatchObject({ deletedConversations: 0, deletedChannelThreads: 0 });
    expect(await threadOf("+390020")).toBeTruthy();
  });

  it("keeps the connection working when SECRET_KEY is rotated", async () => {
    const newKey = "rotated-secret-key-0123456789abcdefghij";
    const rotatedCfg = loadConfig({ SECRET_KEY: newKey, SECRET_KEY_PREVIOUS: KEY, DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", PUBLIC_BASE_URL: "https://assistant.example.com" });
    const rotated = createServices(rotatedCfg, { sql, log: createLogger("silent"), models: s.models });
    const rotatedApp = createApp(rotated);
    expect((await play([msg("+390021", "Before rotation")], { app: rotatedApp })).status).toBe(200);
    const reports = await rotateSecrets(sql, keyring(deriveKey(newKey, "widget-secret-encryption"), [deriveKey(KEY, "widget-secret-encryption")]));
    expect(reports.find((r) => r.table === "channel_connections")).toMatchObject({ unreadable: 0 });
    expect(reports.find((r) => r.table === "channel_connections")!.rotated).toBeGreaterThan(0);
    const onlyNew = createServices(loadConfig({ SECRET_KEY: newKey, DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", PUBLIC_BASE_URL: "https://assistant.example.com" }), { sql, log: createLogger("silent"), models: s.models });
    expect((await play([msg("+390021", "After rotation")], { app: createApp(onlyNew) })).status).toBe(200);
    // The old key alone no longer reads it: the provider is told to try again later.
    expect((await play([msg("+390021", "Old key")])).status).toBe(503);
    // Back to the first key for the other tests.
    await rotateSecrets(sql, keyring(deriveKey(KEY, "widget-secret-encryption"), [deriveKey(newKey, "widget-secret-encryption")]));
  });

  it("never offers an action for signed-in users, declines one needing a confirmation, and never passes the number on", async () => {
    const signedIn = await admin("POST", "/actions", { name: "my_documents", title: "My documents", description: "List the user's documents", url: `${actionBase}/docs`, requireUser: true }, 201);
    const confirm = await admin("POST", "/actions", { name: "book_slot", title: "Book", description: "Book a slot", url: `${actionBase}/book`, confirm: true }, 201);
    const open = await admin("POST", "/actions", { name: "office_status", title: "Status", description: "Office status", url: `${actionBase}/status` }, 201);
    const hook = await admin("POST", "/webhooks", { url: `${actionBase}/hook`, events: ["conversation.created", "message.completed", "handoff.requested", "message.received"] }, 201);
    expect(hook.webhook.id).toBeTruthy();
    const a = await admin("POST", "/assistants", { name: "Actions", actionIds: [signedIn.id, confirm.id, open.id], followUps: false, queryRewrite: false }, 201);
    const w = await channelWidget("Actions desk", {}, a.id);
    const offered: string[][] = [];
    model.handler = async function* (r) {
      offered.push((r.tools ?? []).map((t) => t.name));
      const last = r.messages.at(-1);
      if (last?.role === "tool") {
        yield { type: "text", text: "Done what I could." };
        return;
      }
      if (/book/.test(r.question)) yield { type: "tool_call", call: { id: "b1", name: "book_slot", input: {} } };
      else yield { type: "tool_call", call: { id: "s1", name: "office_status", input: {} } };
    };
    const number = "+393331234567";
    await play([msg(number, "status of the office")], { widget: w.id, secret: w.secret });
    await waitFor(() => sentTo(number, w.id).length === 1);
    expect(offered[0]).toEqual(expect.arrayContaining(["book_slot", "office_status"]));
    expect(offered[0]).not.toContain("my_documents");
    await play([msg(number, "book a slot")], { widget: w.id, secret: w.secret });
    const sent = await waitFor(() => sentTo(number, w.id).length === 2 && sentTo(number, w.id), 10_000, "declined answer");
    expect(sent[1]).toBe(`Done what I could.\n\n${T.declined}`);
    expect(actionCalls.some((c) => c.startsWith("/book"))).toBe(false);
    expect(actionCalls.some((c) => c.startsWith("/status"))).toBe(true);
    const digits = number.replace("+", "");
    for (const c of actionCalls) expect(c).not.toContain(digits);
    const jobs = await sql<{ payload: unknown }[]>`SELECT payload FROM jobs WHERE type = 'deliver_webhook'`;
    expect(jobs.length).toBeGreaterThan(0);
    for (const j of jobs) expect(JSON.stringify(j.payload)).not.toContain(digits);
    const exported = await (await req("GET", "/v1/admin/conversations/export?days=1", { token: adminKey })).text();
    expect(exported).toContain("book a slot");
    expect(exported).not.toContain(digits);
    model.handler = null;
  });

  it("stops sending to a person who writes STOP, until they write again; a provider's block stops it too", async () => {
    await play([msg("+390022", "First")]);
    await waitFor(() => sentTo("+390022").length === 1);
    await play([msg("+390022", "STOP")]);
    await waitFor(() => sentTo("+390022").length === 2);
    expect(sentTo("+390022")[1]).toBe(T.stopped);
    const t = await threadOf("+390022");
    expect(t!.opted_out_at).not.toBeNull();
    await admin("POST", `/conversations/${t!.conversation_id}/reply`, { content: "Are you still there?", displayName: "Anna" }, 201);
    await waitFor(async () => (await sql`SELECT 1 FROM channel_outbound WHERE thread_id = ${t!.id} AND kind = 'reply' AND state = 'failed' AND error = 'opted_out'`).length);
    expect(sentTo("+390022")).toHaveLength(2);
    await admin("POST", `/conversations/${t!.conversation_id}/release`, { resolve: true }, 200);
    await play([msg("+390022", "Me again")]);
    await waitFor(() => sentTo("+390022").some((x) => x === "Answer to: Me again"));
    expect((await threadOf("+390022"))!.opted_out_at).toBeNull();

    simulatorLog.failNext(widgetId, { ok: false, retry: false, optedOut: true, error: "HTTP 403: blocked" });
    await play([msg("+390023", "Hello")]);
    await waitFor(async () => (await threadOf("+390023"))?.opted_out_at);
    expect(sentTo("+390023")).toEqual([]);
  });

  it("greets a person who opens the chat, with the suggested questions as buttons whose ids are opaque, and asks the one picked", async () => {
    const a = await admin("POST", "/assistants", { name: "Greeter", greeting: "Hi! How can I help?", suggestions: ["Opening hours", "Book an appointment"], followUps: false, queryRewrite: false }, 201);
    const w = await channelWidget("Greeter", { buttons: 3 }, a.id);
    await play([msg("+390024", null, { kind: "start" })], { widget: w.id, secret: w.secret });
    await waitFor(() => simulatorLog.sent(w.id).length === 1);
    const [greeting] = simulatorLog.sent(w.id);
    // No notice of its own: the built-in one.
    expect(greeting!.text).toBe(`${LANGUAGE_FILES.en.newAssistant.disclaimer}\nPrivacy notice: https://example.com/privacy\n\nHi! How can I help?`);
    expect(greeting!.choices.map((c) => c.label)).toEqual(["Opening hours", "Book an appointment"]);
    for (const c of greeting!.choices) expect(c.id).toMatch(/^c_[A-Za-z0-9_-]{12}$/);
    model.requests = [];
    await play([msg("+390024", greeting!.choices[0]!.id, { kind: "choice" })], { widget: w.id, secret: w.secret });
    await waitFor(() => simulatorLog.sent(w.id).length === 2);
    expect(model.requests.map((r) => r.question)).toEqual(["Opening hours"]);
    // Without buttons the options are numbered, and a number picks one.
    const n = await channelWidget("Numbered", { buttons: 0 }, a.id);
    await play([msg("+390025", null, { kind: "start" })], { widget: n.id, secret: n.secret });
    await waitFor(() => simulatorLog.sent(n.id).length === 1);
    expect(simulatorLog.sent(n.id)[0]!.text).toContain(`1. Opening hours\n2. Book an appointment\n\n${T.chooseNumber}`);
    await play([msg("+390025", "2")], { widget: n.id, secret: n.secret });
    await waitFor(() => model.requests.some((r) => r.question === "Book an appointment"));
  });

  it("tells the person to try later when the question could not be asked for a minute", async () => {
    const w = await channelWidget("Busy");
    const original = s.executor.reserve.bind(s.executor);
    s.executor.reserve = () => "busy";
    try {
      await play([msg("+390026", "Anyone?")], { widget: w.id, secret: w.secret });
      await waitFor(() => sentTo("+390026", w.id).length === 1, 10_000, "busy line");
      expect(sentTo("+390026", w.id)).toEqual([T.busy]);
    } finally {
      s.executor.reserve = original;
    }
  });
});
