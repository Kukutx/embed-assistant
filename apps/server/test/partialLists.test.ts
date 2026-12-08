/**
 * A partial read never removes stored pages: sitemap and llms.txt sources get the shorter-list guard and its one-shot
 * acceptance (as api sources), a sitemap read in part (more files than a sync reads, more pages than the limit) and a
 * website crawl that stops at its page limit remove nothing and say why, and crawls read the same pages each time.
 * The crawl order without a database; the rest against Postgres (TEST_DATABASE_URL, whose schema is dropped and
 * recreated) and a test site on this machine.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { crawl } from "../src/knowledge/crawl.js";
import { ingestJob } from "../src/knowledge/ingest.js";
import { JobWorker } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("crawl order", () => {
  /** A site of 1 + 4 + 8 pages: the start page links a0..a3 (last first), each a page two b pages. */
  const links: Record<string, string[]> = {
    "https://x.example/w/": ["/w/a3", "/w/a1", "/w/a2", "/w/a0"],
    ...Object.fromEntries([0, 1, 2, 3].map((i) => [`https://x.example/w/a${i}`, [`/w/b${i}1`, `/w/b${i}0`]])),
  };
  /** Crawls with each page answering after `delay(url)` ms; the pages in the order their visits began. */
  const run = async (maxPages: number, delay: (url: string) => number) => {
    const order: string[] = [];
    const r = await crawl(["https://x.example/w/"], { maxPages, accept: () => true }, async (url) => {
      order.push(url);
      await sleep(delay(url));
      return links[url] ?? [];
    });
    return { ...r, order };
  };
  const a = (url: string) => Number(/\/a(\d)$/.exec(url)?.[1] ?? 0);

  it("reads the same pages whichever answers first: by depth, then by address", async () => {
    const first = await run(7, (u) => a(u) * 15);
    const second = await run(7, (u) => (3 - a(u)) * 15);
    const third = await run(7, () => Math.random() * 20);
    expect(first.order).toEqual(["https://x.example/w/", ...[0, 1, 2, 3].map((i) => `https://x.example/w/a${i}`), "https://x.example/w/b00", "https://x.example/w/b01"]);
    expect(second.order).toEqual(first.order);
    expect(third.order).toEqual(first.order);
  });

  it("says when it stopped at the limit with pages left to visit, and not when the site fits", async () => {
    expect(await run(7, () => 0)).toMatchObject({ visited: 7, more: true });
    // The limit reached at the end of a level, with links found on it.
    expect(await run(5, () => 0)).toMatchObject({ visited: 5, more: true });
    expect(await run(13, () => 0)).toMatchObject({ visited: 13, more: false });
    expect(await run(14, () => 0)).toMatchObject({ visited: 13, more: false });
  });

  it("puts the seeds first in their order (the start page, then the sitemap's pages), and stops at the first error", async () => {
    const order: string[] = [];
    const r = await crawl(["https://x.example/w/", "https://x.example/w/z", "https://x.example/w/c"], { maxPages: 4, accept: () => true }, async (url) => {
      order.push(url);
      return links[url] ?? [];
    });
    expect(r).toEqual({ visited: 4, more: true });
    expect(order).toEqual(["https://x.example/w/", "https://x.example/w/z", "https://x.example/w/c", "https://x.example/w/a0"]);
    let visits = 0;
    await expect(
      crawl(["https://x.example/w/"], { maxPages: 13, concurrency: 1, accept: () => true }, async (url) => {
        visits++;
        if (url.endsWith("/a1")) throw new Error("lease lost");
        return links[url] ?? [];
      }),
    ).rejects.toThrow("lease lost");
    expect(visits).toBe(3);
  });
});

/** What the test site lists and answers now. */
const site = {
  /** /sm.xml: pages by name. */
  sitemap: [] as string[],
  /** /idx.xml: a sitemap index of one file per name (/f/<name>.xml, listing /p/<name>). */
  index: [] as string[],
  /** /f/<name>.xml answers 500. */
  failFile: null as string | null,
  /** /p/<name> answers 500 for these names. */
  failPages: [] as string[],
  /** /llms.txt: pages by name. */
  llms: [] as string[],
  /** /w/: the start page's links to /w/a<i>, each linking /w/b<i>0 and /w/b<i>1. */
  sections: [0, 1, 2, 3],
  /** /robots.txt, when set (else 404). */
  robots: null as string | null,
  /** /wsm.xml: a sitemap of website pages by name (/w/<name>), or the status it answers instead. */
  websiteSitemap: [] as string[],
  websiteSitemapStatus: null as number | null,
  /** How long a page of the website waits before it answers, by path. */
  delay: (_path: string) => 0,
  /** Paths of the website fetched, in order. */
  fetched: [] as string[],
};

describe.skipIf(!DB)("partial lists and crawls remove nothing", () => {
  let server: Server;
  let base: string;
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;

  const admin = async (method: string, path: string, body?: unknown, status = 200) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  /** Runs the queued syncs as the server's worker does; a failed one is not tried again. */
  const runJobs = async () => {
    const worker = new JobWorker(sql, s.log, { ingest_source: ingestJob(s.ingest) });
    while (await worker.tick(["ingest_source"])) {}
    await sql`UPDATE jobs SET status = 'failed' WHERE type = 'ingest_source' AND status = 'queued'`;
  };
  const source = (id: string) => admin("GET", `/sources/${id}`);
  const sync = async (id: string, body?: unknown) => {
    expect((await admin("POST", `/sources/${id}/sync`, body, 202)).status).toBe("queued");
    await runJobs();
    return source(id);
  };
  const create = async (name: string, type: string, url: string, extra: Record<string, unknown> = {}) => {
    const src = await admin("POST", "/sources", { name, type, url, ...extra }, 201);
    await runJobs();
    return src.id as string;
  };
  /** The pages a source holds, by name (/p/<name> or /w/<name>). */
  const docs = async (id: string) =>
    (await sql<{ external_id: string }[]>`SELECT external_id FROM documents WHERE source_id = ${id}`).map((r) => r.external_id.replace(/^.*\/(?:p|w)\//, "")).sort();
  const outcomeRows = async (id: string) =>
    (await sql<{ action: string; changes: Record<string, unknown> }[]>`SELECT action, changes FROM audit_log WHERE target_id = ${id} AND action LIKE 'sources.shorter-list%' ORDER BY id`).map((r) => [r.action, r.changes]);
  const pages = (...names: (string | number)[]) => names.map(String);
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
  const partialAlerts = async () =>
    ((await admin("GET", "/capacity?days=7&tz=UTC")).alerts as { code: string; params: Record<string, unknown>; target: { id: string } }[]).filter((a) => a.code === "source_sync_partial");

  beforeAll(async () => {
    server = createServer(async (rq, rs) => {
      const u = new URL(rq.url ?? "/", "http://x");
      const xml = (body: string) => rs.writeHead(200, { "content-type": "application/xml" }).end(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`);
      const html = (title: string, body: string) =>
        rs.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`);
      const urlset = (names: string[]) => `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${names.map((n) => `<url><loc>${base}/p/${n}</loc></url>`).join("")}</urlset>`;
      if (u.pathname === "/sm.xml") return xml(urlset(site.sitemap));
      if (u.pathname === "/robots.txt") return site.robots === null ? void rs.writeHead(404).end() : void rs.writeHead(200, { "content-type": "text/plain" }).end(site.robots);
      if (u.pathname === "/wsm.xml") {
        if (site.websiteSitemapStatus) return void rs.writeHead(site.websiteSitemapStatus).end("unavailable");
        return xml(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${site.websiteSitemap.map((n) => `<url><loc>${base}/w/${n}</loc></url>`).join("")}</urlset>`);
      }
      if (u.pathname === "/idx.xml") return xml(`<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${site.index.map((n) => `<sitemap><loc>${base}/f/${n}.xml</loc></sitemap>`).join("")}</sitemapindex>`);
      const file = /^\/f\/([\w-]+)\.xml$/.exec(u.pathname);
      if (file) return file[1] === site.failFile ? void rs.writeHead(500).end("down") : xml(urlset([file[1]!]));
      if (u.pathname === "/llms.txt") return void rs.writeHead(200, { "content-type": "text/plain" }).end(`# Site\n\n${site.llms.map((n) => `- [Page ${n}](/p/${n})`).join("\n")}\n`);
      const page = /^\/p\/([\w-]+)$/.exec(u.pathname);
      if (page && site.failPages.includes(page[1]!)) return void rs.writeHead(500).end("down");
      if (page) return html(`Page ${page[1]}`, `<p>This is page ${page[1]}, with enough text to be stored and searched.</p>`);
      if (u.pathname.startsWith("/w/")) {
        site.fetched.push(u.pathname);
        await sleep(site.delay(u.pathname));
        if (u.pathname === "/w/") return html("Start", `<p>The start page of the test site, linking its sections.</p>${site.sections.map((i) => `<a href="/w/a${i}">a${i}</a>`).join(" ")}`);
        const section = /^\/w\/a(\d)$/.exec(u.pathname);
        if (section && site.sections.includes(Number(section[1]))) return html(`Section a${section[1]}`, `<p>Section a${section[1]} of the test site, with two pages.</p><a href="/w/b${section[1]}1">1</a> <a href="/w/b${section[1]}0">0</a>`);
        const orphan = /^\/w\/(o\d+)$/.exec(u.pathname);
        if (orphan) return html(`Orphan ${orphan[1]}`, `<p>Page ${orphan[1]}, listed in the site's sitemap and linked from no page.</p>`);
        const leaf = /^\/w\/b(\d)(\d)$/.exec(u.pathname);
        if (leaf && site.sections.includes(Number(leaf[1]))) return html(`Page b${leaf[1]}${leaf[2]}`, `<p>Page b${leaf[1]}${leaf[2]} of the test site, a leaf with no links.</p>`);
      }
      rs.writeHead(404).end("not found");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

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
    });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(c, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Partial lists");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
  });

  afterAll(async () => {
    server?.close();
    if (!sql) return;
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("refuses a much shorter sitemap, removes nothing, and removes exactly what was shown once accepted", async () => {
    site.sitemap = range(1, 6);
    const id = await create("Sitemap", "sitemap", `${base}/sm.xml`);
    expect(await source(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 6, shorterList: null, syncNotes: [] });

    // A sitemap answering 200 with a cut list: the pages it lists are read, nothing is removed, and the list is offered.
    site.sitemap = pages(1, 2);
    const short = await sync(id);
    expect(short).toMatchObject({ status: "succeeded", documentCount: 6, syncNotes: [] });
    expect(short.lastError).toBe("the sitemap listed 2 pages, less than half of the 6 of the last complete sync, so nothing was removed (if the sitemap really lists fewer pages now, accept the shorter list)");
    expect(short.shorterList).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), items: 2, lastComplete: 6, held: false, toRemove: 4, titles: ["Page 3", "Page 4", "Page 5", "Page 6"], listedBy: "sitemap" });
    expect(await docs(id)).toEqual(range(1, 6));

    // Accepted: that sync removes the four shown, and the next one measures against the accepted list.
    const accepted = await sync(id, { acceptShorterList: { id: short.shorterList.id } });
    expect(accepted).toMatchObject({ status: "succeeded", lastError: null, documentCount: 2, shorterList: null });
    expect(await docs(id)).toEqual(["1", "2"]);
    expect(await outcomeRows(id)).toEqual([["sources.shorter-list-applied", { accepted: 2, items: 2, lastComplete: 6, removed: 4 }]]);
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 2, shorterList: null });

    // A complete list that is not much shorter prunes as before.
    site.sitemap = range(1, 4);
    expect(await sync(id)).toMatchObject({ documentCount: 4, lastError: null });
    site.sitemap = range(1, 3);
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 3, shorterList: null });
    expect(await docs(id)).toEqual(["1", "2", "3"]);
  });

  it("measures a sitemap against the documents it holds after a change of settings, and keeps its list's id", async () => {
    site.sitemap = range(1, 6);
    const id = await create("Sitemap held", "sitemap", `${base}/sm.xml`);
    // Another page limit is another measure: the list is measured against the six documents the source holds.
    await admin("PATCH", `/sources/${id}`, { maxPages: 100 });
    site.sitemap = pages(1, 2);
    const first = await sync(id);
    expect(first).toMatchObject({ status: "succeeded", documentCount: 6, shorterList: { items: 2, lastComplete: 6, held: true, toRemove: 4, listedBy: "sitemap" } });
    expect(first.lastError).toBe("the sitemap listed 2 pages, less than half of the 6 documents the source holds, so nothing was removed (if the sitemap really lists fewer pages now, accept the shorter list)");
    // The same list refused again is measured the same: its id stays, and it can be accepted.
    const second = await sync(id);
    expect(second.shorterList).toEqual(first.shorterList);
    expect(await sync(id, { acceptShorterList: { id: second.shorterList.id } })).toMatchObject({ status: "succeeded", lastError: null, documentCount: 2, shorterList: null });
  });

  it("removes nothing when the sitemap would remove other pages than those accepted, and offers the new list", async () => {
    site.sitemap = range(1, 6);
    const id = await create("Sitemap changed", "sitemap", `${base}/sm.xml`);
    site.sitemap = pages(1, 2);
    const refused = (await sync(id)).shorterList;
    await admin("POST", `/sources/${id}/sync`, { acceptShorterList: { id: refused.id } }, 202);
    // Before the accepted sync runs, the sitemap lists two other pages.
    site.sitemap = pages(5, 6);
    await runJobs();
    const after = await source(id);
    expect(after).toMatchObject({ status: "succeeded", documentCount: 6, shorterList: { items: 2, lastComplete: 6, toRemove: 4, titles: ["Page 1", "Page 2", "Page 3", "Page 4"] } });
    expect(after.lastError).toBe(
      "the sitemap listed 2 pages, less than half of the 6 of the last complete sync, so nothing was removed (the accepted shorter list of 2 pages was not applied: it would remove other documents than those accepted)",
    );
    expect(await outcomeRows(id)).toEqual([["sources.shorter-list-not-applied", { accepted: 2, items: 2, lastComplete: 6, removed: 0, reason: "changed" }]]);
    expect(await docs(id)).toEqual(range(1, 6));
  });

  it("removes nothing when more of the listed pages failed than a sync allows before removing", async () => {
    site.sitemap = range(1, 10);
    const id = await create("Sitemap failing", "sitemap", `${base}/sm.xml`);
    site.sitemap = range(1, 4);
    const refused = (await sync(id)).shorterList;
    expect(refused).toMatchObject({ items: 4, lastComplete: 10, toRemove: 6 });
    // One of the four pages fails in the accepted sync (a quarter, more than the fifth a sync allows).
    await admin("POST", `/sources/${id}/sync`, { acceptShorterList: { id: refused.id } }, 202);
    site.failPages = ["2"];
    await runJobs();
    site.failPages = [];
    const after = await source(id);
    expect(after).toMatchObject({ status: "succeeded", documentCount: 10, shorterList: { items: 4, lastComplete: 10, toRemove: 6 } });
    expect(after.lastError).toBe(
      "1 page(s) failed; the sitemap listed 4 pages, less than half of the 10 of the last complete sync, so nothing was removed (the accepted shorter list of 4 pages was not applied: the read was not complete)",
    );
    expect(await outcomeRows(id)).toEqual([["sources.shorter-list-not-applied", { accepted: 4, items: 4, lastComplete: 10, removed: 0, reason: "incomplete" }]]);
    // Accepted again with every page read: the six go.
    expect(await sync(id, { acceptShorterList: { id: after.shorterList.id } })).toMatchObject({ status: "succeeded", lastError: null, documentCount: 4, shorterList: null });
  });

  it("fails on an empty sitemap, removes nothing, and removes every page once that is accepted", async () => {
    site.sitemap = range(1, 3);
    const id = await create("Sitemap emptied", "sitemap", `${base}/sm.xml`);
    site.sitemap = [];
    const empty = await sync(id);
    expect(empty).toMatchObject({ status: "failed", lastError: "sitemap contained no URLs", documentCount: 3 });
    expect(empty.shorterList).toMatchObject({ items: 0, lastComplete: 3, toRemove: 3 });
    expect(await sync(id, { acceptShorterList: { id: empty.shorterList.id } })).toMatchObject({ status: "succeeded", documentCount: 0, shorterList: null });
    // A source that never listed a page has nothing to accept.
    const never = await create("Never listed", "sitemap", `${base}/sm.xml`);
    expect(await source(never)).toMatchObject({ status: "failed", lastError: "sitemap contained no URLs", shorterList: null });
    // Only list sources refuse a list.
    site.sections = [0];
    const web = await create("Not a list", "website", `${base}/w/`);
    const refusedType = await admin("POST", `/sources/${web}/sync`, { acceptShorterList: { id: empty.shorterList.id } }, 400);
    expect(refusedType.error.message).toBe("only api and sitemap sources refuse a shorter list");
    site.sections = [0, 1, 2, 3];
  });

  it("guards an llms.txt list the same way", async () => {
    site.llms = range(1, 6);
    const id = await create("llms", "sitemap", `${base}/llms.txt`);
    expect(await source(id)).toMatchObject({ status: "succeeded", documentCount: 6 });
    site.llms = pages(1, 2);
    const short = await sync(id);
    expect(short).toMatchObject({ status: "succeeded", documentCount: 6, shorterList: { items: 2, lastComplete: 6, toRemove: 4, listedBy: "llms_txt" } });
    expect(short.lastError).toBe("llms.txt listed 2 pages, less than half of the 6 of the last complete sync, so nothing was removed (if llms.txt really lists fewer pages now, accept the shorter list)");
    expect(await sync(id, { acceptShorterList: { id: short.shorterList.id } })).toMatchObject({ status: "succeeded", documentCount: 2, shorterList: null });
    site.llms = [];
    const empty = await sync(id);
    expect(empty).toMatchObject({ status: "failed", lastError: "llms.txt contained no links", documentCount: 2, shorterList: { items: 0, toRemove: 2 } });
    // A complete list that is not much shorter prunes as before.
    site.llms = range(1, 4);
    expect(await sync(id)).toMatchObject({ documentCount: 4 });
    site.llms = range(1, 3);
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 3, shorterList: null });
  });

  it("removes nothing when a sitemap index lists more files than a sync reads, and says so", async () => {
    site.index = range(10, 58); // 50 files with the index, read in full
    const id = await create("Index", "sitemap", `${base}/idx.xml`);
    expect(await source(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 49, syncNotes: [] });

    // Five new files first: the 50 files read no longer reach the last five pages, which stay.
    site.index = [...range(1, 5), ...range(10, 58)];
    const partial = await sync(id);
    expect(partial).toMatchObject({ status: "succeeded", documentCount: 54, shorterList: null, syncNotes: [{ code: "sitemap_files", params: { limit: 50 } }] });
    expect(partial.lastError).toBe("could not read the sitemap files after the first 50 (the sitemap index lists more than a sync reads), so nothing was removed");
    expect(await partialAlerts()).toEqual([{ code: "source_sync_partial", severity: "warning", params: { source: "Index", type: "sitemap", reason: "sitemap_files", limit: 50 }, target: { type: "source", id, name: "Index" } }]);

    // The note is the last sync's: not shown while another sync is queued.
    expect((await admin("POST", `/sources/${id}/sync`, undefined, 202)).syncNotes).toEqual([]);
    expect((await source(id)).syncNotes).toEqual([]);
    await runJobs();
    expect((await source(id)).syncNotes).toHaveLength(1);

    // A sitemap file answering an error still fails the whole sync: nothing changes, and the note goes.
    site.failFile = "20";
    expect(await sync(id)).toMatchObject({ status: "failed", lastError: "sitemap HTTP 500", documentCount: 54, syncNotes: [] });
    expect(await partialAlerts()).toEqual([]);
    site.failFile = null;

    // An index read in full again prunes as before.
    site.index = range(10, 58);
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 49, syncNotes: [] });
    // Five syncs of about 50 sitemap files and pages each: 10 s alone, nearly 60 s under the full suite on a busy machine.
  }, 120_000);

  it("removes nothing when a sitemap or llms.txt lists more pages than the limit, and says so", async () => {
    site.sitemap = range(1, 8);
    const id = await create("Long sitemap", "sitemap", `${base}/sm.xml`, { maxPages: 5 });
    const first = await source(id);
    expect(first).toMatchObject({ status: "succeeded", documentCount: 5, syncNotes: [{ code: "page_limit", params: { limit: 5 } }] });
    expect(first.lastError).toBe('could not read the pages after the first 5 (the sitemap lists more than the page limit: raise "Max pages" in the source\'s settings), so nothing was removed');
    // The sitemap's order changes (newest first): the five read now are others, and the first five stay.
    site.sitemap = range(1, 8).reverse();
    expect(await sync(id)).toMatchObject({ status: "succeeded", documentCount: 8, shorterList: null });
    expect(await docs(id)).toEqual(range(1, 8));
    // A higher limit is another read: the note goes until the next sync, which reads the whole list and prunes.
    expect((await admin("PATCH", `/sources/${id}`, { maxPages: 10 })).syncNotes).toEqual([]);
    site.sitemap = range(1, 7);
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 7, syncNotes: [] });

    // A list that ends exactly at the limit is complete; one more page in the next file is not.
    site.index = pages(1, 2, 3);
    const exact = await create("Exact", "sitemap", `${base}/idx.xml`, { maxPages: 3 });
    expect(await source(exact)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 3, syncNotes: [] });
    site.index = pages(1, 2, 3, 4);
    expect(await sync(exact)).toMatchObject({ status: "succeeded", documentCount: 3, syncNotes: [{ code: "page_limit", params: { limit: 3 } }] });
    // A file read only to tell whether more pages follow, that answers an error: whether more follow is unknown,
    // so the read is partial, and it does not fail (it has its pages).
    site.failFile = "4";
    expect(await sync(exact)).toMatchObject({ status: "succeeded", documentCount: 3, syncNotes: [{ code: "page_limit", params: { limit: 3 } }] });
    site.failFile = null;

    site.llms = range(1, 4);
    const llms = await create("Long llms", "sitemap", `${base}/llms.txt`, { maxPages: 3 });
    const read = await source(llms);
    expect(read).toMatchObject({ documentCount: 3, syncNotes: [{ code: "page_limit", params: { limit: 3 } }] });
    expect(read.lastError).toBe('could not read the pages after the first 3 (llms.txt lists more than the page limit: raise "Max pages" in the source\'s settings), so nothing was removed');
  });

  it("removes nothing when a sitemap the site lists cannot be read, and skips one the site no longer has", async () => {
    site.sections = [0];
    site.robots = `User-agent: *\nSitemap: ${base}/wsm.xml\n`;
    site.websiteSitemap = ["o1"];
    const id = await create("Site with a sitemap", "website", `${base}/w/`, { maxPages: 50 });
    expect(await source(id)).toMatchObject({ status: "succeeded", lastError: null, syncNotes: [] });
    // o1 is reached only through the sitemap.
    expect(await docs(id)).toEqual(["", "a0", "b00", "b01", "o1"]);

    // The sitemap answers 500: what it lists is unknown, so its page stays, and the source says why.
    site.websiteSitemapStatus = 500;
    const unread = await sync(id);
    expect(unread).toMatchObject({ status: "succeeded", documentCount: 5, syncNotes: [{ code: "sitemap_unread", params: { url: `${base}/wsm.xml` } }] });
    expect(unread.lastError).toBe(`could not read the sitemap ${base}/wsm.xml (sitemap HTTP 500), so nothing was removed`);
    expect(await docs(id)).toEqual(["", "a0", "b00", "b01", "o1"]);
    expect((await partialAlerts()).filter((a) => a.target.id === id)).toEqual([
      { code: "source_sync_partial", severity: "warning", params: { source: "Site with a sitemap", type: "website", reason: "sitemap_unread", url: `${base}/wsm.xml` }, target: { type: "source", id, name: "Site with a sitemap" } },
    ]);

    // A sitemap the site no longer has (404) lists nothing: the page only it reached goes, as before.
    site.websiteSitemapStatus = 404;
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 4, syncNotes: [] });
    expect(await docs(id)).toEqual(["", "a0", "b00", "b01"]);
    site.robots = null;
    site.websiteSitemapStatus = null;
    site.sections = [0, 1, 2, 3];
  });

  it("reads the same pages of a site larger than the limit at every sync, removes nothing and says so", async () => {
    site.sections = [0, 1, 2, 3];
    const fetchedBy = async (run: () => Promise<unknown>) => {
      site.fetched = [];
      await run();
      return [...site.fetched].sort();
    };
    // The sections answer in one order, then in the other: the pages read are the same.
    site.delay = (p) => Number(/^\/w\/a(\d)$/.exec(p)?.[1] ?? 0) * 30;
    let id = "";
    const first = await fetchedBy(async () => (id = await create("Site", "website", `${base}/w/`, { maxPages: 7 })));
    site.delay = (p) => (3 - Number(/^\/w\/a(\d)$/.exec(p)?.[1] ?? 3)) * 30;
    const second = await fetchedBy(() => sync(id));
    expect(first).toEqual(["/w/", "/w/a0", "/w/a1", "/w/a2", "/w/a3", "/w/b00", "/w/b01"]);
    expect(second).toEqual(first);
    const after = await source(id);
    expect(after).toMatchObject({ status: "succeeded", documentCount: 7, syncNotes: [{ code: "page_limit", params: { limit: 7 } }] });
    expect(after.lastError).toBe('could not read the pages after the first 7 (the site has more than the page limit: raise "Max pages" or narrow the start address), so nothing was removed');
    expect(await partialAlerts()).toContainEqual(expect.objectContaining({ params: { source: "Site", type: "website", reason: "page_limit", limit: 7 }, target: expect.objectContaining({ id }) }));

    // A new section pushes a page past the limit: it is not read, and it stays.
    site.delay = () => 0;
    site.sections = [0, 1, 2, 3, 4];
    expect(await sync(id)).toMatchObject({ status: "succeeded", documentCount: 8 });
    expect(await docs(id)).toEqual(["", "a0", "a1", "a2", "a3", "a4", "b00", "b01"]);

    // With a limit that covers the site, a crawl is complete and prunes as before.
    await admin("PATCH", `/sources/${id}`, { maxPages: 50 });
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 16, syncNotes: [] });
    site.sections = [0, 1, 2, 3];
    expect(await sync(id)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 13, syncNotes: [] });
    expect((await partialAlerts()).filter((a) => a.target.id === id)).toEqual([]);
  });
});
