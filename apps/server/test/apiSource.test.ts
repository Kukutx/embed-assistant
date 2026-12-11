/**
 * `api` knowledge sources: a JSON REST API read page by page, each item stored as a document.
 * Field mapping and templates, every pagination type, re-syncs, pruning and write-only headers.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiSourceConfig } from "@m-ai-a/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { DocumentReadError } from "../src/knowledge/extract.js";
import { HTML_LIMITS } from "../src/knowledge/html.js";
import { ApiNoText, decodeEntities, itemDate, previewApi, readApiPages, renderItem, storedSettings, syncApi, valueAt, type ApiReadConfig } from "../src/knowledge/connectors/jsonApi.js";
import { ingestJob, ingestSource } from "../src/knowledge/ingest.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;

/** Five items with ids, served by every pagination style. */
const ITEMS = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, name: `Item ${i + 1}`, text: `Text of item number ${i + 1}, long enough to index.` }));

/** The catalog the sync tests change between runs, and pages that fail on demand. */
let catalog = ITEMS.map((x) => ({ ...x }));
let failPage: number | null = null;
/** A second catalog for the text and shrink guards: items may lose their text or the whole list may shrink. */
let feed: Record<string, unknown>[] = ITEMS.map((x) => ({ ...x }));
const authHeaders: (string | undefined)[] = [];

let site: Server;
let base: string;

const cfg = (c: unknown): ApiReadConfig => ApiSourceConfig.parse(c);
const ids = async (url: string, c: ApiReadConfig, maxItems = 100) => {
  const out: unknown[] = [];
  for await (const page of readApiPages(url, c, { allowPrivate: true, headers: {}, maxItems })) out.push(...page.items.map((x) => (x as { id: number }).id));
  return out;
};

beforeAll(async () => {
  site = createServer((rq, rs) => {
    const u = new URL(rq.url ?? "/", "http://x");
    const json = (body: unknown, status = 200) => rs.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const n = (k: string, d: number) => (u.searchParams.has(k) ? Number(u.searchParams.get(k)) : d);
    switch (u.pathname) {
      case "/news":
        // Like a typical news API: a root array, no id or url, HTML and entities in the fields.
        return json([
          { title: "Avviso: chiusura uffici &amp; sportelli", body: "Il giorno 16 gennaio gli uffici comunali sono chiusi per il santo patrono.\n", data: "2026-01-15", link_utili: "", ulteriori_info: "<p>Prenota l&#39;appuntamento <strong>online</strong>.</p>\n" },
          { title: "Corso di formazione a Lovere", body: "Sportello unico per l&rsquo;edilizia: presentare le istanze in modalit&agrave; telematica.", data: "13/01/2026", link_utili: "https://www.regione.lombardia.it/", ulteriori_info: "" },
          { title: "Senza testo", body: "", data: "2026-01-10", link_utili: "", ulteriori_info: "" },
          { title: "Quarta notizia", body: "Ancora una notizia per la prova.", data: "2026-01-09", link_utili: "", ulteriori_info: "" },
        ]);
      case "/page": {
        const size = n("per_page", 2);
        const page = n("page", 1);
        return json({ data: { items: ITEMS.slice((page - 1) * size, page * size) } });
      }
      case "/ignores-page":
        // An API that ignores the page parameter: always the same page.
        return json(ITEMS.slice(0, 2));
      case "/offset":
        return json({ results: ITEMS.slice(n("offset", 0), n("offset", 0) + n("limit", 2)) });
      case "/cursor": {
        const at = n("after", 0);
        const items = ITEMS.slice(at, at + 2);
        return json({ items, meta: { next: at + 2 < ITEMS.length ? String(at + 2) : null } });
      }
      case "/next": {
        const p = n("p", 1);
        return json({ entries: ITEMS.slice((p - 1) * 2, p * 2), links: { next: p * 2 < ITEMS.length ? `/next?p=${p + 1}` : null } });
      }
      case "/catalog": {
        authHeaders.push(rq.headers["x-api-key"] as string | undefined);
        if (rq.headers["x-api-key"] !== "s3cret-value") return json({ error: "unauthorized" }, 401);
        const page = n("page", 1);
        if (page === failPage) return json({ error: "down" }, 500);
        return json({ data: catalog.slice((page - 1) * 2, page * 2) });
      }
      case "/feed":
        return json({ data: feed.slice((n("page", 1) - 1) * 2, n("page", 1) * 2) });
      case "/renamed":
        // The news API after a portal update renamed "body" to "testo".
        return json([1, 2, 3].map((i) => ({ title: `Notizia ${i}`, testo: `Testo della notizia ${i}.`, data: "2026-01-15" })));
      case "/not-json":
        return void rs.writeHead(200, { "content-type": "text/html" }).end("<html>maintenance</html>");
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

describe("api source mapping", () => {
  const news = cfg({ itemsPath: "", fields: { title: "title", body: ["body", "ulteriori_info", "link_utili"], published: "data" } });

  it("reads dotted paths, entities and dates", () => {
    expect(valueAt({ a: { b: [{ c: 7 }] } }, "a.b.0.c")).toBe(7);
    expect(valueAt({ a: 1 }, "")).toEqual({ a: 1 });
    expect(valueAt({ a: 1 }, "constructor")).toBeUndefined();
    expect(valueAt([1, 2], "x")).toBeUndefined();
    expect(decodeEntities("modalit&agrave; &rsquo; &#232; &amp;lt;")).toBe("modalità ’ è &lt;");
    expect(itemDate("2026-01-15")).toBe("2026-01-15");
    expect(itemDate("13/01/2026")).toBe("2026-01-13");
    expect(itemDate(1768435200)).toBe("2026-01-15T00:00:00Z");
    expect(itemDate("yesterday")).toBeNull();
  });

  it("reads dates day or month first, also the one date inside a text", async () => {
    // Day first unless the source says month first; year first, ISO and Unix times either way.
    expect(itemDate("05/01/2026")).toBe("2026-01-05");
    expect(itemDate("05/01/2026", "mdy")).toBe("2026-05-01");
    expect(itemDate("5.1.2026")).toBe("2026-01-05");
    expect(itemDate("01-15-2026", "mdy")).toBe("2026-01-15");
    expect(itemDate("2026/1/5", "mdy")).toBe("2026-01-05");
    expect(itemDate("2026-01-15T11:40:00+01:00", "mdy")).toBe("2026-01-15T11:40:00+01:00");
    expect(itemDate(1768435200, "mdy")).toBe("2026-01-15T00:00:00Z");
    // A CMS's localized date: weekday, time and a range end around it; a 24-hour time right after it is kept.
    expect(itemDate("Gio, 01/15/2026 - 11:40", "mdy")).toBe("2026-01-15T11:40:00");
    expect(itemDate("Thu, 15/01/2026 - 9:05 - 12:30")).toBe("2026-01-15T09:05:00");
    expect(itemDate("Pubblicato il 15.01.2026, alle 11")).toBe("2026-01-15");
    expect(itemDate("01/15/2026 11:40 pm", "mdy")).toBe("2026-01-15");
    expect(itemDate("15/01/2026 11:40+01:00")).toBe("2026-01-15");
    // HTML: the one machine-readable date, else the text.
    expect(itemDate('<time datetime="2026-01-15T10:40:00Z">Gio, 01/15/2026 - 11:40</time>')).toBe("2026-01-15T10:40:00Z");
    expect(itemDate('<span content="2026-01-14">Gio, 01/15/2026 - 11:40</span>', "mdy")).toBe("2026-01-15T11:40:00");
    // Unsure: null rather than a guess.
    // Without a set order, a date inside text is read only when it reads one way only.
    expect(itemDate("Gio, 01/15/2026 - 11:40")).toBe("2026-01-15T11:40:00");
    expect(itemDate("Thu, 01/08/2026 - 11:40")).toBeNull();
    expect(itemDate("Thu, 01/08/2026 - 11:40", "mdy")).toBe("2026-01-08T11:40:00");
    expect(itemDate("Thu, 01/08/2026 - 11:40", "dmy")).toBe("2026-08-01T11:40:00");
    expect(itemDate("Gio, 05/05/2026")).toBe("2026-05-05");
    expect(itemDate("<span>01/08/2026</span>")).toBe("2026-08-01");
    // A value full of "<" is read in linear time.
    const t0 = Date.now();
    expect(itemDate("<".repeat(100_000))).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(itemDate("31/02/2026")).toBeNull();
    expect(itemDate("02/31/2026", "mdy")).toBeNull();
    expect(itemDate("Dal 15/01/2026 al 20/01/2026")).toBeNull();
    expect(itemDate("15/01/2026-20/01/2026")).toBeNull();
    expect(itemDate("Gio, 15/01 - 11:40")).toBeNull();
    expect(itemDate("Ref. 115/01/20261")).toBeNull();

    // The source's setting reaches its items; settings saved without it (before 1.0.43) read day first.
    const item = { t: "T", b: "Body", p: "Gio, 01/15/2026 - 11:40", m: "02/01/2026" };
    const mdy = ApiSourceConfig.parse({ fields: { title: "t", body: "b", published: "p", modified: "m" }, dateOrder: "mdy" });
    expect((await renderItem(item, mdy, base)).doc).toMatchObject({ published: "2026-01-15T11:40:00", modified: "2026-02-01" });
    expect(storedSettings(mdy, [])).toMatchObject({ dateOrder: "mdy" });
    const { dateOrder: _, ...older } = storedSettings(mdy, []);
    expect((await renderItem(item, older, base)).doc).toMatchObject({ published: "2026-01-15T11:40:00", modified: "2026-01-02" });
    expect((await renderItem({ ...item, p: "Gio, 01/08/2026 - 11:40" }, older, base)).doc).toMatchObject({ published: null });
    expect(storedSettings(ApiSourceConfig.parse({ fields: { title: "t", body: "b" } }), [])).not.toHaveProperty("dateOrder");
    expect(ApiSourceConfig.safeParse({ fields: { title: "t", body: "b" }, dateOrder: "ymd" }).success).toBe(false);
  });

  it("maps fields to documents, without id or url (a typical news API)", async () => {
    const [first, second, empty] = await Promise.all(
      (await (await fetch(`${base}/news`)).json()).slice(0, 3).map((item: unknown) => renderItem(item, news, `${base}/news`)),
    );
    expect(first!.doc).toMatchObject({ title: "Avviso: chiusura uffici & sportelli", url: null, published: "2026-01-15" });
    // Body fields joined in order; HTML in a text field read as text, the title on top.
    expect(first!.doc!.content).toBe("# Avviso: chiusura uffici & sportelli\n\nIl giorno 16 gennaio gli uffici comunali sono chiusi per il santo patrono.\n\nPrenota l'appuntamento online.");
    expect(first!.externalId).toMatch(/^item-[0-9a-f]{32}$/);
    expect(first!.ownId).toBe(false);
    expect(second!.doc!.content).toContain("Sportello unico per l’edilizia: presentare le istanze in modalità telematica.\n\nhttps://www.regione.lombardia.it/");
    expect(second!.doc!.published).toBe("2026-01-13");
    // A different title or date is a different item; the same item keeps its key.
    expect(second!.externalId).not.toBe(first!.externalId);
    expect((await renderItem({ title: "Avviso: chiusura uffici &amp; sportelli", data: "2026-01-15", body: "changed" }, news, base)).externalId).toBe(first!.externalId);
    // Only a title and no text: not a document (a renamed body field would turn every item into its title).
    expect(empty!.doc).toBeNull();
    expect(empty!.noBody).toBe(true);
    expect(first!.noBody).toBe(false);
    expect((await renderItem({ title: "", body: "" }, news, base)).doc).toBeNull();
    // An HTML body with no text counts as empty too; a template does not change that.
    const html = cfg({ fields: { title: "t", body: "b" }, bodyFormat: "html", template: "{{t}}: {{b}}" });
    expect((await renderItem({ t: "T", b: "<p> </p><img src=x>" }, html, base)).noBody).toBe(true);
  });

  it("fills templates and URL templates, and reads HTML bodies", async () => {
    const item = { id: "a/1", headline: "Bin collection", html: "<h2>When</h2><p>Every <em>Monday</em>.</p><script>x()</script>", meta: { area: "North", tags: ["waste", "streets"] }, slug: "bins" };
    const html = cfg({
      fields: { id: "id", title: "headline", body: "html" },
      bodyFormat: "html",
      urlTemplate: "https://city.example/news/{{slug}}?ref={{id}}",
    });
    const r = await renderItem(item, html, base);
    expect(r).toMatchObject({ externalId: "a/1", ownId: true });
    expect(r.doc!.url).toBe("https://city.example/news/bins?ref=a%2F1");
    expect(r.doc!.content).toMatch(/^# Bin collection\n\n## When\n\nEvery \*?Monday\*?\.$/);

    const templated = cfg({
      fields: { id: "id", title: "headline", body: "html" },
      bodyFormat: "text",
      template: "{{headline}} ({{meta.area}})\nTags: {{ meta.tags }}\n{{missing}}\n\n{{html}}",
    });
    const t = await renderItem(item, templated, base);
    expect(t.doc!.content).toBe("Bin collection (North)\nTags: waste, streets\n\n## When\n\nEvery Monday.");
    // `|url`: a link wrapped in list markup and entities (as some CMSs send it) comes out as one full address,
    // in HTML and text templates and in the URL template; other schemes and unknown options give nothing.
    const booking = { t: "Home care", b: "<p>Help at home.</p>", link: '/booking?id_office=<div class="item-list"><ul><li>41</li></ul></div>&amp;section=1091', bad: "javascript:alert(1)" };
    const want = `${base}/booking?id_office=41&section=1091`;
    const templates = {
      text: "{{t}}\n\nBook: {{ link | url }}\nBad: {{bad|url}}\nOther: {{t|upper}}.",
      html: "<p>{{t}}</p><p>Book: {{ link | url }}</p><p>Bad: {{bad|url}}</p><p>Other: {{t|upper}}.</p>",
    };
    for (const [bodyFormat, template] of Object.entries(templates)) {
      const linked = cfg({ fields: { title: "t", body: "b" }, bodyFormat, template });
      expect((await renderItem(booking, linked, `${base}/api/services`)).doc!.content.split(/\n+/)).toEqual(["Home care", `Book: ${want}`, "Bad:", "Other: ."]);
    }
    const linkUrl = cfg({ fields: { title: "t", body: "b" }, urlTemplate: "{{link|url}}" });
    expect((await renderItem(booking, linkUrl, `${base}/api/services`)).doc!.url).toBe(want);
    // A relative url field resolves against the API; other schemes are dropped.
    const own = cfg({ fields: { title: "t", body: "b", url: "u" } });
    expect((await renderItem({ t: "T", b: "B", u: "/x/1" }, own, `${base}/api/v1/news`)).doc!.url).toBe(`${base}/x/1`);
    expect((await renderItem({ t: "T", b: "B", u: "javascript:alert(1)" }, own, base)).doc!.url).toBeNull();
  });

  it("refuses an item whose HTML is too large to read whole, rather than store its beginning as all of it", async () => {
    const big = { id: "1", t: "Albo", b: `<p>Primo atto.</p>${"<p>atto".repeat(HTML_LIMITS.elements)}` };
    for (const c of [{ bodyFormat: "html" }, { bodyFormat: "text" }, { bodyFormat: "html", template: "{{t}}: {{b}}" }]) {
      await expect(renderItem(big, cfg({ fields: { id: "id", title: "t", body: "b" }, ...c }), base)).rejects.toThrow(DocumentReadError);
    }
    expect((await renderItem({ ...big, b: "<p>Primo atto.</p>" }, cfg({ fields: { id: "id", title: "t", body: "b" }, bodyFormat: "html" }), base)).doc!.content).toBe("# Albo\n\nPrimo atto.");
  });
});

describe("api source pagination", () => {
  const fields = { id: "id", title: "name", body: "text" };

  it("reads one request without pagination", async () => {
    expect(await ids(`${base}/page`, cfg({ itemsPath: "data.items", fields }))).toEqual([1, 2]);
  });

  it("follows page numbers until a short page", async () => {
    expect(await ids(`${base}/page`, cfg({ itemsPath: "data.items", fields, pagination: { type: "page", sizeParam: "per_page", size: 2 } }))).toEqual([1, 2, 3, 4, 5]);
    // Without a size: until an empty page. And never past maxItems, which then says the read is incomplete.
    expect(await ids(`${base}/page?per_page=3`, cfg({ itemsPath: "data.items", fields, pagination: { type: "page" } }))).toEqual([1, 2, 3, 4, 5]);
    const upTo3: unknown[] = [];
    const limited = (async () => {
      for await (const page of readApiPages(`${base}/page`, cfg({ itemsPath: "data.items", fields, pagination: { type: "page" } }), { allowPrivate: true, headers: {}, maxItems: 3 })) {
        upTo3.push(...page.items.map((x) => (x as { id: number }).id));
      }
    })();
    await expect(limited).rejects.toThrow(/after the first 3 .*item limit/);
    expect(upTo3).toEqual([1, 2, 3]);
    // An API that ignores the parameter is read once, not until the request limit.
    expect(await ids(`${base}/ignores-page`, cfg({ fields, pagination: { type: "page" } }))).toEqual([1, 2]);
  });

  it("follows offsets", async () => {
    expect(await ids(`${base}/offset`, cfg({ itemsPath: "results", fields, pagination: { type: "offset", sizeParam: "limit", size: 2 } }))).toEqual([1, 2, 3, 4, 5]);
  });

  it("follows cursors", async () => {
    expect(await ids(`${base}/cursor`, cfg({ itemsPath: "items", fields, pagination: { type: "cursor", param: "after", cursorPath: "meta.next" } }))).toEqual([1, 2, 3, 4, 5]);
    expect(() => ApiSourceConfig.parse({ fields, pagination: { type: "cursor" } })).toThrow(/cursorPath/);
  });

  it("follows next-page URLs", async () => {
    expect(await ids(`${base}/next`, cfg({ itemsPath: "entries", fields, pagination: { type: "nextUrl", nextPath: "links.next" } }))).toEqual([1, 2, 3, 4, 5]);
  });

  it("stops before writing anything when most items have no text (a renamed body field)", async () => {
    const news = cfg({ itemsPath: "", fields: { title: "title", body: "body", published: "data" } });
    await expect(previewApi(`${base}/renamed`, news, { allowPrivate: true, headers: {} })).rejects.toThrow(/3 of 3 items have no text in the body field "body"/);
    const stored: string[] = [];
    const sync = syncApi(`${base}/renamed`, news, { allowPrivate: true, headers: {}, maxItems: 100, store: async (d) => void stored.push(d.externalId) });
    await expect(sync).rejects.toThrow(ApiNoText);
    expect(stored).toEqual([]);
    // One item in four without text is just that item.
    const result = await syncApi(`${base}/news`, cfg({ itemsPath: "", fields: { title: "title", body: ["body", "ulteriori_info", "link_utili"], published: "data" } }), {
      allowPrivate: true, headers: {}, maxItems: 100, store: async (d) => void stored.push(d.externalId),
    });
    expect(result).toMatchObject({ items: 4, noBody: [expect.stringMatching(/^item-/)], failed: [] });
    expect(stored).toHaveLength(3);
  });

  it("says why a response cannot be read", async () => {
    await expect(ids(`${base}/not-json`, cfg({ fields }))).rejects.toThrow(/not JSON/);
    await expect(ids(`${base}/page`, cfg({ fields }))).rejects.toThrow(/not a list/);
    await expect(ids(`${base}/page`, cfg({ itemsPath: "data.nothing", fields }))).rejects.toThrow(/no list of items at "data.nothing"/);
    await expect(ids(`${base}/missing`, cfg({ fields }))).rejects.toThrow(/HTTP 404/);
    // A stable reason for each (shown by the settings test as details.reason).
    await expect(ids(`${base}/not-json`, cfg({ fields }))).rejects.toMatchObject({ reason: "not_json" });
    await expect(ids(`${base}/page`, cfg({ itemsPath: "data.nothing", fields }))).rejects.toMatchObject({ reason: "items_not_found" });
    await expect(ids(`${base}/missing`, cfg({ fields }))).rejects.toMatchObject({ reason: "http_error", status: 404 });
    await expect(ids("http://127.0.0.1:9/items", cfg({ fields }))).rejects.toMatchObject({ reason: "unreachable", message: expect.stringMatching(/could not be reached/) });
    // Private addresses need INGEST_ALLOW_PRIVATE_NETWORKS, and the message names it (not OUTBOUND_…).
    const refused = previewApi(`${base}/news`, cfg({ fields: { title: "title", body: "body" } }), { allowPrivate: false, headers: {} });
    await expect(refused).rejects.toMatchObject({ reason: "blocked_address", message: expect.stringMatching(/private network.*INGEST_ALLOW_PRIVATE_NETWORKS=true/) });
    await expect(refused).rejects.not.toMatchObject({ message: expect.stringMatching(/OUTBOUND/) });
  });
});

describe.skipIf(!DB)("api sources (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let tenantId: string;
  const admin = async (method: string, path: string, body?: unknown, status?: number) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const config = { itemsPath: "data", fields: { id: "id", title: "name", body: "text" }, urlTemplate: "https://shop.example/items/{{id}}", pagination: { type: "page", size: 2 } };
  const docs = async (sourceId: string) =>
    sql<{ external_id: string; title: string; url: string | null }[]>`SELECT external_id, title, url FROM documents WHERE source_id = ${sourceId} ORDER BY external_id`;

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
    });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(c, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Api sources");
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

  it("stores headers encrypted and never returns them", async () => {
    await admin("POST", "/sources", { name: "No config", type: "api", url: `${base}/catalog` }, 400);
    const src = await admin("POST", "/sources", { name: "Catalog", type: "api", url: `${base}/catalog`, syncIntervalHours: 24, config: { ...config, headers: { "X-Api-Key": "s3cret-value" } } }, 201);
    expect(src).toMatchObject({ type: "api", status: "queued", syncIntervalHours: 24, config: { itemsPath: "data", headerNames: ["X-Api-Key"], pagination: { type: "page", size: 2 } } });
    for (const res of [src, await admin("GET", `/sources/${src.id}`, undefined, 200), await admin("GET", "/sources", undefined, 200)]) {
      expect(JSON.stringify(res)).not.toContain("s3cret-value");
    }
    const [row] = await sql<{ secret_headers_enc: string; config: unknown }[]>`SELECT secret_headers_enc, config FROM knowledge_sources WHERE id = ${src.id}`;
    expect(row!.secret_headers_enc).toMatch(/^v1\./);
    expect(JSON.stringify(row)).not.toContain("s3cret-value");
    // Other source types have no settings.
    expect((await admin("POST", "/sources", { name: "Notes", type: "manual" }, 201)).config).toBeNull();
  });

  it("syncs items as documents; an unchanged re-sync changes nothing; removed items go", async () => {
    const src = (await admin("GET", "/sources", undefined, 200)).find((x: { name: string }) => x.name === "Catalog");
    catalog = ITEMS.map((x) => ({ ...x }));
    failPage = null;
    authHeaders.length = 0;
    await ingestSource(s.ingest, tenantId, src.id);
    expect(authHeaders.every((h) => h === "s3cret-value")).toBe(true);
    expect(await admin("GET", `/sources/${src.id}`, undefined, 200)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 5 });
    expect((await docs(src.id)).map((d) => [d.external_id, d.title, d.url])).toEqual(ITEMS.map((x) => [String(x.id), x.name, `https://shop.example/items/${x.id}`]));

    const chunks = async () => (await sql<{ id: string }[]>`SELECT id FROM chunks WHERE source_id = ${src.id} ORDER BY id`).map((r) => r.id);
    const before = await chunks();
    await ingestSource(s.ingest, tenantId, src.id);
    expect(await chunks()).toEqual(before); // nothing re-chunked or re-embedded

    catalog = catalog.filter((x) => x.id !== 5).map((x) => (x.id === 2 ? { ...x, text: "Changed text of item two, long enough to index." } : x));
    await ingestSource(s.ingest, tenantId, src.id);
    expect((await docs(src.id)).map((d) => d.external_id)).toEqual(["1", "2", "3", "4"]);
    const [two] = await sql<{ content: string }[]>`SELECT c.content FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.source_id = ${src.id} AND d.external_id = '2'`;
    expect(two!.content).toContain("Changed text");
  });

  it("prunes nothing when a page fails, and fails without touching documents when the first does", async () => {
    const src = (await admin("GET", "/sources", undefined, 200)).find((x: { name: string }) => x.name === "Catalog");
    catalog = ITEMS.slice(0, 3).map((x) => ({ ...x })); // 4 and 5 removed upstream...
    failPage = 2; // ...but page 2 cannot be read: item 3 (and whatever else) is unknown
    await ingestSource(s.ingest, tenantId, src.id);
    expect((await docs(src.id)).map((d) => d.external_id)).toEqual(["1", "2", "3", "4"]);
    const after = await admin("GET", `/sources/${src.id}`, undefined, 200);
    expect(after.status).toBe("succeeded");
    expect(after.lastError).toBe("could not read page 2: HTTP 500, so nothing was removed");

    failPage = 1;
    await expect(ingestSource(s.ingest, tenantId, src.id)).rejects.toThrow(/HTTP 500/);
    expect(await admin("GET", `/sources/${src.id}`, undefined, 200)).toMatchObject({ status: "failed", lastError: "HTTP 500" });
    expect(await docs(src.id)).toHaveLength(4);
    failPage = null;
  });

  it("keeps stored headers when settings change without them, and removes them with {}", async () => {
    const src = (await admin("GET", "/sources", undefined, 200)).find((x: { name: string }) => x.name === "Catalog");
    expect(src.config).not.toHaveProperty("dateOrder");
    const patched = await admin("PATCH", `/sources/${src.id}`, { config: { ...config, fields: { ...config.fields, title: "text" }, dateOrder: "mdy" } }, 200);
    expect(patched.config).toMatchObject({ headerNames: ["X-Api-Key"], fields: { title: "text" }, dateOrder: "mdy" });
    expect((await admin("GET", `/sources/${src.id}`, undefined, 200)).config.dateOrder).toBe("mdy");
    catalog = ITEMS.map((x) => ({ ...x }));
    authHeaders.length = 0;
    await ingestSource(s.ingest, tenantId, src.id);
    expect(authHeaders.length).toBeGreaterThan(0);
    expect(authHeaders.every((h) => h === "s3cret-value")).toBe(true);
    expect((await docs(src.id)).map((d) => d.title)).toContain(ITEMS[0]!.text);

    const cleared = await admin("PATCH", `/sources/${src.id}`, { config: { ...config, headers: {} } }, 200);
    expect(cleared.config.headerNames).toEqual([]);
    const [row] = await sql<{ secret_headers_enc: string | null }[]>`SELECT secret_headers_enc FROM knowledge_sources WHERE id = ${src.id}`;
    expect(row!.secret_headers_enc).toBeNull();
    await expect(ingestSource(s.ingest, tenantId, src.id)).rejects.toThrow(/HTTP 401/);
  });

  it("tests settings without saving anything", async () => {
    const before = await sql`SELECT count(*)::int AS n FROM documents`;
    const r = await admin("POST", "/sources/test-api", { url: `${base}/news`, config: { itemsPath: "", fields: { title: "title", body: ["body", "ulteriori_info", "link_utili"], published: "data" } } }, 200);
    expect(r.itemCount).toBe(4);
    expect(r.documents).toHaveLength(3);
    expect(r.documents[0]).toMatchObject({ title: "Avviso: chiusura uffici & sportelli", url: null, published: "2026-01-15" });
    // The item without text is left out, as a sync leaves it out.
    expect(r.documents.map((d: { title: string }) => d.title)).toEqual(["Avviso: chiusura uffici & sportelli", "Corso di formazione a Lovere", "Quarta notizia"]);
    const renamed = await admin("POST", "/sources/test-api", { url: `${base}/renamed`, config: { itemsPath: "", fields: { title: "title", body: "body" } } }, 400);
    expect(renamed.error.message).toMatch(/could not read the API: 3 of 3 items have no text in the body field "body": the API may have renamed it/);
    expect(await sql`SELECT count(*)::int AS n FROM documents`).toEqual(before);

    // Headers given in the request, or the ones stored for a source.
    const withKey = { url: `${base}/catalog`, config: { ...config, headers: { "X-Api-Key": "s3cret-value" } } };
    expect((await admin("POST", "/sources/test-api", withKey, 200)).itemCount).toBe(2);
    const src = await admin("POST", "/sources", { name: "Catalog 2", type: "api", url: `${base}/catalog`, config: withKey.config }, 201);
    expect((await admin("POST", "/sources/test-api", { url: `${base}/catalog`, config, sourceId: src.id }, 200)).documents).toHaveLength(2);
    const denied = await admin("POST", "/sources/test-api", { url: `${base}/catalog`, config }, 400);
    expect(denied.error.message).toMatch(/could not read the API: HTTP 401/);
  });
  describe("guards against an API that lost its text or most of its items", () => {
    const feedConfig = { itemsPath: "data", fields: { id: "id", title: "name", body: "text" }, pagination: { type: "page", size: 2 } };
    let feedId: string;
    const source = () => admin("GET", `/sources/${feedId}`, undefined, 200);
    const sync = () => ingestSource(s.ingest, tenantId, feedId);
    const texts = async () =>
      Object.fromEntries(
        (await sql<{ external_id: string; content: string }[]>`
          SELECT d.external_id, string_agg(c.content, ' ' ORDER BY c.ord) AS content FROM documents d JOIN chunks c ON c.document_id = d.id
          WHERE d.source_id = ${feedId} GROUP BY d.external_id`).map((r) => [r.external_id, r.content]),
      );
    const state = async () => (await sql<{ sync_state: Record<string, unknown> | null }[]>`SELECT sync_state FROM knowledge_sources WHERE id = ${feedId}`)[0]!.sync_state;

    it("keeps the stored copy of an item without text, and stops when most items have none", async () => {
      feed = ITEMS.map((x) => ({ ...x }));
      feedId = (await admin("POST", "/sources", { name: "Feed", type: "api", url: `${base}/feed`, config: feedConfig }, 201)).id;
      await sync();
      expect(await source()).toMatchObject({ status: "succeeded", lastError: null, documentCount: 5 });
      expect(await state()).toMatchObject({ goodItems: 5 });
      const before = await texts();

      // One item lost its text: it keeps its stored copy, and the operator is told which field is empty.
      feed[2] = { ...feed[2], text: "" };
      await sync();
      const one = await source();
      expect(one).toMatchObject({ status: "succeeded", documentCount: 5 });
      expect(one.lastError).toBe('1 item(s) have no text in the body field "text" and kept their stored copy');
      expect((await texts())["3"]).toBe(before["3"]);

      // The portal renamed the field: every item is title-only. Nothing is written, the sync fails.
      feed = ITEMS.map(({ text, ...x }) => ({ ...x, body: text }));
      await expect(sync()).rejects.toThrow(/5 of 5 items have no text in the body field "text"/);
      const failed = await source();
      expect(failed).toMatchObject({ status: "failed", documentCount: 5 });
      expect(failed.lastError).toMatch(/check config\.fields\.body \(nothing was changed\)/);
      expect(await texts()).toEqual(before);
    });

    it("removes nothing when the list shrinks to less than half, or comes back empty", async () => {
      feed = ITEMS.map((x) => ({ ...x }));
      await sync();
      expect(await source()).toMatchObject({ status: "succeeded", lastError: null, documentCount: 5 });

      // A 200 with a short list: items are updated, none removed, and the operator sees why.
      feed = ITEMS.slice(0, 2).map((x) => ({ ...x }));
      await sync();
      const short = await source();
      expect(short).toMatchObject({ status: "succeeded", documentCount: 5 });
      expect(short.lastError).toMatch(/^the API returned 2 items, less than half of the 5 of the last complete sync, so nothing was removed/);
      expect(await state()).toMatchObject({ goodItems: 5 });

      // A 200 with an empty list changes nothing (the sync fails; its job is not tried again, 1.0.45).
      feed = [];
      await sync();
      expect(await source()).toMatchObject({ status: "failed", lastError: "the API returned no items", documentCount: 5 });

      // Half or more is an ordinary change: removed items go, and the new count is the measure.
      feed = ITEMS.slice(0, 3).map((x) => ({ ...x }));
      await sync();
      expect(await source()).toMatchObject({ status: "succeeded", lastError: null, documentCount: 3 });
      expect(await state()).toMatchObject({ goodItems: 3 });

      // Sources synced before this guard: the stored documents are the measure.
      await sql`UPDATE knowledge_sources SET sync_state = NULL WHERE id = ${feedId}`;
      feed = ITEMS.slice(0, 1).map((x) => ({ ...x }));
      await sync();
      expect(await source()).toMatchObject({ status: "succeeded", documentCount: 3 });
      expect((await source()).lastError).toMatch(/^the API returned 1 items, less than half of the 3 documents the source holds, so nothing was removed/);

      // After a change of the settings (here the item limit) too, 1.0.45: the smaller list is refused, and accepted once.
      await admin("PATCH", `/sources/${feedId}`, { maxPages: 400 }, 200);
      await sync();
      const changed = await source();
      expect(changed).toMatchObject({ status: "succeeded", documentCount: 3, shorterList: { items: 1, lastComplete: 3, held: true, toRemove: 2 } });
      // These tests sync without the job queue: the job queued with the source is not one to wait for.
      await sql`UPDATE jobs SET status = 'succeeded' WHERE type = 'ingest_source' AND status = 'queued' AND payload->>'sourceId' = ${feedId}`;
      await admin("POST", `/sources/${feedId}/sync`, { acceptShorterList: { id: changed.shorterList.id } }, 202);
      const [job] = await sql<{ id: string; payload: Record<string, unknown> }[]>`
        SELECT id, payload FROM jobs WHERE type = 'ingest_source' AND status = 'queued' AND payload->>'sourceId' = ${feedId}`;
      await ingestJob(s.ingest)({ tenant_id: tenantId, id: job!.id, attempts: 1, payload: job!.payload });
      await sql`UPDATE jobs SET status = 'succeeded' WHERE id = ${job!.id}`;
      expect(await source()).toMatchObject({ status: "succeeded", lastError: null, documentCount: 1, shorterList: null });
      expect(await state()).toMatchObject({ goodItems: 1 });
    });

    it("removes nothing when the API has more items than the item limit, and says what to raise", async () => {
      feed = ITEMS.map((x) => ({ ...x }));
      const id = (await admin("POST", "/sources", { name: "Limited feed", type: "api", url: `${base}/feed`, config: feedConfig }, 201)).id;
      const run = () => ingestSource(s.ingest, tenantId, id);
      await run();
      expect(await admin("GET", `/sources/${id}`, undefined, 200)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 5 });

      // A limit below the list: the items read are updated, none removed.
      feed[0] = { ...feed[0], name: "Item 1 renamed" };
      await admin("PATCH", `/sources/${id}`, { maxPages: 3 }, 200);
      await run();
      const limited = await admin("GET", `/sources/${id}`, undefined, 200);
      expect(limited).toMatchObject({ status: "succeeded", documentCount: 5 });
      expect(limited.lastError).toBe(`could not read the items after the first 3 (the API has more than the item limit: raise "Max items" in the source's settings), so nothing was removed`);
      // The same as a code with the limit, which the console words in its language.
      expect(limited.syncNotes).toEqual([{ code: "page_limit", params: { limit: 3 } }]);
      expect((await docs(id)).find((d) => d.external_id === "1")!.title).toBe("Item 1 renamed");

      // A list exactly as long as the limit is complete: the item gone upstream goes here too.
      feed = feed.slice(0, 4);
      await admin("PATCH", `/sources/${id}`, { maxPages: 4 }, 200);
      await run();
      expect(await admin("GET", `/sources/${id}`, undefined, 200)).toMatchObject({ status: "succeeded", lastError: null, documentCount: 4, syncNotes: [] });
    });
  });
});
