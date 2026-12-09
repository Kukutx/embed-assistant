import { AsyncLocalStorage } from "node:async_hooks";
import type { Reranker } from "../models/rerank.js";
import { ModelError } from "../models/types.js";

/** Where one run's time went (milliseconds), stored in runs.timings and logged when the run ends. */
export interface RunTimings {
  /** Waiting for a free place (MAX_CONCURRENT_RUNS). */
  queueMs: number | null;
  /** Rewriting a follow-up question for the search. */
  rewriteMs: number | null;
  /** Knowledge searches, the reranker included. */
  retrievalMs: number | null;
  rerankMs: number | null;
  /** From the start of the run, queue included (like first_token_ms). */
  firstTokenMs: number | null;
  totalMs: number | null;
  /**
   * Deployments that failed before their first token, and why; the next one took over. `helper`: a
   * helper call (query rewrite, safety check, suggestions, handoff summary); entries without a phase
   * (before 1.0.42) were answers.
   */
  failovers: { deployment: string; error: string; phase?: FailoverPhase }[];
  /** Tokens of the helper calls, per deployment; the run's token counts include them. */
  helpers: HelperUsage[];
  /** Why the built-in extractive mode answered: the daily token budget was used up, or no language model could. */
  extractive: "budget" | "model" | "none";
}

export type FailoverPhase = "answer" | "helper";

export interface HelperUsage {
  deployment: string;
  inputTokens: number;
  outputTokens: number;
}

export const newTimings = (): RunTimings => ({
  queueMs: null,
  rewriteMs: null,
  retrievalMs: null,
  rerankMs: null,
  firstTokenMs: null,
  totalMs: null,
  failovers: [],
  helpers: [],
  extractive: "none",
});

const current = new AsyncLocalStorage<RunTimings>();

/** True inside a run (withRunTimings): its tokens are stored with the run. */
export const inRun = (): boolean => current.getStore() !== undefined;

/** Run `fn` as the current run, so model failovers inside it are recorded in `t`. */
export const withRunTimings = <T>(t: RunTimings, fn: () => Promise<T>): Promise<T> => current.run(t, fn);

/** Record a model failover on the run in progress, if any (called from ModelRegistry's onFailover). */
export function noteFailover(deployment: string, err: Error, phase: FailoverPhase = "answer"): void {
  const t = current.getStore();
  if (t && t.failovers.length < 10) t.failovers.push({ deployment, error: failoverReason(err), phase });
}

/** Add a helper call's tokens to the run in progress, if any (called from ModelRegistry's onHelperUsage). */
export function noteHelperUsage(deployment: string, inputTokens: number, outputTokens: number): void {
  const t = current.getStore();
  if (!t || inputTokens + outputTokens <= 0) return;
  const entry = t.helpers.find((h) => h.deployment === deployment);
  if (entry) {
    entry.inputTokens += inputTokens;
    entry.outputTokens += outputTokens;
  } else if (t.helpers.length < 10) t.helpers.push({ deployment, inputTokens, outputTokens });
}

/** The tokens of all helper calls of a run. */
export function helperTotals(t: RunTimings): { inputTokens: number; outputTokens: number } {
  return t.helpers.reduce((a, h) => ({ inputTokens: a.inputTokens + h.inputTokens, outputTokens: a.outputTokens + h.outputTokens }), { inputTokens: 0, outputTokens: 0 });
}

/** A short, safe reason: provider error text may echo secrets, so it is not stored. */
export function failoverReason(err: Error): string {
  if (err instanceof ModelError && err.status) return `HTTP ${err.status}`;
  if (/\bwithin \d+ ms\b/.test(err.message)) return "timeout";
  return "error";
}

/** Add the time `fn` takes to a field. */
export async function timeInto<T>(t: RunTimings, field: "rewriteMs" | "retrievalMs" | "rerankMs", fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    t[field] = (t[field] ?? 0) + Math.round(performance.now() - start);
  }
}

/** The reranker, timing each call into `t`. */
export function timedReranker(r: Reranker, t: RunTimings): Reranker {
  return {
    id: r.id,
    model: r.model,
    baseUrl: r.baseUrl,
    privateOverride: r.privateOverride,
    rerank: (query, documents, topN, signal) => timeInto(t, "rerankMs", () => r.rerank(query, documents, topN, signal)),
  };
}
