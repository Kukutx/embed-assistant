/**
 * `api` source reads that must not look complete when they are not, and keys and validators
 * that must not mix items or pages up. No database needed.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiSourceConfig } from "@embed-assistant/protocol";
import { itemKey, readApiPages, syncApi, type ApiPage, type ApiReadConfig } from "../src/knowledge/connectors/jsonApi.js";

const cfg = (c: unknown): ApiReadConfig => ApiSourceConfig.parse(c);
const fields = { id: "id", title: "name", body: "text" };
const item = (id: number, version = "v1") => ({ id, name: `Item ${id}`, text: `Text of item ${id} (${version}), long enough to index.` });

/** The chain API: page 1 points to page "b" or "c", and can change that pointer while "b" is served. */
const chain = { next: "b", version: "v1", onB: null as (() => void) | null };
/** Items of /list, read by page number or offset; from page `listFail.from` on (0: never) it answers `listFail.status`. */
let listSize = 5;
let listFail = { from: 0, status: 429 };
/** Items of /tagged, two per page with an ETag each; page `fail` answers 500. */
const tagged = { size: 4, fail: 0 };
/** Pages of /gaps (item ids each), linked by cursor and by next-page address. */
let gaps: number[][] = [];
/** The gap API: page 1, an empty page "e" with its own validators, then "b" or "c" (changed while "b" is served). */
const gap = { next: "b", version: "v1", onB: null as (() => void) | null };
/** Requests per path. */
const hits = new Map<string, number>();

let site: Server;
let base: string;

beforeAll(async () => {
  site = createServer((rq, rs) => {
    const u = new URL(rq.url ?? "/", "http://x");
    const json = (body: unknown, headers: Record<string, string> = {}) => rs.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    const page = Number(u.searchParams.get("page") ?? 1);
    hits.set(u.pathname, (hits.get(u.pathname) ?? 0) + 1);
    switch (u.pathname) {
      case "/list": {
        if (listFail.from && page >= listFail.from) return void rs.writeHead(listFail.status, { "retry-after": "0" }).end();
        const per = Number(u.searchParams.get("per_page") ?? 2);
        const from = u.searchParams.has("offset") ? Number(u.searchParams.get("offset")) : (page - 1) * per;
        return json({ data: Array.from({ length: listSize }, (_, i) => item(i + 1)).slice(from, from + per) });
      }
      case "/gaps": {
        const at = Number(u.searchParams.get("after") ?? 0);
        const more = at + 1 < gaps.length;
        return json({ data: (gaps[at] ?? []).map((id) => item(id)), cursor: more ? String(at + 1) : null, next: more ? `/gaps?after=${at + 1}` : null });
      }
      case "/tagged": {
        if (page === tagged.fail) return void rs.writeHead(500).end();
        const body = JSON.stringify({ data: Array.from({ length: tagged.size }, (_, i) => item(i + 1)).slice((page - 1) * 2, page * 2) });
        const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
        if (rq.headers["if-none-match"] === etag) return void rs.writeHead(304, { etag }).end();
        return void rs.writeHead(200, { "content-type": "application/json", etag }).end(body);
      }
      case "/holes": {
        // An empty page between two full ones, by page number or offset.
        const at = u.searchParams.has("offset") ? Number(u.searchParams.get("offset")) / 2 : page - 1;
        return json({ data: [[item(1), item(2)], [], [item(3), item(4)]][at] ?? [] });
      }
      case "/empty": {
        // Empty pages for ever after the first: a new cursor each time, the same one (`same`), or back to page 1 from page 2 (`back`).
        const at = Number(u.searchParams.get("after") ?? 0);
        const cursor = u.searchParams.has("same") || (u.searchParams.has("back") && at === 2) ? "1" : String(at + 1);
        return json({ data: at ? [] : [item(1)], cursor });
      }
      case "/gap": {
        const p = u.searchParams.get("p");
        if (!p) {
          if (rq.headers["if-none-match"] === '"g1"') return void rs.writeHead(304, { etag: '"g1"' }).end();
          return json({ items: [item(1), item(2)], next: "/gap?p=e" }, { etag: '"g1"' });
        }
        if (p === "e") {
          if (rq.headers["if-none-match"] === '"ge"') return void rs.writeHead(304, { etag: '"ge"' }).end();
          return json({ items: [], next: `/gap?p=${gap.next}` }, { etag: '"ge"' });
        }
        if (p === "b") {
          json({ items: [item(3, gap.version), item(4, gap.version)], next: null });
          return void gap.onB?.();
        }
        return json({ items: [item(5), item(6)], next: null });
      }
      case "/many": {
        // 600 items, one per page.
        const size = Number(u.searchParams.get("per_page") ?? 1);
        return json({ data: Array.from({ length: 600 }, (_, i) => item(i + 1)).slice((page - 1) * size, page * size) });
      }
      case "/big":
        // 20 pages of two long items.
        return json({ data: page > 20 ? [] : [item(page * 2 - 1), item(page * 2)].map((x) => ({ ...x, text: x.text + " filler".repeat(150) })) });
      case "/moved":
        return void rs.writeHead(302, { location: "/current" }).end();
      case "/current":
        return json({ items: [item(1)] }, { etag: '"current"' });
      case "/chain": {
        const p = u.searchParams.get("p");
        if (!p) {
          if (rq.headers["if-none-match"] === '"p1"') return void rs.writeHead(304, { etag: '"p1"' }).end();
          return json({ items: [item(1), item(2)], next: `/chain?p=${chain.next}` }, { etag: '"p1"' });
        }
        if (p === "b") {
          json({ items: [item(3, chain.version), item(4, chain.version)], next: null });
          return void chain.onB?.();
        }
        return json({ items: [item(5), item(6)], next: null });
      }
      default:
        return void rs.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});

afterAll(() => {
  site?.close();
});

const sync = async (url: string, c: ApiReadConfig, extra: Partial<Parameters<typeof syncApi>[2]> = {}) => {
  const stored: string[] = [];
  const result = await syncApi(url, c, { allowPrivate: true, headers: {}, maxItems: 1000, store: async (d) => void stored.push(d.externalId), ...extra });
  return { result, stored };
};

describe("api reads cut short", () => {
  it("reports a read stopped by the request limit as incomplete", { timeout: 60_000 }, async () => {
    const { result, stored } = await sync(`${base}/many`, cfg({ itemsPath: "data", fields, pagination: { type: "page", sizeParam: "per_page", size: 1 } }));
    expect(result.items).toBe(500);
    expect(stored).toHaveLength(500);
    expect(result.pageError).toMatch(/^page 501: .*500 requests/);
    expect(result.pages).toBeNull();
  });

  it("reports a read stopped by the byte budget as incomplete", async () => {
    const big = cfg({ itemsPath: "data", fields, pagination: { type: "page", size: 2 } });
    const { result } = await sync(`${base}/big`, big, { maxBytes: 5000 });
    expect(result.pageError).toMatch(/^page \d+: .*exceed/);
    expect(result.items).toBeLessThan(40);
    expect(result.pages).toBeNull();
    // Without the budget the same API is read in full.
    expect((await sync(`${base}/big`, big)).result).toMatchObject({ items: 40, pageError: null });
  });
});

describe("api reads at the item limit", () => {
  const paged = cfg({ itemsPath: "data", fields, pagination: { type: "page", sizeParam: "per_page", size: 2 } });
  const limitError = /^the items after the first 4 \(the API has more than the item limit: raise "Max items" in the source's settings\)$/;

  it("reports a read cut by the item limit as incomplete, with the setting to raise", async () => {
    listSize = 5;
    // The limit falls inside a page...
    const cut = await sync(`${base}/list`, paged, { maxItems: 3 });
    expect(cut.stored).toEqual(["1", "2", "3"]);
    expect(cut.result).toMatchObject({ items: 3, pages: null, pageError: expect.stringMatching(/^the items after the first 3 /), itemLimit: true });
    // ...or at its end, with more on the next page: that page is asked for, its items are not kept.
    hits.clear();
    const atEnd = await sync(`${base}/list`, paged, { maxItems: 4 });
    expect(atEnd.stored).toEqual(["1", "2", "3", "4"]);
    expect(atEnd.result).toMatchObject({ items: 4, pages: null, pageError: expect.stringMatching(limitError), itemLimit: true });
    expect(hits.get("/list")).toBe(3);
    // One request without pagination counts the same.
    expect((await sync(`${base}/list`, cfg({ itemsPath: "data", fields }), { maxItems: 1 })).result).toMatchObject({ items: 1, pages: null, pageError: expect.stringMatching(/first 1 /) });
  });

  it("reads a list exactly as long as the limit as complete", async () => {
    listSize = 4;
    hits.clear();
    const exact = await sync(`${base}/list`, paged, { maxItems: 4 });
    expect(exact.stored).toEqual(["1", "2", "3", "4"]);
    expect(exact.result.pageError).toBeNull();
    expect(exact.result.itemLimit).toBe(false);
    // Page 3 was asked for, came back empty and ended the list; it is remembered with the others.
    expect(hits.get("/list")).toBe(3);
    expect(exact.result.pages).toHaveLength(3);
    // A short last page or no next cursor ends the list without asking further.
    listSize = 3;
    hits.clear();
    expect((await sync(`${base}/list`, paged, { maxItems: 3 })).result).toMatchObject({ items: 3, pageError: null });
    expect(hits.get("/list")).toBe(2);
    gaps = [[1, 2], [3, 4]];
    hits.clear();
    const cursor = cfg({ itemsPath: "data", fields, pagination: { type: "cursor", param: "after", cursorPath: "cursor" } });
    expect((await sync(`${base}/gaps`, cursor, { maxItems: 4 })).result).toMatchObject({ items: 4, pageError: null });
    expect(hits.get("/gaps")).toBe(2);
    // At the limit, an empty page with a next cursor is followed to see whether more come.
    gaps = [[1, 2], [3, 4], [], [5]];
    const more = await sync(`${base}/gaps`, cursor, { maxItems: 4 });
    expect(more.stored).toEqual(["1", "2", "3", "4"]);
    expect(more.result.pageError).toMatch(limitError);
    gaps = [[1, 2], [3, 4], []];
    expect((await sync(`${base}/gaps`, cursor, { maxItems: 4 })).result).toMatchObject({ items: 4, pageError: null });
  });

  it("keeps the items read when the request after the limit fails, also when throttled", { timeout: 60_000 }, async () => {
    listSize = 4;
    const check = (n: number, max: number) => new RegExp(`^page ${n}, needed to tell whether more items follow the first ${max} \\(the item limit\\): `);
    try {
      for (const status of [429, 503, 404]) {
        listFail = { from: 3, status };
        const r = await sync(`${base}/list`, paged, { maxItems: 4, sleep: async () => {} });
        expect(r.stored).toEqual(["1", "2", "3", "4"]);
        expect(r.result).toMatchObject({ items: 4, pages: null, pageError: expect.stringMatching(check(3, 4)) });
        expect(r.result.pageError).toContain(`HTTP ${status}`);
      }
    } finally {
      listFail = { from: 0, status: 429 };
    }
    // The byte budget, already spent when that request would be made.
    expect((await sync(`${base}/list`, paged, { maxItems: 2, maxBytes: 10 })).result).toMatchObject({ items: 2, pageError: expect.stringMatching(check(2, 2)) });
    // The request limit: 500 items, one per page, all read; the 501st request is not made.
    const many = await sync(`${base}/many`, cfg({ itemsPath: "data", fields, pagination: { type: "page", sizeParam: "per_page", size: 1 } }), { maxItems: 500 });
    expect(many.result).toMatchObject({ items: 500, pages: null, pageError: expect.stringMatching(check(501, 500)) });
    expect(many.result.pageError).toMatch(/500 requests per sync/);
  });

  it("keeps the items of pages that answered 304 when a later page stops the read", async () => {
    const c = cfg({ itemsPath: "data", fields, pagination: { type: "page", size: 2 } });
    Object.assign(tagged, { size: 4, fail: 0 });
    const first = await sync(`${base}/tagged`, c, { maxItems: 4 });
    expect(first.result).toMatchObject({ items: 4, pageError: null });
    expect(first.result.pages).toHaveLength(3);
    // An item added after a list that ended at the limit: pages 1 and 2 answer 304, page 3 goes past the limit.
    tagged.size = 5;
    const added = await sync(`${base}/tagged`, c, { maxItems: 4, known: first.result.pages! });
    expect(added.stored).toEqual(["1", "2", "3", "4"]);
    expect(added.result).toMatchObject({ items: 4, pages: null, pageError: expect.stringMatching(/^the items after the first 4 /) });
    // A later page failing after pages that answered 304.
    tagged.size = 6;
    const full = await sync(`${base}/tagged`, c);
    expect(full.result).toMatchObject({ items: 6, pageError: null });
    tagged.fail = 3;
    const failed = await sync(`${base}/tagged`, c, { known: full.result.pages! });
    expect(failed.stored).toEqual(["1", "2", "3", "4"]);
    expect(failed.result).toMatchObject({ items: 4, pages: null, pageError: "page 3: HTTP 500" });
    tagged.fail = 0;
  });
});

describe("api pages without items", () => {
  const cursor = cfg({ itemsPath: "data", fields, pagination: { type: "cursor", param: "after", cursorPath: "cursor" } });
  const nextUrl = cfg({ itemsPath: "data", fields, pagination: { type: "nextUrl", nextPath: "next" } });

  it("follows a cursor or next-page address past an empty page", async () => {
    gaps = [[1, 2], [], [3, 4]];
    for (const c of [cursor, nextUrl]) {
      const { result, stored } = await sync(`${base}/gaps`, c);
      expect(stored).toEqual(["1", "2", "3", "4"]);
      expect(result).toMatchObject({ items: 4, pageError: null });
      expect(result.pages).toHaveLength(3);
    }
    // Two empty pages in a row that still point further: what follows is unknown, so nothing may be removed.
    gaps = [[1, 2], [], [], [3, 4]];
    const run = await sync(`${base}/gaps`, cursor);
    expect(run.stored).toEqual(["1", "2"]);
    expect(run.result).toMatchObject({ pages: null, pageError: "the pages after page 3 (pages 2 and 3 are empty but point to a next page)" });
  });

  it("stops at repeated empty pages", async () => {
    // A new cursor on every empty page: the second empty page in a row ends the read, as incomplete.
    hits.clear();
    const fresh = await sync(`${base}/empty`, cursor);
    expect(fresh.stored).toEqual(["1"]);
    expect(fresh.result).toMatchObject({ pages: null, pageError: expect.stringMatching(/^the pages after page 3 /) });
    expect(hits.get("/empty")).toBe(3);
    // The same cursor again: not asked twice, and the list ends there.
    hits.clear();
    const same = await sync(`${base}/empty?same=1`, cursor);
    expect(same.stored).toEqual(["1"]);
    expect(same.result.pageError).toBeNull();
    expect(hits.get("/empty")).toBe(2);
    // Two empty pages pointing back to one already read: a loop, the end of the list.
    hits.clear();
    const back = await sync(`${base}/empty?back=1`, cursor);
    expect(back.result).toMatchObject({ items: 1, pageError: null });
    expect(hits.get("/empty")).toBe(3);
    // No next cursor after an empty page ends the list too.
    gaps = [[1, 2], [], []];
    expect((await sync(`${base}/gaps`, cursor)).result).toMatchObject({ items: 2, pageError: null });
  });

  it("ends a list by page number or offset at an empty page", async () => {
    for (const pagination of [{ type: "page" }, { type: "offset", sizeParam: "limit", size: 2 }]) {
      hits.clear();
      const { result, stored } = await sync(`${base}/holes`, cfg({ itemsPath: "data", fields, pagination }));
      expect(stored).toEqual(["1", "2"]);
      expect(result.pageError).toBeNull();
      expect(hits.get("/holes")).toBe(2);
    }
  });

  it("reads again when an empty page that answered 304 now points elsewhere", async () => {
    const c = cfg({ itemsPath: "items", fields, pagination: { type: "nextUrl", nextPath: "next" } });
    Object.assign(gap, { next: "b", version: "v1", onB: null });
    const first = await sync(`${base}/gap`, c);
    expect(first.stored).toEqual(["1", "2", "3", "4"]);
    // Page "b" changes, and while it is read the empty page starts pointing to "c" (keeping its ETag).
    gap.version = "v2";
    gap.onB = () => void (gap.next = "c");
    const second = await sync(`${base}/gap`, c, { known: first.result.pages! });
    expect(second.result.pageError).toBeNull();
    expect(second.stored).toEqual(["1", "2", "5", "6"]);
  });
});

describe("api keys and validators", () => {
  it("keeps explicit ids apart", () => {
    const c = cfg({ fields: { id: "id", title: "t", body: "b" } });
    const key = (id: unknown) => itemKey({ id, t: "T", b: "B" }, c);
    expect(key("East  Wing").externalId).not.toBe(key("East Wing").externalId);
    expect(key(`${"x".repeat(600)}a`).externalId).not.toBe(key(`${"x".repeat(600)}b`).externalId);
    expect(key(`${"x".repeat(600)}a`).externalId.length).toBeLessThanOrEqual(512);
    // Plain ids stay as they are.
    expect(key(7)).toEqual({ externalId: "7", ownId: true });
    expect(key("news/2026-01").externalId).toBe("news/2026-01");
  });

  it("does not keep the validators of a redirect target", async () => {
    const pages: ApiPage[] = [];
    for await (const p of readApiPages(`${base}/moved`, cfg({ itemsPath: "items", fields }), { allowPrivate: true, headers: {}, maxItems: 100 })) pages.push(p);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.items).toHaveLength(1);
    expect(pages[0]!.record.etag).toBeUndefined();
  });

  it("reads again when a page that answered 304 now points elsewhere", async () => {
    const c = cfg({ itemsPath: "items", fields, pagination: { type: "nextUrl", nextPath: "next" } });
    Object.assign(chain, { next: "b", version: "v1", onB: null });
    const first = await sync(`${base}/chain`, c);
    expect(first.stored).toEqual(["1", "2", "3", "4"]);
    // Page "b" changes, and while it is read page 1 starts pointing to "c" (with the same items).
    chain.version = "v2";
    chain.onB = () => void (chain.next = "c");
    const second = await sync(`${base}/chain`, c, { known: first.result.pages! });
    expect(second.result.pageError).toBeNull();
    expect(second.stored).toEqual(["1", "2", "5", "6"]);
  });

  it("sends configured headers over plain http only to loopback addresses", async () => {
    const c = cfg({ itemsPath: "items", fields });
    await expect(sync("http://192.0.2.1/items", c, { allowPrivate: false, headers: { "X-Api-Key": "k" } })).rejects.toThrow(/https/i);
    // Without headers, http is fine (here the address is refused for another reason).
    await expect(sync("http://192.0.2.1/items", c, { allowPrivate: false })).rejects.toMatchObject({ reason: "blocked_address", message: expect.stringMatching(/INGEST_ALLOW_PRIVATE_NETWORKS=true/) });
    // Loopback (local tests and tools) may use http with headers.
    expect((await sync(`${base}/current`, c, { headers: { "X-Api-Key": "k" } })).stored).toEqual(["1"]);
  });
});
