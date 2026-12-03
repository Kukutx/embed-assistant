/**
 * Knowledge searches that used keyword matches only because the vector search failed (for example
 * the embeddings model is down), per tenant over the last hour. In memory: each server process
 * counts its own, and old failures drop out as the window slides.
 */

const WINDOW_MS = 3_600_000;
const SLOT_MS = 60_000;
const SLOTS = WINDOW_MS / SLOT_MS;

interface Tally {
  /** Failures per minute slot (slot = time / SLOT_MS). */
  slots: Map<number, number>;
  lastAt: number;
  /** The embeddings deployment of the last failure. */
  deploymentId: string | null;
}

const tallies = new Map<string, Tally>();
let sweptAt = 0;

const oldest = (now: number) => Math.floor(now / SLOT_MS) - SLOTS + 1;

/** Notes one search that fell back to keyword matches. */
export function noteKeywordOnlySearch(tenantId: string, deploymentId: string | null, now = Date.now()): void {
  // Tenants with nothing in the window are dropped, at most once a minute.
  if (Math.abs(now - sweptAt) >= SLOT_MS) {
    sweptAt = now;
    for (const [id, t] of tallies) if (t.lastAt < now - WINDOW_MS) tallies.delete(id);
  }
  let t = tallies.get(tenantId);
  if (!t) tallies.set(tenantId, (t = { slots: new Map(), lastAt: now, deploymentId }));
  const slot = Math.floor(now / SLOT_MS);
  t.slots.set(slot, (t.slots.get(slot) ?? 0) + 1);
  for (const s of t.slots.keys()) if (s < oldest(now)) t.slots.delete(s);
  if (now >= t.lastAt) {
    t.lastAt = now;
    t.deploymentId = deploymentId;
  }
}

/** Failures in the last hour, the time of the last one and its embeddings deployment. */
export function keywordOnlySearches(tenantId: string, now = Date.now()): { failures: number; lastAt: string | null; deploymentId: string | null } {
  const t = tallies.get(tenantId);
  let failures = 0;
  if (t) for (const [s, n] of t.slots) if (s >= oldest(now)) failures += n;
  if (!t || !failures) return { failures: 0, lastAt: null, deploymentId: null };
  return { failures, lastAt: new Date(t.lastAt).toISOString(), deploymentId: t.deploymentId };
}
