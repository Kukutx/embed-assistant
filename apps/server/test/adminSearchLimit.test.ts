/**
 * The console's test search (GET /v1/admin/assistants/{id}/search) may call the embeddings model on every query:
 * it is limited per tenant (RATE_LIMIT_ADMIN_SEARCHES_PER_MINUTE), with 429 and Retry-After, before anything is
 * searched. Needs TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const LIMIT = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!DB)("admin search limit (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  /** Searches that reached the search models (each may call the embeddings model). */
  let searched = 0;

  /** A tenant with an assistant and two admin keys; `search` uses the first, `searchAsOther` the second. */
  const tenant = async (name: string) => {
    const id = await createTenant(sql, name);
    const keys = [generateAdminKey(), generateAdminKey()];
    for (const [i, k] of keys.entries()) await insertAdminKey(sql, id, `test ${i + 1}`, k.hash, k.prefix);
    const call = (key: string, path: string, init: RequestInit = {}) =>
      app.request(`/v1/admin${path}`, { ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...init.headers } });
    const r = await call(keys[0]!.key, "/assistants", { method: "POST", body: JSON.stringify({ name: "Help" }) });
    const assistant = (await r.json()) as { id: string };
    const search = (key: string) => (q: string) => call(key, `/assistants/${assistant.id}/search?q=${encodeURIComponent(q)}`);
    return { search: search(keys[0]!.key), searchAsOther: search(keys[1]!.key) };
  };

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
      RATE_LIMIT_ADMIN_SEARCHES_PER_MINUTE: String(LIMIT),
    });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    const forTenant = s.models.forTenant.bind(s.models);
    s.models.forTenant = (tenantId: string) => {
      const view = forTenant(tenantId);
      const searchFor = view.searchFor.bind(view);
      view.searchFor = (alias: string) => {
        searched++;
        return searchFor(alias);
      };
      return view;
    };
    app = createApp(s);
  });

  afterAll(async () => {
    if (!sql) return;
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("answers 429 with Retry-After past the tenant's searches a minute, for all its keys, before searching, and other tenants keep theirs", async () => {
    // The limit slides over the last minute, estimated from clock minutes: start well inside one.
    const second = new Date().getSeconds();
    if (second >= 55) await sleep((61 - second) * 1000);
    const a = await tenant("Comune A");
    const b = await tenant("Comune B");

    for (let i = 0; i < LIMIT; i++) expect((await a.search(`carta d'identità ${i}`)).status).toBe(200);
    expect(searched).toBe(LIMIT);
    const refused = await a.search("carta d'identità");
    expect(refused.status).toBe(429);
    const retryAfter = Number(refused.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    // Into the next minute, until enough of this one has slid out: up to 80 s here (3 searches, limit 3).
    expect(retryAfter).toBeLessThanOrEqual(120);
    expect(((await refused.json()) as { error: { code: string; details: unknown } }).error).toMatchObject({ code: "rate_limited", details: { limit: LIMIT, windowSeconds: 60 } });
    expect(searched).toBe(LIMIT);
    // The tenant's other keys share its limit.
    expect((await a.searchAsOther("carta d'identità")).status).toBe(429);
    expect(searched).toBe(LIMIT);

    // Per tenant: another tenant's admins still search.
    expect((await b.search("carta d'identità")).status).toBe(200);
    expect(searched).toBe(LIMIT + 1);
  }, 90_000);
});
