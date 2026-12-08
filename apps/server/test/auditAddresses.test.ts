/**
 * The audit log keeps no credential that sits inside an address (user-info, query values, fragment), whatever the
 * field and the object, and redacts fields by name only when the name says secret: a token budget stays readable.
 * Postgres parts need TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { redactAddresses, redactForAudit } from "../src/lib/audit.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;

describe("addresses in the audit log", () => {
  it("drops the user-info part and every query value and fragment, keeping the address's shape", () => {
    expect(redactAddresses("https://mkuser:mkpass@api.example.com/v1/items?key=mkkey&page=2&flag#mkfrag")).toBe(
      "https://api.example.com/v1/items?key=[redacted]&page=[redacted]&[redacted]#[redacted]",
    );
    expect(redactAddresses("https://mktoken@api.example.com")).toBe("https://api.example.com");
    expect(redactAddresses("HTTP://u:p@[::1]:8080/a@b/c?x=")).toBe("HTTP://[::1]:8080/a@b/c?x=");
    expect(redactAddresses("wss://u:p@stream.example.com/socket?sig=mksig")).toBe("wss://stream.example.com/socket?sig=[redacted]");
    // Plain addresses stay as they are.
    expect(redactAddresses("https://www.example.com/servizi/anagrafe")).toBe("https://www.example.com/servizi/anagrafe");
    expect(redactAddresses("no address here: user@example.com")).toBe("no address here: user@example.com");
  });

  it("finds addresses inside text and keeps a template's placeholders", () => {
    expect(redactAddresses("Read https://a.example.com/x?token=mk1 and then https://u:mk2@b.example.com/y.")).toBe(
      "Read https://a.example.com/x?token=[redacted] and then https://b.example.com/y.",
    );
    expect(redactAddresses("https://example.com/news/{{id}}?lang={{lang}}&key=mk3")).toBe("https://example.com/news/{{id}}?lang={{lang}}&key=[redacted]");
    expect(redactAddresses("https://{host}/orders/{id}?apikey=mk4")).toBe("https://{host}/orders/{id}?apikey=[redacted]");
  });

  it("keeps only the scheme of an address whose parts cannot be told apart", () => {
    // Unencoded "?" and "#" in a password: the URL parser refuses it, so where the host starts is unsure.
    expect(redactAddresses("https://user:mk?pa#ss@host.example.com/x")).toBe("https://[redacted]");
    expect(redactAddresses("see https://user:mk/pass@host.example.com/x")).toBe("see https://[redacted]");
  });

  it("redacts every secret field and keeps counts and limits of tokens", () => {
    const out = redactForAudit({
      dailyTokenBudget: 2_000_000,
      firstTokenTimeoutMs: 30_000,
      inputTokens: 12,
      contextTokens: 8192,
      token: "mk-a",
      userToken: "mk-b",
      access_token: "mk-c",
      "X-Auth-Token": "mk-d",
      refreshToken: "mk-e",
      apiKey: "mk-f",
      api_key: "mk-g",
      clientSecret: "mk-h",
      identitySecret: "mk-i",
      secret: "mk-j",
      password: "mk-k",
      passwd: "mk-l",
      authorization: "mk-m",
      credentials: "mk-n",
      cookie: "mk-o",
      privateKey: "mk-p",
      headers: { "X-Anything": "mk-q" },
    }) as Record<string, unknown>;
    expect(out).toMatchObject({ dailyTokenBudget: 2_000_000, firstTokenTimeoutMs: 30_000, inputTokens: 12, contextTokens: 8192 });
    expect(JSON.stringify(out)).not.toMatch(/mk-/);
  });
});

describe.skipIf(!DB)("addresses in the audit log of each object (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;

  const admin = async (method: string, path: string, body: unknown, status: number) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return JSON.parse(text) as { id: string; webhook?: { id: string } };
  };
  /** An address with a marker in its user-info, its query and its fragment. */
  const marked = (m: string, host: string) => `https://${m}user:${m}pass@${host}/path?key=${m}key&page=2#${m}frag`;

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Audit");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "ci-bot", k.hash, k.prefix);
    adminKey = k.key;
  });

  afterAll(async () => {
    if (!sql) return;
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("keeps no marker of an address's user-info, query or fragment, creating and changing each kind of object", async () => {
    const action = await admin("POST", "/actions", { name: "lookup", title: "Lookup", description: "Look an order up", url: marked("act1", "shop.example.com") }, 201);
    await admin("PATCH", `/actions/${action.id}`, { url: marked("act2", "shop.example.com") }, 200);
    const site = await admin("POST", "/sources", { name: "Sito", type: "website", url: marked("src1", "www.example.com") }, 201);
    await admin("PATCH", `/sources/${site.id}`, { url: marked("src2", "www.example.com") }, 200);
    const mcp = await admin("POST", "/mcp-servers", { name: "kb", title: "Docs", url: marked("mcp1", "127.0.0.1:9"), confirm: false }, 201);
    await admin("PATCH", `/mcp-servers/${mcp.id}`, { url: marked("mcp2", "127.0.0.1:9") }, 200);
    const hook = await admin("POST", "/webhooks", { url: marked("hook1", "hooks.example.com"), events: ["handoff.requested"] }, 201);
    await admin("PATCH", `/webhooks/${hook.webhook!.id}`, { url: marked("hook2", "hooks.example.com") }, 200);
    const model = await admin("POST", "/model-connections", { name: "Gateway", provider: "openai-compatible", baseUrl: marked("llm1", "llm.example.com"), model: "m1" }, 201);
    await admin("PATCH", `/model-connections/${model.id}`, { baseUrl: marked("llm2", "llm.example.com") }, 200);

    const rows = await sql<{ action: string; changes: unknown }[]>`SELECT action, changes FROM audit_log ORDER BY id`;
    expect(rows.map((r) => r.action)).toEqual([
      "actions.create", "actions.update", "sources.create", "sources.update", "mcp-servers.create", "mcp-servers.update",
      "webhooks.create", "webhooks.update", "model-connections.create", "model-connections.update",
    ]);
    const stored = JSON.stringify(rows);
    for (const m of ["act1", "act2", "src1", "src2", "mcp1", "mcp2", "hook1", "hook2", "llm1", "llm2"]) expect(stored).not.toContain(m);
    // Who changed which address stays readable.
    expect(rows[0]!.changes).toMatchObject({ url: "https://shop.example.com/path?key=[redacted]&page=[redacted]#[redacted]" });
    expect(rows[9]!.changes).toMatchObject({ baseUrl: "https://llm.example.com/path?key=[redacted]&page=[redacted]#[redacted]" });
  }, 60_000);

  it("keeps a widget's token budget readable", async () => {
    const assistant = await admin("POST", "/assistants", { name: "Help" }, 201);
    await admin("POST", "/widgets", { assistantId: assistant.id, name: "Site", dailyTokenBudget: 50_000 }, 201);
    const [row] = await sql<{ changes: { dailyTokenBudget: unknown } }[]>`SELECT changes FROM audit_log WHERE action = 'widgets.create'`;
    expect(row!.changes.dailyTokenBudget).toBe(50_000);
  });
});
