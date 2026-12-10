/**
 * Tests of an API or feed source's settings (POST /sources/test-api, /sources/test-feed) end soon, as a person waits
 * for them: no retries, at most TEST_MAX_REQUESTS requests with redirects, one time limit for the whole test, and
 * SOURCE_TESTS_PER_MINUTE tests a minute per tenant.
 * Postgres parts need TEST_DATABASE_URL.
 */
import { createServer, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ApiSourceConfig } from "@m-ai-a/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import { SOURCE_TESTS_PER_MINUTE } from "../src/http/routes/admin.js";
import type { Services } from "../src/http/env.js";
import { ApiThrottled, previewApi, TEST_MAX_REQUESTS, testLimits, type ApiReadConfig } from "../src/knowledge/connectors/jsonApi.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";
import { readFeed } from "../src/suggestions/feed.js";

const DB = process.env.TEST_DATABASE_URL;
/** Pages of the feed: one question each, every page reached through a redirect. */
const FEED_PAGES = 30;

/** Requests by path. */
const hits = new Map<string, number>();
const hit = (path: string) => hits.set(path, (hits.get(path) ?? 0) + 1);
const total = () => [...hits.values()].reduce((a, b) => a + b, 0);
/** Responses of /hang, ended when the suite ends. */
const hanging: ServerResponse[] = [];

let site: Server;
let base: string;

const cfg = (c: unknown): ApiReadConfig => ApiSourceConfig.parse(c);
const news = cfg({ itemsPath: "data", fields: { title: "title", body: "text" } });
const feed = { itemsPath: "items", pagination: { type: "nextUrl" as const, nextPath: "next" } };

beforeAll(async () => {
  site = createServer((rq, rs) => {
    const u = new URL(rq.url ?? "/", "http://x");
    hit(u.pathname);
    const p = Number(u.searchParams.get("p") ?? 1);
    switch (u.pathname) {
      case "/hang":
        return void hanging.push(rs);
      case "/busy":
        return void rs.writeHead(429, { "retry-after": "0" }).end();
      case "/r/feed":
        return void rs.writeHead(302, { location: `/feed?p=${p}` }).end();
      case "/feed":
        return void rs
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ items: [{ id: `q${p}`, title: `Question number ${p}` }], next: p < FEED_PAGES ? `/r/feed?p=${p + 1}` : null }));
      default:
        return void rs.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});

afterAll(() => {
  for (const rs of hanging.splice(0)) rs.destroy();
  site?.close();
});

beforeEach(() => hits.clear());

describe("limits of a test of the settings", () => {
  it("tries no request again: an API that answers 429 ends the test at once", async () => {
    await expect(previewApi(`${base}/busy`, news, { allowPrivate: true, headers: {}, ...testLimits(5_000) })).rejects.toThrow(ApiThrottled);
    expect(hits.get("/busy")).toBe(1);
  });

  it(`sends at most ${TEST_MAX_REQUESTS} requests, redirects included, and keeps the items of the pages read`, async () => {
    const read = await readFeed(`${base}/r/feed?p=1`, feed, { allowPrivate: true, headers: {}, ...testLimits(5_000) });
    // Two requests a page (the redirect and the page): five pages, then the limit.
    expect(total()).toBe(TEST_MAX_REQUESTS);
    expect(read.raw).toEqual([1, 2, 3, 4, 5].map((p) => ({ id: `q${p}`, title: `Question number ${p}` })));
    // A sync has no such limit: it reads the whole feed.
    hits.clear();
    expect((await readFeed(`${base}/r/feed?p=1`, feed, { allowPrivate: true, headers: {} })).raw).toHaveLength(FEED_PAGES);
    expect(total()).toBe(2 * FEED_PAGES);
  });

  it("stops at its time limit, the request under way included", async () => {
    const started = Date.now();
    await expect(previewApi(`${base}/hang`, news, { allowPrivate: true, headers: {}, ...testLimits(1_000) })).rejects.toMatchObject({ reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(4_000);
  }, 30_000);
});

describe.skipIf(!DB)("the test routes (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;

  const admin = async (path: string, body: unknown) => {
    const r = await app.request(`/v1/admin${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json()) as { error?: { code: string; message: string; details?: unknown } } & Record<string, unknown> };
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const c = loadConfig({
      SECRET_KEY: "test-secret-key-0123456789abcdefghijkl",
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      SERVE_WIDGET: "false",
      SERVE_CONSOLE: "false",
      INGEST_ALLOW_PRIVATE_NETWORKS: "true",
      SOURCE_TEST_TIMEOUT_MS: "1000",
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
    if (!sql) return;
    await s?.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("answers an API that does not answer with a clear error once SOURCE_TEST_TIMEOUT_MS passes", async () => {
    const started = Date.now();
    const r = await admin("/sources/test-api", { url: `${base}/hang`, config: { itemsPath: "data", fields: { title: "title", body: "text" } } });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ code: "bad_request", details: { reason: "timeout", seconds: 1 } });
    expect(r.body.error!.message).toBe("could not read the API: the test stopped after 1 s, the longest a test waits (a sync waits longer)");
  }, 30_000);

  it("says a feed's test ran out of time the same way", async () => {
    const r = await admin("/sources/test-feed", { url: `${base}/hang`, feed: {} });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ details: { reason: "timeout", seconds: 1 } });
    expect(r.body.error!.message).toMatch(/^could not read the feed: the test stopped after 1 s/);
  }, 30_000);

  it("shows a feed with more pages than the test reads with the items of the pages read", async () => {
    const r = await admin("/sources/test-feed", { url: `${base}/r/feed?p=1`, feed: {} });
    expect(r.status).toBe(200);
    expect(r.body.itemCount).toBe(5);
    expect(total()).toBe(TEST_MAX_REQUESTS);
  });

  it("passes a 429 on at once, with its status", async () => {
    const r = await admin("/sources/test-api", { url: `${base}/busy`, config: { itemsPath: "data", fields: { title: "title", body: "text" } } });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ details: { reason: "http_error", status: 429 } });
    expect(hits.get("/busy")).toBe(1);
  });

  it(`lets a tenant run ${SOURCE_TESTS_PER_MINUTE} tests a minute, both kinds and all its keys together, then answers 429 without calling the site`, async () => {
    const tenant = await createTenant(sql, "Another");
    const keys = [generateAdminKey(), generateAdminKey()];
    for (const [i, k] of keys.entries()) await insertAdminKey(sql, tenant, `test ${i + 1}`, k.hash, k.prefix);
    const test = (key: string, n: number) =>
      app.request(`/v1/admin/sources/${n % 2 ? "test-feed" : "test-api"}`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(n % 2 ? { url: `${base}/busy`, feed: {} } : { url: `${base}/busy`, config: { itemsPath: "data", fields: { title: "title", body: "text" } } }),
      });
    // Two admin keys of the tenant, half of the tests each, of both kinds.
    for (let n = 0; n < SOURCE_TESTS_PER_MINUTE; n++) expect((await test(keys[n % 2]!.key, n >> 1)).status, `test ${n + 1}`).toBe(400);
    expect(hits.get("/busy")).toBe(SOURCE_TESTS_PER_MINUTE);
    for (const [i, n] of [[0, 0], [1, 1]] as const) {
      const refused = await test(keys[i]!.key, n);
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(((await refused.json()) as { error: { code: string; details: unknown } }).error).toMatchObject({ code: "rate_limited", details: { limit: SOURCE_TESTS_PER_MINUTE, windowSeconds: 60 } });
    }
    expect(hits.get("/busy")).toBe(SOURCE_TESTS_PER_MINUTE);
    // Another organization's tests are not counted.
    expect((await test(adminKey, 0)).status).toBe(400);
  });
});
