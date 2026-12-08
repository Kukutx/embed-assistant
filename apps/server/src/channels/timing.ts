/**
 * The waiting times of a conversation on a channel, in one place (design note §3). Defaults in code: one becomes a
 * setting only when a real case asks for it. The worker takes them as options so tests can shorten them.
 */
export interface ChannelTiming {
  /** Several short messages are one question: asked after this much quiet… */
  quietMs: number;
  /** …or this long after the first of them, whichever comes first. */
  batchMaxMs: number;
  /** A conversation ends after this much silence, unless a handoff is open; the next message starts a new one. */
  conversationIdleMs: number;
  /** A handoff with no message from either side for this long returns to the assistant by itself (audited). */
  handoffIdleMs: number;
  /** A question the server refuses (busy, stopping) waits and is asked again; after this long one line asks to try later. */
  refusedForMs: number;
  /** How often every recent thread is looked at, for what a signal missed. */
  sweepMs: number;
  /** One worker holds a thread this long at most (another process takes it over after a crash). */
  leaseMs: number;
  /** Backoff of a failed send: base × 2^(attempts−1), at most max; after maxAttempts the text fails. */
  retryBaseMs: number;
  retryMaxMs: number;
  maxAttempts: number;
}

export const DEFAULT_TIMING: ChannelTiming = {
  quietMs: 2_000,
  batchMaxMs: 6_000,
  conversationIdleMs: 24 * 3600_000,
  handoffIdleMs: 72 * 3600_000,
  refusedForMs: 60_000,
  sweepMs: 60_000,
  leaseMs: 60_000,
  // As the Telegram bot this merges (gram-tg): 10 s doubling to an hour, 12 attempts.
  retryBaseMs: 10_000,
  retryMaxMs: 3600_000,
  maxAttempts: 12,
};

/** Incoming rows are kept this long: longer than providers repeat a call (WhatsApp: up to 7 days), so a repeat is dropped. */
export const DEDUPE_DAYS = 8;

export const retryDelayMs = (t: ChannelTiming, attempts: number) =>
  Math.min(t.retryBaseMs * 2 ** Math.max(0, Math.min(16, attempts - 1)), t.retryMaxMs);
