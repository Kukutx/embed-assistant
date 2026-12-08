/**
 * `api` sources that go easy on the API: conditional requests (ETag), a pause between pages,
 * Retry-After on 429/503, a depth limit for JSON; and their stored headers, which never leave
 * the source's origin. Postgres parts need TEST_DATABASE_URL.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiSourceConfig } from "@embed-assistant/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { createLoginCode, redeemLoginCode } from "../src/auth/console.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { ApiThrottled, previewApi, readApiPages, type ApiReadConfig } from "../src/knowledge/connectors/jsonApi.js";
import { ingestSource } from "../src/knowledge/ingest.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ITEMS = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, name: `Notizia ${i + 1}`, text: `Testo della notizia numero ${i + 1}, abbastanza lungo.` }));

let catalog = ITEMS.map((x) => ({ ...x }));
/** Requests to /news: page, status, and the If-None-Match sent. */
const hits: { page: number; status: number; inm: string | undefined }[] = [];
let throttle = { left: 0, status: 429, after: "0" };
const keys: (string | undefined)[] = [];

let site: Server;
let base: string;
let other: string;

const cfg = (c: unknown): ApiReadConfig => ApiSourceConfig.parse(c);
const pages = { itemsPath: "data", fields: { id: "id", title: "name", body: "text" }, pagination: { type: "page", size: 2 } };

beforeAll(async () => {
  site = createServer((rq, rs) => {
    const u = new URL(rq.url ?? "/", "http://x");
    const page = Number(u.searchParams.get("page") ?? 1);
    switch (u.pathname) {
      case "/news": {
        keys.push(rq.headers["x-api-key"] as string | undefined);
        const body = JSON.stringify({ data: catalog.slice((page - 1) * 2, page * 2) });
        const etag = `"${createHash("sha1").update(body).digest("hex").slice(0, 16)}"`;
        const inm = rq.headers["if-none-match"] as string | undefined;
        const status = inm === etag ? 304 : 200;
        hits.push({ page, status, inm });
        if (status === 304) return void rs.writeHead(304, { etag }).end();
        return void rs.writeHead(200, { "content-type": "application/json", etag }).end(body);
      }
      case "/throttle":
        if (page === 2 && throttle.left > 0) {
          throttle.left--;
          return void rs.writeHead(throttle.status, { "retry-after": throttle.after }).end();
        }
        return void rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: ITEMS.slice((page - 1) * 2, page * 2) }));
      case "/deep":
        return void rs.writeHead(200, { "content-type": "application/json" }).end(`{"data":[${"[".repeat(200)}${"]".repeat(200)}]}`);
      default:
        return void rs.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  const port = (site.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  other = `http://localhost:${port}`;
});

afterAll(() => {
  site?.close();
});

describe("api source requests", () => {
  it("pauses between pages", async () => {
    const waits: number[] = [];
    const ids: unknown[] = [];
    for await (const p of readApiPages(`${base}/throttle`, cfg(pages), { allowPrivate: true, headers: {}, maxItems: 100, pageDelayMs: 250, sleep: async (ms) => void waits.push(ms) })) {
      ids.push(...p.items.map((x) => (x as { id: number }).id));
    }
    expect(ids).toEqual([1, 2, 3, 4, 5]);
    expect(waits).toEqual([250, 250]);
  });

  it("honours Retry-After on 429 and 503, a few times and for a minute at most", async () => {
    const read = async () => {
      const waits: number[] = [];
      const ids: unknown[] = [];
      for await (const p of readApiPages(`${base}/throttle`, cfg(pages), { allowPrivate: true, headers: {}, maxItems: 100, sleep: async (ms) => void waits.push(ms) })) {
        ids.push(...p.items.map((x) => (x as { id: number }).id));
      }
      return { ids, waits };
    };
    throttle = { left: 2, status: 429, after: "1" };
    expect(await read()).toEqual({ ids: [1, 2, 3, 4, 5], waits: [1000, 1000] });

    throttle = { left: 99, status: 503, after: "0" };
    await expect(read()).rejects.toThrow(ApiThrottled);
    expect(throttle.left).toBe(95); // the first try and 3 retries

    throttle = { left: 99, status: 429, after: "120" };
    await expect(read()).rejects.toThrow(/page 2: HTTP 429 .*120 s/);
    expect(throttle.left).toBe(98); // no retry when the API asks for more than a minute
    throttle = { left: 0, status: 429, after: "0" };
  });

  it("refuses JSON nested too deeply, with a clear message", async () => {
    await expect(previewApi(`${base}/deep`, cfg({ itemsPath: "data", fields: { title: "t", body: "b" } }), { allowPrivate: true, headers: {} })).rejects.toThrow(/nested more than 64 levels/);
  });
});

describe.skipIf(!DB)("polite api sources (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let tenantId: string;
  let sourceId: string;
  const call = async (key: string, method: string, path: string, body?: unknown, status?: number) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status?: number) => call(adminKey, method, path, body, status);
  const docs = async (id: string) =>
    sql<{ external_id: string; updated_at: Date }[]>`SELECT external_id, updated_at FROM documents WHERE source_id = ${id} ORDER BY external_id`;
  const sync = async (id = sourceId) => {
    hits.length = 0;
    await ingestSource(s.ingest, tenantId, id);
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
      API_SOURCE_PAGE_DELAY_MS: "0",
    });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(c, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("asks the API whether anything changed and does nothing when nothing did", async () => {
    catalog = ITEMS.map((x) => ({ ...x }));
    const src = await admin("POST", "/sources", { name: "Notizie", type: "api", url: `${base}/news`, config: { ...pages, headers: { "X-Api-Key": "chiave" } } }, 201);
    sourceId = src.id;
    await sync();
    expect(hits.map((h) => [h.page, h.status, h.inm === undefined])).toEqual([[1, 200, true], [2, 200, true], [3, 200, true]]);
    const first = await docs(sourceId);
    expect(first.map((d) => d.external_id)).toEqual(["1", "2", "3", "4", "5"]);
    const [state] = await sql<{ sync_state: { pages: { etag?: string }[] } | null }[]>`SELECT sync_state FROM knowledge_sources WHERE id = ${sourceId}`;
    expect(state!.sync_state!.pages.every((p) => p.etag)).toBe(true);

    await sleep(20);
    await sync();
    expect(hits.map((h) => [h.page, h.status])).toEqual([[1, 304], [2, 304], [3, 304]]);
    expect(await docs(sourceId)).toEqual(first); // not even touched
    expect(await admin("GET", `/sources/${sourceId}`, undefined, 200)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 5 });
    expect(keys.every((k) => k === "chiave")).toBe(true);
  });

  it("reads unchanged pages again in full when another page changed, so removed items still go", async () => {
    catalog = ITEMS.filter((x) => x.id !== 5).map((x) => (x.id === 3 ? { ...x, text: "Testo aggiornato della notizia tre, abbastanza lungo." } : x));
    await sync();
    // Page 3 is now empty (changed) and page 2 changed; page 1 answered 304 and is read again without validators.
    expect(hits.map((h) => [h.page, h.status])).toEqual([[1, 304], [2, 200], [3, 200], [1, 200]]);
    expect(hits.at(-1)!.inm).toBeUndefined();
    expect((await docs(sourceId)).map((d) => d.external_id)).toEqual(["1", "2", "3", "4"]);
    const [three] = await sql<{ content: string }[]>`SELECT c.content FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.source_id = ${sourceId} AND d.external_id = '3'`;
    expect(three!.content).toContain("aggiornato");
  });

  it("does not trust validators once the stored documents changed", async () => {
    await sql`DELETE FROM documents WHERE source_id = ${sourceId} AND external_id = '4'`;
    await sync();
    expect(hits.every((h) => h.inm === undefined && h.status === 200)).toBe(true);
    expect((await docs(sourceId)).map((d) => d.external_id)).toEqual(["1", "2", "3", "4"]);
  });

  it("keeps syncing when an item is added after a list that ended at the item limit", async () => {
    const saved = catalog;
    try {
      catalog = ITEMS.slice(0, 4).map((x) => ({ ...x }));
      const src = await admin("POST", "/sources", { name: "Al limite", type: "api", url: `${base}/news`, maxPages: 4, config: pages }, 201);
      await sync(src.id);
      expect(await admin("GET", `/sources/${src.id}`, undefined, 200)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 4 });

      // Pages 1 and 2 answer 304 and page 3 goes past the limit: their items are read again, not lost.
      catalog = ITEMS.map((x) => ({ ...x }));
      await sleep(20);
      for (let i = 0; i < 2; i++) {
        await sync(src.id);
        // Then without validators: a partial read keeps none.
        expect(hits.map((h) => [h.page, h.status])).toEqual(i === 0 ? [[1, 304], [2, 304], [3, 200], [1, 200], [2, 200]] : [[1, 200], [2, 200], [3, 200]]);
        const after = await admin("GET", `/sources/${src.id}`, undefined, 200);
        expect(after).toMatchObject({ status: "succeeded", documentCount: 4 });
        expect(after.lastError).toMatch(/^could not read the items after the first 4 /);
      }
    } finally {
      catalog = saved;
    }
  });

  it("fails without touching documents when the API keeps answering 503", async () => {
    const src = await admin("POST", "/sources", { name: "Lenta", type: "api", url: `${base}/throttle`, config: pages }, 201);
    throttle = { left: 0, status: 503, after: "0" };
    await sync(src.id);
    const before = await docs(src.id);
    expect(before).toHaveLength(5);
    throttle = { left: 99, status: 503, after: "0" };
    await sleep(20);
    await expect(sync(src.id)).rejects.toThrow(/HTTP 503/);
    expect(await admin("GET", `/sources/${src.id}`, undefined, 200)).toMatchObject({ status: "failed" });
    expect(await docs(src.id)).toEqual(before); // page 1 was read, but nothing was written
    throttle = { left: 0, status: 429, after: "0" };
  });

  it("never sends stored headers to another origin", async () => {
    const config = { ...pages };
    // Testing with the stored headers: only at the source's own origin.
    expect((await admin("POST", "/sources/test-api", { url: `${base}/news?page=1`, config, sourceId }, 200)).itemCount).toBe(2);
    const denied = await admin("POST", "/sources/test-api", { url: `${other}/news`, config, sourceId }, 400);
    expect(denied.error.message).toMatch(/only sent to/);
    // Moving the source to another origin drops its headers; a new path on the same origin keeps them.
    expect((await admin("PATCH", `/sources/${sourceId}`, { url: `${base}/news?lang=it` }, 200)).config.headerNames).toEqual(["X-Api-Key"]);
    const moved = await admin("PATCH", `/sources/${sourceId}`, { url: `${other}/news` }, 200);
    expect(moved.config.headerNames).toEqual([]);
    const [row] = await sql<{ secret_headers_enc: string | null }[]>`SELECT secret_headers_enc FROM knowledge_sources WHERE id = ${sourceId}`;
    expect(row!.secret_headers_enc).toBeNull();
  });

  it("lets only roles with config:write create, change or test api sources", async () => {
    const user = await admin("POST", "/users", { email: "redattrice@comune.example", name: "Redattrice", role: "editor" }, 201);
    const login = await redeemLoginCode(sql, await createLoginCode(sql, user.id), 1, { ip: null, userAgent: null });
    const editor = login!.token;
    expect((await call(editor, "POST", "/sources", { name: "API", type: "api", url: `${base}/news`, config: pages }, 403)).error.message).toMatch(/config:write/);
    await call(editor, "POST", "/sources/test-api", { url: `${base}/news`, config: pages }, 403);
    await call(editor, "PATCH", `/sources/${sourceId}`, { name: "Rinominata" }, 403);
    // Other sources stay with knowledge:write, and syncing an api source is allowed.
    await call(editor, "POST", "/sources", { name: "Pagina", type: "url", url: `${base}/deep` }, 201);
    await call(editor, "POST", `/sources/${sourceId}/sync`, undefined, 202);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
