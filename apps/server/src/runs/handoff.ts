import type { HandoffResult, PageContext } from "@m-ai-a/protocol";
import type { Logger } from "pino";
import type { Actor } from "../auth/permissions.js";
import type { Sql } from "../db/pool.js";
import { getAssistant, handoffOf, toConversation, waitExpiry, widgetPausedNow, type AssistantRow, type ConversationRow } from "../db/store.js";
import type { ModelRegistry } from "../models/registry.js";
import { emitWebhook } from "../webhooks/webhooks.js";
import { auxAlias, helperModels, summarizeForHandoff } from "./assist.js";
import { forModel, visitorTurns } from "./visitorText.js";
import { handoffShown, messages as texts, ownVersion, visitorLanguage, type VisitorLanguage } from "../i18n/messages.js";
import { endWait, startWait, type ConversationEvents } from "./handoffWaits.js";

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
  /**
   * Only remind the team of the open request, never start one or put one back in the queue (1.0.47: a run of an
   * assistant that asks first, which hands over only a visitor who waits). Without an open request on the locked row
   * nothing changes, and the result is null: the run offers a person instead.
   */
  onlyOpen?: boolean | undefined;
}

type HandoffDeps = { sql: Sql; models: ModelRegistry; log: Logger; bus?: ConversationEvents | undefined };

/** While a request is open, the team is notified again only this long after the last notification. */
const RENOTIFY_AFTER = "10 minutes";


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
 *
 * A new request and one back in the queue wait `handoff.waitMinutes` (1.0.47; see handoffWaits.ts), unless recorded
 * outside the operator hours; an open one keeps its limit. Either starts a wait that every open tab is told of
 * (`conversation.updated`, through `bus`).
 */
export async function requestHandoff(deps: HandoffDeps, p: HandoffParams & { onlyOpen?: false | undefined }): Promise<HandoffResult>;
export async function requestHandoff(deps: HandoffDeps, p: HandoffParams): Promise<HandoffResult | null>;
export async function requestHandoff(deps: HandoffDeps, p: HandoffParams): Promise<HandoffResult | null> {
  const { sql } = deps;
  const language = p.language ?? (await conversationLanguage(sql, p.tenantId, p.conversationId, [p.context?.locale, ...(p.locales ?? [])]));
  // Decided on the locked row: two requests at once notify the team once.
  const state = await sql.begin(async (tx) => {
    const [conv] = await tx<(ConversationRow & { taken: boolean; fresh: boolean; released: boolean; due: boolean | null })[]>`
      SELECT *, mode = 'human' AS taken,
        (handoff_at IS NULL OR handoff_resolved_at IS NOT NULL) AS fresh,
        COALESCE(handoff_released_at >= handoff_at, false) AS released,
        GREATEST(handoff_notified_at, handoff_at) < now() - ${RENOTIFY_AFTER}::interval AS due
      FROM conversations WHERE tenant_id = ${p.tenantId} AND id = ${p.conversationId} FOR UPDATE`;
    if (!conv) return null;
    if (conv.taken) return { at: conv.handoff_at, expires: null, notify: null, waiting: null };
    if (p.onlyOpen && (conv.fresh || conv.released)) return "none" as const;
    // Read after the lock (not with it: that statement sees the wait as it was before a request it waited for).
    const [wait] = await tx<{ handoff_expires_at: Date | null }[]>`SELECT ${waitExpiry(tx)} FROM conversations WHERE id = ${conv.id}`;
    let row: ConversationRow | undefined;
    if (conv.fresh) {
      [row] = await tx<ConversationRow[]>`
        UPDATE conversations SET handoff_at = now(), handoff_reason = ${p.reason}, handoff_resolved_at = NULL, handoff_released_at = NULL,
          handoff_notified_at = now(), handoff_wait_ended_at = NULL, handoff_asked_at = now()
        WHERE tenant_id = ${p.tenantId} AND id = ${p.conversationId}
        RETURNING *`;
    } else if (conv.released) {
      // Back in the queue from the hand-back time, as the inbox shows it; the visitor waits from now (handoff_asked_at).
      [row] = await tx<ConversationRow[]>`
        UPDATE conversations SET handoff_at = handoff_released_at, handoff_released_at = NULL, handoff_notified_at = now(), handoff_wait_ended_at = NULL,
          handoff_asked_at = now()
        WHERE tenant_id = ${p.tenantId} AND id = ${p.conversationId}
        RETURNING *`;
    } else if (conv.due) {
      [row] = await tx<ConversationRow[]>`
        UPDATE conversations SET handoff_notified_at = now()
        WHERE tenant_id = ${p.tenantId} AND id = ${p.conversationId}
        RETURNING *`;
    }
    // A new wait (a new request, or back in the queue): with the limit, unless recorded outside the operator hours.
    let waiting: ConversationRow | null = null;
    let expires = wait?.handoff_expires_at ?? null;
    if (row && (conv.fresh || conv.released)) {
      if (row.handoff_outside_at) {
        expires = null;
        await endWait(tx, row.id);
      } else {
        expires = await startWait(tx, p.tenantId, row.id, handoffOf(p.assistant.handoff).waitMinutes!);
      }
      waiting = { ...row, handoff_expires_at: expires };
    }
    // A row was written only when the team is to be notified.
    return { at: (row ?? conv).handoff_at, expires, notify: row ?? null, waiting };
  });
  if (state === "none") return null;
  // Every open tab (and a reload) shows the wait and its limit.
  if (state?.waiting && deps.bus) {
    await deps.bus
      .appendConversation(state.waiting.id, "conversation.updated", { conversation: toConversation(state.waiting) })
      .catch((err: unknown) => deps.log.warn({ err }, "conversation event not stored"));
  }
  const result = (at: Date | null | undefined): HandoffResult => ({
    ...handoffShown(p.assistant, language),
    url: p.assistant.handoff.url,
    requestedAt: (at ?? new Date()).toISOString(),
    expiresAt: state?.expires ? state.expires.toISOString() : null,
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
    reason: (open.handoff_reason ?? null) && forModel(p.assistant, open.handoff_reason!),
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
    reason: open.handoff_reason ?? null,
    summary,
    pageContext: p.context ?? null,
    transcript,
    requestedAt: open.handoff_at!.toISOString(),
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
