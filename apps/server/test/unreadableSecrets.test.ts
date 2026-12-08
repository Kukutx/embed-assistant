/**
 * Stored secrets saved under another SECRET_KEY (a backup restored on a server with its own key):
 * each counts as missing, nothing crashes, the log says so once, the admin API marks it.
 * Everything is saved under one key, then used by a server with another.
 */
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT } from "jose";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { putSso } from "../src/auth/console.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { ingestSource } from "../src/knowledge/ingest.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { logUnreadableSecrets, unreadableSecrets } from "../src/ops/rotateSecrets.js";
import { createServices } from "../src/services.js";
import { deliverWebhook, signWebhook } from "../src/webhooks/webhooks.js";

const DB = process.env.TEST_DATABASE_URL;
const OLD = "old-secret-key-0123456789abcdefghijklmnop";
const NEW = "new-secret-key-0123456789abcdefghijklmnop";
const ORIGIN = "https://shop.example";
const MODEL_KEY = "sk-model-key-0123456789";
const SHOP_TOKEN = "Bearer shop-token-0123456789";
const SAVED = /saved secret cannot be read/;

/** Calls an action when asked about an order or a cart; then reports the tool results. */
class ToolModel implements ChatModel {
  readonly id = "tool-model";
  readonly provider = "test";
  readonly model = "tool";
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    const last = req.messages.at(-1)!;
    const has = (n: string) => req.tools?.some((t) => t.name === n);
    if (last.role === "tool") yield { type: "text", text: `Done: ${last.results.map((r) => `${r.isError ? "ERR " : ""}${r.content}`).join(" | ")}` };
    else if (/order/.test(req.question) && has("get_order")) yield { type: "tool_call", call: { id: "tu_order", name: "get_order", input: { orderId: "A-1" } } };
    else if (/cart/.test(req.question) && has("get_cart")) yield { type: "tool_call", call: { id: "tu_cart", name: "get_cart", input: {} } };
    else yield { type: "text", text: "Hello." };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

interface Hit {
  url: string;
  headers: IncomingMessage["headers"];
}

describe.skipIf(!DB)("stored secrets saved under another SECRET_KEY (postgres)", () => {
  let sql: Sql;
  let server: Server;
  let base: string;
  const hits: Hit[] = [];
  const made: Services[] = [];
  const lines: { msg: string; secret?: string; id?: string; [field: string]: unknown }[] = [];
  const captured = pino({ level: "warn" }, { write: (l: string) => void lines.push(JSON.parse(l)) });
  const tool = new ToolModel();
  let adminKey: string;
  let tenantId: string;
  const ids: Record<string, string> = {};
  let identitySecret: string;
  let webhookSecret: string;
  const apiConfig = { itemsPath: "data", fields: { id: "id", title: "name", body: "text" } };

  const build = (env: Record<string, string>, log = createLogger("silent")) => {
    const cfg = loadConfig({
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      SERVE_WIDGET: "false",
      SERVE_CONSOLE: "false",
      OUTBOUND_ALLOW_PRIVATE_NETWORKS: "true",
      INGEST_ALLOW_PRIVATE_NETWORKS: "true",
      ...env,
    });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], fast: ["extractive"] } });
    models.register(tool, ["agent"]);
    const s = createServices(cfg, { sql, log, models });
    made.push(s);
    const app = createApp(s);
    const call = async (method: string, path: string, opts: { token?: string; body?: unknown; origin?: boolean; status?: number } = {}) => {
      const res = await app.request(path, {
        method,
        headers: {
          ...(opts.origin ? { origin: ORIGIN } : {}),
          ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const text = await res.text();
      if (opts.status !== undefined) expect(res.status, text).toBe(opts.status);
      return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
    };
    const admin = async (method: string, path: string, body?: unknown, status?: number) => (await call(method, `/v1/admin${path}`, { token: adminKey, body, status })).body;
    return { s, app, call, admin };
  };
  type Built = ReturnType<typeof build>;
  let old: Built;
  let now: Built;
  let both: Built;

  const warnsFor = (id: string) => lines.filter((l) => SAVED.test(l.msg) && l.id === id).length;
  const userToken = (secret: string) =>
    new SignJWT({ sub: "user-1", exp: Math.floor(Date.now() / 1000) + 600 }).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode(secret));
  /** A new visitor's conversation on the widget; `ask` returns the answer of one run. */
  const visitor = async (b: Built, anonymousId: string) => {
    const session = (await b.call("POST", "/v1/sessions", { origin: true, body: { widgetId: ids.widget, anonymousId }, status: 201 })).body.token;
    const conv = (await b.call("POST", "/v1/conversations", { origin: true, token: session, body: {}, status: 201 })).body.id;
    return async (content: string) => {
      const run = (await b.call("POST", `/v1/conversations/${conv}/runs`, { origin: true, token: session, body: { content }, status: 202 })).body.run.id;
      const evs = await waitCompleted(run);
      expect(evs.map((e) => e.type)).toContain("run.completed");
      return evs.find((e) => e.type === "message.completed")!.data.message.content as string;
    };
  };
  /** True when an action's GET request carries a valid ea-signature made with `secret`. */
  const signedWith = (hit: Hit, secret: string) => {
    const sig = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(hit.headers["ea-signature"]));
    return !!sig && createHmac("sha256", secret).update(`${sig[1]}.GET.${base}${hit.url}..`).digest("hex") === sig[2];
  };
  const waitCompleted = async (runId: string) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const rows = await sql<{ type: string; data: Record<string, any> }[]>`SELECT type, data FROM run_events WHERE run_id = ${runId} ORDER BY seq`;
      if (rows.some((r) => r.type === "run.completed" || r.type === "run.failed")) return rows;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("the run did not finish");
  };

  beforeAll(async () => {
    server = createServer((rq, rs) => {
      rq.resume();
      rq.on("end", () => {
        hits.push({ url: rq.url!, headers: rq.headers });
        const json = (body: unknown) => rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
        if (rq.url === "/v1/models") return json({ object: "list", data: [{ id: "local-big" }] });
        if (rq.url === "/v1/chat/completions") {
          rs.writeHead(200, { "content-type": "text/event-stream" });
          rs.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello from the local model." } }] })}\n\n`);
          return rs.end("data: [DONE]\n\n");
        }
        if (rq.url!.startsWith("/orders/")) return json({ status: "shipped" });
        if (rq.url === "/cart") return json({ items: 2 });
        if (rq.url === "/catalog") return json({ data: [{ id: 1, name: "Alpha", text: "The first item of the catalog." }] });
        if (rq.url === "/hooks") return rs.writeHead(204).end();
        rs.writeHead(404).end("nope");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    tenantId = await createTenant(sql, "Restored");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;

    // Everything saved under the old key.
    old = build({ SECRET_KEY: OLD });
    ids.model = (await old.admin("POST", "/model-connections", { name: "Office GPU", provider: "openai-compatible", baseUrl: `${base}/v1`, model: "local-big", apiKey: MODEL_KEY }, 201)).id;
    const order = await old.admin("POST", "/actions", {
      name: "get_order", title: "Order", description: "Look up an order.", method: "GET", url: `${base}/orders/{orderId}`,
      parameters: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] }, headers: { Authorization: SHOP_TOKEN },
    }, 201);
    ids.action = order.id;
    const cart = await old.admin("POST", "/actions", { name: "get_cart", title: "Cart", description: "Read the cart.", method: "GET", url: `${base}/cart` }, 201);
    ids.cart = cart.id;
    const assistant = await old.admin("POST", "/assistants", {
      name: "Shop", modelAlias: "agent", actionIds: [order.id, cart.id], followUps: false, queryRewrite: false, agenticSearch: false,
    }, 201);
    const w = await old.admin("POST", "/widgets", { assistantId: assistant.id, name: "Shop site", allowedOrigins: [ORIGIN] }, 201);
    ids.widget = w.widget.id;
    identitySecret = w.identitySecret;
    ids.members = (await old.admin("POST", "/widgets", { assistantId: assistant.id, name: "Members area", allowedOrigins: [ORIGIN], access: "signed-in" }, 201)).widget.id;
    const hook = await old.admin("POST", "/webhooks", { url: `${base}/hooks`, events: ["conversation.created"] }, 201);
    ids.webhook = hook.webhook.id;
    webhookSecret = hook.secret;
    ids.mcp = (await old.admin("POST", "/mcp-servers", { name: "kb", title: "Our docs", url: `${base}/mcp`, headers: { Authorization: SHOP_TOKEN } }, 201)).id;
    ids.source = (await old.admin("POST", "/sources", { name: "Catalog", type: "api", url: `${base}/catalog`, config: { ...apiConfig, headers: { "X-Api-Key": "s3cret-value" } } }, 201)).id;
    await putSso(sql, old.s.secretsKey, tenantId, { enabled: true, issuer: `${base}/idp`, clientId: "console", clientSecret: "client-s3cret", allowedDomains: [], autoProvisionRole: null });

    // The same database on a server with another key.
    now = build({ SECRET_KEY: NEW }, captured);
    await now.s.bus.listen();
    both = build({ SECRET_KEY: NEW, SECRET_KEY_PREVIOUS: OLD });
    await both.s.bus.listen();
  });

  afterAll(async () => {
    server?.closeAllConnections?.();
    server?.close();
    if (!sql) return;
    try {
      for (const s of made) await s.executor.shutdown(2000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("logs each one once at start, by kind and id, never its value", async () => {
    expect(await logUnreadableSecrets(sql, now.s.secretsKey, captured)).toBe(8);
    expect(await logUnreadableSecrets(sql, now.s.secretsKey, captured)).toBe(8);
    const warned = lines.filter((l) => SAVED.test(l.msg));
    expect(warned.map((l) => l.secret).sort()).toEqual(["action", "mcp_server", "model_connection", "source", "sso", "webhook", "widget", "widget"]);
    expect(warned.map((l) => l.msg).every((m) => /SECRET_KEY/.test(m))).toBe(true);
    const text = JSON.stringify(lines);
    for (const value of [MODEL_KEY, SHOP_TOKEN, "s3cret-value", "client-s3cret", identitySecret]) expect(text).not.toContain(value);
    // Named; a webhook by its description, else its host (its full address may hold a token).
    expect(warned.find((l) => l.secret === "model_connection")).toMatchObject({ level: 40, name: "Office GPU", tenantId });
    expect(warned.find((l) => l.secret === "webhook")).toMatchObject({ name: new URL(base).host });
    expect(text).not.toContain(`${base}/hooks`);
    // The previous key reads them all.
    expect(await unreadableSecrets(sql, both.s.secretsKey)).toEqual([]);
    expect(await unreadableSecrets(sql, now.s.secretsKey, tenantId)).toHaveLength(8);
  });

  it("marks each one in the admin API (and nothing with the old key as SECRET_KEY_PREVIOUS)", async () => {
    for (const [b, unreadable] of [[now, true], [both, false]] as const) {
      expect((await b.admin("GET", "/model-connections", undefined, 200))[0]).toMatchObject({ id: ids.model, apiKeyUnreadable: unreadable, hasApiKey: true });
      const actions = await b.admin("GET", "/actions", undefined, 200);
      expect(actions.find((a: { id: string }) => a.id === ids.action).headersUnreadable).toBe(unreadable);
      expect(actions.find((a: { id: string }) => a.id === ids.cart).headersUnreadable).toBe(false);
      for (const w of await b.admin("GET", "/widgets", undefined, 200)) expect(w.identitySecretUnreadable).toBe(unreadable);
      expect((await b.admin("GET", "/webhooks", undefined, 200))[0].secretUnreadable).toBe(unreadable);
      expect((await b.admin("GET", "/mcp-servers", undefined, 200))[0].headersUnreadable).toBe(unreadable);
      expect((await b.admin("GET", "/sources", undefined, 200)).find((x: { id: string }) => x.id === ids.source).config.headersUnreadable).toBe(unreadable);
      expect(await b.admin("GET", "/sso", undefined, 200)).toMatchObject({ hasClientSecret: true, clientSecretUnreadable: unreadable });
    }
  });

  it("with the old key as SECRET_KEY_PREVIOUS, everything goes out with its credentials", async () => {
    hits.length = 0;
    const ask = await visitor(both, "previous-key-abcdefghijklmnop");
    expect(await ask("Where is my order?")).toBe('Done: {"status":"shipped"}');
    const order = hits.find((h) => h.url === "/orders/A-1")!;
    expect(order.headers.authorization).toBe(SHOP_TOKEN);
    expect(signedWith(order, identitySecret)).toBe(true);
    const job = { id: "job_0", tenant_id: tenantId, type: "deliver_webhook" as const, attempts: 0, payload: { webhookId: ids.webhook, eventId: "evt_0", event: "conversation.created", body: "{}" } };
    await deliverWebhook({ sql, key: both.s.secretsKey, log: captured, allowPrivate: true }, job);
    const hook = hits.find((h) => h.url === "/hooks")!;
    expect(hook.headers["webhook-signature"]).toBe(signWebhook(webhookSecret, "evt_0", Number(hook.headers["webhook-timestamp"]), "{}"));
    await both.admin("POST", `/mcp-servers/${ids.mcp}/test`, { tool: "search", arguments: {} }, 200);
    expect(hits.find((h) => h.url === "/mcp")!.headers.authorization).toBe(SHOP_TOKEN);
    expect(lines.filter((l) => SAVED.test(l.msg))).toHaveLength(8);
  });

  it("raises one health alert per kind, critical where visitors are affected", async () => {
    const r = await now.admin("GET", "/capacity", undefined, 200);
    const alerts = r.alerts.filter((a: { code: string }) => a.code === "secret_unreadable");
    const byKind = Object.fromEntries(alerts.map((a: { severity: string; params: { kind: string; count: number; names: string } }) => [a.params.kind, [a.severity, a.params.count, a.params.names]]));
    expect(byKind).toEqual({
      model_connection: ["critical", 1, "Office GPU"],
      widget: ["critical", 2, "Members area, Shop site"],
      action: ["critical", 1, "Order"],
      mcp_server: ["critical", 1, "Our docs"],
      source: ["warning", 1, "Catalog"],
      webhook: ["warning", 1, new URL(base).host],
      sso: ["warning", 1, `${base}/idp`],
    });
    expect((await both.admin("GET", "/capacity", undefined, 200)).alerts.some((a: { code: string }) => a.code === "secret_unreadable")).toBe(false);
  });

  it("leaves the model out, and its test and model list say why", async () => {
    await now.s.connections.refresh();
    await now.s.connections.refresh();
    const standard = async () => ((await now.admin("GET", "/models", undefined, 200)) as { alias: string; deployments: { id: string }[] }[]).find((m) => m.alias === "standard")!.deployments.map((d) => d.id);
    expect(await standard()).toEqual(["extractive"]);
    const before = hits.length;
    const probe = { provider: "openai-compatible", baseUrl: `${base}/v1`, model: "local-big", connectionId: ids.model };
    expect(await now.admin("POST", "/model-connections/test", probe, 200)).toMatchObject({ ok: false, code: "secret_unreadable", error: expect.stringMatching(/enter it again/) });
    expect((await now.admin("POST", "/model-connections/models", probe, 400)).error.details).toEqual({ reason: "secret_unreadable" });
    expect(hits.length).toBe(before);
    expect(warnsFor(ids.model!)).toBe(1);
    // Entered again: used again.
    expect(await now.admin("PATCH", `/model-connections/${ids.model}`, { apiKey: MODEL_KEY }, 200)).toMatchObject({ apiKeyUnreadable: false });
    expect(await standard()).toEqual([ids.model, "extractive"]);
  });

  it("the models sync warns once per connection, without a stack trace, and again only when its key changes", async () => {
    ids.second = (await old.admin("POST", "/model-connections", { name: "Second GPU", provider: "openai-compatible", baseUrl: `${base}/v1`, model: "local-big", apiKey: "sk-second-0123456789" }, 201)).id;
    const mine = () => lines.filter((l) => l.id === ids.second);
    // The sync runs every 15 seconds: three of them.
    for (let i = 0; i < 3; i++) await now.s.connections.refresh();
    expect(mine()).toHaveLength(1);
    expect(mine()[0]).toMatchObject({ level: 40, secret: "model_connection", name: "Second GPU", msg: expect.stringMatching(/enter it again in the console .*SECRET_KEY_PREVIOUS/) });
    expect(mine()[0]).not.toHaveProperty("err");
    expect(JSON.stringify(lines)).not.toMatch(/cannot be decrypted|"stack"/);
    // Saved again, still under the other key: one more line, then quiet again.
    await old.admin("PATCH", `/model-connections/${ids.second}`, { apiKey: "sk-second-other-0123456789" }, 200);
    for (let i = 0; i < 3; i++) await now.s.connections.refresh();
    expect(mine()).toHaveLength(2);
    await old.admin("DELETE", `/model-connections/${ids.second}`, undefined, 204);
  });

  it("refuses user tokens with the documented error, and still lets anonymous visitors in", async () => {
    const token = await userToken(identitySecret);
    const open = await now.call("POST", "/v1/sessions", { origin: true, body: { widgetId: ids.widget, userToken: token }, status: 401 });
    expect(open.body.error).toMatchObject({ code: "unauthorized", details: { reason: "secret_unreadable" } });
    const members = await now.call("POST", "/v1/sessions", { origin: true, body: { widgetId: ids.members, userToken: token }, status: 403 });
    expect(members.body.error).toMatchObject({ code: "sign_in_required", details: { reason: "secret_unreadable" } });
    await now.call("POST", "/v1/sessions", { origin: true, body: { widgetId: ids.widget, anonymousId: "restored-anon-abcdefghijklmnop" }, status: 201 });
    expect(warnsFor(ids.widget!)).toBe(1);
  });

  it("runs: no action is called without the widget's signature or its own headers", async () => {
    const ask = await visitor(now, "restored-runs-abcdefghijklmnop");
    hits.length = 0;
    // The widget's identity secret signs every action: none goes out unsigned.
    expect(await ask("Where is my order?")).toMatch(/^Done: ERR The widget's identity secret cannot be read .*rotate it/);
    expect(await ask("What is in my cart?")).toMatch(/^Done: ERR The widget's identity secret cannot be read/);
    expect(hits).toHaveLength(0);
    expect(warnsFor(ids.widget!)).toBe(1);
    // Rotated: actions with readable headers run, signed; the one with unreadable headers still is not called.
    const rotated = await now.admin("POST", `/widgets/${ids.widget}/rotate-secret`, undefined, 200);
    expect(await ask("Where is my order?")).toMatch(/^Done: ERR The action's saved headers cannot be read .*enter them again/);
    expect(hits).toHaveLength(0);
    expect(await ask("What is in my cart?")).toBe('Done: {"items":2}');
    expect(signedWith(hits.find((h) => h.url === "/cart")!, rotated.identitySecret)).toBe(true);
    expect(warnsFor(ids.action!)).toBe(1);
  });

  it("an action test says the headers must be entered again, and works once they are", async () => {
    hits.length = 0;
    const t = await now.admin("POST", `/actions/${ids.action}/test`, { arguments: { orderId: "T-1" } }, 200);
    expect(t).toMatchObject({ status: 0, isError: true, code: "secret_unreadable" });
    expect(hits).toHaveLength(0);
    expect(await now.admin("PATCH", `/actions/${ids.action}`, { headers: { Authorization: SHOP_TOKEN } }, 200)).toMatchObject({ headersUnreadable: false });
    expect(await now.admin("POST", `/actions/${ids.action}/test`, { arguments: { orderId: "T-1" } }, 200)).toMatchObject({ status: 200, isError: false });
    expect(hits.at(-1)!.headers.authorization).toBe(SHOP_TOKEN);
  });

  it("webhooks: the test and deliveries fail with a clear error until the secret is rotated", async () => {
    hits.length = 0;
    expect(await now.admin("POST", `/webhooks/${ids.webhook}/test`, undefined, 200)).toMatchObject({ ok: false, status: 0, code: "secret_unreadable", error: expect.stringMatching(/rotate it/) });
    const job = { id: "job_1", tenant_id: tenantId, type: "deliver_webhook" as const, attempts: 0, payload: { webhookId: ids.webhook, eventId: "evt_1", event: "conversation.created", body: "{}" } };
    const deps = { sql, key: now.s.secretsKey, log: captured, allowPrivate: true };
    await expect(deliverWebhook(deps, job)).rejects.toThrow(/signing secret cannot be read .*rotate it/);
    expect(hits).toHaveLength(0);
    expect(warnsFor(ids.webhook!)).toBe(1);
    const rotated = await now.admin("POST", `/webhooks/${ids.webhook}/rotate-secret`, undefined, 200);
    expect(rotated.webhook.secretUnreadable).toBe(false);
    await deliverWebhook(deps, job);
    expect(hits.map((h) => h.url)).toEqual(["/hooks"]);
  });

  it("MCP servers: refresh and tool tests report the stored headers, without calling the server", async () => {
    hits.length = 0;
    expect(await now.admin("POST", `/mcp-servers/${ids.mcp}/refresh`, undefined, 200)).toMatchObject({ headersUnreadable: true, lastErrorCode: "secret_unreadable", lastError: expect.stringMatching(/enter them again/) });
    expect(await now.admin("POST", `/mcp-servers/${ids.mcp}/test`, { tool: "search", arguments: {} }, 200)).toMatchObject({ isError: true, code: "secret_unreadable" });
    expect(hits).toHaveLength(0);
    expect(warnsFor(ids.mcp!)).toBe(1);
    // Readable again (the old key as SECRET_KEY_PREVIOUS): the stored "cannot be read" no longer shows.
    expect((await both.admin("GET", "/mcp-servers", undefined, 200))[0]).toMatchObject({ headersUnreadable: false, lastError: null, lastErrorCode: null });
  });

  it("API sources: the preview is a 400 and a sync fails with a clear message", async () => {
    const preview = await now.admin("POST", "/sources/test-api", { url: `${base}/catalog`, config: apiConfig, sourceId: ids.source }, 400);
    expect(preview.error).toMatchObject({ code: "bad_request", details: { reason: "secret_unreadable" } });
    await expect(ingestSource(now.s.ingest, tenantId, ids.source!)).rejects.toThrow(/API headers cannot be read/);
    const src = (await now.admin("GET", "/sources", undefined, 200)).find((x: { id: string }) => x.id === ids.source);
    expect(src).toMatchObject({ status: "failed", lastError: expect.stringMatching(/enter them again/) });
    expect(warnsFor(ids.source!)).toBe(1);
    // The old key as SECRET_KEY_PREVIOUS reads them.
    expect((await both.admin("POST", "/sources/test-api", { url: `${base}/catalog`, config: apiConfig, sourceId: ids.source }, 200)).itemCount).toBe(1);
  });

  it("single sign-on stops before the identity provider and says what to do", async () => {
    hits.length = 0;
    const start = await now.app.request("/auth/oidc/start");
    expect(start.status).toBe(302);
    expect(new URLSearchParams(start.headers.get("location")!.split("?")[1]).get("error")).toMatch(/enters its client secret again .*admin API keys still sign in/);
    expect(hits).toHaveLength(0);
  });

  it("a rotated identity secret signs users in again", async () => {
    const rotated = await now.admin("POST", `/widgets/${ids.widget}/rotate-secret`, undefined, 200);
    expect((await now.admin("GET", "/widgets", undefined, 200)).find((w: { id: string }) => w.id === ids.widget).identitySecretUnreadable).toBe(false);
    await now.call("POST", "/v1/sessions", { origin: true, body: { widgetId: ids.widget, userToken: await userToken(rotated.identitySecret) }, status: 201 });
    expect(lines.filter((l) => SAVED.test(l.msg) && l.id !== ids.second)).toHaveLength(8);
  });
});
