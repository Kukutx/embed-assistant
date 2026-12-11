import { randomUUID } from "node:crypto";
import { emitWebhook } from "../webhooks/webhooks.js";
import type { Logger } from "pino";
import type { Sql } from "../db/pool.js";
import { dueSources, feedSettingsOf, getSource, isPushedSource, queueSourceSync, setSourceStatus, type SourceRow } from "../db/store.js";
import { isLastAttempt, type JobRow } from "./jobs.js";
import { apiScopeKey, isListSource, isLlmsTxt, listBaseline, listedBy, type ApiSyncState, type ListBaseline, type RefusedList } from "./apiSyncState.js";
import type { SourceSyncNote } from "@m-ai-a/protocol";
import { recordAudit } from "../lib/audit.js";
import { sha256Hex } from "../lib/crypto.js";
import { newId } from "../lib/ids.js";
import type { EmbeddingModel } from "../models/types.js";
import { CHUNKER_VERSION, chunkText } from "./chunk.js";
import { extractDocument, parseLlmsTxt, UnsupportedDocumentError } from "./extract.js";
import { crawl, crawlScope, fetchRobots, inScope, normalizeUrl, RobotsUnreachable, robotsAllows } from "./crawl.js";
import { API_READER_VERSION, bodyFieldsLabel, openHeaders, syncApi, type ApiPageRecord } from "./connectors/jsonApi.js";
import { HTML_LIMITS_TEXT, parseSitemap } from "./html.js";
import { blockedBy, conditionalHeaders, safeFetch } from "./safeFetch.js";
import { privateNetworkMessage } from "../lib/outbound.js";
import { sourceChanged, sourceSuggests } from "../suggestions/queue.js";
import { dropStaleItems, FEED_MAX_ITEMS, feedChanged, feedItems, readFeed, shownPrint, skippedNote, storeFeedItems, touchFeedItems } from "../suggestions/feed.js";
import { toSearchText, withoutLinkTargets } from "./tokenize.js";

export interface IngestDeps {
  sql: Sql;
  log: Logger;
  embeddings: EmbeddingModel | null;
  allowPrivate: boolean;
  /** Decrypts the request headers of api sources. */
  secretsKey?: Buffer;
  /** Pause between the requests of an api source sync (ms). */
  apiPageDelayMs?: number;
}

export interface DocumentPayload {
  externalId: string;
  title: string;
  url: string | null;
  content: string;
  /** Dates the document declares (ISO 8601 date or date-time), shown to the model with its passages. */
  published?: string | null | undefined;
  modified?: string | null | undefined;
}

const MAX_HNSW_DIM = 2000;
const CRAWL_ACCEPT = "text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9,application/pdf;q=0.8,*/*;q=0.5";
const indexedDims = new Set<number>();

/**
 * Insert or replace one document and its chunks. Unchanged content (same hash)
 * is a no-op, so re-crawls are cheap. Returns the document id.
 */
/**
 * Runs first inside a write transaction. A sync passes one that fails unless it still holds its
 * source's lease, and that holds the lease row until commit, so no other sync takes over mid-write.
 */
export type WriteFence = (tx: import("postgres").TransactionSql<{}>) => Promise<void>;
type Tx = Sql | import("postgres").TransactionSql<{}>;

/** What a document's content hash covers (dates are not part of it), and the chunker: a new one chunks every document again. */
export const documentHash = (doc: Pick<DocumentPayload, "title" | "url" | "content">) =>
  sha256Hex(`${CHUNKER_VERSION}\n${doc.title}\n${doc.url ?? ""}\n${doc.content}`);

/** A document's chunks and their vectors, computed before a transaction that writes many: embedding calls take time. */
export interface PreparedDocument {
  hash: string;
  model: string | null;
  chunks: ReturnType<typeof chunkText>;
  /** By chunk; a chunk without one is embedded by the backfill. */
  vectors: (number[] | undefined)[] | null;
}

/** What a chunk's vector is made from: its heading path and text, without link addresses (they would skew it). */
const embeddedText = (heading: string | null, title: string, content: string) => withoutLinkTargets(`${heading ?? title}\n${content}`);

/**
 * The chunks' vectors. `known` holds vectors already made by the current model, by the text they were made from:
 * those chunks are not embedded again.
 */
async function embedChunks(
  deps: Pick<IngestDeps, "embeddings" | "log">,
  doc: Pick<DocumentPayload, "externalId" | "title">,
  chunks: ReturnType<typeof chunkText>,
  known: Map<string, number[]> = new Map(),
): Promise<(number[] | undefined)[] | null> {
  if (!deps.embeddings || !chunks.length) return null;
  const texts = chunks.map((c) => embeddedText(c.heading, doc.title, c.content));
  const missing = texts.filter((t) => !known.has(t));
  const vectors = new Map(known);
  try {
    const made = missing.length ? await deps.embeddings.embed(missing) : [];
    missing.forEach((t, i) => made[i] && vectors.set(t, made[i]));
    // New vectors of another size under the same model name (the model behind the name changed): the stored ones
    // cannot be mixed in, so their chunks are embedded too.
    const size = made.find(Boolean)?.length;
    const fresh = new Set(missing);
    const other = size ? texts.filter((t) => !fresh.has(t) && vectors.get(t)?.length !== size) : [];
    if (other.length) {
      for (const t of other) vectors.delete(t);
      const again = await deps.embeddings.embed(other);
      other.forEach((t, i) => again[i] && vectors.set(t, again[i]));
    }
  } catch (err) {
    // Keyword search still works; log and continue rather than failing the document.
    deps.log.warn({ err, doc: doc.externalId }, "embedding failed; storing chunks without new vectors");
  }
  return texts.map((t) => vectors.get(t));
}

/**
 * The vectors of a document's chunks made by `model`, by the text they were made from (see embedChunks). A chunk with
 * link addresses is left out: its vector may have been made with them (before 1.0.46), so it is embedded again.
 */
async function storedVectors(sql: Tx, documentId: string, model: string): Promise<Map<string, number[]>> {
  const rows = await sql<{ heading: string | null; title: string; content: string; embedding: string }[]>`
    SELECT c.heading, d.title, c.content, c.embedding::text AS embedding
    FROM chunks c JOIN documents d ON d.id = c.document_id
    WHERE c.document_id = ${documentId} AND c.embedding_model = ${model} AND c.embedding IS NOT NULL`;
  const vectors = new Map<string, number[]>();
  for (const r of rows) {
    const text = embeddedText(r.heading, r.title, r.content);
    if (text === `${r.heading ?? r.title}\n${r.content}`) vectors.set(text, JSON.parse(r.embedding) as number[]);
  }
  return vectors;
}

/** Chunks and vectors for upsertDocument, outside any transaction. */
export async function prepareDocument(deps: Pick<IngestDeps, "embeddings" | "log">, doc: Pick<DocumentPayload, "externalId" | "title" | "url" | "content">): Promise<PreparedDocument> {
  const chunks = chunkText(doc.content, doc.title);
  return { hash: documentHash(doc), model: deps.embeddings?.model ?? null, chunks, vectors: await embedChunks(deps, doc, chunks) };
}

/** Which of `hashes` a document of the source already has, with chunks that need no new embedding (prepareDocument can skip them). */
export async function currentDocumentHashes(deps: Pick<IngestDeps, "sql" | "embeddings">, source: Pick<SourceRow, "id" | "tenant_id">, hashes: string[]): Promise<Set<string>> {
  const model = deps.embeddings?.model ?? null;
  const rows = await deps.sql<{ content_hash: string }[]>`
    SELECT d.content_hash FROM documents d
    WHERE d.tenant_id = ${source.tenant_id} AND d.source_id = ${source.id} AND d.content_hash = ANY(${hashes})
      AND NOT (${model}::text IS NOT NULL AND EXISTS (
        SELECT 1 FROM chunks c WHERE c.document_id = d.id AND c.embedding_model IS DISTINCT FROM ${model}::text))`;
  return new Set(rows.map((r) => r.content_hash));
}

export async function upsertDocument(
  deps: IngestDeps,
  source: Pick<SourceRow, "id" | "tenant_id" | "access">,
  doc: DocumentPayload,
  fence?: WriteFence,
  /** Run every read and write in this transaction (the caller holds its locks and commits). */
  within?: import("postgres").TransactionSql<{}>,
  /** Chunks and vectors computed beforehand (prepareDocument), used when they match the content. */
  prepared?: PreparedDocument,
): Promise<{ id: string; changed: boolean; hash: string; vectorDim?: number | null }> {
  const sql: Tx = within ?? deps.sql;
  const inTx = <T>(fn: (tx: import("postgres").TransactionSql<{}>) => Promise<T>): Promise<T> =>
    within ? fn(within) : (deps.sql.begin(fn) as Promise<T>);
  const published = doc.published ?? null;
  const modified = doc.modified ?? null;
  // Dates are not part of the hash: a date-only change updates the row without re-chunking or re-embedding.
  const hash = documentHash(doc);
  const model = deps.embeddings?.model ?? null;
  const existing = await sql<{ id: string; content_hash: string; stale: boolean }[]>`
    SELECT id, content_hash,
      -- With an embedding model, chunks embedded by another model (or none) must be embedded again.
      (${model}::text IS NOT NULL AND EXISTS (
        SELECT 1 FROM chunks c WHERE c.document_id = documents.id AND c.embedding_model IS DISTINCT FROM ${model}::text)) AS stale
    FROM documents WHERE source_id = ${source.id} AND external_id = ${doc.externalId}`;
  if (existing[0]?.content_hash === hash && !existing[0].stale) {
    const id = existing[0].id;
    // Guarded by the hash read above: if another upsert stored new content meanwhile, its dates stay.
    const touch = async (q: Tx) => {
      await q`UPDATE documents SET published_at = ${published}, modified_at = ${modified}, updated_at = now()
        WHERE id = ${id} AND content_hash = ${hash}`;
    };
    if (fence) {
      await inTx(async (tx) => {
        await fence(tx);
        await touch(tx);
      });
    } else {
      await touch(sql);
    }
    return { id, changed: false, hash };
  }

  const ready = prepared && prepared.hash === hash && prepared.model === model ? prepared : null;
  const chunks = ready?.chunks ?? chunkText(doc.content, doc.title);
  // Chunks whose text is the same as before (a new chunker, or a change in one section) keep their vectors.
  const kept = !ready && model && existing[0] ? await storedVectors(sql, existing[0].id, model) : undefined;
  const vectors = ready ? ready.vectors : await embedChunks(deps, doc, chunks, kept);
  // The vector index is built in the background, on a connection of its own. A caller's transaction
  // already holds one pool connection, so with `within` the caller starts it after commit (vectorDim):
  // taking a second connection here could exhaust the pool.
  const vectorDim = vectors?.find(Boolean)?.length ?? null;
  if (!within) await ensureVectorIndex(deps.sql, vectorDim, { log: deps.log });

  return inTx(async (tx) => {
    await fence?.(tx);
    // The source's current access: it may have changed since the caller read the source.
    // FOR SHARE makes a concurrent access change wait for this write, then update these chunks too.
    const [current] = await tx<{ access: string[] }[]>`
      SELECT access FROM knowledge_sources WHERE tenant_id = ${source.tenant_id} AND id = ${source.id} FOR SHARE`;
    const access = current?.access ?? source.access;
    let id = existing[0]?.id;
    if (id) {
      await tx`UPDATE documents SET title = ${doc.title}, url = ${doc.url}, published_at = ${published}, modified_at = ${modified},
        content_hash = ${hash}, updated_at = now() WHERE id = ${id}`;
      await tx`DELETE FROM chunks WHERE document_id = ${id}`;
    } else {
      id = newId("doc");
      await tx`
        INSERT INTO documents (id, tenant_id, source_id, external_id, title, url, published_at, modified_at, content_hash)
        VALUES (${id}, ${source.tenant_id}, ${source.id}, ${doc.externalId}, ${doc.title}, ${doc.url}, ${published}, ${modified}, ${hash})
        ON CONFLICT (source_id, external_id) DO UPDATE SET title = EXCLUDED.title, url = EXCLUDED.url,
          published_at = EXCLUDED.published_at, modified_at = EXCLUDED.modified_at,
          content_hash = EXCLUDED.content_hash, updated_at = now()`;
    }
    const docId = id;
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i]!;
      const vec = vectors?.[i];
      await tx`
        INSERT INTO chunks (id, tenant_id, source_id, document_id, ord, heading, content, search_text, access,
                            embedding, embedding_model, embedding_dim)
        VALUES (${newId("chk")}, ${source.tenant_id}, ${source.id}, ${docId}, ${i}, ${c.heading}, ${c.content},
                ${toSearchText(`${doc.title} ${c.heading ?? ""} ${c.content}`)}, ${access},
                ${vec ? `[${vec.join(",")}]` : null}::vector, ${vec ? deps.embeddings!.model : null}, ${vec ? vec.length : null})`;
    }
    return { id: docId, changed: true, hash, vectorDim };
  });
}

/** Builds in progress in this process, by dimension. */
const indexBuilds = new Map<number, Promise<void>>();
/** Advisory lock key (with the dimension as second key): one build per dimension across processes. */
const VECTOR_INDEX_LOCK = 7243002;
/**
 * Second key, with VECTOR_INDEX_LOCK, of the lock that lets one vector index build run on chunks at a
 * time across processes: two CREATE INDEX CONCURRENTLY on one table deadlock, and Postgres stops one
 * of them, maybe after it dropped its invalid index. No dimension is 0.
 */
const VECTOR_INDEX_TABLE_LOCK = 0;
/** How often a build waiting for another dimension's build looks again. */
const TABLE_LOCK_POLL_MS = 500;
const vectorIndexName = (dim: number) => `chunks_embedding_${dim}`;

/**
 * One partial HNSW index per embedding dimension (models can change without a migration). Built
 * in the background with CREATE INDEX CONCURRENTLY, so writes to chunks go on meanwhile; search
 * works without it, only slower. With `wait`, resolves when the build ends (tests, the CLI).
 */
export function ensureVectorIndex(sql: Sql, dim: number | null | undefined, opts: { log?: Logger; wait?: boolean } = {}): Promise<void> {
  if (!dim || dim > MAX_HNSW_DIM || indexedDims.has(dim)) return Promise.resolve();
  let build = indexBuilds.get(dim);
  if (!build) {
    build = buildVectorIndex(sql, dim, opts.log)
      .then((done) => {
        if (done) indexedDims.add(dim);
      })
      .catch((err: unknown) => {
        // Maybe before it created the index: the overview reads the dimensions of the passages again.
        tenantDims.clear();
        opts.log?.warn({ dim, code: (err as { code?: unknown } | null)?.code, err: (err as Error | null)?.message ?? String(err) }, "creating the vector index failed; will try again");
      })
      .finally(() => indexBuilds.delete(dim));
    indexBuilds.set(dim, build);
  }
  return opts.wait ? build : Promise.resolve();
}

/**
 * Postgres could not get the shared memory that a parallel index build asks for (about
 * maintenance_work_mem, in /dev/shm). A Docker container has 64 MB there unless it sets shm_size.
 * Told by the SQLSTATE (disk full or out of memory) and where Postgres raised it (its dynamic shared
 * memory code, named the same in every language), or, from a server that does not say where, by the
 * English message: a full data disk is not this.
 */
export function isSharedMemoryError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown; file?: unknown; routine?: unknown } | null | undefined;
  if (e?.code !== "53100" && e?.code !== "53200") return false;
  if (e.file === "dsm_impl.c" || (typeof e.routine === "string" && e.routine.startsWith("dsm_impl"))) return true;
  return typeof e.message === "string" && /shared memory segment/i.test(e.message);
}

/**
 * What the database needs, in words for whoever runs it: more shared memory than the build asked
 * for (the size in the English message), else than maintenance_work_mem, which sets that size.
 */
export function sharedMemoryAdvice(err: unknown): string {
  const message = (err as { message?: unknown } | null | undefined)?.message;
  const bytes = typeof message === "string" ? /\bto (\d+) bytes\b/.exec(message)?.[1] : undefined;
  const need = bytes ? `the ${Math.ceil(Number(bytes) / 1024 ** 2)} MB this build asked for` : "its maintenance_work_mem setting";
  return `To fix it, give the database more shared memory (/dev/shm) than ${need}: shm_size on the database service in Docker Compose, --shm-size with docker run, a memory emptyDir on /dev/shm in Kubernetes`;
}

/** Returns false when another process is building it (this one tries again later). */
async function buildVectorIndex(sql: Sql, dim: number, log?: Logger): Promise<boolean> {
  const name = vectorIndexName(dim);
  // CONCURRENTLY cannot run in a transaction: a connection of its own, outside one.
  const conn = await sql.reserve();
  try {
    // The key 1.0.44 takes too: never two builds of one dimension.
    const [lock] = await conn<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(${VECTOR_INDEX_LOCK}::int, ${dim}::int) AS ok`;
    if (!lock?.ok) return false;
    try {
      const valid = async () =>
        (await conn<{ valid: boolean }[]>`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass(${name})`)[0]?.valid ?? null;
      // Built already (by another process, or before a restart): nothing to wait for.
      if (await valid()) return true;
      // Then one build on chunks at a time: wait while another dimension's is running. Asked again and
      // again rather than waited for in one statement, which that build would wait for in turn (a deadlock).
      while (!(await conn<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(${VECTOR_INDEX_LOCK}::int, ${VECTOR_INDEX_TABLE_LOCK}::int) AS ok`)[0]?.ok) {
        await new Promise((r) => setTimeout(r, TABLE_LOCK_POLL_MS));
      }
      try {
        const before = await valid();
        if (before) return true;
        // An interrupted build leaves an INVALID index that is never used: drop it and build again.
        if (before === false) await conn.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
        const create = () =>
          conn.unsafe(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON chunks USING hnsw ((embedding::vector(${dim})) vector_cosine_ops) WHERE embedding_dim = ${dim}`);
        try {
          await create();
        } catch (err) {
          if (!isSharedMemoryError(err)) throw err;
          // Once, without parallel workers: one process builds in its own memory, not in /dev/shm. The failed
          // build left an INVALID index under the name, which IF NOT EXISTS would keep: it goes first.
          log?.warn(
            { dim, code: (err as { code?: string }).code, err: (err as Error).message },
            "the database has too little shared memory (/dev/shm) to build the vector index in parallel: building it again without parallel workers, which is slower. " +
              sharedMemoryAdvice(err),
          );
          await conn.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
          // For this connection only, and back to its default before it returns to the pool.
          await conn`SET max_parallel_maintenance_workers = 0`;
          try {
            await create();
          } finally {
            await conn`RESET max_parallel_maintenance_workers`.catch(() => {});
          }
        }
        log?.info({ dim, index: name }, "vector index built");
        return true;
      } finally {
        await conn`SELECT pg_advisory_unlock(${VECTOR_INDEX_LOCK}::int, ${VECTOR_INDEX_TABLE_LOCK}::int)`.catch(() => {});
      }
    } finally {
      await conn`SELECT pg_advisory_unlock(${VECTOR_INDEX_LOCK}::int, ${dim}::int)`.catch(() => {});
    }
  } finally {
    conn.release();
  }
}

/**
 * The dimensions of each tenant's passages, for the overview: reading them takes a scan of the
 * tenant's passages (no index has the dimension), so they are kept a few minutes. Whether each has
 * its index is asked every time, so an index built elsewhere ends the alert at once.
 */
const tenantDims = new Map<string, { dims: number[]; until: number }>();
const TENANT_DIMS_MS = 5 * 60_000;

/** The dimensions (that can have an index) of the passages, of one tenant or all. */
async function passageDims(sql: Sql, tenant?: string): Promise<number[]> {
  const kept = tenant ? tenantDims.get(tenant) : undefined;
  if (kept && kept.until > Date.now()) return kept.dims;
  const dims = (
    await sql<{ dim: number }[]>`
      SELECT DISTINCT embedding_dim AS dim FROM chunks
      WHERE embedding_dim BETWEEN 1 AND ${MAX_HNSW_DIM} ${tenant ? sql`AND tenant_id = ${tenant}` : sql``}`
  ).map((r) => r.dim);
  if (tenant) tenantDims.set(tenant, { dims, until: Date.now() + TENANT_DIMS_MS });
  return dims;
}

/**
 * Dimensions whose vector index search cannot use: left INVALID by a failed build (interrupted, or
 * out of shared memory), or missing although passages have that dimension (a build that failed
 * before it began). Missing ones only where pgvector has HNSW (0.5 and later): with an older one no
 * index can be built, and the start warns about the version. One being built now, or waiting for
 * another's build, is left out (it holds the lock). With `tenantId`, only those of dimensions that
 * tenant's passages have.
 */
export async function invalidVectorIndexes(sql: Sql, opts: { tenantId?: string } = {}): Promise<number[]> {
  const tenant = opts.tenantId;
  const dims = await passageDims(sql, tenant);
  const rows = await sql<{ dim: number }[]>`
    SELECT x.dim FROM (
      SELECT substring(c.relname FROM '^chunks_embedding_([0-9]{1,9})$')::int AS dim
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE i.indrelid = to_regclass('chunks') AND NOT i.indisvalid AND c.relname ~ '^chunks_embedding_[0-9]{1,9}$'
      UNION
      SELECT d.dim FROM unnest(${dims}::int[]) AS d(dim)
      WHERE to_regclass('chunks_embedding_' || d.dim) IS NULL AND EXISTS (SELECT 1 FROM pg_am WHERE amname = 'hnsw')
    ) x
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_locks l
      WHERE l.locktype = 'advisory' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND l.classid = ${VECTOR_INDEX_LOCK}::int::oid AND l.objid = x.dim::oid AND l.objsubid = 2)
    ${tenant ? sql`AND EXISTS (SELECT 1 FROM chunks c WHERE c.tenant_id = ${tenant} AND c.embedding_dim = x.dim)` : sql``}
    ORDER BY x.dim`;
  return rows.map((r) => r.dim);
}

/**
 * At start-up: builds the vector indexes that are invalid or missing, so an upgrade repairs them
 * where nobody looks at the database. In the background like every build (`wait` for tests and
 * scripts), one dimension after another; each once, and a build that fails again is logged and left
 * to the next start or the next document saved. Returns the dimensions found.
 */
export async function repairVectorIndexes(sql: Sql, opts: { log?: Logger; wait?: boolean } = {}): Promise<number[]> {
  const dims = (await invalidVectorIndexes(sql)).filter((dim) => dim > 0 && dim <= MAX_HNSW_DIM);
  for (const dim of dims) {
    opts.log?.warn({ dim, index: vectorIndexName(dim) }, "the vector index is invalid or missing (an earlier build failed), so search does not use it: building it again");
  }
  const run = (async () => {
    for (const dim of dims) await ensureVectorIndex(sql, dim, { ...opts, wait: true });
  })();
  if (opts.wait) await run;
  return dims;
}

/**
 * Embed chunks that have no vector from the current embedding model: documents
 * added before embeddings were turned on or the model changed (manual and
 * uploaded ones are never re-crawled), and chunks whose embedding failed.
 * Works in batches and stops at the first error, to try again on the next run.
 * Returns how many chunks were embedded.
 */
export async function embedStaleChunks(deps: Pick<IngestDeps, "sql" | "log" | "embeddings">, max = 2000): Promise<number> {
  const { sql, embeddings } = deps;
  if (!embeddings) return 0;
  const batch = 32;
  let done = 0;
  while (done < max) {
    const rows = await sql<{ id: string; heading: string | null; title: string; content: string }[]>`
      SELECT c.id, c.heading, d.title, c.content
      FROM chunks c JOIN documents d ON d.id = c.document_id
      WHERE c.embedding_model IS DISTINCT FROM ${embeddings.model}
      ORDER BY c.id LIMIT ${Math.min(batch, max - done)}`;
    if (!rows.length) break;
    let vectors: number[][];
    try {
      vectors = await embeddings.embed(rows.map((r) => embeddedText(r.heading, r.title, r.content)));
    } catch (err) {
      deps.log.warn({ err, embedded: done }, "embedding backfill paused");
      break;
    }
    await ensureVectorIndex(sql, vectors[0]?.length ?? null, { log: deps.log });
    for (let i = 0; i < rows.length; i++) {
      const vec = vectors[i];
      if (!vec) continue;
      // Another worker may have embedded it meanwhile; leave its result.
      await sql`
        UPDATE chunks SET embedding = ${`[${vec.join(",")}]`}::vector, embedding_model = ${embeddings.model}, embedding_dim = ${vec.length}
        WHERE id = ${rows[i]!.id} AND embedding_model IS DISTINCT FROM ${embeddings.model}`;
    }
    done += rows.length;
    if (rows.length < batch) break;
  }
  if (done) deps.log.info({ embedded: done, model: embeddings.model }, "embedding backfill");
  return done;
}

/**
 * Embeds the source descriptions that have no vector for their current text from the current model:
 * just written, or the model changed. Search compares them with questions (retrieve.ts). `only`
 * limits it to one source (when it is saved). A failure is logged; the next backfill tries again. A
 * source deleted meanwhile needs nothing, and a description the model gives no vector for does not
 * keep the others waiting: each run reads on past it.
 */
export async function embedSourceDescriptions(
  deps: Pick<IngestDeps, "sql" | "log" | "embeddings">,
  only?: { tenantId: string; sourceId: string },
  max = 2000,
): Promise<number> {
  const { sql, embeddings } = deps;
  if (!embeddings) return 0;
  const batch = 32;
  let done = 0;
  let after = "";
  while (done < max) {
    const rows = await sql<{ id: string; description: string }[]>`
      SELECT s.id, s.description FROM knowledge_sources s LEFT JOIN source_description_embeddings e ON e.source_id = s.id
      WHERE s.description IS NOT NULL ${only ? sql`AND s.tenant_id = ${only.tenantId} AND s.id = ${only.sourceId}` : sql``}
        AND (e.source_id IS NULL OR e.description IS DISTINCT FROM s.description OR e.embedding_model IS DISTINCT FROM ${embeddings.model})
        AND s.id > ${after}
      ORDER BY s.id LIMIT ${Math.min(batch, max - done)}`;
    if (!rows.length) break;
    after = rows.at(-1)!.id;
    let vectors: number[][];
    try {
      vectors = await embeddings.embed(rows.map((r) => r.description), AbortSignal.timeout(10_000));
    } catch (err) {
      deps.log.warn({ err, embedded: done }, "source descriptions not embedded; search compares their words meanwhile");
      break;
    }
    for (let i = 0; i < rows.length; i++) {
      const vec = vectors[i];
      if (!vec?.length) continue;
      // A vector the database would refuse (NaN, missing numbers) leaves out this description only.
      if (!vec.every(Number.isFinite)) {
        deps.log.warn({ sourceId: rows[i]!.id }, "source description not embedded: the model gave an invalid vector");
        continue;
      }
      // Stored only while the source still has this text (it may have been changed or deleted meanwhile).
      await sql`
        INSERT INTO source_description_embeddings (source_id, description, embedding, embedding_model, embedding_dim)
        SELECT id, description, ${`[${vec.join(",")}]`}::vector, ${embeddings.model}, ${vec.length}
        FROM knowledge_sources WHERE id = ${rows[i]!.id} AND description = ${rows[i]!.description}
        ON CONFLICT (source_id) DO UPDATE SET description = EXCLUDED.description, embedding = EXCLUDED.embedding,
          embedding_model = EXCLUDED.embedding_model, embedding_dim = EXCLUDED.embedding_dim, updated_at = now()`.catch((err: { code?: string }) => {
        // Deleted while its description was embedded (foreign key): nothing to do.
        if (err.code !== "23503") throw err;
      });
    }
    done += rows.length;
    if (only || rows.length < batch) break;
  }
  return done;
}

/**
 * The background backfill: vectors for source descriptions, then for chunks. A failure with the
 * descriptions is logged and does not stop the chunks.
 */
export async function embedStale(deps: Pick<IngestDeps, "sql" | "log" | "embeddings">): Promise<number> {
  await embedSourceDescriptions(deps).catch((err) => deps.log.warn({ err }, "source descriptions not embedded"));
  return embedStaleChunks(deps);
}

/** A linked page that is gone (404, 410) or private (401, 403) is not part of the public site. */
const SKIPPABLE_STATUS = new Set([401, 403, 404, 410]);
/** How much of a page is read (HTML_LIMITS), for the source's lastError. */
const tooLarge = HTML_LIMITS_TEXT;

/** How long a sync's claim on its source lasts unless renewed; a crashed worker's claim lapses after it. */
const SYNC_LEASE_SECONDS = 300;
const SYNC_LEASE_RENEW_MS = 60_000;

/** Thrown when a sync could not renew its lease and another one may have taken the source over. */
class SyncLeaseLost extends Error {}

interface LeaseGuard {
  /** Throws once the lease is known to be lost (cheap, no query). */
  check: () => void;
  /** Write fence: the lease is checked and held inside the transaction that writes. */
  fence: WriteFence;
  /** Runs `fn` in a transaction behind the fence: every write of a sync goes through here or `fence`. */
  write: (fn: (tx: import("postgres").TransactionSql<{}>) => Promise<void>) => Promise<void>;
}

/**
 * A shorter list of an api source that an admin accepted for one sync (`acceptShorterList` of
 * POST /v1/admin/sources/{id}/sync): the sync may remove what the API no longer lists, below half
 * of the last complete sync or with an empty list, when its read is complete, lists at least `items`
 * different items, and would remove exactly the documents the refused sync counted, under its settings.
 * Copied from the refusal the source showed (sync_state.refused), which the request names by its id, never from the request.
 */
export interface ShorterListAcceptance {
  items: number;
  /** How many documents accepting it removes, and the digest of their ids (see removable). */
  toRemove: number;
  digest: string;
  /** The settings the refused sync read with (apiScopeKey): under others the acceptance does not hold. */
  scope: string;
  /** Who accepted it, and the request that did: the audit row of the outcome names them. */
  actor: { type: "api_key" | "user"; id: string | null; name: string | null };
  requestId: string | null;
}

/** The acceptance a sync job carries; anything malformed is none (an ordinary sync). */
export function acceptanceOf(payload: Record<string, unknown>): ShorterListAcceptance | undefined {
  const a = payload.acceptShorterList as Partial<ShorterListAcceptance> | undefined;
  const actor = a?.actor;
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  const count = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
  if (!a || !count(a.items) || !count(a.toRemove) || typeof a.digest !== "string" || typeof a.scope !== "string") return undefined;
  if (!actor || (actor.type !== "api_key" && actor.type !== "user")) return undefined;
  return {
    items: a.items,
    toRemove: a.toRemove,
    digest: a.digest,
    scope: a.scope,
    actor: { type: actor.type, id: text(actor.id), name: text(actor.name) },
    requestId: text(a.requestId),
  };
}

/** The job attempt a sync runs in. */
export interface SyncAttempt {
  /** The `ingest_source` job; null when the sync runs outside the job queue. */
  jobId: string | null;
  /** No other attempt follows when this one fails. */
  last: boolean;
}

/** Runs an `ingest_source` job (outside the worker, as its last attempt). */
export const ingestJob = (deps: IngestDeps) => (job: Pick<JobRow, "tenant_id" | "payload"> & Partial<Pick<JobRow, "id" | "attempts">>) =>
  ingestSource(deps, job.tenant_id, String(job.payload.sourceId), acceptanceOf(job.payload), {
    jobId: job.id ?? null,
    last: job.attempts === undefined || isLastAttempt({ type: "ingest_source", attempts: job.attempts }),
  });

/**
 * An accepted shorter list during its sync. It ends in exactly one audit row: the outcome once the list was
 * read (then it is taken off its job, so a retry of the job is an ordinary sync), or, when no attempt of the
 * job could read the list (the source busy or gone, the lease lost, the sync failed), not applied after the last one.
 */
interface AcceptanceRun {
  accept: ShorterListAcceptance;
  attempt: SyncAttempt;
  /** Nothing left for this run to record: it recorded the outcome, or another run of the job did. */
  settled: boolean;
}

/**
 * Takes the acceptance off its job in `tx`, the transaction that records its outcome, before anything else there:
 * true for the one run of the job that does (it writes the audit row, and may use the acceptance); false when
 * another run of the same job took it already (a job claimed twice, such as a stale one taken over while the first
 * run still held it): that run recorded it, and this one is an ordinary sync. A sync outside the queue always has it.
 */
async function takeAcceptance(tx: Tx, run: AcceptanceRun): Promise<boolean> {
  if (!run.attempt.jobId) return true;
  const taken = await tx`UPDATE jobs SET payload = payload - 'acceptShorterList' WHERE id = ${run.attempt.jobId} AND payload ? 'acceptShorterList' RETURNING id`;
  if (!taken.length) run.settled = true;
  return taken.length > 0;
}

/** Records what became of an accepted shorter list, with the sync's own writes in `tx`: once per acceptance. */
async function settleAcceptance(tx: Tx, tenantId: string, sourceId: string, run: AcceptanceRun, o: AcceptanceOutcome, removed: number): Promise<void> {
  if (await takeAcceptance(tx, run)) await auditAcceptance(tx, tenantId, sourceId, run.accept, o, removed);
}

/** An acceptance whose sync could not read the list: not applied, once no attempt follows (or `now`). */
async function acceptanceFailed(deps: IngestDeps, tenantId: string, sourceId: string, run: AcceptanceRun | null, error: string, now = false): Promise<void> {
  if (!run || run.settled || !(now || run.attempt.last)) return;
  const failed: AcceptanceOutcome = { applied: false, reason: "failed", items: null, lastComplete: null, error: error.slice(0, 500) };
  await deps.sql.begin((tx) => settleAcceptance(tx, tenantId, sourceId, run, failed, 0));
  run.settled = true;
}

/**
 * Ends a sync as failed, unless it has ended: its job failed after its last attempt (the job worker's gaveUp). A
 * source left queued or running would never be synced again, on schedule or by hand. Not while a sync of it still
 * runs (its lease is live) or another sync job waits or runs: the source is theirs to end.
 */
export async function failSourceSync(sql: Sql, tenantId: string, sourceId: string, error: string): Promise<void> {
  await sql.begin(async (tx) => {
    const [src] = await tx<{ status: string; busy: boolean }[]>`
      SELECT status,
        EXISTS (SELECT 1 FROM source_sync_leases WHERE source_id = ${sourceId} AND expires_at > now())
          OR EXISTS (SELECT 1 FROM jobs WHERE tenant_id = ${tenantId} AND type = 'ingest_source' AND status IN ('queued', 'running') AND payload->>'sourceId' = ${sourceId}) AS busy
      FROM knowledge_sources WHERE tenant_id = ${tenantId} AND id = ${sourceId} FOR NO KEY UPDATE`;
    if (src && !src.busy && (src.status === "queued" || src.status === "running")) await setSourceStatus(tx, tenantId, sourceId, "failed", error);
  });
}

/**
 * The job worker's gaveUp for `ingest_source`: a sync job failed as stale after its last attempt. An accepted shorter
 * list it still carried is recorded as not applied (once, as any outcome), and the sync is ended as failed.
 */
export const ingestGaveUp = (deps: IngestDeps) => async (job: Pick<JobRow, "id" | "tenant_id" | "payload">, error: string): Promise<void> => {
  const sourceId = String(job.payload.sourceId);
  const accept = acceptanceOf(job.payload);
  if (accept) await acceptanceFailed(deps, job.tenant_id, sourceId, { accept, attempt: { jobId: job.id, last: true }, settled: false }, error, true);
  await failSourceSync(deps.sql, job.tenant_id, sourceId, error);
};

/**
 * Crawl a url, sitemap (or llms.txt) or website source. Documents not seen in a successful crawl are removed.
 *
 * One sync per source at a time, across workers and processes. A sync claims its source with a lease
 * row and renews it while it runs, so no database connection is held for the whole run (a pool of one
 * connection keeps working). A sync that finds a live lease leaves the running one to finish, and one that
 * loses its lease stops; one that carries an accepted shorter list not used yet fails instead, so that its
 * job runs again after the other.
 */
export async function ingestSource(
  deps: IngestDeps,
  tenantId: string,
  sourceId: string,
  accept?: ShorterListAcceptance,
  attempt: SyncAttempt = { jobId: null, last: true },
): Promise<void> {
  const run: AcceptanceRun | null = accept ? { accept, attempt, settled: false } : null;
  const holder = randomUUID();
  const [claim] = await deps.sql<{ holder: string }[]>`
    INSERT INTO source_sync_leases (source_id, holder, expires_at)
    SELECT id, ${holder}, now() + ${SYNC_LEASE_SECONDS} * interval '1 second' FROM knowledge_sources WHERE id = ${sourceId}
    ON CONFLICT (source_id) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
      WHERE source_sync_leases.expires_at < now()
    RETURNING holder`;
  if (!claim) {
    deps.log.info({ sourceId }, "ingest: a sync of this source is already running (or the source is gone)");
    if (!run) return;
    const [exists] = await deps.sql`SELECT 1 FROM knowledge_sources WHERE id = ${sourceId}`;
    if (!exists) return acceptanceFailed(deps, tenantId, sourceId, run, "the source was deleted", true);
    const busy = new Error("a sync of this source is already running: the accepted shorter list waits for the next attempt");
    await acceptanceFailed(deps, tenantId, sourceId, run, busy.message);
    throw busy;
  }
  const lease = { lost: false };
  const renew = setInterval(() => {
    deps.sql`
      UPDATE source_sync_leases SET expires_at = now() + ${SYNC_LEASE_SECONDS} * interval '1 second'
      WHERE source_id = ${sourceId} AND holder = ${holder}`.then(
      (r) => {
        if (r.count === 0) lease.lost = true;
      },
      (err: unknown) => deps.log.warn({ sourceId, err: (err as Error).message }, "ingest: could not renew the sync lease"),
    );
  }, SYNC_LEASE_RENEW_MS);
  renew.unref?.();
  const lostError = () => new SyncLeaseLost("the sync lease lapsed; another sync may own this source now");
  const fence: WriteFence = async (tx) => {
    const [row] = await tx`SELECT 1 AS held FROM source_sync_leases WHERE source_id = ${sourceId} AND holder = ${holder} FOR SHARE`;
    if (!row) {
      lease.lost = true;
      throw lostError();
    }
  };
  const guard: LeaseGuard = {
    check: () => {
      if (lease.lost) throw lostError();
    },
    fence,
    write: async (fn) => {
      await deps.sql.begin(async (tx) => {
        await fence(tx);
        await fn(tx);
      });
    },
  };
  // Suggested questions of the assistants that search it are checked again when the sync changed its documents.
  let before: string | null = null;
  try {
    before = (await sourceSuggests(deps.sql, tenantId, sourceId)) ? await documentsPrint(deps.sql, tenantId, sourceId) : null;
    await ingestSourceLocked(deps, tenantId, sourceId, guard, run);
  } catch (err) {
    await acceptanceFailed(deps, tenantId, sourceId, run, (err as Error).message);
    // A lost lease: the sync that took over reports the source's status; this one only stops. With an
    // acceptance it did not use, its job tries again.
    if (!(err instanceof SyncLeaseLost) || (run && !run.settled)) throw err;
    deps.log.warn({ sourceId }, `ingest: ${err.message}`);
  } finally {
    // Also after a sync that failed: the documents it stored before failing are saved.
    if (before !== null && (await documentsPrint(deps.sql, tenantId, sourceId).catch(() => before)) !== before) {
      await sourceChanged(deps.sql, tenantId, sourceId).catch((err: unknown) => deps.log.warn({ err, sourceId }, "ingest: could not ask for a check of suggested questions"));
    }
    clearInterval(renew);
    await deps.sql`DELETE FROM source_sync_leases WHERE source_id = ${sourceId} AND holder = ${holder}`.catch(() => {});
  }
}

/**
 * A source's documents, their content and publication dates (the latest ones join a search for news), in one value:
 * it differs after a sync that changed any.
 */
async function documentsPrint(sql: Sql, tenantId: string, sourceId: string): Promise<string> {
  const [r] = await sql<{ n: number; h: string | null }[]>`
    SELECT count(*)::int AS n, md5(string_agg(id || ':' || content_hash || ':' || coalesce(published_at::text, ''), ',' ORDER BY id)) AS h
    FROM documents WHERE tenant_id = ${tenantId} AND source_id = ${sourceId}`;
  return `${r?.n ?? 0}:${r?.h ?? ""}`;
}

async function ingestSourceLocked(deps: IngestDeps, tenantId: string, sourceId: string, lease: LeaseGuard, run: AcceptanceRun | null): Promise<void> {
  const source = await getSource(deps.sql, tenantId, sourceId);
  if (!source) return acceptanceFailed(deps, tenantId, sourceId, run, "the source was deleted", true);
  if (run && !isListSource(source.type)) {
    // Only list sources refuse a list (the route accepts none for others): the sync is an ordinary one.
    await acceptanceFailed(deps, tenantId, sourceId, run, "only api and sitemap sources refuse a shorter list", true);
    run = null;
  }
  if (isPushedSource(source.type)) {
    await lease.write((tx) => setSourceStatus(tx, tenantId, sourceId, "succeeded"));
    return;
  }
  if (source.type === "suggestions") return syncFeed(deps, source, lease);
  await lease.write((tx) => setSourceStatus(tx, tenantId, sourceId, "running"));
  const fetchOpts = { allowPrivate: deps.allowPrivate };
  /** List sources (api, sitemap, llms.txt): a shorter list the admin accepted for this sync. */
  const accept = run?.accept;
  /** List sources: the list this sync refused (shorter than half, or empty), kept for the console. */
  let refusal: Pick<RefusedList, "items" | "lastComplete" | "held" | "scope"> | null = null;
  /** List sources: what became of the accepted shorter list (audited when the sync ends; set by `decide`). */
  let outcome = null as AcceptanceOutcome | null;
  /** List sources: how their list is named in lastError. */
  const words = listWords(source);
  try {
    const seen = new Set<string>();
    /** Documents of pages that failed this time (not gone): kept as they were, not pruned. */
    const kept = new Set<string>();
    /** Pages visited that are gone (404, 410) or now ask for a sign-in (401, 403): their documents go, also in a read in part. */
    const gone = new Set<string>();
    /** website: why the start page could not be read (then nothing is removed); null when it was read. */
    let startFailure: string | null = null;
    /** website: linked pages that stored a document before and now ask for a sign-in: the pages only they led to are unknown. */
    let closed = 0;
    /** The content hash each document seen in this crawl holds. */
    const hashes = new Map<string, string>();
    let keepAll = false;
    let failures = 0;
    let attempted = 0;
    /** Links found by a website crawl that are gone or need a sign-in: skipped, not failures. */
    let skipped = 0;
    /**
     * Pages larger than a sync reads whole (HTML_LIMITS): only their beginning was read. On a website, those whose
     * links are followed hide the pages linked only from the rest (`cutLinks`); the others only miss their own rest.
     * The address of the first of each, for the console to name.
     */
    let cut = 0;
    let cutLinks = 0;
    let cutUrl: string | null = null;
    let cutLinksUrl: string | null = null;
    /** A page was refused for being on a private network (INGEST_ALLOW_PRIVATE_NETWORKS is off). */
    let privateRefused = false;
    const startUrl = source.type === "website" ? normalizeUrl(source.url!) : null;
    /** api sources: the settings the read used, and its requests when it was complete. */
    let apiKey: string | null = null;
    let apiPages: ApiPageRecord[] | null = null;
    /** List sources: what the last syncs left (the measure of the list, a refused list). */
    const apiState = isListSource(source.type) ? (source.sync_state as ApiSyncState | null) : null;
    /** What the operator should know about this sync (the source's lastError, with the failed pages of crawled sources). */
    const notes: string[] = [];
    /** Why this sync read the source only in part (it removes nothing, but for pages_cut from a list), as codes the console words. */
    const partialNotes: SourceSyncNote[] = [];
    /** A read that stopped at a limit with more left: nothing is removed, and the source says why. */
    const readPart = (partial: string, note: SourceSyncNote) => {
      keepAll = true;
      notes.push(`could not read ${partial}, so nothing was removed`);
      partialNotes.push(note);
      deps.log.warn({ sourceId, note: note.code, ...note.params }, `ingest: could not read ${partial}`);
    };
    /** Pages read in part that hide no other: the read still removes what is gone. */
    const readBeginning = () => {
      if (!cut) return;
      notes.push(`read only the beginning of ${cut} page(s) too large to read whole (${tooLarge})`);
      partialNotes.push({ code: "pages_cut", params: { count: cut, ...(cutUrl ? { url: cutUrl } : {}) } });
      deps.log.warn({ sourceId, note: "pages_cut", count: cut, url: cutUrl }, "ingest: pages too large to read whole were read in part");
    };
    /** List sources: what the read listed (different items), and what it is measured against (set by judgeList). */
    let listed = null as { items: number; baseline: ListBaseline | null; scope: string; partial: string | null } | null;
    /** List sources: decides again as an ordinary sync, when another run of the job used the acceptance (see takeAcceptance). */
    let ordinary: (() => void) | null = null;
    /** Why the accepted shorter list was not applied, for the source's lastError. */
    const unapplied = (why: NonNullable<AcceptanceOutcome["reason"]>) =>
      `the accepted shorter list of ${accept!.items} ${words!.unit} was not applied: ${why === "fewer_items" ? `${words!.lists} fewer ${words!.unit}` : UNAPPLIED[why]}`;
    /**
     * The list is refused: nothing is removed (an empty list fails the sync), and the list of a complete read
     * of a source that had items can be accepted later.
     */
    const refuse = (because: string | null) => {
      const l = listed!;
      if (!l.partial && l.baseline?.count) refusal = { items: l.items, lastComplete: l.baseline.count, held: l.baseline.held, scope: l.scope };
      if (l.items === 0) {
        // No item read before a page failed: whether items follow is unknown. The sync fails as any other (its job
        // tries again, with its acceptance), rather than refusing a list.
        if (l.partial) throw new Error(`could not read ${l.partial}; the pages read listed no items`);
        throw new ApiListRefused(`${words!.empty}${because ? ` (${because})` : ""}`, words!.empty);
      }
      keepAll = true;
      const b = l.baseline!;
      const measure = b.held ? `the ${b.count} documents the source holds` : `the ${b.count} of the last complete sync`;
      const note = `${words!.returned} ${l.items} ${words!.unit}, less than half of ${measure}, so nothing was removed (${because ?? `if ${words!.really}, accept the shorter list`})`;
      notes.push(note);
      deps.log.warn({ sourceId, items: l.items, baseline: b.count, held: b.held }, `ingest: ${note}`);
    };
    /**
     * A list source's list was read: `items` different items (pages), `partial` why the list itself is incomplete
     * (pages, files or items left unread; null when complete), `failed` whether items or pages failed so that an
     * accepted list cannot be applied. Measures the list against the last complete sync and decides, with the
     * acceptance or without, what the sync does with it. The one place every list source is measured and judged.
     */
    const judgeList = async (items: number, partial: string | null, failed: boolean) => {
      // A much shorter list than last time (a list answered with 200 but cut short), or an empty one, removes nothing
      // unless an admin accepted it for this sync. It is measured against the items of the last good sync with the
      // same settings, or the documents the source holds now, once the read stored what it listed, when they are more
      // (see listBaseline).
      const scope = apiScopeKey(source);
      const baseline = listBaseline(apiState, scope, await heldDocuments(deps.sql, sourceId));
      // An empty list again, after a sync that accepted one and with nothing stored since, is no change.
      const empty = items === 0 && baseline?.count !== 0;
      const shorter = empty || (!partial && !!baseline?.count && items < baseline.count * SHRINK_LIMIT);
      listed = { items, baseline, scope, partial };
      // An accepted list is removed down to what the list holds, but only under the settings it was accepted with,
      // after a complete read (no page or item failed, no limit reached) that lists at least what the admin accepted;
      // and (checked when removing) only when it removes exactly the documents the refusal counted.
      const whyNot = (a: ShorterListAcceptance): AcceptanceOutcome["reason"] | null => {
        if (a.scope !== scope) return "settings_changed";
        if (partial) return "incomplete"; // how long the list is stays unknown
        if (!shorter) return "not_needed";
        if (failed) return "incomplete";
        return items < a.items ? "fewer_items" : null;
      };
      /** What the sync does with the list, with the acceptance or without (its notes, the refusal, the outcome). */
      const decide = (a: ShorterListAcceptance | undefined) => {
        const why = a ? whyNot(a) : null;
        outcome = a ? { applied: !why, ...(why ? { reason: why } : {}), items, lastComplete: baseline?.count ?? 0 } : null;
        const because = why && why !== "not_needed" ? unapplied(why) : null;
        if (shorter && (!a || why)) refuse(because);
        else if (because) {
          // The read was incomplete, or the settings changed: the acceptance is not used, the sync is an ordinary one.
          notes.push(because);
        } else if (a && !why) {
          deps.log.info({ sourceId, items, baseline: baseline?.count, accepted: a.items }, "ingest: the accepted shorter list is applied");
        }
      };
      const before = notes.length;
      decide(accept);
      ordinary = () => {
        notes.length = before;
        refusal = null;
        decide(undefined);
      };
    };
    /** Fetch, extract and store one page; returns its links (for website crawls). */
    const visit = async (url: string): Promise<string[]> => {
      lease.check(); // outside the per-page catch: a lost lease ends the run, it is not a page failure
      attempted++;
      try {
        const known = await knownPage(deps.sql, sourceId, url);
        const fetchPage = (headers: Record<string, string>) => safeFetch(url, { ...fetchOpts, maxBytes: 20 * 1024 * 1024, accept: CRAWL_ACCEPT, headers });
        let res = await fetchPage(conditionalHeaders(known));
        if (res.status === 304) {
          // Validators only vouch for the page they came from: a 304 after a redirect elsewhere, or
          // one nobody asked for (no validators were sent), proves nothing.
          if (known && res.url === url && (known.etag || known.last_modified)) {
            seen.add(known.external_id);
            hashes.set(known.external_id, known.content_hash);
            return known.links;
          }
          res = await fetchPage({});
        }
        if (startUrl && url !== startUrl && SKIPPABLE_STATUS.has(res.status)) {
          skipped++;
          gone.add(url);
          deps.log.info({ url, status: res.status }, "ingest: linked page skipped");
          // A page read before that now asks for a sign-in (often a firewall, for a while) hides the pages it linked
          // to, as a failed page does: its own document goes, the read is partial. One never read before hid nothing.
          if (res.status === 401 || res.status === 403) {
            const before = await storedIds(deps.sql, sourceId, url).catch(() => null);
            if (!before || before.length) closed++;
          }
          return [];
        }
        if (res.status >= 400) throw new PageFailure(`HTTP ${res.status}`, SKIPPABLE_STATUS.has(res.status));
        const page = await extractDocument(res.bytes, { contentType: res.contentType, name: res.url, baseUrl: res.url }).catch((err) => {
          if (err instanceof UnsupportedDocumentError) return null;
          throw err;
        });
        if (!page) return [];
        const externalId = page.canonical ?? res.url;
        let storedHash: string | null = null;
        if (!page.noindex && page.text.trim().length >= 20) {
          if (seen.has(externalId)) {
            // Another url of this crawl stored the same document (a shared canonical url): point here too.
            storedHash = hashes.get(externalId) ?? null;
          } else {
            storedHash = (await upsertDocument(deps, source, { externalId, title: page.title, url: externalId, content: page.text, published: page.published, modified: page.modified }, lease.fence)).hash;
            seen.add(externalId);
            hashes.set(externalId, storedHash);
          }
        }
        // A page read in part: its stored text, and on a website the links in the rest (unless it asks that none be
        // followed), are missing.
        if (page.truncated && startUrl && !page.nofollow) {
          cutLinks++;
          cutLinksUrl ??= res.url;
        } else if (page.truncated && storedHash) {
          cut++;
          cutUrl ??= res.url;
        }
        // Which document the page stored is always remembered (a later failure of this url keeps it);
        // its validators only for a page read without a redirect, with all its links (not one read in part).
        const links = page.links ?? [];
        const stored = storedHash ? { externalId, hash: storedHash } : null;
        const replayable = res.url === url && links.length <= MAX_REPLAY_LINKS && !page.truncated;
        await lease.write((tx) => rememberPage(tx, sourceId, url, stored, replayable, links, res.headers));
        return links;
      } catch (err) {
        if (err instanceof SyncLeaseLost) throw err;
        failures++;
        if (isPrivateRefusal(err)) privateRefused = true;
        deps.log.warn({ url, err: (err as Error).message }, "ingest: page failed");
        // A website's start page that cannot be read, even one gone, removes nothing: the pages it leads to are unknown.
        if (url === startUrl) startFailure = (err as Error).message;
        else if (err instanceof PageFailure && err.gone) gone.add(url);
        // A page that could not be read this time (a timeout, a busy reader, a server error) keeps
        // what it had: only a page that is gone, or now asks for a sign-in, loses its document.
        if (!(err instanceof PageFailure && err.gone)) {
          kept.add(url);
          const ids = await storedIds(deps.sql, sourceId, url).catch(() => null);
          if (ids) for (const id of ids) kept.add(id);
          else keepAll = true; // which documents the page had is unknown: prune nothing this time
        }
        return [];
      }
    };

    if (source.type === "api") {
      if (!source.config) throw new Error("the api source has no settings");
      apiKey = apiStateKey(source);
      // Validators are used only while the stored documents are still the ones that read produced.
      const state = apiState;
      const known = state?.key === apiKey && state.pages && state.documents === (await documentsDigest(deps.sql, sourceId)) ? state.pages : undefined;
      let storeFailures = 0;
      const result = await syncApi(source.url!, source.config, {
        allowPrivate: deps.allowPrivate,
        headers: openHeaders(deps.secretsKey, source.secret_headers_enc, { kind: "source", id: sourceId, tenantId }, deps.log),
        maxItems: source.max_pages,
        known,
        pageDelayMs: deps.apiPageDelayMs ?? 250,
        check: lease.check,
        warn: (msg, err) => deps.log.warn({ sourceId, err: (err as Error).message }, `ingest: ${msg}`),
        store: async (doc) => {
          lease.check();
          try {
            await upsertDocument(deps, source, doc, lease.fence);
            seen.add(doc.externalId);
          } catch (err) {
            if (err instanceof SyncLeaseLost) throw err;
            failures++;
            storeFailures++;
            kept.add(doc.externalId);
            deps.log.warn({ sourceId, item: doc.externalId, err: (err as Error).message }, "ingest: api item failed");
          }
        },
      });
      if (result.unchanged) {
        lease.check();
        await lease.write(async (tx) => {
          // The list of the last complete sync again: nothing refused, nothing to accept.
          await saveRefusal(tx, sourceId, null);
          if (run) await settleAcceptance(tx, tenantId, sourceId, run, { applied: false, reason: "not_needed", items: null, lastComplete: state?.goodItems ?? null }, 0);
          await setSourceStatus(tx, tenantId, sourceId, "succeeded");
        });
        if (run) run.settled = true;
        deps.log.info({ sourceId, requests: result.pages?.length }, "ingest: api source unchanged (304 Not Modified)");
        await emitWebhook(deps.sql, tenantId, "source.synced", { sourceId, status: "succeeded", unchanged: true, failures: 0, skipped: 0 }).catch(() => {});
        return;
      }
      apiPages = result.pages;
      attempted += result.items;
      failures += result.failed.length + result.noBody.length;
      for (const id of [...result.failed, ...result.noBody]) kept.add(id);
      if (result.failed.length + storeFailures) notes.push(`${result.failed.length + storeFailures} item(s) failed`);
      if (result.noBody.length) {
        // Items without text keep their stored copy rather than becoming a bare title.
        const note = `${result.noBody.length} item(s) have no text in ${bodyFieldsLabel(source.config)} and kept their stored copy`;
        notes.push(note);
        deps.log.warn({ sourceId, items: result.noBody.length, sample: result.noBody.slice(0, 5) }, `ingest: ${note}`);
      }
      if (result.pageError) {
        // Items on the pages not read are unknown: prune nothing this time.
        failures++;
        keepAll = true;
        notes.push(`could not read ${result.pageError}, so nothing was removed`);
        deps.log.warn({ sourceId, err: result.pageError }, "ingest: api page failed");
        // More items than the limit: the console says it in its language.
        if (result.itemLimit) partialNotes.push({ code: "page_limit", params: { limit: source.max_pages } });
      }
      // Different items: one the API lists twice (pages that shifted while reading) counts once. A failed item or
      // one without text leaves the read incomplete for an acceptance.
      await judgeList(result.distinct, result.pageError, failures > 0);
    } else if (source.type === "website") {
      const scope = crawlScope(source.url!);
      // While robots.txt cannot be read, the site's rules are unknown and no page may be read (RFC 9309): the sync
      // fails and changes nothing, and its job tries again.
      const robots = await fetchRobots(scope.origin, fetchOpts).catch((err: unknown) => {
        if (err instanceof RobotsUnreachable) throw new Error(`${err.message}: the site's rules are unknown, so no page was read and nothing changed`);
        throw err;
      });
      const allowed = (u: string) => inScope(u, scope) && robotsAllows(robots, new URL(u).pathname + new URL(u).search);
      /** Pages a sitemap lists that this crawl may read (in the start page's folder, allowed by robots.txt). */
      const inCrawl = (u: string) => {
        const n = normalizeUrl(u);
        return !!n && allowed(n);
      };
      /** More pages than the limit: in a sitemap the site lists, or found by the crawl. */
      let overLimit = false;
      let filesLeft = false;
      // Pages listed in the site's sitemaps are crawled too (orphans that no link reaches).
      const fromSitemaps: string[] = [];
      for (const sm of robots.sitemaps.slice(0, 5)) {
        try {
          // Only the pages this crawl may read count against the limit: a sitemap of the whole site lists many others.
          const listed = await collectSitemapUrls(sm, source.max_pages, fetchOpts, { skipGone: true, accept: inCrawl });
          fromSitemaps.push(...listed.urls);
          if (listed.more) overLimit = true;
          if (listed.filesLeft) filesLeft = true;
        } catch (err) {
          // A sitemap that could not be read (a server error, a timeout) may list pages no link reaches: the read is
          // partial, and nothing is removed. One the site no longer has (404, 410) lists nothing, and is skipped.
          const why = isPrivateRefusal(err) ? privateNetworkMessage("INGEST_ALLOW_PRIVATE_NETWORKS") : (err as Error).message;
          readPart(`the sitemap ${sm} (${why})`, { code: "sitemap_unread", params: { url: sm } });
        }
      }
      // A sitemap index with more files than a sync reads: the pages the other files list are unknown.
      if (filesLeft) readPart(`the sitemap files after the first ${MAX_SITEMAP_FILES} (a sitemap index the site lists has more than a sync reads)`, { code: "sitemap_files", params: { limit: MAX_SITEMAP_FILES } });
      // A site with more pages than the limit is read in part: the pages not read this time may still be there.
      // The same pages are read each time (crawl's order), and none is removed until the limit covers the site.
      const { more } = await crawl([source.url!, ...fromSitemaps], { maxPages: source.max_pages, accept: (u) => u === normalizeUrl(source.url!) || allowed(u) }, visit);
      if (more || overLimit) {
        readPart(`the pages after the first ${source.max_pages} (the site has more than the page limit: raise "Max pages" or narrow the start address)`, { code: "page_limit", params: { limit: source.max_pages } });
      }
      // A page that could not be read (not gone) hides the pages only it links to: they may still be there. A start
      // page that could not be read, even one gone, hides them all.
      if (startFailure !== null) {
        readPart(`the start page (${startFailure}): the pages it leads to are unknown`, { code: "start_unread", params: { url: source.url! } });
      } else if (failures || closed) {
        readPart(`the pages linked only from the ${failures + closed} page(s) that could not be read`, { code: "pages_unread", params: { count: failures + closed } });
      }
      // The links in the rest of a page read in part are unknown, as those of a page that could not be read.
      if (cutLinks) {
        readPart(`the rest of the ${cutLinks + cut} page(s) too large to read whole (${tooLarge}) and the pages linked only from there`, {
          code: "pages_cut",
          params: { count: cutLinks + cut, linked: cutLinks, ...(cutLinksUrl ? { url: cutLinksUrl } : {}) },
        });
      } else readBeginning();
    } else {
      let pages: string[];
      /** sitemap and llms.txt: why the list is incomplete (null when complete). */
      let partial: string | null = null;
      const pageLimit = (lister: string) => {
        partial = `the pages after the first ${source.max_pages} (${lister} lists more than the page limit: raise "Max pages" in the source's settings)`;
        readPart(partial, { code: "page_limit", params: { limit: source.max_pages } });
      };
      if (source.type === "url") {
        pages = [source.url!];
      } else if (isLlmsTxt(source.url!)) {
        // llms.txt: a markdown index of the pages that matter, often with .md versions.
        const res = await safeFetch(source.url!, { ...fetchOpts, accept: "text/markdown,text/plain,*/*;q=0.5" });
        if (res.status >= 400) throw new Error(`llms.txt HTTP ${res.status}`);
        const listedPages = parseLlmsTxt(res.body, res.url);
        pages = listedPages.slice(0, source.max_pages);
        if (listedPages.length > pages.length) pageLimit("llms.txt");
      } else {
        const sitemap = await collectSitemapUrls(source.url!, source.max_pages, fetchOpts);
        pages = sitemap.urls;
        if (sitemap.more) pageLimit("the sitemap");
        else if (sitemap.filesLeft) {
          partial = `the sitemap files after the first ${MAX_SITEMAP_FILES} (the sitemap index lists more than a sync reads)`;
          readPart(partial, { code: "sitemap_files", params: { limit: MAX_SITEMAP_FILES } });
        }
      }
      const queue = [...pages];
      const worker = async () => {
        for (let url = queue.shift(); url; url = queue.shift()) await visit(url);
      };
      await Promise.all(Array.from({ length: 4 }, worker));
      // Pages listed one by one: a page read in part hides no other, and the read still removes what is gone.
      readBeginning();
      // A sitemap or llms.txt is a list: measured and judged as an api source's, once its pages were read. Pages that
      // failed keep their documents; too many failed (as many as keep an ordinary sync from removing) leave the read
      // incomplete for an acceptance.
      if (source.type === "sitemap") await judgeList(pages.length, partial, keepAll || failures > attempted * 0.2);
    }

    lease.check(); // a lapsed lease ends the run before pruning or reporting
    // A list source whose empty list got here (accepted, or empty after an accepted empty list) removes what it holds.
    const emptyList = listed?.items === 0;
    if (seen.size === 0 && !emptyList) throw new Error(`no pages could be ingested (${failures} failed)${privateRefused ? `: ${privateNetworkMessage("INGEST_ALLOW_PRIVATE_NETWORKS")}` : ""}`);
    // Only prune when most pages succeeded, so a flaky crawl doesn't wipe the index.
    // Many sign-in walls at once look like a blocked crawler rather than private pages: keep the index then.
    const healthy = failures <= attempted * 0.2 && skipped <= attempted * 0.5;
    let prune = !keepAll && healthy;
    let removed = 0;
    // Pruning and the final status are written under the lease, in one transaction.
    await lease.write(async (tx) => {
      const keep = [...seen, ...kept];
      // An acceptance is used once: taken off its job first. When another run of the job took it, that run
      // recorded it, and this sync does what it would do without it.
      const mine = run ? await takeAcceptance(tx, run) : false;
      if (run && !mine) {
        ordinary!();
        if (keepAll) prune = false;
      }
      if (prune && run && mine && outcome?.applied) {
        // An accepted list removes exactly the documents the refused sync counted, or none. A list that holds
        // other items now (more to remove, or the same number but others) is refused again, with its new list.
        const gone = await removable(tx, sourceId, keep);
        if (gone.toRemove !== run.accept.toRemove || gone.digest !== run.accept.digest) {
          outcome = { ...outcome, applied: false, reason: "changed" };
          prune = false;
          refuse(unapplied("changed")); // an empty list throws: nothing of this transaction is kept, the failure records it
        }
      }
      if (prune) {
        removed = (await tx`DELETE FROM documents WHERE source_id = ${sourceId} AND NOT (external_id = ANY(${keep}))`).count;
        await tx`DELETE FROM page_validators WHERE source_id = ${sourceId} AND NOT (external_id = ANY(${keep}))`;
      } else if (gone.size && healthy && !refusal) {
        // A read in part still removes the documents of the pages it found gone or now behind a sign-in (a page taken
        // down on purpose, by law), unless another page of this read stored the same document. Not with a list it
        // refused: accepting that list removes them.
        removed = await removeGone(tx, sourceId, [...gone], keep);
        if (removed) {
          // Said first, and the reasons say nothing else went.
          partialNotes.unshift({ code: "gone_removed", params: { count: removed } });
          for (let i = 0; i < notes.length; i++) notes[i] = notes[i]!.replace(/, so nothing was removed$/, ", so nothing else was removed");
          notes.unshift(`removed the ${removed} document(s) of pages found gone`);
        }
      }
      // Why this read was partial, while the source keeps the settings it read with.
      const partial = partialNotes.length ? { scope: apiScopeKey(source), notes: partialNotes } : null;
      if (listed) {
        // The item count of a sync that removed what was gone is the next syncs' measure; other syncs keep the one there was.
        const previous = apiState?.goodItems !== undefined ? { goodItems: apiState.goodItems, scope: apiState.scope } : null;
        const good = prune ? { goodItems: listed.items, scope: apiScopeKey(source) } : previous;
        const refused = refusal ? { ...refusal, ...(await removable(tx, sourceId, keep)) } : null;
        // Validators for the next sync only after a complete, clean read whose documents are all stored.
        await saveApiState(tx, sourceId, apiKey && apiPages && prune && !failures ? { key: apiKey, pages: apiPages } : null, good, refused, partial);
        if (run && mine && outcome) await auditAcceptance(tx, tenantId, sourceId, run.accept, { ...outcome, applied: outcome.applied && prune }, removed);
      } else await saveApiState(tx, sourceId, null, null, null, partial);
      // api sources count their failed items among the notes; crawled pages that failed come first.
      const note = (source.type === "api" ? notes : [...(failures ? [`${failures} page(s) failed`] : []), ...notes]).join("; ").slice(0, 1000) || null;
      await setSourceStatus(tx, tenantId, sourceId, "succeeded", note);
    });
    if (run) run.settled = true;
    // Receivers learn when a sync removed documents because an admin accepted a shorter list.
    const acceptedShorterList = accept && outcome?.applied && prune ? { accepted: accept.items, items: outcome.items, lastComplete: outcome.lastComplete, removed } : undefined;
    await emitWebhook(deps.sql, tenantId, "source.synced", { sourceId, status: "succeeded", pages: seen.size, failures, skipped, ...(acceptedShorterList ? { acceptedShorterList } : {}) }).catch(() => {});
  } catch (err) {
    // A lost lease (also while writing the failure below) goes to ingestSource: the sync that took over reports the source's status.
    if (err instanceof SyncLeaseLost) throw err;
    // A sitemap or llms.txt on a private network: name the setting rather than the guard's words.
    let message = (isPrivateRefusal(err) ? privateNetworkMessage("INGEST_ALLOW_PRIVATE_NETWORKS") : (err as Error).message).slice(0, 500);
    // An acceptance whose list was read ends here; otherwise its job tries again with it, until the last attempt.
    const ends = !run || run.settled ? null : outcome && err instanceof ApiListRefused ? outcome : run.attempt.last ? ({ applied: false, reason: "failed", items: null, lastComplete: null, error: message } as const) : null;
    await lease.write(async (tx) => {
      // Taken off its job first, as in the final write; when another run of the job used it, this one failed as an ordinary sync.
      const mine = run && ends ? await takeAcceptance(tx, run) : false;
      if (run && ends && !mine && err instanceof ApiListRefused) message = err.ordinary;
      if (isListSource(source.type)) {
        // Only a refused empty list is kept to be accepted; any other failure leaves nothing to accept.
        const refused = refusal && err instanceof ApiListRefused ? { ...refusal, ...(await removable(tx, sourceId, [])) } : null;
        await saveRefusal(tx, sourceId, refused);
        if (run && ends && mine) await auditAcceptance(tx, tenantId, sourceId, run.accept, ends, 0);
      }
      await setSourceStatus(tx, tenantId, sourceId, "failed", message);
    });
    if (run && ends) run.settled = true;
    await emitWebhook(deps.sql, tenantId, "source.synced", { sourceId, status: "failed", error: message }).catch(() => {});
    // A refused list would be refused again: its job ends here (the source says failed), so the list can be
    // accepted at once instead of after the attempts to come.
    if (err instanceof ApiListRefused) return;
    throw err;
  }
}

/** What a feed of suggested questions remembers between reads (knowledge_sources.sync_state). */
interface FeedSyncState {
  /** Hash of the address and settings the validators belong to. */
  key: string;
  pages: ApiPageRecord[];
  /**
   * The items that could show after that read (shownPrint): validators count only while they are the same, none
   * hidden, shown again or gone since. A count would miss an item shown again in place of one hidden.
   */
  print: string;
  /** The skipped items of that read (kept as the status note when nothing changed). */
  note: string | null;
}

/**
 * A `suggestions` source (1.0.43): its items become suggestion items, never documents. A feed that cannot be read,
 * answers with an empty list or with no usable item counts as down: its last items stay for FEED_KEEP_DAYS, then go.
 */
async function syncFeed(deps: IngestDeps, source: SourceRow, lease: LeaseGuard): Promise<void> {
  const { tenant_id: tenantId, id: sourceId } = source;
  await lease.write((tx) => setSourceStatus(tx, tenantId, sourceId, "running"));
  try {
    const settings = feedSettingsOf(source);
    if (!settings || !source.url) throw new Error("the feed has no address or settings");
    // Saved headers too: validators got with other credentials do not stand for what these read.
    const key = sha256Hex(JSON.stringify([source.url, settings, Math.min(source.max_pages, FEED_MAX_ITEMS), source.secret_headers_enc ?? ""]));
    const state = source.sync_state as FeedSyncState | null;
    // Validators only while what shows is what that read left.
    const known = state?.key === key && state.print === (await shownPrint(deps.sql, tenantId, sourceId)) ? state.pages : undefined;
    const read = await readFeed(source.url, settings, {
      allowPrivate: deps.allowPrivate,
      headers: openHeaders(deps.secretsKey, source.secret_headers_enc, { kind: "source", id: sourceId, tenantId }, deps.log),
      maxItems: source.max_pages,
      known,
      pageDelayMs: deps.apiPageDelayMs ?? 250,
      check: lease.check,
    });
    lease.check();
    if (read.unchanged) {
      await lease.write(async (tx) => {
        await touchFeedItems(tx, tenantId, sourceId);
        await setSourceStatus(tx, tenantId, sourceId, "succeeded", state?.note ?? null);
      });
    } else {
      // A popular list does not empty by itself: an empty one, or one with nothing usable, is a feed that is down.
      if (!read.raw.length) throw new Error("the feed returned no items, so its last items were kept");
      const items = feedItems(read.raw, settings);
      const used = items.filter((i) => !i.skipped);
      if (!used.length) throw new Error(`none of the ${items.length} items has a usable text at "${settings.fields.text}" (${skippedNote(items)}), so the last items were kept`);
      const note = skippedNote(items);
      await lease.write(async (tx) => {
        const stored = await storeFeedItems(tx, tenantId, sourceId, used);
        // Asked for with the items: if asking fails, they are not stored either, and the next read tries again.
        if (stored.changed) await feedChanged(tx, tenantId, sourceId);
        const useful = read.pages.some((p) => p.etag || p.lastModified);
        const saved: FeedSyncState | null = useful ? { key, pages: read.pages, print: stored.print, note } : null;
        await tx`UPDATE knowledge_sources SET sync_state = ${saved ? tx.json(saved as never) : null} WHERE tenant_id = ${tenantId} AND id = ${sourceId}`;
        await setSourceStatus(tx, tenantId, sourceId, "succeeded", note);
      });
    }
    await emitWebhook(deps.sql, tenantId, "source.synced", { sourceId, status: "succeeded", unchanged: read.unchanged, failures: 0, skipped: 0 }).catch(() => {});
  } catch (err) {
    if (err instanceof SyncLeaseLost) throw err;
    const message = (isPrivateRefusal(err) ? privateNetworkMessage("INGEST_ALLOW_PRIVATE_NETWORKS") : (err as Error).message).slice(0, 500);
    await lease.write(async (tx) => {
      if (await dropStaleItems(tx, tenantId, sourceId)) await feedChanged(tx, tenantId, sourceId);
      await setSourceStatus(tx, tenantId, sourceId, "failed", message);
    });
    await emitWebhook(deps.sql, tenantId, "source.synced", { sourceId, status: "failed", error: message }).catch(() => {});
    throw err;
  }
}

/** The guard refused a private address, which INGEST_ALLOW_PRIVATE_NETWORKS=true would allow (not a metadata service). */
function isPrivateRefusal(err: unknown): boolean {
  const blocked = blockedBy(err);
  return blocked !== null && !blocked.always && /blocked address/.test(blocked.message);
}

/**
 * Version of the page reader (HTML to text; chunking has CHUNKER_VERSION). Bump it when a change alters what a page
 * yields, so re-syncs read every page again instead of trusting 304 Not Modified.
 */
export const PAGE_READER_VERSION = 6;
/** Pages with more links than this are always fetched in full, so a 304 never replays a cut list. */
const MAX_REPLAY_LINKS = 2000;

/** A sync that reads fewer than this share of the items of the last complete one removes nothing. */
const SHRINK_LIMIT = 0.5;

/** A list source's empty list, refused: the sync fails and nothing changes (its job is not tried again). */
class ApiListRefused extends Error {
  /** `ordinary`: the message without what became of an acceptance, for a run whose acceptance another run of the job used. */
  constructor(
    message: string,
    readonly ordinary: string,
  ) {
    super(message);
  }
}

/** What became of a shorter list an admin accepted for a sync. */
interface AcceptanceOutcome {
  /** The guard was lifted and what the API no longer lists was removed. */
  applied: boolean;
  /**
   * Why not: the list is not much shorter (`not_needed`), a page, an item or the item limit left the read
   * incomplete (`incomplete`), the API lists fewer items than were accepted (`fewer_items`), it would remove other
   * documents than the refusal counted (`changed`), the source's settings changed since (`settings_changed`), the
   * sync could not read the list (`failed`).
   */
  reason?: "not_needed" | "incomplete" | "fewer_items" | "changed" | "settings_changed" | "failed";
  /** Items the API listed (null when not read), and what the list was measured against (see listBaseline; null when unknown). */
  items: number | null;
  lastComplete: number | null;
  /** The sync's error, for `failed`. */
  error?: string;
}

/** Why an accepted shorter list was not applied, in the source's lastError (`fewer_items` names the list: see ListWords). */
const UNAPPLIED: Record<Exclude<NonNullable<AcceptanceOutcome["reason"]>, "fewer_items">, string> = {
  not_needed: "the list is not much shorter",
  incomplete: "the read was not complete",
  changed: "it would remove other documents than those accepted",
  settings_changed: "the source's settings changed",
  failed: "the sync failed",
};

/** How a list source's list is named in its lastError: an api source's items, a sitemap's or llms.txt's pages. */
interface ListWords {
  /** The sync's error for an empty list. */
  empty: string;
  /** Who listed them, and what: "the API returned … items". */
  returned: string;
  unit: string;
  /** "the API lists fewer items" */
  lists: string;
  /** The condition under which accepting the list is right. */
  really: string;
}

const LIST_WORDS: Record<NonNullable<ReturnType<typeof listedBy>>, ListWords> = {
  api: { empty: "the API returned no items", returned: "the API returned", unit: "items", lists: "the API lists", really: "the API really lists fewer items now" },
  sitemap: { empty: "sitemap contained no URLs", returned: "the sitemap listed", unit: "pages", lists: "the sitemap lists", really: "the sitemap really lists fewer pages now" },
  llms_txt: { empty: "llms.txt contained no links", returned: "llms.txt listed", unit: "pages", lists: "llms.txt lists", really: "llms.txt really lists fewer pages now" },
};

/** The words of a list source; null for other sources. */
function listWords(source: Pick<SourceRow, "type" | "url">): ListWords | null {
  const by = listedBy(source);
  return by && LIST_WORDS[by];
}

/**
 * The audit row of an accepted shorter list's outcome, written with the sync's result. It names the
 * admin who accepted it and carries the request id of that acceptance (whose own row is `sources.sync`).
 */
async function auditAcceptance(tx: Tx, tenantId: string, sourceId: string, accept: ShorterListAcceptance, o: AcceptanceOutcome, removed: number): Promise<void> {
  await recordAudit(tx, {
    tenant_id: tenantId,
    actor_type: accept.actor.type,
    actor_id: accept.actor.id,
    actor_name: accept.actor.name,
    action: o.applied ? "sources.shorter-list-applied" : "sources.shorter-list-not-applied",
    method: "POST",
    route: "/v1/admin/sources/{id}/sync",
    target_type: "sources",
    target_id: sourceId,
    status: 200,
    ip: null,
    user_agent: null,
    request_id: accept.requestId,
    trace_id: null,
    changes: {
      accepted: accept.items,
      items: o.items,
      lastComplete: o.lastComplete,
      removed,
      ...(o.reason ? { reason: o.reason } : {}),
      ...(o.error ? { error: o.error } : {}),
    },
  });
}

/**
 * The documents of the source not in `keep` (what accepting a refused list removes): how many, a digest of
 * their ids, and a few of their titles in natural order (numbers by value: "n. 4" before "n. 10").
 */
async function removable(tx: Tx, sourceId: string, keep: string[]): Promise<{ toRemove: number; digest: string; titles: string[] }> {
  const [row] = await tx<{ n: number; digest: string }[]>`
    SELECT count(*)::int AS n, md5(coalesce(string_agg(external_id, E'\\n' ORDER BY external_id COLLATE "C"), '')) AS digest
    FROM documents WHERE source_id = ${sourceId} AND NOT (external_id = ANY(${keep}))`;
  // Each run of digits sorts by its length (leading zeros aside) then its digits; equal titles by id.
  const titles = await tx<{ title: string }[]>`
    SELECT left(d.title, 200) AS title FROM documents d
    WHERE d.source_id = ${sourceId} AND NOT (d.external_id = ANY(${keep}))
    ORDER BY (
      SELECT string_agg(CASE WHEN m[1] ~ '^[0-9]' THEN lpad(length(ltrim(m[1], '0'))::text, 3, '0') || ltrim(m[1], '0') ELSE m[1] END, '' ORDER BY n)
      FROM regexp_matches(left(d.title, 200), '[0-9]+|[^0-9]+', 'g') WITH ORDINALITY AS r(m, n)
    ), d.title, d.external_id COLLATE "C"
    LIMIT 5`;
  return { toRemove: row?.n ?? 0, digest: row?.digest ?? "", titles: titles.map((t) => t.title) };
}

/** How many documents the source holds. */
async function heldDocuments(sql: Sql, sourceId: string): Promise<number> {
  const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM documents WHERE source_id = ${sourceId}`;
  return row?.n ?? 0;
}

/** Keeps the list a failed sync refused (or forgets the one an earlier sync refused), the rest of the state as it is. */
async function saveRefusal(tx: Tx, sourceId: string, refused: ApiSyncState["refused"] | null): Promise<void> {
  await tx`
    UPDATE knowledge_sources
    SET sync_state = NULLIF((coalesce(sync_state, '{}'::jsonb) - 'refused') || ${tx.json((refused ? { refused } : {}) as never)}::jsonb, '{}'::jsonb)
    WHERE id = ${sourceId}`;
}

/** Validators stay valid while the url, settings, item limit, headers, readers and chunker are the same. */
function apiStateKey(source: SourceRow): string {
  return sha256Hex(JSON.stringify([API_READER_VERSION, PAGE_READER_VERSION, CHUNKER_VERSION, source.url, source.config, source.max_pages, source.secret_headers_enc ?? ""]));
}

async function documentsDigest(sql: Tx, sourceId: string): Promise<string> {
  const [row] = await sql<{ digest: string }[]>`
    SELECT md5(coalesce(string_agg(external_id || ':' || content_hash, E'\\n' ORDER BY external_id), '')) AS digest
    FROM documents WHERE source_id = ${sourceId}`;
  return row?.digest ?? "";
}

/** What a sync that succeeded leaves for the next ones (see ApiSyncState): replaces the whole state. */
async function saveApiState(
  tx: Tx,
  sourceId: string,
  validators: { key: string; pages: ApiPageRecord[] } | null,
  good: { goodItems: number; scope: string | undefined } | null,
  refused: ApiSyncState["refused"] | null,
  partial: ApiSyncState["partial"] | null = null,
): Promise<void> {
  // Without validators from the API there is nothing to ask next time.
  const useful = validators?.pages.some((p) => p.etag || p.lastModified);
  const saved: ApiSyncState = {
    ...(validators && useful ? { ...validators, documents: await documentsDigest(tx, sourceId) } : {}),
    ...(good ? { goodItems: good.goodItems, ...(good.scope ? { scope: good.scope } : {}) } : {}),
    ...(refused ? { refused } : {}),
    ...(partial ? { partial } : {}),
  };
  await tx`UPDATE knowledge_sources SET sync_state = ${Object.keys(saved).length ? tx.json(saved as never) : null} WHERE id = ${sourceId}`;
}

interface KnownPage {
  etag: string | null;
  last_modified: string | null;
  external_id: string;
  content_hash: string;
  links: string[];
}

/** A page fetch that failed; `gone` (404, 410, or now behind a sign-in: 401, 403) means its old copy must go. */
class PageFailure extends Error {
  constructor(
    message: string,
    readonly gone: boolean,
  ) {
    super(message);
  }
}

/**
 * The documents a url stored in earlier crawls: through its page record (also after a redirect or
 * under a canonical url), and by the document's own url (pages stored before such records were kept).
 */
async function storedIds(sql: Sql, sourceId: string, url: string): Promise<string[]> {
  const rows = await sql<{ external_id: string }[]>`
    SELECT external_id FROM documents WHERE source_id = ${sourceId} AND url = ${url}
    UNION SELECT external_id FROM page_validators WHERE source_id = ${sourceId} AND url = ${url}`;
  return rows.map((r) => r.external_id);
}

/**
 * A read in part: removes the documents whose own address is one of `urls` (pages found gone), but none in `keep`,
 * and those pages' records. A gone address that stored another document (its canonical page, a redirect's target)
 * loses only its record: that page may still be there, past where this read stopped. Returns how many documents went.
 */
async function removeGone(tx: Tx, sourceId: string, urls: string[], keep: string[]): Promise<number> {
  const kept = new Set(keep);
  const ids = (await tx<{ external_id: string }[]>`SELECT external_id FROM documents WHERE source_id = ${sourceId} AND url = ANY(${urls})`)
    .map((r) => r.external_id)
    .filter((id) => !kept.has(id));
  await tx`DELETE FROM page_validators WHERE source_id = ${sourceId} AND (url = ANY(${urls}) OR external_id = ANY(${ids}))`;
  return ids.length ? (await tx`DELETE FROM documents WHERE source_id = ${sourceId} AND external_id = ANY(${ids})`).count : 0;
}

/** What stored a page's document, the page reader and the chunker, as one number (page_validators.reader). */
const storedBy = () => PAGE_READER_VERSION * 1000 + CHUNKER_VERSION;

/**
 * The validators of a page stored by the current reader and chunker, while its document still holds the
 * content this page stored (another page or a push may have replaced it since).
 */
async function knownPage(sql: Sql, sourceId: string, url: string): Promise<KnownPage | null> {
  const [row] = await sql<KnownPage[]>`
    SELECT v.etag, v.last_modified, v.external_id, v.content_hash, v.links FROM page_validators v
    WHERE v.source_id = ${sourceId} AND v.url = ${url} AND v.reader = ${storedBy()}
      AND EXISTS (SELECT 1 FROM documents d WHERE d.source_id = v.source_id AND d.external_id = v.external_id
                    AND d.content_hash = v.content_hash)`;
  return row ?? null;
}



/**
 * Remember which document a url stored, and (when `replayable`) its validators for the next sync,
 * bound to the content it stored; a url that stored nothing is forgotten.
 */
async function rememberPage(
  sql: Tx,
  sourceId: string,
  url: string,
  stored: { externalId: string; hash: string } | null,
  replayable: boolean,
  links: string[],
  headers: Record<string, string>,
): Promise<void> {
  const etag = (replayable && headers["etag"]) || null;
  const lastModified = (replayable && headers["last-modified"]) || null;
  if (!etag && !lastModified) links = [];
  if (!stored) {
    await sql`DELETE FROM page_validators WHERE source_id = ${sourceId} AND url = ${url}`;
    return;
  }
  await sql`
    INSERT INTO page_validators (source_id, url, etag, last_modified, external_id, content_hash, links, reader)
    VALUES (${sourceId}, ${url}, ${etag}, ${lastModified}, ${stored.externalId}, ${stored.hash}, ${sql.json(links)}, ${storedBy()})
    ON CONFLICT (source_id, url) DO UPDATE SET etag = EXCLUDED.etag, last_modified = EXCLUDED.last_modified,
      external_id = EXCLUDED.external_id, content_hash = EXCLUDED.content_hash, links = EXCLUDED.links,
      reader = EXCLUDED.reader, updated_at = now()`;
}

/** The most sitemap files one sync reads (a sitemap index and the files it lists). */
export const MAX_SITEMAP_FILES = 50;

/**
 * The pages a sitemap lists, in its order and once each, up to `max`; for a sitemap index, those of the files it
 * lists, in order, reading at most MAX_SITEMAP_FILES files. `more`: it lists more pages than `max` (once `max` pages
 * are listed, the files left are read only until one more page turns up, and one that cannot be read counts as
 * more); `filesLeft`: files the index lists were not read. Either leaves the list incomplete. Before that, a file
 * that answers an error fails the read; with `skipGone`, one the site no longer has (404, 410) lists nothing instead.
 * With `accept`, only the pages it takes are listed and counted against `max`.
 */
async function collectSitemapUrls(
  root: string,
  max: number,
  opts: { allowPrivate: boolean },
  { skipGone = false, accept }: { skipGone?: boolean; accept?: (url: string) => boolean } = {},
): Promise<{ urls: string[]; more: boolean; filesLeft: boolean }> {
  const urls: string[] = [];
  const listed = new Set<string>();
  const pending = [root];
  const visited = new Set<string>();
  let more = false;
  while (pending.length && !more) {
    if (!visited.has(pending[0]!) && visited.size >= MAX_SITEMAP_FILES) break;
    const next = pending.shift()!;
    if (visited.has(next)) continue;
    visited.add(next);
    let parsed: ReturnType<typeof parseSitemap>;
    try {
      const res = await safeFetch(next, { ...opts, accept: "application/xml,text/xml,*/*;q=0.5" });
      if (skipGone && (res.status === 404 || res.status === 410)) continue;
      if (res.status >= 400) throw new Error(`sitemap HTTP ${res.status}`);
      parsed = parseSitemap(res.body);
    } catch (err) {
      // Once `max` pages are listed, a file is read only to tell whether more follow: one that cannot be read leaves
      // that unknown (the list is taken as longer), rather than failing a read that has its pages.
      if (urls.length < max) throw err;
      more = true;
      break;
    }
    pending.push(...parsed.sitemaps);
    for (const u of parsed.urls) {
      if (listed.has(u) || (accept && !accept(u))) continue;
      if (urls.length >= max) {
        more = true;
        break;
      }
      listed.add(u);
      urls.push(u);
    }
  }
  return { urls, more, filesLeft: !more && pending.some((p) => !visited.has(p)) };
}

/** Queue a crawl for every source whose sync interval has elapsed (none next to a sync queued meanwhile). Returns how many were queued. */
export async function scheduleDueSyncs(sql: Sql): Promise<number> {
  let queued = 0;
  for (const src of await dueSources(sql)) if (await queueSourceSync(sql, src.tenant_id, src.id)) queued++;
  return queued;
}
