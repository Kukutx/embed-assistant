/**
 * `api` source reads that must not look complete when they are not, and keys and validators
 * that must not mix items or pages up. No database needed.
 */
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
/** Items of /list, read by page number or offset. */
let listSize = 5;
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
        const per = Number(u.searchParams.get("per_page") ?? 2);
        const from = u.searchParams.has("offset") ? Number(u.searchParams.get("offset")) : (page - 1) * per;
        return json({ data: Array.from({ length: listSize }, (_, i) => item(i + 1)).slice(from, from + per) });
      }
      case "/gaps": {
        const at = Number(u.searchParams.get("after") ?? 0);
        const more = at + 1 < gaps.length;
        return json({ data: (gaps[at] ?? []).map((id) => item(id)), cursor: more ? String(at + 1) : null, next: more ? `/gaps?after=${at + 1}` : null });
      }
      case "/holes": {
        // An empty page between two full ones, by page number or offset.
        const at = u.searchParams.has("offset") ? Number(u.searchParams.get("offset")) / 2 : page - 1;
        return json({ data: [[item(1), item(2)], [], [item(3), item(4)]][at] ?? [] });
      }
      case "/empty": {
        // Empty pages for ever after the first: a new cursor each time, or (with `same`) the same one.
        const at = Number(u.searchParams.get("after") ?? 0);
        return json({ data: at ? [] : [item(1)], cursor: u.searchParams.has("same") ? "1" : String(at + 1) });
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
    expect(cut.result).toMatchObject({ items: 3, pages: null, pageError: expect.stringMatching(/^the items after the first 3 /) });
    // ...or at its end, with more on the next page: that page is asked for, its items are not kept.
    hits.clear();
    const atEnd = await sync(`${base}/list`, paged, { maxItems: 4 });
    expect(atEnd.stored).toEqual(["1", "2", "3", "4"]);
    expect(atEnd.result).toMatchObject({ items: 4, pages: null, pageError: expect.stringMatching(limitError) });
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
    // Two empty pages in a row end the list.
    gaps = [[1, 2], [], [], [3, 4]];
    expect((await sync(`${base}/gaps`, cursor)).stored).toEqual(["1", "2"]);
  });

  it("stops at repeated empty pages", async () => {
    // A new cursor on every empty page: the second empty page in a row ends the read.
    hits.clear();
    const fresh = await sync(`${base}/empty`, cursor);
    expect(fresh.stored).toEqual(["1"]);
    expect(fresh.result.pageError).toBeNull();
    expect(hits.get("/empty")).toBe(3);
    // The same cursor again: not asked twice.
    hits.clear();
    expect((await sync(`${base}/empty?same=1`, cursor)).stored).toEqual(["1"]);
    expect(hits.get("/empty")).toBe(2);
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
