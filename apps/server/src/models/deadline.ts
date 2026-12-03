import { ModelError } from "./types.js";

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 60_000;
export const DEFAULT_STALL_TIMEOUT_MS = 25_000;

export interface CallDeadline {
  /** Aborts on the caller's signal, the total time, the first-token wait or a stall. */
  signal: AbortSignal;
  /** The model sent something (a token, reasoning, a tool call): stop the first-token clock, restart the stall clock. */
  started(): void;
  /** Release the timer (always call it). */
  done(): void;
  /** The error for a deadline that fired, or null (caller abort, or none fired). */
  expired(emitted: boolean): ModelError | null;
}

/**
 * Deadlines of one model call: the caller's signal, the total time, the wait for the first token
 * and, once the model answers, the longest pause between two tokens (a stalled stream).
 */
export function callDeadline(caller: AbortSignal, totalMs: number, firstTokenMs: number, stallMs = DEFAULT_STALL_TIMEOUT_MS): CallDeadline {
  const first = new AbortController();
  const stall = new AbortController();
  const total = AbortSignal.timeout(totalMs);
  const timer = setTimeout(() => first.abort(new ModelError(`no first token within ${firstTokenMs} ms`, true)), firstTokenMs);
  timer.unref?.();
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  return {
    signal: AbortSignal.any([caller, total, first.signal, stall.signal]),
    started() {
      clearTimeout(timer);
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => stall.abort(new Error("stalled")), stallMs);
      stallTimer.unref?.();
    },
    done() {
      clearTimeout(timer);
      clearTimeout(stallTimer);
    },
    expired(emitted) {
      if (caller.aborted) return null;
      if (first.signal.aborted) return first.signal.reason as ModelError;
      // Before any text the next deployment may still answer; after it, the partial answer stays.
      if (stall.signal.aborted) return new ModelError(`the answer stopped: no new token within ${stallMs} ms`, !emitted);
      if (total.aborted) return new ModelError(`no complete answer within ${totalMs} ms`, !emitted);
      return null;
    },
  };
}

/** Any failure before the first token may fail over; after it, the answer is already partly sent. */
export function streamError(err: unknown, emitted: boolean, deadline: CallDeadline): ModelError {
  if (err instanceof ModelError) return err;
  return deadline.expired(emitted) ?? new ModelError(`stream failed: ${(err as Error)?.message ?? String(err)}`, !emitted);
}
