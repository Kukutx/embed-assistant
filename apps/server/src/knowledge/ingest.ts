import { randomUUID } from "node:crypto";
import { emitWebhook } from "../webhooks/webhooks.js";
import type { Logger } from "pino";
import type { Sql } from "../db/pool.js";
import { dueSources, getSource, isPushedSource, setSourceStatus, type SourceRow } from "../db/store.js";
import { enqueueJob } from "./jobs.js";
import { sha256Hex } from "../lib/crypto.js";
import { newId } from "../lib/ids.js";
import type { EmbeddingModel } from "../models/types.js";
import { chunkText } from "./chunk.js";
import { extractDocument, parseLlmsTxt, UnsupportedDocumentError } from "./extract.js";
import { crawl, crawlScope, fetchRobots, inScope, normalizeUrl, robotsAllows } from "./crawl.js";
import { parseSitemap } from "./html.js";
import { safeFetch } from "./safeFetch.js";
import { toSearchText } from "./tokenize.js";

export interface IngestDeps {
  sql: Sql;
  log: Logger;
  embeddings: EmbeddingModel | null;
  allowPrivate: boolean;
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

export async function upsertDocument(
  deps: IngestDeps,
  source: Pick<SourceRow, "id" | "tenant_id" | "access">,
  doc: DocumentPayload,
  fence?: WriteFence,
  /** Run every read and write in this transaction (the caller holds its locks and commits). */
  within?: import("postgres").TransactionSql<{}>,
): Promise<{ id: string; changed: boolean; hash: string; vectorDim?: number | null }> {
  const sql: Tx = within ?? deps.sql;
  const inTx = <T>(fn: (tx: import("postgres").TransactionSql<{}>) => Promise<T>): Promise<T> =>
    within ? fn(within) : (deps.sql.begin(fn) as Promise<T>);
  const published = doc.published ?? null;
  const modified = doc.modified ?? null;
  // Dates are not part of the hash: a date-only change updates the row without re-chunking or re-embedding.
  const hash = sha256Hex(`${doc.title}\n${doc.url ?? ""}\n${doc.content}`);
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

  const chunks = chunkText(doc.content, doc.title);
  let vectors: number[][] | null = null;
  if (deps.embeddings && chunks.length) {
    try {
      vectors = await deps.embeddings.embed(chunks.map((c) => `${c.heading ?? doc.title}\n${c.content}`));
    } catch (err) {
      // Keyword search still works; log and continue rather than failing the document.
      deps.log.warn({ err, doc: doc.externalId }, "embedding failed; storing chunks without vectors");
    }
  }
  // The vector index is created once per dimension and process, on a connection of its own. A
  // caller's transaction already holds one pool connection, so with `within` the caller creates it
  // after commit (vectorDim): waiting here for a second connection could exhaust the pool.
  const vectorDim = vectors?.[0]?.length ?? null;
  if (!within) await ensureVectorIndex(deps.sql, vectorDim);

  return inTx(async (tx) => {
    await fence?.(tx);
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
                ${toSearchText(`${doc.title} ${c.heading ?? ""} ${c.content}`)}, ${source.access},
                ${vec ? `[${vec.join(",")}]` : null}::vector, ${vec ? deps.embeddings!.model : null}, ${vec ? vec.length : null})`;
    }
    return { id: docId, changed: true, hash, vectorDim };
  });
}

/** One partial HNSW index per embedding dimension (models can change without a migration). */
export async function ensureVectorIndex(sql: Sql, dim: number | null | undefined): Promise<void> {
  if (!dim || dim > MAX_HNSW_DIM || indexedDims.has(dim)) return;
  await sql.unsafe(
    `CREATE INDEX IF NOT EXISTS chunks_embedding_${dim} ON chunks USING hnsw ((embedding::vector(${dim})) vector_cosine_ops) WHERE embedding_dim = ${dim}`,
  );
  indexedDims.add(dim);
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
    await ensureVectorIndex(sql, vectors[0]?.length ?? null);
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
  try {
    await ingestSourceLocked(deps, tenantId, sourceId, guard);
  } catch (err) {
    // Lost before the run's own error handling (e.g. on the first status write): stop quietly too.
    if (!(err instanceof SyncLeaseLost)) throw err;
    deps.log.warn({ sourceId }, `ingest: ${err.message}`);
  } finally {
    clearInterval(renew);
    await deps.sql`DELETE FROM source_sync_leases WHERE source_id = ${sourceId} AND holder = ${holder}`.catch(() => {});
  }
}

async function ingestSourceLocked(deps: IngestDeps, tenantId: string, sourceId: string, lease: LeaseGuard): Promise<void> {
  const source = await getSource(deps.sql, tenantId, sourceId);
  if (!source) return;
  if (isPushedSource(source.type)) {
    await lease.write((tx) => setSourceStatus(tx, tenantId, sourceId, "succeeded"));
    return;
  }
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
    const startUrl = source.type === "website" ? normalizeUrl(source.url!) : null;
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

    if (source.type === "website") {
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
    if (seen.size === 0) throw new Error(`no pages could be ingested (${failures} failed)`);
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
      await setSourceStatus(tx, tenantId, sourceId, "succeeded", failures ? `${failures} page(s) failed` : null);
    });
    await emitWebhook(deps.sql, tenantId, "source.synced", { sourceId, status: "succeeded", pages: seen.size, failures, skipped }).catch(() => {});
  } catch (err) {
    // The sync that took over reports the source's status; this one only stops.
    const stop = (e: SyncLeaseLost) => deps.log.warn({ sourceId }, `ingest: ${e.message}`);
    if (err instanceof SyncLeaseLost) return stop(err);
    const message = (err as Error).message.slice(0, 500);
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

/**
 * Version of the page reader (HTML to text, chunking). Bump it when a change alters what a page
 * yields, so re-syncs read every page again instead of trusting 304 Not Modified.
 */
export const PAGE_READER_VERSION = 3;
/** Pages with more links than this are always fetched in full, so a 304 never replays a cut list. */
const MAX_REPLAY_LINKS = 2000;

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

export function conditionalHeaders(known: Pick<KnownPage, "etag" | "last_modified"> | null): Record<string, string> {
  const h: Record<string, string> = {};
  if (known?.etag) h["if-none-match"] = known.etag;
  if (known?.last_modified) h["if-modified-since"] = known.last_modified;
  return h;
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
