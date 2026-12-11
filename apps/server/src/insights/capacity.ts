/**
 * Capacity and forecast for the console's overview: who answered and how fast, each widget's
 * daily token budget and where it is heading, storage, an optional cost estimate, and alerts as
 * stable codes that the console puts into plain words. Periods follow the overview (whole
 * calendar days in the viewer's time zone); budgets follow their own UTC days.
 */
import type { CapacityAlert, CapacityBudget, CapacityDeployment, CapacityPeriod, CapacityReport, ModelAliasProblem, ModelKind, ShorterList, SourceSyncNote } from "@m-ai-a/protocol";
import { publicSuffixWildcard } from "../auth/origin.js";
import type { Config } from "../config.js";
import type { Sql } from "../db/pool.js";
import { documentCount } from "../db/store.js";
import { connectionLocation } from "../models/connections.js";
import { dataLocation, isLocalModelUrl } from "../models/location.js";
import { invalidVectorIndexes } from "../knowledge/ingest.js";
import { keywordOnlySearches } from "../knowledge/searchHealth.js";
import { refusedList, syncNotes } from "../knowledge/apiSyncState.js";
import type { SourceRow } from "../db/store.js";
import { iso } from "../lib/time.js";
import type { ModelRegistry } from "../models/registry.js";
import { unreadableSecrets, type SecretKind, type UnreadableSecret } from "../ops/rotateSecrets.js";
import { fewAtATime, REPORT_QUERY_WIDTH } from "./fewAtATime.js";
import { periodBounds, validTimeZone } from "./overview.js";

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Complete UTC days behind the budget average and trend. */
const BUDGET_HISTORY_DAYS = 7;

export interface CapacityThresholds {
  /** Answers in the period before the rate alerts (fallbacks, failures, speed) apply. */
  minAnswers: number;
  fallbackPercent: number;
  failedPercent: number;
  firstTokenMs: number;
  budgetPercent: number;
  budgetDays: number;
  storagePercent: number;
}

type ThresholdConfig = Pick<
  Config,
  | "CAPACITY_ALERT_MIN_ANSWERS"
  | "CAPACITY_ALERT_FALLBACK_PERCENT"
  | "CAPACITY_ALERT_FAILED_PERCENT"
  | "CAPACITY_ALERT_FIRST_TOKEN_MS"
  | "CAPACITY_ALERT_BUDGET_PERCENT"
  | "CAPACITY_ALERT_BUDGET_DAYS"
  | "CAPACITY_ALERT_STORAGE_PERCENT"
>;

export const capacityThresholds = (cfg: ThresholdConfig): CapacityThresholds => ({
  minAnswers: cfg.CAPACITY_ALERT_MIN_ANSWERS,
  fallbackPercent: cfg.CAPACITY_ALERT_FALLBACK_PERCENT,
  failedPercent: cfg.CAPACITY_ALERT_FAILED_PERCENT,
  firstTokenMs: cfg.CAPACITY_ALERT_FIRST_TOKEN_MS,
  budgetPercent: cfg.CAPACITY_ALERT_BUDGET_PERCENT,
  budgetDays: cfg.CAPACITY_ALERT_BUDGET_DAYS,
  storagePercent: cfg.CAPACITY_ALERT_STORAGE_PERCENT,
});

/** Kept here for older imports; models/location.ts holds the rule. */
export { isLocalModelUrl };

export type FailoverCause = "key" | "credit" | "rate_limit" | "not_found" | "timeout" | "server" | "other";

/** A stored failover reason (runs/timings.ts) as a plain cause. */
export function failoverCause(error: string | null): FailoverCause {
  if (error === "timeout") return "timeout";
  const status = Number(/^HTTP (\d{3})$/.exec(error ?? "")?.[1] ?? 0);
  if (status === 401 || status === 403) return "key";
  if (status === 402) return "credit";
  if (status === 429) return "rate_limit";
  if (status === 404) return "not_found";
  if (status === 408) return "timeout";
  if (status >= 500) return "server";
  return "other";
}

/**
 * On the least-squares trend of daily use (oldest first, the last entry being yesterday), in how
 * many days from today one day's use reaches `limit` (at least 1); null when the trend is flat or
 * falling, or further away than `horizon` days.
 */
export function daysToReach(days: number[], limit: number, horizon = 365): number | null {
  const n = days.length;
  if (n < 2 || limit <= 0) return null;
  const mx = (n - 1) / 2;
  const my = days.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  days.forEach((y, i) => {
    num += (i - mx) * (y - my);
    den += (i - mx) ** 2;
  });
  const slope = num / den;
  if (!(slope > 0)) return null;
  // Today is x = n; tomorrow is the first day the forecast can still change.
  const today = my + slope * (n - mx);
  const d = Math.max(1, Math.ceil((limit - today) / slope));
  return d <= horizon ? d : null;
}

/** Where one widget's budget stands now and where it is heading. */
export function budgetForecast(p: { budget: number | null; usedToday: number; lastDays: number[]; now: Date }) {
  const dayStart = Date.UTC(p.now.getUTCFullYear(), p.now.getUTCMonth(), p.now.getUTCDate());
  const resetsAt = new Date(dayStart + DAY);
  const averageDaily = p.lastDays.length ? p.lastDays.reduce((a, b) => a + b, 0) / p.lastDays.length : 0;
  if (!p.budget) return { resetsAt, runsOutAt: null, usedUp: false, averageDaily, averageShare: null, daysToBudget: null };
  const usedUp = p.usedToday >= p.budget;
  // Today's pace, over at least an hour so a few early answers do not predict too much.
  const rate = p.usedToday / Math.max(p.now.getTime() - dayStart, HOUR);
  let runsOutAt: Date | null = null;
  if (!usedUp && rate > 0) {
    const at = p.now.getTime() + (p.budget - p.usedToday) / rate;
    if (at < resetsAt.getTime()) runsOutAt = new Date(at);
  }
  return { resetsAt, runsOutAt, usedUp, averageDaily, averageShare: averageDaily / p.budget, daysToBudget: daysToReach(p.lastDays, p.budget) };
}

export interface AlertInput {
  current: CapacityPeriod;
  previous: CapacityPeriod;
  /** Answers that needed a failover, or the quotes-only mode while a language model is set up. */
  fallbacks: number;
  /** The deployment that failed over most often in the period, and its most frequent cause. */
  topFailure: { id: string; name: string; cause: FailoverCause } | null;
  budgets: CapacityBudget[];
  storage: CapacityReport["storage"];
  /** `documents`: what the source holds now (0 when nothing was ever read, so answers have nothing from it). */
  failedSources: { id: string; name: string; error: string | null; documents?: number }[];
  /** Crawled sources whose last sync read them only in part, and why (one entry per reason). */
  partialSources?: { id: string; name: string; type: string; note: SourceSyncNote; goneRemoved?: number }[];
  /** List sources whose last sync refused a much shorter list, which can be accepted (see the source's shorterList). */
  refusedSources?: { id: string; name: string; list: ShorterList }[];
  /** Searches that used keyword matches only in the last hour (this server process), and the embeddings deployment. */
  keywordOnly?: { failures: number; lastAt: string | null; target: { id: string; name: string } | null };
  /** Problems of the model aliases the tenant's assistants use (ModelRegistry.aliasProblems), with those assistants' names. */
  aliasProblems?: (ModelAliasProblem & { alias: string; assistants?: string[]; connected?: boolean; name?: string })[];
  /** Allowed-site entries that are wildcards on a public suffix: they match nothing. */
  publicSuffixOrigins?: { widgetId: string; widgetName: string; entry: string }[];
  /** Stored secrets that cannot be read (saved under another SECRET_KEY). */
  unreadableSecrets?: UnreadableSecret[];
  /** Dimensions of the tenant's passages whose vector index a failed build left invalid (knowledge/ingest.ts). */
  invalidVectorIndexes?: number[];
}

/** Secrets whose loss affects visitors now (answers, signed-in users, tools); the others: sync, webhooks, console sign-in. */
const VISITOR_SECRETS = new Set<SecretKind>(["model_connection", "widget", "action", "mcp_server"]);

const percent = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);
const CODE_ORDER: CapacityAlert["code"][] = [
  "private_alias_missing",
  "alias_missing",
  "secret_unreadable",
  "budget_used_up",
  "storage_high",
  "model_fallbacks",
  "search_keyword_only",
  "vector_index_invalid",
  "failed_answers",
  "budget_runs_out_today",
  "source_sync_failed",
  "source_sync_partial",
  "slow_first_token",
  "budget_average_high",
  "budget_trend",
  "model_unreachable",
  "private_model_dropped",
  "private_outside_only",
  "private_outside_first",
  "model_order_ignored",
  "origin_public_suffix",
];

/** Up to five names, for a message ("A, B, C and 2 more" is the console's to write). */
const someNames = (names: string[] = []) => names.slice(0, 5).join(", ");

/** Alerts from the report's figures, most urgent first. */
export function capacityAlerts(i: AlertInput, t: CapacityThresholds): CapacityAlert[] {
  const out: CapacityAlert[] = [];
  const cur = i.current;
  const enough = cur.answers >= t.minAnswers;
  if (enough && i.fallbacks > 0 && (i.fallbacks / cur.answers) * 100 >= t.fallbackPercent) {
    const f = i.topFailure;
    out.push({
      code: "model_fallbacks",
      severity: "warning",
      params: { percent: percent(i.fallbacks, cur.answers), count: i.fallbacks, total: cur.answers, deployment: f?.name ?? null, cause: f?.cause ?? null },
      target: f ? { type: "deployment", id: f.id, name: f.name } : null,
    });
  }
  const k = i.keywordOnly;
  if (k && k.failures > 0) {
    out.push({
      code: "search_keyword_only",
      severity: "warning",
      params: { failures: k.failures, lastAt: k.lastAt },
      target: k.target ? { type: "deployment", id: k.target.id, name: k.target.name } : null,
    });
  }
  const invalid = i.invalidVectorIndexes ?? [];
  if (invalid.length) {
    // Search by meaning still works, without its index: slower, more so as the knowledge grows.
    out.push({ code: "vector_index_invalid", severity: "warning", params: { count: invalid.length, indexes: invalid.map((d) => `chunks_embedding_${d}`).join(", ") }, target: null });
  }
  if (enough && cur.failed > 0 && (cur.failed / cur.answers) * 100 >= t.failedPercent) {
    const prev = i.previous;
    out.push({
      code: "failed_answers",
      severity: "warning",
      params: { percent: percent(cur.failed, cur.answers), count: cur.failed, total: cur.answers, previousPercent: prev.answers ? percent(prev.failed, prev.answers) : null },
      target: null,
    });
  }
  if (enough && cur.p95FirstTokenMs !== null && cur.p95FirstTokenMs > t.firstTokenMs) {
    out.push({ code: "slow_first_token", severity: "warning", params: { p95Ms: Math.round(cur.p95FirstTokenMs), thresholdMs: t.firstTokenMs }, target: null });
  }
  for (const b of i.budgets) {
    if (b.budget === null) continue;
    const target = { type: "widget" as const, id: b.widgetId, name: b.widgetName };
    const base = { widget: b.widgetName, budget: b.budget, used: b.usedToday };
    if (b.usedUp) out.push({ code: "budget_used_up", severity: "critical", params: { ...base, resetsAt: b.resetsAt }, target });
    else if (b.runsOutAt) out.push({ code: "budget_runs_out_today", severity: "warning", params: { ...base, runsOutAt: b.runsOutAt, resetsAt: b.resetsAt }, target });
    else if (b.averageShare !== null && b.averageShare * 100 >= t.budgetPercent) {
      out.push({ code: "budget_average_high", severity: "warning", params: { ...base, average: Math.round(b.averageDaily), percent: Math.round(b.averageShare * 100) }, target });
    } else if (b.daysToBudget !== null && b.daysToBudget <= t.budgetDays) {
      out.push({ code: "budget_trend", severity: "warning", params: { ...base, average: Math.round(b.averageDaily), days: b.daysToBudget }, target });
    }
  }
  const s = i.storage;
  if (s.attachmentCap && (s.attachmentBytes / s.attachmentCap) * 100 >= t.storagePercent) {
    out.push({
      code: "storage_high",
      severity: s.attachmentBytes >= s.attachmentCap ? "critical" : "warning",
      params: { percent: percent(s.attachmentBytes, s.attachmentCap), used: s.attachmentBytes, cap: s.attachmentCap },
      target: null,
    });
  }
  for (const src of i.failedSources) {
    out.push({ code: "source_sync_failed", severity: "warning", params: { source: src.name, error: src.error, documents: src.documents ?? null }, target: { type: "source", id: src.id, name: src.name } });
  }
  for (const src of i.partialSources ?? []) {
    // The note's own figures (`limit`, `count`, or the `url` of a sitemap that could not be read), and `goneRemoved`:
    // the pages found gone that the read removed.
    const params = { source: src.name, type: src.type, reason: src.note.code, ...src.note.params, ...(src.goneRemoved ? { goneRemoved: src.goneRemoved } : {}) };
    out.push({ code: "source_sync_partial", severity: "warning", params, target: { type: "source", id: src.id, name: src.name } });
  }
  for (const src of i.refusedSources ?? []) {
    // What lists it, its items and what they were measured against (`measure`: the documents held, or the last
    // complete sync), for the console to word; the list itself is accepted in Knowledge.
    const { listedBy, items, lastComplete, held } = src.list;
    const params = { source: src.name, listedBy, items, lastComplete, measure: held ? "held" : "last_sync" };
    out.push({ code: "source_list_refused", severity: "warning", params, target: { type: "source", id: src.id, name: src.name } });
  }
  for (const p of i.aliasProblems ?? []) {
    const alias = { type: "alias" as const, id: p.alias, name: p.alias };
    // Without models of its own, `private` answers with quotes only: visitors are affected now.
    if (p.code === "private_alias_missing") out.push({ code: p.code, severity: "critical", params: { alias: p.alias }, target: alias });
    // An alias nobody defines: its assistants get the standard models, which may keep data elsewhere.
    else if (p.code === "alias_missing") {
      out.push({ code: p.code, severity: "critical", params: { alias: p.alias, assistants: someNames(p.assistants), count: p.assistants?.length ?? 0 }, target: alias });
    } else if (p.code === "private_model_dropped") {
      // source: a console connection the admin can fix, or the server's configuration. A connection by its name, not its id.
      const name = p.name ?? p.deployment ?? null;
      out.push({ code: p.code, severity: "warning", params: { alias: p.alias, deployment: name, source: p.connected ? "console" : "server" }, target: p.deployment ? { type: "deployment", id: p.deployment, name: name ?? p.deployment } : alias });
    } else if (p.code === "model_unreachable") {
      // One alert per connection, whichever aliases list it.
      if (!p.deployment || out.some((a) => a.code === p.code && a.target?.id === p.deployment)) continue;
      const name = p.name ?? p.deployment;
      out.push({ code: p.code, severity: "warning", params: { alias: p.alias, deployment: name, fix: p.fix ?? "outbound" }, target: { type: "deployment", id: p.deployment, name } });
    } else out.push({ code: p.code, severity: "warning", params: { alias: p.alias }, target: alias });
  }
  for (const o of i.publicSuffixOrigins ?? []) {
    out.push({ code: "origin_public_suffix", severity: "warning", params: { widget: o.widgetName, entry: o.entry }, target: { type: "widget", id: o.widgetId, name: o.widgetName } });
  }
  // One alert per kind of object (AI models, widgets, actions…), naming them.
  const unreadable = new Map<SecretKind, string[]>();
  for (const x of i.unreadableSecrets ?? []) unreadable.set(x.kind, [...(unreadable.get(x.kind) ?? []), x.name]);
  for (const [kind, names] of unreadable) {
    const sorted = names.sort((a, b) => a.localeCompare(b));
    out.push({ code: "secret_unreadable", severity: VISITOR_SECRETS.has(kind) ? "critical" : "warning", params: { kind, count: sorted.length, names: someNames(sorted) }, target: null });
  }
  const rank = (a: CapacityAlert) => (a.severity === "critical" ? 0 : 1) * 100 + CODE_ORDER.indexOf(a.code);
  return out.sort((a, b) => rank(a) - rank(b) || (a.target?.name ?? "").localeCompare(b.target?.name ?? ""));
}

export interface CapacityDeps {
  sql: Sql;
  models: ModelRegistry;
  /** Reads stored secrets, to warn about those saved under another SECRET_KEY; without it, no such check. */
  key?: Buffer;
  cfg: Pick<Config, "DEFAULT_DAILY_TOKEN_BUDGET" | "UPLOAD_STORAGE_PER_TENANT"> & Partial<Pick<Config, "OUTBOUND_ALLOW_PRIVATE_NETWORKS">> & ThresholdConfig;
}

interface RunGroup {
  cur: boolean;
  day: string;
  dep: string | null;
  alias: string;
  status: string;
  extractive: string;
  /** An answer failed over (helper calls do not count). */
  failed_over: boolean;
  n: number;
  /** All tokens of the runs, helper calls included. */
  inp: number;
  out: number;
  /** Of those, the helper calls' tokens (on their own deployments). */
  hinp: number;
  hout: number;
  /** Failovers of helper calls. */
  hfo: number;
}

/** Helper calls' tokens on one deployment and day. */
interface HelperGroup {
  cur: boolean;
  day: string;
  dep: string;
  inp: number;
  out: number;
}

interface ConnectionInfo {
  id: string;
  name: string;
  provider: string;
  base_url: string | null;
  model: string;
  input_price_per_mtok: number | null;
  output_price_per_mtok: number | null;
}

/**
 * What kind of model a deployment id is, for reports: a console connection by its address, else the server's
 * configuration; an id neither knows (removed since) is `other`, unless it is the quotes-only mode.
 */
export function deploymentKind(dep: string, connection: { provider: string; base_url: string | null } | undefined, models: ModelRegistry, allowPrivate: boolean): ModelKind {
  const m = models.deployment(dep);
  if (connection) return connectionLocation({ provider: connection.provider, baseUrl: connection.base_url }, allowPrivate) === "network" ? "local" : "cloud";
  if (m) return m.provider === "builtin" ? "extractive" : dataLocation(m) === "network" ? "local" : "cloud";
  return dep === "extractive" ? "extractive" : "other";
}

/** Calendar dates in `tz` from the day of `from` to the day of the last millisecond before `to` (YYYY-MM-DD). */
function datesBetween(from: Date, to: Date, tz: string): string[] {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const start = Date.parse(`${fmt.format(from)}T00:00:00Z`);
  const end = Date.parse(`${fmt.format(new Date(to.getTime() - 1))}T00:00:00Z`);
  const out: string[] = [];
  for (let t = start; t <= end; t += DAY) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

export async function capacity(d: CapacityDeps, tenantId: string, days: number, timeZone: string, now = new Date()): Promise<CapacityReport> {
  const { sql } = d;
  const tz = validTimeZone(timeZone) ? timeZone : "UTC";
  const { from, to, prevFrom, prevTo } = await periodBounds(sql, days, tz);
  const utcToday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const inPeriods = sql`tenant_id = ${tenantId} AND created_at >= ${prevFrom} AND created_at < ${to} AND (created_at >= ${from} OR created_at < ${prevTo})`;
  const failoverList = sql`CASE WHEN jsonb_typeof(timings->'failovers') = 'array' THEN timings->'failovers' ELSE '[]'::jsonb END`;
  const helperList = sql`CASE WHEN jsonb_typeof(timings->'helpers') = 'array' THEN timings->'helpers' ELSE '[]'::jsonb END`;
  // Failovers without a phase (before 1.0.42) were answers.
  const isHelper = sql`coalesce(f->>'phase', 'answer') = 'helper'`;
  const dayOf = sql`to_char((created_at AT TIME ZONE ${tz})::date, 'YYYY-MM-DD')`;
  const [groups, helperGroups, speed, deploymentSpeed, failoverRows, widgets, widgetDays, [store], failedSources, connections, aliasRows, unreadable, partialRows, invalidIndexes] = await fewAtATime(REPORT_QUERY_WIDTH, [
    () => sql<RunGroup[]>`
      SELECT cur, day, dep, alias, status, extractive, failed_over, count(*)::int AS n,
        coalesce(sum(inp), 0)::float8 AS inp, coalesce(sum(out), 0)::float8 AS out,
        coalesce(sum(hinp), 0)::float8 AS hinp, coalesce(sum(hout), 0)::float8 AS hout, coalesce(sum(hfo), 0)::int AS hfo
      FROM (
        SELECT created_at >= ${from} AS cur, ${dayOf} AS day, deployment_id AS dep, model_alias AS alias, status,
          coalesce(timings->>'extractive', 'none') AS extractive, input_tokens AS inp, output_tokens AS out,
          jsonb_array_length(x.fl) > 0 AND EXISTS (SELECT 1 FROM jsonb_array_elements(x.fl) f WHERE NOT ${isHelper}) AS failed_over,
          CASE WHEN jsonb_array_length(x.fl) = 0 THEN 0 ELSE (SELECT count(*) FROM jsonb_array_elements(x.fl) f WHERE ${isHelper}) END AS hfo,
          CASE WHEN jsonb_array_length(x.hl) = 0 THEN 0 ELSE (SELECT sum((h->>'inputTokens')::float8) FROM jsonb_array_elements(x.hl) h) END AS hinp,
          CASE WHEN jsonb_array_length(x.hl) = 0 THEN 0 ELSE (SELECT sum((h->>'outputTokens')::float8) FROM jsonb_array_elements(x.hl) h) END AS hout
        FROM runs, LATERAL (SELECT ${failoverList} AS fl, ${helperList} AS hl) x
        WHERE ${inPeriods}
      ) r
      GROUP BY 1, 2, 3, 4, 5, 6, 7`,
    () => sql<HelperGroup[]>`
      SELECT created_at >= ${from} AS cur, ${dayOf} AS day, h->>'deployment' AS dep,
        coalesce(sum((h->>'inputTokens')::float8), 0)::float8 AS inp, coalesce(sum((h->>'outputTokens')::float8), 0)::float8 AS out
      FROM runs, jsonb_array_elements(${helperList}) h
      WHERE ${inPeriods} AND jsonb_typeof(timings->'helpers') = 'array'
      GROUP BY 1, 2, 3`,
    () => sql<{ cur: boolean; p50: number | null; p95: number | null }[]>`
      SELECT created_at >= ${from} AS cur,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY first_token_ms) AS p50,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY first_token_ms) AS p95
      FROM runs WHERE ${inPeriods} GROUP BY 1`,
    () => sql<{ dep: string; p95: number | null }[]>`
      SELECT deployment_id AS dep, percentile_cont(0.95) WITHIN GROUP (ORDER BY first_token_ms) AS p95
      FROM runs WHERE tenant_id = ${tenantId} AND created_at >= ${from} AND created_at < ${to} AND deployment_id IS NOT NULL
      GROUP BY 1`,
    () => sql<{ dep: string; error: string | null; helper: boolean; n: number }[]>`
      SELECT f->>'deployment' AS dep, f->>'error' AS error, ${isHelper} AS helper, count(*)::int AS n
      FROM runs, jsonb_array_elements(${failoverList}) f
      WHERE tenant_id = ${tenantId} AND created_at >= ${from} AND created_at < ${to} AND timings IS NOT NULL
      GROUP BY 1, 2, 3`,
    () => sql<{ id: string; name: string; widget_budget: number | null; tenant_budget: number | null; allowed_origins: string[] }[]>`
      SELECT w.id, w.name, w.daily_token_budget AS widget_budget, t.daily_token_budget AS tenant_budget, w.allowed_origins
      FROM widgets w JOIN tenants t ON t.id = w.tenant_id
      WHERE w.tenant_id = ${tenantId} ORDER BY w.created_at, w.id`,
    // Budgets from the usage ledger, as they are enforced: deleted conversations still count.
    () => sql<{ widget_id: string; day: number; tokens: number }[]>`
      SELECT widget_id, day - (${utcToday}::timestamptz AT TIME ZONE 'UTC')::date AS day, (input_tokens + output_tokens)::float8 AS tokens
      FROM usage_ledger
      WHERE tenant_id = ${tenantId} AND day >= (${utcToday}::timestamptz AT TIME ZONE 'UTC')::date - ${BUDGET_HISTORY_DAYS}::int`,
    () => sql<{ bytes: number; sources: number; documents: number; chunks: number }[]>`
      SELECT (SELECT coalesce(sum(size), 0)::float8 FROM attachments WHERE tenant_id = ${tenantId}) AS bytes,
        (SELECT count(*)::int FROM knowledge_sources WHERE tenant_id = ${tenantId}) AS sources,
        (SELECT count(*)::int FROM documents WHERE tenant_id = ${tenantId}
           AND source_id IN (SELECT id FROM knowledge_sources WHERE tenant_id = ${tenantId})) AS documents,
        (SELECT count(*)::int FROM chunks WHERE tenant_id = ${tenantId}) AS chunks`,
    () => sql<{ id: string; name: string; error: string | null; documents: number }[]>`
      SELECT s.id, s.name, s.last_error AS error, (${documentCount(sql)})::int AS documents
      FROM knowledge_sources s WHERE s.tenant_id = ${tenantId} AND s.status = 'failed' ORDER BY s.name`,
    () => sql<ConnectionInfo[]>`
      SELECT id, name, provider, base_url, model, input_price_per_mtok, output_price_per_mtok
      FROM model_connections WHERE tenant_id = ${tenantId}`,
    () => sql<{ name: string; model_alias: string }[]>`SELECT name, model_alias FROM assistants WHERE tenant_id = ${tenantId} ORDER BY name`,
    () => (d.key ? unreadableSecrets(sql, d.key, tenantId) : Promise.resolve([])),
    // Sources whose last sync noted a partial read or refused a list (see syncNotes and refusedList: only under the
    // settings it read with). A refused empty list fails the sync: its alert is the failed one.
    () => sql<Pick<SourceRow, "id" | "name" | "type" | "status" | "url" | "config" | "max_pages" | "sync_state">[]>`
      SELECT id, name, type, status, url, config, max_pages, sync_state FROM knowledge_sources
      WHERE tenant_id = ${tenantId} AND status = 'succeeded' AND (sync_state ? 'partial' OR sync_state ? 'refused') ORDER BY name`,
    () => invalidVectorIndexes(sql, { tenantId }),
  ]);

  // Who each deployment is: a console connection, else the server's configuration.
  const models = d.models.forTenant(tenantId);
  const conn = new Map(connections.map((c) => [c.id, c]));
  const kindCache = new Map<string, ModelKind>();
  const kindOf = (dep: string): ModelKind => {
    let k = kindCache.get(dep);
    if (k) return k;
    k = deploymentKind(dep, conn.get(dep), models, d.cfg.OUTBOUND_ALLOW_PRIVATE_NETWORKS ?? false);
    kindCache.set(dep, k);
    return k;
  };
  const nameOf = (dep: string) => conn.get(dep)?.name ?? dep;
  const priced = new Map(
    connections
      .filter((c) => c.input_price_per_mtok !== null || c.output_price_per_mtok !== null)
      .map((c) => [c.id, { inp: c.input_price_per_mtok ?? 0, out: c.output_price_per_mtok ?? 0 }]),
  );
  const withCost = priced.size > 0;
  const price = (dep: string | null, inp: number, out: number) => {
    const p = dep ? priced.get(dep) : undefined;
    return p ? (inp * p.inp + out * p.out) / 1e6 : 0;
  };
  /** The answers' tokens at their deployment's price; helper calls are priced on their own (helperGroups). */
  const costOf = (g: RunGroup) => price(g.dep, g.inp - g.hinp, g.out - g.hout);
  const helperCost = (h: HelperGroup) => price(h.dep, h.inp, h.out);
  const hasModel = new Map<string, boolean>();
  const languageModelFor = (alias: string) => {
    if (!hasModel.has(alias)) hasModel.set(alias, models.hasLanguageModel(alias));
    return hasModel.get(alias)!;
  };

  /** A period's figures, and how many of its answers needed a fallback. */
  const period = (cur: boolean): { p: CapacityPeriod; fallbacks: number } => {
    let fallbacks = 0;
    const p: CapacityPeriod = {
      from: iso(cur ? from : prevFrom),
      to: iso(cur ? to : prevTo),
      answers: 0,
      failed: 0,
      inputTokens: 0,
      outputTokens: 0,
      failovers: 0,
      helperFailovers: 0,
      extractiveNoModel: 0,
      extractiveBudget: 0,
      byKind: { cloud: 0, local: 0, extractive: 0, other: 0 },
      p50FirstTokenMs: null,
      p95FirstTokenMs: null,
      cost: withCost ? 0 : null,
    };
    for (const g of groups) {
      if (g.cur !== cur) continue;
      p.answers += g.n;
      if (g.status === "failed") p.failed += g.n;
      p.inputTokens += g.inp;
      p.outputTokens += g.out;
      if (g.failed_over) p.failovers += g.n;
      p.helperFailovers += g.hfo;
      if (g.extractive === "model") p.extractiveNoModel += g.n;
      if (g.extractive === "budget") p.extractiveBudget += g.n;
      if (g.failed_over || (g.extractive === "model" && languageModelFor(g.alias))) fallbacks += g.n;
      if (g.status === "completed" && (g.dep || g.extractive !== "none")) p.byKind[g.extractive !== "none" ? "extractive" : kindOf(g.dep!)] += g.n;
      if (p.cost !== null) p.cost += costOf(g);
    }
    if (p.cost !== null) for (const h of helperGroups) if (h.cur === cur) p.cost += helperCost(h);
    const sp = speed.find((s) => s.cur === cur);
    p.p50FirstTokenMs = sp?.p50 ?? null;
    p.p95FirstTokenMs = sp?.p95 ?? null;
    if (p.cost !== null) p.cost = round6(p.cost);
    return { p, fallbacks };
  };
  const { p: current, fallbacks } = period(true);
  const { p: previous } = period(false);

  const byDay = new Map(datesBetween(from, to, tz).map((date) => [date, { date, answers: 0, failed: 0, inputTokens: 0, outputTokens: 0, failovers: 0, extractive: 0, cost: withCost ? 0 : null } as CapacityReport["daily"][number]]));
  const deps = new Map<string, CapacityDeployment>();
  const deployment = (id: string): CapacityDeployment => {
    let x = deps.get(id);
    if (!x) {
      const c = conn.get(id);
      x = {
        id,
        name: nameOf(id),
        model: c?.model ?? models.deployment(id)?.model ?? null,
        kind: kindOf(id),
        connected: !!c,
        answers: 0,
        failed: 0,
        failedOver: 0,
        helperFailedOver: 0,
        inputTokens: 0,
        outputTokens: 0,
        p95FirstTokenMs: deploymentSpeed.find((s) => s.dep === id)?.p95 ?? null,
        cost: withCost && priced.has(id) ? 0 : null,
      };
      deps.set(id, x);
    }
    return x;
  };
  let partial = false;
  for (const g of groups) {
    if (!g.cur) continue;
    const day = byDay.get(g.day);
    if (day) {
      day.answers += g.n;
      if (g.status === "failed") day.failed += g.n;
      day.inputTokens += g.inp;
      day.outputTokens += g.out;
      if (g.failed_over) day.failovers += g.n;
      if (g.extractive !== "none") day.extractive += g.n;
      if (day.cost !== null) day.cost += costOf(g);
    }
    if (!g.dep) continue;
    const x = deployment(g.dep);
    if (g.status === "completed") x.answers += g.n;
    if (g.status === "failed") x.failed += g.n;
    x.inputTokens += g.inp - g.hinp;
    x.outputTokens += g.out - g.hout;
    if (x.cost !== null) x.cost += costOf(g);
    if (withCost && !priced.has(g.dep) && g.extractive === "none" && ["cloud", "other"].includes(kindOf(g.dep)) && g.inp - g.hinp + g.out - g.hout > 0) partial = true;
  }
  // Helper calls: their tokens and cost on the deployment that served them.
  for (const h of helperGroups) {
    if (!h.cur || !h.dep) continue;
    const d = byDay.get(h.day);
    if (d && d.cost !== null) d.cost += helperCost(h);
    const x = deployment(h.dep);
    x.inputTokens += h.inp;
    x.outputTokens += h.out;
    if (x.cost !== null) x.cost += helperCost(h);
    if (withCost && !priced.has(h.dep) && ["cloud", "other"].includes(kindOf(h.dep)) && h.inp + h.out > 0) partial = true;
  }
  const failures = new Map<string, Map<FailoverCause, number>>();
  for (const f of failoverRows) {
    if (!f.dep) continue;
    if (f.helper) {
      deployment(f.dep).helperFailedOver += f.n;
      continue;
    }
    deployment(f.dep).failedOver += f.n;
    const causes = failures.get(f.dep) ?? new Map<FailoverCause, number>();
    const cause = failoverCause(f.error);
    causes.set(cause, (causes.get(cause) ?? 0) + f.n);
    failures.set(f.dep, causes);
  }
  const deploymentList = [...deps.values()]
    .map((x) => ({ ...x, cost: x.cost === null ? null : round6(x.cost) }))
    .sort((a, b) => b.answers - a.answers || b.failedOver - a.failedOver || a.name.localeCompare(b.name));
  const top = deploymentList.filter((x) => x.failedOver > 0).sort((a, b) => b.failedOver - a.failedOver)[0];
  const topCause = top ? [...failures.get(top.id)!.entries()].sort((a, b) => b[1] - a[1])[0]![0] : null;

  const usage = new Map<string, number[]>();
  for (const r of widgetDays) {
    const list = usage.get(r.widget_id) ?? new Array<number>(BUDGET_HISTORY_DAYS + 1).fill(0);
    const i = r.day + BUDGET_HISTORY_DAYS;
    if (i >= 0 && i < list.length) list[i]! += r.tokens;
    usage.set(r.widget_id, list);
  }
  const budgets: CapacityBudget[] = widgets.map((w) => {
    const raw = w.widget_budget ?? w.tenant_budget ?? d.cfg.DEFAULT_DAILY_TOKEN_BUDGET;
    const budget = raw > 0 ? raw : null;
    const list = usage.get(w.id) ?? new Array<number>(BUDGET_HISTORY_DAYS + 1).fill(0);
    const usedToday = list[BUDGET_HISTORY_DAYS]!;
    const f = budgetForecast({ budget, usedToday, lastDays: list.slice(0, BUDGET_HISTORY_DAYS), now });
    return {
      widgetId: w.id,
      widgetName: w.name,
      budget,
      budgetFrom: w.widget_budget !== null ? "widget" : w.tenant_budget !== null ? "tenant" : "server",
      usedToday,
      usedUp: f.usedUp,
      resetsAt: iso(f.resetsAt),
      runsOutAt: f.runsOutAt ? iso(f.runsOutAt) : null,
      averageDaily: Math.round(f.averageDaily),
      averageShare: f.averageShare === null ? null : Math.round(f.averageShare * 1000) / 1000,
      daysToBudget: f.daysToBudget,
    };
  });
  budgets.sort((a, b) => (b.budget ? b.usedToday / b.budget : -1) - (a.budget ? a.usedToday / a.budget : -1) || a.widgetName.localeCompare(b.widgetName));

  const storage: CapacityReport["storage"] = {
    attachmentBytes: store?.bytes ?? 0,
    attachmentCap: d.cfg.UPLOAD_STORAGE_PER_TENANT || null,
    sources: store?.sources ?? 0,
    documents: store?.documents ?? 0,
    chunks: store?.chunks ?? 0,
  };
  const periodDays = Math.max(1, (to.getTime() - from.getTime()) / DAY);
  const cost =
    current.cost === null
      ? null
      : {
          period: current.cost,
          previousPeriod: previous.cost ?? 0,
          dailyAverage: round6(current.cost / periodDays),
          next30Days: round6((current.cost / periodDays) * 30),
          partial,
        };
  const keyword = keywordOnlySearches(tenantId, now.getTime());
  const alerts = capacityAlerts(
    {
      current,
      previous,
      fallbacks,
      topFailure: top && topCause ? { id: top.id, name: top.name, cause: topCause } : null,
      budgets,
      storage,
      failedSources,
      // One alert per reason; the pages found gone that a read in part removed are said in each.
      partialSources: partialRows.flatMap((r) => {
        const notes = syncNotes(r);
        const gone = notes.find((n) => n.code === "gone_removed");
        const goneRemoved = gone && "count" in gone.params ? gone.params.count : undefined;
        return notes.filter((n) => n !== gone).map((note) => ({ id: r.id, name: r.name, type: r.type, note, ...(goneRemoved ? { goneRemoved } : {}) }));
      }),
      refusedSources: partialRows.flatMap((r) => {
        const list = refusedList(r);
        return list ? [{ id: r.id, name: r.name, list }] : [];
      }),
      keywordOnly: { failures: keyword.failures, lastAt: keyword.lastAt, target: keyword.deploymentId ? { id: keyword.deploymentId, name: nameOf(keyword.deploymentId) } : null },
      // The assistants' aliases; for a model that cannot be called, every alias that lists it.
      aliasProblems: models
        .aliasProblems([...aliasRows.map((x) => x.model_alias), ...models.aliasNames()])
        .filter((p) => p.code === "model_unreachable" || aliasRows.some((x) => x.model_alias === p.alias))
        .map((p) => ({ ...p, assistants: aliasRows.filter((x) => x.model_alias === p.alias).map((x) => x.name), connected: !!p.deployment && conn.has(p.deployment), ...(p.deployment ? { name: nameOf(p.deployment) } : {}) })),
      publicSuffixOrigins: widgets.flatMap((w) => w.allowed_origins.filter(publicSuffixWildcard).map((entry) => ({ widgetId: w.id, widgetName: w.name, entry }))),
      unreadableSecrets: unreadable,
      invalidVectorIndexes: invalidIndexes,
    },
    capacityThresholds(d.cfg),
  );
  return {
    current,
    previous,
    daily: [...byDay.values()].map((x) => ({ ...x, cost: x.cost === null ? null : round6(x.cost) })),
    deployments: deploymentList,
    budgets,
    storage,
    cost,
    alerts,
  };
}
