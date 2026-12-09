/**
 * Saved secrets (model API keys, MCP and action headers, the single sign-on client secret, api source headers)
 * are sent only to the origin (and, for models, the provider) they were saved for: a probe or a change that points
 * one elsewhere without the secret is refused with `secret_origin_changed`, and nothing reaches the other address.
 * A local receiver answers on two origins (127.0.0.1 and localhost) and records what it got. Needs TEST_DATABASE_URL.
 */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { clearOidcCaches } from "../src/auth/oidc.js";
import { loadConfig } from "../src/config.js";
import { encrypt } from "../src/lib/crypto.js";
import { secretMoves } from "../src/lib/storedSecrets.js";
import { placeholderInHost } from "../src/actions/actions.js";
import { readApiPages } from "../src/knowledge/connectors/jsonApi.js";
import { ApiSourceConfig } from "@m-ai-a/protocol";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;

// Throwaway values for this test only.
const KEY1 = "sk-test-saved-model-key-one";
const KEY2 = "sk-test-typed-model-key-two";
const MCP1 = "Bearer test-saved-mcp-token";
const MCP2 = "Bearer test-typed-mcp-token";
const ACT1 = "test-saved-action-secret";
const ACT2 = "test-typed-action-secret";
const SRC1 = "test-saved-source-secret";

/** What the receiver got: the host it was called as, and the headers that may carry a secret. */
interface Hit {
  host: string;
  path: string;
  secrets: string[];
}

describe("where a saved secret may go", () => {
  it("stays on its origin: scheme, host and port; an address that cannot be read moves", () => {
    expect(secretMoves("https://api.example.com/v1", "https://api.example.com/v2?x=1")).toBe(false);
    expect(secretMoves("https://api.example.com/v1", "http://api.example.com/v1")).toBe(true);
    expect(secretMoves("https://api.example.com/v1", "https://api.example.com:8443/v1")).toBe(true);
    expect(secretMoves("https://api.example.com/v1", "https://other.example.com/v1")).toBe(true);
    expect(secretMoves("http://[not an address/x", "https://other.example.com/")).toBe(true);
    expect(secretMoves("http://[not an address/x", "http://[not an address/x")).toBe(false);
    expect(secretMoves("https://api.example.com/v1", "not an address")).toBe(true);
  });

  it("an action address is read as the URL parser reads it: tabs and line breaks left out", () => {
    // Called directly: the address schema refuses these characters at save, the check does not depend on it.
    for (const gap of ["\t", "\n", "\r"]) {
      expect(placeholderInHost(`https:/${gap}/api.example.com%EF%B8%8{x}/v1`), JSON.stringify(gap)).toBe(true);
    }
    expect(placeholderInHost("https://api.example.com/v1/{id}")).toBe(false);
  });
});

describe.skipIf(!DB)("saved secrets stay with their origin (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let receiver: Server;
  let adminKey: string;
  /** The same receiver as two origins. */
  let A: string;
  let B: string;
  let port: number;
  const hits: Hit[] = [];

  const secretsOf = (h: IncomingHttpHeaders) =>
    [h.authorization, h["x-api-key"], h["x-secret"]].filter((v): v is string => typeof v === "string");
  /** Requests that carried `secret` (in any header that may hold one), by host. */
  const carried = (secret: string) => hits.filter((h) => h.secrets.some((v) => v.includes(secret))).map((h) => h.host);
  const hostOf = (origin: string) => new URL(origin).host;

  const admin = async (method: string, path: string, body?: unknown, status?: number) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  /** A 400 that names the saved secret's field with the stable reason. */
  const refusedAt = (res: { error: { code: string; details: { path: string; reason: string }[] } }, path: string) => {
    expect(res.error.code).toBe("bad_request");
    expect(res.error.details).toEqual([expect.objectContaining({ path, reason: "secret_origin_changed" })]);
  };

  beforeAll(async () => {
    receiver = createServer((rq, rs) => {
      const url = new URL(rq.url ?? "/", "http://x");
      const host = rq.headers.host ?? "";
      hits.push({ host, path: url.pathname, secrets: secretsOf(rq.headers) });
      rq.resume();
      rq.on("end", () => {
        if (url.pathname.endsWith("/.well-known/openid-configuration")) {
          const issuer = `http://${host}${url.pathname.replace(/\/\.well-known\/openid-configuration$/, "")}`;
          return void rs.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ["code"] }),
          );
        }
        if (url.pathname.endsWith("/models")) return void rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "m1" }] }));
        if (url.pathname.endsWith("/chat/completions")) {
          return void rs
            .writeHead(200, { "content-type": "text/event-stream" })
            .end(`data: ${JSON.stringify({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
        }
        // An API whose first page points to its second on the other origin.
        if (url.pathname === "/pages/1") return void rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: 1, name: "Uno", text: "Il primo elemento della lista." }], next: `${B}/pages/2` }));
        if (url.pathname === "/pages/2") return void rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: 2, name: "Due", text: "Il secondo elemento della lista." }] }));
        if (url.pathname.startsWith("/act")) return void rs.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
        rs.writeHead(404).end();
      });
    });
    // Both stacks, so that localhost answers whichever address it resolves to first.
    await new Promise<void>((r) => receiver.listen(0, r));
    port = (receiver.address() as AddressInfo).port;
    A = `http://127.0.0.1:${port}`;
    B = `http://localhost:${port}`;

    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const c = loadConfig({
      SECRET_KEY: "test-secret-key-0123456789abcdefghijkl",
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      SERVE_WIDGET: "false",
      SERVE_CONSOLE: "false",
      OUTBOUND_ALLOW_PRIVATE_NETWORKS: "true",
      INGEST_ALLOW_PRIVATE_NETWORKS: "true",
    });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(c, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
  });

  afterAll(async () => {
    receiver?.close();
    if (!sql) return;
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  beforeEach(() => {
    hits.length = 0;
  });

  it("model connections: a probe at another origin or provider never sends the saved key", async () => {
    const conn = await admin("POST", "/model-connections", { name: "Locale", provider: "openai-compatible", baseUrl: `${A}/v1`, model: "m1", apiKey: KEY1 }, 201);
    hits.length = 0;
    const probe = { connectionId: conn.id, provider: "openai-compatible", baseUrl: `${B}/v1`, model: "m1" };
    refusedAt(await admin("POST", "/model-connections/models", probe, 400), "apiKey");
    refusedAt(await admin("POST", "/model-connections/test", probe, 400), "apiKey");
    // Same address, another kind of server.
    refusedAt(await admin("POST", "/model-connections/models", { ...probe, provider: "anthropic", baseUrl: `${A}/v1` }, 400), "apiKey");
    refusedAt(await admin("POST", "/model-connections/test", { ...probe, provider: "anthropic", baseUrl: null }, 400), "apiKey");
    // The same host on another scheme or port is another origin.
    refusedAt(await admin("POST", "/model-connections/models", { ...probe, baseUrl: `https://127.0.0.1:${port}/v1` }, 400), "apiKey");
    refusedAt(await admin("POST", "/model-connections/models", { ...probe, baseUrl: `http://127.0.0.1:${port + 1}/v1` }, 400), "apiKey");
    expect(hits).toEqual([]);

    // The saved origin still works, on another path too.
    expect((await admin("POST", "/model-connections/models", { ...probe, baseUrl: `${A}/v2` }, 200)).models).toEqual(["m1"]);
    expect((await admin("POST", "/model-connections/test", { ...probe, baseUrl: `${A}/v1` }, 200)).ok).toBe(true);
    expect(carried(KEY1)).toEqual([hostOf(A), hostOf(A)]);

    // A key typed for the new address goes there.
    hits.length = 0;
    expect((await admin("POST", "/model-connections/models", { ...probe, apiKey: KEY2 }, 200)).models).toEqual(["m1"]);
    expect(carried(KEY2)).toEqual([hostOf(B)]);
    expect(carried(KEY1)).toEqual([]);
  });

  it("model connections: a change of origin or provider without a new key is refused", async () => {
    const conn = await admin("POST", "/model-connections", { name: "Spostata", provider: "openai-compatible", baseUrl: `${A}/v1`, model: "m1", apiKey: KEY1 }, 201);
    refusedAt(await admin("PATCH", `/model-connections/${conn.id}`, { baseUrl: `${B}/v1` }, 400), "apiKey");
    refusedAt(await admin("PATCH", `/model-connections/${conn.id}`, { provider: "anthropic", baseUrl: null }, 400), "apiKey");
    const [row] = await sql<{ base_url: string; provider: string; api_key_hint: string }[]>`SELECT base_url, provider, api_key_hint FROM model_connections WHERE id = ${conn.id}`;
    expect(row).toEqual({ base_url: `${A}/v1`, provider: "openai-compatible", api_key_hint: KEY1.slice(-4) });

    // Another path on the same origin keeps the key; a new origin with a new key, or without any key, is fine.
    expect(await admin("PATCH", `/model-connections/${conn.id}`, { baseUrl: `${A}/v2` }, 200)).toMatchObject({ baseUrl: `${A}/v2`, hasApiKey: true });
    expect(await admin("PATCH", `/model-connections/${conn.id}`, { baseUrl: `${B}/v1`, apiKey: KEY2 }, 200)).toMatchObject({ baseUrl: `${B}/v1`, hasApiKey: true });
    hits.length = 0;
    await admin("POST", "/model-connections/models", { connectionId: conn.id, provider: "openai-compatible", baseUrl: `${B}/v1` }, 200);
    expect(carried(KEY2)).toEqual([hostOf(B)]);
    expect(await admin("PATCH", `/model-connections/${conn.id}`, { baseUrl: `${A}/v1`, apiKey: null }, 200)).toMatchObject({ baseUrl: `${A}/v1`, hasApiKey: false });
    expect(carried(KEY1)).toEqual([]);
  });

  it("model connections: the check sees a key saved while the change waited", async () => {
    const conn = await admin("POST", "/model-connections", { name: "Concorrente", provider: "openai-compatible", baseUrl: `${B}/v1`, model: "m1" }, 201);
    // Another save puts a key on the saved address and holds the row until it commits.
    let commit!: () => void;
    const held = new Promise<void>((r) => (commit = r));
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => (locked = r));
    const other = sql.begin(async (tx) => {
      await tx`UPDATE model_connections SET base_url = ${`${A}/v1`}, api_key_enc = ${encrypt(s.secretsKey, KEY1)}, updated_at = now() WHERE id = ${conn.id}`;
      locked();
      await held;
    });
    await lockTaken;
    // This change read the row without a key: it moves the address back, without one.
    const change = admin("PATCH", `/model-connections/${conn.id}`, { baseUrl: `${B}/v1` });
    await new Promise((r) => setTimeout(r, 300));
    commit();
    await other;
    refusedAt(await change, "apiKey");
    const [row] = await sql<{ base_url: string }[]>`SELECT base_url FROM model_connections WHERE id = ${conn.id}`;
    expect(row!.base_url).toBe(`${A}/v1`);
  });

  it("MCP servers: a new origin needs the headers again", async () => {
    const mcp = await admin("POST", "/mcp-servers", { name: "remoto", title: "Remoto", url: `${A}/mcp`, headers: { Authorization: MCP1 } }, 201);
    expect(carried(MCP1)).toContain(hostOf(A));
    hits.length = 0;
    refusedAt(await admin("PATCH", `/mcp-servers/${mcp.id}`, { url: `${B}/mcp` }, 400), "headers");
    expect(hits).toEqual([]);
    expect(await admin("GET", `/mcp-servers/${mcp.id}`, undefined, 200)).toMatchObject({ url: `${A}/mcp`, headerNames: ["Authorization"] });

    await admin("PATCH", `/mcp-servers/${mcp.id}`, { url: `${A}/mcp2` }, 200);
    expect(carried(MCP1).length).toBeGreaterThan(0);
    expect(new Set(carried(MCP1))).toEqual(new Set([hostOf(A)]));
    hits.length = 0;
    await admin("PATCH", `/mcp-servers/${mcp.id}`, { url: `${B}/mcp`, headers: { Authorization: MCP2 } }, 200);
    expect(new Set(carried(MCP2))).toEqual(new Set([hostOf(B)]));
    expect(carried(MCP1)).toEqual([]);

    // Headers saved with an address that cannot be read go nowhere else either.
    const odd = await admin("POST", "/mcp-servers", { name: "illeggibile", title: "Illeggibile", url: "http://[not-an-address/mcp", headers: { Authorization: MCP1 } }, 201);
    hits.length = 0;
    refusedAt(await admin("PATCH", `/mcp-servers/${odd.id}`, { url: `${A}/mcp` }, 400), "headers");
    expect(hits).toEqual([]);
  });

  it("actions: a new origin needs the headers again; an address whose site comes from the arguments is refused", async () => {
    const act = await admin("POST", "/actions", { name: "ordine", title: "Ordine", description: "Stato di un ordine", method: "POST", url: `${A}/act`, headers: { "X-Secret": ACT1 } }, 201);
    refusedAt(await admin("PATCH", `/actions/${act.id}`, { url: `${B}/act` }, 400), "headers");
    expect(await admin("POST", `/actions/${act.id}/test`, { arguments: {} }, 200)).toMatchObject({ status: 200, isError: false });
    expect(carried(ACT1)).toEqual([hostOf(A)]);

    hits.length = 0;
    await admin("PATCH", `/actions/${act.id}`, { url: `${A}/act2` }, 200);
    await admin("POST", `/actions/${act.id}/test`, { arguments: {} }, 200);
    await admin("PATCH", `/actions/${act.id}`, { url: `${B}/act`, headers: { "X-Secret": ACT2 } }, 200);
    await admin("POST", `/actions/${act.id}/test`, { arguments: {} }, 200);
    expect(carried(ACT1)).toEqual([hostOf(A)]);
    expect(carried(ACT2)).toEqual([hostOf(B)]);

    hits.length = 0;
    // An address whose site comes from the arguments: the model would choose where the action calls. Refused with or
    // without headers, in the host, the port or the user part, also after more slashes than two (a URL parser skips
    // them); a placeholder in the path or query is fine.
    const hostRefused = (res: { error: { details: { path: string; reason: string }[] } }) =>
      expect(res.error.details).toEqual([expect.objectContaining({ path: "url", reason: "placeholder_in_host" })]);
    const anywhere = { name: "ovunque", title: "Ovunque", description: "Sito dagli argomenti", method: "POST" };
    const extraSlashes = [`http:///{host}:${port}/act`, `http:////{host}:${port}/act`];
    for (const url of [`http://{host}:${port}/act`, `http://127.0.0.1:{port}/act`, `http://{user}@127.0.0.1:${port}/act`, "https://{tenant}.example.com/api", `http://[{host}]:${port}/act`, ...extraSlashes]) {
      hostRefused(await admin("POST", "/actions", { ...anywhere, url }, 400));
      hostRefused(await admin("POST", "/actions", { ...anywhere, url, headers: { "X-Secret": ACT1 } }, 400));
      hostRefused(await admin("PATCH", `/actions/${act.id}`, { url }, 400));
    }
    const pathOnly = await admin("POST", "/actions", { ...anywhere, url: `${A}/act/{id}?q={query}` }, 201);
    // The site ends at the first `/`, `\` (read as `/`), `?` or `#`: a placeholder right after it is fine.
    const afterSite = ["https://api.example.com?q={q}", "https://api.example.com?{q}", "https://api.example.com#{f}", "https://api.example.com\\{id}"];
    for (const [i, url] of afterSite.entries()) await admin("POST", "/actions", { ...anywhere, name: `dopo-${i}`, url }, 201);
    // One saved so before 1.0.45 is not called, headers or not, and can still be renamed, turned off or fixed.
    for (const saved of [`http://{host}:${port}/act`, ...extraSlashes]) {
      await sql`UPDATE actions SET url = ${saved} WHERE id IN (${pathOnly.id}, ${act.id})`;
      for (const id of [pathOnly.id, act.id]) {
        expect(await admin("POST", `/actions/${id}/test`, { arguments: { host: "127.0.0.1" } }, 200), saved).toMatchObject({ status: 0, isError: true, code: "placeholder_in_host" });
      }
    }
    // A placeholder the URL parser hides once filled, behind a percent-encoded character the host drops (U+FE01,
    // U+E0101): filled twice it gives one site, yet `x: "1.1"` moves the call. Refused at save as text; one saved so
    // before is not called: with headers the guard on them says so, without headers the check as text.
    for (const url of [`http://127.0.0%EF%B8%8{x}:${port}/act`, `http://127.0.0%F3%A0%84%8{x}:${port}/act`]) {
      hostRefused(await admin("POST", "/actions", { ...anywhere, url }, 400));
      hostRefused(await admin("POST", "/actions", { ...anywhere, url, headers: { "X-Secret": ACT1 } }, 400));
      await sql`UPDATE actions SET url = ${url} WHERE id IN (${pathOnly.id}, ${act.id})`;
      expect(await admin("POST", `/actions/${act.id}/test`, { arguments: { x: "1.1" } }, 200), url).toMatchObject({ status: 0, isError: true, code: "secret_origin_changed" });
      expect(await admin("POST", `/actions/${pathOnly.id}/test`, { arguments: { x: "1.1" } }, 200), url).toMatchObject({ status: 0, isError: true, code: "placeholder_in_host" });
    }
    expect(hits).toEqual([]);
    await admin("PATCH", `/actions/${pathOnly.id}`, { title: "Rinominata", enabled: false }, 200);
    await admin("PATCH", `/actions/${pathOnly.id}`, { url: `${A}/act` }, 200);
    expect(await admin("POST", `/actions/${pathOnly.id}/test`, { arguments: {} }, 200)).toMatchObject({ status: 200, isError: false });
  });

  it("single sign-on: a new issuer origin needs the client secret again", async () => {
    clearOidcCaches();
    await admin("PUT", "/sso", { issuer: `${A}/realm`, clientId: "console", clientSecret: "test-saved-sso-secret" }, 200);
    refusedAt(await admin("PUT", "/sso", { issuer: `${B}/realm`, clientId: "console" }, 400), "clientSecret");
    expect(await admin("GET", "/sso", undefined, 200)).toMatchObject({ issuer: `${A}/realm`, hasClientSecret: true });
    expect(await admin("PUT", "/sso", { issuer: `${A}/other`, clientId: "console" }, 200)).toMatchObject({ issuer: `${A}/other`, hasClientSecret: true });
    expect(await admin("PUT", "/sso", { issuer: `${B}/realm`, clientId: "console", clientSecret: "test-typed-sso-secret" }, 200)).toMatchObject({ issuer: `${B}/realm`, hasClientSecret: true });
  });

  it("api sources: stored headers never follow a next-page link to another origin", async () => {
    const cfg = ApiSourceConfig.parse({ itemsPath: "data", fields: { id: "id", title: "name", body: "text" }, pagination: { type: "nextUrl", nextPath: "next" } });
    const ids: unknown[] = [];
    for await (const page of readApiPages(`${A}/pages/1`, cfg, { allowPrivate: true, headers: { "X-Api-Key": SRC1 }, maxItems: 10, sleep: async () => {} })) ids.push(...page.items.map((x) => (x as { id: number }).id));
    expect(ids).toEqual([1, 2]);
    expect(hits.map((h) => h.host)).toEqual([hostOf(A), hostOf(B)]);
    expect(carried(SRC1)).toEqual([hostOf(A)]);
  });

  it("api sources: a test at another origin is refused with the same reason, and sends nothing there", async () => {
    const config = { itemsPath: "data", fields: { id: "id", title: "name", body: "text" } };
    const src = await admin("POST", "/sources", { name: "Notizie", type: "api", url: `${A}/act/news`, config: { ...config, headers: { "X-Api-Key": SRC1 } } }, 201);
    hits.length = 0;
    refusedAt(await admin("POST", "/sources/test-api", { url: `${B}/act/news`, config, sourceId: src.id }, 400), "config.headers");
    expect(carried(SRC1)).toEqual([]);
  });
});
