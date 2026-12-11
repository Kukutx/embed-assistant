/**
 * The console's landing numbers: business outcomes for a period against the period before, a
 * daily series and what needs a person. Periods are whole calendar days in the viewer's time zone
 * (today so far included); the previous period ends at the same time of day, so a morning look
 * compares mornings.
 */
import { isTimeZone, type Overview, type OverviewPeriod } from "@m-ai-a/protocol";
import type { Sql } from "../db/pool.js";
import { pauseOf, type WidgetRow } from "../db/store.js";
import { iso } from "../lib/time.js";
import { fewAtATime, REPORT_QUERY_WIDTH } from "./fewAtATime.js";
import { availabilityOf, dayOf } from "../models/expiry.js";
import { countedRun, unansweredRun } from "./unanswered.js";

/**
 * True for an IANA zone name (or UTC); otherwise the caller falls back to UTC. UTC offsets are refused:
 * the database reads "+02:00" with the opposite sign of JavaScript, so days would be split differently.
 */
export const validTimeZone = (tz: string): boolean => isTimeZone(tz);

/** Zone names the database knows, lower case (loaded once: they only change with a database upgrade). */
let databaseZones: Promise<Set<string>> | null = null;

/**
 * True when the database also knows the zone: the runtime's list can differ from the database's
 * (US/Pacific-New, for instance, is known to the runtime only).
 */
export async function databaseTimeZone(sql: Sql, tz: string): Promise<boolean> {
  if (!validTimeZone(tz)) return false;
  databaseZones ??= sql<{ name: string }[]>`SELECT name FROM pg_timezone_names`
    .then((rows) => new Set(rows.map((r) => r.name.toLowerCase())))
    .catch((err: unknown) => {
      databaseZones = null;
      throw err;
    });
  return (await databaseZones).has(tz.trim().toLowerCase());
}

/** Per-conversation outcome flags, with the same "resolved" rule as Insights (the usage export counts with it too). */
export const conversationsIn = (sql: Sql, tenantId: string, from: Date, to: Date) => sql`
  SELECT cv.id, cv.created_at, cv.assistant_id, cv.widget_id, cv.handoff_at IS NOT NULL AS handed,
    EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = cv.id AND r.status = 'completed' AND ${countedRun(sql)}) AS engaged,
    EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = cv.id AND m.feedback = 'down') AS down,
    coalesce((SELECT ${unansweredRun(sql)} FROM runs r
              WHERE r.conversation_id = cv.id AND r.status = 'completed' AND ${countedRun(sql)} ORDER BY r.created_at DESC LIMIT 1), false) AS gap
  FROM conversations cv
  WHERE cv.tenant_id = ${tenantId} AND cv.created_at >= ${from} AND cv.created_at < ${to}`;

async function period(sql: Sql, tenantId: string, from: Date, to: Date): Promise<OverviewPeriod> {
  // One at a time: the overview runs two periods side by side and shares the pool with visitors.
  const [[c], [r], [f]] = await fewAtATime(1, [
    () => sql<{ conversations: number; engaged: number; resolved: number; handoffs: number }[]>`
      WITH c AS (${conversationsIn(sql, tenantId, from, to)})
      SELECT count(*)::int AS conversations, count(*) FILTER (WHERE engaged)::int AS engaged,
        count(*) FILTER (WHERE engaged AND NOT handed AND NOT down AND NOT gap)::int AS resolved,
        count(*) FILTER (WHERE handed)::int AS handoffs
      FROM c`,
    () => sql<{ questions: number; unanswered: number }[]>`
      SELECT count(*)::int AS questions, count(*) FILTER (WHERE ${unansweredRun(sql)})::int AS unanswered
      FROM runs r WHERE r.tenant_id = ${tenantId} AND r.created_at >= ${from} AND r.created_at < ${to} AND ${countedRun(sql)}`,
    () => sql<{ up: number; down: number }[]>`
      SELECT count(*) FILTER (WHERE feedback = 'up')::int AS up, count(*) FILTER (WHERE feedback = 'down')::int AS down
      FROM messages WHERE tenant_id = ${tenantId} AND created_at >= ${from} AND created_at < ${to} AND feedback IS NOT NULL`,
  ]);
  return {
    from: iso(from),
    to: iso(to),
    conversations: c?.conversations ?? 0,
    engaged: c?.engaged ?? 0,
    resolved: c?.resolved ?? 0,
    questions: r?.questions ?? 0,
    unanswered: r?.unanswered ?? 0,
    handoffs: c?.handoffs ?? 0,
    feedbackUp: f?.up ?? 0,
    feedbackDown: f?.down ?? 0,
  };
}

/** The last `days` calendar days in `tz` (today so far included) and the period before, ending at the same time of day. */
export async function periodBounds(sql: Sql, days: number, tz: string): Promise<{ from: Date; to: Date; prevFrom: Date; prevTo: Date }> {
  // Local midnight `days - 1` days ago, as an instant; the previous period is shifted by `days` days.
  // `to` (exclusive) is the next whole millisecond after now(): a JS Date keeps milliseconds only, so
  // now() itself would come back cut short and leave out rows written earlier in the same millisecond.
  const [b] = await sql<{ from: Date; to: Date; prev_from: Date; prev_to: Date }[]>`
    SELECT (date_trunc('day', now() AT TIME ZONE ${tz}) - make_interval(days => ${days - 1})) AT TIME ZONE ${tz} AS from,
      e.end_at AS to,
      (date_trunc('day', now() AT TIME ZONE ${tz}) - make_interval(days => ${2 * days - 1})) AT TIME ZONE ${tz} AS prev_from,
      ((e.end_at AT TIME ZONE ${tz}) - make_interval(days => ${days})) AT TIME ZONE ${tz} AS prev_to
    FROM (SELECT date_trunc('milliseconds', now()) + interval '1 millisecond' AS end_at) e`;
  return { from: b!.from, to: b!.to, prevFrom: b!.prev_from, prevTo: b!.prev_to };
}

/** `warnDays`: MODEL_EXPIRY_WARNING_DAYS, from when a model connection's end date is shown. */
export async function overview(sql: Sql, tenantId: string, days: number, timeZone: string, warnDays = 60): Promise<Overview> {
  const tz = validTimeZone(timeZone) ? timeZone : "UTC";
  const { from, to, prevFrom, prevTo } = await periodBounds(sql, days, tz);
  const [current, previous, daily, [attention], failedSources, failedMcpServers, ending, paused] = await fewAtATime(REPORT_QUERY_WIDTH, [
    () => period(sql, tenantId, from, to),
    () => period(sql, tenantId, prevFrom, prevTo),
    // `to` is exclusive: the last day is that of its last millisecond.
    () => sql<{ date: string; conversations: number; resolved: number; handoffs: number }[]>`
      WITH c AS (${conversationsIn(sql, tenantId, from, to)}),
      d AS (SELECT generate_series((${from}::timestamptz AT TIME ZONE ${tz})::date,
        ((${to}::timestamptz - interval '1 millisecond') AT TIME ZONE ${tz})::date, interval '1 day')::date AS date)
      SELECT to_char(d.date, 'YYYY-MM-DD') AS date,
        count(c.id)::int AS conversations,
        count(c.id) FILTER (WHERE c.engaged AND NOT c.handed AND NOT c.down AND NOT c.gap)::int AS resolved,
        count(c.id) FILTER (WHERE c.handed)::int AS handoffs
      FROM d LEFT JOIN c ON (c.created_at AT TIME ZONE ${tz})::date = d.date
      GROUP BY d.date ORDER BY d.date`,
    () => sql<{ waiting: number; gaps: number; down: number; failed: number }[]>`
      SELECT
        (SELECT count(*) FROM conversations WHERE tenant_id = ${tenantId} AND handoff_at IS NOT NULL
           AND handoff_resolved_at IS NULL AND mode = 'assistant' AND deleted_at IS NULL)::int AS waiting,
        (SELECT count(DISTINCT lower(regexp_replace(btrim(m.content), '\\s+', ' ', 'g')))
           FROM runs r JOIN messages m ON m.id = r.user_message_id
           WHERE r.tenant_id = ${tenantId} AND r.created_at >= ${from} AND ${unansweredRun(sql)})::int AS gaps,
        (SELECT count(*) FROM messages WHERE tenant_id = ${tenantId} AND created_at >= ${from} AND feedback = 'down')::int AS down,
        (SELECT count(*) FROM runs WHERE tenant_id = ${tenantId} AND created_at >= ${from} AND status = 'failed')::int AS failed`,
    () => sql<{ id: string; name: string; error: string | null }[]>`
      SELECT id, name, last_error AS error FROM knowledge_sources WHERE tenant_id = ${tenantId} AND status = 'failed' ORDER BY name`,
    () => sql<{ id: string; name: string; error: string | null }[]>`
      SELECT id, title AS name, last_error AS error FROM mcp_servers
      WHERE tenant_id = ${tenantId} AND enabled AND last_error IS NOT NULL ORDER BY title`,
    () => sql<{ id: string; name: string; model: string; available_until: Date | string }[]>`
      SELECT id, name, model, available_until FROM model_connections
      WHERE tenant_id = ${tenantId} AND enabled AND available_until IS NOT NULL ORDER BY available_until, name`,
    () => sql<Pick<WidgetRow, "id" | "name" | "paused_at" | "paused_by" | "pause_mode">[]>`
      SELECT id, name, paused_at, paused_by, pause_mode FROM widgets WHERE tenant_id = ${tenantId} AND paused_at IS NOT NULL ORDER BY paused_at, name`,
  ]);
  const expiringModels = ending
    .map((m) => {
      const day = dayOf(m.available_until)!;
      const a = availabilityOf(day, warnDays, new Date(), tz);
      return { id: m.id, name: m.name, model: m.model, availableUntil: day, daysLeft: a.daysLeft!, availability: a.availability };
    })
    .filter((m) => m.availability !== "ok");
  return {
    current,
    previous,
    daily,
    attention: {
      waitingHandoffs: attention!.waiting,
      knowledgeGaps: attention!.gaps,
      downvoted: attention!.down,
      failedAnswers: attention!.failed,
      failedSources,
      failedMcpServers,
      expiringModels,
      pausedWidgets: paused.map((w) => ({ id: w.id, name: w.name, pausedAt: iso(w.paused_at!), pausedBy: w.paused_by ?? null, mode: pauseOf(w)!.mode })),
    },
  };
}
