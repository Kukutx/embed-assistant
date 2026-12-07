/** Loads what the readiness checks read, for the widgets of one tenant, and keeps the confirmations by hand. */
import { ROLE_PERMISSIONS, type ReadinessConfirmation, type Role, type WidgetReadiness } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";
import { guardrailsOf, listAssistants, listSources, listWidgets, type AssistantRow, type WidgetRow } from "../db/store.js";
import { fewAtATime, REPORT_QUERY_WIDTH } from "../insights/fewAtATime.js";
import { iso } from "../lib/time.js";
import { listConnections } from "../models/connections.js";
import { availabilityOf, dayOf } from "../models/expiry.js";
import type { ModelRegistry } from "../models/registry.js";
import { ANSWER_MAX_OUTPUT_TOKENS } from "../runs/executor.js";
import { templateById } from "../templates/assistants.js";
import { checkById, evaluate, type CheckDef, type Confirmations, type ReadinessConnection, type ReadinessContext, type ReadinessSuite } from "./checks.js";

export interface ReadinessDeps {
  sql: Sql;
  models: ModelRegistry;
  /** DEFAULT_RETENTION_DAYS (0 = forever). */
  defaultRetentionDays: number;
  /** MODEL_EXPIRY_WARNING_DAYS. */
  warnDays: number;
  /** READINESS_EVAL_PASS_PERCENT. */
  evalPassPercent: number;
}

/** Roles that may answer visitors in the inbox. */
const REPLY_ROLES = (Object.keys(ROLE_PERMISSIONS) as Role[]).filter((r) => ROLE_PERMISSIONS[r].includes("conversations:reply"));

interface ConfirmationRow {
  widget_id: string;
  check_id: string;
  confirmed_by: string | null;
  note: string | null;
  confirmed_at: Date;
}

const toConfirmation = (r: ConfirmationRow): ReadinessConfirmation => ({
  by: r.confirmed_by,
  at: iso(r.confirmed_at),
  note: r.note,
  scope: r.widget_id === "" ? "tenant" : "widget",
});

/** The readiness of the tenant's widgets: all of them, those of one assistant, or one widget. */
export async function widgetReadiness(d: ReadinessDeps, tenantId: string, filter: { widgetId?: string; assistantId?: string } = {}): Promise<WidgetReadiness[]> {
  const { sql } = d;
  const widgets = (await listWidgets(sql, tenantId)).filter((w) => (!filter.widgetId || w.id === filter.widgetId) && (!filter.assistantId || w.assistant_id === filter.assistantId));
  if (!widgets.length) return [];
  // A few at a time: the console asks for it on every save, and shares the pool with visitors.
  const [assistants, sources, connections, tenant, people, hooks, suites, confirmations] = await fewAtATime(REPORT_QUERY_WIDTH, [
    () => listAssistants(sql, tenantId),
    () => listSources(sql, tenantId),
    () => listConnections(sql, tenantId),
    () => sql<{ retention_days: number | null }[]>`SELECT retention_days FROM tenants WHERE id = ${tenantId}`,
    () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM console_users WHERE tenant_id = ${tenantId} AND NOT disabled AND role = ANY(${REPLY_ROLES})`,
    () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM webhooks WHERE tenant_id = ${tenantId} AND enabled AND 'handoff.requested' = ANY(events)`,
    () => suitesOf(sql, tenantId),
    () => sql<ConfirmationRow[]>`SELECT widget_id, check_id, confirmed_by, note, confirmed_at FROM readiness_confirmations WHERE tenant_id = ${tenantId}`,
  ] as const);
  const byAssistant = new Map(assistants.map((a) => [a.id, a]));
  const retention = tenant[0]?.retention_days ?? (d.defaultRetentionDays > 0 ? d.defaultRetentionDays : null);
  const models = d.models.forTenant(tenantId);
  const conns = new Map(
    connections.map((c) => {
      const day = dayOf(c.available_until);
      const conn: ReadinessConnection = { id: c.id, name: c.name, model: c.model, enabled: c.enabled, availableUntil: day, ...availabilityOf(day, d.warnDays), modelChangedAt: c.model_changed_at ?? null };
      return [c.id, { conn, marking: c.output_marking ?? null }] as const;
    }),
  );
  const out: WidgetReadiness[] = [];
  for (const w of widgets) {
    const a = byAssistant.get(w.assistant_id);
    if (!a) continue;
    // The models that may write its answers: console connections (as saved) and the server's own.
    const writers = models.writers(a.model_alias).map((m) => {
      const own = m.connected ? conns.get(m.id) : undefined;
      return { id: m.id, name: own?.conn.name ?? m.model, connected: m.connected, marking: own ? own.marking : m.outputMarking };
    });
    const ctx = contextOf(w, a, {
      retention,
      sources: sources.filter((x) => a.source_ids.includes(x.id)).map((x) => ({ id: x.id, name: x.name, status: x.status, lastIngestedAt: x.last_ingested_at })),
      languageModel: models.hasLanguageModel(a.model_alias),
      writers,
      connections: writers.flatMap((m) => (m.connected && conns.has(m.id) ? [conns.get(m.id)!.conn] : [])),
      suites: suites.get(a.id) ?? [],
      operators: people[0]?.n ?? 0,
      handoffWebhooks: hooks[0]?.n ?? 0,
      evalPassPercent: d.evalPassPercent,
    });
    const items = evaluate(ctx, confirmationsFor(confirmations, w.id));
    const open = (sev: string) => items.filter((i) => i.state === "todo" && i.severity === sev).length;
    out.push({
      widgetId: w.id,
      widgetName: w.name,
      assistantId: a.id,
      assistantName: a.name,
      ready: open("blocking") === 0,
      open: { blocking: open("blocking"), advice: open("advice") },
      items,
      checkedAt: iso(new Date()),
    });
  }
  return out;
}

function contextOf(
  w: WidgetRow,
  a: AssistantRow,
  x: {
    retention: number | null;
    sources: ReadinessContext["sources"];
    languageModel: boolean;
    writers: ReadinessContext["writers"];
    connections: ReadinessContext["connections"];
    suites: ReadinessSuite[];
    operators: number;
    handoffWebhooks: number;
    evalPassPercent: number;
  },
): ReadinessContext {
  const g = guardrailsOf(a);
  const def = a.template_id ? templateById(a.template_id) : null;
  return {
    widget: { id: w.id, allowedOrigins: w.allowed_origins, privacyUrl: w.theme.privacyUrl ?? null },
    assistant: {
      id: a.id,
      modelAlias: a.model_alias,
      disclaimer: a.disclaimer,
      sourceIds: a.source_ids,
      groundedOnly: a.grounded_only,
      handoff: { enabled: a.handoff.enabled, url: a.handoff.url },
      moderation: g.moderation,
      promptInjection: g.promptInjection,
      redactPii: a.redact_pii,
    },
    template: def ? { id: def.id, ...(def.moderation !== undefined ? { moderation: def.moderation } : {}), ...(def.promptInjection !== undefined ? { promptInjection: def.promptInjection } : {}), ...(def.redactPii !== undefined ? { redactPii: def.redactPii } : {}) } : null,
    tags: new Set(def?.tags ?? []),
    retentionDays: x.retention,
    sources: x.sources,
    languageModel: x.languageModel,
    writers: x.writers,
    connections: x.connections,
    answerMaxTokens: ANSWER_MAX_OUTPUT_TOKENS,
    suites: x.suites,
    operators: x.operators,
    handoffWebhooks: x.handoffWebhooks,
    evalPassPercent: x.evalPassPercent,
  };
}

/** The widget's confirmations, with the tenant-wide ones where the widget has none. */
function confirmationsFor(rows: ConfirmationRow[], widgetId: string): Confirmations {
  const out: Confirmations = new Map();
  for (const r of rows) if (r.widget_id === "") out.set(r.check_id, toConfirmation(r));
  for (const r of rows) if (r.widget_id === widgetId) out.set(r.check_id, toConfirmation(r));
  return out;
}

/** Each assistant's suites, with the latest run on its current configuration (runs of a pinned version or of another assistant are comparisons). */
async function suitesOf(sql: Sql, tenantId: string): Promise<Map<string, ReadinessSuite[]>> {
  const rows = await sql<{ id: string; name: string; assistant_id: string; case_count: number; status: string | null; total: number | null; passed: number | null; run_at: Date | null; run_alias: string | null }[]>`
    SELECT s.id, s.name, s.assistant_id,
      (SELECT count(*)::int FROM eval_cases c WHERE c.suite_id = s.id) AS case_count,
      r.status, r.total, r.passed, r.created_at AS run_at, r.run_alias
    FROM eval_suites s
    LEFT JOIN LATERAL (
      SELECT x.status, x.total, x.created_at,
        (SELECT count(*)::int FROM eval_results e WHERE e.run_id = x.id AND e.passed) AS passed,
        (SELECT v.config->>'modelAlias' FROM assistant_versions v WHERE v.assistant_id = x.assistant_id AND v.version = x.assistant_version) AS run_alias
      FROM eval_runs x WHERE x.suite_id = s.id AND x.assistant_id = s.assistant_id AND NOT x.pinned_version
      ORDER BY x.created_at DESC LIMIT 1
    ) r ON true
    WHERE s.tenant_id = ${tenantId}
    ORDER BY s.created_at, s.id`;
  const out = new Map<string, ReadinessSuite[]>();
  for (const r of rows) {
    const list = out.get(r.assistant_id) ?? [];
    list.push({
      id: r.id,
      name: r.name,
      caseCount: r.case_count,
      lastRun: r.status ? { status: r.status, total: r.total ?? 0, passed: r.passed ?? 0, createdAt: r.run_at!, modelAlias: r.run_alias } : null,
    });
    out.set(r.assistant_id, list);
  }
  return out;
}

/** Why an item cannot be confirmed by hand, or null: unknown, or computed and not confirmable. */
export function confirmProblem(checkId: string): "unknown_check" | "not_confirmable" | null {
  const def = checkById(checkId);
  if (!def) return "unknown_check";
  return def.manual || def.confirmable ? null : "not_confirmable";
}

/** The widget id a confirmation is stored under: '' for a check confirmed for the whole tenant. */
const keyOf = (def: CheckDef, widgetId: string) => (def.scope === "tenant" ? "" : widgetId);

/** Record that a person confirmed the item (again: the newest confirmation counts). */
export async function confirmItem(sql: Sql, tenantId: string, widgetId: string, checkId: string, by: string | null, note: string | null): Promise<ReadinessConfirmation> {
  const def = checkById(checkId)!;
  const [row] = await sql<ConfirmationRow[]>`
    INSERT INTO readiness_confirmations (tenant_id, widget_id, check_id, confirmed_by, note)
    VALUES (${tenantId}, ${keyOf(def, widgetId)}, ${checkId}, ${by}, ${note})
    ON CONFLICT (tenant_id, widget_id, check_id) DO UPDATE SET confirmed_by = EXCLUDED.confirmed_by, note = EXCLUDED.note, confirmed_at = now()
    RETURNING widget_id, check_id, confirmed_by, note, confirmed_at`;
  return toConfirmation(row!);
}

/** Withdraw a confirmation; false when there was none. */
export async function withdrawItem(sql: Sql, tenantId: string, widgetId: string, checkId: string): Promise<boolean> {
  const def = checkById(checkId)!;
  const rows = await sql`DELETE FROM readiness_confirmations WHERE tenant_id = ${tenantId} AND widget_id = ${keyOf(def, widgetId)} AND check_id = ${checkId} RETURNING check_id`;
  return rows.length > 0;
}
