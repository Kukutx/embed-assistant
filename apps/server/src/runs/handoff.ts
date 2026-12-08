import type { HandoffResult, PageContext } from "@embed-assistant/protocol";
import type { Logger } from "pino";
import type { Actor } from "../auth/permissions.js";
import type { Sql } from "../db/pool.js";
import { getAssistant, widgetPausedNow, type AssistantRow, type ConversationRow } from "../db/store.js";
import type { ModelRegistry } from "../models/registry.js";
import { emitWebhook } from "../webhooks/webhooks.js";
import { auxAlias, helperModels, summarizeForHandoff } from "./assist.js";
import { forModel, visitorTurns } from "./visitorText.js";
import { handoffMessage, messages as texts, ownVersion, visitorLanguage, type VisitorLanguage } from "../i18n/messages.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

export interface HandoffParams {
  tenantId: string;
  conversationId: string;
  assistant: AssistantRow;
  reason: string | null;
  /** Who asked: the visitor (button) or the assistant (tool call). */
  trigger: "visitor" | "assistant";
  subject: { id: string; kind: "anonymous" | "user"; name: string | null; email?: string | null };
  context?: PageContext | null | undefined;
  /** The visitor's language when the caller knows it (a run); else read from the visitor's messages and these locales. */
  language?: VisitorLanguage | undefined;
  locales?: (string | null | undefined)[] | undefined;
}

/** While a request is open, the team is notified again only this long after the last notification. */
const RENOTIFY_AFTER = "10 minutes";

type Requested = { handoff_at: Date; handoff_reason: string | null; widget_id: string; title: string | null };

/**
 * Mark the conversation as handed off and notify the team through the
 * `handoff.requested` webhook (with transcript and an AI summary), so any
 * helpdesk, inbox or chat tool can take over. Vendor-neutral by design.
 *
 * A new request (the first, or one after the last was resolved) waits from now and always notifies
 * the team. After a hand-back, asking again keeps the hand-back time and the first reason (the
 * visitor keeps their place in the queue) and always notifies the team. While a request is open,
 * asking again keeps its time and reason and only reminds the team, at most every RENOTIFY_AFTER.
 * Taken over by a person: nothing changes.
 */
export async function requestHandoff(deps: { sql: Sql; models: ModelRegistry; log: Logger }, p: HandoffParams): Promise<HandoffResult> {
  const { sql } = deps;
  const language = p.language ?? (await conversationLanguage(sql, p.tenantId, p.conversationId, [p.context?.locale, ...(p.locales ?? [])]));
  // Decided on the locked row: two requests at once notify the team once.
  const state = await sql.begin(async (tx) => {
    const [conv] = await tx<(Omit<Requested, "handoff_at"> & { handoff_at: Date | null; taken: boolean; fresh: boolean; released: boolean; due: boolean | null })[]>`
      SELECT handoff_at, handoff_reason, widget_id, title, mode = 'human' AS taken,
        (handoff_at IS NULL OR handoff_resolved_at IS NOT NULL) AS fresh,
        COALESCE(handoff_released_at >= handoff_at, false) AS released,
        GREATEST(handoff_notified_at, handoff_at) < now() - ${RENOTIFY_AFTER}::interval AS due
      FROM conversations WHERE tenant_id = ${p.tenantId} AND id = ${p.conversationId} FOR UPDATE`;
    if (!conv) return null;
    if (conv.taken) return { at: conv.handoff_at, notify: null };
    let row: Requested | undefined;
    if (conv.fresh) {
      [row] = await tx<Requested[]>`
        UPDATE conversations SET handoff_at = now(), handoff_reason = ${p.reason}, handoff_resolved_at = NULL, handoff_released_at = NULL,
          handoff_notified_at = now()
        WHERE tenant_id = ${p.tenantId} AND id = ${p.conversationId}
        RETURNING handoff_at, handoff_reason, widget_id, title`;
    } else if (conv.released) {
      // Back in the queue from the hand-back time, as the inbox shows it.
      [row] = await tx<Requested[]>`
        UPDATE conversations SET handoff_at = handoff_released_at, handoff_released_at = NULL, handoff_notified_at = now()
        WHERE tenant_id = ${p.tenantId} AND id = ${p.conversationId}
        RETURNING handoff_at, handoff_reason, widget_id, title`;
    } else if (conv.due) {
      [row] = await tx<Requested[]>`
        UPDATE conversations SET handoff_notified_at = now()
        WHERE tenant_id = ${p.tenantId} AND id = ${p.conversationId}
        RETURNING handoff_at, handoff_reason, widget_id, title`;
    }
    // A row was written only when the team is to be notified.
    return { at: (row ?? conv).handoff_at, notify: row ?? null };
  });
  const result = (at: Date | null | undefined): HandoffResult => ({
    message: handoffMessage(p.assistant, language),
    url: p.assistant.handoff.url,
    requestedAt: (at ?? new Date()).toISOString(),
  });
  const open = state?.notify;
  if (!open) return result(state?.at);

  const messages = await sql<{ id: string; role: string; content: string; author_name: string | null; citations: { title: string; url: string | null }[]; created_at: Date }[]>`
    SELECT id, role, content, author_name, citations, created_at FROM messages
    WHERE tenant_id = ${p.tenantId} AND conversation_id = ${p.conversationId} AND status = 'complete'
    ORDER BY created_at DESC, id DESC LIMIT 100`;
  messages.reverse();
  const transcript = messages.map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    sources: m.citations.map((c) => ({ title: c.title, url: c.url })),
    createdAt: m.created_at.toISOString(),
  }));
  // A paused widget sends nothing to a model: the team gets the request and the transcript, without a summary
  // (also when it is paused while the summary is written: no other model is tried after a failure).
  const paused = () => widgetPausedNow(sql, p.tenantId, open.widget_id);
  const models = deps.models.forTenant(p.tenantId);
  const aux = auxAlias(models, p.assistant.model_alias);
  const summary = (await paused()) ? null : await summarizeForHandoff(helperModels(models, p.assistant.model_alias, aux), {
    alias: aux,
    // The team's replies are masked like the visitor's messages.
    transcript: visitorTurns(p.assistant, messages.map((m) => ({ role: m.role, content: m.content, author_name: m.author_name }))),
    reason: open.handoff_reason && forModel(p.assistant, open.handoff_reason),
    language: language.language,
    beforeFailover: async () => {
      if (await paused()) throw new Error("widget paused");
    },
  }).catch(() => null);

  await emitWebhook(sql, p.tenantId, "handoff.requested", {
    conversation: { id: p.conversationId, widgetId: open.widget_id, assistantId: p.assistant.id, title: open.title },
    subject: p.subject,
    trigger: p.trigger,
    // The open request's reason and time, also when the team is reminded of it.
    reason: open.handoff_reason,
    summary,
    pageContext: p.context ?? null,
    transcript,
    requestedAt: open.handoff_at.toISOString(),
  }).catch((err) => deps.log.warn({ err }, "handoff webhook enqueue failed"));
  return result(open.handoff_at);
}

/** The language of the visitor's latest messages (the newest that shows one), else of these locales (page, session, widget). */
async function conversationLanguage(sql: Tx, tenantId: string, conversationId: string, locales: (string | null | undefined)[]): Promise<VisitorLanguage> {
  const rows = await sql<{ content: string }[]>`
    SELECT content FROM messages WHERE tenant_id = ${tenantId} AND conversation_id = ${conversationId} AND role = 'user'
    ORDER BY created_at DESC, id DESC LIMIT 3`;
  return visitorLanguage(rows.map((r) => r.content), ...locales);
}

/** A stored conversation's language: the visitor's latest messages, else the page of its latest answer, else the widget's default. */
async function storedConversationLanguage(sql: Tx, conv: Pick<ConversationRow, "tenant_id" | "id" | "widget_id">): Promise<VisitorLanguage> {
  const [where] = await sql<{ locale: string | null; default_locale: string | null }[]>`
    SELECT (SELECT r.context->>'locale' FROM runs r WHERE r.conversation_id = ${conv.id} ORDER BY r.created_at DESC LIMIT 1) AS locale,
      (SELECT default_locale FROM widgets WHERE id = ${conv.widget_id}) AS default_locale`;
  return conversationLanguage(sql, conv.tenant_id, conv.id, [where?.locale, where?.default_locale]);
}

/**
 * The operator's own name for visitors: the one sent with the request, else a console user's name.
 * Never their e-mail address; API keys have none (their label is never shown to visitors).
 */
export function ownName(requested: string | null | undefined, actor: Pick<Actor, "type" | "name">): string | null {
  const own = actor.type === "user" ? actor.name?.trim() : null;
  return requested?.trim() || own || null;
}

/**
 * The name visitors see for a person on the team: their own, else the assistant's team name (its version in the
 * language the visitor writes in, else the main one), else the default in the visitor's language.
 */
export async function operatorName(
  sql: Tx,
  conv: Pick<ConversationRow, "tenant_id" | "id" | "widget_id" | "assistant_id">,
  actor: Pick<Actor, "type" | "name">,
  requested?: string | null,
): Promise<string> {
  const own = ownName(requested, actor);
  if (own) return own;
  const assistant = await getAssistant(sql, conv.tenant_id, conv.assistant_id);
  const visitor = await storedConversationLanguage(sql, conv);
  return (assistant && ownVersion(assistant, "teamName", visitor)) || assistant?.handoff.agentName?.trim() || texts(visitor.language).teamName;
}
