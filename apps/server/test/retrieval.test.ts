/**
 * Retrieval against Postgres: vector search that still finds a tenant's rows among many
 * tenants (HNSW filtered after the search), questions about the latest items, sources told apart
 * by their descriptions, passages that match equally in the same order on any plan, and the vector
 * index built concurrently (an interrupted, invalid build is replaced; one that runs out of shared
 * memory is built again without parallel workers; an invalid one is built again at start-up).
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import pino from "pino";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant } from "../src/db/store.js";
import { embedSourceDescriptions, ensureVectorIndex, invalidVectorIndexes, isSharedMemoryError, repairVectorIndexes, sharedMemoryAdvice, upsertDocument } from "../src/knowledge/ingest.js";
import { describedSources, retrieve, vectorSupport, type SearchModels } from "../src/knowledge/retrieve.js";
import { toSearchText } from "../src/knowledge/tokenize.js";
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

type LogLine = { level: number; msg: string; [k: string]: unknown };
/** A logger that keeps its lines (info and above). */
function recording() {
  const lines: LogLine[] = [];
  return { lines, log: pino({ level: "info" }, { write: (line: string) => void lines.push(JSON.parse(line) as LogLine) }) };
}
/** The key of the advisory lock a vector index build holds (with its dimension), as running servers take it. */
const VECTOR_INDEX_LOCK = 7243002;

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
    // Without seq scans and sorts the ordered HNSW scan is the plan, as it is on a large table. One connection, so a
    // check after a search reads the session that search used.
    indexed = postgres(DB!, { max: 1, onnotice: () => {}, transform: { undefined: null }, connection: { enable_seqscan: "off", enable_bitmapscan: "off", enable_sort: "off" } }) as unknown as Sql;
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
    const [after] = await indexed<{ ef: string | null; scan: string | null; reset: string | null }[]>`
      SELECT current_setting('hnsw.ef_search', true) AS ef, current_setting('hnsw.iterative_scan', true) AS scan,
        (SELECT reset_val FROM pg_settings WHERE name = 'hnsw.iterative_scan') AS reset`;
    expect(after!.ef ?? "40").toBe("40");
    expect(after!.scan).toBe(after!.reset);
  });

  it("turns the iterative scan off when asked, where the database scans iteratively by default (pgvector 1.0)", async () => {
    // pgvector 1.0 scans iteratively by default (strict_order): the same default, set on this pool's one connection.
    const scanning = postgres(DB!, { max: 1, onnotice: () => {}, transform: { undefined: null }, connection: { enable_seqscan: "off", enable_bitmapscan: "off", enable_sort: "off", "hnsw.iterative_scan": "strict_order" } }) as unknown as Sql;
    try {
      const target = tenants[17]!;
      const plain = await retrieve(scanning, { embeddings, vectorSearch: { efSearch: 40, iterativeScan: "off" } }, log, { tenantId: target.id, sourceIds: [target.source], access: ["public"], query: "zzqxv", limit: PER_TENANT });
      expect(plain.length).toBeLessThan(PER_TENANT);
      // Off for that search only: the connection keeps its own setting.
      const [after] = await scanning<{ scan: string }[]>`SELECT current_setting('hnsw.iterative_scan', true) AS scan`;
      expect(after!.scan).toBe("strict_order");
    } finally {
      await scanning.end({ timeout: 5 });
    }
  });

  it("replaces an invalid index left by an interrupted build", async () => {
    // A unique index over duplicate values fails half-way and stays behind, INVALID, under the name of the dimension-8 index.
    await sql.unsafe("CREATE UNIQUE INDEX CONCURRENTLY chunks_embedding_8 ON chunks ((1))").catch(() => {});
    const state = async () => (await sql<{ valid: boolean; def: string }[]>`SELECT indisvalid AS valid, pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indexrelid = to_regclass('chunks_embedding_8')`)[0];
    expect(await state()).toMatchObject({ valid: false });
    await ensureVectorIndex(sql, 8, { log, wait: true });
    expect(await state()).toMatchObject({ valid: true, def: expect.stringMatching(/hnsw .*vector\(8\).*WHERE \(embedding_dim = 8\)/) });
  });

  describe("vector index builds that fail", () => {
    const indexOf = async (dim: number) =>
      (await sql<{ valid: boolean; def: string }[]>`SELECT indisvalid AS valid, pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indexrelid = to_regclass(${`chunks_embedding_${dim}`})`)[0];
    const hnsw = (dim: number) => ({ valid: true, def: expect.stringMatching(new RegExp(`hnsw .*vector\\(${dim}\\).*WHERE \\(embedding_dim = ${dim}\\)`)) });
    /**
     * A pool whose index builds run out of shared memory, as in a Docker container with its 64 MB /dev/shm: parallel
     * workers even for this small table, and each build asks for far more than any /dev/shm holds (Linux refuses the
     * request at once, with the real error).
     */
    const tightPool = () =>
      postgres(DB!, { max: 1, onnotice: () => {}, transform: { undefined: null }, connection: { min_parallel_table_scan_size: "0", maintenance_work_mem: "1TB" } }) as unknown as Sql;
    /** Postgres on Linux with POSIX shared memory (Docker, CI) refuses such a request; elsewhere it would not fail. */
    const refusesLargeSharedMemory = async () => {
      const [r] = await sql<{ ok: boolean }[]>`SELECT version() ILIKE '%linux%' AND current_setting('dynamic_shared_memory_type') = 'posix' AS ok`;
      return r!.ok;
    };
    /** An INVALID index under the name of a dimension's vector index, as an interrupted build leaves it. */
    const invalidIndex = async (dim: number) => {
      await sql.unsafe(`CREATE UNIQUE INDEX CONCURRENTLY chunks_embedding_${dim} ON chunks ((1))`).catch(() => {});
      expect(await indexOf(dim)).toMatchObject({ valid: false });
    };

    it("builds it again without parallel workers when the database has too little shared memory, and says how to fix that", async (ctx) => {
      if (!(await refusesLargeSharedMemory())) ctx.skip();
      const tight = tightPool();
      const { lines, log: watched } = recording();
      try {
        await ensureVectorIndex(tight, 12, { log: watched, wait: true });
        expect(await indexOf(12)).toMatchObject(hnsw(12));
        // The real error, once, with what to change (more than the build asked for); then the index was built.
        const warnings = lines.filter((l) => l.level >= 40);
        expect(warnings).toEqual([
          expect.objectContaining({ dim: 12, code: "53100", err: expect.stringMatching(/^could not resize shared memory segment .* to \d+ bytes: No space left on device/) }),
        ]);
        const asked = Math.ceil(Number(/ to (\d+) bytes/.exec(String(warnings[0]!.err))![1]) / 1024 ** 2);
        expect(warnings[0]!.msg).toContain(`more shared memory (/dev/shm) than the ${asked} MB this build asked for: shm_size`);
        expect(lines).toContainEqual(expect.objectContaining({ level: 30, dim: 12, msg: "vector index built" }));
        // No parallel workers for that build only: the pool's connection is back to its default.
        const [after] = await tight<{ workers: string; reset: string }[]>`
          SELECT current_setting('max_parallel_maintenance_workers') AS workers, (SELECT reset_val FROM pg_settings WHERE name = 'max_parallel_maintenance_workers') AS reset`;
        expect(after!.reset).not.toBe("0");
        expect(after!.workers).toBe(after!.reset);
      } finally {
        await tight.end({ timeout: 5 });
      }
    });

    it("finds an index that a build out of shared memory left invalid, and builds it again as the server starts", async (ctx) => {
      if (!(await refusesLargeSharedMemory())) ctx.skip();
      const tight = tightPool();
      try {
        // What a server before 1.0.45 left behind: its build failed and the INVALID index stayed.
        const failed = await tight
          .unsafe("CREATE INDEX CONCURRENTLY chunks_embedding_10 ON chunks USING hnsw ((embedding::vector(10)) vector_cosine_ops) WHERE embedding_dim = 10")
          .then(() => null, (err: unknown) => err);
        expect(isSharedMemoryError(failed)).toBe(true);
        // Where Postgres raised it, which is never translated.
        expect(failed).toMatchObject({ code: "53100", file: "dsm_impl.c", routine: expect.stringMatching(/^dsm_impl/) });
      } finally {
        await tight.end({ timeout: 5 });
      }
      expect(await indexOf(10)).toMatchObject({ valid: false });
      expect(await invalidVectorIndexes(sql)).toEqual([10]);
      const { lines, log: watched } = recording();
      expect(await repairVectorIndexes(sql, { log: watched, wait: true })).toEqual([10]);
      expect(await indexOf(10)).toMatchObject(hnsw(10));
      expect(lines).toEqual([
        expect.objectContaining({ level: 40, dim: 10, index: "chunks_embedding_10", msg: expect.stringContaining("is invalid or missing") }),
        expect.objectContaining({ level: 30, dim: 10, msg: "vector index built" }),
      ]);
      expect(await invalidVectorIndexes(sql)).toEqual([]);
    });

    it("leaves out an index that another server is building", async () => {
      await invalidIndex(9);
      // A build in progress holds this lock, and its index is invalid until it ends.
      const other = await sql.reserve();
      try {
        await other`SELECT pg_advisory_lock(${VECTOR_INDEX_LOCK}::int, 9)`;
        expect(await invalidVectorIndexes(sql)).toEqual([]);
        expect(await repairVectorIndexes(sql, { log, wait: true })).toEqual([]);
      } finally {
        await other`SELECT pg_advisory_unlock(${VECTOR_INDEX_LOCK}::int, 9)`;
        other.release();
      }
      expect(await invalidVectorIndexes(sql)).toEqual([9]);
      await repairVectorIndexes(sql, { log, wait: true });
      expect(await indexOf(9)).toMatchObject(hnsw(9));
    });

    it("does not hold up the start: the build goes on in the background", async () => {
      await invalidIndex(11);
      // A transaction holding chunks makes the build wait, as a long build on a large table would take its time.
      const holder = await sql.reserve();
      let repaired: number[] | "waiting" = "waiting";
      try {
        await holder`BEGIN`;
        await holder`LOCK TABLE chunks IN SHARE UPDATE EXCLUSIVE MODE`;
        repaired = await Promise.race([repairVectorIndexes(sql, { log }), new Promise<"waiting">((r) => setTimeout(r, 5_000, "waiting"))]);
      } finally {
        await holder`ROLLBACK`;
        holder.release();
      }
      expect(repaired).toEqual([11]);
      // The same build, joined: one per dimension in a process.
      await ensureVectorIndex(sql, 11, { log, wait: true });
      expect(await indexOf(11)).toMatchObject(hnsw(11));
    });

    it("logs a build that fails again once, and leaves it for the next start", async () => {
      // A passage whose vector does not have the dimension it claims: the build cannot read it, every time.
      const t = tenants[0]!;
      await sql`INSERT INTO documents (id, tenant_id, source_id, external_id, title, url, content_hash) VALUES ('doc_bad7', ${t.id}, ${t.source}, 'doc_bad7', 'Bad', NULL, 'bad7')`;
      await sql`INSERT INTO chunks (id, tenant_id, source_id, document_id, ord, heading, content, search_text, access, embedding, embedding_model, embedding_dim)
        VALUES ('chk_bad7', ${t.id}, ${t.source}, 'doc_bad7', 0, NULL, 'bad', 'bad', ${["public"]}, '[1,2,3]'::vector, 'fake-7', 7)`;
      try {
        await ensureVectorIndex(sql, 7, { log, wait: true });
        expect(await indexOf(7)).toMatchObject({ valid: false });
        const { lines, log: watched } = recording();
        expect(await repairVectorIndexes(sql, { log: watched, wait: true })).toEqual([7]);
        // Found, tried once (not as a shared memory problem), logged; still invalid, and nothing more runs.
        expect(lines).toEqual([
          expect.objectContaining({ level: 40, dim: 7, msg: expect.stringContaining("is invalid") }),
          expect.objectContaining({ level: 40, dim: 7, err: expect.stringContaining("expected 7 dimensions"), msg: "creating the vector index failed; will try again" }),
        ]);
        expect(await indexOf(7)).toMatchObject({ valid: false });
        await new Promise((r) => setTimeout(r, 500));
        expect(lines).toHaveLength(2);
      } finally {
        await sql`DELETE FROM chunks WHERE id = 'chk_bad7'`;
        await sql`DELETE FROM documents WHERE id = 'doc_bad7'`;
        await sql.unsafe("DROP INDEX IF EXISTS chunks_embedding_7");
      }
    });

    it("is built again by the server when it starts, which answers meanwhile", { timeout: 90_000 }, async () => {
      await invalidIndex(6);
      const port = await new Promise<number>((resolve) => {
        const probe = createServer().listen(0, "127.0.0.1", () => {
          const { port: p } = probe.address() as AddressInfo;
          probe.close(() => resolve(p));
        });
      });
      // A transaction holding chunks keeps the build waiting, as a long build on a large table would take its time.
      const holder = await sql.reserve();
      let held = true;
      const release = async () => {
        if (!held) return;
        held = false;
        await holder`ROLLBACK`;
        holder.release();
      };
      await holder`BEGIN`;
      await holder`LOCK TABLE chunks IN SHARE UPDATE EXCLUSIVE MODE`;
      const server = fileURLToPath(new URL("..", import.meta.url));
      // One process (tsx's command starts another, which a kill on Windows would leave running).
      const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
        cwd: server,
        // Only what the server needs: no keys of this machine reach it.
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DATABASE_URL: DB, SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", HOST: "127.0.0.1", PORT: String(port), LOG_LEVEL: "info", RUN_WORKER: "false" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const lines: LogLine[] = [];
      let out = "";
      let errors = "";
      let stopped: number | null | undefined;
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        for (const l of out.split("\n").slice(lines.length, -1)) lines.push(l.startsWith("{") ? (JSON.parse(l) as LogLine) : { level: 0, msg: l });
      });
      child.stderr.on("data", (chunk: Buffer) => void (errors += chunk.toString()));
      child.on("exit", (code) => void (stopped = code));
      const until = async (what: string, ok: () => boolean | Promise<boolean>, ms: number) => {
        const end = Date.now() + ms;
        while (!(await ok())) {
          if (stopped !== undefined) throw new Error(`the server stopped (${stopped}) before ${what}:\n${out.slice(-2000)}${errors.slice(-2000)}`);
          if (Date.now() > end) throw new Error(`no ${what} within ${ms / 1000} s:\n${out.slice(-2000)}${errors.slice(-2000)}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      };
      const built = () => lines.some((l) => l.msg === "vector index built" && l.dim === 6);
      try {
        // Ready while the build waits: the start does not wait for it.
        await until("/readyz 200", async () => (await fetch(`http://127.0.0.1:${port}/readyz`).then((r) => r.status, () => 0)) === 200, 45_000);
        expect(built()).toBe(false);
        await release();
        await until('"vector index built"', built, 30_000);
      } finally {
        child.kill();
        await release();
      }
      expect(lines).toContainEqual(expect.objectContaining({ level: 40, dim: 6, msg: expect.stringContaining("is invalid or missing") }));
      expect(await indexOf(6)).toMatchObject(hnsw(6));
    });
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
  describe("source descriptions", () => {
    let tenantId: string;
    const src: Record<"services" | "offices" | "news", string> = { services: "", offices: "", news: "" };
    /** A stand-in for an embeddings model: one dimension per kind of question, counted by words. */
    const KINDS = [
      ["orari", "apertura", "aperto", "apre", "chiude", "quando"],
      ["servizio", "richiedere", "richiede", "pagare", "paga", "pagamento", "certificato", "domanda", "online"],
      ["notizie", "avviso", "comunicato"],
      ["ufficio", "tributi"],
    ];
    const kinds = (text: string) => {
      const words = text.toLowerCase().split(/[^\p{L}]+/u);
      return [...KINDS.map((k) => words.filter((w) => k.includes(w)).length), 0.1];
    };
    const topics: EmbeddingModel = { id: "topics", model: "topics-5", embed: async (texts) => texts.map(kinds) };
    const search = async (query: string, o: { embeddings?: EmbeddingModel | null; limit?: number } = {}) =>
      (await retrieve(sql, { embeddings: o.embeddings === undefined ? topics : o.embeddings }, log, {
        tenantId, sourceIds: Object.values(src), access: ["public"], query, limit: o.limit ?? 6,
      })).map((p) => (p.heading ? `${p.title} › ${p.heading}` : p.title));
    const describeSources = async (d: Partial<Record<keyof typeof src, string | null>>) => {
      for (const k of Object.keys(src) as (keyof typeof src)[]) await sql`UPDATE knowledge_sources SET description = ${d[k] ?? null} WHERE id = ${src[k]}`;
      await embedSourceDescriptions({ sql, log, embeddings: topics });
    };
    const SERVICES = "Servizi online: come richiedere certificati, permessi e contributi, e pagare tasse e tributi.";
    const OFFICES = "Uffici comunali: orari di apertura, indirizzi, telefoni ed e-mail di ogni ufficio.";
    const HOURS = "Quando è aperto l'ufficio tributi?";

    beforeAll(async () => {
      tenantId = await createTenant(sql, "Descrizioni");
      for (const k of Object.keys(src) as (keyof typeof src)[]) {
        src[k] = (await createSource(sql, tenantId, { name: k, type: "manual", url: null, access: ["public"], maxPages: 100 })).id;
      }
      const put = (source: string, key: string, title: string, content: string) =>
        upsertDocument({ sql, log, embeddings: topics, allowPrivate: true }, { id: source, tenant_id: tenantId, access: ["public"] }, { externalId: key, title, url: null, content });
      // Many services name the office that runs them: their words match questions about the office.
      const services: [string, string][] = [
        ["Pagare la TARI", "Il servizio si richiede online. Per la TARI risponde l'ufficio tributi, aperto per domande sul pagamento."],
        ["Rimborso dei tributi", "Il rimborso dei tributi si richiede online all'ufficio tributi, aperto anche per la domanda su carta."],
        ["Rateizzare i tributi", "La rateizzazione dei tributi si richiede online; l'ufficio tributi, quando è aperto, valuta la domanda."],
        ["Pagare l'IMU", "Il servizio permette di pagare l'IMU online; per domande c'è l'ufficio tributi."],
        ["Certificato di residenza", "Il certificato si richiede online con SPID; il servizio è gratuito."],
        ["Contributo affitto", "La domanda per il contributo si presenta online; il pagamento arriva in un mese."],
      ];
      for (const [i, [title, content]] of services.entries()) await put(src.services, `s${i}`, title, content);
      await put(src.offices, "tributi", "Ufficio tributi", "## Orari di apertura\nLunedì e giovedì dalle 9 alle 12.\n\n## Contatti\nTelefono 035 1234567, e-mail info@example.org.");
      await put(src.offices, "anagrafe", "Ufficio anagrafe", "## Orari di apertura\nDal lunedì al venerdì dalle 8.30 alle 12.30.\n\n## Contatti\nTelefono 035 7654321.");
      await put(src.news, "n1", "Avviso: nuovo sportello", "Comunicato: da lunedì apre lo sportello per le domande di contributo.");
      // Searched through the index, as on a real database (the order of an HNSW search can differ from an exact one).
      await ensureVectorIndex(sql, KINDS.length + 1, { log, wait: true });
    });

    it("leaves the search as it was until two sources have a description", async () => {
      await describeSources({});
      const before = await search(HOURS);
      const byWords = await search(HOURS, { embeddings: null });
      // The services that name the office come first: what descriptions are for.
      expect(before[0]).toBe("Rateizzare i tributi › Rateizzare i tributi");
      await describeSources({ offices: OFFICES });
      expect(await search(HOURS)).toEqual(before);
      expect(await search(HOURS, { embeddings: null })).toEqual(byWords);
    });

    it("moves up the passages of the source the question is about, and nothing else", async () => {
      await describeSources({});
      const found = await search(HOURS, { limit: 24 });
      const best = (await search(HOURS))[0]!;
      const pay = (await search("Come si paga l'IMU online?"))[0];
      await describeSources({ services: SERVICES, offices: OFFICES });
      const lifted = await search(HOURS);
      // At most two passages move up: the offices' hours, not their contacts.
      expect(lifted.slice(0, 2)).toEqual(["Ufficio tributi › Orari di apertura", "Ufficio anagrafe › Orari di apertura"]);
      expect(lifted.indexOf("Ufficio tributi › Contatti")).toBeGreaterThan(2);
      // Only passages the search found; its best match stays among the first three.
      expect(lifted.every((t) => found.includes(t))).toBe(true);
      expect(lifted.indexOf(best)).toBeGreaterThan(0);
      expect(lifted.indexOf(best)).toBeLessThanOrEqual(2);
      // A question about a service keeps its best match.
      expect((await search("Come si paga l'IMU online?"))[0]).toBe(pay);
    });

    it("leaves a question alone when a source without a description leads the search", async () => {
      // Both are closest to the offices' description. The news lead the first search; in the second they
      // come before the offices in the vector search, though not in the keyword search.
      const questions = ["Comunicato e avviso: quando apre lo sportello?", "Notizie sui tributi dell'ufficio"];
      await describeSources({});
      const before = await Promise.all(questions.map((q) => search(q)));
      await describeSources({ services: SERVICES, offices: OFFICES });
      const after = await Promise.all(questions.map((q) => search(q)));
      expect(after).toEqual(before);
    });

    it("compares a description's vector only while it holds the description's text, from the search's model", async () => {
      await describeSources({ services: SERVICES, offices: OFFICES });
      const p = { tenantId, sourceIds: Object.values(src), access: ["public"], query: HOURS };
      const similarity = async (model = topics.model) =>
        Object.fromEntries((await describedSources(sql, log, p, topics.embed([HOURS]).then((v) => v[0]!), model)).map((d) => [d.id, d.similarity]));
      const fresh = await similarity();
      expect(Object.keys(fresh).sort()).toEqual([src.services, src.offices].sort());
      expect(fresh[src.offices]).toBeGreaterThan(fresh[src.services]!);
      expect(Object.values(await similarity("another-model"))).toEqual([null, null]);
      // Changed text: no vector until it is embedded again (on save, or by the backfill).
      await sql`UPDATE knowledge_sources SET description = ${OFFICES + " Al piano terra."} WHERE id = ${src.offices}`;
      expect((await similarity())[src.offices]).toBeNull();
      expect(await embedSourceDescriptions({ sql, log, embeddings: topics })).toBe(1);
      expect((await similarity())[src.offices]).not.toBeNull();
      // Another embeddings model: every description is embedded again.
      const other = { ...topics, model: "topics-5b" };
      expect(await embedSourceDescriptions({ sql, log, embeddings: other })).toBe(2);
      expect(await embedSourceDescriptions({ sql, log, embeddings: other })).toBe(0);
      const rows = await sql<{ model: string; dim: number }[]>`SELECT embedding_model AS model, embedding_dim AS dim FROM source_description_embeddings WHERE source_id = ANY(${[src.services, src.offices]})`;
      expect(rows).toEqual([{ model: "topics-5b", dim: 5 }, { model: "topics-5b", dim: 5 }]);
    });

    it("widens the reranker's window by the passages it moved up", async () => {
      // More passages than the reranker gets.
      const ingest = { sql, log, embeddings: topics, allowPrivate: true };
      for (let i = 1; i <= 24; i++) {
        await upsertDocument(ingest, { id: src.services, tenant_id: tenantId, access: ["public"] }, { externalId: `extra${i}`, title: `Servizio ${i}`, url: null, content: `Il servizio numero ${i} si richiede online.` });
      }
      const sent: number[] = [];
      // Reverses what it gets, so a passage past the window would show up twice.
      const reranker = { id: "r", model: "r", rerank: async (_q: string, docs: string[]) => (sent.push(docs.length), docs.map((_, i) => docs.length - 1 - i)) };
      const run = async () => {
        const out = await retrieve(sql, { embeddings: topics, reranker }, log, { tenantId, sourceIds: Object.values(src), access: ["public"], query: HOURS, limit: 40 });
        expect(new Set(out.map((x) => `${x.documentId} ${x.heading} ${x.content}`)).size).toBe(out.length);
      };
      try {
        await describeSources({});
        await run();
        await describeSources({ services: SERVICES, offices: OFFICES });
        await run();
        expect(sent).toEqual([20, 22]);
      } finally {
        await sql`DELETE FROM documents WHERE source_id = ${src.services} AND external_id LIKE 'extra%'`;
      }
    });
  });

  describe("passages that match a question equally", () => {
    let tenantId: string;
    let source: string;
    /** Words of their own for each passage, so none is a copy of another: letters only, as the keyword search reads them. */
    const own = (i: number) => ["lo", "ra", "ne"].map((end) => `${"abcdefghij"[i % 10]}${"klmnopqrst"[Math.floor(i / 10)]}${end}`).join(" ");
    /**
     * Three pages of two passages each, all with the same keyword rank and the same distance to the question. Their ids
     * are drawn in another order than their pages' addresses (in byte order «M» comes before «a», in most collations
     * after it) and their places in the page, and they are stored in yet another order.
     */
    const PAGES = [
      { doc: "doc_tie_1", url: "https://comune.example/z-uffici", chunks: ["chk_tie_6", "chk_tie_1"] },
      { doc: "doc_tie_2", url: "https://comune.example/a-anagrafe", chunks: ["chk_tie_5", "chk_tie_3"] },
      { doc: "doc_tie_3", url: "https://comune.example/M-tributi", chunks: ["chk_tie_4", "chk_tie_2"] },
    ];
    const expected = ["chk_tie_4", "chk_tie_2", "chk_tie_5", "chk_tie_3", "chk_tie_6", "chk_tie_1"];
    const stored = ["chk_tie_3", "chk_tie_6", "chk_tie_1", "chk_tie_4", "chk_tie_2", "chk_tie_5"];
    const ask = async (db: Sql, models: SearchModels, query: string, limit?: number) =>
      (await retrieve(db, models, log, { tenantId, sourceIds: [source], access: ["public"], query, ...(limit ? { limit } : {}) })).map((p) => p.chunkId!);

    beforeAll(async () => {
      tenantId = await createTenant(sql, "Pari merito");
      source = (await createSource(sql, tenantId, { name: "Uffici", type: "manual", url: null, access: ["public"], maxPages: 100 })).id;
      await sql`
        INSERT INTO documents (id, tenant_id, source_id, external_id, title, url, content_hash)
        SELECT d, ${tenantId}, ${source}, u, 'Sportello unico', u, d FROM unnest(${PAGES.map((p) => p.doc)}::text[], ${PAGES.map((p) => p.url)}::text[]) AS x(d, u)
        ORDER BY d DESC`;
      const rows = stored.map((c, i) => {
        const page = PAGES.find((p) => p.chunks.includes(c))!;
        return { c, d: page.doc, ord: page.chunks.indexOf(c), text: `Sportello ${own(i)}.` };
      });
      await sql`
        INSERT INTO chunks (id, tenant_id, source_id, document_id, ord, heading, content, search_text, access, embedding, embedding_model, embedding_dim)
        SELECT c, ${tenantId}, ${source}, d, o, NULL, x, s, ${["public"]}, ${`[${query.join(",")}]`}::vector, 'fake-16', ${DIM}
        FROM unnest(${rows.map((r) => r.c)}::text[], ${rows.map((r) => r.d)}::text[], ${rows.map((r) => r.ord)}::int[], ${rows.map((r) => r.text)}::text[],
          ${rows.map((r) => toSearchText(r.text))}::text[]) WITH ORDINALITY AS u(c, d, o, x, s, n) ORDER BY n`;
    });

    it("lists them by their page's address, then by their place in it, whichever search and plan", async () => {
      for (const db of [sql, indexed]) {
        // Keywords only, vectors only (no word of the question in them), both.
        expect(await ask(db, { embeddings: null }, "sportello")).toEqual(expected);
        expect(await ask(db, { embeddings }, "zzqxv")).toEqual(expected);
        expect(await ask(db, { embeddings }, "sportello")).toEqual(expected);
      }
    });

    it("lets the same passages in where the keyword search stops, however their ids were drawn", async () => {
      // More pages that match equally than the keyword search reads (24): their ids in the reverse order of their
      // addresses, stored in neither.
      const n = 30;
      const pages = Array.from({ length: n }, (_, i) => ({ doc: `doc_cut_${n - 1 - i}`, chunk: `chk_cut_${n - 1 - i}`, url: `https://comune.example/servizio-${String(i).padStart(2, "0")}` }));
      const order = pages.map((_, i) => (i * 7) % n);
      await sql`
        INSERT INTO documents (id, tenant_id, source_id, external_id, title, url, content_hash)
        SELECT d, ${tenantId}, ${source}, u, 'Modulo', u, d
        FROM unnest(${order.map((i) => pages[i]!.doc)}::text[], ${order.map((i) => pages[i]!.url)}::text[]) WITH ORDINALITY AS x(d, u, k) ORDER BY k`;
      const texts = order.map((i) => `Modulo ${own(i + 10)}.`);
      await sql`
        INSERT INTO chunks (id, tenant_id, source_id, document_id, ord, heading, content, search_text, access)
        SELECT c, ${tenantId}, ${source}, d, 0, NULL, x, s, ${["public"]}
        FROM unnest(${order.map((i) => pages[i]!.chunk)}::text[], ${order.map((i) => pages[i]!.doc)}::text[], ${texts}::text[], ${texts.map((t) => toSearchText(t))}::text[])
          WITH ORDINALITY AS u(c, d, x, s, k) ORDER BY k`;
      for (const db of [sql, indexed]) expect(await ask(db, { embeddings: null }, "modulo", n)).toEqual(pages.slice(0, 24).map((p) => p.chunk));
    });

    it("adds the newest documents of the same day by their address", async () => {
      // More items of one day than a question about the latest adds: their ids in another order than their addresses
      // (in byte order «N» comes before «a», in most collations after it).
      const news = Array.from({ length: 8 }, (_, i) => ({ doc: `doc_news_${i}`, url: `https://comune.example/${i % 2 ? "Notizia" : "avviso"}-${i}` }));
      const stored = [3, 0, 6, 1, 7, 4, 2, 5].map((i) => news[i]!);
      await sql`
        INSERT INTO documents (id, tenant_id, source_id, external_id, title, url, content_hash, published_at)
        SELECT d, ${tenantId}, ${source}, u, 'Avviso', u, d, '2026-01-15'
        FROM unnest(${stored.map((x) => x.doc)}::text[], ${stored.map((x) => x.url)}::text[]) WITH ORDINALITY AS x(d, u, k) ORDER BY k`;
      await sql`
        INSERT INTO chunks (id, tenant_id, source_id, document_id, ord, heading, content, search_text, access)
        SELECT 'chk' || substr(d, 4), ${tenantId}, ${source}, d, 0, NULL, 'Avviso.', 'avviso', ${["public"]}
        FROM unnest(${stored.map((x) => x.doc)}::text[]) WITH ORDINALITY AS u(d, k) ORDER BY k`;
      for (const db of [sql, indexed]) {
        const found = await retrieve(db, { embeddings: null }, log, { tenantId, sourceIds: [source], access: ["public"], query: "Quali sono le ultime notizie?" });
        expect(found.map((p) => p.documentId)).toEqual(["doc_news_1", "doc_news_3", "doc_news_5", "doc_news_7", "doc_news_0", "doc_news_2"]);
      }
    });

    it("goes by the page's key in its source, not by its address", async () => {
      // Pushed documents whose keys go in the other order than their addresses, and their ids in neither.
      const docs = [
        { doc: "doc_key_b", key: "pratica-1", url: "https://comune.example/zz-pratica", chunk: "chk_key_2" },
        { doc: "doc_key_a", key: "pratica-2", url: "https://comune.example/aa-pratica", chunk: "chk_key_1" },
      ];
      await sql`
        INSERT INTO documents (id, tenant_id, source_id, external_id, title, url, content_hash, published_at)
        SELECT d, ${tenantId}, ${source}, k, 'Pratica', u, d, '2026-02-01'
        FROM unnest(${docs.map((x) => x.doc)}::text[], ${docs.map((x) => x.key)}::text[], ${docs.map((x) => x.url)}::text[]) AS x(d, k, u)`;
      const texts = docs.map((_, i) => `Ufficio ${own(i + 50)}.`);
      await sql`
        INSERT INTO chunks (id, tenant_id, source_id, document_id, ord, heading, content, search_text, access)
        SELECT c, ${tenantId}, ${source}, d, 0, NULL, x, s, ${["public"]}
        FROM unnest(${docs.map((x) => x.chunk)}::text[], ${docs.map((x) => x.doc)}::text[], ${texts}::text[], ${texts.map((t) => toSearchText(t))}::text[]) AS u(c, d, x, s)`;
      for (const db of [sql, indexed]) {
        expect(await ask(db, { embeddings: null }, "ufficio")).toEqual(["chk_key_2", "chk_key_1"]);
        // The newest documents of one day, as a question about the latest adds them.
        const found = await retrieve(db, { embeddings: null }, log, { tenantId, sourceIds: [source], access: ["public"], query: "Quali sono le ultime notizie?" });
        expect(found.slice(0, 2).map((p) => p.documentId)).toEqual(["doc_key_b", "doc_key_a"]);
      }
    });

    it("keeps one order between copies of a page in two sources, whose passages get new ids at every sync", async () => {
      const [first, second] = [
        (await createSource(sql, tenantId, { name: "Sito", type: "manual", url: null, access: ["public"], maxPages: 100 })).id,
        (await createSource(sql, tenantId, { name: "Sito (copia)", type: "manual", url: null, access: ["public"], maxPages: 100 })).id,
      ].sort((a, b) => (a < b ? -1 : 1));
      const text = "Lo sportello unico per le attività produttive riceve il lunedì e il giovedì dalle nove alle dodici.";
      const url = "https://comune.example/sportello-attivita";
      // The copy in the first source by source id has the later document and chunk ids.
      const copies = [
        { source: first!, doc: "doc_copy_2", chunk: "chk_copy_2" },
        { source: second!, doc: "doc_copy_1", chunk: "chk_copy_1" },
      ];
      await sql`
        INSERT INTO documents (id, tenant_id, source_id, external_id, title, url, content_hash, published_at)
        SELECT d, ${tenantId}, s, ${url}, 'Sportello', ${url}, d, '2026-03-01' FROM unnest(${copies.map((x) => x.doc)}::text[], ${copies.map((x) => x.source)}::text[]) AS x(d, s)`;
      await sql`
        INSERT INTO chunks (id, tenant_id, source_id, document_id, ord, heading, content, search_text, access, embedding, embedding_model, embedding_dim)
        SELECT c, ${tenantId}, s, d, 0, NULL, ${text}, ${toSearchText(text)}, ${["public"]}, ${`[${query.join(",")}]`}::vector, 'fake-16', ${DIM}
        FROM unnest(${copies.map((x) => x.chunk)}::text[], ${copies.map((x) => x.doc)}::text[], ${copies.map((x) => x.source)}::text[]) AS u(c, d, s)`;
      const both = async (db: Sql, models: SearchModels, q: string) =>
        (await retrieve(db, models, log, { tenantId, sourceIds: [first!, second!], access: ["public"], query: q })).flatMap((p) => [p.chunkId!, ...(p.copies ?? []).map((c) => c.chunkId!)]);
      for (const db of [sql, indexed]) {
        expect(await both(db, { embeddings: null }, "sportello")).toEqual(["chk_copy_2", "chk_copy_1"]);
        expect(await both(db, { embeddings }, "zzqxv")).toEqual(["chk_copy_2", "chk_copy_1"]);
        expect(await both(db, { embeddings }, "sportello")).toEqual(["chk_copy_2", "chk_copy_1"]);
        // As the newest documents a question about the latest adds.
        expect(await both(db, { embeddings: null }, "Quali sono le ultime notizie?")).toEqual(["chk_copy_2", "chk_copy_1"]);
      }
      // Different pages of the two sources that rank the same go by their address first: the source only orders copies.
      const pages = [
        { source: first!, doc: "doc_proto_1", chunk: "chk_proto_1", url: "https://comune.example/b-protocollo" },
        { source: second!, doc: "doc_proto_2", chunk: "chk_proto_2", url: "https://comune.example/a-protocollo" },
      ];
      await sql`
        INSERT INTO documents (id, tenant_id, source_id, external_id, title, url, content_hash, published_at)
        SELECT d, ${tenantId}, s, u, 'Protocollo', u, d, '2026-03-01'
        FROM unnest(${pages.map((x) => x.doc)}::text[], ${pages.map((x) => x.source)}::text[], ${pages.map((x) => x.url)}::text[]) AS x(d, s, u)`;
      const texts = pages.map((_, i) => `Protocollo ${own(i + 60)}.`);
      await sql`
        INSERT INTO chunks (id, tenant_id, source_id, document_id, ord, heading, content, search_text, access, embedding, embedding_model, embedding_dim)
        SELECT c, ${tenantId}, s, d, 0, NULL, x, t, ${["public"]}, ${`[${query.join(",")}]`}::vector, 'fake-16', ${DIM}
        FROM unnest(${pages.map((x) => x.chunk)}::text[], ${pages.map((x) => x.doc)}::text[], ${pages.map((x) => x.source)}::text[], ${texts}::text[],
          ${texts.map((t) => toSearchText(t))}::text[]) AS u(c, d, s, x, t)`;
      for (const db of [sql, indexed]) {
        expect(await both(db, { embeddings: null }, "protocollo")).toEqual(["chk_proto_2", "chk_proto_1"]);
        expect(await both(db, { embeddings }, "zzqxv")).toEqual(["chk_proto_2", "chk_proto_1", "chk_copy_2", "chk_copy_1"]);
        expect(await both(db, { embeddings: null }, "Quali sono le ultime notizie?")).toEqual(["chk_proto_2", "chk_proto_1", "chk_copy_2", "chk_copy_1"]);
      }
    });
  });

  describe("a follow-up search in the same answer", () => {
    let tenantId: string;
    let source: string;
    /** One service page in four sections, all about the same thing: a search gives two of them (the limit per document). */
    const SECTIONS = ["Requisiti", "Documenti necessari", "Costi", "Tempi di rilascio"];
    const chunk = (i: number) => `chk_cie_${i}`;
    const all = SECTIONS.map((_, i) => chunk(i));
    const ask = async (query: string, models: SearchModels, exclude?: string[]) =>
      (await retrieve(sql, models, log, { tenantId, sourceIds: [source], access: ["public"], query, ...(exclude ? { exclude } : {}) })).map((p) => p.chunkId!);
    const KEYWORDS = "carta d'identità elettronica";

    beforeAll(async () => {
      tenantId = await createTenant(sql, "Comune di Prova");
      source = (await createSource(sql, tenantId, { name: "Servizi", type: "manual", url: null, access: ["public"], maxPages: 100 })).id;
      await sql`
        INSERT INTO documents (id, tenant_id, source_id, external_id, title, url, content_hash, published_at)
        VALUES ('doc_cie', ${tenantId}, ${source}, 'cie', 'Carta d''identità elettronica', NULL, 'cie', '2026-01-15')`;
      const texts = SECTIONS.map((h, i) => `${h} per la carta d'identità elettronica: sezione ${i + 1} della pagina.`);
      await sql`
        INSERT INTO chunks (id, tenant_id, source_id, document_id, ord, heading, content, search_text, access, embedding, embedding_model, embedding_dim)
        SELECT c, ${tenantId}, ${source}, 'doc_cie', o, h, x, s, ${["public"]}, ${`[${query.join(",")}]`}::vector, 'fake-16', ${DIM}
        FROM unnest(${all}::text[], ${SECTIONS.map((_, i) => i)}::int[], ${SECTIONS}::text[], ${texts}::text[], ${texts.map((x) => toSearchText(`Carta d'identità elettronica ${x}`))}::text[]) AS u(c, o, h, x, s)`;
    });

    it("gives the page's other sections when the first ones are left out (keywords)", async () => {
      const first = await ask(KEYWORDS, { embeddings: null });
      expect(first).toHaveLength(2);
      const next = await ask(KEYWORDS, { embeddings: null }, first);
      expect([...first, ...next].sort()).toEqual(all);
      expect(await ask(KEYWORDS, { embeddings: null }, all)).toEqual([]);
      // A missing id in the list leaves out nothing more (in SQL, `<> ALL` with a null in the list matches no row).
      expect((await ask(KEYWORDS, { embeddings: null }, [...first, null as unknown as string, ""])).sort()).toEqual([...next].sort());
    });

    it("gives the page's other sections when the first ones are left out (vectors)", async () => {
      // A question with no word in the page: only the vector search finds it.
      const first = await ask("zzqxv", { embeddings });
      expect(first).toHaveLength(2);
      const next = await ask("zzqxv", { embeddings }, first);
      expect([...first, ...next].sort()).toEqual(all);
    });

    it("gives a newest document's next section when its first one is left out", async () => {
      const latest = "Quali sono le ultime notizie?";
      expect(await ask(latest, { embeddings: null })).toEqual([chunk(0)]);
      expect(await ask(latest, { embeddings: null }, [chunk(0)])).toEqual([chunk(1)]);
    });
  });
});

describe("shared memory errors", () => {
  const segment = 'could not resize shared memory segment "/PostgreSQL.3232085780" to 63999392 bytes: No space left on device';
  it("are told by the SQLSTATE and the message together", () => {
    expect(isSharedMemoryError({ code: "53100", message: segment })).toBe(true);
    expect(isSharedMemoryError({ code: "53200", message: 'could not resize shared memory segment "/PostgreSQL.1" to 1048576 bytes: Cannot allocate memory' })).toBe(true);
    // A full data disk: building with one process would fail the same way.
    expect(isSharedMemoryError({ code: "53100", message: 'could not extend file "base/16384/16402": No space left on device' })).toBe(false);
    // The words alone, under another code.
    expect(isSharedMemoryError({ code: "XX000", message: segment })).toBe(false);
    expect(isSharedMemoryError(new Error(segment))).toBe(false);
    expect(isSharedMemoryError(null)).toBe(false);
    expect(isSharedMemoryError(undefined)).toBe(false);
  });

  it("are told in any language by where Postgres raised them", () => {
    // lc_messages = 'it_IT': the message is Italian; the file and the function are not translated.
    const italian = 'non è stato possibile ridimensionare il segmento di memoria condivisa "/PostgreSQL.3232085780" a 63999392 byte: Spazio esaurito sul device';
    expect(isSharedMemoryError({ code: "53100", message: italian, file: "dsm_impl.c", routine: "dsm_impl_posix" })).toBe(true);
    expect(isSharedMemoryError({ code: "53100", message: italian, routine: "dsm_impl_posix_resize" })).toBe(true);
    // A full data disk, in Italian, raised elsewhere.
    expect(isSharedMemoryError({ code: "53100", message: 'impossibile estendere il file "base/16384/16402": Spazio esaurito sul device', file: "md.c", routine: "mdextend" })).toBe(false);
    expect(isSharedMemoryError({ code: "XX000", message: italian, file: "dsm_impl.c", routine: "dsm_impl_posix" })).toBe(false);
  });

  it("say how much shared memory the database needs", () => {
    expect(sharedMemoryAdvice({ code: "53100", message: segment })).toBe(
      "To fix it, give the database more shared memory (/dev/shm) than the 62 MB this build asked for: shm_size on the database service in Docker Compose, --shm-size with docker run, a memory emptyDir on /dev/shm in Kubernetes",
    );
    // Without the size (a message in another language): the setting that decides it.
    expect(sharedMemoryAdvice({ code: "53100", message: "segmento di memoria condivisa", file: "dsm_impl.c" })).toContain("than its maintenance_work_mem setting:");
  });
});
