/**
 * The limit on a wait for a person (1.0.47). A request that may end at the limit has a row in handoff_waits (migration
 * 057), written with the request and deleted when the wait ends. Every server looks there every few seconds and ends
 * the waits past their limit: each under its conversation's row lock, taken with SKIP LOCKED, so a person who joins
 * first wins (the wait is no longer open when the lock is free), two servers never end the same wait, and the round
 * never waits for anyone. Whoever writes a wait row holds its conversation's row lock first: the same order everywhere.
 */
import type { Logger } from "pino";
import type { Sql } from "../db/pool.js";
import { askedAt, secondsBetween, toConversation, VISITOR_WAITING, waitExpiry, type ConversationRow } from "../db/store.js";
import { emitWebhook } from "../webhooks/webhooks.js";
import type { RunEventBus } from "./events.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

/** What the wait code needs of the event bus: the conversation's events, which every open tab follows. */
export type ConversationEvents = Pick<RunEventBus, "appendConversation">;

/** Waits ended in one round at most; the next round, a few seconds later, ends the rest. */
const BATCH = 200;

/**
 * Start the wait of the conversation's open request: it ends `minutes` from now. A row of an earlier request is
 * replaced. Under the conversation's row lock. Returns the limit.
 */
export async function startWait(tx: Tx, tenantId: string, conversationId: string, minutes: number): Promise<Date | null> {
  // requested_at copied in SQL: the request's time to the microsecond, as the expiry compares it.
  const [w] = await tx<{ expires_at: Date }[]>`
    INSERT INTO handoff_waits (conversation_id, tenant_id, requested_at, expires_at)
    SELECT id, tenant_id, handoff_at, now() + make_interval(mins => ${minutes}) FROM conversations
    WHERE tenant_id = ${tenantId} AND id = ${conversationId} AND handoff_at IS NOT NULL
    ON CONFLICT (conversation_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, requested_at = EXCLUDED.requested_at, expires_at = EXCLUDED.expires_at
    RETURNING expires_at`;
  return w?.expires_at ?? null;
}

/** The wait ends without the limit: a person joined, the team closed it or handed it back, the visitor cancelled. Under the conversation's row lock. */
export async function endWait(tx: Tx, conversationId: string): Promise<void> {
  await tx`DELETE FROM handoff_waits WHERE conversation_id = ${conversationId}`;
}

/**
 * The `handoff.expired` and `handoff.cancelled` webhooks' data: the request (its time in the inbox, as in
 * handoff.requested), its reason, and how long the visitor waited, from when they asked (askedAt).
 */
export function endedPayload(r: ConversationRow) {
  const requested = r.handoff_at!;
  const ended = r.handoff_resolved_at!;
  return {
    conversation: { id: r.id, widgetId: r.widget_id, assistantId: r.assistant_id, title: r.title },
    reason: r.handoff_reason ?? null,
    requestedAt: requested.toISOString(),
    endedAt: ended.toISOString(),
    waitedSeconds: secondsBetween(askedAt(r) ?? requested, ended),
  };
}

/** Tell every open tab of the conversation (conversation.updated); a failure is logged, the change is stored already. */
async function announce(bus: ConversationEvents, log: Logger, row: ConversationRow): Promise<void> {
  await bus
    .appendConversation(row.id, "conversation.updated", { conversation: toConversation(row) })
    .catch((err: unknown) => log.warn({ err, conversationId: row.id }, "conversation event not stored"));
}

/**
 * One round: end the waits past their limit (at most BATCH). A wait ends only while its request is still open and the
 * same one it was written for, and not recorded outside the operator hours; rows of waits that ended otherwise go too.
 * Each ended wait sends `conversation.updated` and the `handoff.expired` webhook, once. Returns how many ended.
 */
export async function expireWaits(deps: { sql: Sql; bus: ConversationEvents; log: Logger }): Promise<number> {
  const started = Date.now();
  const ended = await deps.sql.begin(async (tx) => {
    // Rows another round or a person's take-over holds are left to the next round.
    const due = await tx<{ id: string }[]>`
      SELECT c.id FROM handoff_waits w JOIN conversations c ON c.id = w.conversation_id
      WHERE w.expires_at <= now()
      ORDER BY w.expires_at LIMIT ${BATCH}
      FOR NO KEY UPDATE OF c SKIP LOCKED`;
    if (!due.length) return [];
    const ids = due.map((d) => d.id);
    const rows = await tx<ConversationRow[]>`
      UPDATE conversations c SET handoff_resolved_at = now(), handoff_expired_at = now(), handoff_wait_ended_at = now(), updated_at = now()
      FROM handoff_waits w
      WHERE c.id = ANY(${ids}) AND w.conversation_id = c.id AND w.expires_at <= now() AND w.requested_at = c.handoff_at
        AND c.mode = 'assistant' AND c.handoff_resolved_at IS NULL AND (c.handoff_released_at IS NULL OR c.handoff_released_at < c.handoff_at)
        AND c.handoff_outside_at IS NULL AND c.deleted_at IS NULL
      RETURNING c.*`;
    await tx`DELETE FROM handoff_waits WHERE conversation_id = ANY(${ids}) AND expires_at <= now()`;
    // Queued with the change: one webhook per ended wait, never one for a change that did not commit.
    for (const r of rows) await emitWebhook(tx, r.tenant_id, "handoff.expired", endedPayload(r));
    return rows;
  });
  for (const r of ended) await announce(deps.bus, deps.log, r);
  if (ended.length) deps.log.debug({ expired: ended.length, ms: Date.now() - started }, "handoff waits ended at the limit");
  return ended.length;
}

/**
 * The visitor cancels their open request: it ends as `cancelled` (closed, like one the team closed), with
 * `conversation.updated` and the `handoff.cancelled` webhook. Nothing changes when no request is open (none, ended,
 * or a person joined). Returns the conversation as it is now.
 */
export async function cancelRequest(deps: { sql: Sql; bus: ConversationEvents; log: Logger }, conv: ConversationRow): Promise<ConversationRow> {
  const { row, cancelled } = await deps.sql.begin(async (tx) => {
    const [row] = await tx<ConversationRow[]>`
      UPDATE conversations SET handoff_resolved_at = now(), handoff_cancelled_at = now(), handoff_wait_ended_at = now(), updated_at = now()
      WHERE tenant_id = ${conv.tenant_id} AND id = ${conv.id} AND ${tx.unsafe(VISITOR_WAITING)}
      RETURNING *`;
    if (!row) {
      // Nothing to cancel: the conversation as it is now, also when another tab's cancel or the limit ended it meanwhile.
      const [now] = await tx<ConversationRow[]>`SELECT *, ${waitExpiry(tx)} FROM conversations WHERE tenant_id = ${conv.tenant_id} AND id = ${conv.id}`;
      return { row: now ?? conv, cancelled: false };
    }
    await endWait(tx, row.id);
    await emitWebhook(tx, row.tenant_id, "handoff.cancelled", endedPayload(row));
    return { row: { ...row, handoff_expires_at: null }, cancelled: true };
  });
  if (cancelled) await announce(deps.bus, deps.log, row);
  return row;
}
