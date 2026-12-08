import type { Sql } from "../db/pool.js";
import { DEDUPE_DAYS } from "../channels/timing.js";

/**
 * Permanently delete conversations past their tenant's retention period
 * (or the server default), legacy soft-deleted conversations, and finished
 * job rows older than 30 days. Bounded batches keep each pass cheap.
 */
export async function purgeExpired(sql: Sql, defaultDays: number): Promise<number> {
  let total = 0;
  for (let i = 0; i < 20; i++) {
    const rows = await sql`
      DELETE FROM conversations WHERE id IN (
        SELECT c.id FROM conversations c JOIN tenants t ON t.id = c.tenant_id
        WHERE c.deleted_at IS NOT NULL
           OR (coalesce(t.retention_days, ${defaultDays}) > 0
               AND c.updated_at < now() - make_interval(days => coalesce(t.retention_days, ${defaultDays})))
        LIMIT 500)
      RETURNING id`;
    total += rows.length;
    if (rows.length < 500) break;
  }
  // Memories not used within the retention period go too.
  await sql`
    DELETE FROM memories m USING tenants t
    WHERE t.id = m.tenant_id AND coalesce(t.retention_days, ${defaultDays}) > 0
      AND greatest(m.updated_at, m.last_used_at) < now() - make_interval(days => coalesce(t.retention_days, ${defaultDays}))`;
  // Recorded searches follow the conversation retention.
  await sql`
    DELETE FROM searches x USING tenants t
    WHERE t.id = x.tenant_id AND coalesce(t.retention_days, ${defaultDays}) > 0
      AND x.created_at < now() - make_interval(days => coalesce(t.retention_days, ${defaultDays}))`;
  // Topic reports quote questions, so they follow the same retention.
  await sql`
    DELETE FROM topic_reports x USING tenants t
    WHERE t.id = x.tenant_id AND coalesce(t.retention_days, ${defaultDays}) > 0
      AND x.created_at < now() - make_interval(days => coalesce(t.retention_days, ${defaultDays}))`;
  // Images uploaded but never sent with a question.
  await sql`DELETE FROM attachments WHERE message_id IS NULL AND created_at < now() - interval '24 hours'`;
  await sql`DELETE FROM jobs WHERE status IN ('succeeded', 'failed') AND updated_at < now() - interval '30 days'`;
  // Live events are only needed while clients are connected; the messages themselves stay.
  await sql`DELETE FROM conversation_events WHERE created_at < now() - interval '7 days'`;
  // Channels: incoming rows only stop a provider's repeated call (their text is already in the conversation), and a
  // person's thread (their address) goes once their conversations have and nothing happened within the retention period.
  await sql`DELETE FROM channel_inbound WHERE created_at < now() - make_interval(days => ${DEDUPE_DAYS})`;
  await sql`
    DELETE FROM channel_threads x USING tenants t
    WHERE t.id = x.tenant_id AND coalesce(t.retention_days, ${defaultDays}) > 0 AND x.conversation_id IS NULL
      AND x.updated_at < now() - make_interval(days => coalesce(t.retention_days, ${defaultDays}))`;
  return total;
}

const COMPACT_BATCH = 500;

/**
 * Delete the text deltas of runs that ended more than an hour ago: they only serve streams
 * and resumes, and the message keeps the full text. Their count stays on the run (delta_count,
 * for the run inspector); the run's other events stay with the conversation. Returns how many
 * rows were deleted.
 */
export async function compactRunEvents(sql: Sql): Promise<number> {
  let total = 0;
  for (let i = 0; i < 20; i++) {
    const rows = await sql<{ n: number }[]>`
      WITH due AS (
        SELECT id FROM runs WHERE delta_count IS NULL AND finished_at < now() - interval '1 hour'
        ORDER BY finished_at LIMIT ${COMPACT_BATCH} FOR UPDATE SKIP LOCKED),
      gone AS (
        DELETE FROM run_events e USING due WHERE e.run_id = due.id AND e.type = 'message.delta' RETURNING e.run_id),
      counted AS (
        SELECT due.id, count(gone.run_id)::int AS n FROM due LEFT JOIN gone ON gone.run_id = due.id GROUP BY due.id)
      UPDATE runs r SET delta_count = counted.n FROM counted WHERE r.id = counted.id
      RETURNING counted.n`;
    total += rows.reduce((sum, r) => sum + r.n, 0);
    if (rows.length < COMPACT_BATCH) break;
  }
  return total;
}
