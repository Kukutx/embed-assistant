/**
 * The usage ledger (migration 052): tokens and answers per tenant, widget and UTC day (the day each answer started),
 * kept when conversations are deleted. Triggers on `runs` fill it in the same statement as each run's own write; the
 * daily token budget and the usage totals read it. It holds no text, no conversation and no visitor.
 */
import type { Sql } from "../db/pool.js";

/** Midnight UTC starting a period of `days` whole UTC days that ends today (today is the last of them). */
export function utcDaysStart(days: number, now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
}

/** A tenant's answers and tokens from the UTC day of `from` on, deleted conversations included. */
export async function usageSince(sql: Sql, tenantId: string, from: Date): Promise<{ runs: number; inputTokens: number; outputTokens: number }> {
  const [r] = await sql<{ runs: string | null; inp: string | null; out: string | null }[]>`
    SELECT sum(runs) AS runs, sum(input_tokens) AS inp, sum(output_tokens) AS out
    FROM usage_ledger WHERE tenant_id = ${tenantId} AND day >= (${from}::timestamptz AT TIME ZONE 'UTC')::date`;
  return { runs: Number(r?.runs ?? 0), inputTokens: Number(r?.inp ?? 0), outputTokens: Number(r?.out ?? 0) };
}

/**
 * Counts the tokens of a run deleted (with its conversation) while it ran: its own write found no row, so the triggers
 * could not count them. Only while the run is gone, in one statement, so a run still stored is never counted twice.
 * True when they were added.
 */
export async function addUsageOfDeletedRun(
  sql: Sql,
  r: { runId: string; tenantId: string; widgetId: string; createdAt: Date; inputTokens: number; outputTokens: number },
): Promise<boolean> {
  if (r.inputTokens + r.outputTokens <= 0) return false;
  const rows = await sql`
    INSERT INTO usage_ledger AS u (tenant_id, widget_id, day, input_tokens, output_tokens)
    SELECT ${r.tenantId}::text, ${r.widgetId}::text, (${r.createdAt}::timestamptz AT TIME ZONE 'UTC')::date, ${r.inputTokens}::bigint, ${r.outputTokens}::bigint
    WHERE NOT EXISTS (SELECT 1 FROM runs WHERE id = ${r.runId})
      AND EXISTS (SELECT 1 FROM tenants WHERE id = ${r.tenantId})
    ON CONFLICT (tenant_id, widget_id, day) DO UPDATE
      SET input_tokens = u.input_tokens + EXCLUDED.input_tokens, output_tokens = u.output_tokens + EXCLUDED.output_tokens
    RETURNING 1`;
  return rows.length > 0;
}
