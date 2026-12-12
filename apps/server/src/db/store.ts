/**
 * Data access. Every function takes the tenant id explicitly and filters on it,
 * so a bug in a route cannot read across tenants by forgetting a WHERE clause.
 */
import type {
  AnswerLanguages,
  AnswerStyleUpdate,
  ApiSourceSettings,
  Attachment,
  AdminConversation,
  Assistant,
  AssistantConfig,
  AssistantInput,
  AssistantTextVersion,
  Citation,
  Conversation,
  HandoffConfig,
  KnowledgeDocument,
  KnowledgeSource,
  Message,
  OperatorHours as OperatorHoursValue,
  PauseMode,
  SuggestionFeedSettings,
  SuggestionSources,
  Widget,
  WidgetInput,
  WidgetTextVersion,
} from "@m-ai-a/protocol";
import {
  AnswerStyle,
  AssistantTextVersion as AssistantTextVersionSchema,
  baseLanguage,
  DEFAULT_ANSWER_LANGUAGES,
  DEFAULT_GUARDRAILS,
  DEFAULT_HANDOFF_WAIT_MINUTES,
  DEFAULT_STYLE,
  GuardrailConfig,
  LanguageCode,
  MAX_ANSWER_LANGUAGES,
  MAX_TEXT_LANGUAGES,
  OperatorHours,
  SuggestionSources as SuggestionSourcesSchema,
  WidgetTextVersion as WidgetTextVersionSchema,
} from "@m-ai-a/protocol";
import { storedText } from "../i18n/messages.js";
import { iso, isoOrNull } from "../lib/time.js";
import { newId } from "../lib/ids.js";
import { isUnreadable } from "../lib/storedSecrets.js";
import { shownAddress } from "../lib/addresses.js";
import { refusedList, syncNotes } from "../knowledge/apiSyncState.js";
import { checkedFields, forgetChecks, requestSuggestionCheck, resultFields } from "../suggestions/queue.js";
import type { Sql } from "./pool.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export interface AssistantRow {
  id: string;
  tenant_id: string;
  name: string;
  instructions: string;
  model_alias: string;
  greeting: string;
  suggestions: string[];
  placeholder: string | null;
  disclaimer: string | null;
  source_ids: string[];
  grounded_only: boolean;
  action_ids: string[];
  mcp_server_ids: string[];
  handoff: HandoffConfig;
  follow_ups: boolean;
  query_rewrite: boolean;
  agentic_search: boolean;
  client_tools: boolean;
  redact_pii: boolean;
  /** Stored partially; read through guardrailsOf() to apply defaults. */
  guardrails: Partial<GuardrailConfig> | null;
  memory: boolean;
  playbook_ids: string[];
  /** Feed and verified answers as suggestion sources (1.0.43); read through suggestionSourcesOf(). */
  suggestion_sources?: Partial<SuggestionSources> | null;
  /** Stored partially; read through styleOf() to apply defaults. */
  style: Partial<AnswerStyle> | null;
  /** Visitor texts per language (1.0.43); read through assistantTextsOf(). Absent on rows built by older code. */
  texts?: Record<string, AssistantTextVersion> | null;
  /** The language of the main texts (1.0.43); null = the widget's. */
  main_language?: string | null;
  /** 037: the template it was created from, or null. */
  template_id?: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

/** Called when a stored value cannot be read and its default is used instead: the server logs it (createServices). */
let unreadable: (what: { table: string; id: string; column: string }) => void = () => {};
export function onUnreadableValue(report: typeof unreadable): void {
  unreadable = report;
}

/**
 * Stored versions per language, each read on its own: a language whose key or version does not parse is left out
 * (logged), the others stay. Not an object at all: none.
 */
function readTexts<T>(version: { safeParse(v: unknown): { success: true; data: T } | { success: false } }, value: unknown, where: { table: string; id: string }): Record<string, T> {
  if (value == null) return {};
  const out: Record<string, T> = {};
  let bad = typeof value !== "object" || Array.isArray(value);
  if (!bad) {
    for (const [code, v] of Object.entries(value as Record<string, unknown>)) {
      const r = version.safeParse(v);
      if (r.success && LanguageCode.safeParse(code).success && Object.keys(out).length < MAX_TEXT_LANGUAGES) out[code] = r.data;
      else bad = true;
    }
  }
  if (bad) unreadable({ ...where, column: "texts" });
  return out;
}

/** An assistant's visitor texts per language (1.0.43): `{}` without any, or when the stored value cannot be read. */
export const assistantTextsOf = (r: Pick<AssistantRow, "id" | "texts">): Record<string, AssistantTextVersion> =>
  readTexts(AssistantTextVersionSchema, r.texts, { table: "assistants", id: r.id });

/** The language of an assistant's main texts, or null (none named, or not a language code). */
export const mainLanguageOf = (r: Pick<AssistantRow, "main_language">): string | null =>
  r.main_language && LanguageCode.safeParse(r.main_language).success ? r.main_language : null;

/** An assistant's suggestion sources besides the typed questions (1.0.43); a stored value that does not parse: none. */
export function suggestionSourcesOf(r: Pick<AssistantRow, "id" | "suggestion_sources">): SuggestionSources {
  const parsed = SuggestionSourcesSchema.safeParse(r.suggestion_sources ?? {});
  if (!parsed.success) unreadable({ table: "assistants", id: r.id, column: "suggestion_sources" });
  return parsed.success ? parsed.data : { feedSourceId: null, verifiedAnswers: false };
}

/** A `suggestions` source's settings as stored (header values left out); null for other types. */
export const feedSettingsOf = (r: Pick<SourceRow, "type" | "config">): Omit<SuggestionFeedSettings, "headersUnreadable"> | null =>
  r.type === "suggestions" && r.config ? (r.config as unknown as Omit<SuggestionFeedSettings, "headersUnreadable">) : null;

/** Sources read with stored request headers: api sources and feeds of suggested questions. */
export const readsWithHeaders = (type: SourceRow["type"]): boolean => type === "api" || type === "suggestions";

/** A widget's visitor texts per language (1.0.43), as assistantTextsOf. */
export const widgetTextsOf = (r: Pick<WidgetRow, "id" | "texts">): Record<string, WidgetTextVersion> =>
  readTexts(WidgetTextVersionSchema, r.texts, { table: "widgets", id: r.id });

/** A widget's saved language as its language alone (`pt-BR` saved before 1.0.43 reads `pt`); null = auto. */
export const widgetLocaleOf = (r: Pick<WidgetRow, "default_locale">): string | null =>
  r.default_locale ? (baseLanguage(r.default_locale) ?? r.default_locale) : null;

/** Versions without an empty one (`{}`), as saved. */
const withoutEmpty = <V extends object>(texts: Record<string, V>): Record<string, V> =>
  Object.fromEntries(Object.entries(texts).filter(([, v]) => Object.values(v).some((x) => x !== undefined)));

/** A style without the form of address when it is the default: one way to write each style (responses, versions). */
function withAddress<T extends { address?: AnswerStyle["address"] }>(style: T, address: AnswerStyle["address"]): T {
  const { address: _left, ...rest } = style;
  return (address && address !== "default" ? { ...rest, address } : rest) as T;
}

/**
 * Answer style with defaults filled in (older rows store `{}`). A time zone no longer accepted (a UTC offset saved
 * before 1.0.42) becomes null, and a form of address this version does not know `default`: the rest still applies.
 */
export function styleOf(r: Pick<AssistantRow, "style">): AnswerStyle {
  const saved = r.style ?? {};
  for (const style of [saved, { ...saved, timeZone: null }, { ...saved, address: undefined }, { ...saved, timeZone: null, address: undefined }]) {
    const parsed = AnswerStyle.safeParse(style);
    if (parsed.success) return withAddress(parsed.data, parsed.data.address);
  }
  return { ...DEFAULT_STYLE };
}

/** A style sent on update over the saved one: without quotesMinRelevance or address (older clients) the saved ones stay. */
export function updatedStyle(next: AnswerStyleUpdate, saved: AnswerStyle): AnswerStyle {
  const style = { ...next, quotesMinRelevance: next.quotesMinRelevance === undefined ? saved.quotesMinRelevance : next.quotesMinRelevance };
  return withAddress(style, next.address ?? saved.address);
}

export function guardrailsOf(r: Pick<AssistantRow, "guardrails">): GuardrailConfig {
  const parsed = GuardrailConfig.safeParse(r.guardrails ?? {});
  return parsed.success ? parsed.data : DEFAULT_GUARDRAILS;
}

export interface WidgetRow {
  id: string;
  tenant_id: string;
  assistant_id: string;
  name: string;
  allowed_origins: string[];
  theme: Widget["theme"];
  default_locale: string | null;
  features: Omit<Widget["features"], "voice" | "attachments" | "helpCenter"> & { voice?: boolean; attachments?: boolean; helpCenter?: boolean };
  daily_token_budget: number | null;
  identity_secret: string;
  access: Widget["access"];
  sign_in_url: string | null;
  sign_in_message: string | null;
  /** Visitor texts per language (1.0.43); read through widgetTextsOf(). */
  texts?: Record<string, WidgetTextVersion> | null;
  /** 056: the only languages it answers in, in order (null = the visitor's); read through answerLanguagesOf(). Absent on rows built by older code. */
  answer_languages?: string[] | null;
  source_language_note?: boolean | null;
  /** 046: paused since (null = it runs), by whom, and what visitors see; read through pauseOf(). Absent on rows built by older code. */
  paused_at?: Date | null;
  paused_by?: string | null;
  pause_mode?: string | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * A widget's answer languages (1.0.47): no list = the visitor's. A stored list is read code by code: codes that are not
 * language codes, or come again, are left out (logged), at most MAX_ANSWER_LANGUAGES; none left = the visitor's.
 */
export function answerLanguagesOf(r: Pick<WidgetRow, "id" | "answer_languages" | "source_language_note">): AnswerLanguages {
  const sourceNote = r.source_language_note ?? false;
  const saved = Array.isArray(r.answer_languages) ? r.answer_languages : [];
  const list = [...new Set(saved.filter((c) => LanguageCode.safeParse(c).success))].slice(0, MAX_ANSWER_LANGUAGES);
  if (list.length !== saved.length || (r.answer_languages != null && !Array.isArray(r.answer_languages))) unreadable({ table: "widgets", id: r.id, column: "answer_languages" });
  return list.length ? { mode: "list", list, sourceNote } : { mode: "visitor", list: [], sourceNote };
}

/** A widget's answer languages (see answerLanguagesOf), read by its id; null when there is no such widget. */
export async function widgetAnswerLanguages(sql: Tx, widgetId: string): Promise<AnswerLanguages | null> {
  const [w] = await sql<Pick<WidgetRow, "id" | "answer_languages" | "source_language_note">[]>`
    SELECT id, answer_languages, source_language_note FROM widgets WHERE id = ${widgetId}`;
  return w ? answerLanguagesOf(w) : null;
}

/** What the columns of a widget's answer languages hold: the list only in list mode. */
const answerLanguageColumns = (a: AnswerLanguages) => ({ list: a.mode === "list" && a.list.length ? a.list : null, note: a.sourceNote });

/** A widget's pause, or null while it runs. A mode this version does not know reads as `notice` (the chat stays, says it is paused). */
export function pauseOf(r: Pick<WidgetRow, "paused_at" | "paused_by" | "pause_mode">): { at: Date; by: string | null; mode: PauseMode } | null {
  if (!r.paused_at) return null;
  return { at: r.paused_at, by: r.paused_by ?? null, mode: r.pause_mode === "hide" ? "hide" : "notice" };
}

export interface ConversationRow {
  id: string;
  tenant_id: string;
  assistant_id: string;
  widget_id: string;
  subject_id: string;
  subject_kind: "anonymous" | "user";
  title: string | null;
  handoff_at: Date | null;
  handoff_reason?: string | null;
  /** 033: when the team was last told of the open request (set by every request since). */
  handoff_notified_at?: Date | null;
  /** 057: when the visitor's latest wait for a person started (see askedAt). */
  handoff_asked_at?: Date | null;
  handoff_resolved_at?: Date | null;
  handoff_released_at?: Date | null;
  mode: "assistant" | "human";
  assignee_id: string | null;
  /** The API key that took it over (1.0.42; null for console users and older take-overs). */
  assignee_key_id?: string | null;
  /** assigned_at of the take-over that stored assignee_key_id (see inbox.ts assigneeKeyId). */
  assignee_key_at?: Date | null;
  assignee_name: string | null;
  assigned_at?: Date | null;
  /** The visitor's acknowledgement of the privacy notice (1.0.43): when, and which version. */
  privacy_ack_at?: Date | null;
  privacy_ack_version?: string | null;
  /** 056: the open request for a person was recorded outside the operator hours (null: within them, or none). */
  handoff_outside_at?: Date | null;
  /** 056: when the visitor was told the widget answers only in its languages. */
  language_note_at?: Date | null;
  /** 057: the latest request ended at the wait limit / was cancelled by the visitor, while equal to handoff_resolved_at. */
  handoff_expired_at?: Date | null;
  handoff_cancelled_at?: Date | null;
  /** 057: when the visitor stopped waiting for the latest request (see waitedSeconds); null while waiting or unknown. */
  handoff_wait_ended_at?: Date | null;
  /** When the wait ends if nobody joins (handoff_waits, read with waitExpiry); null: no limit. Absent where not read. */
  handoff_expires_at?: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface MessageRow {
  id: string;
  tenant_id: string;
  conversation_id: string;
  role: "user" | "assistant";
  content: string;
  citations: Citation[];
  status: Message["status"];
  feedback: "up" | "down" | null;
  suggestions: string[];
  tool_calls: { name: string; isError: boolean }[];
  author_name: string | null;
  attachments: Attachment[];
  /** The run that writes the answer (1.0.42; null on older rows and on replies by a person). */
  run_id?: string | null;
  /** Why the answer is made of quotes only (1.0.42); null for a normal answer. */
  answer_mode?: AnswerMode | null;
  /** The message offers the visitor a person (the yes/no card; handoff_proposals, 057, read with proposalMark). */
  handoff_proposed?: boolean | null;
  created_at: Date;
}

/** Why an answer is made of quotes from the sources only. */
export type AnswerMode = NonNullable<Message["mode"]>;

export interface RunRow {
  id: string;
  tenant_id: string;
  conversation_id: string;
  widget_id: string;
  user_message_id: string;
  assistant_message_id: string | null;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  model_alias: string;
  assistant_version: number;
  created_at: Date;
}

export interface SourceRow {
  id: string;
  tenant_id: string;
  name: string;
  type: "url" | "sitemap" | "website" | "manual" | "answers" | "api" | "suggestions";
  /** What the source holds, in the admin's words (its vector is in source_description_embeddings). */
  description: string | null;
  url: string | null;
  access: string[];
  max_pages: number;
  sync_interval_hours: number | null;
  /** api sources: how the API is read; suggestions sources: how the feed is read (see feedSettingsOf). Header values are in secret_headers_enc. */
  config: ApiSourceSettings | null;
  /** api and suggestions sources: request headers, encrypted (never returned). */
  secret_headers_enc: string | null;
  /** api sources: what the last syncs left for the next one, and a list a sync refused (see apiSyncState.ts). */
  sync_state?: unknown;
  status: KnowledgeSource["status"];
  last_error: string | null;
  last_ingested_at: Date | null;
  /** 1.0.43: the first failed read since the last good one; null while reads do not fail. */
  failing_since: Date | null;
  created_at: Date;
  document_count?: number;
}

// ---------------------------------------------------------------------------
// Mappers (row -> wire)
// ---------------------------------------------------------------------------

export const toAssistant = (r: AssistantRow): Assistant => ({
  id: r.id,
  name: r.name,
  instructions: r.instructions,
  modelAlias: r.model_alias,
  greeting: r.greeting,
  suggestions: r.suggestions,
  placeholder: r.placeholder,
  disclaimer: r.disclaimer,
  sourceIds: r.source_ids,
  groundedOnly: r.grounded_only,
  actionIds: r.action_ids,
  mcpServerIds: r.mcp_server_ids,
  handoff: handoffOf(r.handoff),
  followUps: r.follow_ups,
  queryRewrite: r.query_rewrite,
  agenticSearch: r.agentic_search,
  clientTools: r.client_tools,
  redactPii: r.redact_pii,
  guardrails: guardrailsOf(r),
  memory: r.memory,
  playbookIds: r.playbook_ids ?? [],
  style: styleOf(r),
  texts: assistantTextsOf(r),
  mainLanguage: mainLanguageOf(r),
  suggestionSources: suggestionSourcesOf(r),
  templateId: r.template_id ?? null,
  version: r.version,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

/** The pause as the admin API shows it (and the readiness check reads it). */
export function pausedOf(r: WidgetRow): Widget["paused"] {
  const p = pauseOf(r);
  return p && { ...p, at: iso(p.at) };
}

/** `key` reads the identity secret, to say when it cannot be read. */
export const toWidget = (r: WidgetRow, key: Buffer): Widget => ({
  id: r.id,
  assistantId: r.assistant_id,
  name: r.name,
  allowedOrigins: r.allowed_origins,
  theme: r.theme,
  defaultLocale: widgetLocaleOf(r),
  features: { ...r.features, voice: r.features.voice ?? false, attachments: r.features.attachments ?? false, helpCenter: r.features.helpCenter ?? false },
  dailyTokenBudget: r.daily_token_budget,
  access: r.access,
  signInUrl: r.sign_in_url,
  signInMessage: r.sign_in_message,
  texts: widgetTextsOf(r),
  answerLanguages: answerLanguagesOf(r),
  identitySecretUnreadable: isUnreadable(key, r.identity_secret),
  paused: pausedOf(r),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

/** An assistant's handoff settings with the defaults of what it does not hold (saved before 1.0.47, or by older clients). */
export function handoffOf(h: HandoffConfig): Assistant["handoff"] {
  return {
    ...h,
    agentName: h.agentName ?? null,
    messages: h.messages ?? {},
    confirm: h.confirm ?? true,
    waitMinutes: h.waitMinutes ?? DEFAULT_HANDOFF_WAIT_MINUTES,
    afterWait: h.afterWait ?? "contacts",
    phone: h.phone ?? null,
    email: h.email ?? null,
  };
}

type EndedFields = "mode" | "handoff_at" | "handoff_resolved_at" | "handoff_released_at" | "handoff_expired_at" | "handoff_cancelled_at";
type AskedFields = "handoff_at" | "handoff_asked_at" | "handoff_notified_at";

/**
 * When the visitor's latest wait for a person started (1.0.47): the request, or asking again after a hand-back (then
 * handoff_at keeps the hand-back time, the place in the inbox). The limit counts from it. A request recorded by an older
 * version has no time of its own, or one older than the request: then its handoff_at. null when nobody asked (a person
 * joined unasked).
 */
export function askedAt(r: Pick<ConversationRow, AskedFields>): Date | null {
  if (!r.handoff_at) return null;
  if (r.handoff_asked_at && r.handoff_asked_at >= r.handoff_at) return r.handoff_asked_at;
  return r.handoff_notified_at ? r.handoff_at : null;
}

/**
 * How the latest request for a person ended, while the assistant answers: closed by the team, handed back by the
 * team, ended at the wait limit, or cancelled by the visitor (the last two close it, at the same time).
 */
export function handoffEnded(r: Pick<ConversationRow, EndedFields>): "resolved" | "released" | "expired" | "cancelled" | null {
  if (r.mode === "human" || !r.handoff_at) return null;
  if (r.handoff_resolved_at) {
    const closed = r.handoff_resolved_at.getTime();
    if (r.handoff_expired_at?.getTime() === closed) return "expired";
    if (r.handoff_cancelled_at?.getTime() === closed) return "cancelled";
    return "resolved";
  }
  // Only a hand-back after the request counts (older releases do not clear it on a new request).
  return r.handoff_released_at && r.handoff_released_at >= r.handoff_at ? "released" : null;
}

/** Since when a request for a person has waited in the inbox: the last hand-back after it, else the request; null when not waiting. */
export function waitingSince(r: Pick<ConversationRow, "mode" | "handoff_at" | "handoff_resolved_at" | "handoff_released_at">): Date | null {
  if (r.mode === "human" || !r.handoff_at || r.handoff_resolved_at) return null;
  return r.handoff_released_at && r.handoff_released_at >= r.handoff_at ? r.handoff_released_at : r.handoff_at;
}

/**
 * Since when the visitor waits for a person, as the visitor sees it (from when they asked, also after a hand-back):
 * null once the team closed or handed it back, or someone joined.
 */
export function visitorWaitingSince(r: Pick<ConversationRow, EndedFields | AskedFields>): Date | null {
  return r.mode === "human" || handoffEnded(r) !== null ? null : (askedAt(r) ?? waitingSince(r));
}

/** When the latest request ended as handoffEnded says: closed (also at the limit or cancelled), or handed back. */
export function handoffEndedAt(r: Pick<ConversationRow, EndedFields>): Date | null {
  const ended = handoffEnded(r);
  return ended === null ? null : ended === "released" ? r.handoff_released_at! : r.handoff_resolved_at!;
}

/** SQL on a conversations row, before an UPDATE changes it: the visitor waits for a person (as visitorWaitingSince). */
export const VISITOR_WAITING =
  "mode = 'assistant' AND handoff_at IS NOT NULL AND handoff_resolved_at IS NULL AND (handoff_released_at IS NULL OR handoff_released_at < handoff_at)";

/** Whole seconds from `from` to `to`, never below 0: how long a visitor waited (the webhooks' `waitedSeconds`). */
export const secondsBetween = (from: Date, to: Date): number => Math.max(0, Math.round((to.getTime() - from.getTime()) / 1000));

/**
 * How long the visitor waited for the latest request that ended (a person joined, it ended at the limit, was cancelled,
 * closed or handed back), from when they asked (askedAt): the `waitedSeconds` of the webhooks. null while waiting,
 * without a request, and for a request whose wait ended before 1.0.47 (not recorded then).
 */
export function waitedSeconds(r: Pick<ConversationRow, EndedFields | AskedFields | "handoff_wait_ended_at">): number | null {
  const ended = r.handoff_wait_ended_at;
  const asked = askedAt(r);
  if (!ended || !asked || ended < asked || visitorWaitingSince(r)) return null;
  return secondsBetween(asked, ended);
}

/** SQL: whether the message `table` names (an alias or the table) offers the visitor a person, as handoff_proposed. */
export const proposalMark = (sql: Tx, table = "messages") =>
  sql.unsafe(`EXISTS (SELECT 1 FROM handoff_proposals p WHERE p.message_id = ${table}.id) AS handoff_proposed`);

/**
 * SQL: the wait limit of the conversation `table` names (an alias or the table), as handoff_expires_at. Only the wait
 * of its current request counts: a row left for an earlier one (closed by a 1.0.46 server during a rolling update,
 * which knows nothing of handoff_waits) is no limit of a later request, as the expiry round sees it.
 */
export const waitExpiry = (sql: Tx, table = "conversations") =>
  sql.unsafe(
    `(SELECT w.expires_at FROM handoff_waits w WHERE w.conversation_id = ${table}.id AND w.requested_at = ${table}.handoff_at) AS handoff_expires_at`,
  );

export const toConversation = (r: ConversationRow): Conversation => ({
  id: r.id,
  title: r.title,
  handoffRequestedAt: isoOrNull(r.handoff_at),
  handoffEnded: handoffEnded(r),
  handoffWaitingSince: isoOrNull(visitorWaitingSince(r)),
  handoffExpiresAt: visitorWaitingSince(r) ? isoOrNull(r.handoff_expires_at ?? null) : null,
  handoffAskedAt: isoOrNull(askedAt(r)),
  handoffEndedAt: isoOrNull(handoffEndedAt(r)),
  mode: r.mode ?? "assistant",
  agentName: r.mode === "human" ? (r.assignee_name ?? null) : null,
  privacyAcknowledgedAt: isoOrNull(r.privacy_ack_at ?? null),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

export const toMessage = (r: MessageRow): Message => ({
  id: r.id,
  conversationId: r.conversation_id,
  role: r.role,
  content: r.content,
  citations: r.citations,
  status: r.status,
  feedback: r.feedback,
  ...(r.role === "assistant" ? { suggestions: r.suggestions ?? [], author: r.author_name ? { type: "human" as const, name: r.author_name } : null } : {}),
  ...(r.role === "user" && r.attachments?.length ? { attachments: r.attachments } : {}),
  ...(r.role === "assistant" && r.answer_mode ? { mode: r.answer_mode } : {}),
  ...(r.role === "assistant" && r.handoff_proposed ? { handoffProposed: true as const } : {}),
  ...(r.role === "assistant" && r.run_id ? { runId: r.run_id } : {}),
  createdAt: iso(r.created_at),
});

/** `key` reads an api source's stored headers, to say when they cannot be read. */
/** `whole`: whether the caller may see the whole address (see sourceAddressWhole); otherwise only its origin. */
export const toSource = (r: SourceRow, key: Buffer, whole = true): KnowledgeSource => ({
  id: r.id,
  name: r.name,
  type: r.type,
  description: r.description ?? null,
  url: r.url === null ? null : shownAddress(r.url, whole),
  access: r.access,
  status: r.status,
  lastError: r.last_error,
  documentCount: Number(r.document_count ?? 0),
  maxPages: r.max_pages,
  syncIntervalHours: r.sync_interval_hours,
  config: r.type === "api" && r.config ? { ...r.config, headersUnreadable: isUnreadable(key, r.secret_headers_enc) } : null,
  feed: r.type === "suggestions" && r.config ? { ...feedSettingsOf(r)!, headersUnreadable: isUnreadable(key, r.secret_headers_enc) } : null,
  shorterList: refusedList(r),
  syncNotes: syncNotes(r),
  lastIngestedAt: isoOrNull(r.last_ingested_at),
  createdAt: iso(r.created_at),
});

// ---------------------------------------------------------------------------
// Tenants and admin keys
// ---------------------------------------------------------------------------

/**
 * A tenant's operator hours (1.0.47): null = always open. A stored value that does not parse reads as null (always
 * open, as before 1.0.47), logged.
 */
export function operatorHoursOf(r: { id: string; operator_hours?: unknown }): OperatorHoursValue | null {
  if (r.operator_hours == null) return null;
  const parsed = OperatorHours.safeParse(r.operator_hours);
  if (!parsed.success) unreadable({ table: "tenants", id: r.id, column: "operator_hours" });
  return parsed.success ? parsed.data : null;
}

/** A tenant's operator hours (see operatorHoursOf); null for none, or no such tenant. */
export async function tenantOperatorHours(sql: Tx, tenantId: string): Promise<OperatorHoursValue | null> {
  const [t] = await sql<{ id: string; operator_hours: unknown }[]>`SELECT id, operator_hours FROM tenants WHERE id = ${tenantId}`;
  return t ? operatorHoursOf(t) : null;
}

/** Saves a tenant's operator hours, as parsed by OperatorHours (null = always open). False when there is no such tenant. */
export async function saveOperatorHours(sql: Tx, tenantId: string, hours: OperatorHoursValue | null): Promise<boolean> {
  const rows = await sql`UPDATE tenants SET operator_hours = ${hours === null ? null : sql.json(hours as never)} WHERE id = ${tenantId} RETURNING id`;
  return rows.length > 0;
}

export async function createTenant(sql: Tx, name: string): Promise<string> {
  const id = newId("ten");
  await sql`INSERT INTO tenants (id, name) VALUES (${id}, ${name})`;
  return id;
}

export async function insertAdminKey(
  sql: Tx,
  tenantId: string,
  name: string,
  hash: Buffer,
  prefix: string,
  scopes: string[] = ["admin"],
  access: string[] = ["public"],
) {
  const id = newId("key");
  await sql`INSERT INTO admin_keys (id, tenant_id, name, key_hash, prefix, scopes, access)
            VALUES (${id}, ${tenantId}, ${name}, ${hash}, ${prefix}, ${scopes}, ${access})`;
  return id;
}

export interface KeyRow {
  id: string;
  tenant_id: string;
  name: string;
  prefix: string;
  scopes: string[];
  access: string[];
  created_at: Date;
  last_used_at: Date | null;
  /** Status of the key's tenant: a suspended tenant's keys are refused. */
  tenant_status?: "active" | "suspended";
}

export async function findAdminKey(sql: Tx, hash: Buffer): Promise<KeyRow | null> {
  // last_used_at is refreshed at most once a minute to avoid a write per request.
  const rows = await sql<KeyRow[]>`
    SELECT k.id, k.tenant_id, k.name, k.prefix, k.scopes, k.access, k.created_at, k.last_used_at, t.status AS tenant_status
    FROM admin_keys k JOIN tenants t ON t.id = k.tenant_id
    WHERE k.key_hash = ${hash} AND k.revoked_at IS NULL`;
  const row = rows[0];
  if (row && (!row.last_used_at || Date.now() - row.last_used_at.getTime() > 60_000)) {
    await sql`UPDATE admin_keys SET last_used_at = now() WHERE id = ${row.id}`;
  }
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Assistants
// ---------------------------------------------------------------------------

export async function listAssistants(sql: Tx, tenantId: string): Promise<AssistantRow[]> {
  return sql<AssistantRow[]>`SELECT * FROM assistants WHERE tenant_id = ${tenantId} ORDER BY created_at`;
}

export async function getAssistant(sql: Tx, tenantId: string, id: string): Promise<AssistantRow | null> {
  const rows = await sql<AssistantRow[]>`SELECT * FROM assistants WHERE tenant_id = ${tenantId} AND id = ${id}`;
  return rows[0] ?? null;
}

/** Who saved a configuration, and why (kept in the version history). */
export interface ChangeMeta {
  by?: string | null | undefined;
  note?: string | null | undefined;
}

/** The configurable part of an assistant (what the version history stores). */
export function assistantConfig(r: AssistantRow): AssistantConfig {
  // The template link is not configuration: restoring a version keeps it.
  const { id: _id, version: _v, createdAt: _c, updatedAt: _u, templateId: _t, ...config } = toAssistant(r);
  return config;
}

async function recordVersion(sql: Tx, r: AssistantRow, meta: ChangeMeta): Promise<void> {
  await sql`
    INSERT INTO assistant_versions (assistant_id, tenant_id, version, config, created_by, note)
    VALUES (${r.id}, ${r.tenant_id}, ${r.version}, ${sql.json(assistantConfig(r) as never)}, ${meta.by ?? null}, ${meta.note ?? null})
    ON CONFLICT DO NOTHING`;
}

/** The fields of `current` that `patch` leaves out (undefined), so an update keeps them. */
const kept = <T extends object, K extends keyof T>(patch: T, current: T, keys: K[]): Partial<Pick<T, K>> =>
  Object.fromEntries(keys.filter((k) => patch[k] === undefined && current[k] !== undefined).map((k) => [k, current[k]])) as Partial<Pick<T, K>>;

/** Built-in and template texts are stored in English: each visitor gets theirs (see localizedDefault). */
const storedHandoff = <H extends { message: string }>(h: H): H => ({ ...h, message: storedText(h.message, "handoff") });
const storedGuardrails = (g: GuardrailConfig): GuardrailConfig => ({
  ...g,
  refusalMessage: storedText(g.refusalMessage, "guardrailRefusal"),
  supportMessage: storedText(g.supportMessage, "guardrailSupport"),
});

/** Whether an assistant has suggested questions to check (1.0.43): typed ones, a feed, or the most used verified answers. */
const suggestsAny = (r: AssistantRow) => {
  const from = suggestionSourcesOf(r);
  return r.suggestions.length > 0 || Object.values(r.texts ?? {}).some((v) => !!v?.suggestions?.length) || !!from.feedSourceId || from.verifiedAnswers;
};

export async function createAssistant(sql: Tx, tenantId: string, given: AssistantInput, meta: ChangeMeta = {}): Promise<AssistantRow> {
  const input = { ...given, handoff: storedHandoff(given.handoff), guardrails: storedGuardrails(given.guardrails) };
  const id = newId("ast");
  const rows = await sql<AssistantRow[]>`
    INSERT INTO assistants (id, tenant_id, name, instructions, model_alias, greeting, suggestions,
                            placeholder, disclaimer, source_ids, grounded_only, action_ids, mcp_server_ids, handoff,
                            follow_ups, query_rewrite, agentic_search, client_tools, redact_pii, guardrails, memory, playbook_ids, style,
                            texts, main_language, suggestion_sources, template_id)
    VALUES (${id}, ${tenantId}, ${input.name}, ${input.instructions}, ${input.modelAlias}, ${input.greeting},
            ${sql.json(input.suggestions)}, ${input.placeholder}, ${input.disclaimer},
            ${input.sourceIds}, ${input.groundedOnly}, ${input.actionIds}, ${input.mcpServerIds},
            ${sql.json(input.handoff as never)}, ${input.followUps}, ${input.queryRewrite}, ${input.agenticSearch},
            ${input.clientTools}, ${input.redactPii}, ${sql.json(input.guardrails as never)}, ${input.memory},
            ${input.playbookIds}, ${sql.json(input.style as never)}, ${sql.json(withoutEmpty(input.texts ?? {}) as never)}, ${input.mainLanguage ?? null},
            ${sql.json((input.suggestionSources ?? { feedSourceId: null, verifiedAnswers: false }) as never)}, ${input.templateId ?? null})
    RETURNING *`;
  await recordVersion(sql, rows[0]!, meta);
  if (suggestsAny(rows[0]!)) await requestSuggestionCheck(sql, tenantId, id);
  return rows[0]!;
}

export async function updateAssistant(
  sql: Tx,
  tenantId: string,
  id: string,
  patch: Partial<Omit<AssistantInput, "style">> & { style?: AnswerStyleUpdate },
  meta: ChangeMeta = {},
): Promise<AssistantRow | null> {
  // Read and write under a row lock, so a concurrent update cannot write back fields it read before this one. Not
  // FOR UPDATE: the key never changes, and a new conversation, which only needs the row to stay, does not wait.
  if (!("savepoint" in sql)) return (sql as Sql).begin((tx) => updateAssistant(tx, tenantId, id, patch, meta));
  const [current] = await sql<AssistantRow[]>`SELECT * FROM assistants WHERE tenant_id = ${tenantId} AND id = ${id} FOR NO KEY UPDATE`;
  if (!current) return null;
  const next = {
    name: patch.name ?? current.name,
    instructions: patch.instructions ?? current.instructions,
    modelAlias: patch.modelAlias ?? current.model_alias,
    greeting: patch.greeting ?? current.greeting,
    suggestions: patch.suggestions ?? current.suggestions,
    placeholder: patch.placeholder !== undefined ? patch.placeholder : current.placeholder,
    disclaimer: patch.disclaimer !== undefined ? patch.disclaimer : current.disclaimer,
    sourceIds: patch.sourceIds ?? current.source_ids,
    groundedOnly: patch.groundedOnly ?? current.grounded_only,
    actionIds: patch.actionIds ?? current.action_ids,
    mcpServerIds: patch.mcpServerIds ?? current.mcp_server_ids,
    // A handoff without agentName, messages or the 1.0.47 fields (older clients) keeps the current ones.
    handoff: patch.handoff
      ? storedHandoff({
          ...patch.handoff,
          agentName: patch.handoff.agentName !== undefined ? patch.handoff.agentName : (current.handoff.agentName ?? null),
          messages: patch.handoff.messages ?? current.handoff.messages ?? {},
          ...kept(patch.handoff, current.handoff, ["confirm", "waitMinutes", "afterWait", "phone", "email"]),
        })
      : current.handoff,
    followUps: patch.followUps ?? current.follow_ups,
    queryRewrite: patch.queryRewrite ?? current.query_rewrite,
    agenticSearch: patch.agenticSearch ?? current.agentic_search,
    clientTools: patch.clientTools ?? current.client_tools,
    redactPii: patch.redactPii ?? current.redact_pii,
    guardrails: patch.guardrails ? storedGuardrails(patch.guardrails) : guardrailsOf(current),
    memory: patch.memory ?? current.memory,
    playbookIds: patch.playbookIds ?? current.playbook_ids,
    style: patch.style ? updatedStyle(patch.style, styleOf(current)) : styleOf(current),
    // Sent: replaces the saved versions as a whole. Omitted (older clients): written back as stored, so a version
    // this release cannot read (a newer one's) is not lost.
    texts: patch.texts ? withoutEmpty(patch.texts) : (current.texts ?? {}),
    mainLanguage: patch.mainLanguage !== undefined ? patch.mainLanguage : mainLanguageOf(current),
    suggestionSources: patch.suggestionSources ?? suggestionSourcesOf(current),
    templateId: patch.templateId !== undefined ? patch.templateId : (current.template_id ?? null),
  };
  const rows = await sql<AssistantRow[]>`
    UPDATE assistants SET
      name = ${next.name}, instructions = ${next.instructions}, model_alias = ${next.modelAlias},
      greeting = ${next.greeting}, suggestions = ${sql.json(next.suggestions)},
      placeholder = ${next.placeholder}, disclaimer = ${next.disclaimer},
      source_ids = ${next.sourceIds}, grounded_only = ${next.groundedOnly},
      action_ids = ${next.actionIds}, mcp_server_ids = ${next.mcpServerIds}, handoff = ${sql.json(next.handoff as never)},
      follow_ups = ${next.followUps}, query_rewrite = ${next.queryRewrite}, agentic_search = ${next.agenticSearch},
      client_tools = ${next.clientTools}, redact_pii = ${next.redactPii}, guardrails = ${sql.json(next.guardrails as never)}, memory = ${next.memory},
      playbook_ids = ${next.playbookIds}, style = ${sql.json(next.style as never)},
      texts = ${sql.json(next.texts as never)}, main_language = ${next.mainLanguage}, template_id = ${next.templateId},
      suggestion_sources = ${sql.json(next.suggestionSources as never)},
      version = version + 1, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING *`;
  if (rows[0]) await recordVersion(sql, rows[0], meta);
  // Results of the earlier sources, model, quotes floor or blocked terms no longer count.
  if (rows[0] && resultFields(rows[0]) !== resultFields(current)) await forgetChecks(sql, tenantId, id);
  // What its suggested questions' answers depend on changed: they are checked again (also to clear what it no longer suggests).
  if (rows[0] && (suggestsAny(rows[0]) || suggestsAny(current)) && checkedFields(rows[0]) !== checkedFields(current)) await requestSuggestionCheck(sql, tenantId, id);
  return rows[0] ?? null;
}

/** Run `fn` in a transaction: the caller's, or a new one. */
export const inTransaction = <T>(sql: Tx, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  "savepoint" in sql ? fn(sql) : ((sql as Sql).begin((tx) => fn(tx)) as Promise<T>);

/** Assistant fields that list sources, actions, MCP servers or playbooks. */
export type AssistantLinks = "source_ids" | "action_ids" | "mcp_server_ids" | "playbook_ids";

/**
 * Take a deleted item off the assistants that use it, each change saved as a new version (who
 * deleted it, and a note), in the caller's transaction.
 */
export async function detachFromAssistants(sql: Tx, tenantId: string, field: AssistantLinks, id: string, meta: ChangeMeta): Promise<void> {
  const rows = await sql<AssistantRow[]>`
    UPDATE assistants SET ${sql(field)} = array_remove(${sql(field)}, ${id}), version = version + 1, updated_at = now()
    WHERE tenant_id = ${tenantId} AND ${id} = ANY(${sql(field)})
    RETURNING *`;
  // In one order, as everywhere a transaction asks for checks of several assistants.
  for (const r of rows.sort((x, y) => (x.id < y.id ? -1 : 1))) {
    await recordVersion(sql, r, meta);
    if (field !== "source_ids") continue;
    await forgetChecks(sql, tenantId, r.id);
    if (suggestsAny(r)) await requestSuggestionCheck(sql, tenantId, r.id);
  }
}

/** Take a deleted feed off the assistants that show it, each a new version. */
async function detachFeed(sql: Tx, tenantId: string, sourceId: string, meta: ChangeMeta): Promise<void> {
  const rows = await sql<AssistantRow[]>`
    UPDATE assistants SET suggestion_sources = jsonb_set(suggestion_sources, '{feedSourceId}', 'null'), version = version + 1, updated_at = now()
    WHERE tenant_id = ${tenantId} AND suggestion_sources->>'feedSourceId' = ${sourceId}
    RETURNING *`;
  for (const r of rows.sort((x, y) => (x.id < y.id ? -1 : 1))) {
    await recordVersion(sql, r, meta);
    if (suggestsAny(r)) await requestSuggestionCheck(sql, tenantId, r.id);
  }
}

export async function deleteAssistant(sql: Tx, tenantId: string, id: string): Promise<boolean> {
  // Its widgets go with it (foreign key): their readiness confirmations too, in the same transaction.
  return inTransaction(sql, async (tx) => {
    const rows = await tx`DELETE FROM assistants WHERE tenant_id = ${tenantId} AND id = ${id} RETURNING id`;
    if (rows.length) await dropOrphanConfirmations(tx, tenantId);
    return rows.length > 0;
  });
}

/**
 * Readiness confirmations of widgets no longer there, after a delete in the same transaction: deleted after the
 * widgets, so that one confirmed meanwhile (confirmItem waits for the widget's row) goes too. `null`: of every
 * tenant, at start-up (db/startup.ts), for widgets that a version before 1.0.43 deleted after a rollback; none while
 * there is no widget at all, as in a restore that has loaded the confirmations and not yet the widgets. How many went.
 */
export async function dropOrphanConfirmations(tx: Tx, tenantId: string | null): Promise<number> {
  const scope = tenantId === null ? tx`AND EXISTS (SELECT 1 FROM widgets)` : tx`AND c.tenant_id = ${tenantId}`;
  const gone = await tx`DELETE FROM readiness_confirmations c WHERE c.widget_id <> '' ${scope}
    AND NOT EXISTS (SELECT 1 FROM widgets w WHERE w.tenant_id = c.tenant_id AND w.id = c.widget_id)`;
  return gone.count;
}

// ---------------------------------------------------------------------------
// Widgets
// ---------------------------------------------------------------------------

export async function listWidgets(sql: Tx, tenantId: string): Promise<WidgetRow[]> {
  return sql<WidgetRow[]>`SELECT * FROM widgets WHERE tenant_id = ${tenantId} ORDER BY created_at`;
}

/** Public lookup by id (widget ids are public identifiers). */
export async function getWidgetById(sql: Tx, id: string): Promise<WidgetRow | null> {
  // A suspended tenant's widgets behave as if they did not exist.
  const rows = await sql<WidgetRow[]>`
    SELECT w.* FROM widgets w JOIN tenants t ON t.id = w.tenant_id WHERE w.id = ${id} AND t.status = 'active'`;
  return rows[0] ?? null;
}

export async function getWidget(sql: Tx, tenantId: string, id: string): Promise<WidgetRow | null> {
  const rows = await sql<WidgetRow[]>`SELECT * FROM widgets WHERE tenant_id = ${tenantId} AND id = ${id}`;
  return rows[0] ?? null;
}

export async function createWidget(
  sql: Tx,
  tenantId: string,
  input: WidgetInput,
  encryptedSecret: string,
): Promise<WidgetRow> {
  const id = newId("wgt");
  const answer = answerLanguageColumns(input.answerLanguages ?? DEFAULT_ANSWER_LANGUAGES);
  const rows = await sql<WidgetRow[]>`
    INSERT INTO widgets (id, tenant_id, assistant_id, name, allowed_origins, theme, default_locale,
                         features, daily_token_budget, identity_secret, access, sign_in_url, sign_in_message, texts,
                         answer_languages, source_language_note)
    VALUES (${id}, ${tenantId}, ${input.assistantId}, ${input.name}, ${input.allowedOrigins},
            ${sql.json(input.theme)}, ${input.defaultLocale}, ${sql.json(input.features)},
            ${input.dailyTokenBudget}, ${encryptedSecret}, ${input.access}, ${input.signInUrl}, ${input.signInMessage},
            ${sql.json(withoutEmpty(input.texts ?? {}) as never)}, ${answer.list}, ${answer.note})
    RETURNING *`;
  return rows[0]!;
}

/**
 * `check` sees the saved row under the lock, before anything is written: it throws to refuse the patch (checks that
 * need the saved values, such as answer languages against the widget's language).
 */
export async function updateWidget(
  sql: Tx,
  tenantId: string,
  id: string,
  patch: Partial<WidgetInput>,
  check?: (saved: WidgetRow) => void,
): Promise<WidgetRow | null> {
  // Read and write under a row lock, so a concurrent update cannot write back fields it read before this one. NO KEY
  // UPDATE (the id never changes): new conversations of the widget, which lock it FOR KEY SHARE, need not wait.
  if (!("savepoint" in sql)) return (sql as Sql).begin((tx) => updateWidget(tx, tenantId, id, patch, check));
  const [c] = await sql<WidgetRow[]>`SELECT * FROM widgets WHERE tenant_id = ${tenantId} AND id = ${id} FOR NO KEY UPDATE`;
  if (!c) return null;
  check?.(c);
  const answer = patch.answerLanguages ? answerLanguageColumns(patch.answerLanguages) : { list: c.answer_languages ?? null, note: c.source_language_note ?? false };
  const rows = await sql<WidgetRow[]>`
    UPDATE widgets SET
      assistant_id = ${patch.assistantId ?? c.assistant_id},
      name = ${patch.name ?? c.name},
      allowed_origins = ${patch.allowedOrigins ?? c.allowed_origins},
      theme = ${sql.json(patch.theme ?? c.theme)},
      default_locale = ${patch.defaultLocale !== undefined ? patch.defaultLocale : c.default_locale},
      features = ${sql.json(patch.features ?? c.features)},
      daily_token_budget = ${patch.dailyTokenBudget !== undefined ? patch.dailyTokenBudget : c.daily_token_budget},
      access = ${patch.access ?? c.access},
      sign_in_url = ${patch.signInUrl !== undefined ? patch.signInUrl : c.sign_in_url},
      sign_in_message = ${patch.signInMessage !== undefined ? patch.signInMessage : c.sign_in_message},
      texts = ${sql.json((patch.texts ? withoutEmpty(patch.texts) : (c.texts ?? {})) as never)},
      answer_languages = ${answer.list},
      source_language_note = ${answer.note},
      updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING *`;
  return rows[0] ?? null;
}

export async function setWidgetSecret(sql: Tx, tenantId: string, id: string, encrypted: string): Promise<boolean> {
  const rows = await sql`UPDATE widgets SET identity_secret = ${encrypted}, updated_at = now()
                         WHERE tenant_id = ${tenantId} AND id = ${id} RETURNING id`;
  return rows.length > 0;
}

/**
 * Pauses a widget, or changes what visitors see while it is paused (since when and who paused it stay). Only its own
 * columns, not updated_at: a form open meanwhile is not "saved by someone else", and its save cannot undo the pause.
 * A new question reads the row FOR SHARE (routes/chat.ts), so once this has returned no question is taken.
 */
export async function pauseWidget(sql: Tx, tenantId: string, id: string, mode: PauseMode, by: string | null, whilePaused = false): Promise<WidgetRow | null> {
  // whilePaused: only a pause that still holds changes (null when the widget runs, as when it does not exist).
  const rows = await sql<WidgetRow[]>`
    UPDATE widgets SET paused_at = coalesce(paused_at, now()), paused_by = CASE WHEN paused_at IS NULL THEN ${by} ELSE paused_by END,
      pause_mode = ${mode}
    WHERE tenant_id = ${tenantId} AND id = ${id} ${whilePaused ? sql`AND paused_at IS NOT NULL` : sql``}
    RETURNING *`;
  return rows[0] ?? null;
}

/**
 * Whether a widget is paused now, read on the database: what a server instance has cached may be a few seconds old
 * (a resume on another instance, a pause behind a run's back).
 */
export async function widgetPausedNow(sql: Tx, tenantId: string, id: string): Promise<boolean> {
  const [w] = await sql<{ paused: boolean }[]>`SELECT paused_at IS NOT NULL AS paused FROM widgets WHERE tenant_id = ${tenantId} AND id = ${id}`;
  return w?.paused === true;
}

/** Ends a pause (nothing to do when it runs); as pauseWidget, updated_at stays. */
export async function resumeWidget(sql: Tx, tenantId: string, id: string): Promise<WidgetRow | null> {
  const rows = await sql<WidgetRow[]>`
    UPDATE widgets SET paused_at = NULL, paused_by = NULL, pause_mode = NULL
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING *`;
  return rows[0] ?? null;
}

export async function deleteWidget(sql: Tx, tenantId: string, id: string): Promise<boolean> {
  // With its readiness confirmations, in the same transaction.
  return inTransaction(sql, async (tx) => {
    const rows = await tx`DELETE FROM widgets WHERE tenant_id = ${tenantId} AND id = ${id} RETURNING id`;
    if (rows.length) await dropOrphanConfirmations(tx, tenantId);
    return rows.length > 0;
  });
}

// ---------------------------------------------------------------------------
// Conversations and messages
// ---------------------------------------------------------------------------

export interface Owner {
  tenantId: string;
  widgetId: string;
  subjectId: string;
}

/** `privacyAckVersion`: the privacy notice the visitor acknowledged, recorded with the server's time (see lib/privacyAck.ts). */
export async function createConversation(
  sql: Tx,
  owner: Owner & { assistantId: string; subjectKind: "anonymous" | "user" },
  title: string | null,
  privacyAckVersion: string | null = null,
): Promise<ConversationRow> {
  const id = newId("conv");
  const rows = await sql<ConversationRow[]>`
    INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind, title, privacy_ack_at, privacy_ack_version)
    VALUES (${id}, ${owner.tenantId}, ${owner.assistantId}, ${owner.widgetId}, ${owner.subjectId},
            ${owner.subjectKind}, ${title}, ${privacyAckVersion ? sql`now()` : null}, ${privacyAckVersion})
    RETURNING *`;
  return rows[0]!;
}

/** Only the owning subject (same tenant + widget + subject) can see a conversation. */
export async function getOwnedConversation(sql: Tx, owner: Owner, id: string): Promise<ConversationRow | null> {
  const rows = await sql<ConversationRow[]>`
    SELECT *, ${waitExpiry(sql)} FROM conversations
    WHERE id = ${id} AND tenant_id = ${owner.tenantId} AND widget_id = ${owner.widgetId}
      AND subject_id = ${owner.subjectId} AND deleted_at IS NULL`;
  return rows[0] ?? null;
}

export async function listOwnedConversations(
  sql: Tx,
  owner: Owner,
  limit: number,
  before: string | null,
): Promise<ConversationRow[]> {
  return sql<ConversationRow[]>`
    SELECT *, ${waitExpiry(sql)} FROM conversations
    WHERE tenant_id = ${owner.tenantId} AND widget_id = ${owner.widgetId}
      AND subject_id = ${owner.subjectId} AND deleted_at IS NULL
      ${before ? sql`AND (updated_at, id) < (SELECT updated_at, id FROM conversations WHERE id = ${before})` : sql``}
    ORDER BY updated_at DESC, id DESC
    LIMIT ${limit}`;
}

/** Visitors' deletions are permanent (messages, runs and events cascade). */
export async function deleteOwnedConversation(sql: Tx, owner: Owner, id: string): Promise<boolean> {
  const rows = await sql`
    DELETE FROM conversations
    WHERE id = ${id} AND tenant_id = ${owner.tenantId} AND widget_id = ${owner.widgetId}
      AND subject_id = ${owner.subjectId}
    RETURNING id`;
  return rows.length > 0;
}

export async function listMessages(
  sql: Tx,
  tenantId: string,
  conversationId: string,
  limit: number,
  before: string | null,
): Promise<MessageRow[]> {
  // newest first for paging, returned oldest-first to the caller
  const rows = await sql<MessageRow[]>`
    SELECT *, ${proposalMark(sql)} FROM messages
    WHERE tenant_id = ${tenantId} AND conversation_id = ${conversationId}
      ${before ? sql`AND (created_at, id) < (SELECT created_at, id FROM messages WHERE id = ${before})` : sql``}
    ORDER BY created_at DESC, id DESC
    LIMIT ${limit}`;
  return rows.reverse();
}

export async function getMessage(sql: Tx, tenantId: string, id: string): Promise<MessageRow | null> {
  const rows = await sql<MessageRow[]>`SELECT *, ${proposalMark(sql)} FROM messages WHERE tenant_id = ${tenantId} AND id = ${id}`;
  return rows[0] ?? null;
}

export async function insertMessage(
  sql: Tx,
  m: { tenantId: string; conversationId: string; role: "user" | "assistant"; content: string; status: Message["status"]; authorName?: string | null; runId?: string },
): Promise<MessageRow> {
  const id = newId("msg");
  const rows = await sql<MessageRow[]>`
    INSERT INTO messages (id, tenant_id, conversation_id, role, content, status, author_name, run_id)
    VALUES (${id}, ${m.tenantId}, ${m.conversationId}, ${m.role}, ${m.content}, ${m.status}, ${m.authorName ?? null}, ${m.runId ?? null})
    RETURNING *`;
  return rows[0]!;
}

/**
 * The answer `messageId` offers the visitor a person (1.0.47, the card), with the request's reason for when they accept.
 * Stored as the offer is made, before the client is told: "yes" (`proposalId`) works from then on. finishMessage
 * records whether the offer is all the answer is.
 */
export async function recordProposal(sql: Tx, m: { tenantId: string; conversationId: string; messageId: string; reason: string | null }): Promise<void> {
  await sql`
    INSERT INTO handoff_proposals (message_id, conversation_id, tenant_id, reason, offer_only)
    VALUES (${m.messageId}, ${m.conversationId}, ${m.tenantId}, ${m.reason}, false)
    ON CONFLICT (message_id) DO NOTHING`;
}

export async function finishMessage(
  sql: Tx,
  tenantId: string,
  id: string,
  content: string,
  citations: Citation[],
  status: Message["status"],
  mode: AnswerMode | null = null,
  /**
   * The answer offers the visitor a person (1.0.47): the request's reason, for when they accept, and whether the offer
   * is all the answer is (no text). Written to handoff_proposals with the answer, in one statement (the row itself is
   * written when the offer is made, by recordProposal).
   */
  proposal: { reason: string | null; only: boolean } | null = null,
): Promise<MessageRow> {
  const rows = await sql<MessageRow[]>`
    WITH offer AS (
      INSERT INTO handoff_proposals (message_id, conversation_id, tenant_id, reason, offer_only)
      SELECT id, conversation_id, tenant_id, ${proposal?.reason ?? null}, ${proposal?.only ?? false} FROM messages
      WHERE ${proposal !== null} AND tenant_id = ${tenantId} AND id = ${id}
      ON CONFLICT (message_id) DO UPDATE SET reason = EXCLUDED.reason, offer_only = EXCLUDED.offer_only
      RETURNING message_id)
    UPDATE messages SET content = ${content}, citations = ${sql.json(citations as never)}, status = ${status}, answer_mode = ${mode}
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING *, EXISTS (SELECT 1 FROM offer) OR EXISTS (SELECT 1 FROM handoff_proposals p WHERE p.message_id = messages.id) AS handoff_proposed`;
  return rows[0]!;
}

export async function setFeedback(
  sql: Tx,
  tenantId: string,
  messageId: string,
  rating: "up" | "down",
  comment: string | null,
): Promise<void> {
  await sql`UPDATE messages SET feedback = ${rating}, feedback_comment = ${comment}
            WHERE tenant_id = ${tenantId} AND id = ${messageId}`;
}

export async function touchConversation(sql: Tx, tenantId: string, id: string, title?: string): Promise<void> {
  await sql`UPDATE conversations SET updated_at = now(),
              title = COALESCE(title, ${title ?? null})
            WHERE tenant_id = ${tenantId} AND id = ${id}`;
}

// ---------------------------------------------------------------------------
// Admin views
// ---------------------------------------------------------------------------

export const toAdminConversation = (r: ConversationRow & { message_count?: string | number }): AdminConversation => ({
  id: r.id,
  assistantId: r.assistant_id,
  widgetId: r.widget_id,
  subjectId: r.subject_id,
  subjectKind: r.subject_kind,
  title: r.title,
  messageCount: Number(r.message_count ?? 0),
  handoffRequestedAt: isoOrNull(r.handoff_at),
  handoffReason: r.handoff_reason ?? null,
  handoffResolvedAt: isoOrNull(r.handoff_resolved_at ?? null),
  handoffReleasedAt: isoOrNull(r.handoff_released_at ?? null),
  waitingSince: isoOrNull(waitingSince(r)),
  ...(r.handoff_outside_at ? { handoffOutsideHours: true } : {}),
  handoffEnded: handoffEnded(r),
  handoffExpiresAt: visitorWaitingSince(r) ? isoOrNull(r.handoff_expires_at ?? null) : null,
  handoffWaitedSeconds: waitedSeconds(r),
  handoffAskedAt: isoOrNull(askedAt(r)),
  mode: r.mode,
  assignee: r.mode === "human" ? { id: r.assignee_id, name: r.assignee_name ?? "" } : null,
  privacyAcknowledgedAt: isoOrNull(r.privacy_ack_at ?? null),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

export async function adminListConversations(
  sql: Tx,
  tenantId: string,
  limit: number,
  before: string | null,
  filter: { handoff?: "waiting" | "active" | "resolved" | "any" | undefined; assigneeId?: string | undefined; sort?: "recent" | "waiting_oldest" | undefined } = {},
): Promise<AdminConversation[]> {
  const h = filter.handoff;
  // Longest waiting first: from the last hand-back after the request, else the request (see waitingSince).
  const waitingOldest = filter.sort === "waiting_oldest";
  const page = !before
    ? sql``
    : waitingOldest
      ? sql`AND (GREATEST(c.handoff_at, c.handoff_released_at), c.id) > (SELECT GREATEST(handoff_at, handoff_released_at), id FROM conversations WHERE tenant_id = ${tenantId} AND id = ${before})`
      : sql`AND (c.updated_at, c.id) < (SELECT updated_at, id FROM conversations WHERE id = ${before})`;
  const rows = await sql<(ConversationRow & { message_count: string })[]>`
    SELECT c.*, (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count, ${waitExpiry(sql, "c")}
    FROM conversations c
    WHERE c.tenant_id = ${tenantId}
      ${page}
      ${h === "any" ? sql`AND c.handoff_at IS NOT NULL` : sql``}
      ${h === "waiting" ? sql`AND c.handoff_at IS NOT NULL AND c.handoff_resolved_at IS NULL AND c.mode = 'assistant'` : sql``}
      ${h === "active" ? sql`AND c.mode = 'human'` : sql``}
      ${h === "resolved" ? sql`AND c.handoff_resolved_at IS NOT NULL AND c.mode = 'assistant'` : sql``}
      ${filter.assigneeId ? sql`AND (c.assignee_id = ${filter.assigneeId} OR (c.assignee_key_id = ${filter.assigneeId} AND c.assignee_key_at = c.assigned_at))` : sql``}
    ${waitingOldest ? sql`ORDER BY GREATEST(c.handoff_at, c.handoff_released_at), c.id` : sql`ORDER BY c.updated_at DESC, c.id DESC`}
    LIMIT ${limit}`;
  return rows.map(toAdminConversation);
}

export async function adminGetConversation(sql: Tx, tenantId: string, id: string): Promise<ConversationRow | null> {
  const rows = await sql<ConversationRow[]>`SELECT *, ${waitExpiry(sql)} FROM conversations WHERE tenant_id = ${tenantId} AND id = ${id}`;
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Knowledge sources and documents
// ---------------------------------------------------------------------------

/** A source's documents; a feed's items that can show (never documents). The source is `s` in the query. */
export const documentCount = (sql: Tx) => sql`CASE WHEN s.type = 'suggestions'
  THEN (SELECT count(*) FROM suggestion_items i WHERE i.source_id = s.id AND NOT i.hidden AND i.seen_at > now() - interval '7 days')
  ELSE (SELECT count(*) FROM documents d WHERE d.source_id = s.id) END`;

/** A `suggestions` source's settings as stored. */
export type StoredFeedSettings = Omit<SuggestionFeedSettings, "headersUnreadable">;

export async function listSources(sql: Tx, tenantId: string): Promise<SourceRow[]> {
  return sql<SourceRow[]>`
    SELECT s.*, ${documentCount(sql)} AS document_count
    FROM knowledge_sources s WHERE s.tenant_id = ${tenantId} ORDER BY s.created_at`;
}

export async function getSource(sql: Tx, tenantId: string, id: string): Promise<SourceRow | null> {
  const rows = await sql<SourceRow[]>`
    SELECT s.*, ${documentCount(sql)} AS document_count
    FROM knowledge_sources s WHERE s.tenant_id = ${tenantId} AND s.id = ${id}`;
  return rows[0] ?? null;
}

/** Sources filled by uploads or API pushes (or the console), never crawled. */
export const isPushedSource = (type: SourceRow["type"]): boolean => type === "manual" || type === "answers";

export async function createSource(
  sql: Tx,
  tenantId: string,
  input: {
    name: string;
    type: SourceRow["type"];
    description?: string | null;
    url: string | null;
    access: string[];
    maxPages: number;
    syncIntervalHours?: number | null;
    /** api and suggestions sources: settings to store, and the headers already encrypted. */
    config?: ApiSourceSettings | StoredFeedSettings | null;
    secretHeadersEnc?: string | null;
  },
): Promise<SourceRow> {
  const id = newId("src");
  const api = readsWithHeaders(input.type);
  const rows = await sql<SourceRow[]>`
    INSERT INTO knowledge_sources (id, tenant_id, name, type, description, url, access, max_pages, sync_interval_hours, config, secret_headers_enc)
    VALUES (${id}, ${tenantId}, ${input.name}, ${input.type}, ${input.description || null}, ${input.url}, ${input.access}, ${input.maxPages},
            ${isPushedSource(input.type) ? null : (input.syncIntervalHours ?? null)},
            ${api && input.config ? sql.json(input.config as never) : null}, ${api ? (input.secretHeadersEnc ?? null) : null})
    RETURNING *, 0 AS document_count`;
  return rows[0]!;
}

/** In the caller's transaction, or a new one. */
export async function updateSource(
  sql: Tx,
  tenantId: string,
  id: string,
  p: {
    name?: string;
    /** null or "" removes it; undefined keeps it. */
    description?: string | null;
    url?: string;
    access?: string[];
    maxPages?: number;
    syncIntervalHours?: number | null;
    /** api and suggestions sources: new settings; `secretHeadersEnc` undefined keeps the stored headers. */
    config?: ApiSourceSettings | StoredFeedSettings;
    secretHeadersEnc?: string | null;
  },
): Promise<SourceRow | null> {
  return inTransaction(sql, async (tx) => {
    // Lock the row first: what is read below is written back (a secret rotation may be rewriting it).
    await tx`SELECT 1 FROM knowledge_sources WHERE tenant_id = ${tenantId} AND id = ${id} FOR UPDATE`;
    const c = await getSource(tx, tenantId, id);
    if (!c) return null;
    const access = p.access ?? c.access;
    const api = readsWithHeaders(c.type);
    // Stored headers (API keys) never follow the source to another origin: a new origin needs new headers.
    const movesAway = api && p.url !== undefined && p.secretHeadersEnc === undefined && !!c.url && originOf(p.url) !== originOf(c.url);
    const kept: ApiSourceSettings | StoredFeedSettings | null = api ? (p.config ?? c.config) : null;
    const config = kept && movesAway ? { ...kept, headerNames: [] } : kept;
    const secretHeaders = api ? (p.secretHeadersEnc !== undefined ? p.secretHeadersEnc : movesAway ? null : c.secret_headers_enc) : null;
    await tx`
      UPDATE knowledge_sources SET name = ${p.name ?? c.name}, description = ${p.description !== undefined ? p.description || null : c.description},
        url = ${isPushedSource(c.type) ? null : (p.url ?? c.url)},
        access = ${access}, max_pages = ${p.maxPages ?? c.max_pages},
        sync_interval_hours = ${isPushedSource(c.type) ? null : p.syncIntervalHours !== undefined ? p.syncIntervalHours : c.sync_interval_hours},
        config = ${config ? tx.json(config as never) : null}, secret_headers_enc = ${secretHeaders},
        updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${id}`;
    if (p.access) await tx`UPDATE chunks SET access = ${access} WHERE tenant_id = ${tenantId} AND source_id = ${id}`;
    // The old description's vector goes with it (the new one is embedded after saving).
    if (p.description !== undefined && (p.description || null) !== c.description) await tx`DELETE FROM source_description_embeddings WHERE source_id = ${id}`;
    return getSource(tx, tenantId, id);
  });
}

/** scheme://host:port of a URL, or null. */
export function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Crawled sources whose sync interval has elapsed and that are not already queued. */
export async function dueSources(sql: Sql, limit = 50): Promise<{ id: string; tenant_id: string }[]> {
  return sql<{ id: string; tenant_id: string }[]>`
    SELECT id, tenant_id FROM knowledge_sources
    WHERE type NOT IN ('manual', 'answers') AND sync_interval_hours IS NOT NULL AND status NOT IN ('queued', 'running')
      AND tenant_id IN (SELECT id FROM tenants WHERE status = 'active')
      -- updated_at moves with every status change, so it marks the last attempt (successful or not).
      AND updated_at < now() - make_interval(hours => sync_interval_hours)
    ORDER BY updated_at
    LIMIT ${limit}`;
}

/** Deletes it and takes it off the assistants that use it (a new version of each, by `by`). */
export async function deleteSource(sql: Tx, tenantId: string, id: string, by: string | null = null): Promise<boolean> {
  return inTransaction(sql, async (tx) => {
    const [gone] = await tx<{ name: string }[]>`DELETE FROM knowledge_sources WHERE tenant_id = ${tenantId} AND id = ${id} RETURNING name`;
    if (gone) await detachFromAssistants(tx, tenantId, "source_ids", id, { by, note: `Removed with the deleted source "${gone.name}"` });
    if (gone) await detachFeed(tx, tenantId, id, { by, note: `Removed with the deleted source "${gone.name}"` });
    return !!gone;
  });
}

/**
 * Queues a sync of a crawled source: marks it queued and adds its `ingest_source` job, in one statement, unless
 * a sync of it is queued or running already (then false: two requests at once queue one sync). `exclusive`:
 * not while a job of an earlier sync of it waits either (a failed attempt waiting to be tried again).
 */
export async function queueSourceSync(sql: Tx, tenantId: string, id: string, payload: Record<string, unknown> = {}, exclusive = false): Promise<boolean> {
  const rows = await sql`
    WITH queued AS (
      UPDATE knowledge_sources SET status = 'queued', last_error = NULL, updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${id} AND status NOT IN ('queued', 'running')
        AND NOT (${exclusive} AND EXISTS (
          SELECT 1 FROM jobs
          WHERE tenant_id = ${tenantId} AND type = 'ingest_source' AND status IN ('queued', 'running') AND payload->>'sourceId' = ${id}))
      RETURNING tenant_id)
    INSERT INTO jobs (id, tenant_id, type, payload)
    SELECT ${newId("job")}, tenant_id, 'ingest_source', ${sql.json({ ...payload, sourceId: id } as never)} FROM queued
    RETURNING id`;
  return rows.length > 0;
}

export async function setSourceStatus(
  sql: Tx,
  tenantId: string,
  id: string,
  status: SourceRow["status"],
  error: string | null = null,
): Promise<void> {
  await sql`
    UPDATE knowledge_sources SET status = ${status}, last_error = ${error}, updated_at = now(),
      last_ingested_at = CASE WHEN ${status} = 'succeeded' THEN now() ELSE last_ingested_at END,
      -- Kept through retries until a good read; one older than the last good read (left by an older version) restarts.
      failing_since = CASE
        WHEN ${status} = 'succeeded' THEN NULL
        WHEN ${status} = 'failed' THEN CASE WHEN failing_since > coalesce(last_ingested_at, '-infinity') THEN failing_since ELSE now() END
        ELSE failing_since END
    WHERE tenant_id = ${tenantId} AND id = ${id}`;
}

export async function listDocuments(
  sql: Tx,
  tenantId: string,
  sourceId: string,
  limit: number,
  offset: number,
  externalId?: string,
): Promise<KnowledgeDocument[]> {
  const rows = await sql<
    { id: string; source_id: string; external_id: string; title: string; url: string | null; chunk_count: string; updated_at: Date }[]
  >`
    SELECT d.id, d.source_id, d.external_id, d.title, d.url, d.updated_at,
           (SELECT count(*) FROM chunks c WHERE c.document_id = d.id) AS chunk_count
    FROM documents d WHERE d.tenant_id = ${tenantId} AND d.source_id = ${sourceId}
      ${externalId !== undefined ? sql`AND d.external_id = ${externalId}` : sql``}
    ORDER BY d.title LIMIT ${limit} OFFSET ${offset}`;
  return rows.map((r) => ({
    id: r.id,
    sourceId: r.source_id,
    externalId: r.external_id,
    title: r.title,
    url: r.url,
    chunkCount: Number(r.chunk_count),
    updatedAt: iso(r.updated_at),
  }));
}

export async function deleteDocument(sql: Tx, tenantId: string, sourceId: string, id: string): Promise<boolean> {
  const rows = await sql`DELETE FROM documents WHERE tenant_id = ${tenantId} AND source_id = ${sourceId} AND id = ${id} RETURNING id`;
  return rows.length > 0;
}

export async function deleteDocumentByExternalId(sql: Tx, tenantId: string, sourceId: string, externalId: string): Promise<boolean> {
  const rows = await sql`
    DELETE FROM documents WHERE tenant_id = ${tenantId} AND source_id = ${sourceId} AND external_id = ${externalId} RETURNING id`;
  return rows.length > 0;
}
