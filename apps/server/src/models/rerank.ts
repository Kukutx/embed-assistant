import type { Region } from "@m-ai-a/protocol";
import { injectTraceHeaders } from "../lib/telemetry.js";
import { ModelError, isRetryableStatus } from "./types.js";
import { errorText, readText, responseLimits } from "./limits.js";

export interface Reranker {
  readonly id: string;
  readonly model: string;
  /** API address (where the texts go). */
  readonly baseUrl?: string | undefined;
  /** The operator's say on data privacy: true = may get a private assistant's data, false = counts as outside (models/location.ts). */
  readonly privateOverride?: boolean | undefined;
  /** Where it processes the texts as the operator set it (models/region.ts); unset: the default for its address. */
  readonly region?: Region | undefined;
  /** Indices of `documents`, most relevant first (at most `topN`). */
  rerank(query: string, documents: string[], topN: number, signal?: AbortSignal): Promise<number[]>;
}

/**
 * A rerank endpoint in the common `POST {baseUrl}/rerank` shape
 * (`{model, query, documents, top_n}` -> `{results: [{index, relevance_score}]}`),
 * served by Cohere, Jina, vLLM, Infinity and others.
 */
export class HttpReranker implements Reranker {
  readonly id: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly privateOverride: boolean | undefined;
  readonly region: Region | undefined;
  constructor(private readonly o: { id: string; baseUrl: string; model: string; apiKey?: string | undefined; privateOverride?: boolean | undefined; region?: Region | undefined }) {
    this.id = o.id;
    this.model = o.model;
    this.baseUrl = o.baseUrl;
    this.privateOverride = o.privateOverride;
    this.region = o.region;
  }

  async rerank(query: string, documents: string[], topN: number, signal?: AbortSignal): Promise<number[]> {
    if (!documents.length) return [];
    const res = await fetch(`${this.o.baseUrl.replace(/\/$/, "")}/rerank`, {
      method: "POST",
      signal: signal ?? AbortSignal.timeout(3000),
      headers: {
        "content-type": "application/json",
        ...injectTraceHeaders({}),
        ...(this.o.apiKey ? { authorization: `Bearer ${this.o.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: this.o.model, query, documents, top_n: topN }),
    });
    if (!res.ok) {
      const text = await errorText(res);
      throw new ModelError(`rerank ${res.status}: ${text.slice(0, 300)}`, isRetryableStatus(res.status), res.status);
    }
    return parseRerank(JSON.parse(await readText(res, rerankAnswerBytes(query, documents))), documents.length);
  }
}

/**
 * The most a rerank answer is read: MODEL_RESPONSE_MAX_BYTES, or more when the texts sent are long, since some servers
 * repeat each document in their answer (at most 6 bytes a UTF-16 unit once escaped in JSON, as in `\u00e8`).
 */
export const rerankAnswerBytes = (query: string, documents: string[]): number =>
  Math.max(responseLimits().bodyBytes, 64 * 1024 + 6 * documents.reduce((n, d) => n + d.length, query.length));

/** Accepts `{results: [...]}`, `{data: [...]}` or a bare list, with `relevance_score` or `score`. */
export function parseRerank(json: unknown, count: number): number[] {
  const body = json as { results?: unknown; data?: unknown };
  const list = (Array.isArray(json) ? json : Array.isArray(body?.results) ? body.results : Array.isArray(body?.data) ? body.data : []) as {
    index?: unknown;
    relevance_score?: unknown;
    score?: unknown;
  }[];
  const seen = new Set<number>();
  return list
    .map((r) => ({ index: Number(r?.index), score: Number(r?.relevance_score ?? r?.score ?? 0) }))
    .filter((r) => Number.isInteger(r.index) && r.index >= 0 && r.index < count && !seen.has(r.index) && seen.add(r.index))
    .sort((a, b) => b.score - a.score)
    .map((r) => r.index);
}
