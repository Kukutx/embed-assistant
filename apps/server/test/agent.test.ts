/**
 * Tools, confirmations, page tools, handoff, webhooks, privacy and insights,
 * end to end against Postgres (TEST_DATABASE_URL) and a local HTTP endpoint.
 */
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { JobWorker } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";
import { purgeExpired } from "../src/lib/retention.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { createServices } from "../src/services.js";
import { deliverWebhook } from "../src/webhooks/webhooks.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://shop.example";

/** A deterministic "LLM" that calls tools based on the question. */
class AgentModel implements ChatModel {
  readonly id = "agent";
  readonly provider = "test";
  readonly model = "agent";
  requests: ChatRequest[] = [];
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    this.requests.push(req);
    const last = req.messages.at(-1)!;
    const has = (n: string) => req.tools?.some((t) => t.name === n);
    if (last.role === "tool") {
      yield { type: "text", text: `Done: ${last.results.map((r) => `${r.isError ? "ERR " : ""}${r.content}`).join(" | ")}` };
    } else {
      const q = req.question;
      const call = (name: string, input: Record<string, unknown>) => ({ type: "tool_call" as const, call: { id: `tu_${name}_${this.requests.length}`, name, input } });
      const lookUp = /order of (\S+)/.exec(q);
      if (lookUp && has("get_order_status")) yield call("get_order_status", { orderId: lookUp[1]! });
      else if (/status of order/.test(q) && has("get_order_status")) yield call("get_order_status", { orderId: "A-42" });
      else if (/broken args/.test(q) && has("get_order_status")) yield call("get_order_status", {});
      else if (/cancel order/.test(q) && has("cancel_order")) {
        yield { type: "text", text: "Let me cancel it." };
        yield call("cancel_order", { orderId: "A-42", reason: "changed mind" });
      } else if (/my cart/.test(q) && has("get_cart")) yield call("get_cart", {});
      else if (/human/.test(q) && has("handoff_to_human")) yield call("handoff_to_human", { reason: "wants a person" });
      else if (/search harder/.test(q) && has("search_knowledge")) yield call("search_knowledge", { query: "warranty period" });
      else if (/zebracard, again/i.test(q) && has("search_knowledge")) yield call("search_knowledge", { query: "zebracard" });
      else yield { type: "text", text: `Answer to: ${q} [1]` };
    }
    yield { type: "usage", inputTokens: 10, outputTokens: 5 };
  }
}

/** Fast auxiliary model: query rewriting, follow-ups, summaries. */
class FastModel implements ChatModel {
  readonly id = "fast-test";
  readonly provider = "test";
  readonly model = "fast";
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    const sys = req.system;
    if (/standalone search query/.test(sys)) yield { type: "text", text: "refund policy duration" };
    else if (/follow-up questions/.test(sys)) yield { type: "text", text: "1. How do I request a refund?\n- What about exchanges?\n" };
    else if (/Summarize a support conversation/.test(sys)) yield { type: "text", text: "- Visitor wants a person" };
    else yield { type: "text", text: "?" };
  }
}

interface Hit {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

describe.skipIf(!DB)("agent features (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let server: Server;
  let base: string;
  const hits: Hit[] = [];
  const model = new AgentModel();
  let adminKey: string;
  let widgetId: string;
  let identitySecret: string;
  let webhookSecret: string;
  let assistantId: string;
  let worker: JobWorker;

  const req = (method: string, path: string, opts: { token?: string; body?: unknown; origin?: string | null } = {}) =>
    app.request(path, {
      method,
      headers: {
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.origin === null ? {} : { origin: opts.origin ?? ORIGIN }),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  const admin = (method: string, path: string, body?: unknown, key = adminKey) => req(method, `/v1/admin${path}`, { token: key, body, origin: null });
  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const session = async () =>
    (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "agent-test-abcdefghijklmnop" } }), 201)).token as string;
  const newConv = async (token: string) => (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
  const ask = async (token: string, conv: string, content: string, extra: Record<string, unknown> = {}) =>
    json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content, ...extra } }), 202);
  const waitEvent = async (runId: string, type: string, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rows = await sql<{ data: Record<string, any> }[]>`SELECT data FROM run_events WHERE run_id = ${runId} AND type = ${type} ORDER BY seq LIMIT 1`;
      if (rows[0]) return rows[0].data;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${type}`);
  };
  const allEvents = async (runId: string) => {
    await waitEvent(runId, "run.completed").catch(async () => {
      const rows = await sql`SELECT type, data FROM run_events WHERE run_id = ${runId} ORDER BY seq`;
      throw new Error(`run did not complete: ${JSON.stringify(rows)}`);
    });
    return sql<{ type: string; data: Record<string, any> }[]>`SELECT type, data FROM run_events WHERE run_id = ${runId} ORDER BY seq`;
  };

  beforeAll(async () => {
    server = createServer((rq, rs) => {
      let body = "";
      rq.on("data", (c) => (body += c));
      rq.on("end", () => {
        hits.push({ method: rq.method!, url: rq.url!, headers: rq.headers, body });
        if (rq.url!.startsWith("/orders/") && rq.method === "GET") {
          rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "shipped", eta: "tomorrow" }));
        } else if (rq.url!.endsWith("/cancel")) {
          rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ cancelled: true }));
        } else if (rq.url === "/hooks") {
          rs.writeHead(204).end();
        } else rs.writeHead(404).end("nope");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({
      SECRET_KEY: "test-secret-key-0123456789abcdefghijkl",
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      SERVE_WIDGET: "false",
      SERVE_CONSOLE: "false",
      OUTBOUND_ALLOW_PRIVATE_NETWORKS: "true",
    });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    models.register(model, ["agent"]);
    models.register(new FastModel(), ["fast"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);
    worker = new JobWorker(sql, s.log, {
      ingest_source: async () => {},
      run_eval: async () => {},
      deliver_webhook: (job) => deliverWebhook({ sql, key: s.secretsKey, log: s.log, allowPrivate: true }, job),
    });

    const tenantId = await createTenant(sql, "Agent");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
  });

  afterAll(async () => {
    server?.close();
    if (!sql) return;
    try {
      await s?.executor.shutdown(5000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("configures actions, a webhook and an agentic assistant", async () => {
    const src = await json(admin("POST", "/sources", { name: "Docs", type: "manual" }), 201);
    await json(admin("PUT", `/sources/${src.id}/documents`, { title: "Refund policy", content: "Refunds are possible within 30 days of purchase." }), 200);
    await json(admin("PUT", `/sources/${src.id}/documents`, { title: "Warranty", content: "The warranty period is two years for all devices." }), 200);

    await json(admin("POST", "/actions", { name: "search_knowledge", title: "x", description: "x", url: `${base}/x` }), 400);
    await json(admin("POST", "/actions", { name: "bad", title: "x", description: "x", url: "javascript:alert(1)" }), 400);
    const status = await json(
      admin("POST", "/actions", {
        name: "get_order_status",
        title: "Checking your order",
        description: "Look up the shipping status of an order by its id.",
        method: "GET",
        url: `${base}/orders/{orderId}`,
        parameters: { type: "object", properties: { orderId: { type: "string", minLength: 1 } }, required: ["orderId"] },
        headers: { Authorization: "Bearer shop-api-token" },
      }),
      201,
    );
    expect(status.headerNames).toEqual(["Authorization"]);
    expect(JSON.stringify(status)).not.toContain("shop-api-token");
    await json(admin("POST", "/actions", { name: "get_order_status", title: "dup", description: "dup", url: `${base}/x` }), 409);
    const cancel = await json(
      admin("POST", "/actions", {
        name: "cancel_order",
        title: "Cancelling your order",
        description: "Cancel an order.",
        method: "POST",
        url: `${base}/orders/{orderId}/cancel`,
        parameters: { type: "object", properties: { orderId: { type: "string" }, reason: { type: "string" } }, required: ["orderId"] },
        confirm: true,
      }),
      201,
    );
    const tested = await json(admin("POST", `/actions/${status.id}/test`, { arguments: { orderId: "T-1" } }), 200);
    expect(tested).toMatchObject({ status: 200, isError: false });
    expect(JSON.parse(tested.output)).toEqual({ status: "shipped", eta: "tomorrow" });

    const hook = await json(admin("POST", "/webhooks", { url: `${base}/hooks`, events: ["handoff.requested", "message.completed", "feedback.submitted", "conversation.created"] }), 201);
    expect(hook.secret).toMatch(/^whsec_/);
    webhookSecret = hook.secret;
    expect((await json(admin("POST", `/webhooks/${hook.webhook.id}/test`), 200)).ok).toBe(true);

    await json(admin("POST", "/assistants", { name: "x", actionIds: ["act_missing"] }), 400);
    const a = await json(
      admin("POST", "/assistants", {
        name: "Shop help",
        modelAlias: "agent",
        sourceIds: [src.id],
        actionIds: [status.id, cancel.id],
        // Handed over without asking first (1.0.47 `confirm: false`): the handoff and its webhook are tested here.
        handoff: { enabled: true, message: "Our team will email you.", url: "https://shop.example/contact", label: null, confirm: false },
        redactPii: true,
      }),
      201,
    );
    expect(a).toMatchObject({ followUps: true, queryRewrite: true, agenticSearch: true, clientTools: true, redactPii: true });
    assistantId = a.id;
    const w = await json(admin("POST", "/widgets", { assistantId: a.id, name: "Shop", allowedOrigins: [ORIGIN] }), 201);
    widgetId = w.widget.id;
    identitySecret = w.identitySecret;
    const cfg = await json(req("GET", `/v1/widgets/${widgetId}/config`), 200);
    expect(cfg.handoff).toEqual({
      enabled: true,
      url: "https://shop.example/contact",
      label: null,
      confirm: false,
      waitMinutes: 3,
      afterWait: "contacts",
      phone: null,
      email: null,
    });
  });

  it("calls a server action with signed requests and secret headers", async () => {
    const token = await session();
    const conv = await newConv(token);
    hits.length = 0;
    const run = await ask(token, conv, "What is the status of order A-42?");
    const evs = await allEvents(run.run.id);
    const types = evs.map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["tool.started", "tool.completed", "message.completed", "run.completed"]));
    // An answer from an action alone, with no passage, gets no follow-up questions.
    expect(types).not.toContain("message.suggestions");
    expect(evs.find((e) => e.type === "tool.started")!.data).toMatchObject({ name: "get_order_status", title: "Checking your order" });
    const answer = evs.find((e) => e.type === "message.completed")!.data.message;
    expect(answer.content).toContain('"status":"shipped"');

    const hit = hits.find((h) => h.url === "/orders/A-42")!;
    expect(hit.method).toBe("GET");
    expect(hit.headers.authorization).toBe("Bearer shop-api-token");
    const sig = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(hit.headers["ga-signature"]))!;
    const expected = createHmac("sha256", identitySecret).update(`${sig[1]}.GET.${base}/orders/A-42..`).digest("hex");
    expect(sig[2]).toBe(expected);
    expect(hit.headers["ga-user-id"]).toBeUndefined(); // anonymous, requireUser=false

    // The transcript sent to the model on step 2 carries the tool call and its result.
    const second = model.requests.at(-1)!;
    expect(second.messages.at(-2)).toMatchObject({ role: "assistant", toolCalls: [{ name: "get_order_status" }] });
    expect(second.messages.at(-1)).toMatchObject({ role: "tool" });

    const msgs = await json(req("GET", `/v1/conversations/${conv}/messages`, { token }), 200);
    expect(msgs.items.at(-1).suggestions ?? []).toHaveLength(0);
  });

  it("returns validation errors to the model instead of calling the endpoint", async () => {
    const token = await session();
    const conv = await newConv(token);
    hits.length = 0;
    const run = await ask(token, conv, "broken args please");
    const evs = await allEvents(run.run.id);
    expect(evs.find((e) => e.type === "message.completed")!.data.message.content).toMatch(/ERR Invalid arguments: orderId/);
    expect(hits).toHaveLength(0);
  });

  it("never sends a masked detail to an action", async () => {
    // Another visitor: the runs of this file stay under the per-visitor limit.
    const token = (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "masked-detail-abcdefghijklm" } }), 201)).token as string;
    const conv = await newConv(token);
    hits.length = 0;
    // The assistant masks personal data: the model only sees [email], and copies it into the call.
    const run = await ask(token, conv, "Look up the order of mario.rossi@example.com please");
    const evs = await allEvents(run.run.id);
    expect(model.requests.at(-2)!.question).toContain("[email]");
    expect(evs.some((e) => e.type === "tool.started")).toBe(false);
    expect(evs.find((e) => e.type === "message.completed")!.data.message.content).toMatch(/ERR Not done: the arguments contain \[email\].*hidden for privacy.*official form/s);
    expect(hits).toHaveLength(0);
  });

  it("asks the visitor before running a confirm action, and respects a refusal", async () => {
    const token = await session();
    const conv = await newConv(token);
    hits.length = 0;
    const run = await ask(token, conv, "Please cancel order A-42");
    const reqd = await waitEvent(run.run.id, "tool.input_required");
    expect(reqd).toMatchObject({ kind: "confirmation", name: "cancel_order", input: { orderId: "A-42" } });
    expect(hits).toHaveLength(0);
    await json(req("POST", `/v1/runs/${run.run.id}/tool-results`, { token, body: { callId: "call_unknown", approved: true } }), 404);
    await json(req("POST", `/v1/runs/${run.run.id}/tool-results`, { token, body: { callId: reqd.callId, approved: true } }), 204);
    await json(req("POST", `/v1/runs/${run.run.id}/tool-results`, { token, body: { callId: reqd.callId, approved: true } }), 409);
    const evs = await allEvents(run.run.id);
    const answer = evs.find((e) => e.type === "message.completed")!.data.message.content as string;
    // What the model wrote before the tool call was streamed, but the saved answer is what followed it.
    expect(evs.filter((e) => e.type === "message.delta").map((e) => e.data.text).join("")).toMatch(/^Let me cancel it\./);
    expect(answer).toMatch(/^Done: \{"cancelled":true\}/);
    const hit = hits.find((h) => h.url === "/orders/A-42/cancel")!;
    expect(JSON.parse(hit.body)).toEqual({ reason: "changed mind" });

    const run2 = await ask(token, conv, "Please cancel order A-42 again");
    const reqd2 = await waitEvent(run2.run.id, "tool.input_required");
    hits.length = 0;
    await json(req("POST", `/v1/runs/${run2.run.id}/tool-results`, { token, body: { callId: reqd2.callId, approved: false } }), 204);
    const evs2 = await allEvents(run2.run.id);
    expect(evs2.find((e) => e.type === "message.completed")!.data.message.content).toContain("declined");
    expect(hits).toHaveLength(0);
  });

  it("delegates page tools to the widget", async () => {
    const token = await session();
    const conv = await newConv(token);
    const run = await ask(token, conv, "What is in my cart?", {
      clientTools: [{ name: "get_cart", description: "Items in the visitor's cart", parameters: { type: "object", properties: {} } }],
    });
    const reqd = await waitEvent(run.run.id, "tool.input_required");
    expect(reqd).toMatchObject({ kind: "client", name: "get_cart" });
    // Someone else's session cannot answer.
    const other = (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "someone-else-abcdefghijklmn" } }), 201)).token;
    await json(req("POST", `/v1/runs/${run.run.id}/tool-results`, { token: other, body: { callId: reqd.callId, output: "x" } }), 404);
    await json(req("POST", `/v1/runs/${run.run.id}/tool-results`, { token, body: { callId: reqd.callId, output: { items: 2, total: "19.90 EUR" } } }), 204);
    const evs = await allEvents(run.run.id);
    expect(evs.find((e) => e.type === "message.completed")!.data.message.content).toContain('"total":"19.90 EUR"');
    // Invalid tool names are rejected up front.
    await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content: "x", clientTools: [{ name: "bad name", description: "x" }] } }), 400);
  });

  it("runs extra knowledge searches and keeps citation numbers stable", async () => {
    const token = await session();
    const conv = await newConv(token);
    const run = await ask(token, conv, "What is the refund window? Please search harder");
    const evs = await allEvents(run.run.id);
    const retrievals = evs.filter((e) => e.type === "retrieval.completed");
    expect(retrievals.length).toBe(2);
    const titles = retrievals.at(-1)!.data.sources.map((x: { title: string }) => x.title);
    expect(titles).toContain("Warranty");
    expect(retrievals.at(-1)!.data.sources.map((x: { index: number }) => x.index)).toEqual(titles.map((_: unknown, i: number) => i + 1));
    // An answer from passages gets follow-up questions, without the model's numbering and bullets.
    expect(evs.find((e) => e.type === "message.suggestions")!.data.suggestions).toEqual(["How do I request a refund?", "What about exchanges?"]);
    const msgs = await json(req("GET", `/v1/conversations/${conv}/messages`, { token }), 200);
    expect(msgs.items.at(-1).suggestions).toHaveLength(2);
    // The question shows its language: the search result ends with it (sources are often in another one).
    const turn = model.requests.at(-1)!.messages.at(-1)!;
    expect(turn.role === "tool" && turn.results[0]!.content).toMatch(/\n\n\(Answer in English, the language of the question\.\)$/);
  });

  it("gives a follow-up search the sections of a page it has not given yet", async () => {
    // One page in four sections on the same subject: the first search gives two of them (the limit per document).
    const [docs] = await sql<{ id: string }[]>`SELECT id FROM knowledge_sources WHERE name = 'Docs'`;
    const sections = ["at the registry office", "a passport and a photo", "22 euros at the desk", "within six working days"];
    const content = ["Requirements", "Documents", "Costs", "Times"].map((h, i) => `## ${h}\n\nThe zebracard: ${sections[i]}.`).join("\n\n");
    await json(admin("PUT", `/sources/${docs!.id}/documents`, { title: "Zebracard", content }), 200);
    const given = (text: string) => sections.filter((x) => text.includes(x));

    // In the widget: the search reads the two sections it did not give yet, and the citations hold all four.
    // A visitor of its own, so the runs of this file stay under the per-visitor limit.
    const token = (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "agent-test-follow-up-search-abcdef" } }), 201)).token as string;
    const conv = await newConv(token);
    // A short question, so its words are covered by each section and the first search finds two of them.
    const run = await ask(token, conv, "Zebracard, again?");
    const evs = await allEvents(run.run.id);
    const retrievals = evs.filter((e) => e.type === "retrieval.completed");
    expect(retrievals.map((e) => e.data.sources.length)).toEqual([2, 4]);
    expect(given(retrievals.at(-1)!.data.sources.map((x: { snippet: string }) => x.snippet).join(" "))).toEqual(sections);
    const turn = model.requests.at(-1)!.messages.at(-1)!;
    expect(turn.role === "tool" && given(turn.results[0]!.content)).toHaveLength(2);

    // In the console's preview (the answer without the widget), the same.
    const r = await json(admin("POST", "/assistants/preview", { assistantId, question: "Zebracard, again?" }), 200);
    expect(r.answer).not.toContain("No new passages");
    expect(given(r.answer)).toHaveLength(2);
  });

  it("rewrites follow-up questions for retrieval and redacts personal data", async () => {
    const token = await session();
    const conv = await newConv(token);
    await allEvents((await ask(token, conv, "Tell me about refunds")).run.id);
    const run = await ask(token, conv, "and for how long? mail me at jane.doe@example.com");
    expect(run.userMessage.content).toBe("and for how long? mail me at [email]");
    await allEvents(run.run.id);
    const [r] = await sql<{ retrieval_query: string; source_count: number }[]>`SELECT retrieval_query, source_count FROM runs WHERE id = ${run.run.id}`;
    // The rewrite, and the previous question with the short follow-up (a second search, by words), both masked.
    expect(r!.retrieval_query).toBe("refund policy duration | Tell me about refunds and for how long? mail me at [email]");
    expect(r!.source_count).toBeGreaterThan(0);
    expect(model.requests.at(-1)!.question).not.toContain("jane.doe");

    const [answer] = await sql<{ id: string }[]>`SELECT id FROM messages WHERE conversation_id = ${conv} AND role = 'assistant' ORDER BY created_at DESC LIMIT 1`;
    await json(req("POST", `/v1/messages/${answer!.id}/feedback`, { token, body: { rating: "down", comment: "wrong, write to jane.doe@example.com" } }), 204);
    const [fb] = await sql<{ feedback_comment: string }[]>`SELECT feedback_comment FROM messages WHERE id = ${answer!.id}`;
    expect(fb!.feedback_comment).toBe("wrong, write to [email]");
  });

  it("hands off to a human and delivers a signed webhook with the transcript", async () => {
    const token = await session();
    const conv = await newConv(token);
    // With something else to say (a request alone is handed over without asking the model).
    const run = await ask(token, conv, "Refund policy? A human, please.");
    const evs = await allEvents(run.run.id);
    expect(evs.find((e) => e.type === "handoff.requested")!.data).toEqual({ message: "Our team will email you.", url: "https://shop.example/contact", lang: "en" });
    // The search found the refund policy, and still no follow-up questions after a handoff.
    const [searched] = await sql<{ source_count: number }[]>`SELECT source_count FROM runs WHERE id = ${run.run.id}`;
    expect(searched!.source_count).toBeGreaterThan(0);
    expect(evs.some((e) => e.type === "message.suggestions")).toBe(false);
    const c = await json(req("GET", `/v1/conversations/${conv}`, { token }), 200);
    expect(c.handoffRequestedAt).toBeTruthy();

    // The visitor button on another conversation.
    const conv2 = await newConv(token);
    const h = await json(req("POST", `/v1/conversations/${conv2}/handoff`, { token, body: { reason: "call me +39 333 123 4567" } }), 200);
    expect(h.message).toBe("Our team will email you.");

    hits.length = 0;
    while (await worker.tick()) {
      /* drain the queue */
    }
    const deliveries = hits.filter((x) => x.url === "/hooks").map((x) => ({ x, payload: JSON.parse(x.body) }));
    const handoffs = deliveries.filter((d) => d.payload.type === "handoff.requested");
    expect(handoffs).toHaveLength(2);
    for (const { x } of deliveries) {
      const sig = createHmac("sha256", Buffer.from(webhookSecret.slice(6), "base64"))
        .update(`${x.headers["webhook-id"]}.${x.headers["webhook-timestamp"]}.${x.body}`)
        .digest("base64");
      expect(x.headers["webhook-signature"]).toBe(`v1,${sig}`);
    }
    const viaTool = handoffs.find((d) => d.payload.data.conversation.id === conv)!.payload.data;
    expect(viaTool).toMatchObject({ trigger: "assistant", reason: "wants a person", summary: "- Visitor wants a person" });
    expect(viaTool.transcript[0]).toMatchObject({ role: "user", content: "Refund policy? A human, please." });
    const viaButton = handoffs.find((d) => d.payload.data.conversation.id === conv2)!.payload.data;
    expect(viaButton).toMatchObject({ trigger: "visitor", reason: "call me [phone]" });
    expect(deliveries.some((d) => d.payload.type === "message.completed")).toBe(true);
    expect(deliveries.some((d) => d.payload.type === "conversation.created")).toBe(true);
  });

  it("reports insights", async () => {
    const ins = await json(admin("GET", "/insights?days=7"), 200);
    expect(ins.questions).toBeGreaterThan(5);
    expect(ins.handoffs).toBe(2);
    expect(ins.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: "get_order_status", calls: 3, errors: 2 })]));
    expect(ins.topQuestions.length).toBeGreaterThan(0);
    // Handed-off conversations are not counted as resolved by the assistant.
    const r = ins.resolution;
    expect(r.handedOff).toBeGreaterThanOrEqual(1); // a handoff before any answer is not an engaged conversation
    expect(r.resolved).toBeLessThanOrEqual(r.engaged - r.handedOff);
    expect(r.rate).toBeCloseTo(r.resolved / r.engaged);
  });

  it("compares outcomes with the previous period on the overview", async () => {
    const ins = await json(admin("GET", "/insights?days=7"), 200);
    const ov = await json(admin("GET", "/overview?days=7&tz=Europe/Rome"), 200);
    expect(ov.daily).toHaveLength(7);
    expect(ov.daily.reduce((n: number, d: { conversations: number }) => n + d.conversations, 0)).toBe(ov.current.conversations);
    expect(ov.current).toMatchObject({ conversations: ins.conversations, questions: ins.questions, handoffs: ins.handoffs, resolved: ins.resolution.resolved, engaged: ins.resolution.engaged });
    expect(ov.previous.conversations).toBe(0);
    // The previous period is the same calendar span 7 days earlier, in Rome's wall-clock time (daylight saving may change its length).
    const wall = (d: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Rome", dateStyle: "short", timeStyle: "medium" }).format(new Date(d));
    const weekBefore = (local: string) => new Date(Date.parse(`${local.replace(" ", "T")}Z`) - 7 * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
    expect(wall(ov.current.from)).toMatch(/ 00:00:00$/);
    expect(wall(ov.previous.from)).toBe(weekBefore(wall(ov.current.from)));
    expect(wall(ov.previous.to)).toBe(weekBefore(wall(ov.current.to)));
    expect(ov.attention.waitingHandoffs).toBe(2);
    expect(ov.attention.downvoted).toBe(ins.feedbackDown);
    expect(ov.attention.failedSources).toEqual([]);

    // A conversation from eight days ago counts in the previous period, not in the current one.
    const [moved] = await sql<{ id: string; created_at: Date }[]>`
      SELECT id, created_at FROM conversations WHERE assistant_id = ${assistantId} ORDER BY created_at LIMIT 1`;
    await sql`UPDATE conversations SET created_at = now() - interval '8 days' WHERE id = ${moved!.id}`;
    try {
      const after = await json(admin("GET", "/overview?days=7&tz=UTC"), 200);
      expect(after.previous.conversations).toBe(1);
      expect(after.current.conversations).toBe(ov.current.conversations - 1);
    } finally {
      await sql`UPDATE conversations SET created_at = ${moved!.created_at} WHERE id = ${moved!.id}`;
    }
    expect((await admin("GET", "/overview?days=0")).status).toBe(400);
    // Only IANA names: the database reads UTC offsets with the opposite sign, unknown zones are refused.
    for (const tz of ["%2B02:00", "-05:00", "not/a-zone"]) {
      const refused = await json(admin("GET", `/overview?days=7&tz=${tz}`), 400);
      expect(JSON.stringify(refused.error)).toContain("IANA time zone such as Europe/Rome, or UTC");
    }
  });

  it("answers with an unsaved configuration in the preview", async () => {
    const before = (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM conversations WHERE tenant_id = (SELECT tenant_id FROM assistants WHERE id = ${assistantId})`)[0]!.n;
    const saved = await json(admin("GET", `/assistants/${assistantId}`), 200);
    const r = await json(admin("POST", "/assistants/preview", { assistantId, draft: { instructions: "Always mention the preview marker XQ7." }, question: "How long do refunds take?" }), 200);
    expect(r.answer).toContain("Answer to:");
    expect(r.refused).toBe(false);
    expect(model.requests.at(-1)!.system).toContain("Always mention the preview marker XQ7.");
    // A draft guardrail applies at once; nothing is saved and no conversation is stored.
    const blocked = await json(admin("POST", "/assistants/preview", { assistantId, draft: { guardrails: { blockedTerms: ["refunds"] } }, question: "How long do refunds take?" }), 200);
    expect(blocked).toMatchObject({ refused: true, guardrail: { kind: "term" } });
    expect(await json(admin("GET", `/assistants/${assistantId}`), 200)).toMatchObject({ version: saved.version, instructions: saved.instructions });
    expect((await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM conversations WHERE tenant_id = (SELECT tenant_id FROM assistants WHERE id = ${assistantId})`)[0]!.n).toBe(before);
    // With masking on, the model gets the question masked, as from the widget.
    const masked = await json(admin("POST", "/assistants/preview", { assistantId, draft: { redactPii: true }, question: "Is mario.rossi@example.com registered?", history: [{ role: "user", content: "I am mario.rossi@example.com" }, { role: "assistant", content: "Hello." }] }), 200);
    expect(JSON.stringify(model.requests.at(-1)!.messages)).not.toContain("mario.rossi@example.com");
    expect(masked.answer).not.toContain("mario.rossi@example.com");
    // A new assistant can be tried before it exists; unknown references are refused as on save.
    const fresh = await json(admin("POST", "/assistants/preview", { draft: { name: "Draft", instructions: "New one.", modelAlias: "agent" }, question: "Hello there" }), 200);
    expect(fresh.answer).toContain("Answer to:");
    expect((await admin("POST", "/assistants/preview", { draft: { sourceIds: ["src_missing"] }, question: "Hi" })).status).toBe(400);
    expect((await admin("POST", "/assistants/preview", { assistantId: "ast_missing", question: "Hi" })).status).toBe(404);
    // The audit log records each preview without the questions asked in it.
    const audited = await sql<{ changes: unknown }[]>`SELECT changes FROM audit_log WHERE action = 'assistants.preview'`;
    expect(audited.length).toBeGreaterThanOrEqual(4);
    expect(audited.every((r) => r.changes === null)).toBe(true);
  });

  it("scopes API keys", async () => {
    const created = await json(admin("POST", "/keys", { name: "mcp client", scopes: ["mcp"], access: ["public"] }), 201);
    expect(created.key).toMatch(/^ga_mcp_/);
    expect((await admin("GET", "/assistants", undefined, created.key)).status).toBe(401);
    const adminCreated = await json(admin("POST", "/keys", { name: "ops", scopes: ["mcp"] }), 201);
    const list = await json(admin("GET", "/keys"), 200);
    expect(list.map((k: { name: string }) => k.name)).toEqual(expect.arrayContaining(["test", "mcp client", "ops"]));
    await json(admin("DELETE", `/keys/${adminCreated.apiKey.id}`), 204);
    expect((await json(admin("GET", "/keys"), 200)).length).toBe(list.length - 1);
  });

  it("deletes conversations permanently and applies retention", async () => {
    const token = await session();
    const conv = await newConv(token);
    await allEvents((await ask(token, conv, "hello there")).run.id);
    await json(req("DELETE", `/v1/conversations/${conv}`, { token }), 204);
    expect((await sql`SELECT 1 FROM messages WHERE conversation_id = ${conv}`).length).toBe(0);

    const old = await newConv(token);
    await sql`UPDATE conversations SET updated_at = now() - interval '40 days' WHERE id = ${old}`;
    expect(await purgeExpired(sql, 0)).toBe(0);
    await json(admin("PATCH", "/settings", { retentionDays: 30 }), 200);
    expect(await purgeExpired(sql, 0)).toBe(1);
    // The server's own defaults come with the settings, read-only (0 means none).
    expect((await json(admin("GET", "/settings"), 200)).serverDefaults).toEqual({ retentionDays: null, dailyTokenBudget: 2_000_000 });
    await json(admin("PATCH", "/settings", { serverDefaults: { retentionDays: 1 } }), 200);
    expect((await json(admin("GET", "/settings"), 200)).serverDefaults.retentionDays).toBeNull();

    const exported = await (await admin("GET", "/conversations/export?days=7")).text();
    const lines = exported.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.some((l: { messages: unknown[] }) => l.messages.length > 0)).toBe(true);

    // Right of access: one subject's conversations, whatever their age.
    const subject = "anon:agent-test-abcdefghijklmnop";
    const older = await newConv(token);
    await sql`UPDATE conversations SET updated_at = now() - interval '20 days' WHERE id = ${older}`;
    const mine = (await (await admin("GET", `/conversations/export?subjectId=${encodeURIComponent(subject)}`)).text())
      .trim().split("\n").map((l) => JSON.parse(l) as { id: string; subjectId: string });
    expect(mine.every((l) => l.subjectId === subject)).toBe(true);
    expect(mine.map((l) => l.id)).toContain(older);
    expect((await (await admin("GET", "/conversations/export?subjectId=anon:nobody")).text()).trim()).toBe("");

    const erased = await json(admin("DELETE", `/subjects/${encodeURIComponent(subject)}`), 200);
    expect(erased.deletedConversations).toBeGreaterThan(3);
    void assistantId;
  });
});
