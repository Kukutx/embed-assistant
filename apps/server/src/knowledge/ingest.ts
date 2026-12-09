import { randomUUID } from "node:crypto";
import { emitWebhook } from "../webhooks/webhooks.js";
import type { Logger } from "pino";
import type { Sql } from "../db/pool.js";
import { dueSources, feedSettingsOf, getSource, isPushedSource, setSourceStatus, type SourceRow } from "../db/store.js";
import { enqueueJob } from "./jobs.js";
import { sha256Hex } from "../lib/crypto.js";
import { newId } from "../lib/ids.js";
import type { EmbeddingModel } from "../models/types.js";
import { chunkText } from "./chunk.js";
import { extractDocument, parseLlmsTxt, UnsupportedDocumentError } from "./extract.js";
import { crawl, crawlScope, fetchRobots, inScope, normalizeUrl, robotsAllows } from "./crawl.js";
import { API_READER_VERSION, bodyFieldsLabel, openHeaders, syncApi, type ApiPageRecord } from "./connectors/jsonApi.js";
import { parseSitemap } from "./html.js";
import { blockedBy, conditionalHeaders, safeFetch } from "./safeFetch.js";
import { privateNetworkMessage } from "../lib/outbound.js";
import { sourceChanged, sourceSuggests } from "../suggestions/queue.js";
import { dropStaleItems, FEED_MAX_ITEMS, feedChanged, feedItems, readFeed, shownPrint, skippedNote, storeFeedItems, touchFeedItems } from "../suggestions/feed.js";
import { toSearchText } from "./tokenize.js";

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

/** What a document's content hash covers (dates are not part of it). */
export const documentHash = (doc: Pick<DocumentPayload, "title" | "url" | "content">) => sha256Hex(`${doc.title}\n${doc.url ?? ""}\n${doc.content}`);

/** A document's chunks and their vectors, computed before a transaction that writes many: embedding calls take time. */
export interface PreparedDocument {
  hash: string;
  model: string | null;
  chunks: ReturnType<typeof chunkText>;
  vectors: number[][] | null;
}

async function embedChunks(deps: Pick<IngestDeps, "embeddings" | "log">, doc: Pick<DocumentPayload, "externalId" | "title">, chunks: ReturnType<typeof chunkText>): Promise<number[][] | null> {
  if (!deps.embeddings || !chunks.length) return null;
  try {
    return await deps.embeddings.embed(chunks.map((c) => `${c.heading ?? doc.title}\n${c.content}`));
  } catch (err) {
    // Keyword search still works; log and continue rather than failing the document.
    deps.log.warn({ err, doc: doc.externalId }, "embedding failed; storing chunks without vectors");
    return null;
  }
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
  const vectors = ready ? ready.vectors : await embedChunks(deps, doc, chunks);
  // The vector index is built in the background, on a connection of its own. A caller's transaction
  // already holds one pool connection, so with `within` the caller starts it after commit (vectorDim):
  // taking a second connection here could exhaust the pool.
  const vectorDim = vectors?.[0]?.length ?? null;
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
    const rows = await sql<{ id: string; text: string }[]>`
      SELECT c.id, coalesce(c.heading, d.title) || E'\n' || c.content AS text
      FROM chunks c JOIN documents d ON d.id = c.document_id
      WHERE c.embedding_model IS DISTINCT FROM ${embeddings.model}
      ORDER BY c.id LIMIT ${Math.min(batch, max - done)}`;
    if (!rows.length) break;
    let vectors: number[][];
    try {
      vectors = await embeddings.embed(rows.map((r) => r.text));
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
 * Crawl a url, sitemap (or llms.txt) or website source. Documents not seen in a successful crawl are removed.
 *
 * One sync per source at a time, across workers and processes. A sync claims its source with a lease
 * row and renews it while it runs, so no database connection is held for the whole run (a pool of one
 * connection keeps working). A sync that finds a live lease leaves the running one to finish.
 */
export async function ingestSource(deps: IngestDeps, tenantId: string, sourceId: string): Promise<void> {
  const holder = randomUUID();
  const [claim] = await deps.sql<{ holder: string }[]>`
    INSERT INTO source_sync_leases (source_id, holder, expires_at)
    SELECT id, ${holder}, now() + ${SYNC_LEASE_SECONDS} * interval '1 second' FROM knowledge_sources WHERE id = ${sourceId}
    ON CONFLICT (source_id) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
      WHERE source_sync_leases.expires_at < now()
    RETURNING holder`;
  if (!claim) {
    deps.log.info({ sourceId }, "ingest: a sync of this source is already running (or the source is gone)");
    return;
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
    await ingestSourceLocked(deps, tenantId, sourceId, guard);
  } catch (err) {
    // Lost before the run's own error handling (e.g. on the first status write): stop quietly too.
    if (!(err instanceof SyncLeaseLost)) throw err;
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

async function ingestSourceLocked(deps: IngestDeps, tenantId: string, sourceId: string, lease: LeaseGuard): Promise<void> {
  const source = await getSource(deps.sql, tenantId, sourceId);
  if (!source) return;
  if (isPushedSource(source.type)) {
    await lease.write((tx) => setSourceStatus(tx, tenantId, sourceId, "succeeded"));
    return;
  }
  if (source.type === "suggestions") return syncFeed(deps, source, lease);
  await lease.write((tx) => setSourceStatus(tx, tenantId, sourceId, "running"));
  const fetchOpts = { allowPrivate: deps.allowPrivate };
  try {
    const seen = new Set<string>();
    /** Documents of pages that failed this time (not gone): kept as they were, not pruned. */
    const kept = new Set<string>();
    /** The content hash each document seen in this crawl holds. */
    const hashes = new Map<string, string>();
    let keepAll = false;
    let failures = 0;
    let attempted = 0;
    /** Links found by a website crawl that are gone or need a sign-in: skipped, not failures. */
    let skipped = 0;
    /** A page was refused for being on a private network (INGEST_ALLOW_PRIVATE_NETWORKS is off). */
    let privateRefused = false;
    const startUrl = source.type === "website" ? normalizeUrl(source.url!) : null;
    /** api sources: the settings the read used, and its requests when it was complete. */
    let apiKey: string | null = null;
    let apiPages: ApiPageRecord[] | null = null;
    let apiState: ApiSyncState | null = null;
    let apiItems = 0;
    /** api sources: the item count this sync was measured against. */
    let apiMeasure: { goodItems: number; scope: string } | null = null;
    /** api sources: what the operator should know about this sync (the source's lastError). */
    const notes: string[] = [];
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
          deps.log.info({ url, status: res.status }, "ingest: linked page skipped");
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
        // Which document the page stored is always remembered (a later failure of this url keeps it);
        // its validators only for a page read without a redirect, with all its links.
        const links = page.links ?? [];
        const stored = storedHash ? { externalId, hash: storedHash } : null;
        const replayable = res.url === url && links.length <= MAX_REPLAY_LINKS;
        await lease.write((tx) => rememberPage(tx, sourceId, url, stored, replayable, links, res.headers));
        return links;
      } catch (err) {
        if (err instanceof SyncLeaseLost) throw err;
        failures++;
        if (isPrivateRefusal(err)) privateRefused = true;
        deps.log.warn({ url, err: (err as Error).message }, "ingest: page failed");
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
      const state = source.sync_state as ApiSyncState | null;
      apiState = state;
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
        await lease.write((tx) => setSourceStatus(tx, tenantId, sourceId, "succeeded"));
        deps.log.info({ sourceId, requests: result.pages?.length }, "ingest: api source unchanged (304 Not Modified)");
        await emitWebhook(deps.sql, tenantId, "source.synced", { sourceId, status: "succeeded", unchanged: true, failures: 0, skipped: 0 }).catch(() => {});
        return;
      }
      apiPages = result.pages;
      apiItems = result.items;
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
      }
      if (result.items === 0) throw new Error("the API returned no items");
      // A much shorter list than last time (an API answering 200 with a partial list) removes nothing.
      // The measure is the last good sync with the same settings; for a source synced before this
      // guard existed, the documents it holds.
      const scope = apiScopeKey(source);
      const stored = Number(source.document_count ?? 0);
      apiMeasure =
        state?.goodItems !== undefined ? (state.scope === scope ? { goodItems: state.goodItems, scope } : null) : stored ? { goodItems: stored, scope } : null;
      const baseline = apiMeasure?.goodItems;
      if (!result.pageError && baseline && result.items < baseline * SHRINK_LIMIT) {
        keepAll = true;
        const note = `the API returned ${result.items} items, less than half of the ${baseline} of the last complete sync, so nothing was removed (if the API really has fewer items now, change the source's settings to accept it)`;
        notes.push(note);
        deps.log.warn({ sourceId, items: result.items, baseline }, `ingest: ${note}`);
      }
    } else if (source.type === "website") {
      const scope = crawlScope(source.url!);
      const robots = await fetchRobots(scope.origin, fetchOpts);
      const allowed = (u: string) => inScope(u, scope) && robotsAllows(robots, new URL(u).pathname + new URL(u).search);
      // Pages listed in the site's sitemaps are crawled too (orphans that no link reaches).
      const fromSitemaps: string[] = [];
      for (const sm of robots.sitemaps.slice(0, 5)) {
        fromSitemaps.push(...(await collectSitemapUrls(sm, source.max_pages, fetchOpts).catch(() => [])));
      }
      await crawl([source.url!, ...fromSitemaps], { maxPages: source.max_pages, accept: (u) => u === normalizeUrl(source.url!) || allowed(u) }, visit);
    } else {
      let pages: string[];
      if (source.type === "url") {
        pages = [source.url!];
      } else if (/\/llms(-full)?\.txt$/i.test(new URL(source.url!).pathname)) {
        // llms.txt: a markdown index of the pages that matter, often with .md versions.
        const res = await safeFetch(source.url!, { ...fetchOpts, accept: "text/markdown,text/plain,*/*;q=0.5" });
        if (res.status >= 400) throw new Error(`llms.txt HTTP ${res.status}`);
        pages = parseLlmsTxt(res.body, res.url).slice(0, source.max_pages);
        if (pages.length === 0) throw new Error("llms.txt contained no links");
      } else {
        pages = await collectSitemapUrls(source.url!, source.max_pages, fetchOpts);
        if (pages.length === 0) throw new Error("sitemap contained no URLs");
      }
      const queue = [...pages];
      const worker = async () => {
        for (let url = queue.shift(); url; url = queue.shift()) await visit(url);
      };
      await Promise.all(Array.from({ length: 4 }, worker));
    }

    lease.check(); // a lapsed lease ends the run before pruning or reporting
    if (seen.size === 0) throw new Error(`no pages could be ingested (${failures} failed)${privateRefused ? `: ${privateNetworkMessage("INGEST_ALLOW_PRIVATE_NETWORKS")}` : ""}`);
    // Only prune when most pages succeeded, so a flaky crawl doesn't wipe the index.
    // Many sign-in walls at once look like a blocked crawler rather than private pages: keep the index then.
    const prune = !keepAll && failures <= attempted * 0.2 && skipped <= attempted * 0.5;
    // Pruning and the final status are written under the lease, in one transaction.
    await lease.write(async (tx) => {
      if (prune) {
        const keep = [...seen, ...kept];
        await tx`DELETE FROM documents WHERE source_id = ${sourceId} AND NOT (external_id = ANY(${keep}))`;
        await tx`DELETE FROM page_validators WHERE source_id = ${sourceId} AND NOT (external_id = ANY(${keep}))`;
      }
      if (source.type === "api") {
        // The item count of a sync that removed what was gone is the next syncs' measure.
        const previous = apiState?.goodItems !== undefined ? { goodItems: apiState.goodItems, scope: apiState.scope } : null;
        const good = prune ? { goodItems: apiItems, scope: apiScopeKey(source) } : (apiMeasure ?? previous);
        // Validators for the next sync only after a complete, clean read whose documents are all stored.
        await saveApiState(tx, sourceId, apiKey && apiPages && prune && !failures ? { key: apiKey, pages: apiPages } : null, good);
      }
      const note = source.type === "api" ? notes.join("; ").slice(0, 1000) || null : failures ? `${failures} page(s) failed` : null;
      await setSourceStatus(tx, tenantId, sourceId, "succeeded", note);
    });
    await emitWebhook(deps.sql, tenantId, "source.synced", { sourceId, status: "succeeded", pages: seen.size, failures, skipped }).catch(() => {});
  } catch (err) {
    // The sync that took over reports the source's status; this one only stops.
    const stop = (e: SyncLeaseLost) => deps.log.warn({ sourceId }, `ingest: ${e.message}`);
    if (err instanceof SyncLeaseLost) return stop(err);
    // A sitemap or llms.txt on a private network: name the setting rather than the guard's words.
    const message = (isPrivateRefusal(err) ? privateNetworkMessage("INGEST_ALLOW_PRIVATE_NETWORKS") : (err as Error).message).slice(0, 500);
    try {
      await lease.write((tx) => setSourceStatus(tx, tenantId, sourceId, "failed", message));
    } catch (fenceErr) {
      if (fenceErr instanceof SyncLeaseLost) return stop(fenceErr);
      throw fenceErr;
    }
    await emitWebhook(deps.sql, tenantId, "source.synced", { sourceId, status: "failed", error: message }).catch(() => {});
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
 * Version of the page reader (HTML to text, chunking). Bump it when a change alters what a page
 * yields, so re-syncs read every page again instead of trusting 304 Not Modified.
 */
export const PAGE_READER_VERSION = 4;
/** Pages with more links than this are always fetched in full, so a 304 never replays a cut list. */
const MAX_REPLAY_LINKS = 2000;

/** A sync that reads fewer than this share of the items of the last complete one removes nothing. */
const SHRINK_LIMIT = 0.5;

/** What an api source remembers between syncs (knowledge_sources.sync_state). */
interface ApiSyncState {
  /** Validators of the last complete, clean read, when the API sent some: hash of the settings, limits and readers it used. */
  key?: string;
  pages?: ApiPageRecord[];
  /** Digest of the documents that read left (external id and content hash). */
  documents?: string;
  /** Items read by the last sync that removed what was gone, and the settings it read with. */
  goodItems?: number;
  scope?: string;
}

/** Validators stay valid while the url, settings, item limit, headers and readers are the same. */
function apiStateKey(source: SourceRow): string {
  return sha256Hex(JSON.stringify([API_READER_VERSION, PAGE_READER_VERSION, source.url, source.config, source.max_pages, source.secret_headers_enc ?? ""]));
}

/** The item count of the last good sync is compared only while the address, settings and item limit stay the same. */
function apiScopeKey(source: SourceRow): string {
  return sha256Hex(JSON.stringify([source.url, source.config, source.max_pages]));
}

async function documentsDigest(sql: Tx, sourceId: string): Promise<string> {
  const [row] = await sql<{ digest: string }[]>`
    SELECT md5(coalesce(string_agg(external_id || ':' || content_hash, E'\\n' ORDER BY external_id), '')) AS digest
    FROM documents WHERE source_id = ${sourceId}`;
  return row?.digest ?? "";
}

async function saveApiState(
  tx: Tx,
  sourceId: string,
  validators: { key: string; pages: ApiPageRecord[] } | null,
  good: { goodItems: number; scope: string | undefined } | null,
): Promise<void> {
  // Without validators from the API there is nothing to ask next time.
  const useful = validators?.pages.some((p) => p.etag || p.lastModified);
  const saved: ApiSyncState = {
    ...(validators && useful ? { ...validators, documents: await documentsDigest(tx, sourceId) } : {}),
    ...(good ? { goodItems: good.goodItems, ...(good.scope ? { scope: good.scope } : {}) } : {}),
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
 * The validators of a page stored by the current reader, while its document still holds the content
 * this page stored (another page or a push may have replaced it since).
 */
async function knownPage(sql: Sql, sourceId: string, url: string): Promise<KnownPage | null> {
  const [row] = await sql<KnownPage[]>`
    SELECT v.etag, v.last_modified, v.external_id, v.content_hash, v.links FROM page_validators v
    WHERE v.source_id = ${sourceId} AND v.url = ${url} AND v.reader = ${PAGE_READER_VERSION}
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
    VALUES (${sourceId}, ${url}, ${etag}, ${lastModified}, ${stored.externalId}, ${stored.hash}, ${sql.json(links)}, ${PAGE_READER_VERSION})
    ON CONFLICT (source_id, url) DO UPDATE SET etag = EXCLUDED.etag, last_modified = EXCLUDED.last_modified,
      external_id = EXCLUDED.external_id, content_hash = EXCLUDED.content_hash, links = EXCLUDED.links,
      reader = EXCLUDED.reader, updated_at = now()`;
}

async function collectSitemapUrls(
  root: string,
  max: number,
  opts: { allowPrivate: boolean },
): Promise<string[]> {
  const urls: string[] = [];
  const pending = [root];
  const visited = new Set<string>();
  while (pending.length && urls.length < max && visited.size < 50) {
    const next = pending.shift()!;
    if (visited.has(next)) continue;
    visited.add(next);
    const res = await safeFetch(next, { ...opts, accept: "application/xml,text/xml,*/*;q=0.5" });
    if (res.status >= 400) throw new Error(`sitemap HTTP ${res.status}`);
    const parsed = parseSitemap(res.body);
    pending.push(...parsed.sitemaps);
    for (const u of parsed.urls) {
      if (urls.length >= max) break;
      if (!urls.includes(u)) urls.push(u);
    }
  }
  return urls;
}

/** Queue a crawl for every source whose sync interval has elapsed. Returns how many were queued. */
export async function scheduleDueSyncs(sql: Sql): Promise<number> {
  const due = await dueSources(sql);
  for (const src of due) {
    await setSourceStatus(sql, src.tenant_id, src.id, "queued");
    await enqueueJob(sql, src.tenant_id, "ingest_source", { sourceId: src.id });
  }
  return due.length;
}
