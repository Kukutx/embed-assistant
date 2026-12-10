/**
 * A new chunker (CHUNKER_VERSION) rebuilds the passages of every kind of source once: pushed documents, pages and API
 * items, also those whose server answers 304 Not Modified; passages whose text stays the same keep their vectors.
 * Needs TEST_DATABASE_URL (the schema is dropped and recreated).
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant, type SourceRow } from "../src/db/store.js";
import { embedStaleChunks, ingestSource, upsertDocument, type IngestDeps } from "../src/knowledge/ingest.js";
import type { EmbeddingModel } from "../src/models/types.js";

// The chunker's version as the server reads it, changed by the tests below as a release would change it.
const chunker = vi.hoisted(() => ({ version: 0 }));
vi.mock("../src/knowledge/chunk.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/knowledge/chunk.js")>();
  chunker.version = real.CHUNKER_VERSION;
  return {
    ...real,
    get CHUNKER_VERSION() {
      return chunker.version;
    },
  };
});

const DB = process.env.TEST_DATABASE_URL;
const sha = (s: string) => createHash("sha256").update(s).digest();

/** Texts sent to the embeddings model; `down` makes it fail. */
const embedded: string[] = [];
let down = false;
const embeddings: EmbeddingModel = {
  id: "fake",
  model: "fake-embed",
  embed: async (texts) => {
    if (down) throw new Error("model down");
    embedded.push(...texts);
    return texts.map((t) => [...sha(t).subarray(0, 3)].map((b) => b / 255 + 0.01));
  },
};

const PAGE = `<html><head><title>Ufficio Tributi</title></head><body><main><h1>Ufficio Tributi</h1><p>Tasse e tributi del Comune.</p>
  <h2>Orari</h2><p>Lunedì e giovedì, 9-12.</p><h2>Sede</h2><p>Via Roma 1, piano terra.</p></main></body></html>`;
const ITEMS = { data: [{ id: 1, title: "Mercatino", text: "# Mercatino\n\nIn piazza.\n\n## Costi\n\nIngresso libero." }] };
/** Full reads (200) and 304 answers of the site, by path. */
const reads: Record<string, { full: number; notModified: number }> = {};

let sql: Sql;
let site: Server;
let base: string;
let tenant: string;
let deps: IngestDeps;

beforeAll(async () => {
  if (!DB) return;
  sql = createSql(DB, 4);
  await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  await migrate(sql);
  tenant = await createTenant(sql, "T");
  deps = { sql, log: pino({ level: "silent" }), embeddings, allowPrivate: true, apiPageDelayMs: 0 };
  site = createServer((rq, rs) => {
    const path = new URL(rq.url ?? "/", "http://x").pathname;
    const body = path === "/page" ? PAGE : path === "/items" ? JSON.stringify(ITEMS) : null;
    if (body === null) return void rs.writeHead(404).end();
    const etag = `"${sha(body).toString("hex").slice(0, 16)}"`;
    const r = (reads[path] ??= { full: 0, notModified: 0 });
    if (rq.headers["if-none-match"] === etag) {
      r.notModified++;
      return void rs.writeHead(304, { etag }).end();
    }
    r.full++;
    rs.writeHead(200, { "content-type": path === "/page" ? "text/html" : "application/json", etag }).end(body);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});

afterAll(async () => {
  site?.close();
  await sql?.end();
});

beforeEach(() => {
  embedded.length = 0;
  down = false;
});

const source = (name: string, type: SourceRow["type"], url: string | null, config: SourceRow["config"] = null) =>
  createSource(sql, tenant, { name, type, url, access: ["public"], maxPages: 10, config });
const passages = (sourceId: string) =>
  sql<{ id: string; heading: string; vector: boolean }[]>`SELECT id, heading, embedding IS NOT NULL AS vector FROM chunks WHERE source_id = ${sourceId} ORDER BY ord`;

describe.skipIf(!DB)("passages after a new chunker", () => {
  it("rebuilds a pushed document once, embedding only the passages whose text changed", async () => {
    const src = await source("Pushed", "manual", null);
    const doc = { externalId: "guida", title: "Guida", url: null, content: "# Guida\n\nIntro.\n\n## Orari\n\nLun-Ven.\n\n## Sede\n\nVia Roma 1." };
    expect((await upsertDocument(deps, src, doc)).changed).toBe(true);
    expect(embedded).toHaveLength(3);
    const first = await passages(src.id);
    embedded.length = 0;
    // The same text again changes nothing, as before.
    expect((await upsertDocument(deps, src, doc)).changed).toBe(false);
    // After a new chunker the same text is cut again once; its passages' texts are the same, so no vector is made again.
    chunker.version++;
    expect((await upsertDocument(deps, src, doc)).changed).toBe(true);
    const rebuilt = await passages(src.id);
    expect(rebuilt.map((p) => p.id)).not.toEqual(first.map((p) => p.id));
    expect(rebuilt.map((p) => [p.heading, p.vector])).toEqual(first.map((p) => [p.heading, true]));
    expect(embedded).toEqual([]);
    expect((await upsertDocument(deps, src, doc)).changed).toBe(false);
    // One section changed: only its passage is embedded.
    expect((await upsertDocument(deps, src, { ...doc, content: doc.content.replace("Via Roma 1.", "Via Roma 2.") })).changed).toBe(true);
    expect(embedded).toEqual(["Guida › Sede\nVia Roma 2."]);
  });

  it("keeps the vectors it could reuse when the model fails", async () => {
    const src = await source("Pushed, model down", "manual", null);
    const doc = { externalId: "guida", title: "Guida", url: null, content: "# Guida\n\nIntro.\n\n## Sede\n\nVia Roma 1." };
    await upsertDocument(deps, src, doc);
    down = true;
    await upsertDocument(deps, src, { ...doc, content: doc.content.replace("Via Roma 1.", "Via Roma 3.") });
    expect((await passages(src.id)).map((p) => [p.heading, p.vector])).toEqual([
      ["Guida", true],
      ["Guida › Sede", false],
    ]);
  });

  it("reuses only vectors of the model in use, and never mixes vector sizes", async () => {
    const make = (name: string, vec: number[], seen: string[] = []): EmbeddingModel => ({ id: name, model: name, embed: async (texts) => (seen.push(...texts), texts.map(() => vec)) });
    const rows = (sourceId: string) =>
      sql<{ m: string | null; dim: number | null; v: string | null }[]>`SELECT embedding_model AS m, embedding_dim AS dim, embedding::text AS v FROM chunks WHERE source_id = ${sourceId} ORDER BY ord`;
    const doc = { externalId: "g", title: "Guida", url: null, content: "# Guida\n\nIntro.\n\n## Sede\n\nVia Roma 1." };
    const changed = { ...doc, content: doc.content.replace("Roma 1", "Roma 2") };
    // Model a, then model b on the same text: every passage is embedded by b.
    const src = await source("Two models", "manual", null);
    await upsertDocument({ ...deps, embeddings: make("a", [1, 0, 0]) }, src, doc);
    const seen: string[] = [];
    await upsertDocument({ ...deps, embeddings: make("b", [0, 1, 0], seen) }, src, doc);
    expect(seen).toHaveLength(2);
    expect((await rows(src.id)).map((r) => [r.m, r.v])).toEqual([["b", "[0,1,0]"], ["b", "[0,1,0]"]]);
    // Then one section changes: the other passage keeps b's vector, and nothing of a comes back.
    const seen2: string[] = [];
    await upsertDocument({ ...deps, embeddings: make("b", [0, 0, 1], seen2) }, src, changed);
    expect(seen2).toEqual(["Guida › Sede\nVia Roma 2."]);
    expect((await rows(src.id)).map((r) => [r.m, r.v])).toEqual([["b", "[0,1,0]"], ["b", "[0,0,1]"]]);
    // The same model name now gives vectors of another size: the passage that would keep its vector is embedded too.
    const dims = await source("Two sizes", "manual", null);
    await upsertDocument({ ...deps, embeddings: make("same", [1, 0, 0]) }, dims, doc);
    const seen3: string[] = [];
    await upsertDocument({ ...deps, embeddings: make("same", [0, 1, 0, 0], seen3) }, dims, changed);
    expect(seen3.sort()).toEqual(["Guida\nIntro.", "Guida › Sede\nVia Roma 2."]);
    expect((await rows(dims.id)).map((r) => [r.m, r.dim])).toEqual([["same", 4], ["same", 4]]);
  });

  it("embeds a passage without its link addresses, which its text keeps", async () => {
    const src = await source("Links", "manual", null);
    const link = "[online](https://comune.example.it/prenota?ufficio=1)";
    const doc = { externalId: "u", title: "Uffici", url: null, content: `# Uffici\n\nPrenota ${link}.\n\n## Orari\n\nLun-Ven.\n\n## Sede\n\nVia Roma 1.` };
    await upsertDocument(deps, src, doc);
    expect(embedded).toContain("Uffici\nPrenota [online].");
    expect(embedded.some((t) => t.includes("comune.example.it"))).toBe(false);
    expect((await sql`SELECT content FROM chunks WHERE source_id = ${src.id} ORDER BY ord LIMIT 1`)[0]?.content).toBe(`Prenota ${link}.`);
    // One section changes: the passage with an address is embedded again (its stored vector may hold the address), the
    // unchanged one without keeps its vector.
    embedded.length = 0;
    await upsertDocument(deps, src, { ...doc, content: doc.content.replace("Via Roma 1.", "Via Roma 2.") });
    expect(embedded.sort()).toEqual(["Uffici\nPrenota [online].", "Uffici › Sede\nVia Roma 2."]);
    // The backfill embeds the same text.
    const later = await source("Links, embedded later", "manual", null);
    await upsertDocument({ ...deps, embeddings: null }, later, { ...doc, externalId: "later" });
    const seen: string[] = [];
    const other: EmbeddingModel = { id: "other", model: "other-embed", embed: async (texts) => (seen.push(...texts), texts.map(() => [0.5, 0.5, 0.5])) };
    await embedStaleChunks({ ...deps, embeddings: other });
    expect(seen).toContain("Uffici\nPrenota [online].");
    expect(seen.some((t) => t.includes("comune.example.it"))).toBe(false);
  });

  it("rebuilds documents stored by 1.0.45, whose hash has no chunker version", async () => {
    const src = await source("Stored by 1.0.45", "manual", null);
    const doc = { externalId: "faq", title: "FAQ", url: null, content: "# FAQ\n\n## Orari\n\nLun-Ven." };
    await upsertDocument(deps, src, doc);
    const old = createHash("sha256").update(`${doc.title}\n${doc.url ?? ""}\n${doc.content}`).digest("hex");
    await sql`UPDATE documents SET content_hash = ${old} WHERE source_id = ${src.id}`;
    expect((await upsertDocument(deps, src, doc)).changed).toBe(true);
  });

  it("reads a page in full again after a new chunker, though it answers 304", async () => {
    const src = await source("Page", "url", `${base}/page`);
    await ingestSource(deps, tenant, src.id);
    const first = await passages(src.id);
    expect(first.map((p) => p.heading)).toEqual(["Ufficio Tributi", "Ufficio Tributi › Orari", "Ufficio Tributi › Sede"]);
    await ingestSource(deps, tenant, src.id);
    expect(reads["/page"]).toEqual({ full: 1, notModified: 1 });
    expect((await passages(src.id)).map((p) => p.id)).toEqual(first.map((p) => p.id));
    chunker.version++;
    embedded.length = 0;
    await ingestSource(deps, tenant, src.id);
    expect(reads["/page"]).toEqual({ full: 2, notModified: 1 });
    expect((await passages(src.id)).map((p) => p.id)).not.toEqual(first.map((p) => p.id));
    expect(embedded).toEqual([]);
    // And then it is asked again whether it changed.
    await ingestSource(deps, tenant, src.id);
    expect(reads["/page"]).toEqual({ full: 2, notModified: 2 });
  });

  it("reads an API in full again after a new chunker, though it answers 304", async () => {
    const config = { method: "GET", itemsPath: "data", fields: { id: "id", title: "title", body: "text" }, bodyFormat: "markdown", pagination: { type: "none" }, headerNames: [] } as SourceRow["config"];
    const src = await source("Events", "api", `${base}/items`, config);
    await ingestSource(deps, tenant, src.id);
    const first = await passages(src.id);
    expect(first.map((p) => p.heading)).toEqual(["Mercatino", "Mercatino › Costi"]);
    await ingestSource(deps, tenant, src.id);
    expect(reads["/items"]).toEqual({ full: 1, notModified: 1 });
    chunker.version++;
    await ingestSource(deps, tenant, src.id);
    expect(reads["/items"]).toEqual({ full: 2, notModified: 1 });
    expect((await passages(src.id)).map((p) => p.id)).not.toEqual(first.map((p) => p.id));
    await ingestSource(deps, tenant, src.id);
    expect(reads["/items"]).toEqual({ full: 2, notModified: 2 });
  });
});
