import { ModelError } from "./types.js";

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 60_000;

export interface CallDeadline {
  /** Aborts on the caller's signal, the total time or the first-token wait. */
  signal: AbortSignal;
  /** The model started answering: stop the first-token clock. */
  started(): void;
  /** Release the timer (always call it). */
  done(): void;
  /** The error for a deadline that fired, or null (caller abort, or none fired). */
  expired(emitted: boolean): ModelError | null;
}

/** Deadlines of one model call: the caller's signal, the total time and the wait for the first token. */
export function callDeadline(caller: AbortSignal, totalMs: number, firstTokenMs: number): CallDeadline {
  const first = new AbortController();
  const total = AbortSignal.timeout(totalMs);
  const timer = setTimeout(() => first.abort(new ModelError(`no first token within ${firstTokenMs} ms`, true)), firstTokenMs);
  timer.unref?.();
  return {
    signal: AbortSignal.any([caller, total, first.signal]),
    started: () => clearTimeout(timer),
    done: () => clearTimeout(timer),
    expired(emitted) {
      if (caller.aborted) return null;
      if (first.signal.aborted) return first.signal.reason as ModelError;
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
