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
import { apiScopeKey, shorterListId } from "../src/knowledge/apiSyncState.js";
import { acceptanceOf, ingestGaveUp, ingestJob, scheduleDueSyncs } from "../src/knowledge/ingest.js";
import { JobWorker, STOPPED_ERROR } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;

const item = (i: number, text = `Text of item number ${i}, long enough to index.`) => ({ id: i, name: `Item ${i}`, text });
const items = (...ids: number[]) => ids.map((i) => item(i));
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

/** What the test API lists now (two items a page), a page that answers 500, whether it sends ETags, and what happens on each request. */
let list: (ReturnType<typeof item> & { extra?: string })[] = [];
let failPage: number | null = null;
let etags = false;
let onRequest: (() => Promise<void>) | null = null;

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
  /** Runs the queued syncs as the server's worker does; a failed one is not tried again here, unless `retries` (then at once, up to its last attempt). */
  const runJobs = async ({ retries = false } = {}) => {
    const worker = new JobWorker(sql, s.log, { ingest_source: ingestJob(s.ingest) });
    for (;;) {
      while (await worker.tick(["ingest_source"])) {}
      if (!retries || !(await sql`UPDATE jobs SET run_after = now() WHERE type = 'ingest_source' AND status = 'queued' RETURNING id`).length) break;
    }
    await sql`UPDATE jobs SET status = 'failed' WHERE type = 'ingest_source' AND status = 'queued'`;
  };
  /** One attempt of the next queued sync. */
  const runOnce = () => new JobWorker(sql, s.log, { ingest_source: ingestJob(s.ingest) }).tick(["ingest_source"]);
  const jobsOf = (id: string) =>
    sql<{ status: string; attempts: number; payload: Record<string, unknown> }[]>`
      SELECT status, attempts, payload FROM jobs WHERE type = 'ingest_source' AND payload->>'sourceId' = ${id} ORDER BY created_at, id`;
  const source = (id: string) => admin("GET", `/sources/${id}`);
  /** The body that accepts the list the source refuses now, by its id (as the console and API clients send it). */
  const accepting = async (id: string) => ({ acceptShorterList: { id: (await source(id)).shorterList.id as string } });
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
  /** What became of the accepted shorter lists of a source, oldest first. */
  const outcomeRows = async (id: string) => (await audit(id)).filter((r) => r.action.startsWith("sources.shorter-list")).map((r) => [r.action, r.changes]);
  /** The `source.synced` events of a source, oldest first. */
  const synced = async (id: string) =>
    (await sql<{ payload: { body: string } }[]>`SELECT payload FROM jobs WHERE type = 'deliver_webhook' ORDER BY created_at, id`)
      .map((r) => JSON.parse(r.payload.body) as { type: string; data: Record<string, unknown> })
      .filter((e) => e.type === "source.synced" && e.data.sourceId === id)
      .map((e) => e.data);

  beforeAll(async () => {
    site = createServer(async (rq, rs) => {
      if (onRequest) await onRequest();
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
    expect(short.shorterList).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), items: 2, lastComplete: 6, held: false, toRemove: 4, titles: ["Item 3", "Item 4", "Item 5", "Item 6"], listedBy: "api" });
    expect((await admin("GET", "/sources")).find((x: { id: string }) => x.id === id).shorterList).toEqual(short.shorterList);
    expect(await state(id)).toMatchObject({ goodItems: 6 });

    // An empty list fails the sync and changes nothing; it can be accepted too (every document goes then).
    list = [];
    const empty = await sync(id);
    expect(empty).toMatchObject({ status: "failed", lastError: "the API returned no items", documentCount: 6 });
    expect(empty.shorterList).toEqual({ id: expect.any(String), items: 0, lastComplete: 6, held: false, toRemove: 6, titles: ["Item 1", "Item 2", "Item 3", "Item 4", "Item 5"], listedBy: "api" });
    expect(empty.shorterList.id).not.toBe(short.shorterList.id);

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
    const refused = (await sync(id)).shorterList;
    expect(refused).toMatchObject({ items: 4, lastComplete: 10, toRemove: 6 });

    const accepted = await sync(id, { acceptShorterList: { id: refused.id } });
    expect(accepted).toMatchObject({ status: "succeeded", lastError: null, documentCount: 4, shorterList: null });
    expect(await docs(id)).toEqual(["1", "2", "3", "4"]);
    expect(await state(id)).toMatchObject({ goodItems: 4 });

    // The next sync, without it, takes the same list as it is.
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 4, shorterList: null });

    // Audited: the request (who, how many items) and what the sync did with it, under the same request id.
    const rows = await audit(id);
    const request = rows.find((r) => r.action === "sources.sync" && r.changes);
    expect(request).toMatchObject({ actor_type: "api_key", actor_id: keyId, changes: { acceptShorterList: { id: refused.id } } });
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
    await admin("POST", `/sources/${id}/sync`, await accepting(id), 202);
    list = items(1, 2);
    await runJobs();
    const fewer = await source(id);
    expect(fewer).toMatchObject({ status: "succeeded", documentCount: 10, shorterList: { items: 2, lastComplete: 10, toRemove: 8 } });
    expect(fewer.lastError).toBe(
      "the API returned 2 items, less than half of the 10 of the last complete sync, so nothing was removed (the accepted shorter list of 3 items was not applied: the API lists fewer items)",
    );
    expect(await state(id)).toMatchObject({ goodItems: 10 });

    // The same for an empty list: the sync fails, nothing changes.
    await admin("POST", `/sources/${id}/sync`, await accepting(id), 202);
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
    expect((await sync(id)).shorterList).toEqual({ id: expect.any(String), items: 0, lastComplete: 3, held: false, toRemove: 3, titles: ["Item 1", "Item 2", "Item 3"], listedBy: "api" });

    expect(await sync(id, await accepting(id))).toMatchObject({ status: "succeeded", lastError: null, documentCount: 0, shorterList: null });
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

  /** A source whose API listed three items, then none, accepted: its measure is 0 and it holds nothing. */
  const emptied = async (name: string) => {
    const id = await create(name, items(1, 2, 3));
    list = [];
    await sync(id);
    expect(await sync(id, await accepting(id))).toMatchObject({ status: "succeeded", documentCount: 0 });
    expect(await state(id)).toMatchObject({ goodItems: 0 });
    return id;
  };
  const acceptedEmpty = [["sources.shorter-list-applied", { accepted: 0, items: 0, lastComplete: 3, removed: 3 }]];
  /** A sync whose read stops at page `page` (HTTP 500): it stores what it read and removes nothing. */
  const partial = async (id: string, page: number) => {
    failPage = page;
    try {
      const read = await sync(id);
      expect(read).toMatchObject({ status: "succeeded", lastError: `could not read page ${page}: HTTP 500, so nothing was removed`, shorterList: null });
      return read;
    } finally {
      failPage = null;
    }
  };
  const heldNote = (items: number, held: number) =>
    `the API returned ${items} items, less than half of the ${held} documents the source holds, so nothing was removed (if the API really lists fewer items now, accept the shorter list)`;

  it("measures documents stored after an accepted empty list by how many there are, so a later list removes them only once accepted", async () => {
    // The API lists ten items again but page 3 fails: four are stored and nothing is removed (the measure stays 0).
    // Then it answers 200 with an empty list: refused, as for any source that holds documents.
    const paged = await emptied("Emptied, then a page failed");
    list = items(...range(10));
    expect(await partial(paged, 3)).toMatchObject({ documentCount: 4 });
    list = [];
    expect(await sync(paged)).toMatchObject({ status: "failed", lastError: "the API returned no items", documentCount: 4, shorterList: { items: 0, lastComplete: 4, held: true, toRemove: 4 } });
    expect(await outcomeRows(paged)).toEqual(acceptedEmpty);

    // A complete read where too many items have no text removes nothing either; then an empty list.
    const failed = await emptied("Emptied, then items failed");
    list = [item(1), item(2), item(3), item(4, ""), item(5, "")];
    expect(await sync(failed)).toMatchObject({ status: "succeeded", documentCount: 3 });
    list = [];
    expect(await sync(failed)).toMatchObject({ status: "failed", documentCount: 3, shorterList: { items: 0, lastComplete: 3, held: true, toRemove: 3 } });
    expect(await outcomeRows(failed)).toEqual(acceptedEmpty);

    // The same with exactly one document held: an empty list is refused, not taken as no change.
    const one = await emptied("Emptied, then one document");
    list = [item(1), item(2, "")];
    expect(await sync(one)).toMatchObject({ status: "succeeded", documentCount: 1 });
    expect(await state(one)).toMatchObject({ goodItems: 0 });
    list = [];
    expect(await sync(one)).toMatchObject({ status: "failed", lastError: "the API returned no items", documentCount: 1, shorterList: { items: 0, lastComplete: 1, held: true, toRemove: 1 } });
    expect(await docs(one)).toEqual(["1"]);
    expect(await outcomeRows(one)).toEqual(acceptedEmpty);

    // A list much shorter than the documents held is refused too, and can be accepted: exactly what it shows goes.
    const short = await emptied("Emptied, then a short list");
    list = items(...range(10));
    await partial(short, 3);
    list = items(1);
    const refused = await sync(short);
    expect(refused).toMatchObject({ status: "succeeded", documentCount: 4, shorterList: { items: 1, lastComplete: 4, held: true, toRemove: 3 } });
    expect(refused.lastError).toBe(heldNote(1, 4));
    expect(await outcomeRows(short)).toEqual(acceptedEmpty);
    expect(await sync(short, await accepting(short))).toMatchObject({ status: "succeeded", lastError: null, documentCount: 1, shorterList: null });
    expect(await docs(short)).toEqual(["1"]);
    expect((await outcomeRows(short)).at(-1)).toEqual(["sources.shorter-list-applied", { accepted: 1, items: 1, lastComplete: 4, removed: 3 }]);
  });

  it("measures a list against the documents held when syncs that removed nothing stored more than the last complete sync listed", async () => {
    // Four items, then twenty of which page 6 fails: ten are held, the measure stays 4. A list of two is under half
    // of what is held: refused, and removed only once accepted.
    const grown = await create("Grown, then a short list", items(1, 2, 3, 4));
    list = items(...range(20));
    expect(await partial(grown, 6)).toMatchObject({ documentCount: 10 });
    expect(await state(grown)).toMatchObject({ goodItems: 4 });
    list = items(1, 2);
    const refused = await sync(grown);
    expect(refused).toMatchObject({ status: "succeeded", documentCount: 10, lastError: heldNote(2, 10), shorterList: { items: 2, lastComplete: 10, held: true, toRemove: 8 } });
    expect(await outcomeRows(grown)).toEqual([]);
    expect(await sync(grown, await accepting(grown))).toMatchObject({ status: "succeeded", lastError: null, documentCount: 2, shorterList: null });
    expect(await outcomeRows(grown)).toEqual([["sources.shorter-list-applied", { accepted: 2, items: 2, lastComplete: 10, removed: 8 }]]);
    expect(await state(grown)).toMatchObject({ goodItems: 2 });

    // After an accepted list of one (the measure is 1), a read of ten whose page 3 fails holds four: a list of one is refused.
    const accepted = await create("Accepted one, then grown", items(...range(10)));
    list = items(1);
    await sync(accepted);
    expect(await sync(accepted, await accepting(accepted))).toMatchObject({ documentCount: 1 });
    list = items(...range(10));
    expect(await partial(accepted, 3)).toMatchObject({ documentCount: 4 });
    expect(await state(accepted)).toMatchObject({ goodItems: 1 });
    list = items(1);
    expect(await sync(accepted)).toMatchObject({ documentCount: 4, lastError: heldNote(1, 4), shorterList: { items: 1, lastComplete: 4, held: true, toRemove: 3 } });
    expect(await docs(accepted)).toEqual(["1", "2", "3", "4"]);

    // A page that fails at every sync while the API grows: what is held grows, the measure does not; then a 200 that
    // lists four items is refused.
    const failing = await create("Failing page", items(...range(6)));
    for (const n of [20, 30, 40]) {
      list = items(...range(n));
      await partial(failing, 8);
    }
    expect(await source(failing)).toMatchObject({ documentCount: 14 });
    expect(await state(failing)).toMatchObject({ goodItems: 6 });
    list = items(...range(4));
    expect(await sync(failing)).toMatchObject({ documentCount: 14, shorterList: { items: 4, lastComplete: 14, held: true, toRemove: 10 } });
    expect(await outcomeRows(failing)).toEqual([]);
  });

  it("measures a list against the documents held after a change of the settings, so a narrower list is accepted once", async () => {
    // The settings change (here the item limit), then a read whose page 6 fails, then a list of one: refused.
    const changed = await create("Settings, then a short list", items(...range(10)));
    await admin("PATCH", `/sources/${changed}`, { maxPages: 300 });
    list = items(...range(20));
    await partial(changed, 6);
    list = items(1);
    expect(await sync(changed)).toMatchObject({ status: "succeeded", documentCount: 10, lastError: heldNote(1, 10), shorterList: { items: 1, lastComplete: 10, held: true, toRemove: 9 } });
    // The narrowing was meant: accepted once, it removes the nine, and the list of one is the measure from then on.
    expect(await sync(changed, await accepting(changed))).toMatchObject({ status: "succeeded", lastError: null, documentCount: 1, shorterList: null });
    expect(await outcomeRows(changed)).toEqual([["sources.shorter-list-applied", { accepted: 1, items: 1, lastComplete: 10, removed: 9 }]]);
    expect(await state(changed)).toMatchObject({ goodItems: 1 });
    expect(await sync(changed)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 1, shorterList: null });

    // After an accepted empty list (the measure is 0), the settings change and a read whose page 3 fails holds four:
    // a list of one is refused, an empty list too.
    const emptiedThenChanged = await emptied("Emptied, settings, then a short list");
    await admin("PATCH", `/sources/${emptiedThenChanged}`, { maxPages: 300 });
    list = items(...range(10));
    await partial(emptiedThenChanged, 3);
    list = items(1);
    expect(await sync(emptiedThenChanged)).toMatchObject({ documentCount: 4, shorterList: { items: 1, lastComplete: 4, held: true, toRemove: 3 } });
    list = [];
    expect(await sync(emptiedThenChanged)).toMatchObject({ status: "failed", documentCount: 4, shorterList: { items: 0, lastComplete: 4, held: true, toRemove: 4 } });
    expect(await outcomeRows(emptiedThenChanged)).toEqual(acceptedEmpty);

    // A source that holds one document, after a change of its settings: an empty list is refused and offered.
    const single = await create("Settings, one document", items(1));
    await admin("PATCH", `/sources/${single}`, { maxPages: 300 });
    list = [];
    expect(await sync(single)).toMatchObject({ status: "failed", lastError: "the API returned no items", documentCount: 1, shorterList: { items: 0, lastComplete: 1, held: true, toRemove: 1 } });
  });

  it("keeps the id of the same list refused again when its sync stored items the source did not hold", async () => {
    // After an accepted empty list and a read whose page 3 fails (four held), the API lists one item it never listed:
    // that sync stores it, so the source holds five, and says so. Refused again, the list keeps its id and numbers.
    const id = await emptied("Same list, new item");
    list = items(...range(10));
    await partial(id, 3);
    list = items(99);
    const first = await sync(id);
    expect(first).toMatchObject({ documentCount: 5, lastError: heldNote(1, 5), shorterList: { items: 1, lastComplete: 5, held: true, toRemove: 4 } });
    const second = await sync(id);
    expect(second.shorterList).toEqual(first.shorterList);
    expect((await sync(id)).shorterList).toEqual(first.shorterList);
    // The id read first is still the list's: accepted by it, exactly the four shown go.
    expect(await sync(id, { acceptShorterList: { id: first.shorterList.id } })).toMatchObject({ status: "succeeded", lastError: null, documentCount: 1, shorterList: null });
    expect(await docs(id)).toEqual(["99"]);
    expect((await outcomeRows(id)).at(-1)).toEqual(["sources.shorter-list-applied", { accepted: 1, items: 1, lastComplete: 5, removed: 4 }]);

    // The same with a measure: ten items, then three of which one is new.
    const measured = await create("Same list, measured", items(...range(10)));
    list = items(1, 2, 11);
    const before = (await sync(measured)).shorterList;
    expect(before).toMatchObject({ items: 3, lastComplete: 11, held: true, toRemove: 8 });
    expect((await sync(measured)).shorterList).toEqual(before);
  });

  it("never removes after a partial read: a page that fails, the item limit, an item that failed", async () => {
    const outcome = async (id: string) => (await audit(id)).filter((r) => r.action.startsWith("sources.shorter-list")).at(-1);

    // A page that cannot be read: how long the list is stays unknown.
    const paged = await create("Partial: page", items(...range(10)));
    list = items(1, 2, 3);
    await sync(paged);
    await admin("POST", `/sources/${paged}/sync`, await accepting(paged), 202);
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
    await admin("POST", `/sources/${limited}/sync`, await accepting(limited), 202);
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
    await admin("POST", `/sources/${failed}/sync`, await accepting(failed), 202);
    list = [item(1), item(2, ""), item(3)];
    await runJobs();
    const afterItem = await source(failed);
    expect(afterItem).toMatchObject({ status: "succeeded", documentCount: 10, shorterList: { items: 3, lastComplete: 10 } });
    expect(afterItem.lastError).toMatch(/the accepted shorter list of 3 items was not applied: the read was not complete\)$/);
    expect(await outcome(failed)).toMatchObject({ changes: { reason: "incomplete", items: 3, removed: 0 } });
    for (const id of [paged, limited, failed]) expect((await synced(id)).some((e) => e.acceptedShorterList)).toBe(false);

    // An empty page that points to one that fails: whether items follow is unknown, so there is nothing to accept.
    // The sync fails as any other, saying which page failed, and its job tries again; once the page answers, the
    // empty list is refused and offered.
    const feed = { url: `${base}/feed`, config: { ...config, pagination: { type: "nextUrl", nextPath: "next" } } };
    const pointed = await create("Partial: empty page", items(1, 2), feed);
    list = [];
    failPage = 2;
    await admin("POST", `/sources/${pointed}/sync`, undefined, 202);
    await runOnce();
    failPage = null;
    expect(await source(pointed)).toMatchObject({ status: "failed", lastError: "could not read page 2: HTTP 500; the pages read listed no items", documentCount: 2, shorterList: null });
    expect((await jobsOf(pointed)).at(-1)).toMatchObject({ status: "queued", attempts: 1 });
    await runJobs({ retries: true });
    expect(await source(pointed)).toMatchObject({ status: "failed", lastError: "the API returned no items", documentCount: 2, shorterList: { items: 0, toRemove: 2 } });
    expect((await jobsOf(pointed)).at(-1)).toMatchObject({ status: "succeeded", attempts: 2 });

    // The same while an acceptance waits: it is kept for the next attempt, which applies it.
    await admin("POST", `/sources/${pointed}/sync`, await accepting(pointed), 202);
    failPage = 2;
    await runOnce();
    failPage = null;
    expect(await source(pointed)).toMatchObject({ status: "failed", lastError: "could not read page 2: HTTP 500; the pages read listed no items", documentCount: 2 });
    expect((await jobsOf(pointed)).at(-1)).toMatchObject({ status: "queued", attempts: 1, payload: { acceptShorterList: { items: 0, toRemove: 2 } } });
    expect(await outcome(pointed)).toBeUndefined();
    await runJobs({ retries: true });
    expect(await source(pointed)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 0, shorterList: null });
    expect((await audit(pointed)).filter((r) => r.action.startsWith("sources.shorter-list")).map((r) => [r.action, r.changes])).toEqual([
      ["sources.shorter-list-applied", { accepted: 0, items: 0, lastComplete: 2, removed: 2 }],
    ]);
  });

  it("records an accepted sync that failed, or found the list no shorter, as not applied", async () => {
    const id = await create("Outcomes", items(...range(6)));
    list = items(1, 2);
    await sync(id);
    await admin("POST", `/sources/${id}/sync`, await accepting(id), 202);
    failPage = 1;
    // Each attempt fails before reading the list: one entry, after the last attempt.
    await runOnce();
    expect(await outcomeRows(id)).toEqual([]);
    await runJobs({ retries: true });
    failPage = null;
    expect(await source(id)).toMatchObject({ status: "failed", lastError: "HTTP 500", documentCount: 6 });
    expect(await jobsOf(id)).toMatchObject([{}, {}, { status: "failed", attempts: 3 }]);

    list = items(1, 2);
    await sync(id);
    await admin("POST", `/sources/${id}/sync`, await accepting(id), 202);
    list = items(1, 2, 3, 4, 5); // back to an ordinary list: an ordinary sync
    await runJobs();
    expect(await source(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 5 });
    const outcomes = (await audit(id)).filter((r) => r.action.startsWith("sources.shorter-list"));
    expect(outcomes.map((r) => [r.action, r.changes])).toEqual([
      ["sources.shorter-list-not-applied", { accepted: 2, items: null, lastComplete: null, removed: 0, reason: "failed", error: "HTTP 500" }],
      ["sources.shorter-list-not-applied", { accepted: 2, items: 5, lastComplete: 6, removed: 1, reason: "not_needed" }],
    ]);
  });

  it("records an accepted sync whose job stopped at its last attempt as not applied, once", async () => {
    const id = await create("Stopped", items(...range(6)));
    list = items(1, 2);
    await sync(id);
    await admin("POST", `/sources/${id}/sync`, await accepting(id), 202);
    // Its worker stopped during the last attempt: the job is found stale and failed, and its gaveUp ends the sync.
    await sql`UPDATE jobs SET status = 'running', attempts = 3, locked_at = now() - interval '1 hour' WHERE status = 'queued' AND payload->>'sourceId' = ${id}`;
    await sql`UPDATE knowledge_sources SET status = 'running' WHERE id = ${id}`;
    const gaveUp = ingestGaveUp(s.ingest);
    await new JobWorker(sql, s.log, { ingest_source: ingestJob(s.ingest) }, undefined, undefined, { gaveUp: { ingest_source: gaveUp } }).tick(["ingest_source"]);
    expect(await source(id)).toMatchObject({ status: "failed", lastError: STOPPED_ERROR, documentCount: 6 });
    const notApplied = ["sources.shorter-list-not-applied", { accepted: 2, items: null, lastComplete: null, removed: 0, reason: "failed", error: STOPPED_ERROR }];
    expect(await outcomeRows(id)).toEqual([notApplied]);
    const [job] = (await jobsOf(id)).slice(-1);
    expect(job).toMatchObject({ status: "failed", attempts: 3, payload: { sourceId: id } });
    expect(job!.payload).not.toHaveProperty("acceptShorterList");
    // Ended again (two workers found it stale at once): still one entry.
    const [row] = await sql<{ id: string; tenant_id: string }[]>`SELECT id, tenant_id FROM jobs WHERE payload->>'sourceId' = ${id} ORDER BY created_at DESC, id DESC LIMIT 1`;
    await gaveUp({ id: row!.id, tenant_id: row!.tenant_id, payload: { sourceId: id, acceptShorterList: { items: 2, toRemove: 4, digest: "d", scope: "s", actor: { type: "user", id: null, name: null } } } }, STOPPED_ERROR);
    expect(await outcomeRows(id)).toEqual([notApplied]);
  });

  it("forgets a refused list when the API answers that nothing changed since its last complete read", async () => {
    etags = true;
    try {
      const id = await create("Unchanged", items(1, 2, 3));
      list = [];
      expect((await sync(id)).shorterList).toMatchObject({ items: 0, lastComplete: 3 });
      // The API is back to the list of its last complete read before the accepted sync runs: 304 Not Modified.
      list = items(1, 2, 3);
      expect(await sync(id, await accepting(id))).toMatchObject({ status: "succeeded", lastError: null, documentCount: 3, shorterList: null });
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
    const unknown = { acceptShorterList: { id: "0".repeat(32) } };

    // Nothing refused yet: nothing to accept.
    const nothing = await call(adminKey, "POST", `/sources/${id}/sync`, unknown);
    expect(nothing).toMatchObject({ status: 409, body: { error: { code: "conflict", details: { reason: "changed" } } } });
    // While a sync is queued, that is the answer: it may refuse a list.
    expect((await call(adminKey, "POST", `/sources/${id}/sync`)).status).toBe(202);
    expect(await call(adminKey, "POST", `/sources/${id}/sync`, unknown)).toMatchObject({ status: 409, body: { error: { details: { reason: "already_running" } } } });
    await runJobs();
    expect((await source(id)).shorterList).toMatchObject({ items: 2, lastComplete: 6 });
    const accept = await accepting(id);

    // Read-only roles cannot; editors, who sync sources, can.
    expect((await call(tokens.viewer!, "POST", `/sources/${id}/sync`, accept)).status).toBe(403);
    expect(await state(id)).toHaveProperty("refused");
    // The list is named by its id; a count alone names none.
    for (const bad of [{}, { id: "" }, { id: 2 }, { id: "x".repeat(65) }, { items: 2 }]) {
      expect((await call(adminKey, "POST", `/sources/${id}/sync`, { acceptShorterList: bad })).status, JSON.stringify(bad)).toBe(400);
    }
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
    const read = (await sync(id)).shorterList;
    expect(read).toMatchObject({ items: 2 });
    await admin("PATCH", `/sources/${id}`, { maxPages: 300 });
    expect((await source(id)).shorterList).toBeNull();
    expect((await call(adminKey, "POST", `/sources/${id}/sync`, { acceptShorterList: { id: read.id } })).status).toBe(409);
  });

  it("waits for a sync that is running instead of dropping the acceptance", async () => {
    const id = await create("Busy", items(1, 2));
    await sql`INSERT INTO source_sync_leases (source_id, holder, expires_at) VALUES (${id}, 'another-worker', now() + interval '5 minutes')`;
    const job = (payload: Record<string, unknown>) => ingestJob(s.ingest)({ tenant_id: tenantId, payload: { sourceId: id, ...payload } });
    const acceptShorterList = { items: 1, toRemove: 1, digest: "d", scope: "s", actor: { type: "api_key", id: keyId, name: "test" }, requestId: "req-1" };
    await expect(job({ acceptShorterList })).rejects.toThrow(/already running/);
    await expect(job({})).resolves.toBeUndefined();
    await sql`DELETE FROM source_sync_leases WHERE source_id = ${id}`;

    // A job's acceptance is used only when it is whole; otherwise the sync is an ordinary one.
    expect(acceptanceOf({ acceptShorterList })).toEqual(acceptShorterList);
    const { toRemove: _t, digest: _d, scope: _s, ...fromRequest } = acceptShorterList;
    for (const bad of [{ ...acceptShorterList, items: -1 }, { ...acceptShorterList, items: 1.5 }, { ...acceptShorterList, actor: { type: "system" } }, { ...acceptShorterList, toRemove: -1 }, fromRequest, { items: 1 }, "1"]) {
      expect(acceptanceOf({ acceptShorterList: bad })).toBeUndefined();
    }
    expect(acceptanceOf({})).toBeUndefined();
  });

  it("removes exactly the documents the confirmation counted, or none when the API lists other items by then", async () => {
    // The API lists as many items as were accepted, but other ones: the ten documents would go, not the seven shown.
    const other = await create("Other items", items(...range(10)));
    list = items(1, 2, 3);
    expect((await sync(other)).shorterList).toMatchObject({ items: 3, lastComplete: 10, toRemove: 7 });
    await admin("POST", `/sources/${other}/sync`, await accepting(other), 202);
    list = items(11, 12, 13);
    await runJobs();
    const refusedAgain = await source(other);
    // Nothing removed; the list as it is now is offered instead.
    // It stored the three new items: the source holds thirteen documents, which the list is measured against.
    expect(refusedAgain).toMatchObject({ status: "succeeded", documentCount: 13, shorterList: { items: 3, lastComplete: 13, held: true, toRemove: 10 } });
    expect(refusedAgain.lastError).toBe(
      "the API returned 3 items, less than half of the 13 documents the source holds, so nothing was removed (the accepted shorter list of 3 items was not applied: it would remove other documents than those accepted)",
    );
    expect(await state(other)).toMatchObject({ goodItems: 10 });
    expect(await outcomeRows(other)).toEqual([["sources.shorter-list-not-applied", { accepted: 3, items: 3, lastComplete: 13, removed: 0, reason: "changed" }]]);

    // The same number of documents to remove, but not the ones shown: nothing either.
    const same = await create("Same count", items(...range(10)));
    list = items(1, 2, 3);
    expect((await sync(same)).shorterList).toMatchObject({ items: 3, toRemove: 7, titles: ["Item 4", "Item 5", "Item 6", "Item 7", "Item 8"] });
    await admin("POST", `/sources/${same}/sync`, await accepting(same), 202);
    list = items(1, 2, 4);
    await runJobs();
    expect(await source(same)).toMatchObject({ documentCount: 10, shorterList: { items: 3, toRemove: 7, titles: ["Item 3", "Item 5", "Item 6", "Item 7", "Item 8"] } });
    expect((await outcomeRows(same)).at(-1)).toEqual(["sources.shorter-list-not-applied", { accepted: 3, items: 3, lastComplete: 10, removed: 0, reason: "changed" }]);
    // Accepted as it is now, it goes through.
    expect(await sync(same, await accepting(same))).toMatchObject({ status: "succeeded", lastError: null, documentCount: 3, shorterList: null });
    expect(await docs(same)).toEqual(["1", "2", "4"]);
    expect((await outcomeRows(same)).at(-1)).toEqual(["sources.shorter-list-applied", { accepted: 3, items: 3, lastComplete: 10, removed: 7 }]);

    // An empty list accepted, but a document was deleted by hand meanwhile: nothing is removed, the sync fails as before.
    const emptied = await create("Empty, changed", items(1, 2, 3));
    list = [];
    await sync(emptied);
    await admin("POST", `/sources/${emptied}/sync`, await accepting(emptied), 202);
    await sql`DELETE FROM documents WHERE source_id = ${emptied} AND external_id = '3'`;
    await runJobs();
    expect(await source(emptied)).toMatchObject({
      status: "failed",
      lastError: "the API returned no items (the accepted shorter list of 0 items was not applied: it would remove other documents than those accepted)",
      documentCount: 2,
      shorterList: { items: 0, lastComplete: 3, toRemove: 2 },
    });
    expect(await outcomeRows(emptied)).toEqual([["sources.shorter-list-not-applied", { accepted: 0, items: 0, lastComplete: 3, removed: 0, reason: "changed" }]]);
  });

  it("accepts only the list that was read: one refused since answers 409 and removes nothing", async () => {
    const changed = { status: 409, body: { error: { code: "conflict", details: { reason: "changed" } } } };
    // An API client (a CMS module, a script) reads the refused list and shows it; a scheduled sync meanwhile
    // refuses another one with as many items: the ten documents would go, not the seven read.
    const client = await create("Read earlier", items(...range(10)));
    list = items(1, 2, 3);
    const read = (await sync(client)).shorterList;
    expect(read).toMatchObject({ items: 3, lastComplete: 10, toRemove: 7 });
    list = items(11, 12, 13);
    const now = (await sync(client)).shorterList;
    expect(now).toMatchObject({ items: 3, lastComplete: 13, held: true, toRemove: 10 });
    expect(now.id).not.toBe(read.id);
    expect(await call(adminKey, "POST", `/sources/${client}/sync`, { acceptShorterList: { id: read.id } })).toMatchObject(changed);
    await runJobs();
    expect(await docs(client)).toEqual(range(13).map(String));
    expect(await outcomeRows(client)).toEqual([]);
    // The list as it is now, accepted by its id, removes exactly what it shows.
    expect(await sync(client, { acceptShorterList: { id: now.id } })).toMatchObject({ status: "succeeded", documentCount: 3, shorterList: null });
    expect(await docs(client)).toEqual(["11", "12", "13"]);
    expect(await outcomeRows(client)).toEqual([["sources.shorter-list-applied", { accepted: 3, items: 3, lastComplete: 13, removed: 10 }]]);

    // The console shows the counts and five titles: another list can look the same while other documents go
    // (Item 11 was listed in the list shown and would be removed now).
    const look = await create("Same look", items(...range(12)));
    list = items(1, 2, 3, 4, 11);
    const shown = (await sync(look)).shorterList;
    list = items(1, 2, 3, 4, 12);
    const later = (await sync(look)).shorterList;
    const { id: shownId, ...shownLook } = shown;
    const { id: laterId, ...laterLook } = later;
    expect(laterLook).toEqual(shownLook);
    expect(laterId).not.toBe(shownId);
    expect(await call(adminKey, "POST", `/sources/${look}/sync`, { acceptShorterList: { id: shownId } })).toMatchObject(changed);
    await runJobs();
    expect(await docs(look)).toEqual(range(12).map(String));
    // The same list refused again keeps its id, and accepted by it removes exactly its documents.
    expect((await sync(look)).shorterList.id).toBe(laterId);
    expect(await sync(look, { acceptShorterList: { id: laterId } })).toMatchObject({ documentCount: 5, shorterList: null });
    expect(await docs(look)).toEqual(["1", "2", "3", "4", "12"]);
    expect(await outcomeRows(look)).toEqual([["sources.shorter-list-applied", { accepted: 5, items: 5, lastComplete: 12, removed: 7 }]]);

    // The same documents to remove under other counts (the API lists one item more): another list, as the numbers
    // read with it are not those of the list now.
    const counts = await create("Other counts", items(...range(10)));
    list = items(1, 2, 3);
    const before = (await sync(counts)).shorterList;
    list = items(1, 2, 3, 11);
    const more = (await sync(counts)).shorterList;
    expect(more).toMatchObject({ items: 4, lastComplete: 11, held: true, toRemove: before.toRemove, titles: before.titles });
    expect(more.id).not.toBe(before.id);
    expect(await call(adminKey, "POST", `/sources/${counts}/sync`, { acceptShorterList: { id: before.id } })).toMatchObject(changed);
  });

  it("counts an item the API lists several times once", async () => {
    // Accepted for three items, the API lists one three times: fewer items, nothing removed.
    const id = await create("Repeated", items(...range(10)));
    list = items(1, 2, 3);
    await sync(id);
    await admin("POST", `/sources/${id}/sync`, await accepting(id), 202);
    list = [item(1), item(1), item(1)];
    await runJobs();
    expect(await source(id)).toMatchObject({ documentCount: 10, shorterList: { items: 1, lastComplete: 10, toRemove: 9 } });
    expect(await outcomeRows(id)).toEqual([["sources.shorter-list-not-applied", { accepted: 3, items: 1, lastComplete: 10, removed: 0, reason: "fewer_items" }]]);

    // An ordinary sync of one item listed ten times is a much shorter list too.
    list = Array.from({ length: 10 }, () => item(1));
    const repeated = await sync(id);
    expect(repeated).toMatchObject({ documentCount: 10, shorterList: { items: 1, toRemove: 9 } });
    expect(repeated.lastError).toMatch(/^the API returned 1 items, less than half of the 10 /);

    // The measure for the next syncs counts each item once too.
    const measured = await create("Repeated, measured", items(1, 2, 3, 4));
    list = [item(1), item(1), item(2), item(3)];
    expect(await sync(measured)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 3 });
    expect(await state(measured)).toMatchObject({ goodItems: 3 });

    // An item listed but not read (its address cannot be built from a broken text) counts too: it is still listed.
    const unread = await create("Unread item", items(...range(10)), { config: { ...config, urlTemplate: "https://example.org/{{slug}}" } });
    list = [item(1), item(2), { ...item(3), slug: "\ud800" } as never];
    const counted = await sync(unread);
    expect(counted).toMatchObject({ documentCount: 10, shorterList: { items: 3, lastComplete: 10, toRemove: 7 } });
    expect(counted.lastError).toMatch(/^1 item\(s\) failed; the API returned 3 items, less than half of the 10 /);
  });

  it("does not apply an acceptance under settings changed after it", async () => {
    const id = await create("Settings after", items(1, 2, 3));
    list = [];
    expect((await sync(id)).shorterList).toMatchObject({ items: 0, lastComplete: 3 });
    await admin("POST", `/sources/${id}/sync`, await accepting(id), 202);
    // The settings change while that sync waits (a worker busy with another crawl, or an attempt to come).
    await admin("PATCH", `/sources/${id}`, { maxPages: 300 });
    await runJobs();
    // The empty list is refused as it is without an acceptance, and can be accepted under these settings.
    expect(await source(id)).toMatchObject({
      status: "failed",
      lastError: "the API returned no items (the accepted shorter list of 0 items was not applied: the source's settings changed)",
      documentCount: 3,
      shorterList: { items: 0, lastComplete: 3, toRemove: 3 },
    });
    expect(await outcomeRows(id)).toEqual([["sources.shorter-list-not-applied", { accepted: 0, items: 0, lastComplete: 3, removed: 0, reason: "settings_changed" }]]);
    expect(await sync(id, await accepting(id))).toMatchObject({ status: "succeeded", documentCount: 0 });

    // An id that is not the refused list's is not the list accepted.
    const other = await create("Other id", items(...range(6)));
    list = items(1, 2);
    await sync(other);
    expect(await call(adminKey, "POST", `/sources/${other}/sync`, { acceptShorterList: { id: "0".repeat(32) } })).toMatchObject({ status: 409, body: { error: { details: { reason: "changed" } } } });
  });

  it("queues one sync for requests at once, and takes one of two acceptances at once", async () => {
    const id = await create("At once", items(...range(6)));
    const ordinary = await Promise.all(Array.from({ length: 6 }, () => call(adminKey, "POST", `/sources/${id}/sync`)));
    expect(ordinary.map((r) => r.status)).toEqual([202, 202, 202, 202, 202, 202]);
    expect((await jobsOf(id)).filter((j) => j.status === "queued")).toHaveLength(1);
    list = items(1, 2);
    await runJobs();
    const accept = await accepting(id);
    for (let round = 0; round < 8; round++) {
      const two = await Promise.all([0, 1].map(() => call(adminKey, "POST", `/sources/${id}/sync`, accept)));
      expect(two.map((r) => r.status).sort()).toEqual([202, 409]);
      expect((await jobsOf(id)).filter((j) => j.status === "queued")).toHaveLength(1);
      // Back to the refused list, without running the sync.
      await sql`UPDATE jobs SET status = 'failed' WHERE type = 'ingest_source' AND status = 'queued'`;
      await sql`UPDATE knowledge_sources SET status = 'succeeded' WHERE id = ${id}`;
    }

    // Two schedulers (two servers) that find the same source due at once queue one sync too.
    const due = await create("Due", items(1, 2), { syncIntervalHours: 1 });
    await sql`UPDATE knowledge_sources SET updated_at = now() - interval '2 hours' WHERE id = ${due}`;
    expect((await Promise.all([scheduleDueSyncs(sql), scheduleDueSyncs(sql)])).sort()).toEqual([0, 1]);
    expect((await jobsOf(due)).filter((j) => j.status === "queued")).toEqual([{ status: "queued", attempts: 0, payload: { sourceId: due } }]);
    await runJobs();
  });

  it("takes the sync requests it took before 1.0.45, and reads a body only when it is sent as JSON", async () => {
    const id = await create("Bodies", items(...range(6)));
    // A list to accept: a body read by mistake would accept it.
    list = items(1, 2);
    await sync(id);
    const acceptance = JSON.stringify(await accepting(id));
    const post = async (body?: string, type?: string) =>
      (await app.request(`/v1/admin/sources/${id}/sync`, { method: "POST", headers: { authorization: `Bearer ${adminKey}`, ...(type ? { "content-type": type } : {}) }, body })).status;
    /** The payload of the sync the request queued; then back to before it. */
    const queued = async () => {
      const jobs = (await jobsOf(id)).filter((j) => j.status === "queued").map((j) => j.payload);
      await sql`DELETE FROM jobs WHERE type = 'ingest_source' AND status = 'queued'`;
      await sql`UPDATE knowledge_sources SET status = 'succeeded' WHERE id = ${id}`;
      return jobs;
    };
    const json = "application/json";
    const ordinary: [string | undefined, string | undefined][] = [
      [undefined, undefined],
      ["", json],
      [" \n", json],
      ["{}", json],
      ["null", json],
      ["[]", json], // PHP's json_encode([]), as Guzzle sends ['json' => []]
      ['{"force":true}', json],
      ["[1]", json],
      ["5", json],
      ["a=b", "application/x-www-form-urlencoded"],
      ["{not json", "text/plain"],
      ["{}", undefined],
      // Not sent as JSON: not read, whatever it holds (curl -d sends a form; text/json is not JSON's type).
      [acceptance, "application/x-www-form-urlencoded"],
      [acceptance, "text/plain"],
      [acceptance, "text/json"],
      [acceptance, "application/jsonx"],
      ["{not json", "text/json"],
      [JSON.stringify({ note: "a\u0000b" }), "text/plain"],
      // Sent as JSON but not JSON, or with fields the route does not read: as before 1.0.45, an ordinary sync.
      ["{not json", json],
      ['{"acceptShorterList":', "application/vnd.api+json"],
      [JSON.stringify({ note: "a\u0000b" }), json],
    ];
    for (const [body, type] of ordinary) {
      expect(await post(body, type), `${type}: ${body}`).toBe(202);
      expect(await queued(), `${type}: ${body}`).toEqual([{ sourceId: id }]);
    }
    // A body sent as JSON, by any JSON type, is read: it may accept the list.
    // Media types are case-insensitive, and space may come before their parameters.
    for (const type of [json, `${json}; charset=utf-8`, "Application/JSON", "application/json ; charset=UTF-8", "application/vnd.api+json", "application/problem+json"]) {
      expect(await post('{"acceptShorterList":{"id":"0"}}', type), type).toBe(409);
    }
    expect(await post(acceptance, "application/vnd.api+json")).toBe(202);
    expect(await queued()).toMatchObject([{ sourceId: id, acceptShorterList: { items: 2, toRemove: 4 } }]);
    // Only an acceptance that is not one is refused: of the wrong shape, or with text no database can store.
    for (const body of ['{"acceptShorterList":null}', '{"acceptShorterList":{}}', JSON.stringify({ acceptShorterList: { id: "a\u0000b" } })]) {
      expect(await post(body, json), body).toBe(400);
    }

    // Queueing a sync clears the error of the last one.
    failPage = 1;
    expect(await sync(id)).toMatchObject({ status: "failed", lastError: "HTTP 500" });
    failPage = null;
    expect(await admin("POST", `/sources/${id}/sync`, undefined, 202)).toMatchObject({ status: "queued", lastError: null });
    expect(await source(id)).toMatchObject({ status: "queued", lastError: null });
    await runJobs();
  });

  it("offers no list when the sync fails because its items yield no document", async () => {
    const extra = (i: number) => ({ ...item(i), extra: `Extra text of item ${i}, long enough to index it.` });
    const id = await create("No documents", range(6).map(extra), { config: { ...config, template: "{{extra}}" } });
    list = [item(1), item(2)]; // no `extra`: neither item is a document
    expect(await sync(id)).toMatchObject({ status: "failed", lastError: "no pages could be ingested (0 failed)", documentCount: 6, shorterList: null });
  });

  it("tries an accepted sync again when it lost its lease, and records its outcome once", async () => {
    const id = await create("Lease lost", items(...range(6)));
    list = items(1, 2);
    await sync(id);
    await admin("POST", `/sources/${id}/sync`, await accepting(id), 202);
    // Another worker takes the source over while this sync reads the API.
    onRequest = async () => void (await sql`UPDATE source_sync_leases SET holder = 'another', expires_at = now() + interval '5 minutes' WHERE source_id = ${id}`);
    try {
      await runOnce();
    } finally {
      onRequest = null;
    }
    expect(await docs(id)).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(await outcomeRows(id)).toEqual([]);
    expect((await jobsOf(id)).at(-1)).toMatchObject({ status: "queued", attempts: 1, payload: { acceptShorterList: { items: 2 } } });
    // The other sync ends; the next attempt applies the list.
    await sql`DELETE FROM source_sync_leases WHERE source_id = ${id}`;
    await runJobs({ retries: true });
    expect(await docs(id)).toEqual(["1", "2"]);
    expect(await outcomeRows(id)).toEqual([["sources.shorter-list-applied", { accepted: 2, items: 2, lastComplete: 6, removed: 4 }]]);
    expect((await jobsOf(id)).at(-1)).toEqual({ status: "succeeded", attempts: 2, payload: { sourceId: id } });

    // Held by another sync through every attempt: not applied, recorded once after the last one.
    const held = await create("Lease held", items(...range(6)));
    list = items(1, 2);
    await sync(held);
    await admin("POST", `/sources/${held}/sync`, await accepting(held), 202);
    await sql`INSERT INTO source_sync_leases (source_id, holder, expires_at) VALUES (${held}, 'another', now() + interval '5 minutes')`;
    await runJobs({ retries: true });
    await sql`DELETE FROM source_sync_leases WHERE source_id = ${held}`;
    expect((await jobsOf(held)).at(-1)).toMatchObject({ status: "failed", attempts: 3 });
    expect(await outcomeRows(held)).toEqual([
      [
        "sources.shorter-list-not-applied",
        { accepted: 2, items: null, lastComplete: null, removed: 0, reason: "failed", error: "a sync of this source is already running: the accepted shorter list waits for the next attempt" },
      ],
    ]);
    expect(await docs(held)).toEqual(["1", "2", "3", "4", "5", "6"]);
  });

  it("keeps an acceptance whose removal failed for the next attempt, and records nothing until then", async () => {
    const id = await create("Removal failed", items(...range(6)));
    list = items(1, 2);
    await sync(id);
    await admin("POST", `/sources/${id}/sync`, await accepting(id), 202);
    // Removing fails inside the sync's last write, after the list was read and checked.
    await sql.unsafe("CREATE FUNCTION test_refuse_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'removing failed'; END $$");
    await sql.unsafe(`CREATE TRIGGER test_refuse_delete BEFORE DELETE ON documents FOR EACH ROW WHEN (OLD.source_id = '${id}') EXECUTE FUNCTION test_refuse_delete()`);
    try {
      await runOnce();
    } finally {
      await sql.unsafe("DROP TRIGGER test_refuse_delete ON documents; DROP FUNCTION test_refuse_delete()");
    }
    // Nothing removed, nothing recorded: the acceptance stays on its job.
    expect(await docs(id)).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(await outcomeRows(id)).toEqual([]);
    expect(await source(id)).toMatchObject({ status: "failed", lastError: "removing failed", documentCount: 6 });
    expect((await jobsOf(id)).at(-1)).toMatchObject({ status: "queued", attempts: 1, payload: { acceptShorterList: { items: 2, toRemove: 4 } } });
    // The next attempt applies it, and records it once.
    await runJobs({ retries: true });
    expect(await docs(id)).toEqual(["1", "2"]);
    expect(await outcomeRows(id)).toEqual([["sources.shorter-list-applied", { accepted: 2, items: 2, lastComplete: 6, removed: 4 }]]);
  });

  it("offers a refused empty list at once: its sync is not tried again", async () => {
    const id = await create("Empty at once", items(1, 2, 3));
    list = [];
    await admin("POST", `/sources/${id}/sync`, undefined, 202);
    await runOnce();
    expect(await source(id)).toMatchObject({ status: "failed", lastError: "the API returned no items", shorterList: { items: 0, toRemove: 3 } });
    // The same list would be refused again: the job ends, nothing waits to be tried again.
    expect((await jobsOf(id)).at(-1)).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(await admin("POST", `/sources/${id}/sync`, await accepting(id), 202)).toMatchObject({ status: "queued" });
    await runJobs();
    expect(await source(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 0, shorterList: null });

    // An accepted list that is refused again (the API lists fewer items still) ends its job too.
    const fewer = await create("Fewer, at once", items(...range(6)));
    list = items(1, 2);
    await sync(fewer);
    await admin("POST", `/sources/${fewer}/sync`, await accepting(fewer), 202);
    list = [];
    await runOnce();
    expect(await source(fewer)).toMatchObject({ status: "failed", documentCount: 6, shorterList: { items: 0, toRemove: 6 } });
    expect((await jobsOf(fewer)).at(-1)).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(await outcomeRows(fewer)).toEqual([["sources.shorter-list-not-applied", { accepted: 2, items: 0, lastComplete: 6, removed: 0, reason: "fewer_items" }]]);
    expect(await sync(fewer, await accepting(fewer))).toMatchObject({ status: "succeeded", documentCount: 0 });
  });

  it("takes no second acceptance while a sync of the source waits to be tried again, and uses each one once", async () => {
    const id = await create("Retry pending", items(...range(6)));
    list = items(1, 2);
    await sync(id);
    const accept = await accepting(id);
    await admin("POST", `/sources/${id}/sync`, accept, 202);
    // The first attempt fails before reading the list: its job will try again, with the acceptance.
    failPage = 1;
    await runOnce();
    failPage = null;
    expect((await jobsOf(id)).at(-1)).toMatchObject({ status: "queued", attempts: 1, payload: { acceptShorterList: { items: 2 } } });
    // Meanwhile an ordinary sync refuses the same list again, so the source offers it; a second acceptance
    // waits for the first one.
    await admin("POST", `/sources/${id}/sync`, undefined, 202);
    await runOnce();
    expect(await source(id)).toMatchObject({ status: "succeeded", shorterList: { id: accept.acceptShorterList.id } });
    expect(await call(adminKey, "POST", `/sources/${id}/sync`, accept)).toMatchObject({ status: 409, body: { error: { details: { reason: "already_running" } } } });
    await runJobs({ retries: true });
    expect(await docs(id)).toEqual(["1", "2"]);
    expect(await outcomeRows(id)).toEqual([["sources.shorter-list-applied", { accepted: 2, items: 2, lastComplete: 6, removed: 4 }]]);
  });

  it("uses an acceptance once when its job runs twice, and records it once", async () => {
    /** The queued job that carries the acceptance, as a second instance that claimed it at the same time read it. */
    const queuedJob = async (id: string) => {
      const [job] = await sql<{ id: string; payload: Record<string, unknown> }[]>`
        SELECT id, payload FROM jobs WHERE type = 'ingest_source' AND status = 'queued' AND payload->>'sourceId' = ${id}`;
      expect(job!.payload).toHaveProperty("acceptShorterList");
      return job!;
    };
    const runAgain = (job: { id: string; payload: Record<string, unknown> }, attempts = 2) =>
      ingestJob(s.ingest)({ tenant_id: tenantId, id: job.id, attempts, payload: job.payload });

    // Applied by the first run; the second finds the list no shorter: no second entry.
    const id = await create("Twice", items(...range(6)));
    list = items(1, 2);
    await sync(id);
    await admin("POST", `/sources/${id}/sync`, await accepting(id), 202);
    const job = await queuedJob(id);
    await runJobs();
    await runAgain(job);
    expect(await docs(id)).toEqual(["1", "2"]);
    // Nor when the second finds the source busy on its last attempt.
    await sql`INSERT INTO source_sync_leases (source_id, holder, expires_at) VALUES (${id}, 'another', now() + interval '5 minutes')`;
    await expect(runAgain(job, 3)).rejects.toThrow(/already running/);
    await sql`DELETE FROM source_sync_leases WHERE source_id = ${id}`;
    expect(await outcomeRows(id)).toEqual([["sources.shorter-list-applied", { accepted: 2, items: 2, lastComplete: 6, removed: 4 }]]);

    // Not applied by the first run (other documents would go); by the second run the API lists what would remove
    // exactly the documents accepted: that run is an ordinary sync, which removes nothing and records nothing.
    const stale = await create("Twice, stale", items(...range(10)));
    list = items(1, 2, 3);
    await sync(stale);
    await admin("POST", `/sources/${stale}/sync`, await accepting(stale), 202);
    const first = await queuedJob(stale);
    list = items(1, 2, 11);
    await runJobs();
    list = items(1, 2, 3, 11);
    await runAgain(first);
    expect(await docs(stale)).toEqual([...range(11).map(String)]);
    const after = await source(stale);
    expect(after).toMatchObject({ status: "succeeded", documentCount: 11, shorterList: { items: 4, lastComplete: 11, held: true, toRemove: 7 } });
    expect(after.lastError).toBe(heldNote(4, 11));
    // Its notes are an ordinary sync's too, also when the list is empty.
    list = items(1, 11);
    await runAgain(first);
    expect((await source(stale)).lastError).toBe(heldNote(2, 11));
    list = [];
    await runAgain(first);
    expect(await source(stale)).toMatchObject({ status: "failed", lastError: "the API returned no items", documentCount: 11, shorterList: { items: 0, toRemove: 11 } });
    expect(await outcomeRows(stale)).toEqual([["sources.shorter-list-not-applied", { accepted: 3, items: 3, lastComplete: 11, removed: 0, reason: "changed" }]]);
    expect((await synced(stale)).some((e) => e.acceptedShorterList)).toBe(false);

    // Both runs find the API unchanged since its last complete read (304): one entry.
    etags = true;
    try {
      const same = await create("Twice, unchanged", items(1, 2, 3));
      list = [];
      await sync(same);
      await admin("POST", `/sources/${same}/sync`, await accepting(same), 202);
      const unchanged = await queuedJob(same);
      list = items(1, 2, 3);
      await runJobs();
      await runAgain(unchanged);
      expect((await synced(same)).filter((e) => e.unchanged)).toHaveLength(2);
      expect(await outcomeRows(same)).toEqual([["sources.shorter-list-not-applied", { accepted: 0, items: null, lastComplete: 3, removed: 0, reason: "not_needed" }]]);
    } finally {
      etags = false;
    }
  });

  it("ends an accepted sync of a source deleted meanwhile at once", async () => {
    const id = await create("Deleted", items(...range(6)));
    list = items(1, 2);
    await sync(id);
    await admin("POST", `/sources/${id}/sync`, await accepting(id), 202);
    await admin("DELETE", `/sources/${id}`, undefined, 204);
    await runOnce();
    expect(await jobsOf(id)).toMatchObject([{}, {}, { status: "succeeded", attempts: 1 }]);
    expect(await outcomeRows(id)).toEqual([
      ["sources.shorter-list-not-applied", { accepted: 2, items: null, lastComplete: null, removed: 0, reason: "failed", error: "the source was deleted" }],
    ]);

    // Deleted right after the sync claimed it, before it read the source: the same, on the first attempt.
    const late = await create("Deleted after the claim", items(...range(6)));
    list = items(1, 2);
    await sync(late);
    await admin("POST", `/sources/${late}/sync`, await accepting(late), 202);
    await sql.unsafe("CREATE FUNCTION test_delete_claimed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN DELETE FROM knowledge_sources WHERE id = NEW.source_id; RETURN NULL; END $$");
    await sql.unsafe(`CREATE TRIGGER test_delete_claimed AFTER INSERT ON source_sync_leases FOR EACH ROW WHEN (NEW.source_id = '${late}') EXECUTE FUNCTION test_delete_claimed()`);
    try {
      await runOnce();
    } finally {
      await sql.unsafe("DROP TRIGGER test_delete_claimed ON source_sync_leases; DROP FUNCTION test_delete_claimed()");
    }
    expect(await jobsOf(late)).toMatchObject([{}, {}, { status: "succeeded", attempts: 1 }]);
    expect(await outcomeRows(late)).toEqual([
      ["sources.shorter-list-not-applied", { accepted: 2, items: null, lastComplete: null, removed: 0, reason: "failed", error: "the source was deleted" }],
    ]);
  });

  it("uses an acceptance only on a list source (api, sitemap), and shows a refused list only there", async () => {
    // Neither happens through the API (a source's type never changes): a sync state and a job written by hand.
    const page = await admin("POST", "/sources", { name: "Other type", type: "url", url: `${base}/missing` }, 201);
    await runJobs();
    const [row] = await sql<{ url: string; config: Record<string, unknown> | null; max_pages: number }[]>`SELECT url, config, max_pages FROM knowledge_sources WHERE id = ${page.id}`;
    const refused = { items: 1, lastComplete: 4, held: false, toRemove: 3, titles: ["Item 2"], scope: apiScopeKey(row! as never), digest: "d" };
    await sql`UPDATE knowledge_sources SET sync_state = ${sql.json({ refused } as never)} WHERE id = ${page.id}`;
    expect((await source(page.id)).shorterList).toBeNull();
    const acceptShorterList = { items: 1, toRemove: 3, digest: "d", scope: refused.scope, actor: { type: "api_key", id: keyId, name: "test" }, requestId: "req-1" };
    // The first of 3 attempts: the acceptance ends at once, the sync is an ordinary one (this one fails).
    const payload = { sourceId: page.id, acceptShorterList };
    await sql`INSERT INTO jobs (id, tenant_id, type, payload, status, attempts) VALUES ('job_by_hand', ${tenantId}, 'ingest_source', ${sql.json(payload as never)}, 'running', 1)`;
    await ingestJob(s.ingest)({ tenant_id: tenantId, id: "job_by_hand", attempts: 1, payload }).catch(() => {});
    expect(await outcomeRows(page.id)).toEqual([
      ["sources.shorter-list-not-applied", { accepted: 1, items: null, lastComplete: null, removed: 0, reason: "failed", error: "only api and sitemap sources refuse a shorter list" }],
    ]);
  });

  it("names the documents it would remove with numbers in order", async () => {
    const id = await create("Natural order", items(...range(12)));
    list = items(1, 2, 3);
    expect((await sync(id)).shorterList).toMatchObject({ toRemove: 9, titles: ["Item 4", "Item 5", "Item 6", "Item 7", "Item 8"] });
    list = items(1, 2, 3, 4, 5);
    expect((await sync(id)).shorterList).toMatchObject({ toRemove: 7, titles: ["Item 6", "Item 7", "Item 8", "Item 9", "Item 10"] });
  });

  it("neither shows nor accepts a refused list whose acceptance its sync could not apply", async () => {
    const id = await create("Incomplete refusal", items(...range(6)));
    list = items(1, 2);
    expect((await sync(id)).shorterList).toMatchObject({ items: 2, toRemove: 4 });
    const st = (await state(id)) as { refused: Record<string, unknown> };
    // Without the digest of what it removes, or what its count of the last complete sync counts (as unreleased builds
    // stored them), or with a count missing or wrong.
    const { digest: _d, ...noDigest } = st.refused;
    const { held: _h, ...noHeld } = st.refused;
    const { toRemove: _t, ...noCount } = st.refused;
    for (const refused of [noDigest, noHeld, { ...st.refused, held: "false" }, noCount, { ...st.refused, items: "2" }, { ...st.refused, lastComplete: -1 }, { ...st.refused, titles: null }]) {
      await sql`UPDATE knowledge_sources SET sync_state = ${sql.json({ ...st, refused } as never)} WHERE id = ${id}`;
      expect((await source(id)).shorterList, JSON.stringify(refused)).toBeNull();
      const named = shorterListId(id, refused as never);
      expect(await call(adminKey, "POST", `/sources/${id}/sync`, { acceptShorterList: { id: named } })).toMatchObject({ status: 409, body: { error: { details: { reason: "changed" } } } });
      expect((await jobsOf(id)).filter((j) => j.status === "queued")).toEqual([]);
    }
    // The next sync refuses the list again, whole: then it can be accepted, and its outcome is recorded.
    expect((await sync(id)).shorterList).toMatchObject({ items: 2, toRemove: 4 });
    expect(await sync(id, await accepting(id))).toMatchObject({ status: "succeeded", documentCount: 2 });
    expect(await outcomeRows(id)).toEqual([["sources.shorter-list-applied", { accepted: 2, items: 2, lastComplete: 6, removed: 4 }]]);
  });

  it("gives the same list refused by two sources with the same settings two ids", async () => {
    const a = await create("Twin A", items(...range(6)));
    const b = await create("Twin B", items(...range(6)));
    list = items(1, 2);
    const listA = (await sync(a)).shorterList;
    const listB = (await sync(b)).shorterList;
    const { id: idA, ...lookA } = listA;
    const { id: idB, ...lookB } = listB;
    expect(lookB).toEqual(lookA);
    expect(idB).not.toBe(idA);
    expect(await call(adminKey, "POST", `/sources/${b}/sync`, { acceptShorterList: { id: idA } })).toMatchObject({ status: 409, body: { error: { details: { reason: "changed" } } } });
    expect(await docs(b)).toEqual(range(6).map(String));
  });
});

describe("the id of a refused list", () => {
  const refused = { items: 3, lastComplete: 10, held: false, toRemove: 7, titles: ["Item 4", "Item 5"], scope: "settings", digest: "documents" };
  const id = shorterListId("src_a", refused);

  it("is the same for the same list of the same source, whatever its titles", () => {
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(shorterListId("src_a", { ...refused })).toBe(id);
    expect(shorterListId("src_a", { ...refused, titles: ["Item 6"] })).toBe(id);
  });

  it("changes with the source, the settings, the documents removed, each count shown and what it counts", () => {
    const others = {
      source: shorterListId("src_b", refused),
      settings: shorterListId("src_a", { ...refused, scope: "other settings" }),
      documents: shorterListId("src_a", { ...refused, digest: "other documents" }),
      items: shorterListId("src_a", { ...refused, items: 4 }),
      lastComplete: shorterListId("src_a", { ...refused, lastComplete: 11 }),
      held: shorterListId("src_a", { ...refused, held: true }),
      toRemove: shorterListId("src_a", { ...refused, toRemove: 8 }),
    };
    for (const [what, other] of Object.entries(others)) expect(other, what).not.toBe(id);
  });
});
