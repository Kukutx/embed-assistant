import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  ATTACHMENT_FILE_MAX_BYTES,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MEDIA_TYPES,
  Attachment,
  Conversation,
  ConversationList,
  CreateConversationRequest,
  CreateRunRequest,
  CreateRunResponse,
  ErrorCode,
  FeedbackRequest,
  HandoffRequest,
  HandoffResult,
  Message,
  MessageList,
  PostMessageRequest,
  PrivacyAckRequest,
  PrivacyAckResult,
  Run,
  ToolResultRequest,
  isTerminalEvent,
  type PageContext,
  type RunEvent,
} from "@m-ai-a/protocol";
import {
  createConversation,
  getAssistant,
  getMessage,
  getOwnedConversation,
  insertMessage,
  listMessages,
  listOwnedConversations,
  setFeedback,
  deleteOwnedConversation,
  toConversation,
  toMessage,
  touchConversation,
  widgetPausedNow,
  type ConversationRow,
  type MessageRow,
  type Owner,
  type RunRow,
} from "../../db/store.js";
import { ApiError, badRequest, conflictBecause, notFound, widgetPaused } from "../../lib/errors.js";
import { newId } from "../../lib/ids.js";
import { metrics } from "../../lib/metrics.js";
import { pageUrlOnly, redactPii } from "../../lib/pii.js";
import { ackGiven, ackNotice, privacyAckOf, privacyAckRequired, requireAckBefore } from "../../lib/privacyAck.js";
import { budgetUsedUp as usedUp } from "../../lib/rateLimit.js";
import { lostRunMessage, pausedRunMessage, type RefusedRun } from "../../runs/executor.js";
import { RunEventInbox } from "../../runs/events.js";
import { requestHandoff } from "../../runs/handoff.js";
import { cancelRequest } from "../../runs/handoffWaits.js";
import {
  claimAttachments,
  cleanName,
  readFileText,
  createAttachment,
  StorageFullError,
  deleteUnsentAttachment,
  getAttachmentData,
  attachmentResponse,
  sniffImage,
} from "../../attachments/attachments.js";
import { emitWebhook } from "../../webhooks/webhooks.js";
import { iso } from "../../lib/time.js";
import { param, route } from "../define.js";
import type { AppEnv, Services } from "../env.js";
import { isOriginAllowed } from "../../auth/origin.js";
import type { WidgetCache } from "../middleware.js";

const Page = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(64).optional(),
});

const EventsQuery = z.object({
  /** Resume after this sequence number (alternative to the Last-Event-ID header). */
  after: z.coerce.number().int().min(0).optional(),
});

const UploadQuery = z.object({ name: z.string().max(500).optional() });

const SSE_KEEPALIVE_MS = 15_000;
const SSE_POLL_MS = 2_000;
const SSE_MAX_MS = 5 * 60_000;
/** How often an open stream re-checks that the visitor may still use the widget (also before sending events). */
export const SSE_ACCESS_CHECK_MS = 30_000;
/** A run that ended this long ago without a final event lost its executor: the stream ends it itself. */
const RUN_ENDED_MS = 10_000;

const owner = (c: Context<AppEnv>): Owner => {
  const s = c.get("session");
  return { tenantId: s.tenantId, widgetId: s.widgetId, subjectId: s.subjectId };
};

/** The page context as stored and sent to the model: the page address without query string or fragment. */
export function cleanContext(ctx: PageContext | undefined): PageContext | undefined {
  if (!ctx?.url) return ctx;
  const { url, ...rest } = ctx;
  const clean = pageUrlOnly(url);
  return clean ? { ...rest, url: clean } : rest;
}

/**
 * Why a new run was refused: 503 while the server restarts, else 429 `busy` (the server is at
 * capacity, not the visitor's fault: they may have sent a single message).
 */
function refusedRun(reason: RefusedRun): ApiError {
  metrics.rejected.inc({ reason: `run_${reason}` });
  if (reason === "draining") return new ApiError(ErrorCode.ModelUnavailable, "the server is restarting; try again in a moment", undefined, 2);
  if (reason === "ip") return new ApiError(ErrorCode.Busy, "too many answers in progress from this network; try again shortly", undefined, 10);
  return new ApiError(ErrorCode.Busy, "the assistant is busy; try again shortly", undefined, 10);
}

const toRun = (r: Pick<RunRow, "id" | "conversation_id" | "status" | "created_at">): Run => ({
  id: r.id,
  conversationId: r.conversation_id,
  status: r.status,
  createdAt: iso(r.created_at),
});

export function chatRoutes(app: Hono<AppEnv>, s: Services, widgets: WidgetCache): void {
  const { sql } = s;

  /**
   * For an open event stream: whether the visitor may still use the widget, checked as sessionAuth does
   * (widget still there, origin still allowed, anonymous visitors still welcome). Before events go out it
   * asks the widget cache (a few seconds old at most); otherwise every SSE_ACCESS_CHECK_MS. When it says
   * no, the stream ends: reconnecting gets the reason (403 sign_in_required, origin_not_allowed...).
   */
  function accessCheck(c: Context<AppEnv>): (events: boolean) => Promise<boolean> {
    const sess = c.get("session");
    const origin = c.req.header("origin");
    let checked = Date.now();
    return async (events) => {
      if (!events && Date.now() - checked < SSE_ACCESS_CHECK_MS) return true;
      checked = Date.now();
      const w = await widgets.get(sess.widgetId);
      if (!w || w.tenant_id !== sess.tenantId || !isOriginAllowed(origin, w.allowed_origins)) return false;
      return !(w.access === "signed-in" && sess.subjectKind === "anonymous");
    };
  }

  /**
   * Open event streams per visitor and per client IP in this process (each one polls the database). Answers and
   * followed conversations are counted apart, so chats left open never take the place of an answer.
   */
  const openStreams = new Map<string, number>();
  function openStream(c: Context<AppEnv>, pool: "run" | "follow"): () => void {
    const sess = c.get("session");
    const run = pool === "run";
    const keys: [string, number][] = [
      [`${pool}:sub:${sess.widgetId}:${sess.subjectId}`, run ? s.cfg.MAX_STREAMS_PER_SUBJECT : s.cfg.MAX_FOLLOW_STREAMS_PER_SUBJECT],
      [`${pool}:ip:${c.get("clientIp")}`, run ? s.cfg.MAX_STREAMS_PER_IP : s.cfg.MAX_FOLLOW_STREAMS_PER_IP],
    ];
    if (keys.some(([k, max]) => (openStreams.get(k) ?? 0) >= max)) {
      metrics.rejected.inc({ reason: run ? "streams" : "follow_streams" });
      throw new ApiError(ErrorCode.RateLimited, "too many open event streams; close another tab or try again shortly", undefined, 5);
    }
    for (const [k] of keys) openStreams.set(k, (openStreams.get(k) ?? 0) + 1);
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      for (const [k] of keys) {
        const n = (openStreams.get(k) ?? 1) - 1;
        if (n > 0) openStreams.set(k, n);
        else openStreams.delete(k);
      }
    };
  }

  const tooLarge = (message: string, limit: number) => new ApiError(ErrorCode.FileTooLarge, message, { limit });

  function storageFull(tenantId: string): ApiError {
    metrics.rejected.inc({ reason: "upload_storage" });
    s.log.warn({ tenantId }, "attachment storage quota reached (UPLOAD_STORAGE_PER_TENANT)");
    return new ApiError(ErrorCode.StorageFull, "attachment storage for this site is full; try again later", undefined, 3600);
  }

  /**
   * The tenant's attachment storage, when capped (UPLOAD_STORAGE_PER_TENANT; 0 = no cap). An early
   * check that saves reading a file; createAttachment checks again under a lock when it stores.
   */
  async function storageQuota(tenantId: string, bytes: number): Promise<void> {
    const cap = s.cfg.UPLOAD_STORAGE_PER_TENANT;
    if (!cap) return;
    const [row] = await sql<{ used: string }[]>`SELECT coalesce(sum(size), 0)::bigint AS used FROM attachments WHERE tenant_id = ${tenantId}`;
    if (Number(row?.used ?? 0) + bytes > cap) throw storageFull(tenantId);
  }

  /** Stores an upload; the tenant's storage cap is checked again in the same transaction. */
  async function storeAttachment(input: Parameters<typeof createAttachment>[1]) {
    try {
      return await createAttachment(sql, input, s.cfg.UPLOAD_STORAGE_PER_TENANT);
    } catch (err) {
      if (err instanceof StorageFullError) throw storageFull(input.tenantId);
      throw err;
    }
  }

  /** A visitor's bytes per day, counted once the upload passed every other check. */
  async function dailyUploadBytes(c: Context<AppEnv>, bytes: number): Promise<void> {
    const sess = c.get("session");
    await s.limiter.consume(`attbytes:sub:${sess.widgetId}:${sess.subjectId}`, bytes, s.cfg.UPLOAD_BYTES_PER_DAY_SUBJECT, 86_400, "daily upload limit reached");
  }

  async function ownedConversationOr404(c: Context<AppEnv>, id: string) {
    const conv = await getOwnedConversation(sql, owner(c), id);
    if (!conv) throw notFound("conversation");
    return conv;
  }

  /**
   * When the widget asks visitors to acknowledge its privacy notice, none of these is stored before the conversation
   * holds it: a question, a request for a person and its reason, a message to that person, an uploaded file (searches
   * and new conversations only where the widget asks for it before them too: requireAckBefore).
   * 428 `privacy_ack_required` with what to show (not a consent; see lib/privacyAck.ts).
   */
  function requireAck(c: Context<AppEnv>, conv: ConversationRow) {
    const widget = c.get("widget");
    const ack = privacyAckOf(widget);
    if (ack && !ackGiven(conv, ack)) throw privacyAckRequired(ackNotice(ack, c.get("session").locale, widget.default_locale));
  }

  /** A run is visible to whoever owns its conversation. */
  async function ownedRunOr404(c: Context<AppEnv>, runId: string): Promise<RunRow> {
    const o = owner(c);
    const rows = await sql<RunRow[]>`
      SELECT r.* FROM runs r JOIN conversations cv ON cv.id = r.conversation_id
      WHERE r.id = ${runId} AND r.tenant_id = ${o.tenantId} AND cv.widget_id = ${o.widgetId}
        AND cv.subject_id = ${o.subjectId}`;
    if (!rows[0]) throw notFound("run");
    return rows[0];
  }

  route(
    app,
    {
      method: "post",
      path: "/v1/conversations",
      tag: "Chat",
      summary: "Create a conversation",
      description:
        "`privacyAckVersion`: the version of the widget's privacy notice the visitor acknowledged, recorded on the new conversation " +
        "as POST /v1/conversations/{id}/privacy-ack records it (another version is not recorded). Where the widget asks for the " +
        "acknowledgement before a conversation starts (`theme.privacyAck.alsoBefore` holds `conversation`), a request without the " +
        "current version gets 428 `privacy_ack_required` and nothing is stored. 403 `widget_paused` while the widget is paused.",
      auth: "session",
      body: CreateConversationRequest,
      response: { status: 201, schema: Conversation },
    },
    async (c, { body }) => {
      const sess = c.get("session");
      // A paused widget starts nothing new. Its cached row may be a few seconds old: a pause there is confirmed on the
      // database (a resume on another instance counts at once); a pause made elsewhere is seen within seconds.
      const widget = c.get("widget");
      if (widget.paused_at && (await widgetPausedNow(sql, widget.tenant_id, widget.id))) throw widgetPaused();
      requireAckBefore(widget, "conversation", body.privacyAckVersion, sess.locale);
      const ack = privacyAckOf(widget);
      const conv = await createConversation(
        sql,
        { ...owner(c), assistantId: c.get("widget").assistant_id, subjectKind: sess.subjectKind },
        body.title ?? null,
        ack && body.privacyAckVersion === ack.version ? ack.version : null,
      );
      void emitWebhook(sql, conv.tenant_id, "conversation.created", {
        conversation: { id: conv.id, widgetId: conv.widget_id, assistantId: conv.assistant_id, createdAt: conv.created_at.toISOString() },
        subject: { id: sess.subjectId, kind: sess.subjectKind, name: sess.subjectName },
      }).catch((err) => s.log.warn({ err }, "webhook enqueue failed"));
      return c.json(toConversation(conv), 201);
    },
  );

  route(
    app,
    {
      method: "get",
      path: "/v1/conversations",
      tag: "Chat",
      summary: "List my conversations (most recent first)",
      auth: "session",
      query: Page,
      response: { status: 200, schema: ConversationList },
    },
    async (c, { query }) => {
      const rows = await listOwnedConversations(sql, owner(c), query.limit + 1, query.cursor ?? null);
      const items = rows.slice(0, query.limit);
      const body: ConversationList = {
        items: items.map(toConversation),
        nextCursor: rows.length > query.limit ? (items.at(-1)?.id ?? null) : null,
      };
      return c.json(body);
    },
  );

  route(
    app,
    {
      method: "get",
      path: "/v1/conversations/{id}",
      tag: "Chat",
      summary: "Get a conversation",
      description:
        "`activeRunId` is the answer being written now, if any: after a reload, follow it with GET /v1/runs/{id}/events " +
        "(the events replay from the start, or resume after `Last-Event-ID`).",
      auth: "session",
      response: { status: 200, schema: Conversation },
    },
    async (c) => {
      const conv = await ownedConversationOr404(c, param(c, "id"));
      const [active] = await sql<{ id: string }[]>`
        SELECT id FROM runs WHERE conversation_id = ${conv.id} AND tenant_id = ${conv.tenant_id} AND status IN ('queued', 'running')
        ORDER BY created_at DESC LIMIT 1`;
      return c.json({ ...toConversation(conv), activeRunId: active?.id ?? null });
    },
  );

  route(
    app,
    {
      method: "delete",
      path: "/v1/conversations/{id}",
      tag: "Chat",
      summary: "Delete a conversation (permanently)",
      auth: "session",
      response: { status: 204, description: "Deleted" },
    },
    async (c) => {
      // Ownership first: someone else's conversation id must not even stop its answer.
      const conv = await ownedConversationOr404(c, param(c, "id"));
      const active = await sql<{ id: string }[]>`
        SELECT id FROM runs WHERE tenant_id = ${conv.tenant_id} AND conversation_id = ${conv.id} AND status IN ('queued', 'running')`;
      for (const r of active) s.executor.cancelLocal(r.id);
      if (!(await deleteOwnedConversation(sql, owner(c), conv.id))) throw notFound("conversation");
      return c.body(null, 204);
    },
  );

  route(
    app,
    {
      method: "get",
      path: "/v1/conversations/{id}/messages",
      tag: "Chat",
      summary: "List messages (oldest first; page backwards with cursor)",
      description: "An answer still being written has `status: streaming` and its `runId`: follow it with GET /v1/runs/{runId}/events.",
      auth: "session",
      query: Page,
      response: { status: 200, schema: MessageList },
    },
    async (c, { query }) => {
      const conv = await ownedConversationOr404(c, param(c, "id"));
      const rows = await listMessages(sql, conv.tenant_id, conv.id, query.limit + 1, query.cursor ?? null);
      // rows are oldest-first; an extra row means there is an older page.
      const hasMore = rows.length > query.limit;
      const items = hasMore ? rows.slice(1) : rows;
      const body: MessageList = { items: items.map(toMessage), nextCursor: hasMore ? (items[0]?.id ?? null) : null };
      return c.json(body);
    },
  );

  /** Images are accepted when the widget allows attachments and the assistant's model can see them. */
  const imagesOn = (widget: { tenant_id: string; features: { attachments?: boolean } }, modelAlias: string) =>
    widget.features.attachments === true && s.models.forTenant(widget.tenant_id).supportsVision(modelAlias);
  /** Files are read as text, so any language model can use them (not the built-in extractive mode). */
  const filesOn = (widget: { tenant_id: string; features: { attachments?: boolean } }, modelAlias: string) =>
    widget.features.attachments === true && s.models.forTenant(widget.tenant_id).hasLanguageModel(modelAlias);

  route(
    app,
    {
      method: "post",
      path: "/v1/conversations/{id}/attachments",
      tag: "Chat",
      summary: "Upload an image or a file to send with the next question",
      description:
        "The request body is the file itself, with an optional `?name=` (the file name, also used to tell text formats apart). " +
        "Images: PNG, JPEG, GIF or WebP, at most 3.75 MiB, when the assistant's model can see images. " +
        "Files: PDF, Word (.docx), plain text, Markdown or CSV, at most 10 MiB; their text is read once on upload and " +
        "the model reads that text (also in later questions of the conversation). Types are detected from the bytes. " +
        "Send the returned id in `attachmentIds` of POST /runs. Uploads not sent within 24 hours are deleted. " +
        "Only when the widget enables attachments. Like a question, it needs the privacy acknowledgement when the widget asks " +
        "for one (428 `privacy_ack_required`, before the file is read or stored).",
      auth: "session",
      query: UploadQuery,
      rawBody: [...ATTACHMENT_MEDIA_TYPES],
      response: { status: 201, schema: Attachment },
    },
    async (c, { query }) => {
      const sess = c.get("session");
      const widget = c.get("widget");
      const conv = await ownedConversationOr404(c, param(c, "id"));
      const assistant = await getAssistant(sql, conv.tenant_id, conv.assistant_id);
      if (!assistant || widget.features.attachments !== true) throw new ApiError(ErrorCode.FilesUnavailable, "attachments are not enabled for this assistant");
      // Before the file is read or stored, or counted against the visitor's allowance.
      requireAck(c, conv);
      await s.limiter.hit(`att:sub:${sess.widgetId}:${sess.subjectId}`, 30, 3600);
      await s.limiter.hit(`att:ip:${c.get("clientIp")}`, s.cfg.UPLOADS_PER_HOUR_IP, 3600);
      const data = new Uint8Array(await c.req.arrayBuffer());
      if (!data.byteLength) throw new ApiError(ErrorCode.FileEmpty, "the file is empty");
      const name = cleanName(query.name);
      const image = sniffImage(data);
      if (image) {
        if (!imagesOn(widget, assistant.model_alias)) throw new ApiError(ErrorCode.FilesUnavailable, "this assistant cannot read images");
        if (data.byteLength > ATTACHMENT_MAX_BYTES) throw tooLarge("image larger than 3.75 MiB", ATTACHMENT_MAX_BYTES);
        await storageQuota(conv.tenant_id, data.byteLength);
        await dailyUploadBytes(c, data.byteLength);
        const att = await storeAttachment({ tenantId: conv.tenant_id, conversationId: conv.id, mediaType: image, name, data });
        return c.json(att, 201);
      }
      if (!filesOn(widget, assistant.model_alias)) throw new ApiError(ErrorCode.FilesUnavailable, "this assistant cannot read files: attach an image (PNG, JPEG, GIF or WebP)");
      if (data.byteLength > ATTACHMENT_FILE_MAX_BYTES) throw tooLarge("file larger than 10 MiB", ATTACHMENT_FILE_MAX_BYTES);
      await storageQuota(conv.tenant_id, data.byteLength);
      // A visitor who leaves (closes the page, cancels the upload) frees their place in the reading queue.
      const file = await readFileText(data, { name, contentType: c.req.header("content-type") ?? "", signal: c.req.raw.signal });
      // Only a file that could be read counts towards the visitor's daily bytes.
      await dailyUploadBytes(c, data.byteLength);
      // With PII masking on, the model and the stored copy only ever see the masked text.
      const text = assistant.redact_pii ? redactPii(file.text) : file.text;
      const att = await storeAttachment({ tenantId: conv.tenant_id, conversationId: conv.id, mediaType: file.mediaType, name: name ?? "file", data, text, truncated: file.truncated });
      return c.json(att, 201);
    },
  );

  route(
    app,
    {
      method: "get",
      path: "/v1/conversations/{id}/attachments/{attachmentId}",
      tag: "Chat",
      summary: "Download an attached image or file",
      auth: "session",
      response: { status: 200, description: "The image (shown inline) or file (downloaded)", contentType: "*/*" },
    },
    async (c) => {
      const conv = await ownedConversationOr404(c, param(c, "id"));
      const a = await getAttachmentData(sql, conv.tenant_id, conv.id, param(c, "attachmentId"));
      if (!a) throw notFound("attachment");
      return attachmentResponse(a, "private, max-age=3600");
    },
  );

  route(
    app,
    {
      method: "delete",
      path: "/v1/conversations/{id}/attachments/{attachmentId}",
      tag: "Chat",
      summary: "Remove an attachment that was not sent yet",
      auth: "session",
      response: { status: 204, description: "Deleted" },
    },
    async (c) => {
      const conv = await ownedConversationOr404(c, param(c, "id"));
      if (!(await deleteUnsentAttachment(sql, conv.tenant_id, conv.id, param(c, "attachmentId")))) throw notFound("attachment");
      return c.body(null, 204);
    },
  );

  route(
    app,
    {
      method: "post",
      path: "/v1/conversations/{id}/runs",
      tag: "Chat",
      summary: "Ask a question (starts a streaming run)",
      description:
        "Stores the user message and starts generating the answer. Follow progress on GET /v1/runs/{id}/events. " +
        "Only one answer may be in progress per conversation (409 `run_active`); once its answer is complete (`message.completed`) " +
        "the next question is accepted, while that run may still add suggestions. Sending the same idempotencyKey again returns the original run. " +
        "When the widget asks visitors to acknowledge its privacy notice, a conversation without that acknowledgement gets 428 " +
        "`privacy_ack_required` (in either mode) with the text and links to show in `details`: acknowledge with POST /v1/conversations/{id}/privacy-ack, then ask again. " +
        "While the widget is paused, 403 `widget_paused` (a conversation a person handles gets 409 `human_mode` as usual).",
      auth: "session",
      body: CreateRunRequest,
      response: { status: 202, schema: CreateRunResponse },
    },
    async (c, { body }) => {
      const sess = c.get("session");
      const widget = c.get("widget");
      const conv = await ownedConversationOr404(c, param(c, "id"));

      if (body.idempotencyKey) {
        const existing = await findIdempotentRun(conv.id, body.idempotencyKey);
        if (existing) return c.json(existing, 202);
      }
      // A paused widget answers nothing: no acknowledgement to ask for first. A cached pause is confirmed on the database
      // (resumed on another instance: taken at once); the question is checked on the database again below.
      if (conv.mode !== "human" && widget.paused_at && (await widgetPausedNow(sql, widget.tenant_id, widget.id))) throw widgetPaused();
      // In either mode, as /messages: the acknowledgement first.
      requireAck(c, conv);
      if (conv.mode === "human") {
        throw conflictBecause("a person is handling this conversation; send messages with POST /v1/conversations/{id}/messages", "human_mode", { mode: "human" });
      }
      if (!s.executor.accepting) throw refusedRun("draining");

      await s.limiter.hit(`run:sub:${sess.widgetId}:${sess.subjectId}`, s.cfg.RATE_LIMIT_RUNS_PER_MINUTE, 60);
      // Past the daily token budget, answers come from the extractive mode, which uses no tokens.
      const extractiveOnly = await budgetUsedUp(widget.tenant_id, widget.id, widget.daily_token_budget);

      const assistant = await getAssistant(sql, widget.tenant_id, widget.assistant_id);
      if (!assistant) throw notFound("assistant");
      if (body.attachmentIds?.length && widget.features.attachments !== true) {
        throw new ApiError(ErrorCode.FilesUnavailable, "attachments are not enabled for this assistant");
      }
      const context = cleanContext(body.context);

      const ticket = s.executor.reserve(c.get("clientIp"));
      if (typeof ticket === "string") throw refusedRun(ticket);
      const created = await sql
        .begin(async (tx) => {
          // Serialise run creation per conversation (one active run at a time).
          await tx`SELECT pg_advisory_xact_lock(hashtextextended(${conv.id}, 0))`;
          if (body.idempotencyKey) {
            const again = await tx<RunRow[]>`SELECT * FROM runs WHERE conversation_id = ${conv.id} AND idempotency_key = ${body.idempotencyKey}`;
            if (again[0]) return { replay: again[0] };
          }
          const [mode] = await tx<{ mode: string }[]>`SELECT mode FROM conversations WHERE id = ${conv.id}`;
          if (mode?.mode === "human") throw conflictBecause("a person is handling this conversation", "human_mode", { mode: "human" });
          // Paused now, whatever the cached widget says. FOR SHARE: a pause (an UPDATE) waits for this question, or
          // this waits for the pause and reads it, so no question is taken once the pause has returned.
          const [now] = await tx<{ paused_at: Date | null }[]>`
            SELECT paused_at FROM widgets WHERE tenant_id = ${conv.tenant_id} AND id = ${widget.id} FOR SHARE`;
          if (!now) throw notFound("widget");
          if (now.paused_at) throw widgetPaused();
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
            content: assistant.redact_pii ? redactPii(body.content) : body.content,
            status: "complete",
          });
          if (body.attachmentIds?.length) {
            userMessage.attachments = await claimAttachments(tx, { tenantId: conv.tenant_id, conversationId: conv.id, messageId: userMessage.id, ids: body.attachmentIds });
            // The model may have changed since the upload: never send images it cannot see.
            if (userMessage.attachments.some((a) => a.mediaType.startsWith("image/")) && !imagesOn(widget, assistant.model_alias)) {
              throw new ApiError(ErrorCode.FilesUnavailable, "this assistant cannot read images");
            }
          }
          const runRows = await tx<RunRow[]>`
            INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias,
                              assistant_version, idempotency_key, context)
            VALUES (${newId("run")}, ${conv.tenant_id}, ${conv.id}, ${widget.id}, ${userMessage.id}, 'queued',
                    ${assistant.model_alias}, ${assistant.version}, ${body.idempotencyKey ?? null},
                    ${context ? tx.json(context as never) : null})
            RETURNING *`;
          await touchConversation(tx, conv.tenant_id, conv.id, titleFrom(userMessage.content));
          // Last, in this transaction: only a question that gets its answer started counts towards the network's
          // hourly allowance (offices and mobile carriers share an IP), not one refused as busy or for another reason.
          await s.limiter.hit(`run:ip:${c.get("clientIp")}`, s.cfg.RATE_LIMIT_RUNS_PER_HOUR_IP, 3600, tx);
          return { run: runRows[0]!, userMessage };
        })
        .catch((err: unknown) => {
          ticket.release();
          throw err;
        });

      if ("replay" in created) {
        ticket.release();
        const replay = await runResponse(created.replay!);
        return c.json(replay, 202);
      }

      s.executor.start(
        {
          runId: created.run.id,
          tenantId: conv.tenant_id,
          widgetId: widget.id,
          conversationId: conv.id,
          userMessage: created.userMessage,
          assistant,
          access: sess.access,
          subject: { id: sess.subjectId, kind: sess.subjectKind, name: sess.subjectName, email: sess.subjectEmail ?? null },
          context,
          clientTools: body.clientTools,
          locale: sess.locale ?? widget.default_locale,
          extractiveOnly,
          requestId: c.get("requestId"),
        },
        ticket,
      );
      const res: CreateRunResponse = { run: toRun(created.run), userMessage: toMessage(created.userMessage) };
      return c.json(res, 202);
    },
  );

  route(
    app,
    {
      method: "post",
      path: "/v1/conversations/{id}/privacy-ack",
      tag: "Chat",
      summary: "Acknowledge the privacy notice",
      description:
        "Records that the visitor read the widget's privacy notice (not a consent) on the conversation, with the server's time of this call: " +
        "a client that keeps an acknowledgement given earlier sends it before the first question of each conversation, so the time is when the " +
        "conversation started with it. A time sent by the client is never used. " +
        "`version` is the one shown (public config `privacyAck.version`, or the 428 `privacy_ack_required`); an older version " +
        "gets 428 again with the current text. A widget that asks for nothing answers `required: false` and records nothing. " +
        "Acknowledging the same version again keeps the first time, unless the widget asks again after some days and they have passed.",
      auth: "session",
      body: PrivacyAckRequest,
      response: { status: 200, schema: PrivacyAckResult },
    },
    async (c, { body }) => {
      const sess = c.get("session");
      const widget = c.get("widget");
      const conv = await ownedConversationOr404(c, param(c, "id"));
      const ack = privacyAckOf(widget);
      if (!ack) return c.json({ required: false, version: null, acknowledgedAt: null } satisfies PrivacyAckResult);
      if (body.version !== ack.version) throw privacyAckRequired(ackNotice(ack, sess.locale, widget.default_locale));
      let at = conv.privacy_ack_at ?? null;
      if (!ackGiven(conv, ack)) {
        // One at a time per conversation: two tabs acknowledging at once keep the first time.
        at = await sql.begin(async (tx) => {
          const [row] = await tx<Pick<ConversationRow, "privacy_ack_at" | "privacy_ack_version">[]>`
            SELECT privacy_ack_at, privacy_ack_version FROM conversations WHERE id = ${conv.id} AND tenant_id = ${conv.tenant_id} FOR UPDATE`;
          if (!row) throw notFound("conversation");
          if (ackGiven(row, ack)) return row.privacy_ack_at!;
          const [set] = await tx<{ privacy_ack_at: Date }[]>`
            UPDATE conversations SET privacy_ack_at = now(), privacy_ack_version = ${ack.version}
            WHERE id = ${conv.id} AND tenant_id = ${conv.tenant_id} RETURNING privacy_ack_at`;
          return set!.privacy_ack_at;
        });
      }
      return c.json({ required: true, version: ack.version, acknowledgedAt: iso(at!) } satisfies PrivacyAckResult);
    },
  );

  async function findIdempotentRun(conversationId: string, key: string): Promise<CreateRunResponse | null> {
    const rows = await sql<RunRow[]>`SELECT * FROM runs WHERE conversation_id = ${conversationId} AND idempotency_key = ${key}`;
    return rows[0] ? runResponse(rows[0]) : null;
  }

  async function runResponse(run: RunRow): Promise<CreateRunResponse> {
    const msg = (await getMessage(sql, run.tenant_id, run.user_message_id)) as MessageRow;
    return { run: toRun(run), userMessage: toMessage(msg) };
  }

  /** Widgets already reported today as answering in the extractive mode (UTC day), so the warning is logged once a day. */
  const budgetWarned = new Map<string, string>();

  /** Whether the widget used up its daily token budget (then the run answers in extractive mode). */
  async function budgetUsedUp(tenantId: string, widgetId: string, widgetBudget: number | null): Promise<boolean> {
    const over = await usedUp(sql, s.cfg.DEFAULT_DAILY_TOKEN_BUDGET, { tenantId, widgetId, budget: widgetBudget });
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

  route(
    app,
    {
      method: "get",
      path: "/v1/runs/{id}",
      tag: "Chat",
      summary: "Get a run",
      auth: "session",
      response: { status: 200, schema: Run },
    },
    async (c) => c.json(toRun(await ownedRunOr404(c, param(c, "id")))),
  );

  route(
    app,
    {
      method: "post",
      path: "/v1/runs/{id}/cancel",
      tag: "Chat",
      summary: "Stop generating",
      auth: "session",
      response: { status: 202, schema: Run },
    },
    async (c) => {
      const run = await ownedRunOr404(c, param(c, "id"));
      if (run.status === "queued" || run.status === "running") {
        // Local executor aborts now; an executor on another instance sees the status on its next heartbeat.
        if (!s.executor.cancelLocal(run.id)) {
          await sql`UPDATE runs SET status = 'cancelled' WHERE id = ${run.id} AND status IN ('queued', 'running')`;
        }
      }
      const fresh = await ownedRunOr404(c, run.id);
      return c.json(toRun(fresh), 202);
    },
  );

  route(
    app,
    {
      method: "get",
      path: "/v1/runs/{id}/events",
      tag: "Chat",
      summary: "Stream run events (Server-Sent Events)",
      description:
        "Each frame has `id: <seq>`, `event: <type>` and `data: <RunEvent JSON>`. Reconnect with the Last-Event-ID " +
        "header (or ?after=<seq>) to resume without gaps. The stream closes after run.completed, run.failed or run.cancelled.",
      auth: "session",
      query: EventsQuery,
      response: { status: 200, description: "text/event-stream of RunEvent", contentType: "text/event-stream" },
    },
    async (c, { query }) => {
      const run = await ownedRunOr404(c, param(c, "id"));
      const header = Number.parseInt(c.req.header("last-event-id") ?? "", 10);
      const after = Number.isFinite(header) && header >= 0 ? header : (query.after ?? 0);
      const close = openStream(c, "run");
      c.header("Cache-Control", "no-store");
      c.header("X-Accel-Buffering", "no");

      return streamSSE(c, async (stream) => {
        // Events arrive with their content (from this instance or in the notification); the
        // table is read to catch up at the start, after a gap or for an event too large to deliver.
        const inbox = new RunEventInbox(after);
        let wake: (() => void) | null = null;
        const unsubscribe = s.bus.subscribe(run.id, (a) => {
          inbox.add(a);
          wake?.();
        });
        let closed = false;
        stream.onAbort(() => {
          closed = true;
          wake?.();
        });
        const started = Date.now();
        let lastWrite = Date.now();
        const allowed = accessCheck(c);
        let refused = false;
        /** Write events in order; true after the final one, or when the visitor may no longer follow them. */
        const write = async (events: RunEvent[]): Promise<boolean> => {
          if (events.length && !(await allowed(true))) return (refused = true);
          for (const e of events) {
            await stream.writeSSE({ id: String(e.seq), event: e.type, data: JSON.stringify(e) });
            inbox.sent(e.seq);
            lastWrite = Date.now();
            if (isTerminalEvent(e.type)) return true;
          }
          return false;
        };
        try {
          // A new stream or a resume (Last-Event-ID) starts from the table.
          inbox.add({ runId: run.id, seq: null, event: null });
          while (!closed && Date.now() - started < SSE_MAX_MS) {
            if (await write(inbox.take())) return;
            if (inbox.needsRead) {
              if (await write(await s.bus.since(run.id, inbox.reading()))) return;
              continue;
            }
            if (!(await allowed(false))) return;
            if (Date.now() - lastWrite >= SSE_KEEPALIVE_MS) {
              await stream.write(": keepalive\n\n");
              lastWrite = Date.now();
            }
            const woke = await new Promise<boolean>((resolve) => {
              const t = setTimeout(() => resolve(false), SSE_POLL_MS);
              wake = () => {
                clearTimeout(t);
                resolve(true);
              };
            });
            wake = null;
            if (woke || closed) continue;
            // Nothing for a while: a notification may have been lost, or the run's executor stopped
            // after the run ended but before its final event, which the widget would wait for forever.
            const state = await s.bus.lastEvent(run.id, RUN_ENDED_MS);
            if (!state) return;
            if (state.seq > inbox.last) inbox.add({ runId: run.id, seq: state.seq, event: null });
            // Resumed after the final event: nothing more will come.
            else if (state.final) return;
            else if (state.abandoned) {
              await write([await endedWithoutFinalEvent(run.id, inbox.last + 1, state.status)]);
              return;
            }
          }
        } finally {
          unsubscribe();
          close();
        }
      });
    },
  );

  /** The final event of a run that ended without one (its executor stopped first); sent, not stored. */
  async function endedWithoutFinalEvent(runId: string, seq: number, status: string): Promise<RunEvent> {
    const ts = new Date().toISOString();
    // The answer was stored as complete before its final event was lost: it did complete.
    if (status === "completed") return { seq, runId, type: "run.completed", data: { usage: null }, ts } as RunEvent;
    const [r] = await sql<{ error_code: string | null; question: string | null; locale: string | null; default_locale: string | null }[]>`
      SELECT r.error_code, (SELECT content FROM messages WHERE id = r.user_message_id) AS question, r.context->>'locale' AS locale,
        (SELECT default_locale FROM widgets WHERE id = r.widget_id) AS default_locale
      FROM runs r WHERE r.id = ${runId}`;
    if (status === "cancelled") {
      // Cut off by a pause of the widget: said as its executor says it, so the widget shows the paused screen.
      const data = r?.error_code === "widget_paused" ? { reason: "widget_paused", message: pausedRunMessage(r.question, r.locale, r.default_locale) } : {};
      return { seq, runId, type: "run.cancelled", data, ts } as RunEvent;
    }
    s.log.warn({ runId, status }, "run ended without a final event; the stream ends it as executor_lost");
    return { seq, runId, type: "run.failed", data: { code: "executor_lost", message: lostRunMessage(r?.question ?? null, r?.locale, r?.default_locale) }, ts } as RunEvent;
  }

  route(
    app,
    {
      method: "post",
      path: "/v1/messages/{id}/feedback",
      tag: "Chat",
      summary: "Rate an answer",
      auth: "session",
      body: FeedbackRequest,
      response: { status: 204, description: "Recorded" },
    },
    async (c, { body }) => {
      if (!c.get("widget").features.feedback) throw badRequest("feedback is disabled for this widget");
      const sess = c.get("session");
      const msg = await getMessage(sql, sess.tenantId, param(c, "id"));
      if (!msg || msg.role !== "assistant") throw notFound("message");
      await ownedConversationOr404(c, msg.conversation_id);
      const assistant = await getAssistant(sql, sess.tenantId, c.get("widget").assistant_id);
      const comment = body.comment ? (assistant?.redact_pii ? redactPii(body.comment) : body.comment) : null;
      await setFeedback(sql, sess.tenantId, msg.id, body.rating, comment);
      void emitWebhook(sql, sess.tenantId, "feedback.submitted", {
        conversationId: msg.conversation_id,
        messageId: msg.id,
        rating: body.rating,
        comment,
        answer: msg.content,
        subject: { id: sess.subjectId, kind: sess.subjectKind, name: sess.subjectName },
      }).catch((err) => s.log.warn({ err }, "webhook enqueue failed"));
      return c.body(null, 204);
    },
  );

  route(
    app,
    {
      method: "post",
      path: "/v1/runs/{id}/tool-results",
      tag: "Chat",
      summary: "Answer a tool.input_required event",
      description:
        "Send the result of a page tool (`output`, optional `isError`) or the visitor's decision on an action " +
        "(`approved`). Each call id can be answered once. While the widget is paused it is still accepted (204): the run then ends with " +
        "run.cancelled (reason `widget_paused`) without performing the action or calling the model again.",
      auth: "session",
      body: ToolResultRequest,
      response: { status: 204, description: "Accepted" },
    },
    async (c, { body }) => {
      const run = await ownedRunOr404(c, param(c, "id"));
      if (run.status !== "running") throw conflictBecause("the run is not waiting for input", "not_waiting");
      // Only call ids the run actually asked for are accepted.
      const asked = await sql`
        SELECT 1 FROM run_events WHERE run_id = ${run.id} AND type = 'tool.input_required' AND data->>'callId' = ${body.callId} LIMIT 1`;
      if (!asked.length) throw notFound("tool call");
      const data = { approved: body.approved ?? null, output: body.output ?? null, isError: body.isError ?? false };
      const rows = await sql`
        INSERT INTO run_inputs (run_id, call_id, data) VALUES (${run.id}, ${body.callId}, ${sql.json(data as never)})
        ON CONFLICT DO NOTHING RETURNING call_id`;
      if (!rows.length) throw conflictBecause("this tool call was already answered", "already_answered");
      return c.body(null, 204);
    },
  );

  route(
    app,
    {
      method: "post",
      path: "/v1/conversations/{id}/handoff",
      tag: "Chat",
      summary: "Ask for a human",
      description:
        "Marks the conversation for human follow-up and notifies the team through the `handoff.requested` webhook " +
        "(transcript and summary included). Returns the message to show the visitor. Asking again while the request is open keeps its time " +
        "(the place in the queue) and reason, and notifies the team again at most every 10 minutes. After a hand-back it keeps the " +
        "hand-back time and the first reason and notifies the team; after a resolve it is a new request. " +
        "Like a question, it needs the privacy acknowledgement when the widget asks for one (428 `privacy_ack_required`). " +
        "While the widget is paused a request is still taken (a person can help), and the webhook's `summary` is null (no model is called). " +
        "1.0.47: `proposalId` accepts the assistant's offer of a person (a message with `handoffProposed`; 400 for any other message): " +
        "the request takes its reason. A new wait (a new request, or back in the queue) ends at `expiresAt` unless a person joins, and " +
        "every open tab gets `conversation.updated`.",
      auth: "session",
      body: HandoffRequest,
      response: { status: 200, schema: HandoffResult },
    },
    async (c, { body }) => {
      const sess = c.get("session");
      const widget = c.get("widget");
      const conv = await ownedConversationOr404(c, param(c, "id"));
      const assistant = await getAssistant(sql, widget.tenant_id, conv.assistant_id);
      if (!assistant?.handoff.enabled) throw badRequest("human handoff is not enabled for this assistant");
      requireAck(c, conv);
      await s.limiter.hit(`handoff:sub:${sess.widgetId}:${sess.subjectId}`, 10, 3600);
      // An offer of the assistant the visitor accepts: asked during an answer, as without a confirmation, with its reason.
      let proposal: { reason: string | null } | null = null;
      if (body.proposalId) {
        const [m] = await sql<{ handoff_proposal: { reason: string | null } | null }[]>`
          SELECT handoff_proposal FROM messages
          WHERE tenant_id = ${conv.tenant_id} AND conversation_id = ${conv.id} AND id = ${body.proposalId} AND role = 'assistant'`;
        if (!m?.handoff_proposal) throw badRequest("proposalId is not an offer of a person in this conversation");
        proposal = m.handoff_proposal;
      }
      const result = await requestHandoff(
        { sql, models: s.models, log: s.log, bus: s.bus },
        {
          tenantId: conv.tenant_id,
          conversationId: conv.id,
          assistant,
          reason: body.reason ? (assistant.redact_pii ? redactPii(body.reason) : body.reason) : (proposal?.reason ?? null),
          trigger: proposal ? "assistant" : "visitor",
          subject: { id: sess.subjectId, kind: sess.subjectKind, name: sess.subjectName, email: sess.subjectEmail ?? null },
          locales: [sess.locale, widget.default_locale],
        },
      );
      return c.json(result);
    },
  );
  route(
    app,
    {
      method: "post",
      path: "/v1/conversations/{id}/handoff/cancel",
      tag: "Chat",
      summary: "Cancel my request for a human",
      description:
        "1.0.47. Ends the open request for a person: the conversation's `handoffEnded` becomes `cancelled`, every open tab gets " +
        "`conversation.updated`, and the team gets the `handoff.cancelled` webhook (the inbox lists it as closed). Without an open " +
        "request (none, already ended, or a person joined) nothing changes. Returns the conversation as it is then.",
      auth: "session",
      response: { status: 200, schema: Conversation },
    },
    async (c) => {
      const conv = await ownedConversationOr404(c, param(c, "id"));
      return c.json(toConversation(await cancelRequest({ sql, bus: s.bus, log: s.log }, conv)));
    },
  );
  route(
    app,
    {
      method: "post",
      path: "/v1/conversations/{id}/messages",
      tag: "Chat",
      summary: "Send a message to the person handling the conversation",
      description:
        "Only in `human` mode (after someone on the team joined). Stores the message without generating an AI answer; " +
        "replies arrive on GET /v1/conversations/{id}/events. In `assistant` mode use POST /runs (this returns 409). " +
        "Like a question, it needs the privacy acknowledgement when the widget asks for one (428 `privacy_ack_required`, in either mode). " +
        "It goes on while the widget is paused.",
      auth: "session",
      body: PostMessageRequest,
      response: { status: 201, schema: Message },
    },
    async (c, { body }) => {
      const sess = c.get("session");
      const conv = await ownedConversationOr404(c, param(c, "id"));
      requireAck(c, conv);
      if (conv.mode !== "human") throw conflictBecause("nobody from the team has joined; ask with POST /v1/conversations/{id}/runs", "assistant_mode", { mode: "assistant" });
      await s.limiter.hit(`msg:sub:${sess.widgetId}:${sess.subjectId}`, 30, 60);
      const assistant = await getAssistant(sql, conv.tenant_id, conv.assistant_id);
      const msg = await sql.begin(async (tx) => {
        const m = await insertMessage(tx, {
          tenantId: conv.tenant_id,
          conversationId: conv.id,
          role: "user",
          content: assistant?.redact_pii ? redactPii(body.content) : body.content,
          status: "complete",
        });
        await touchConversation(tx, conv.tenant_id, conv.id, titleFrom(m.content));
        return m;
      });
      const message = toMessage(msg);
      await s.bus.appendConversation(conv.id, "message.created", { message });
      void emitWebhook(sql, conv.tenant_id, "message.received", {
        conversationId: conv.id,
        message,
        assignee: conv.assignee_name ? { id: conv.assignee_id, name: conv.assignee_name } : null,
        subject: { id: sess.subjectId, kind: sess.subjectKind, name: sess.subjectName },
      }).catch((err) => s.log.warn({ err }, "webhook enqueue failed"));
      return c.json(message, 201);
    },
  );

  route(
    app,
    {
      method: "get",
      path: "/v1/conversations/{id}/events",
      tag: "Chat",
      summary: "Stream conversation events (Server-Sent Events)",
      description:
        "Messages written outside a run (a person on the team, or the visitor in another tab) and conversation changes " +
        "(`conversation.updated`, e.g. when a person joins or hands back to the assistant). Each frame has `id: <event id>`; " +
        "reconnect with Last-Event-ID (or ?after=) to resume. Without either, the stream starts with new events only. " +
        "The server closes the stream after a few minutes; reconnect to continue.",
      auth: "session",
      query: EventsQuery,
      response: { status: 200, description: "text/event-stream of ConversationEvent", contentType: "text/event-stream" },
    },
    async (c, { query }) => {
      const conv = await ownedConversationOr404(c, param(c, "id"));
      const header = Number.parseInt(c.req.header("last-event-id") ?? "", 10);
      let last = Number.isFinite(header) && header >= 0 ? header : (query.after ?? (await s.bus.lastConversationEventId(conv.id)));
      const close = openStream(c, "follow");
      c.header("Cache-Control", "no-store");
      c.header("X-Accel-Buffering", "no");
      return streamSSE(c, async (stream) => {
        let wake: (() => void) | null = null;
        let dirty = false;
        const unsubscribe = s.bus.onConversation(conv.id, () => {
          dirty = true;
          wake?.();
        });
        let closed = false;
        stream.onAbort(() => {
          closed = true;
          wake?.();
        });
        const started = Date.now();
        let lastWrite = Date.now();
        try {
          // Tell the client where it starts, so a reconnect can resume from here.
          await stream.write(`: ready\nid: ${last}\n\n`);
          const allowed = accessCheck(c);
          while (!closed && Date.now() - started < SSE_MAX_MS) {
            dirty = false;
            const events = await s.bus.conversationSince(conv.id, last);
            if (!(await allowed(events.length > 0))) return;
            for (const e of events) {
              await stream.writeSSE({ id: String(e.id), event: e.type, data: JSON.stringify(e) });
              last = e.id;
              lastWrite = Date.now();
            }
            if (Date.now() - lastWrite >= SSE_KEEPALIVE_MS) {
              await stream.write(": keepalive\n\n");
              lastWrite = Date.now();
            }
            if (dirty) continue;
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, SSE_POLL_MS * 2);
              wake = () => {
                clearTimeout(t);
                resolve();
              };
            });
            wake = null;
          }
        } finally {
          unsubscribe();
          close();
        }
      });
    },
  );
}

function titleFrom(content: string): string {
  const oneLine = content.replace(/\s+/g, " ").trim();
  return oneLine.length > 80 ? `${oneLine.slice(0, 79)}…` : oneLine;
}
