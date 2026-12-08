/**
 * `api` sources: accepting, for one sync, a list that the shorter-list guard refused (less than half of the
 * last complete sync, or empty), as when data must be removed by law. Against Postgres (TEST_DATABASE_URL,
 * whose schema is dropped and recreated) and a test API on this machine.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { createLoginCode, createUser, redeemLoginCode } from "../src/auth/console.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import { openApiDocument } from "../src/http/define.js";
import type { Services } from "../src/http/env.js";
import { acceptanceOf, ingestJob } from "../src/knowledge/ingest.js";
import { JobWorker } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;

const item = (i: number, text = `Text of item number ${i}, long enough to index.`) => ({ id: i, name: `Item ${i}`, text });
const items = (...ids: number[]) => ids.map((i) => item(i));
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

/** What the test API lists now (two items a page), a page that answers 500, and whether it sends ETags. */
let list: ReturnType<typeof item>[] = [];
let failPage: number | null = null;
let etags = false;

describe.skipIf(!DB)("accepting a shorter api list", () => {
  let site: Server;
  let base: string;
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let keyId: string;
  let tenantId: string;
  const tokens: Record<string, string> = {};
  const config = { itemsPath: "data", fields: { id: "id", title: "name", body: "text" }, pagination: { type: "page", size: 2 } };

  const call = async (token: string, method: string, path: string, body?: unknown, raw?: string) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined || raw !== undefined ? { "content-type": "application/json" } : {}) },
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const admin = async (method: string, path: string, body?: unknown, status = 200) => {
    const r = await call(adminKey, method, path, body);
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    return r.body;
  };
  /** Runs the queued syncs as the server's worker does; a failed one is not tried again here. */
  const runJobs = async () => {
    const worker = new JobWorker(sql, s.log, { ingest_source: ingestJob(s.ingest) });
    while (await worker.tick(["ingest_source"])) {}
    await sql`UPDATE jobs SET status = 'failed' WHERE type = 'ingest_source' AND status = 'queued'`;
  };
  const source = (id: string) => admin("GET", `/sources/${id}`);
  const sync = async (id: string, body?: unknown) => {
    const queued = await admin("POST", `/sources/${id}/sync`, body, 202);
    expect(queued.status).toBe("queued");
    await runJobs();
    return source(id);
  };
  const create = async (name: string, now: ReturnType<typeof item>[], extra: Record<string, unknown> = {}) => {
    list = now;
    const src = await admin("POST", "/sources", { name, type: "api", url: `${base}/list`, config, ...extra }, 201);
    await runJobs();
    expect(await source(src.id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: now.length, shorterList: null });
    return src.id as string;
  };
  const docs = async (id: string) => (await sql<{ external_id: string }[]>`SELECT external_id FROM documents WHERE source_id = ${id}`).map((r) => r.external_id).sort((a, b) => Number(a) - Number(b));
  const state = async (id: string) => (await sql<{ sync_state: Record<string, unknown> | null }[]>`SELECT sync_state FROM knowledge_sources WHERE id = ${id}`)[0]!.sync_state;
  const audit = (id: string) =>
    sql<{ action: string; actor_type: string; actor_id: string | null; actor_name: string | null; request_id: string | null; route: string; changes: Record<string, unknown> | null }[]>`
      SELECT action, actor_type, actor_id, actor_name, request_id, route, changes FROM audit_log WHERE target_id = ${id} AND action LIKE 'sources.%' ORDER BY id`;
  /** The `source.synced` events of a source, oldest first. */
  const synced = async (id: string) =>
    (await sql<{ payload: { body: string } }[]>`SELECT payload FROM jobs WHERE type = 'deliver_webhook' ORDER BY created_at, id`)
      .map((r) => JSON.parse(r.payload.body) as { type: string; data: Record<string, unknown> })
      .filter((e) => e.type === "source.synced" && e.data.sourceId === id)
      .map((e) => e.data);

  beforeAll(async () => {
    site = createServer((rq, rs) => {
      const u = new URL(rq.url ?? "/", "http://x");
      // `/feed`: the whole list on one page that points to a second, empty one (pagination by next address).
      if (u.pathname === "/feed") {
        const second = u.searchParams.get("p") === "2";
        if (second && failPage === 2) return void rs.writeHead(500, { "content-type": "application/json" }).end("{}");
        return void rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(second ? { data: [] } : { data: list, next: "/feed?p=2" }));
      }
      if (u.pathname !== "/list") return void rs.writeHead(404).end();
      const page = Number(u.searchParams.get("page") ?? 1);
      if (page === failPage) return void rs.writeHead(500, { "content-type": "application/json" }).end("{}");
      const body = JSON.stringify({ data: list.slice((page - 1) * 2, page * 2) });
      const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
      if (etags && rq.headers["if-none-match"] === etag) return void rs.writeHead(304, { etag }).end();
      rs.writeHead(200, { "content-type": "application/json", ...(etags ? { etag } : {}) }).end(body);
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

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
    tenantId = await createTenant(sql, "Shorter lists");
    const k = generateAdminKey();
    keyId = await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    for (const role of ["editor", "viewer"] as const) {
      const user = await createUser(sql, tenantId, { email: `${role}@example.com`, name: `${role} user`, role });
      tokens[role] = (await redeemLoginCode(sql, await createLoginCode(sql, user!.id), 1, { ip: null, userAgent: null }))!.token;
    }
    await admin("POST", "/webhooks", { url: "https://hooks.example/sync", events: ["source.synced"] }, 201);
  });

  afterAll(async () => {
    site?.close();
    if (!sql) return;
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("refuses a much shorter or empty list as before, and shows what accepting it would remove", async () => {
    const id = await create("Refused", items(...range(6)));

    list = items(1, 2);
    const short = await sync(id);
    expect(short).toMatchObject({ status: "succeeded", documentCount: 6 });
    expect(short.lastError).toBe("the API returned 2 items, less than half of the 6 of the last complete sync, so nothing was removed (if the API really lists fewer items now, accept the shorter list)");
    expect(short.shorterList).toEqual({ items: 2, lastComplete: 6, toRemove: 4, titles: ["Item 3", "Item 4", "Item 5", "Item 6"] });
    expect((await admin("GET", "/sources")).find((x: { id: string }) => x.id === id).shorterList).toEqual(short.shorterList);
    expect(await state(id)).toMatchObject({ goodItems: 6 });

    // An empty list fails the sync and changes nothing; it can be accepted too (every document goes then).
    list = [];
    const empty = await sync(id);
    expect(empty).toMatchObject({ status: "failed", lastError: "the API returned no items", documentCount: 6 });
    expect(empty.shorterList).toEqual({ items: 0, lastComplete: 6, toRemove: 6, titles: ["Item 1", "Item 2", "Item 3", "Item 4", "Item 5"] });

    // A sync that refuses nothing forgets it, a failed one too.
    list = items(...range(6));
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, shorterList: null });
    list = items(1);
    expect((await sync(id)).shorterList).toMatchObject({ items: 1, lastComplete: 6 });
    failPage = 1;
    expect(await sync(id)).toMatchObject({ status: "failed", lastError: "HTTP 500", shorterList: null });
    failPage = null;
    expect(await docs(id)).toEqual(["1", "2", "3", "4", "5", "6"]);
    // Other source types have none, nor a source that never had items.
    expect((await admin("POST", "/sources", { name: "Notes", type: "manual" }, 201)).shorterList).toBeNull();
    list = [];
    const never = await admin("POST", "/sources", { name: "Never listed", type: "api", url: `${base}/list`, config }, 201);
    await runJobs();
    expect(await source(never.id)).toMatchObject({ status: "failed", lastError: "the API returned no items", shorterList: null });
  });

  it("removes what the API no longer lists once accepted, then measures the next syncs against that list", async () => {
    const id = await create("Accepted", items(...range(10)));
    list = items(1, 2, 3, 4);
    expect((await sync(id)).shorterList).toMatchObject({ items: 4, lastComplete: 10, toRemove: 6 });

    const accepted = await sync(id, { acceptShorterList: { items: 4 } });
    expect(accepted).toMatchObject({ status: "succeeded", lastError: null, documentCount: 4, shorterList: null });
    expect(await docs(id)).toEqual(["1", "2", "3", "4"]);
    expect(await state(id)).toMatchObject({ goodItems: 4 });

    // The next sync, without it, takes the same list as it is.
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 4, shorterList: null });

    // Audited: the request (who, how many items) and what the sync did with it, under the same request id.
    const rows = await audit(id);
    const request = rows.find((r) => r.action === "sources.sync" && r.changes);
    expect(request).toMatchObject({ actor_type: "api_key", actor_id: keyId, changes: { acceptShorterList: { items: 4 } } });
    const applied = rows.filter((r) => r.action === "sources.shorter-list-applied");
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({
      actor_type: "api_key",
      actor_id: keyId,
      actor_name: "test",
      request_id: request!.request_id,
      route: "/v1/admin/sources/{id}/sync",
      changes: { accepted: 4, items: 4, lastComplete: 10, removed: 6 },
    });
    expect(request!.request_id).toBeTruthy();
    expect(rows.some((r) => r.action === "sources.shorter-list-not-applied")).toBe(false);

    // Webhook receivers learn which sync removed documents under an acceptance; other syncs say nothing new.
    const events = await synced(id);
    expect(events.filter((e) => e.acceptedShorterList)).toEqual([
      { sourceId: id, status: "succeeded", pages: 4, failures: 0, skipped: 0, acceptedShorterList: { accepted: 4, items: 4, lastComplete: 10, removed: 6 } },
    ]);
    expect(events.at(-1)).not.toHaveProperty("acceptedShorterList");

    // Once only: a list that shrinks again is refused again.
    list = items(1);
    const again = await sync(id);
    expect(again).toMatchObject({ status: "succeeded", documentCount: 4, shorterList: { items: 1, lastComplete: 4, toRemove: 3 } });
    expect(again.lastError).toMatch(/^the API returned 1 items, less than half of the 4 of the last complete sync, so nothing was removed/);
  });

  it("removes nothing when the API lists fewer items than were accepted, and says why", async () => {
    const id = await create("Fewer", items(...range(10)));
    list = items(1, 2, 3);
    await sync(id);
    // The API breaks further before the accepted sync runs.
    await admin("POST", `/sources/${id}/sync`, { acceptShorterList: { items: 3 } }, 202);
    list = items(1, 2);
    await runJobs();
    const fewer = await source(id);
    expect(fewer).toMatchObject({ status: "succeeded", documentCount: 10, shorterList: { items: 2, lastComplete: 10, toRemove: 8 } });
    expect(fewer.lastError).toBe(
      "the API returned 2 items, less than half of the 10 of the last complete sync, so nothing was removed (the accepted shorter list of 3 items was not applied: the API lists fewer items)",
    );
    expect(await state(id)).toMatchObject({ goodItems: 10 });

    // The same for an empty list: the sync fails, nothing changes.
    await admin("POST", `/sources/${id}/sync`, { acceptShorterList: { items: 2 } }, 202);
    list = [];
    await runJobs();
    expect(await source(id)).toMatchObject({
      status: "failed",
      lastError: "the API returned no items (the accepted shorter list of 2 items was not applied: the API lists fewer items)",
      documentCount: 10,
      shorterList: { items: 0, lastComplete: 10, toRemove: 10 },
    });

    const outcomes = (await audit(id)).filter((r) => r.action.startsWith("sources.shorter-list"));
    expect(outcomes.map((r) => [r.action, r.changes])).toEqual([
      ["sources.shorter-list-not-applied", { accepted: 3, items: 2, lastComplete: 10, removed: 0, reason: "fewer_items" }],
      ["sources.shorter-list-not-applied", { accepted: 2, items: 0, lastComplete: 10, removed: 0, reason: "fewer_items" }],
    ]);
    expect((await synced(id)).some((e) => e.acceptedShorterList)).toBe(false);
  });

  it("removes every document once an empty list is accepted, and an empty list after it is no change", async () => {
    const id = await create("Emptied", items(1, 2, 3));
    list = [];
    expect((await sync(id)).shorterList).toEqual({ items: 0, lastComplete: 3, toRemove: 3, titles: ["Item 1", "Item 2", "Item 3"] });

    expect(await sync(id, { acceptShorterList: { items: 0 } })).toMatchObject({ status: "succeeded", lastError: null, documentCount: 0, shorterList: null });
    expect(await state(id)).toMatchObject({ goodItems: 0 });
    expect((await audit(id)).filter((r) => r.action === "sources.shorter-list-applied").map((r) => r.changes)).toEqual([
      { accepted: 0, items: 0, lastComplete: 3, removed: 3 },
    ]);

    // Still empty: nothing to refuse. Items again: stored, and they are the new measure.
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 0, shorterList: null });
    list = items(1, 2);
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 2 });
    expect(await state(id)).toMatchObject({ goodItems: 2 });
  });

  it("never removes after a partial read: a page that fails, the item limit, an item that failed", async () => {
    const outcome = async (id: string) => (await audit(id)).filter((r) => r.action.startsWith("sources.shorter-list")).at(-1);

    // A page that cannot be read: how long the list is stays unknown.
    const paged = await create("Partial: page", items(...range(10)));
    list = items(1, 2, 3);
    await sync(paged);
    await admin("POST", `/sources/${paged}/sync`, { acceptShorterList: { items: 3 } }, 202);
    failPage = 2;
    await runJobs();
    failPage = null;
    const afterPage = await source(paged);
    expect(afterPage).toMatchObject({ status: "succeeded", documentCount: 10 });
    expect(afterPage.lastError).toBe("could not read page 2: HTTP 500, so nothing was removed; the accepted shorter list of 3 items was not applied: the read was not complete");
    expect(await outcome(paged)).toMatchObject({ action: "sources.shorter-list-not-applied", changes: { accepted: 3, items: 2, removed: 0, reason: "incomplete" } });

    // The item limit reached with items left.
    const limited = await create("Partial: limit", items(1, 2, 3, 4), { maxPages: 4 });
    list = items(1);
    expect((await sync(limited)).shorterList).toMatchObject({ items: 1, lastComplete: 4 });
    await admin("POST", `/sources/${limited}/sync`, { acceptShorterList: { items: 1 } }, 202);
    list = items(1, 5, 6, 7, 8, 9);
    await runJobs();
    const afterLimit = await source(limited);
    expect(afterLimit).toMatchObject({ status: "succeeded" });
    expect(afterLimit.lastError).toMatch(/^could not read the items after the first 4 .*so nothing was removed; the accepted shorter list of 1 items was not applied: the read was not complete$/);
    expect(await docs(limited)).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
    expect(await outcome(limited)).toMatchObject({ changes: { reason: "incomplete", removed: 0 } });

    // An item without text counts as failed: the read is not the list that was accepted.
    const failed = await create("Partial: item", items(...range(10)));
    list = [item(1), item(2), item(3)];
    await sync(failed);
    await admin("POST", `/sources/${failed}/sync`, { acceptShorterList: { items: 3 } }, 202);
    list = [item(1), item(2, ""), item(3)];
    await runJobs();
    const afterItem = await source(failed);
    expect(afterItem).toMatchObject({ status: "succeeded", documentCount: 10, shorterList: { items: 3, lastComplete: 10 } });
    expect(afterItem.lastError).toMatch(/the accepted shorter list of 3 items was not applied: the read was not complete\)$/);
    expect(await outcome(failed)).toMatchObject({ changes: { reason: "incomplete", items: 3, removed: 0 } });
    for (const id of [paged, limited, failed]) expect((await synced(id)).some((e) => e.acceptedShorterList)).toBe(false);

    // An empty page that points to one that fails: whether items follow is unknown, so there is nothing to accept.
    const pointed = await create("Partial: empty page", items(1, 2), { url: `${base}/feed`, config: { ...config, pagination: { type: "nextUrl", nextPath: "next" } } });
    list = [];
    failPage = 2;
    const unknown = await sync(pointed);
    failPage = null;
    expect(unknown).toMatchObject({ status: "failed", documentCount: 2, shorterList: null });
  });

  it("records an accepted sync that failed, or found the list no shorter, as not applied", async () => {
    const id = await create("Outcomes", items(...range(6)));
    list = items(1, 2);
    await sync(id);
    await admin("POST", `/sources/${id}/sync`, { acceptShorterList: { items: 2 } }, 202);
    failPage = 1;
    await runJobs();
    failPage = null;
    expect(await source(id)).toMatchObject({ status: "failed", lastError: "HTTP 500", documentCount: 6 });

    list = items(1, 2);
    await sync(id);
    await admin("POST", `/sources/${id}/sync`, { acceptShorterList: { items: 2 } }, 202);
    list = items(1, 2, 3, 4, 5); // back to an ordinary list: an ordinary sync
    await runJobs();
    expect(await source(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 5 });
    const outcomes = (await audit(id)).filter((r) => r.action.startsWith("sources.shorter-list"));
    expect(outcomes.map((r) => [r.action, r.changes])).toEqual([
      ["sources.shorter-list-not-applied", { accepted: 2, items: null, lastComplete: null, removed: 0, reason: "failed", error: "HTTP 500" }],
      ["sources.shorter-list-not-applied", { accepted: 2, items: 5, lastComplete: 6, removed: 1, reason: "not_needed" }],
    ]);
  });

  it("forgets a refused list when the API answers that nothing changed since its last complete read", async () => {
    etags = true;
    try {
      const id = await create("Unchanged", items(1, 2, 3));
      list = [];
      expect((await sync(id)).shorterList).toMatchObject({ items: 0, lastComplete: 3 });
      // The API is back to the list of its last complete read before the accepted sync runs: 304 Not Modified.
      list = items(1, 2, 3);
      expect(await sync(id, { acceptShorterList: { items: 0 } })).toMatchObject({ status: "succeeded", lastError: null, documentCount: 3, shorterList: null });
      expect((await synced(id)).at(-1)).toMatchObject({ unchanged: true });
      expect(await docs(id)).toEqual(["1", "2", "3"]);
      expect((await audit(id)).filter((r) => r.action.startsWith("sources.shorter-list")).map((r) => [r.action, r.changes])).toEqual([
        ["sources.shorter-list-not-applied", { accepted: 0, items: null, lastComplete: 3, removed: 0, reason: "not_needed" }],
      ]);
    } finally {
      etags = false;
    }
  });

  it("is allowed to those who may sync, for a list the last sync refused, and not while a sync is queued", async () => {
    const id = await create("Route", items(...range(6)));
    list = items(1, 2);
    const accept = { acceptShorterList: { items: 2 } };

    // Nothing refused yet: nothing to accept.
    const nothing = await call(adminKey, "POST", `/sources/${id}/sync`, accept);
    expect(nothing).toMatchObject({ status: 409, body: { error: { code: "conflict", details: { reason: "changed" } } } });
    // While a sync is queued, that is the answer: it may refuse a list.
    expect((await call(adminKey, "POST", `/sources/${id}/sync`)).status).toBe(202);
    expect(await call(adminKey, "POST", `/sources/${id}/sync`, accept)).toMatchObject({ status: 409, body: { error: { details: { reason: "already_running" } } } });
    await runJobs();
    expect((await source(id)).shorterList).toMatchObject({ items: 2, lastComplete: 6 });

    // Read-only roles cannot; editors, who sync sources, can.
    expect((await call(tokens.viewer!, "POST", `/sources/${id}/sync`, accept)).status).toBe(403);
    expect(await state(id)).toHaveProperty("refused");
    expect((await call(adminKey, "POST", `/sources/${id}/sync`, { acceptShorterList: { items: -1 } })).status).toBe(400);
    expect((await call(adminKey, "POST", `/sources/${id}/sync`, { acceptShorterList: { items: "2" } })).status).toBe(400);
    expect((await call(adminKey, "POST", `/sources/${id}/sync`, undefined, "{not json")).status).toBe(400);

    // While a sync is queued: refused, and the queued sync stays an ordinary one.
    expect((await call(adminKey, "POST", `/sources/${id}/sync`)).status).toBe(202);
    const busy = await call(tokens.editor!, "POST", `/sources/${id}/sync`, accept);
    expect(busy).toMatchObject({ status: 409, body: { error: { details: { reason: "already_running" } } } });
    // Another ordinary sync meanwhile queues nothing more.
    expect((await call(adminKey, "POST", `/sources/${id}/sync`)).status).toBe(202);
    const queued = await sql<{ payload: Record<string, unknown> }[]>`SELECT payload FROM jobs WHERE type = 'ingest_source' AND status = 'queued'`;
    expect(queued.map((j) => j.payload)).toEqual([{ sourceId: id }]);
    await runJobs();

    const byEditor = await call(tokens.editor!, "POST", `/sources/${id}/sync`, accept);
    expect(byEditor.status).toBe(202);
    await runJobs();
    expect(await source(id)).toMatchObject({ documentCount: 2, shorterList: null });
    expect((await audit(id)).filter((r) => r.action === "sources.shorter-list-applied")).toMatchObject([{ actor_type: "user", actor_name: "editor@example.com" }]);

    // Only api sources have a list to accept; an empty body or none is an ordinary sync.
    const page = await admin("POST", "/sources", { name: "Page", type: "url", url: `${base}/missing` }, 201);
    await runJobs();
    expect((await call(adminKey, "POST", `/sources/${page.id}/sync`, accept)).status).toBe(400);
    expect((await call(adminKey, "POST", `/sources/${page.id}/sync`, {})).status).toBe(202);
    await runJobs();
    expect((await call(adminKey, "POST", `/sources/${page.id}/sync`)).status).toBe(202);
    await runJobs();
    const doc = openApiDocument("http://localhost", "test") as { paths: Record<string, { post: { requestBody: { required: boolean } } }> };
    expect(doc.paths["/v1/admin/sources/{id}/sync"]!.post.requestBody.required).toBe(false);
  });

  it("forgets a refused list once the source's settings change", async () => {
    const id = await create("Settings", items(...range(6)));
    list = items(1, 2);
    expect((await sync(id)).shorterList).toMatchObject({ items: 2 });
    await admin("PATCH", `/sources/${id}`, { maxPages: 300 });
    expect((await source(id)).shorterList).toBeNull();
    expect((await call(adminKey, "POST", `/sources/${id}/sync`, { acceptShorterList: { items: 2 } })).status).toBe(409);
  });

  it("waits for a sync that is running instead of dropping the acceptance", async () => {
    const id = await create("Busy", items(1, 2));
    await sql`INSERT INTO source_sync_leases (source_id, holder, expires_at) VALUES (${id}, 'another-worker', now() + interval '5 minutes')`;
    const job = (payload: Record<string, unknown>) => ingestJob(s.ingest)({ tenant_id: tenantId, payload: { sourceId: id, ...payload } });
    const acceptShorterList = { items: 1, actor: { type: "api_key", id: keyId, name: "test" }, requestId: "req-1" };
    await expect(job({ acceptShorterList })).rejects.toThrow(/already running/);
    await expect(job({})).resolves.toBeUndefined();
    await sql`DELETE FROM source_sync_leases WHERE source_id = ${id}`;

    // A job's acceptance is used only when it is whole; otherwise the sync is an ordinary one.
    expect(acceptanceOf({ acceptShorterList })).toEqual(acceptShorterList);
    for (const bad of [{ ...acceptShorterList, items: -1 }, { ...acceptShorterList, items: 1.5 }, { ...acceptShorterList, actor: { type: "system" } }, { items: 1 }, "1"]) {
      expect(acceptanceOf({ acceptShorterList: bad })).toBeUndefined();
    }
    expect(acceptanceOf({})).toBeUndefined();
  });
});
