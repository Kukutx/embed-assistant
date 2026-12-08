/**
 * Asking a question and writing to the person handling a conversation, as functions that the widget's routes
 * (http/routes/chat.ts) and the channels (channels/) both call: limits, the daily budget, one answer at a time,
 * the stored message and the run, then the executor.
 */
import { ErrorCode, type ClientToolDef, type PageContext } from "@embed-assistant/protocol";
import { getAssistant, insertMessage, toMessage, touchConversation, type AssistantRow, type ConversationRow, type MessageRow, type RunRow, type WidgetRow } from "../db/store.js";
import type { Services } from "../http/env.js";
import { claimAttachments } from "../attachments/attachments.js";
import { ApiError, conflictBecause, notFound } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { metrics } from "../lib/metrics.js";
import { redactPii } from "../lib/pii.js";
import { budgetUsedUp as usedUp } from "../lib/rateLimit.js";
import { emitWebhook } from "../webhooks/webhooks.js";
import type { RefusedRun, RunSubject } from "./executor.js";

type Tx = import("postgres").TransactionSql<{}>;

/**
 * Why a new run was refused: 503 while the server restarts, else 429 `busy` (the server is at
 * capacity, not the visitor's fault: they may have sent a single message).
 */
export function refusedRun(reason: RefusedRun): ApiError {
  metrics.rejected.inc({ reason: `run_${reason}` });
  if (reason === "draining") return new ApiError(ErrorCode.ModelUnavailable, "the server is restarting; try again in a moment", undefined, 2);
  if (reason === "ip") return new ApiError(ErrorCode.Busy, "too many answers in progress from this network; try again shortly", undefined, 10);
  return new ApiError(ErrorCode.Busy, "the assistant is busy; try again shortly", undefined, 10);
}

/** A conversation's title from its first question. */
export function titleFrom(content: string): string {
  const oneLine = content.replace(/\s+/g, " ").trim();
  return oneLine.length > 80 ? `${oneLine.slice(0, 79)}…` : oneLine;
}

export interface AskInput {
  widget: WidgetRow;
  conv: ConversationRow;
  content: string;
  attachmentIds?: string[] | undefined;
  idempotencyKey?: string | undefined;
  context?: PageContext | undefined;
  clientTools?: ClientToolDef[] | undefined;
  subject: RunSubject;
  access: string[];
  locale: string | null;
  /** Limit keys: the asker's own (`<widget>:<subject>`) and their address's (the client IP; a channel's sender). */
  limits: { subject: string; address: string };
  requestId?: string | undefined;
  /** The asker shows text only (a channel): actions that ask for a confirmation are declined at once. */
  textOnly?: boolean | undefined;
  /** Runs in the transaction that stores the question and its run (a channel marks its incoming messages asked there). */
  inTx?: ((tx: Tx, stored: { run: RunRow; userMessage: MessageRow }) => Promise<void>) | undefined;
}

export type AskResult = { replay: RunRow } | { run: RunRow; userMessage: MessageRow; assistant: AssistantRow };

/** Widgets already reported today as answering in the extractive mode (UTC day), so the warning is logged once a day. */
const budgetWarned = new Map<string, string>();

/** Whether the widget used up its daily token budget (then the run answers in extractive mode). */
async function budgetUsedUp(s: Services, tenantId: string, widgetId: string, widgetBudget: number | null): Promise<boolean> {
  const over = await usedUp(s.sql, s.cfg.DEFAULT_DAILY_TOKEN_BUDGET, { tenantId, widgetId, budget: widgetBudget });
  if (!over) return false;
  const { used, budget } = over;
  metrics.budgetFallbacks.inc();
  const day = new Date().toISOString().slice(0, 10);
  if (budgetWarned.get(widgetId) !== day) {
    for (const [w, d] of budgetWarned) if (d !== day) budgetWarned.delete(w);
    budgetWarned.set(widgetId, day);
    s.log.warn({ tenantId, widgetId, used, budget }, "daily token budget used up; answering in extractive mode until the next UTC day");
  }
  return true;
}

/** Images are accepted when the widget allows attachments and the assistant's model can see them. */
export const imagesOn = (s: Services, widget: { tenant_id: string; features: { attachments?: boolean } }, modelAlias: string) =>
  widget.features.attachments === true && s.models.forTenant(widget.tenant_id).supportsVision(modelAlias);

/**
 * Store a question and start its answer. Throws the API's errors: 503 while the server stops, 429 when a limit is
 * reached or the server is busy, 409 `human_mode` or `run_active`. With an idempotency key used before, returns that run.
 */
export async function startAnswer(s: Services, p: AskInput): Promise<AskResult> {
  const { sql } = s;
  const { widget, conv } = p;
  if (!s.executor.accepting) throw refusedRun("draining");

  await s.limiter.hit(`run:sub:${p.limits.subject}`, s.cfg.RATE_LIMIT_RUNS_PER_MINUTE, 60);
  await s.limiter.hit(`run:ip:${p.limits.address}`, s.cfg.RATE_LIMIT_RUNS_PER_HOUR_IP, 3600);
  // Past the daily token budget, answers come from the extractive mode, which uses no tokens.
  const extractiveOnly = await budgetUsedUp(s, widget.tenant_id, widget.id, widget.daily_token_budget);

  const assistant = await getAssistant(sql, widget.tenant_id, widget.assistant_id);
  if (!assistant) throw notFound("assistant");
  if (p.attachmentIds?.length && widget.features.attachments !== true) {
    throw new ApiError(ErrorCode.FilesUnavailable, "attachments are not enabled for this assistant");
  }
  const context = p.context;

  const ticket = s.executor.reserve(p.limits.address);
  if (typeof ticket === "string") throw refusedRun(ticket);
  const created = await sql
    .begin(async (tx) => {
      // Serialise run creation per conversation (one active run at a time).
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${conv.id}, 0))`;
      if (p.idempotencyKey) {
        const again = await tx<RunRow[]>`SELECT * FROM runs WHERE conversation_id = ${conv.id} AND idempotency_key = ${p.idempotencyKey}`;
        if (again[0]) return { replay: again[0] };
      }
      const [mode] = await tx<{ mode: string }[]>`SELECT mode FROM conversations WHERE id = ${conv.id}`;
      if (mode?.mode === "human") throw conflictBecause("a person is handling this conversation", "human_mode", { mode: "human" });
      // A run whose answer is complete only adds suggestions now: it does not hold the conversation.
      const active = await tx`
        SELECT 1 FROM runs r WHERE r.conversation_id = ${conv.id} AND r.status IN ('queued', 'running')
          AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = r.assistant_message_id AND m.status = 'complete') LIMIT 1`;
      if (active.length) {
        throw conflictBecause("an answer is already being generated in this conversation", "run_active");
      }
      const userMessage = await insertMessage(tx, {
        tenantId: conv.tenant_id,
        conversationId: conv.id,
        role: "user",
        content: assistant.redact_pii ? redactPii(p.content) : p.content,
        status: "complete",
      });
      if (p.attachmentIds?.length) {
        userMessage.attachments = await claimAttachments(tx, { tenantId: conv.tenant_id, conversationId: conv.id, messageId: userMessage.id, ids: p.attachmentIds });
        // The model may have changed since the upload: never send images it cannot see.
        if (userMessage.attachments.some((a) => a.mediaType.startsWith("image/")) && !imagesOn(s, widget, assistant.model_alias)) {
          throw new ApiError(ErrorCode.FilesUnavailable, "this assistant cannot read images");
        }
      }
      const runRows = await tx<RunRow[]>`
        INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias,
                          assistant_version, idempotency_key, context)
        VALUES (${newId("run")}, ${conv.tenant_id}, ${conv.id}, ${widget.id}, ${userMessage.id}, 'queued',
                ${assistant.model_alias}, ${assistant.version}, ${p.idempotencyKey ?? null},
                ${context ? tx.json(context as never) : null})
        RETURNING *`;
      await touchConversation(tx, conv.tenant_id, conv.id, titleFrom(userMessage.content));
      const stored = { run: runRows[0]!, userMessage };
      await p.inTx?.(tx, stored);
      return stored;
    })
    .catch((err: unknown) => {
      ticket.release();
      throw err;
    });

  if ("replay" in created) {
    ticket.release();
    return { replay: created.replay! };
  }

  s.executor.start(
    {
      runId: created.run.id,
      tenantId: conv.tenant_id,
      widgetId: widget.id,
      conversationId: conv.id,
      userMessage: created.userMessage,
      assistant,
      access: p.access,
      subject: p.subject,
      context,
      clientTools: p.clientTools,
      locale: p.locale,
      extractiveOnly,
      requestId: p.requestId,
      textOnly: p.textOnly,
    },
    ticket,
  );
  return { run: created.run, userMessage: created.userMessage, assistant };
}

/**
 * Store a message from the visitor to the person handling the conversation (no AI answer), tell the conversation's
 * followers and the `message.received` webhook. The caller checks the mode and its own limits.
 */
export async function postVisitorMessage(
  s: Services,
  p: { conv: ConversationRow; content: string; subject: Pick<RunSubject, "id" | "kind" | "name">; inTx?: ((tx: Tx, message: MessageRow) => Promise<void>) | undefined },
): Promise<MessageRow> {
  const { sql } = s;
  const { conv } = p;
  const assistant = await getAssistant(sql, conv.tenant_id, conv.assistant_id);
  const msg = await sql.begin(async (tx) => {
    const m = await insertMessage(tx, {
      tenantId: conv.tenant_id,
      conversationId: conv.id,
      role: "user",
      content: assistant?.redact_pii ? redactPii(p.content) : p.content,
      status: "complete",
    });
    await touchConversation(tx, conv.tenant_id, conv.id, titleFrom(m.content));
    await p.inTx?.(tx, m);
    return m;
  });
  const message = toMessage(msg);
  await s.bus.appendConversation(conv.id, "message.created", { message });
  void emitWebhook(sql, conv.tenant_id, "message.received", {
    conversationId: conv.id,
    message,
    assignee: conv.assignee_name ? { id: conv.assignee_id, name: conv.assignee_name } : null,
    subject: { id: p.subject.id, kind: p.subject.kind, name: p.subject.name },
  }).catch((err) => s.log.warn({ err }, "webhook enqueue failed"));
  return msg;
}
