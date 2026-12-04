/**
 * Retrieval against Postgres: vector search that still finds a tenant's rows among many
 * tenants (HNSW filtered after the search), questions about the latest items, and the vector
 * index built concurrently (an interrupted, invalid build is replaced).
 */
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant } from "../src/db/store.js";
import { ensureVectorIndex, upsertDocument } from "../src/knowledge/ingest.js";
import { retrieve, vectorSupport, type SearchModels } from "../src/knowledge/retrieve.js";
import { createLogger } from "../src/lib/log.js";
import type { EmbeddingModel } from "../src/models/types.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger(process.env.TEST_LOG ?? "silent");
const DIM = 16;

/** Deterministic pseudo-random numbers, so the index and the query are the same every run. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32 - 0.5;
  };
}
const vector = (rnd: () => number) => Array.from({ length: DIM }, rnd);

describe.skipIf(!DB)("retrieval (postgres)", () => {
  let sql: Sql;
  /** A pool whose planner must use the HNSW index, as on a large table. */
  let indexed: Sql;
  const TENANTS = 40;
  const PER_TENANT = 24;
  const tenants: { id: string; source: string }[] = [];
  const query = vector(random(999));
  const embeddings: EmbeddingModel = { id: "emb", model: "fake-16", embed: async (texts) => texts.map(() => query) };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const rnd = random(42);
    for (let t = 0; t < TENANTS; t++) {
      const id = await createTenant(sql, `Tenant ${t}`);
      const source = (await createSource(sql, id, { name: "Docs", type: "manual", url: null, access: ["public"], maxPages: 100 })).id;
      tenants.push({ id, source });
      const rows = Array.from({ length: PER_TENANT }, (_, i) => ({ doc: `doc_${t}_${i}`, chunk: `chk_${t}_${i}`, text: `Passage ${t} ${i}: ${Array.from({ length: 10 }, (_, k) => `w${t}x${i}x${k}`).join(" ")}`, emb: `[${vector(rnd).join(",")}]` }));
      await sql`
        INSERT INTO documents (id, tenant_id, source_id, external_id, title, url, content_hash)
        SELECT d, ${id}, ${source}, d, d, NULL, d FROM unnest(${rows.map((r) => r.doc)}::text[]) AS d`;
      await sql`
        INSERT INTO chunks (id, tenant_id, source_id, document_id, ord, heading, content, search_text, access, embedding, embedding_model, embedding_dim)
        SELECT c, ${id}, ${source}, d, 0, NULL, x, x, ${["public"]}, e::vector, 'fake-16', ${DIM}
        FROM unnest(${rows.map((r) => r.chunk)}::text[], ${rows.map((r) => r.doc)}::text[], ${rows.map((r) => r.text)}::text[], ${rows.map((r) => r.emb)}::text[]) AS u(c, d, x, e)`;
    }
    await ensureVectorIndex(sql, DIM, { log, wait: true });
    await sql`ANALYZE chunks`;
    // Without seq scans and sorts the ordered HNSW scan is the plan, as it is on a large table.
    indexed = postgres(DB!, { max: 2, onnotice: () => {}, transform: { undefined: null }, connection: { enable_seqscan: "off", enable_bitmapscan: "off", enable_sort: "off" } }) as unknown as Sql;
  });

  afterAll(async () => {
    await indexed?.end({ timeout: 5 });
    await sql?.end({ timeout: 5 });
  });

  it("builds the vector index concurrently, and the database has pgvector 0.8 or later", async () => {
    const [idx] = await sql<{ valid: boolean; def: string }[]>`
      SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i WHERE i.indexrelid = to_regclass('chunks_embedding_16')`;
    expect(idx).toMatchObject({ valid: true, def: expect.stringContaining("hnsw") });
    const support = await vectorSupport(sql, log);
    expect(support.version).toMatch(/^\d+\.\d+/);
    expect(support.iterativeScan).toBe(true);
  });

  it("finds every row of one tenant among many, which a plain filtered HNSW search misses", async () => {
    const target = tenants[17]!;
    const ask = (models: SearchModels) => retrieve(indexed, models, log, { tenantId: target.id, sourceIds: [target.source], access: ["public"], query: "zzqxv", limit: PER_TENANT });
    // The old behaviour: 40 candidates, filtered by tenant afterwards.
    const plain = await ask({ embeddings, vectorSearch: { efSearch: 40, iterativeScan: "off" } });
    expect(plain.length).toBeLessThan(PER_TENANT);
    // Iterative scan (the default) keeps looking until the tenant's rows are found.
    const found = await ask({ embeddings });
    expect(found).toHaveLength(PER_TENANT);
    expect(new Set(found.map((p) => p.documentId)).size).toBe(PER_TENANT);
    expect(found.every((p) => p.documentId.startsWith("doc_17_"))).toBe(true);
    // The settings are local to the search's transaction.
    const [after] = await indexed<{ ef: string }[]>`SELECT current_setting('hnsw.ef_search', true) AS ef`;
    expect(after!.ef ?? "40").toBe("40");
  });

  it("replaces an invalid index left by an interrupted build", async () => {
    // A unique index over duplicate values fails half-way and stays behind, INVALID, under the name of the dimension-8 index.
    await sql.unsafe("CREATE UNIQUE INDEX CONCURRENTLY chunks_embedding_8 ON chunks ((1))").catch(() => {});
    const state = async () => (await sql<{ valid: boolean; def: string }[]>`SELECT indisvalid AS valid, pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indexrelid = to_regclass('chunks_embedding_8')`)[0];
    expect(await state()).toMatchObject({ valid: false });
    await ensureVectorIndex(sql, 8, { log, wait: true });
    expect(await state()).toMatchObject({ valid: true, def: expect.stringMatching(/hnsw .*vector\(8\).*WHERE \(embedding_dim = 8\)/) });
  });

  describe("questions about the latest items", () => {
    let tenantId: string;
    let news: string;
    let staff: string;
    let services: string;
    const ids: Record<string, string> = {};
    const deps = () => ({ sql, log, embeddings: null, allowPrivate: true });
    const titles = async (question: string, sourceIds = [news, staff]) =>
      (await retrieve(sql, { embeddings: null }, log, { tenantId, sourceIds, access: ["public"], query: question })).map((p) => p.title);
    /** Pages of another source, all newer than the news and about something else. */
    const SERVICES: [string, string][] = [
      ["Carta d'identità elettronica", "Per la carta d'identità elettronica serve un appuntamento all'anagrafe."],
      ["Iscrizione all'asilo nido", "Le domande per l'asilo nido si presentano online entro marzo."],
      ["Tassa sui rifiuti", "La tassa sui rifiuti si paga in due rate con il modello F24."],
      ["Permesso di sosta per residenti", "Il permesso di sosta per residenti si chiede alla polizia locale."],
      ["Contributo per l'affitto", "Il contributo per l'affitto aiuta le famiglie con reddito basso."],
      ["Certificato di residenza", "Il certificato di residenza si scarica dal portale con SPID."],
    ];

    beforeAll(async () => {
      tenantId = await createTenant(sql, "Comune");
      const src = (name: string, access: string[]) => createSource(sql, tenantId, { name, type: "manual", url: null, access, maxPages: 100 });
      news = (await src("Notizie", ["public"])).id;
      staff = (await src("Interno", ["staff"])).id;
      services = (await src("Servizi", ["public"])).id;
      const put = async (source: { id: string; access: string[] }, key: string, title: string, published: string, content: string) => {
        ids[key] = (await upsertDocument(deps(), { id: source.id, tenant_id: tenantId, access: source.access }, { externalId: key, title, url: null, content, published })).id;
      };
      const pub = { id: news, access: ["public"] };
      for (let y = 2018; y <= 2023; y++) {
        await put(pub, `old-${y}`, `Notizie del Comune ${y}`, `${y}-03-10`, `Le notizie del Comune del ${y}: il mercato settimanale e la biblioteca civica cambiano orario.`);
      }
      await put(pub, "newest", "Avviso: chiusura uffici", "2026-01-15", "Il 16 gennaio gli uffici comunali sono chiusi per il santo patrono.");
      await put(pub, "event", "Festa di primavera", "2099-04-01", "La festa di primavera si terrà in piazza con musica e stand.");
      await put({ id: staff, access: ["staff"] }, "internal", "Turni del personale", "2026-02-01", "I turni del personale di febbraio sono pubblicati nella intranet.");
      for (const [i, [title, content]] of SERVICES.entries()) await put({ id: services, access: ["public"] }, `service-${i}`, title, `2026-0${i + 2}-01`, content);
    });

    it("adds the most recently published documents when the question asks for the latest", async () => {
      const latest = await titles("Quali sono le ultime notizie del Comune?");
      expect(latest).toContain("Avviso: chiusura uffici");
      // Not items dated in the future, nor documents the visitor may not read.
      expect(latest).not.toContain("Festa di primavera");
      expect(latest).not.toContain("Turni del personale");
      expect(await titles("What is the latest news?")).toContain("Avviso: chiusura uffici");
    });

    it("takes the newest documents from the sources the question is about", async () => {
      // The news match the question, the newer services do not: the newest news come, not the services.
      const latest = await titles("Quali sono le ultime notizie del Comune?", [news, services]);
      expect(latest).toContain("Avviso: chiusura uffici");
      expect(latest.filter((t) => SERVICES.some(([s]) => s === t))).toEqual([]);
      expect(latest).not.toContain("Festa di primavera");
      // Nothing dated matches (an English question on Italian pages): the newest of every source, as before.
      expect(await titles("What is the latest news?", [news, services])).toContain("Certificato di residenza");
    });

    it("leaves other questions as they were", async () => {
      const plain = await titles("Notizie del Comune");
      expect(plain).not.toContain("Avviso: chiusura uffici");
      expect(plain.length).toBeGreaterThan(0);
    });

    it("uses an index on the publication date", async () => {
      const [idx] = await sql<{ def: string }[]>`SELECT pg_get_indexdef(to_regclass('documents_published')) AS def`;
      expect(idx!.def).toMatch(/\(tenant_id, published_at DESC\) WHERE \(published_at IS NOT NULL\)/);
    });
  });
});
