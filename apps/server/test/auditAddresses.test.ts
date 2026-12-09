/**
 * The audit log keeps no credential that sits inside an address (user-info, query values, fragment), whatever the
 * field and the object, and redacts fields by name only when the name says secret: a token budget stays readable.
 * Postgres parts need TEST_DATABASE_URL.
 */
import { randomBytes } from "node:crypto";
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
    // A scheme whose user-info the parser reads past a backslash: nothing of it is kept.
    expect(redactAddresses("postgres://mkpg:mkpw\\x@db.example.com/app")).toBe("postgres://[redacted]");
  });

  it("reads a value that is one address to its end, and the user-info after extra slashes", () => {
    // Quotes, braces and angle brackets in a query (OData, JSON filters, markup) do not end the address.
    expect(redactAddresses("https://shop.example.com/api?$filter=Type%20eq%20'News'&api_key=mkquote")).toBe(
      "https://shop.example.com/api?$filter=[redacted]&api_key=[redacted]",
    );
    expect(redactAddresses('https://shop.example.com/api?where={"t":"n"}&apikey=mkjson')).toBe("https://shop.example.com/api?where=[redacted]&apikey=[redacted]");
    expect(redactAddresses("https://shop.example.com/api?q=<b>&key=mkangle")).toBe("https://shop.example.com/api?q=[redacted]&key=[redacted]");
    // Braces around a value are not a template's placeholder.
    expect(redactAddresses('https://shop.example.com/api?filter={"token":"mkbrace"}')).toBe("https://shop.example.com/api?filter=[redacted]");
    // The URL parser skips any slashes and backslashes after "https://", and so does the redaction.
    expect(redactAddresses("https:///mkuser3:mkpass3@shop.example.com/api")).toBe("https:///shop.example.com/api");
    expect(redactAddresses("https://\\mkuserb:mkpassb@shop.example.com/api")).toBe("https://\\shop.example.com/api");
  });

  it("takes linear time on long text, and reads only the part of a long value that is kept", () => {
    // A long run of scheme characters that does not end in "://" while the text holds one: a search that tries
    // every word boundary of the run reads to its end each time (seconds at 200,000 characters).
    let t = performance.now();
    redactAddresses(`${"a.".repeat(100_000)} ://x`);
    expect(performance.now() - t).toBeLessThan(1000);

    const doc = `https://mkcut:mkcut@docs.example.com/x?k=mkcutq ${"a.".repeat(1_000_000)} ://x`;
    t = performance.now();
    const out = (redactForAudit({ content: doc }) as { content: string }).content;
    expect(performance.now() - t).toBeLessThan(1000);
    expect(out.startsWith("https://docs.example.com/x?k=[redacted] a.a.")).toBe(true);
    expect(out.endsWith(`… (${doc.length} chars)`)).toBe(true);
    expect(out).not.toContain("mkcut");

    // Cut inside an address's authority, the start of a credential would read as a host: that address goes.
    const words = "x".repeat(470);
    const inUserInfo = `${words} https://mkcutuser1234567890abcdef@host.example.com/x`;
    expect(redactForAudit(inUserInfo)).toBe(`${words} https… (${inUserInfo.length} chars)`);
    // Cut in its path, the address stays.
    const inPath = `${words} https://host.example.com/a/long/path/to/a/page`;
    expect(redactForAudit(inPath)).toBe(`${words} https://host.example.com/a/lo… (${inPath.length} chars)`);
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
  let tenantId: string;
  const platformToken = randomBytes(24).toString("hex");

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
    const cfg = loadConfig({
      SECRET_KEY: "test-secret-key-0123456789abcdefghijkl",
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      SERVE_WIDGET: "false",
      SERVE_CONSOLE: "false",
      PLATFORM_ADMIN_TOKEN: platformToken,
    });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Audit");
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

  it("keeps no marker of an address with quotes, braces or angle brackets in its query, or slashes before its user-info", async () => {
    const shapes = (m: string) => [
      `https://shop.example.com/api?$filter=Type%20eq%20'News'&api_key=${m}quote`,
      `https://shop.example.com/api?where={"t":"n"}&apikey=${m}json`,
      `https://shop.example.com/api?q=<b>&key=${m}angle`,
      `https:///${m}user3:${m}pass3@shop.example.com/api`,
      `https://\\${m}userb:${m}passb@shop.example.com/api`,
    ];
    const kinds: Record<string, (url: string, i: number) => [string, unknown]> = {
      action: (url, i) => ["/actions", { name: `shape_${i}`, title: "Shape", description: "d", url }],
      api: (url, i) => ["/sources", { name: `Api ${i}`, type: "api", url, config: { itemsPath: "data", fields: { title: "title", body: "text" } } }],
      feed: (url, i) => ["/sources", { name: `Feed ${i}`, type: "suggestions", url, access: ["public"] }],
      mcp: (url, i) => ["/mcp-servers", { name: `shape_${i}`, title: "M", url, confirm: false }],
      webhook: (url) => ["/webhooks", { url, events: ["handoff.requested"] }],
      model: (url, i) => ["/model-connections", { name: `Shape ${i}`, provider: "openai-compatible", baseUrl: url, model: "m1" }],
    };
    let i = 0;
    for (const [kind, make] of Object.entries(kinds)) {
      for (const url of shapes(`mk${kind}`)) {
        const [path, body] = make(url, ++i);
        await admin("POST", path, body, 201);
      }
    }
    const stored = JSON.stringify(await sql`SELECT action, changes FROM audit_log`);
    for (const kind of Object.keys(kinds)) expect(stored).not.toContain(`mk${kind}`);
  }, 60_000);

  it("redacts the platform operator's changes to a tenant", async () => {
    const r = await app.request(`/v1/platform/tenants/${tenantId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${platformToken}`, "content-type": "application/json" },
      body: JSON.stringify({ metadata: { crm: "https://mkpu:mkpp@crm.example.com/x?id=mkpq", crmToken: "mkpt" } }),
    });
    expect(r.status, await r.text()).toBe(200);
    const [row] = await sql<{ changes: unknown }[]>`SELECT changes FROM audit_log WHERE action = 'tenant.update'`;
    expect(row!.changes).toEqual({ metadata: { crm: "https://crm.example.com/x?id=[redacted]", crmToken: "[redacted]" } });
  });

  it("keeps a widget's token budget readable", async () => {
    const assistant = await admin("POST", "/assistants", { name: "Help" }, 201);
    await admin("POST", "/widgets", { assistantId: assistant.id, name: "Site", dailyTokenBudget: 50_000 }, 201);
    const [row] = await sql<{ changes: { dailyTokenBudget: unknown } }[]>`SELECT changes FROM audit_log WHERE action = 'widgets.create'`;
    expect(row!.changes.dailyTokenBudget).toBe(50_000);
  });
});
