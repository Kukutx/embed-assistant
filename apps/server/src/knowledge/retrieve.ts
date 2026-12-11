import type { Logger } from "pino";
import type { Sql } from "../db/pool.js";
import type { Reranker } from "../models/rerank.js";
import type { EmbeddingModel, SourcePassage } from "../models/types.js";
import { indexedText, questionLines } from "./answerText.js";
import { noteKeywordOnlySearch } from "./searchHealth.js";
import { foldLanguage, queryTokens, searchTokens, termMatches, toTsQuery } from "./tokenize.js";

export interface RetrieveParams {
  tenantId: string;
  sourceIds: string[];
  /** Access tags of the asking session; chunks must share at least one. */
  access: string[];
  /** For the keyword search here. */
  query: string;
  /** What the search models (embeddings, reranker) get instead of `query`: masked when the assistant masks personal data. */
  modelQuery?: string;
  limit?: number;
  /**
   * Chunks this answer already gave the model: left out before ranking and the per-document limit,
   * so a follow-up search can reach a document's other sections instead of the same two again.
   */
  exclude?: string[];
}

interface Candidate {
  id: string;
  document_id: string;
  source_id: string;
  title: string;
  url: string | null;
  heading: string | null;
  content: string;
  published_at: string | null;
  modified_at: string | null;
  /** From an `answers` source: a verified answer written by the team. */
  verified: boolean;
  /** Cosine distance to the question (vector search only). */
  distance?: number;
}

const RRF_K = 60;
const PER_SOURCE_LIMIT = 24;
/** The chunks to leave out; an empty or missing id would make `<> ALL` leave out every row. */
const excluded = (p: { exclude?: string[] | undefined }) => (p.exclude ?? []).filter((id) => typeof id === "string" && id !== "");
/**
 * Enough of the question's distinct words are found: more than a third, so one word of a
 * three-word question is not enough (counted in whole numbers, without rounding).
 */
export const coversQuestion = (hit: number, words: number) => words > 0 && hit * 3 > words;
/** Whether a passage holds enough of the terms (coversQuestion), matched as the keyword search matches them. */
const coversTerms = (c: PassageText, terms: Set<string>) => {
  if (terms.size === 0) return false;
  const words = new Set(searchTokens(`${c.title} ${c.heading ?? ""} ${c.content}`));
  let hit = 0;
  for (const t of terms) if (termMatches(t, words)) hit++;
  return coversQuestion(hit, terms.size);
};

/**
 * The keyword hits of a search that could not search by meaning: those the question's words find, kept and ordered as
 * before, then those only its word forms find (queryTokens with the question's language: "documenti" as
 * "document…" finds "documentazione"), after them. A form also finds words that only share its start
 * ("pubblico" as "pubblic…" finds "pubblicazione"), so it adds passages and never moves one the words found.
 */
export function withWordForms<T extends PassageText & { id: string }>(found: T[], terms: string[], formsFound: T[], forms: string[]): T[] {
  const [words, wordForms] = [new Set(terms), new Set(forms)];
  const kept = found.filter((c) => coversTerms(c, words));
  const seen = new Set(kept.map((c) => c.id));
  return [...kept, ...formsFound.filter((c) => !seen.has(c.id) && coversTerms(c, wordForms))];
}
/** Fused candidates sent to the reranker, when one is configured. */
const RERANK_CANDIDATES = 20;
const RERANK_TIMEOUT_MS = 3000;

/** HNSW search settings, applied to each vector query (SET LOCAL). */
export interface VectorSearchOptions {
  /** Candidate list size (hnsw.ef_search). */
  efSearch: number;
  /** Keep scanning until enough rows pass the tenant, source and access filters (pgvector 0.8+). */
  iterativeScan: "relaxed_order" | "strict_order" | "off";
}

export const DEFAULT_VECTOR_SEARCH: VectorSearchOptions = { efSearch: 100, iterativeScan: "relaxed_order" };

/** The search models: embeddings for vector search, an optional reranker for the final order. */
export interface SearchModels {
  embeddings: EmbeddingModel | null;
  reranker?: Reranker | null;
  /** Vector hits less similar than this (cosine, 0-1) are dropped; with it, weak keyword hits are dropped too. 0 = off. */
  minSimilarity?: number;
  vectorSearch?: VectorSearchOptions | undefined;
}

/** The pgvector installed in the database, and whether it can scan the HNSW index iteratively. */
export interface VectorSupport {
  version: string | null;
  iterativeScan: boolean;
}

const vectorSupportOf = new WeakMap<Sql, Promise<VectorSupport>>();

/** Whether a pgvector version string is at least major.minor. */
export function versionAtLeast(version: string | null, major: number, minor: number): boolean {
  const m = /^(\d+)\.(\d+)/.exec(version ?? "");
  return !!m && (Number(m[1]) > major || (Number(m[1]) === major && Number(m[2]) >= minor));
}

/**
 * The pgvector version, read once per pool (at startup and before the first vector search).
 * Below 0.8 the HNSW index is filtered after the search, so a tenant with few chunks among many
 * may get fewer vector hits than it has: warn. A missing extension is read again next time (the
 * startup check can run before the migrations create it).
 */
export function vectorSupport(sql: Sql, log?: Logger): Promise<VectorSupport> {
  let p = vectorSupportOf.get(sql);
  if (!p) {
    p = (async () => {
      const [row] = await sql<{ version: string }[]>`SELECT extversion AS version FROM pg_extension WHERE extname = 'vector'`;
      const version = row?.version ?? null;
      const iterativeScan = versionAtLeast(version, 0, 8);
      if (version && !iterativeScan) {
        log?.warn(
          { pgvector: version },
          `pgvector ${version} is older than 0.8: filtered vector search may miss results when the database holds many tenants or sources; update the extension (ALTER EXTENSION vector UPDATE, after installing pgvector 0.8 or later)`,
        );
      }
      if (!version) vectorSupportOf.delete(sql);
      return { version, iterativeScan };
    })();
    // A failed read is tried again next time.
    p.catch(() => vectorSupportOf.delete(sql));
    vectorSupportOf.set(sql, p);
  }
  return p;
}

/** How many of the most recently published documents a question about "the latest" adds. */
const RECENT_DOCUMENTS = 6;

/** Words asking for the newest items, per supported language (matched as whole words, CJK as text). */
const RECENCY_WORDS = [
  // Italian
  "ultime", "ultimi", "recenti", "recente", "recentemente", "novità", "nuove", "nuovi",
  // English
  "latest", "recent", "recently", "newest",
  // German
  "neueste", "neuesten", "neuste", "neusten", "aktuelle", "aktuellen", "neuigkeiten",
  // Spanish
  "últimas", "últimos", "recientes", "reciente", "novedades",
  // French
  "dernières", "derniers", "récentes", "récents", "récent", "nouveautés",
];
const RECENCY_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${RECENCY_WORDS.join("|")})(?![\\p{L}\\p{N}])|what['’]?s new|最新|最近`, "u");

/** Dates (ISO text) before the day after tomorrow: items dated in the future (events) are not "latest". */
const recentBefore = (now = Date.now()) => new Date(now + 2 * 86_400_000).toISOString().slice(0, 10);

/** The question asks for the most recent items ("ultime notizie", "latest news", "最新消息"). */
export function recencyIntent(query: string): boolean {
  return RECENCY_RE.test(query.normalize("NFC").toLowerCase());
}

/** How many of the best matches show which sources a question about "the latest" is about. */
const RECENCY_SIGNAL = 8;

/**
 * The sources a question about "the latest" is about, so the newest items of other sources (services,
 * events) do not crowd out the ones asked about. Of the best RECENCY_SIGNAL matched documents with a
 * publication date before `before`, the source with the highest summed score (all of them on a tie).
 * Null without such matches: then every source counts.
 */
export function recencySources(fused: { c: Pick<Candidate, "document_id" | "source_id" | "published_at">; score: number }[], before: string): string[] | null {
  const weight = new Map<string, number>();
  const seen = new Set<string>();
  for (const { c, score } of fused) {
    if (seen.size >= RECENCY_SIGNAL) break;
    if (!c.published_at || c.published_at >= before || seen.has(c.document_id)) continue;
    seen.add(c.document_id);
    weight.set(c.source_id, (weight.get(c.source_id) ?? 0) + score);
  }
  if (!weight.size) return null;
  const top = Math.max(...weight.values());
  return [...weight].filter(([, w]) => w === top).map(([source]) => source);
}

/**
 * The newest documents of these sources dated before `before` that the caller may read, one passage each. Documents of
 * the same date go in the order of their address or key, as passages that rank the same do in the searches.
 */
function newestDocuments(sql: Sql, log: Logger, p: RetrieveParams, sourceIds: string[], before: string): Promise<Candidate[]> {
  return sql<Candidate[]>`
    SELECT c.id, d.id AS document_id, d.source_id, d.title, d.url, c.heading, c.content, d.published_at, d.modified_at, EXISTS (SELECT 1 FROM verified_answers va WHERE va.document_id = d.id) AS verified
    FROM documents d
    CROSS JOIN LATERAL (
      SELECT c.id, c.heading, c.content FROM chunks c
      WHERE c.document_id = d.id AND c.access && ${p.access} AND c.id <> ALL(${excluded(p)}::text[]) ORDER BY c.ord LIMIT 1) c
    WHERE d.tenant_id = ${p.tenantId} AND d.source_id = ANY(${sourceIds})
      AND d.published_at IS NOT NULL AND d.published_at < ${before}
    ORDER BY d.published_at DESC, d.external_id COLLATE "C", d.source_id COLLATE "C", d.id
    LIMIT ${RECENT_DOCUMENTS}`.catch((err: unknown) => {
    log.warn({ err: (err as Error).message }, "recent documents search failed");
    return [] as Candidate[];
  });
}

/** A source searched for the question, with the description its admin wrote. */
export interface DescribedSource {
  id: string;
  description: string;
  /** Cosine similarity of the question to the description; null without a vector from the search's embeddings model. */
  similarity: number | null;
}

/** At most this many passages of the source a question is about move up (fewer when fewer passages are asked for). */
const TOPIC_LIFT = 2;
/** That source counts only when one of its passages is among this many best matches of the search. */
const TOPIC_WINDOW = 10;

/**
 * Described sources with a passage among the first TOPIC_WINDOW matches of a search, ranked there
 * above every passage of the sources without a description: descriptions tell described sources
 * apart, and do not take a question away from a source without one that the search ranks higher.
 */
export function leadingSources(list: Pick<Candidate, "id" | "source_id">[], described: Set<string>, found: (c: Pick<Candidate, "id">) => boolean): Set<string> {
  const out = new Set<string>();
  for (const c of list.filter(found).slice(0, TOPIC_WINDOW)) {
    if (!described.has(c.source_id)) break;
    out.add(c.source_id);
  }
  return out;
}

/** The searched sources that have a description, with their similarity to the question's vector when there is one. */
export async function describedSources(sql: Sql, log: Logger, p: RetrieveParams, queryVector: Promise<number[] | null>, model: string | null): Promise<DescribedSource[]> {
  // Descriptions are compared with each other: one source has nothing to be told apart from.
  if (p.sourceIds.length < 2) return [];
  try {
    const vec = await queryVector.catch(() => null);
    if (!vec || !model) {
      return await sql<DescribedSource[]>`
        SELECT id, description, NULL::float8 AS similarity FROM knowledge_sources
        WHERE tenant_id = ${p.tenantId} AND id = ANY(${p.sourceIds}) AND description IS NOT NULL`;
    }
    // Inlined like the vector search's dimension; compared only with a vector of this model and
    // dimension, embedded from the current text.
    const dim = sql.unsafe(String(vec.length));
    const literal = `[${vec.join(",")}]`;
    return await sql<DescribedSource[]>`
      SELECT s.id, s.description,
        CASE WHEN e.embedding_model = ${model} AND e.embedding_dim = ${vec.length} AND e.description = s.description
          THEN 1 - (e.embedding::vector(${dim}) <=> ${literal}::vector(${dim})) END AS similarity
      FROM knowledge_sources s LEFT JOIN source_description_embeddings e ON e.source_id = s.id
      WHERE s.tenant_id = ${p.tenantId} AND s.id = ANY(${p.sourceIds}) AND s.description IS NOT NULL`;
  } catch (err) {
    log.warn({ err: (err as Error).message }, "source descriptions could not be read; searching without them");
    return [];
  }
}

/**
 * The sources a question is about, by their descriptions: the ones closest to the question (all of
 * them on a tie). Close by the embeddings when every description has a vector from the search's
 * model; otherwise by how many of the question's words the description has, which must be more
 * than a third of them, as for a keyword hit. Descriptions are compared with each other, so none
 * counts until at least two sources have one.
 */
export function topicSources(described: DescribedSource[], tokens: string[]): string[] {
  if (described.length < 2) return [];
  let scored: [string, number][];
  if (described.every((d) => d.similarity !== null)) {
    scored = described.map((d) => [d.id, Number(d.similarity)]);
  } else {
    const question = new Set(tokens);
    if (!question.size) return [];
    scored = described
      .map((d): [string, number] => {
        const words = new Set(searchTokens(d.description));
        let hit = 0;
        for (const t of question) if (termMatches(t, words)) hit++;
        return [d.id, hit];
      })
      .filter(([, hit]) => coversQuestion(hit, question.size));
  }
  if (!scored.length) return [];
  const top = Math.max(...scored.map(([, x]) => x));
  return scored.filter(([, x]) => x === top).map(([id]) => id);
}

/**
 * Moves up the best passages of the sources a question is about, as one more search ranking them
 * first would: the first `max` of them (in fused order) gain 1/(RRF_K + 1), 1/(RRF_K + 2)… It reorders
 * what the searches found and never brings in a passage of its own; any other passage drops at most
 * `max` places, so with `max` below the number of passages returned the best match stays among them.
 */
export function liftTopic<T extends { c: Pick<Candidate, "id" | "source_id">; score: number }>(fused: T[], topic: string[], max: number): T[] {
  if (!topic.length || max < 1) return fused;
  const theirs = fused.filter((x) => topic.includes(x.c.source_id));
  const lift = new Map(theirs.slice(0, max).map((x, i) => [x.c.id, 1 / (RRF_K + i + 1)]));
  // A stable sort: on a tie, the passage ranked first before keeps its place.
  return fused.map((x) => (lift.has(x.c.id) ? { ...x, score: x.score + lift.get(x.c.id)! } : x)).sort((a, b) => b.score - a.score);
}

/**
 * Hybrid retrieval: full-text (always) + vector similarity (when an embedding
 * model is configured), fused with Reciprocal Rank Fusion, then reordered by a
 * reranker when one is configured. Access filtering happens inside the SQL,
 * before ranking, so the model never sees forbidden text.
 */
export async function retrieve(
  sql: Sql,
  models: SearchModels,
  log: Logger,
  p: RetrieveParams,
): Promise<SourcePassage[]> {
  if (p.sourceIds.length === 0 || p.access.length === 0) return [];
  const limit = p.limit ?? 6;
  const { embeddings, reranker } = models;
  const minSimilarity = models.minSimilarity ?? 0;
  const tokens = queryTokens(p.query);
  // Passages that rank the same go in the order of their document (its address or key in its source, the same however
  // often and in whatever order the pages are read; in byte order, whatever the database's collation), then of their
  // place in it, then of their source (copies of one page in two sources: chunk ids change at every sync, source ids
  // do not); by id only as a last resort. Random ids alone made the same pages read twice rank differently, and let
  // another passage in at the cut. The vector search breaks its ties the same way.
  const keywordSearch = (tsq: string | null): Promise<Candidate[]> =>
    tsq
      ? sql<Candidate[]>`
        SELECT c.id, c.document_id, c.source_id, d.title, d.url, c.heading, c.content, d.published_at, d.modified_at, EXISTS (SELECT 1 FROM verified_answers va WHERE va.document_id = d.id) AS verified
        FROM chunks c JOIN documents d ON d.id = c.document_id, to_tsquery('simple', ${tsq}) q
        WHERE c.tenant_id = ${p.tenantId} AND c.source_id = ANY(${p.sourceIds})
          AND c.access && ${p.access} AND c.tsv @@ q AND c.id <> ALL(${excluded(p)}::text[])
        ORDER BY ts_rank_cd(c.tsv, q, 1) DESC, d.external_id COLLATE "C", c.ord, c.source_id COLLATE "C", c.id
        LIMIT ${PER_SOURCE_LIMIT}`
      : Promise.resolve([]);
  const keywordP = keywordSearch(toTsQuery(tokens));
  // Word forms, only for a search that could not search by meaning (vectors already find other forms of a word):
  // searched at once without an embeddings model, else once the vector search found nothing and was not off-topic.
  const forms = queryTokens(p.query, foldLanguage(p.query));
  const folds = forms.join(" ") !== tokens.join(" ");
  const foldsP = folds && !embeddings ? keywordSearch(toTsQuery(forms)) : null;
  // Awaited below; when the other searches fail first, its own failure is theirs.
  foldsP?.catch(() => {});

  // The question's vector serves the vector search and the comparison with the sources' descriptions.
  const queryVector: Promise<number[] | null> = embeddings
    ? embeddings.embed([p.modelQuery ?? p.query], AbortSignal.timeout(10_000)).then((v) => (v[0]?.length ? v[0] : null))
    : Promise.resolve(null);
  const describedP = describedSources(sql, log, p, queryVector, embeddings?.model ?? null);
  /**
   * The vector hits, and whether the similarity threshold left out every passage the question was compared
   * with: an off-topic question, which word forms must not give keyword hits again. A search that compared
   * nothing (no model, the model down, no pgvector, no passage searched with a vector of this model) is not.
   */
  const none = { hits: [] as Candidate[], offTopic: false };
  const vectorP: Promise<{ hits: Candidate[]; offTopic: boolean }> = (async () => {
    if (!embeddings) return none;
    try {
      const vec = await queryVector;
      if (!vec?.length) return none;
      const support = await vectorSupport(sql, log);
      if (!support.version) return none;
      const vs = models.vectorSearch ?? DEFAULT_VECTOR_SEARCH;
      const literal = `[${vec.join(",")}]`;
      return await sql.begin(async (tx) => {
        // Inlined so the planner can match the partial index of this dimension.
        const dim = tx.unsafe(String(vec.length));
        // The HNSW index is filtered by tenant, source and access after the search: look further.
        await tx`SELECT set_config('hnsw.ef_search', ${String(vs.efSearch)}, true)`;
        // Set "off" too: pgvector 1.0 scans iteratively by default.
        if (support.iterativeScan) await tx`SELECT set_config('hnsw.iterative_scan', ${vs.iterativeScan}, true)`;
        // relaxed_order may return rows slightly out of order: sort the materialized result again. The index
        // orders by distance alone, and rows at the same distance come in an order that depends on the plan:
        // break ties as the keyword search does, so a question ranks its passages the same way every time.
        const hits = await tx<Candidate[]>`
          WITH nearest AS MATERIALIZED (
            SELECT c.id, c.document_id, c.source_id, d.title, d.url, c.heading, c.content, d.published_at, d.modified_at,
              EXISTS (SELECT 1 FROM verified_answers va WHERE va.document_id = d.id) AS verified, d.external_id, c.ord,
              c.embedding::vector(${dim}) <=> ${literal}::vector(${dim}) AS distance
            FROM chunks c JOIN documents d ON d.id = c.document_id
            WHERE c.tenant_id = ${p.tenantId} AND c.source_id = ANY(${p.sourceIds})
              AND c.access && ${p.access} AND c.id <> ALL(${excluded(p)}::text[])
              AND c.embedding_dim = ${dim} AND c.embedding_model = ${embeddings.model}
              AND (${minSimilarity}::float8 = 0 OR (c.embedding::vector(${dim}) <=> ${literal}::vector(${dim})) <= 1 - ${minSimilarity}::float8)
            ORDER BY c.embedding::vector(${dim}) <=> ${literal}::vector(${dim})
            LIMIT ${PER_SOURCE_LIMIT})
          SELECT id, document_id, source_id, title, url, heading, content, published_at, modified_at, verified, distance FROM nearest
          ORDER BY distance, external_id COLLATE "C", ord, source_id COLLATE "C", id`;
        // Asked only when the threshold left nothing and the question has word forms: whether any passage was compared.
        const offTopic =
          !hits.length &&
          minSimilarity > 0 &&
          folds &&
          (
            await tx<{ compared: boolean }[]>`
              SELECT EXISTS (
                SELECT 1 FROM chunks c
                WHERE c.tenant_id = ${p.tenantId} AND c.source_id = ANY(${p.sourceIds})
                  AND c.access && ${p.access} AND c.id <> ALL(${excluded(p)}::text[])
                  AND c.embedding_dim = ${dim} AND c.embedding_model = ${embeddings.model}) AS compared`
          )[0]!.compared;
        return { hits, offTopic };
      });
    } catch (err) {
      log.warn({ err: (err as Error).message }, "vector search failed; using keyword results only");
      // Shown to the admin as a capacity alert.
      noteKeywordOnlySearch(p.tenantId, embeddings.id);
      return none;
    }
  })();

  const [keyword, { hits: vector, offTopic }, described] = await Promise.all([keywordP, vectorP, describedP]);

  const queryTokenSet = new Set(tokens);
  const formsFound = vector.length || offTopic || !folds ? null : await (foldsP ?? keywordSearch(toTsQuery(forms)));
  const scores = new Map<string, { c: Candidate; score: number }>();
  const add = (list: Candidate[], filter: (c: Candidate) => boolean) =>
    list.forEach((c, rank) => {
      if (!filter(c)) return;
      const prev = scores.get(c.id);
      scores.set(c.id, { c, score: (prev?.score ?? 0) + 1 / (RRF_K + rank + 1) });
    });
  add(vector, () => true);
  if (formsFound) add(withWordForms(keyword, tokens, formsFound, forms), () => true);
  else
    add(keyword, (c) => {
      // With a similarity threshold, keyword hits must cover the question too, so an off-topic question finds nothing.
      if (vector.length && !minSimilarity) return true;
      // Without vectors, drop weak keyword matches (e.g. a single common word).
      return coversTerms(c, queryTokenSet);
    });

  // The source the question is about, by the descriptions admins wrote, gets its best passages moved up (which
  // also weighs in on the source of the newest documents below). Its passages must lead the vector search when
  // there is one: keyword matches on common words favour the largest sources.
  const leading = leadingSources(vector.length ? vector : keyword, new Set(described.map((d) => d.id)), (c) => scores.has(c.id));
  const topic = topicSources(described, tokens).filter((id) => leading.has(id));
  const lift = topic.length ? Math.min(TOPIC_LIFT, limit - 1) : 0;
  // A stable sort: equal scores keep the vector search's order, then the keyword search's (each breaks its own ties by document and place).
  const fused = liftTopic([...scores.values()].sort((a, b) => b.score - a.score), topic, lift);
  let ranked = fused.map((x) => x.c);
  // "The latest news": neither search knows which items are newest, so the newest published ones of
  // the sources the question is about join in (read while the reranker runs).
  const before = recentBefore();
  const recentP = recencyIntent(p.query) ? newestDocuments(sql, log, p, recencySources(fused, before) ?? p.sourceIds, before) : Promise.resolve([]);
  // Passages moved up take places in the reranker's window: it widens by as many, so the best fused ones still reach it.
  if (reranker && ranked.length > 1) ranked = await rerankCandidates(reranker, log, p.modelQuery ?? p.query, ranked, RERANK_CANDIDATES + lift);
  const recent = await recentP;
  // The newest documents take every other slot: matching the words, older items would crowd them out.
  if (recent.length) ranked = alternate(ranked, recent);
  // A verified answer can be longer than one chunk: its passages carry the whole question and answer,
  // so the model gets it whole and pages copying any part of it are found as copies below.
  const verifiedIds = [...new Set(ranked.filter((c) => c.verified).map((c) => c.document_id))];
  if (verifiedIds.length) {
    // Only while the caller may still read the source: its access can change after the chunks were read.
    const rows = await sql<{ document_id: string; question: string; answer: string }[]>`
      SELECT va.document_id, va.question, va.answer FROM verified_answers va
      JOIN knowledge_sources s ON s.id = va.source_id AND s.tenant_id = va.tenant_id
      WHERE va.tenant_id = ${p.tenantId} AND va.document_id = ANY(${verifiedIds}) AND s.access && ${p.access}`;
    const full = new Map(rows.map((r) => [r.document_id, indexedText(questionLines(r.question), r.answer)]));
    ranked = ranked.map((c) => {
      const text = c.verified ? full.get(c.document_id) : undefined;
      return text ? { ...c, content: text, heading: c.title } : c;
    });
  }
  const perDoc = new Map<string, number>();
  const picked: Copy[] = [];
  const named = namedDocuments(ranked);
  // Words of the question one passage has and another lacks, as the keyword search reads them. A
  // passage's words are read once (per document, heading and text: a verified answer's text is its own).
  const words = new Map<string, Set<string>>();
  const wordsFor = (c: Candidate) => {
    const key = `${c.document_id}\n${c.heading ?? ""}\n${c.content}`;
    let w = words.get(key);
    if (!w) words.set(key, (w = wordsOf(c)));
    return w;
  };
  const asked = (x: Candidate, y: Candidate) => tokens.length > 0 && missingFrom(tokens, wordsFor(x), wordsFor(y));
  const count = (doc: string, delta: number) => perDoc.set(doc, (perDoc.get(doc) ?? 0) + delta);
  // A copy left out for a picked passage stays with it (a few, best first): answers that only quote
  // passages may quote it instead, when its page is about the question and the picked one's is not.
  // With one passage only, so it cannot be quoted twice (the round below reads it again).
  const held = new Set<string>();
  const leftOut = (kept: Copy, ...others: Candidate[]) => {
    for (const o of others) {
      if (kept.alike.length >= COPIES_KEPT || o.id === kept.c.id || held.has(o.id)) continue;
      kept.alike.push(o);
      held.add(o.id);
    }
  };
  // Candidates past the limit are still read: a fuller copy of a picked passage can replace it.
  const consider = (c: Candidate) => {
    // Up to two passages of a document; one of a verified answer (it carries the whole answer).
    if ((perDoc.get(c.document_id) ?? 0) >= (c.verified ? 1 : 2)) return;
    const runs = shingles(c.content);
    // The same text often appears on several pages (a listing or home page repeats an article's
    // summary). Keep one copy: the page the copy links to if there is one, else the fuller passage,
    // in the best-ranked slot of the copies. Not a record of the same source that has a word of the
    // question the picked passage lacks (an office's own name or e-mail, on pages from one template),
    // unless it holds all of that passage's text and that one has no such word of its own: then it
    // replaces it below, as a copy.
    const apart = (p: Copy) =>
      p.c.source_id === c.source_id && keptApart(tokens, c, p.c, asked) && (asked(p.c, c) || [...p.tokens].some((t) => !runs.has(t)));
    const copies = picked.flatMap((p, i) => (p.c.document_id !== c.document_id && sameText(p, { c, tokens: runs }) && !apart(p) ? [i] : []));
    // Same-named sections of other pages are kept next to each other, up to a bound, so a section
    // repeated on many pages ("Contacts") cannot fill every slot.
    const dups = copies.filter((i) => !parallelSections(picked[i]!.c, c));
    if (!dups.length && copies.length > SECTION_COPIES) return leftOut(picked[copies[0]!]!, c);
    if (dups.length) {
      const next: Copy = { c, tokens: runs, named: named.has(c.document_id), alike: [] };
      if (!preferred(next, dups.map((i) => picked[i]!), asked)) return leftOut(picked[dups[0]!]!, c);
      // The passages it replaces, and their copies, are its copies now.
      const replaced = dups.flatMap((i) => [picked[i]!.c, ...picked[i]!.alike]);
      for (const x of replaced) held.delete(x.id);
      leftOut(next, ...replaced);
      for (const i of dups) count(picked[i]!.c.document_id, -1);
      for (const i of dups.slice(1).reverse()) picked.splice(i, 1);
      picked[dups[0]!] = next;
      count(c.document_id, 1);
      return;
    }
    if (picked.length >= limit) return;
    count(c.document_id, 1);
    picked.push({ c, tokens: runs, named: named.has(c.document_id), alike: [] });
  };
  for (const c of ranked) consider(c);
  // One passage can replace several copies and free slots: fill them with candidates passed over.
  if (picked.length < limit) {
    const seen = new Set(picked.map((x) => x.c.id));
    for (const c of ranked) if (!seen.has(c.id) && picked.length < limit) consider(c);
  }
  // How close each vector hit is to the question (answers that only quote passages use it).
  const similarity = new Map(vector.map((c) => [c.id, 1 - Number(c.distance)]));
  const passage = (c: Candidate, index: number): SourcePassage => ({
    index,
    chunkId: c.id,
    documentId: c.document_id,
    title: c.title,
    url: c.url,
    heading: c.heading,
    content: c.content,
    published: c.published_at,
    modified: c.modified_at,
    ...(c.verified ? { verified: true } : {}),
    ...(similarity.has(c.id) ? { similarity: similarity.get(c.id)! } : {}),
  });
  const pickedIds = new Set(picked.map((x) => x.c.id));
  return picked.map(({ c, alike }, i) => {
    // A copy that was picked after all (slots freed above) is quoted on its own.
    const copies = alike.filter((x) => !pickedIds.has(x.id)).map((x) => passage(x, i + 1));
    return { ...passage(c, i + 1), ...(copies.length ? { copies } : {}) };
  });
}

/**
 * Runs of three consecutive words. Comparing runs rather than single words keeps word order, so two
 * passages with the same words in a different arrangement ("members may export, guests may not"
 * and the reverse) do not count as the same text, while verbatim copies still match.
 */
export function shingles(text: string): Set<string> {
  const t = searchTokens(text);
  const out = new Set<string>();
  for (let i = 0; i + 2 < t.length; i++) out.add(`${t[i]} ${t[i + 1]} ${t[i + 2]}`);
  return out;
}

/** Share of the smaller passage's word runs found in the other one above which two passages count as the same text. */
const DUPLICATE_CONTAINMENT = 0.8;
/** Lower bar when one passage sits under a heading naming the other's page: a card linking to its article. */
const CARD_CONTAINMENT = 0.6;
/** Passages shorter than about eight words (six three-word runs) are too short to call copies. */
const DUPLICATE_MIN_RUNS = 6;

/** One passage is (almost) contained in the other, e.g. an article's summary repeated on a listing page. */
export function nearDuplicate(a: Set<string>, b: Set<string>, threshold = DUPLICATE_CONTAINMENT): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < DUPLICATE_MIN_RUNS) return false;
  let shared = 0;
  for (const t of small) if (large.has(t)) shared++;
  return shared / small.size >= threshold;
}

/** A picked passage; `named` when some candidate is a card for its page; `alike`: copies of its text left out for it. */
type Copy = { c: Candidate; tokens: Set<string>; named?: boolean; alike: Candidate[] };
/** Copies of a picked passage's text kept with it, at most. */
const COPIES_KEPT = 3;
const norm = (text: string) => searchTokens(text).join(" ");

/**
 * The passage is a card for the other passage's page: the last part of its heading is that page's
 * title ("News › Road closed" on a listing, next to the page "Road closed").
 */
export function isCardFor(card: Pick<Candidate, "title" | "heading">, page: Pick<Candidate, "title" | "heading">): boolean {
  const last = card.heading?.split(" › ").pop();
  return !!last && norm(last) !== "" && norm(last) === norm(page.title) && norm(card.title) !== norm(page.title);
}

/**
 * Documents some candidate is a card for, decided before picking so the order in which a card, its
 * page and other copies arrive does not matter.
 */
function namedDocuments(ranked: Candidate[]): Set<string> {
  const byTitle = new Map<string, Candidate[]>();
  for (const c of ranked) {
    const key = norm(c.title);
    if (key) byTitle.set(key, [...(byTitle.get(key) ?? []), c]);
  }
  const named = new Set<string>();
  for (const card of ranked) {
    const last = card.heading?.split(" › ").pop();
    if (!last) continue;
    for (const page of byTitle.get(norm(last)) ?? []) if (page.document_id !== card.document_id && isCardFor(card, page)) named.add(page.document_id);
  }
  return named;
}

/**
 * The passage sits under a heading naming the other's page, below its own page's title: a listing's
 * entry for that page ("Offices › Registry office › Opening hours" on "Offices", next to the page
 * "Registry office").
 */
export function namesPage(card: Pick<Candidate, "title" | "heading">, page: Pick<Candidate, "title" | "heading">): boolean {
  const title = norm(page.title);
  if (title === "" || title === norm(card.title)) return false;
  const parts = (card.heading ?? "").split(" › ").map(norm);
  return parts.slice(parts.lastIndexOf(norm(card.title)) + 1).includes(title);
}

/** Same-named sections that say the same thing: the first and this many more are kept, no more. */
export const SECTION_COPIES = 1;

/**
 * Sections of the same name in two documents ("Office A › Opening hours" and "Office B › Opening
 * hours"): each states something about its own document, even in the same words, so one is not
 * simply a copy of the other. Not when one page is named in the other's headings (a listing's
 * entry for it) or title ("Rules" and "Rules 2024"), or the section is named like one of them.
 */
export function parallelSections(a: Pick<Candidate, "title" | "heading">, b: Pick<Candidate, "title" | "heading">): boolean {
  const name = norm(a.heading?.split(" › ").pop() ?? "");
  const titleA = norm(a.title);
  const titleB = norm(b.title);
  const within = (x: string, y: string) => ` ${y} `.includes(` ${x} `);
  if (name === "" || name !== norm(b.heading?.split(" › ").pop() ?? "") || name === titleA || name === titleB) return false;
  return !within(titleA, titleB) && !within(titleB, titleA) && !namesPage(a, b) && !namesPage(b, a);
}

function sameText(a: Pick<Copy, "c" | "tokens">, b: Pick<Copy, "c" | "tokens">): boolean {
  const card = isCardFor(a.c, b.c) || isCardFor(b.c, a.c);
  return nearDuplicate(a.tokens, b.tokens, card ? CARD_CONTAINMENT : DUPLICATE_CONTAINMENT);
}

/** A passage's words as the model gets it: its page's title, its heading and its text. */
const wordsOf = (x: PassageText) => new Set(searchTokens(`${x.title} ${x.heading ?? ""} ${x.content}`));

/**
 * `x` has a word of the question that `y` lacks: an office's own name or e-mail next to another
 * office's page made from the same template. `tokens` are the question's terms as the keyword
 * search makes them (queryTokens), matched the same way (termMatches): an e-mail address is its
 * words ("tributi@comune.example.it" gives "tributi", "comune" and "example"; "it" is a stop word).
 */
export function asksFor(tokens: string[], x: PassageText, y: PassageText): boolean {
  return tokens.length > 0 && missingFrom(tokens, wordsOf(x), wordsOf(y));
}

const missingFrom = (tokens: string[], xs: Set<string>, ys: Set<string>) => tokens.some((t) => termMatches(t, xs) && !termMatches(t, ys));

/**
 * A near copy `x` of a passage `y` is kept next to it when it has a word of the question that `y`
 * lacks. Not a verified answer or a copy of one (it carries the whole answer), nor a listing's
 * entry for a page: those stay copies.
 */
export function keptApart<T extends PassageText & { verified?: boolean }>(tokens: string[], x: T, y: T, asks = (a: T, b: T) => asksFor(tokens, a, b)): boolean {
  if (x.verified || y.verified || isCardFor(x, y) || isCardFor(y, x) || namesPage(x, y) || namesPage(y, x)) return false;
  return asks(x, y);
}

/**
 * Whether `next` replaces the picked copies of its text. A verified answer always wins. A card never replaces the page it names and
 * always gives way to it; the copy with a word of the question the other lacks wins; a page some card names beats copies no card
 * names; otherwise the fuller copy wins.
 */
function preferred(next: Copy, kept: Copy[], asked: (x: Candidate, y: Candidate) => boolean): boolean {
  // A verified answer is the team's own wording of the text: it stays, and replaces page copies.
  if (kept.some((k) => k.c.verified)) return false;
  if (next.c.verified) return true;
  if (kept.some((k) => namesPage(next.c, k.c))) return false;
  if (kept.some((k) => namesPage(k.c, next.c))) return true;
  // A fuller copy does not replace the one with the name or e-mail the question asks for.
  const keptAsked = kept.some((k) => asked(k.c, next.c));
  const nextAsked = kept.every((k) => asked(next.c, k.c));
  if (keptAsked !== nextAsked) return nextAsked;
  if (kept.some((k) => k.named && !next.named)) return false;
  if (next.named && kept.every((k) => !k.named)) return true;
  return kept.every((k) => next.tokens.size > k.tokens.size);
}

type PassageText = Pick<Candidate, "title" | "heading" | "content">;

/**
 * The passages in `have` (from other documents) already carry the text of `next`, so it adds
 * nothing: used to keep follow-up searches from adding a copy of a passage the model already has.
 * Same-named sections of other pages count only once there are as many as retrieval keeps. One
 * without a word of the question (`tokens`, as keptApart reads them) that `next` has does not carry it.
 */
export function coversPassage(have: (PassageText & { verified?: boolean })[], next: PassageText & { verified?: boolean }, tokens: string[] = []): boolean {
  const copies = have.filter((h) => carriesText(h, next) && !keptApart(tokens, next, h));
  return copies.some((h) => !parallelSections(h, next)) || copies.length > SECTION_COPIES;
}

/**
 * `have` carries the text of `next`: every run of words in `next` is in it, or, when `next` is a
 * card for `have`'s page, most of them and the rest only link text and listing labels around the
 * shared text: a few words in a row before or after it, not counting the page's title, the card's
 * heading and dates. A word changed or added inside the shared text ("may not park" for "may park")
 * keeps the passage. Directional and strict, so a passage that adds or changes anything
 * substantive is kept.
 */
function carriesText(have: PassageText, next: PassageText): boolean {
  const n = shingles(next.content);
  if (n.size < DUPLICATE_MIN_RUNS) return false;
  const h = shingles(have.content);
  let shared = 0;
  for (const t of n) if (h.has(t)) shared++;
  if (!isCardFor(next, have)) return shared === n.size;
  return shared / n.size >= CARD_CONTAINMENT && onlyLabelsAdded(have, next, h);
}

/** Longest run of words a card may add around its page's text: a "read more" link or a listing label, not a sentence. */
const CARD_EXTRA_RUN = 4;

/**
 * The words of `next` outside every word run it shares with `have` (title, heading and date words
 * aside) sit only before or after the shared text, in runs of at most CARD_EXTRA_RUN words that each
 * lead into the page's title or a date, the way link text and listing labels do, and none of them
 * repeats one of the page's words just before or after that text: a word there that the page
 * also has means the card edited the page's sentence ("Guests may not export" for "Guests may
 * export") rather than adding a link or a label.
 */
function onlyLabelsAdded(have: Pick<Candidate, "title" | "content">, next: Pick<Candidate, "title" | "heading" | "content">, h: Set<string>): boolean {
  const t = searchTokens(next.content);
  const covered = new Array<boolean>(t.length).fill(false);
  for (let i = 0; i + 2 < t.length; i++) {
    if (h.has(`${t[i]} ${t[i + 1]} ${t[i + 2]}`)) covered[i] = covered[i + 1] = covered[i + 2] = true;
  }
  const first = covered.indexOf(true);
  const last = covered.lastIndexOf(true);
  const p = searchTokens(have.content);
  const at = (a: string, b: string, c: string) => {
    for (let i = 0; i + 2 < p.length; i++) if (p[i] === a && p[i + 1] === b && p[i + 2] === c) return i;
    return -1;
  };
  // The page's words just around the shared text: where a card's extra words would be an edit of it.
  const start = at(t[first]!, t[first + 1]!, t[first + 2]!);
  const end = at(t[last - 2]!, t[last - 1]!, t[last]!) + 2;
  const before = new Set(p.slice(Math.max(0, start - CARD_EXTRA_RUN - 1), Math.max(0, start)));
  const after = new Set(end >= 2 ? p.slice(end + 1, end + 2 + CARD_EXTRA_RUN) : []);
  const labels = new Set(searchTokens(`${have.title} ${next.title} ${next.heading ?? ""}`));
  // A date ("18/11/2026") is two or more numbers in a row; a lone number ("now 50") is content.
  const num = (i: number) => i >= 0 && i < t.length && /^\p{N}+$/u.test(t[i]!);
  const date = (i: number) => num(i) && (num(i - 1) || num(i + 1));
  const marker = (i: number) => labels.has(t[i]!) || date(i);
  let run = 0;
  for (let i = 0; i < t.length; i++) {
    const w = t[i]!;
    if (covered[i] || marker(i)) {
      // A run of extra words must lead into the page's title or a date: "Read more about <title>",
      // "Services 18/11/2026". One that runs into the shared text or ends the passage is a sentence.
      if (run && !marker(i)) return false;
      run = 0;
      continue;
    }
    if (i > first && i < last) return false;
    if ((i < first ? before : after).has(w)) return false;
    if (++run > CARD_EXTRA_RUN) return false;
  }
  return run === 0;
}

/** `a` and `b` taken in turn (from `a` first), each candidate once. */
export function alternate<T extends { id: string }>(a: T[], b: T[]): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    for (const c of [a[i], b[i]]) {
      if (c && !seen.has(c.id)) {
        seen.add(c.id);
        out.push(c);
      }
    }
  }
  return out;
}

/** Reorder the best fused candidates with the reranker; on any failure keep the fused order. */
async function rerankCandidates(reranker: Reranker, log: Logger, query: string, ranked: Candidate[], window: number): Promise<Candidate[]> {
  const head = ranked.slice(0, window);
  try {
    const docs = head.map((c) => [c.title, c.heading, c.content].filter(Boolean).join("\n").slice(0, 4000));
    const order = await reranker.rerank(query, docs, head.length, AbortSignal.timeout(RERANK_TIMEOUT_MS));
    if (!order.length) return ranked;
    const used = new Set(order);
    // Candidates the reranker left out keep their fused order after the reranked ones.
    return [...order.map((i) => head[i]!), ...head.filter((_, i) => !used.has(i)), ...ranked.slice(window)];
  } catch (err) {
    log.warn({ err: (err as Error).message }, "rerank failed; using fused order");
    return ranked;
  }
}
