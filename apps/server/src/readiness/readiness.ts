/** Loads what the readiness checks read, for the widgets of one tenant, and keeps the confirmations by hand. */
import { ROLE_PERMISSIONS, TOPIC_REPORT_MAX_DAYS, type AssistantTextVersion, type ReadinessConfirmation, type ReadinessItem, type Role, type WidgetReadiness, type WidgetTextVersion } from "@embed-assistant/protocol";
import { listActions } from "../actions/actions.js";
import type { Sql } from "../db/pool.js";
import {
  assistantTextsOf,
  guardrailsOf,
  listAssistants,
  listSources,
  listWidgets,
  mainLanguageOf,
  suggestionSourcesOf,
  widgetLocaleOf,
  widgetTextsOf,
  type AssistantRow,
  type SourceRow,
  type WidgetRow,
} from "../db/store.js";
import { LANGUAGES } from "../i18n/languages/index.js";
import { defaultLanguage, translatesItself } from "../i18n/messages.js";
import { ASSISTANT_FIELDS, holds, publicTextsOf, type PublicTexts } from "../i18n/versions.js";
import { fewAtATime, REPORT_QUERY_WIDTH } from "../insights/fewAtATime.js";
import { analysisAliases } from "../insights/topics.js";
import { languagePrivacyUrls } from "../lib/privacyAck.js";
import { iso } from "../lib/time.js";
import { listMcpServers } from "../mcp/servers.js";
import { listConnections } from "../models/connections.js";
import { availabilityOf, dayOf } from "../models/expiry.js";
import { modelKey, type ModelRegistry } from "../models/registry.js";
import { auxAlias } from "../runs/assist.js";
import { ANSWER_MAX_OUTPUT_TOKENS } from "../runs/executor.js";
import { templateById } from "../templates/assistants.js";
import { FEED_KEEP_DAYS } from "../suggestions/feed.js";
import { chosenLists, itemsIn, loadChecksOf, loadItemsOf, type Checks, type ItemCandidate } from "../suggestions/lists.js";
import { listWebhooks } from "../webhooks/webhooks.js";
import { adapterOf } from "../channels/adapters/index.js";
import { missingFields, secretsOf, settingsOf, type ConnectionRow } from "../channels/store.js";
import {
  applies,
  assess,
  checkById,
  evaluate,
  type CheckDef,
  type Confirmations,
  type ReadinessChannel,
  type ReadinessConnection,
  type ReadinessContext,
  type ReadinessDataFlows,
  type ReadinessFirstModel,
  type ReadinessSuggestionList,
  type ReadinessSuggestions,
  type ReadinessSuite,
  type ReadinessVersion,
  type Revisions,
  type StoredConfirmation,
  VISITOR_DATA_FREE_EVENTS,
} from "./checks.js";

export interface ReadinessDeps {
  sql: Sql;
  models: ModelRegistry;
  /** DEFAULT_RETENTION_DAYS (0 = forever). */
  defaultRetentionDays: number;
  /** MODEL_EXPIRY_WARNING_DAYS. */
  warnDays: number;
  /** READINESS_EVAL_PASS_PERCENT. */
  evalPassPercent: number;
  /** The viewer's time zone, in which the days to a model's end date are counted (models/expiry.ts); UTC by default. */
  timeZone?: string | undefined;
  /** Reads channel connections' secrets (to say when they cannot be read). */
  secretsKey?: Buffer | undefined;
  /** PUBLIC_BASE_URL: the address providers call. */
  publicBaseUrl?: string | undefined;
}

/** Roles that may answer visitors in the inbox. */
const REPLY_ROLES = (Object.keys(ROLE_PERMISSIONS) as Role[]).filter((r) => ROLE_PERMISSIONS[r].includes("conversations:reply"));

interface ConfirmationRow {
  widget_id: string;
  check_id: string;
  confirmed_by: string | null;
  note: string | null;
  confirmed_at: Date;
  /** 038: what it covered (checks.ts fingerprint); null before 1.0.43. */
  fingerprint: string | null;
  /** 040: the recipients it covered (CheckDef.recipients); null for a check without, or before 1.0.43. */
  recipients: string[] | null;
  /** 041: the item's confirmations and withdrawals so far (ReadinessItem.revision). */
  revision: number;
  /** 041: withdrawn: kept for its revision only, no confirmation. */
  withdrawn: boolean;
}

const toConfirmation = (r: ConfirmationRow): StoredConfirmation => ({
  by: r.confirmed_by,
  at: iso(r.confirmed_at),
  note: r.note,
  scope: r.widget_id === "" ? "tenant" : "widget",
  fingerprint: r.fingerprint ?? null,
  recipients: r.recipients ?? null,
});

/** The model that answered a run, or answers an alias, first (models/registry.ts FirstModel; eval_runs.first_model). */
interface RecordedModel {
  id: string;
  provider: string;
  model: string;
  key: string;
}

/** What the checks read about each of the tenant's widgets (all, one assistant's, or one), with its confirmations. */
async function contexts(
  d: ReadinessDeps,
  tenantId: string,
  filter: { widgetId?: string; assistantId?: string },
): Promise<{ w: WidgetRow; a: AssistantRow; ctx: ReadinessContext; confirmations: Confirmations; revisions: Revisions }[]> {
  const { sql } = d;
  const widgets = (await listWidgets(sql, tenantId)).filter((w) => (!filter.widgetId || w.id === filter.widgetId) && (!filter.assistantId || w.assistant_id === filter.assistantId));
  if (!widgets.length) return [];
  // A few at a time: the console asks for it on every save, and shares the pool with visitors.
  const [assistants, sources, connections, tenant, people, hooks, suiteRows, confirmations, actions, mcpServers, webhooks, runAliases] = await fewAtATime(REPORT_QUERY_WIDTH, [
    () => listAssistants(sql, tenantId),
    () => listSources(sql, tenantId),
    () => listConnections(sql, tenantId),
    () => sql<{ retention_days: number | null; weekly_digest: boolean }[]>`SELECT retention_days, weekly_digest FROM tenants WHERE id = ${tenantId}`,
    () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM console_users WHERE tenant_id = ${tenantId} AND NOT disabled AND role = ANY(${REPLY_ROLES})`,
    () => sql<{ n: number }[]>`SELECT count(*)::int AS n FROM webhooks WHERE tenant_id = ${tenantId} AND enabled AND 'handoff.requested' = ANY(events)`,
    () => suitesOf(sql, tenantId),
    () => sql<ConfirmationRow[]>`SELECT widget_id, check_id, confirmed_by, note, confirmed_at, fingerprint, recipients, revision, withdrawn FROM readiness_confirmations WHERE tenant_id = ${tenantId}`,
    () => listActions(sql, tenantId),
    () => listMcpServers(sql, tenantId),
    () => listWebhooks(sql, tenantId),
    // The aliases the runs of the longest Insights report period used (an assistant's earlier alias, or a deleted one's).
    () => sql<{ model_alias: string }[]>`SELECT DISTINCT model_alias FROM runs
      WHERE tenant_id = ${tenantId} AND created_at >= now() - make_interval(days => ${TOPIC_REPORT_MAX_DAYS}) AND model_alias IS NOT NULL`,
  ] as const);
  const byAssistant = new Map(assistants.map((a) => [a.id, a]));
  const retention = tenant[0]?.retention_days ?? (d.defaultRetentionDays > 0 ? d.defaultRetentionDays : null);
  const models = d.models.forTenant(tenantId);
  const configured = models.asConfigured();
  // Aliases an Insights report of the tenant may analyse questions with (insights/topics.ts analysisPlan).
  const reportAliases = [...new Set([...assistants.map((a) => a.model_alias), ...runAliases.map((r) => r.model_alias)])];
  const weeklyDigest = tenant[0]?.weekly_digest ?? false;
  const dataHooks = webhooks
    .filter((h) => h.enabled)
    .map((h) => ({ url: h.url, events: h.events.filter((e) => !VISITOR_DATA_FREE_EVENTS.includes(e)).sort() }))
    .filter((h) => h.events.length > 0)
    .sort((x, y) => (x.url + x.events.join() < y.url + y.events.join() ? -1 : 1));
  const tools = <T extends { id: string; url: string; enabled: boolean }>(rows: T[], ids: string[]) =>
    rows.filter((r) => r.enabled && ids.includes(r.id)).sort((x, y) => (x.id < y.id ? -1 : 1));
  // An action that sends who the signed-in visitor is sends personal data the address alone does not show.
  const actionFlows = (ids: string[]) => tools(actions, ids).map((r) => ({ id: r.id, url: r.url, ...(r.require_user ? { sendsUser: true as const } : {}) }));
  const serverFlows = (ids: string[]) => tools(mcpServers, ids).map((r) => ({ id: r.id, url: r.url }));
  const conns = new Map(
    connections.map((c) => {
      const day = dayOf(c.available_until);
      const conn: ReadinessConnection = { id: c.id, name: c.name, model: c.model, enabled: c.enabled, availableUntil: day, ...availabilityOf(day, d.warnDays, new Date(), d.timeZone) };
      return [c.id, { conn, marking: c.output_marking ?? null }] as const;
    }),
  );
  // A connection by its current name (also for a run's model), a server deployment by its model, quotes only unnamed.
  const named = (m: RecordedModel | null): ReadinessFirstModel | null =>
    m ? { key: m.key, name: m.provider === "builtin" ? null : (conns.get(m.id)?.conn.name ?? m.model) } : null;
  const suites = new Map([...suiteRows].map(([id, list]) => [id, list.map((s) => ({ ...s, lastRun: s.lastRun ? { ...s.lastRun, firstModel: named(s.lastRun.firstModel) } : null }))]));
  // Suggested questions of the assistants of these widgets: what their last check found, and their feed and verified-answer items.
  // Loaded for all of them at once: a query per assistant would be hundreds for a large tenant.
  const used = [...new Set(widgets.map((w) => w.assistant_id))].flatMap((id) => (byAssistant.has(id) ? [byAssistant.get(id)!] : []));
  const [checks, items] = await Promise.all([loadChecksOf(sql, tenantId, used.map((a) => a.id)), loadItemsOf(sql, used)]);
  const suggested = new Map(used.map((a) => [a.id, { checks: checks.get(a.id)!, items: items.get(a.id)! }]));
  const now = Date.now();
  // Channel widgets' connections (1.0.44), read once for all.
  const channelRows = widgets.some((w) => w.kind === "channel")
    ? await sql<ConnectionRow[]>`SELECT * FROM channel_connections WHERE tenant_id = ${tenantId}`
    : [];
  const channelOf = (w: WidgetRow): ReadinessChannel | null => {
    const row = channelRows.find((r) => r.widget_id === w.id);
    const adapter = row ? adapterOf(row.provider) : null;
    if (!row || !adapter) return null;
    const secrets = d.secretsKey ? secretsOf(d.secretsKey, row) : {};
    return {
      provider: row.provider,
      enabled: row.enabled,
      missing: missingFields(adapter, settingsOf(adapter, row.settings ?? {}), secrets),
      unreadable: secrets === null,
      publicHttps: /^https:\/\//i.test(d.publicBaseUrl ?? "https://"),
    };
  };
  const out: { w: WidgetRow; a: AssistantRow; ctx: ReadinessContext; confirmations: Confirmations; revisions: Revisions }[] = [];
  for (const w of widgets) {
    const a = byAssistant.get(w.assistant_id);
    if (!a) continue;
    // The models that may write its answers: console connections (as saved) and the server's own.
    const writers = models.writers(a.model_alias).map((m) => {
      const own = m.connected ? conns.get(m.id) : undefined;
      return { id: m.id, name: own?.conn.name ?? m.model, connected: m.connected, marking: own ? own.marking : m.outputMarking, key: m.key };
    });
    const ctx = contextOf(w, a, {
      retention,
      sources: sources.filter((x) => a.source_ids.includes(x.id)).map((x) => ({ id: x.id, name: x.name, status: x.status, lastIngestedAt: x.last_ingested_at })),
      languageModel: models.hasLanguageModel(a.model_alias),
      writers,
      writerKeys: [...new Set(configured.writers(a.model_alias).map((m) => m.key))].sort(),
      firstModel: named(models.firstModel(a.model_alias)),
      connections: writers.flatMap((m) => (m.connected && conns.has(m.id) ? [conns.get(m.id)!.conn] : [])),
      suites: suites.get(a.id) ?? [],
      operators: people[0]?.n ?? 0,
      handoffWebhooks: hooks[0]?.n ?? 0,
      evalPassPercent: d.evalPassPercent,
      suggested: suggested.get(a.id)!,
      feed: feedOf(sources, suggestionSourcesOf(a).feedSourceId, now),
      channel: channelOf(w),
      dataFlows: {
        models: receivingModels(configured, a.model_alias, reportAliases),
        actions: actionFlows(a.action_ids),
        mcpServers: serverFlows(a.mcp_server_ids),
        webhooks: dataHooks,
        weeklyDigest,
      },
    });
    out.push({ w, a, ctx, confirmations: confirmationsFor(confirmations, w.id), revisions: revisionsFor(confirmations, w.id) });
  }
  return out;
}

/**
 * modelKey of every model that may receive the visitors' text of an assistant on `alias`, sorted
 * (ReadinessDataFlows.models): those that answer, those of its helper calls (runs/assist.ts), those that may
 * analyse its visitors' questions (insights/topics.ts analysisPlan among `reportAliases`, the aliases of the
 * tenant's assistants and runs, within its data limit) and its search models. Pass `models.asConfigured()`: a
 * model paused or refused for now still receives the text once it is back, and the data limit is the widest
 * a pause may open.
 */
export function receivingModels(models: ModelRegistry, alias: string, reportAliases: string[]): string[] {
  const analysis = analysisAliases(models, reportAliases).filter((x) => models.atLeastAsPrivate(x, alias));
  const aliases = new Set([alias, auxAlias(models, alias), ...analysis]);
  const search = models.searchFor(alias);
  const searchKeys = [search.embeddings, search.reranker].flatMap((m) => (m ? [modelKey({ id: m.id, provider: "search", model: m.model, baseUrl: m.baseUrl })] : []));
  return [...new Set([...[...aliases].flatMap((x) => models.writers(x).map((w) => w.key)), ...searchKeys])].sort();
}

/** The readiness of the tenant's widgets: all of them, those of one assistant, or one widget. */
export async function widgetReadiness(d: ReadinessDeps, tenantId: string, filter: { widgetId?: string; assistantId?: string } = {}): Promise<WidgetReadiness[]> {
  return (await contexts(d, tenantId, filter)).map(({ w, a, ctx, confirmations, revisions }) => {
    const items = evaluate(ctx, confirmations, undefined, revisions);
    const open = (sev: string) => items.filter((i) => i.state === "todo" && i.severity === sev).length;
    return {
      widgetId: w.id,
      widgetName: w.name,
      assistantId: a.id,
      assistantName: a.name,
      ready: open("blocking") === 0,
      open: { blocking: open("blocking"), advice: open("advice") },
      items,
      checkedAt: iso(new Date()),
    };
  });
}

/**
 * One item of a widget now, with the fingerprint and recipients a confirmation given now would store: null when
 * the widget is not found, or the check does not apply.
 */
export async function readinessItem(
  d: ReadinessDeps,
  tenantId: string,
  widgetId: string,
  checkId: string,
): Promise<{ item: ReadinessItem; fingerprint: string | null; recipients: string[] | null } | null> {
  const def = checkById(checkId);
  const [one] = await contexts(d, tenantId, { widgetId });
  if (!def || !one || !applies(def, one.ctx)) return null;
  return assess(def, one.ctx, one.confirmations, one.revisions);
}

function contextOf(
  w: WidgetRow,
  a: AssistantRow,
  x: {
    retention: number | null;
    sources: ReadinessContext["sources"];
    languageModel: boolean;
    writers: ReadinessContext["writers"];
    writerKeys: string[];
    firstModel: ReadinessContext["firstModel"];
    connections: ReadinessContext["connections"];
    suites: ReadinessSuite[];
    operators: number;
    handoffWebhooks: number;
    evalPassPercent: number;
    suggested: { checks: Pick<Checks, "get">; items: readonly ItemCandidate[] };
    feed: ReadinessSuggestions["feed"];
    dataFlows: ReadinessDataFlows;
    channel?: ReadinessChannel | null;
  },
): ReadinessContext {
  const g = guardrailsOf(a);
  const def = a.template_id ? templateById(a.template_id) : null;
  // The AI notice of each language the widget shows, as the public config gives them.
  const shown = publicTextsOf(a, w);
  const notice = shown.assistant.disclaimer;
  const disclaimers = Object.fromEntries(Object.entries(shown.texts).flatMap(([l, v]) => (v.disclaimer && v.disclaimer.trim() !== (notice?.trim() ?? "") ? [[l, v.disclaimer]] : [])));
  const lists = suggestionLists(shown, x.suggested.checks, x.suggested.items);
  // A language has suggested questions when its list shows some while a model answers.
  const suggests = (language: string) => lists.some((l) => l.language === language && l.model.length > 0);
  return {
    widget: {
      id: w.id,
      kind: w.kind ?? "website",
      channel: x.channel ?? null,
      allowedOrigins: w.allowed_origins,
      privacyUrl: w.theme.privacyUrl ?? null,
      privacyUrls: languagePrivacyUrls(w),
      privacyAck: { enabled: w.theme.privacyAck?.enabled ?? false, texts: w.theme.privacyAck?.texts ?? {}, reaskDays: w.theme.privacyAck?.reaskDays ?? null },
      features: { history: w.features.history, storage: w.features.storage ?? "local", voice: w.features.voice ?? false, attachments: w.features.attachments ?? false, feedback: w.features.feedback },
      access: w.access,
    },
    assistant: {
      id: a.id,
      modelAlias: a.model_alias,
      disclaimer: notice,
      disclaimers,
      sourceIds: a.source_ids,
      groundedOnly: a.grounded_only,
      handoff: { enabled: a.handoff.enabled, url: a.handoff.url },
      moderation: g.moderation,
      promptInjection: g.promptInjection,
      redactPii: a.redact_pii,
      memory: a.memory,
      clientTools: a.client_tools,
    },
    dataFlows: x.dataFlows,
    template: def ? { id: def.id, ...(def.moderation !== undefined ? { moderation: def.moderation } : {}), ...(def.promptInjection !== undefined ? { promptInjection: def.promptInjection } : {}), ...(def.redactPii !== undefined ? { redactPii: def.redactPii } : {}) } : null,
    tags: new Set(def?.tags ?? []),
    retentionDays: x.retention,
    sources: x.sources,
    languageModel: x.languageModel,
    writers: x.writers,
    writerKeys: x.writerKeys,
    firstModel: x.firstModel,
    connections: x.connections,
    answerMaxTokens: ANSWER_MAX_OUTPUT_TOKENS,
    suites: x.suites,
    operators: x.operators,
    handoffWebhooks: x.handoffWebhooks,
    evalPassPercent: x.evalPassPercent,
    languages: {
      widget: widgetLocaleOf(w),
      installation: defaultLanguage(),
      assistant: mainLanguageOf(a),
      interfaces: LANGUAGES,
      assistantVersions: assistantVersions(a, suggests),
      widgetVersions: widgetVersions(w),
    },
    suggestions: { lists, feed: x.feed },
  };
}

/**
 * The suggested questions of each language the widget offers (its main language first), as the public config
 * chooses them in either mode, with the typed ones and what the last check found for each.
 */
export function suggestionLists(shown: PublicTexts, checks: Pick<Checks, "get">, items: readonly ItemCandidate[]): ReadinessSuggestionList[] {
  const [model, quotes] = (["model", "quotes"] as const).map((mode) => chosenLists(shown.mainLocale, shown.assistant.suggestions, shown.texts, checks, mode, items));
  const typed = (texts: readonly string[]) => [...new Set(texts)].map((text) => ({ text, answered: checks.get(text)?.answered ?? null }));
  // Its typed questions and the items the lists take from (hidden ones never show) that the check has not seen.
  const unchecked = (texts: readonly string[], language: string) =>
    new Set([...texts, ...Object.values(itemsIn(items, language)).flatMap((x) => x.filter((i) => !i.hidden).map((i) => i.text))].filter((t) => !checks.get(t))).size;
  const main = shown.assistant.suggestions;
  return [
    { language: shown.mainLocale, typed: typed(main), model: model!.main.suggestions, quotes: quotes!.main.suggestions, unchecked: unchecked(main, shown.mainLocale) },
    ...Object.keys(shown.texts).map((l) => {
      const own = shown.texts[l]!.suggestions ?? [];
      return { language: l, typed: typed(own), model: model!.texts[l]!.suggestions ?? [], quotes: quotes!.texts[l]!.suggestions ?? [], unchecked: unchecked(own, l) };
    }),
  ];
}

/** The assistant's feed of suggested questions and how its reads went, `now` in milliseconds; null without one. */
export function feedOf(sources: readonly Pick<SourceRow, "id" | "name" | "type" | "status" | "last_ingested_at" | "failing_since" | "sync_interval_hours">[], feedId: string | null, now: number): ReadinessSuggestions["feed"] {
  const f = feedId ? sources.find((x) => x.id === feedId && x.type === "suggestions") : undefined;
  if (!f) return null;
  const hours = (d: Date) => (now - d.getTime()) / 3_600_000;
  return {
    id: f.id,
    name: f.name,
    lastReadAt: f.last_ingested_at,
    // From its first failed read since the last good one: a short outage after a long wait between reads is not a day.
    failingHours: f.status === "failed" ? Math.max(0, hours(f.failing_since ?? new Date(now))) : null,
    itemsLeftHours: f.last_ingested_at ? FEED_KEEP_DAYS * 24 - hours(f.last_ingested_at) : null,
    syncHours: f.sync_interval_hours,
  };
}

/** A main text is set. */
const filled = (text: string | null | undefined) => !!text?.trim();

/**
 * The assistant's versions (its texts and handoff messages in other languages), each with the main texts it has none
 * of, as the console counts them: those set (the handoff texts while handoff is on), but the refusal and handoff
 * messages only when written by an admin (a built-in or template text reaches each visitor in their language).
 * A version without typed suggested questions has some when `suggests` its language: the widget shows feed or
 * verified-answer items there.
 */
export function assistantVersions(a: AssistantRow, suggests: (language: string) => boolean = () => false): Record<string, ReadinessVersion> {
  const texts = assistantTextsOf(a);
  const messages = Object.fromEntries(Object.entries(a.handoff.messages ?? {}).filter(([, m]) => filled(m)));
  const handoff = a.handoff.enabled;
  const needed: [string, boolean, (v: AssistantTextVersion, language: string) => boolean][] = [
    ["name", filled(a.name), (v) => holds(v.name)],
    ["greeting", filled(a.greeting), (v) => holds(v.greeting)],
    ["suggestions", a.suggestions.length > 0, (v, l) => holds(v.suggestions) || suggests(l)],
    ["placeholder", filled(a.placeholder), (v) => holds(v.placeholder)],
    ["disclaimer", filled(a.disclaimer), (v) => holds(v.disclaimer)],
    ["handoffLabel", handoff && filled(a.handoff.label), (v) => holds(v.handoffLabel)],
    ["teamName", handoff && filled(a.handoff.agentName), (v) => holds(v.teamName)],
    ["refusalMessage", !translatesItself(guardrailsOf(a).refusalMessage, "guardrailRefusal"), (v) => holds(v.refusalMessage)],
    ["handoffMessage", handoff && !translatesItself(a.handoff.message, "handoff"), (_, l) => Object.hasOwn(messages, l)],
  ];
  const out: Record<string, ReadinessVersion> = {};
  for (const l of [...new Set([...Object.keys(texts), ...Object.keys(messages)])].sort()) {
    const v = Object.hasOwn(texts, l) ? texts[l]! : {};
    out[l] = { missing: needed.filter(([, main, has]) => main && !has(v, l)).map(([key]) => key), onScreen: ASSISTANT_FIELDS.some((k) => holds(v[k])) };
  }
  return out;
}

/** The main texts of a widget a version may have its own of, in the console's order (addresses are not texts). */
const WIDGET_TEXTS = ["launcherLabel", "teaser", "subtitle", "intro", "suggestionsTitle", "linksTitle", "notice", "links", "signInMessage"] as const satisfies readonly (keyof WidgetTextVersion)[];

/** The widget's versions, each with the main texts it has none of: those set, the sign-in message only for signed-in visitors. */
export function widgetVersions(w: WidgetRow): Record<string, ReadinessVersion> {
  const texts = widgetTextsOf(w);
  const t = w.theme;
  const main: Record<(typeof WIDGET_TEXTS)[number], boolean> = {
    launcherLabel: filled(t.launcherLabel),
    teaser: filled(t.teaser),
    subtitle: filled(t.subtitle),
    intro: filled(t.intro),
    suggestionsTitle: filled(t.suggestionsTitle),
    linksTitle: filled(t.linksTitle),
    notice: filled(t.notice),
    links: (t.links?.length ?? 0) > 0,
    signInMessage: w.access === "signed-in" && filled(w.sign_in_message),
  };
  return Object.fromEntries(
    Object.keys(texts)
      .sort()
      .map((l) => {
        const v = texts[l]!;
        return [l, { missing: WIDGET_TEXTS.filter((k) => main[k] && !holds(v[k])), onScreen: Object.values(v).some(holds) }];
      }),
  );
}

/** The widget's confirmations, with the tenant-wide ones where the widget has none; withdrawn ones are none. */
function confirmationsFor(rows: ConfirmationRow[], widgetId: string): Confirmations {
  const out: Confirmations = new Map();
  for (const r of rows) if (r.widget_id === "" && !r.withdrawn) out.set(r.check_id, toConfirmation(r));
  for (const r of rows) if (r.widget_id === widgetId && !r.withdrawn) out.set(r.check_id, toConfirmation(r));
  return out;
}

/** The revision of each item of the widget: of the row a confirmation of it is stored in now (keyOf). */
function revisionsFor(rows: ConfirmationRow[], widgetId: string): Revisions {
  const out: Revisions = new Map();
  for (const r of rows) {
    const def = checkById(r.check_id);
    if (def && (r.widget_id === "" || r.widget_id === widgetId) && keyOf(def, widgetId) === r.widget_id) out.set(r.check_id, r.revision);
  }
  return out;
}

type SuiteRow = Omit<ReadinessSuite, "lastRun"> & { lastRun: (Omit<NonNullable<ReadinessSuite["lastRun"]>, "firstModel"> & { firstModel: RecordedModel | null }) | null };

/** Each assistant's suites, with the latest run on its current configuration (runs of a pinned version or of another assistant are comparisons). */
async function suitesOf(sql: Sql, tenantId: string): Promise<Map<string, SuiteRow[]>> {
  const rows = await sql<{ id: string; name: string; assistant_id: string; case_count: number; status: string | null; total: number | null; passed: number | null; run_at: Date | null; run_alias: string | null; first_model: RecordedModel | null }[]>`
    SELECT s.id, s.name, s.assistant_id,
      (SELECT count(*)::int FROM eval_cases c WHERE c.suite_id = s.id) AS case_count,
      r.status, r.total, r.passed, r.created_at AS run_at, r.run_alias, r.first_model
    FROM eval_suites s
    LEFT JOIN LATERAL (
      SELECT x.status, x.total, x.created_at, x.first_model,
        (SELECT count(*)::int FROM eval_results e WHERE e.run_id = x.id AND e.passed) AS passed,
        (SELECT v.config->>'modelAlias' FROM assistant_versions v WHERE v.assistant_id = x.assistant_id AND v.version = x.assistant_version) AS run_alias
      FROM eval_runs x WHERE x.suite_id = s.id AND x.assistant_id = s.assistant_id AND NOT x.pinned_version
      ORDER BY x.created_at DESC LIMIT 1
    ) r ON true
    WHERE s.tenant_id = ${tenantId}
    ORDER BY s.created_at, s.id`;
  const out = new Map<string, SuiteRow[]>();
  for (const r of rows) {
    const list = out.get(r.assistant_id) ?? [];
    list.push({
      id: r.id,
      name: r.name,
      caseCount: r.case_count,
      lastRun: r.status ? { status: r.status, total: r.total ?? 0, passed: r.passed ?? 0, createdAt: r.run_at!, modelAlias: r.run_alias, firstModel: r.first_model?.key ? r.first_model : null } : null,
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

/**
 * Record that a person confirmed the open item, with the fingerprint and recipients of what it covers now
 * (readinessItem), if the item's revision is still the one they were shown (ReadinessItem.revision). Null when
 * nothing was recorded: the widget was deleted, or a confirmation or withdrawal was recorded since (it is kept).
 */
export async function confirmItem(
  sql: Sql,
  tenantId: string,
  widgetId: string,
  checkId: string,
  by: string | null,
  note: string | null,
  fingerprint: string,
  revision: number,
  recipients: string[] | null = null,
): Promise<ReadinessConfirmation | null> {
  const key = keyOf(checkById(checkId)!, widgetId);
  // The widget's row is locked while this runs: a delete waits, or this finds it gone (store.ts deleteWidget).
  // A withdrawal keeps the row with the next revision, so a confirmation read before it finds that revision.
  const [row] = await sql<ConfirmationRow[]>`
    INSERT INTO readiness_confirmations (tenant_id, widget_id, check_id, confirmed_by, note, fingerprint, recipients, revision)
    SELECT ${tenantId}, ${key}, ${checkId}, ${by}, ${note}, ${fingerprint}, ${recipients ? sql.json(recipients) : null}, ${revision + 1}
    WHERE ${key}::text = '' OR EXISTS (SELECT 1 FROM widgets WHERE tenant_id = ${tenantId} AND id = ${key} FOR KEY SHARE)
    ON CONFLICT (tenant_id, widget_id, check_id) DO UPDATE SET confirmed_by = EXCLUDED.confirmed_by, note = EXCLUDED.note, fingerprint = EXCLUDED.fingerprint,
        recipients = EXCLUDED.recipients, confirmed_at = now(), withdrawn = false, revision = readiness_confirmations.revision + 1
      WHERE readiness_confirmations.revision = ${revision}
    RETURNING widget_id, check_id, confirmed_by, note, confirmed_at, fingerprint, recipients, revision, withdrawn`;
  if (!row) return null;
  const { fingerprint: _f, recipients: _r, ...shown } = toConfirmation(row);
  return { ...shown, outdated: false };
}

/**
 * Withdraw the confirmation the person was shown (`revision`: ReadinessItem.revision). `changed`: another one was
 * recorded since, and is kept; `none`: there is none (withdrawn already, or never confirmed).
 */
export async function withdrawItem(sql: Sql, tenantId: string, widgetId: string, checkId: string, revision: number): Promise<"withdrawn" | "changed" | "none"> {
  const key = keyOf(checkById(checkId)!, widgetId);
  // Kept with the next revision, without who, the note or what it covered: a confirmation read before cannot bring it back.
  const done = await sql`UPDATE readiness_confirmations
    SET withdrawn = true, confirmed_by = NULL, note = NULL, fingerprint = NULL, recipients = NULL, revision = revision + 1
    WHERE tenant_id = ${tenantId} AND widget_id = ${key} AND check_id = ${checkId} AND NOT withdrawn AND revision = ${revision}
    RETURNING check_id`;
  if (done.length) return "withdrawn";
  const [now] = await sql<{ withdrawn: boolean }[]>`SELECT withdrawn FROM readiness_confirmations WHERE tenant_id = ${tenantId} AND widget_id = ${key} AND check_id = ${checkId}`;
  return now && !now.withdrawn ? "changed" : "none";
}
