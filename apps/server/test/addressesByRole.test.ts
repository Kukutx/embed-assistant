/**
 * Addresses that may carry a credential (a Slack webhook URL is one; an API or model server may take its key in the
 * path or query) are shown whole only to roles with config:write; the others see the origin, in every list and detail
 * API. Crawled sources show their whole address to every role: their pages are cited to visitors. Needs TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { createLoginCode, redeemLoginCode } from "../src/auth/console.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { originOnly } from "../src/lib/addresses.js";
import { createLogger } from "../src/lib/log.js";
import { createMcpServer } from "../src/mcp/servers.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;

// Example addresses whose path or query is the secret part.
const HOOK = "https://hooks.example.com/services/T0001/B0002/hooksecretpart";
const ACTION = "https://api.example.com/orders/{orderId}?api_key=actionsecretpart";
const MCP = "https://mcp.example.com/mcp/mcpsecretpart";
const API = "https://data.example.com/v1/news?token=apisecretpart";
const SITE = "https://www.example.com/news/";
const MODEL = "https://gateway.example.com/v1/modelsecretpart";
const SECRETS = /hooksecretpart|actionsecretpart|mcpsecretpart|apisecretpart|modelsecretpart/;

describe("originOnly", () => {
  it("keeps scheme, host and port, and nothing for what is not an address", () => {
    expect(originOnly(HOOK)).toBe("https://hooks.example.com");
    expect(originOnly("http://user:pass@127.0.0.1:8080/a?b#c")).toBe("http://127.0.0.1:8080");
    expect(originOnly(ACTION)).toBe("https://api.example.com");
    expect(originOnly("not an address")).toBe("");
  });
});

describe.skipIf(!DB)("addresses by role (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let mcpKey: string;
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};

  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    return { status: r.status, text, body: text ? JSON.parse(text) : null };
  };
  const admin = async (method: string, path: string, body?: unknown, status = 200) => {
    const r = await call(adminKey, method, path, body);
    expect(r.status, r.text).toBe(status);
    return r.body;
  };
  const as = (role: string) => (method: string, path: string, body?: unknown) => call(role === "owner" ? adminKey : tokens[role]!, method, path, body);

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const c = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(c, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    for (const role of ["admin", "editor", "analyst", "agent", "viewer"]) {
      const user = await admin("POST", "/users", { email: `${role}@example.com`, name: role, role }, 201);
      tokens[role] = (await redeemLoginCode(sql, await createLoginCode(sql, user.id), 1, { ip: null, userAgent: null }))!.token;
    }
    mcpKey = (await admin("POST", "/keys", { name: "ide", scopes: ["mcp"], access: ["public"] }, 201)).key;

    ids.hook = (await admin("POST", "/webhooks", { url: HOOK, events: ["handoff.requested"] }, 201)).webhook.id;
    ids.action = (await admin("POST", "/actions", { name: "ordine", title: "Ordine", description: "Stato di un ordine", method: "GET", url: ACTION }, 201)).id;
    // Stored without connecting: these tests make no outbound calls.
    ids.mcp = (await createMcpServer(sql, s.secretsKey, tenantId, { name: "remoto", title: "Remoto", url: MCP, headers: {}, confirm: true, requireUser: false, allowedTools: null, enabled: true })).id;
    ids.api = (await admin("POST", "/sources", { name: "Notizie", type: "api", url: API, config: { itemsPath: "data", fields: { title: "t", body: "b" } } }, 201)).id;
    ids.site = (await admin("POST", "/sources", { name: "Sito", type: "url", url: SITE }, 201)).id;
    ids.model = (await admin("POST", "/model-connections", { name: "Gateway", provider: "openai-compatible", baseUrl: MODEL, model: "m1", enabled: false }, 201)).id;
  });

  afterAll(async () => {
    if (!sql) return;
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  const ROLES = ["owner", "admin", "editor", "analyst", "agent", "viewer"];
  /** What each role is shown of each address: whole (the roles that may change it) or its origin. */
  const cases = [
    { what: "webhooks", whole: ["owner", "admin"], read: async (r: string) => (await as(r)("GET", "/webhooks")).body.find((w: { id: string }) => w.id === ids.hook).url, url: HOOK },
    { what: "actions (list)", whole: ["owner", "admin"], read: async (r: string) => (await as(r)("GET", "/actions")).body[0].url, url: ACTION },
    { what: "actions (one)", whole: ["owner", "admin"], read: async (r: string) => (await as(r)("GET", `/actions/${ids.action}`)).body.url, url: ACTION },
    { what: "MCP servers (list)", whole: ["owner", "admin"], read: async (r: string) => (await as(r)("GET", "/mcp-servers")).body[0].url, url: MCP },
    { what: "MCP servers (one)", whole: ["owner", "admin"], read: async (r: string) => (await as(r)("GET", `/mcp-servers/${ids.mcp}`)).body.url, url: MCP },
    { what: "api sources (list)", whole: ["owner", "admin"], read: async (r: string) => (await as(r)("GET", "/sources")).body.find((x: { id: string }) => x.id === ids.api).url, url: API },
    { what: "api sources (one)", whole: ["owner", "admin"], read: async (r: string) => (await as(r)("GET", `/sources/${ids.api}`)).body.url, url: API },
    { what: "AI model connections", whole: ["owner", "admin"], read: async (r: string) => (await as(r)("GET", "/model-connections")).body.find((x: { id: string }) => x.id === ids.model).baseUrl, url: MODEL },
    // Crawled sources: their pages are cited to visitors, so the address is whole for every role.
    { what: "website sources (list)", whole: ROLES, read: async (r: string) => (await as(r)("GET", "/sources")).body.find((x: { id: string }) => x.id === ids.site).url, url: SITE },
    { what: "website sources (one)", whole: ROLES, read: async (r: string) => (await as(r)("GET", `/sources/${ids.site}`)).body.url, url: SITE },
  ];

  for (const c of cases) {
    it(`${c.what}: whole for ${c.whole.join(", ")}, the origin for the other roles`, async () => {
      for (const role of ROLES) {
        expect(await c.read(role), `${c.what} as ${role}`).toBe(c.whole.includes(role) ? c.url : originOnly(c.url));
      }
    });
  }

  it("no list or detail a read-only role opens holds the rest of an address", async () => {
    for (const role of ["analyst", "agent", "viewer"]) {
      for (const path of ["/webhooks", "/actions", `/actions/${ids.action}`, "/mcp-servers", `/mcp-servers/${ids.mcp}`, "/model-connections", "/sources", `/sources/${ids.api}`, `/sources/${ids.site}`]) {
        const r = await as(role)("GET", path);
        expect(r.status, `${role} ${path}`).toBe(200);
        expect(r.text, `${role} ${path}`).not.toMatch(SECRETS);
      }
    }
  });

  it("an editor syncing an api source gets its origin back, and an MCP key lists the origin of an api source", async () => {
    const synced = await as("editor")("POST", `/sources/${ids.api}/sync`);
    expect(synced.status).toBe(202);
    expect(synced.body.url).toBe(originOnly(API));
    const r = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${mcpKey}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sources", arguments: {} } }),
    });
    const text = await r.text();
    expect(text).toContain("Notizie");
    expect(text).toContain(originOnly(API));
    expect(text).toContain(SITE);
    expect(text).not.toMatch(SECRETS);
  });
});
