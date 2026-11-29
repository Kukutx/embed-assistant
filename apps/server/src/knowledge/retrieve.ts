import type { Logger } from "pino";
import type { Sql } from "../db/pool.js";
import type { Reranker } from "../models/rerank.js";
import type { EmbeddingModel, SourcePassage } from "../models/types.js";
import { queryTokens, searchTokens, termMatches, toTsQuery } from "./tokenize.js";

export interface RetrieveParams {
  tenantId: string;
  sourceIds: string[];
  /** Access tags of the asking session; chunks must share at least one. */
  access: string[];
  query: string;
  limit?: number;
}

interface Candidate {
  id: string;
  document_id: string;
  title: string;
  url: string | null;
  heading: string | null;
  content: string;
  published_at: string | null;
  modified_at: string | null;
}

const RRF_K = 60;
const PER_SOURCE_LIMIT = 24;
/** Keyword-only hits must cover at least this share of the query's distinct tokens. */
const MIN_KEYWORD_COVERAGE = 0.34;
/** Fused candidates sent to the reranker, when one is configured. */
const RERANK_CANDIDATES = 20;
const RERANK_TIMEOUT_MS = 3000;

/** The search models: embeddings for vector search, an optional reranker for the final order. */
export interface SearchModels {
  embeddings: EmbeddingModel | null;
  reranker?: Reranker | null;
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
  const tokens = queryTokens(p.query);
  const tsq = toTsQuery(tokens);

  const keywordP: Promise<Candidate[]> = tsq
    ? sql<Candidate[]>`
        SELECT c.id, c.document_id, d.title, d.url, c.heading, c.content, d.published_at, d.modified_at
        FROM chunks c JOIN documents d ON d.id = c.document_id, to_tsquery('simple', ${tsq}) q
        WHERE c.tenant_id = ${p.tenantId} AND c.source_id = ANY(${p.sourceIds})
          AND c.access && ${p.access} AND c.tsv @@ q
        ORDER BY ts_rank_cd(c.tsv, q, 1) DESC
        LIMIT ${PER_SOURCE_LIMIT}`
    : Promise.resolve([]);

  const vectorP: Promise<Candidate[]> = (async () => {
    if (!embeddings) return [];
    try {
      const [vec] = await embeddings.embed([p.query], AbortSignal.timeout(10_000));
      if (!vec?.length) return [];
      const dim = vec.length;
      const literal = `[${vec.join(",")}]`;
      return await sql<Candidate[]>`
        SELECT c.id, c.document_id, d.title, d.url, c.heading, c.content, d.published_at, d.modified_at
        FROM chunks c JOIN documents d ON d.id = c.document_id
        WHERE c.tenant_id = ${p.tenantId} AND c.source_id = ANY(${p.sourceIds})
          AND c.access && ${p.access}
          AND c.embedding_dim = ${dim} AND c.embedding_model = ${embeddings.model}
        ORDER BY c.embedding::vector(${sql.unsafe(String(dim))}) <=> ${literal}::vector(${sql.unsafe(String(dim))})
        LIMIT ${PER_SOURCE_LIMIT}`;
    } catch (err) {
      log.warn({ err: (err as Error).message }, "vector search failed; using keyword results only");
      return [];
    }
  })();

  const [keyword, vector] = await Promise.all([keywordP, vectorP]);

  const queryTokenSet = new Set(tokens);
  const scores = new Map<string, { c: Candidate; score: number }>();
  const add = (list: Candidate[], filter: (c: Candidate) => boolean) =>
    list.forEach((c, rank) => {
      if (!filter(c)) return;
      const prev = scores.get(c.id);
      scores.set(c.id, { c, score: (prev?.score ?? 0) + 1 / (RRF_K + rank + 1) });
    });
  add(vector, () => true);
  add(keyword, (c) => {
    if (vector.length) return true;
    // Without vectors, drop weak keyword matches (e.g. a single common word).
    if (queryTokenSet.size === 0) return false;
    const chunkTokens = new Set(searchTokens(`${c.title} ${c.heading ?? ""} ${c.content}`));
    let hit = 0;
    for (const t of queryTokenSet) if (termMatches(t, chunkTokens)) hit++;
    return hit / queryTokenSet.size >= MIN_KEYWORD_COVERAGE;
  });

  let ranked = [...scores.values()].sort((a, b) => b.score - a.score).map((x) => x.c);
  if (reranker && ranked.length > 1) ranked = await rerankCandidates(reranker, log, p.query, ranked);
  const perDoc = new Map<string, number>();
  const picked: { c: Candidate; tokens: Set<string>; named?: boolean }[] = [];
  const count = (doc: string, delta: number) => perDoc.set(doc, (perDoc.get(doc) ?? 0) + delta);
  // Candidates past the limit are still read: a fuller copy of a picked passage can replace it.
  for (const c of ranked) {
    if ((perDoc.get(c.document_id) ?? 0) >= 2) continue;
    const tokens = new Set(searchTokens(c.content));
    // The same text often appears on several pages (a listing or home page repeats an article's
    // summary). Keep one copy: the page the copy links to if there is one, else the fuller passage,
    // in the best-ranked slot of the copies.
    const dups = picked.flatMap((p, i) => (p.c.document_id !== c.document_id && sameText(p, { c, tokens }) ? [i] : []));
    if (dups.length) {
      const group = dups.map((i) => picked[i]!);
      if (!preferred({ c, tokens }, group)) continue;
      // The page a card named stays the copy of this text: a later, fuller mirror does not displace it.
      const named = group.some((k) => isCardFor(k.c, c));
      for (const i of dups) count(picked[i]!.c.document_id, -1);
      for (const i of dups.slice(1).reverse()) picked.splice(i, 1);
      picked[dups[0]!] = { c, tokens, named };
      count(c.document_id, 1);
      continue;
    }
    if (picked.length >= limit) continue;
    count(c.document_id, 1);
    picked.push({ c, tokens });
  }
  return picked.map(({ c }, i) => ({
    index: i + 1,
    documentId: c.document_id,
    title: c.title,
    url: c.url,
    heading: c.heading,
    content: c.content,
    published: c.published_at,
    modified: c.modified_at,
  }));
}

/** Share of the smaller passage's words found in the other one above which two passages count as the same text. */
const DUPLICATE_CONTAINMENT = 0.8;
/** Lower bar when one passage sits under a heading naming the other's page: a card linking to its article. */
const CARD_CONTAINMENT = 0.6;
const DUPLICATE_MIN_TOKENS = 8;

/** One passage is (almost) contained in the other, e.g. an article's summary repeated on a listing page. */
export function nearDuplicate(a: Set<string>, b: Set<string>, threshold = DUPLICATE_CONTAINMENT): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < DUPLICATE_MIN_TOKENS) return false;
  let shared = 0;
  for (const t of small) if (large.has(t)) shared++;
  return shared / small.size >= threshold;
}

type Copy = { c: Pick<Candidate, "title" | "heading">; tokens: Set<string>; named?: boolean };
const norm = (text: string) => searchTokens(text).join(" ");

/**
 * The passage is a card for the other passage's page: the last part of its heading is that page's
 * title ("News › Road closed" on a listing, next to the page "Road closed").
 */
export function isCardFor(card: Copy["c"], page: Copy["c"]): boolean {
  const last = card.heading?.split(" › ").pop();
  return !!last && norm(last) !== "" && norm(last) === norm(page.title) && norm(card.title) !== norm(page.title);
}

function sameText(a: Copy, b: Copy): boolean {
  const card = isCardFor(a.c, b.c) || isCardFor(b.c, a.c);
  return nearDuplicate(a.tokens, b.tokens, card ? CARD_CONTAINMENT : DUPLICATE_CONTAINMENT);
}

/**
 * Whether `next` replaces the picked copies of its text: it does when one of them is a card linking
 * to its page; it does not when it is a card for one of their pages or one of them is a page a card
 * named; otherwise only when it is fuller than all of them.
 */
function preferred(next: Copy, kept: Copy[]): boolean {
  if (kept.some((k) => isCardFor(k.c, next.c))) return true;
  if (kept.some((k) => k.named || isCardFor(next.c, k.c))) return false;
  return kept.every((k) => next.tokens.size > k.tokens.size);
}

/** Reorder the best fused candidates with the reranker; on any failure keep the fused order. */
async function rerankCandidates(reranker: Reranker, log: Logger, query: string, ranked: Candidate[]): Promise<Candidate[]> {
  const head = ranked.slice(0, RERANK_CANDIDATES);
  try {
    const docs = head.map((c) => [c.title, c.heading, c.content].filter(Boolean).join("\n").slice(0, 4000));
    const order = await reranker.rerank(query, docs, head.length, AbortSignal.timeout(RERANK_TIMEOUT_MS));
    if (!order.length) return ranked;
    const used = new Set(order);
    // Candidates the reranker left out keep their fused order after the reranked ones.
    return [...order.map((i) => head[i]!), ...head.filter((_, i) => !used.has(i)), ...ranked.slice(RERANK_CANDIDATES)];
  } catch (err) {
    log.warn({ err: (err as Error).message }, "rerank failed; using fused order");
    return ranked;
  }
}
