/**
 * When the suggested questions are checked again (1.0.43): after a change that can change their answers, and once a
 * day. Each request is a `check_suggestions` job of one assistant; one already waiting is not doubled.
 */
import type { Sql } from "../db/pool.js";
import { enqueueJob } from "../knowledge/jobs.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

/**
 * Asks for a check of the assistant's suggestions, unless one is already waiting, in the caller's transaction (or a
 * new one). Requests for one assistant take turns, so two never both find none waiting and both queue one. A waiting
 * check stays locked until the transaction ends: no worker starts it before the change that asked for it is saved.
 */
export async function requestSuggestionCheck(sql: Tx, tenantId: string, assistantId: string): Promise<void> {
  if (!("savepoint" in sql)) return void (await (sql as Sql).begin((tx) => requestSuggestionCheck(tx, tenantId, assistantId)));
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`check_suggestions:${assistantId}`}, 0))`;
  const [waiting] = await sql`
    SELECT 1 FROM jobs WHERE tenant_id = ${tenantId} AND type = 'check_suggestions' AND status = 'queued' AND payload->>'assistantId' = ${assistantId}
    LIMIT 1 FOR NO KEY UPDATE`;
  if (!waiting) await enqueueJob(sql, tenantId, "check_suggestions", { assistantId });
}

/** A check of the assistant waiting or running (`a`: the assistants row). */
const checkUnderWay = (sql: Tx) => sql`EXISTS (
  SELECT 1 FROM jobs j WHERE j.tenant_id = a.tenant_id AND j.type = 'check_suggestions' AND j.status IN ('queued', 'running') AND j.payload->>'assistantId' = a.id)`;

/** Assistants `a` that may suggest something: typed questions in any language, a feed, the most used verified answers. */
const suggests = (sql: Tx) => sql`(jsonb_array_length(a.suggestions) > 0 OR jsonb_path_exists(a.texts, '$.*.suggestions[0]')
  OR coalesce(a.suggestion_sources->>'feedSourceId', '') <> '' OR a.suggestion_sources->'verifiedAnswers' = 'true'::jsonb)`;

/**
 * A source's documents or settings changed: the assistants that search it, or show it as their feed (its access decides
 * whether its items show), and suggest something check again.
 */
export async function sourceChanged(sql: Tx, tenantId: string, sourceId: string): Promise<void> {
  const rows = await sql<{ id: string }[]>`
    SELECT a.id FROM assistants a WHERE a.tenant_id = ${tenantId} AND (${sourceId} = ANY(a.source_ids) OR a.suggestion_sources->>'feedSourceId' = ${sourceId})
      AND ${suggests(sql)} ORDER BY a.id`;
  for (const r of rows) await requestSuggestionCheck(sql, tenantId, r.id);
}

/** Whether an assistant that suggests something searches the source. */
export async function sourceSuggests(sql: Tx, tenantId: string, sourceId: string): Promise<boolean> {
  const [row] = await sql`SELECT 1 FROM assistants a WHERE a.tenant_id = ${tenantId} AND ${sourceId} = ANY(a.source_ids) AND ${suggests(sql)} LIMIT 1`;
  return !!row;
}

/**
 * Assistants that suggest something and were not checked in the last day (or never: after an upgrade), without a
 * check under way: those already waiting do not take the places of the others.
 */
export async function scheduleSuggestionChecks(sql: Sql, limit = 500): Promise<number> {
  const due = await sql<{ id: string; tenant_id: string }[]>`
    SELECT a.id, a.tenant_id FROM assistants a
    WHERE ${suggests(sql)}
      AND NOT EXISTS (SELECT 1 FROM suggestion_runs r WHERE r.assistant_id = a.id AND r.checked_at > now() - interval '1 day')
      AND NOT ${checkUnderWay(sql)}
    ORDER BY a.id
    LIMIT ${limit}`;
  for (const r of due) await requestSuggestionCheck(sql, r.tenant_id, r.id);
  return due.length;
}

/**
 * What each text's result depends on, besides the sources' documents: once it changes, the stored results no
 * longer hold (forgetChecks). Masking changes what the search models get (forModel).
 */
export function resultFields(a: { source_ids: string[]; model_alias: string; style: unknown; guardrails: unknown; redact_pii: boolean }): string {
  const style = (a.style ?? {}) as { quotesMinRelevance?: unknown };
  const guardrails = (a.guardrails ?? {}) as { blockedTerms?: unknown };
  return JSON.stringify([[...a.source_ids].sort(), a.model_alias, style.quotesMinRelevance ?? null, guardrails.blockedTerms ?? [], a.redact_pii === true]);
}

/** The stored results of the assistant's check, dropped: its texts count as not checked until the next one writes. */
export async function forgetChecks(sql: Tx, tenantId: string, assistantId: string): Promise<void> {
  await sql`DELETE FROM suggestion_checks WHERE tenant_id = ${tenantId} AND assistant_id = ${assistantId}`;
  await sql`DELETE FROM suggestion_runs WHERE tenant_id = ${tenantId} AND assistant_id = ${assistantId}`;
}

/** What an assistant's check depends on, besides its sources' documents: a change of it asks for a new check. */
export function checkedFields(a: {
  suggestions: string[];
  texts?: unknown;
  source_ids: string[];
  model_alias: string;
  main_language?: string | null;
  style: unknown;
  guardrails: unknown;
  redact_pii: boolean;
  suggestion_sources?: unknown;
}): string {
  const style = (a.style ?? {}) as { quotesMinRelevance?: unknown };
  const guardrails = (a.guardrails ?? {}) as { blockedTerms?: unknown };
  const lists = Object.entries((a.texts ?? {}) as Record<string, { suggestions?: unknown } | null>)
    .map(([code, v]) => [code, v?.suggestions ?? null])
    .sort(([x], [y]) => String(x).localeCompare(String(y)));
  const from = (a.suggestion_sources ?? {}) as { feedSourceId?: unknown; verifiedAnswers?: unknown };
  return JSON.stringify([
    a.suggestions, lists, a.source_ids, a.model_alias, a.main_language ?? null, style.quotesMinRelevance ?? null, guardrails.blockedTerms ?? [],
    from.feedSourceId ?? null, from.verifiedAnswers === true, a.redact_pii === true,
  ]);
}
