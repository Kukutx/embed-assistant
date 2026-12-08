/**
 * The channel core: knows no provider. It stores what arrives before answering the provider, turns incoming messages
 * into questions (or into messages to the person handling the chat), turns what the conversation stores into outgoing
 * texts, and sends them in order with retries. The rules are the design note's §3 ("Canali oltre il widget").
 *
 * Never lose, rarely repeat: every incoming message and every outgoing text is a row before anything is done with it.
 * One worker per process takes one thread at a time under a lease (so several processes share the work), woken by a
 * signal (a webhook call, a finished answer, a conversation event) and by a sweep every minute for what a signal
 * missed. A crash between sending and writing "sent" can send one text twice; nothing is lost.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { Logger } from "pino";
import { ErrorCode, type Citation } from "@embed-assistant/protocol";
import { createConversation, getAssistant, handoffEnded, insertMessage, toConversation, toMessage, touchConversation, waitingSince, type AssistantRow, type ConversationRow, type WidgetRow } from "../db/store.js";
import type { Services } from "../http/env.js";
import { LANGUAGES, messages, visitorLanguage, type Language } from "../i18n/messages.js";
import { LANGUAGE_FILES } from "../i18n/languages/index.js";
import { publicTextsOf } from "../i18n/versions.js";
import { recordAudit } from "../lib/audit.js";
import { ApiError } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { emitWebhook } from "../webhooks/webhooks.js";
import { postVisitorMessage, startAnswer, titleFrom } from "../runs/ask.js";
import { isTerminalEvent } from "@embed-assistant/protocol";
import type { ChannelAdapter, Choice, Connection, InboundMessage, InboundRequest, SendResult, UnreadKind } from "./adapter.js";
import { adapterOf } from "./adapters/index.js";
import { connectionForCall, noteConnection, resolveConnection, type ConnectionRow } from "./store.js";
import { composeForChannel, plainForMarkup, sourceLines, toChannelText, type Markup, type Part } from "./text.js";
import { DEFAULT_TIMING, retryDelayMs, type ChannelTiming } from "./timing.js";

export interface ThreadRow {
  id: string;
  tenant_id: string;
  widget_id: string;
  address: string;
  display_name: string | null;
  conversation_id: string | null;
  last_in_at: Date | null;
  noticed_conversation_id: string | null;
  told_kinds: string[];
  handoff_open: boolean;
  out_cursor_at: Date | null;
  out_cursor_id: string | null;
  ask_refused_since: Date | null;
  opted_out_at: Date | null;
  lease_token: string | null;
  created_at: Date;
  updated_at: Date;
}

interface InboundRow {
  id: string;
  kind: string;
  text: string | null;
  sent_at: Date;
  state: string;
  created_at: Date;
}

export interface OutboundRow {
  id: string;
  seq: string;
  thread_id: string;
  conversation_id: string | null;
  source: string;
  kind: string;
  text: string;
  choices: Choice[] | null;
  state: "waiting" | "sent" | "failed" | "kept";
  attempts: number;
  next_attempt_at: Date;
  provider_message_id: string | null;
  error: string | null;
  created_at: Date;
  sent_at: Date | null;
}

/** The subject of a thread's conversations: never the address. */
export const subjectOf = (threadId: string) => `channel:${threadId}`;
export const threadOfSubject = (subjectId: string) => (subjectId.startsWith("channel:") ? subjectId.slice("channel:".length) : null);

/** Which line tells the person that a kind of message is not read (one per conversation for each). */
const UNREAD_GROUP: Record<UnreadKind, "audio" | "image" | "file" | "other"> = {
  audio: "audio",
  image: "image",
  video: "image",
  sticker: "image",
  file: "file",
  location: "other",
  contact: "other",
  other: "other",
};

const STOP_WORDS = new Set(LANGUAGES.flatMap((l) => LANGUAGE_FILES[l].messages.channel.stopWords.map((w: string) => w.toLowerCase())));
/** A whole message that asks to receive nothing more ("STOP", "Stop."). */
export const isStopWord = (text: string | null) => !!text && STOP_WORDS.has(text.trim().toLowerCase().replace(/[\s.!?。！？]+$/u, "").trim());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What one pass over a thread works with. */
interface Ctx {
  t: ThreadRow;
  widget: WidgetRow;
  assistant: AssistantRow;
  adapter: ChannelAdapter;
  conn: Connection;
  markup: Markup;
  maxText: number;
  buttons: number;
  windowMs: number | null;
  perSecond: number;
  perChatPerSecond: number | null;
  conv: ConversationRow | null;
}

export class ChannelService {
  timing: ChannelTiming = DEFAULT_TIMING;
  private started = false;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** One timer per thread: the earliest time it must be looked at again. */
  private readonly scheduled = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
  /** Threads being worked on in this process, and those woken meanwhile (worked on again after). */
  private readonly busy = new Set<string>();
  private readonly dirty = new Set<string>();
  private readonly running = new Set<Promise<void>>();
  private readonly watched = new Map<string, () => void>();
  private unsubscribeConversations: (() => void) | null = null;
  /** When each connection and each chat may send next (provider limits; per process). */
  private readonly nextSend = new Map<string, number>();
  private abort = new AbortController();

  constructor(private readonly s: Services) {}

  private get log(): Logger {
    return this.s.log;
  }

  /** Start working: a sweep now and every `sweepMs`, and wake-ups from webhooks, answers and conversation events. */
  start(opts: { timing?: Partial<ChannelTiming> } = {}): void {
    if (this.started) return;
    this.timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.started = true;
    this.abort = new AbortController();
    const offConversations = this.s.bus.onAnyConversation((conversationId) => void this.wakeConversation(conversationId));
    // Answers written, or runs ended, by another instance (or its reaper) wake the thread here too.
    const offRuns = this.s.bus.onAnswerDone((runId) => void this.wakeRun(runId));
    this.unsubscribeConversations = () => {
      offConversations();
      offRuns();
    };
    this.sweepTimer = setInterval(() => void this.sweep().catch((err) => this.log.warn({ err }, "channel sweep failed")), this.timing.sweepMs);
    void this.sweep().catch((err) => this.log.warn({ err }, "channel sweep failed"));
  }

  /** Stop taking work; what is in progress finishes (a send in flight is aborted and tried again later). */
  async stop(graceMs = 5000): Promise<void> {
    if (!this.started) return;
    this.started = false;
    // This run's sends: a start() made meanwhile has its own.
    const abort = this.abort;
    const running = [...this.running];
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const x of this.scheduled.values()) clearTimeout(x.timer);
    this.scheduled.clear();
    this.unsubscribeConversations?.();
    for (const u of this.watched.values()) u();
    this.watched.clear();
    const deadline = Date.now() + graceMs;
    while (running.some((p) => this.running.has(p)) && Date.now() < deadline) await sleep(50);
    abort.abort();
    await Promise.allSettled(running);
  }

  get active(): boolean {
    return this.started;
  }

  /** Work on a thread now (or again after the pass in progress), in this process. */
  wake(threadId: string, afterMs = 0): void {
    if (!this.started) return;
    if (afterMs > 0) {
      const at = Date.now() + afterMs;
      const known = this.scheduled.get(threadId);
      if (known && known.at <= at) return;
      if (known) clearTimeout(known.timer);
      const timer = setTimeout(() => {
        this.scheduled.delete(threadId);
        this.wake(threadId);
      }, Math.min(afterMs, 2 ** 31 - 1));
      this.scheduled.set(threadId, { at, timer });
      return;
    }
    if (this.busy.has(threadId)) {
      this.dirty.add(threadId);
      return;
    }
    const p = this.work(threadId).finally(() => this.running.delete(p));
    this.running.add(p);
  }

  private async wakeRun(runId: string): Promise<void> {
    if (!this.started || this.watched.has(runId)) return;
    const rows = await this.s.sql<{ id: string }[]>`
      SELECT t.id FROM runs r JOIN conversations c ON c.id = r.conversation_id
        JOIN channel_threads t ON c.subject_id LIKE 'channel:%' AND t.id = substring(c.subject_id from 9) AND t.tenant_id = c.tenant_id
      WHERE r.id = ${runId}`.catch(() => []);
    for (const r of rows) this.wake(r.id);
  }

  private async wakeConversation(conversationId: string): Promise<void> {
    if (!this.started) return;
    const rows = await this.s.sql<{ id: string }[]>`SELECT id FROM channel_threads WHERE conversation_id = ${conversationId}`;
    for (const r of rows) this.wake(r.id);
  }

  /**
   * Every thread with something to do: messages waiting either way, a conversation with messages not yet turned into
   * texts (an answer still being written, say), or a handoff open (it may return to the assistant by itself).
   */
  async sweep(): Promise<void> {
    const rows = await this.s.sql<{ id: string }[]>`
      SELECT t.id FROM channel_threads t JOIN channel_connections cc ON cc.widget_id = t.widget_id AND cc.enabled
      WHERE t.handoff_open
        OR EXISTS (SELECT 1 FROM channel_inbound i WHERE i.thread_id = t.id AND i.state = 'waiting')
        OR EXISTS (SELECT 1 FROM channel_outbound o WHERE o.thread_id = t.id AND o.state = 'waiting')
        OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = t.conversation_id
                     AND (t.out_cursor_at IS NULL OR m.created_at > t.out_cursor_at))
        OR EXISTS (SELECT 1 FROM conversations c WHERE c.id = t.conversation_id AND (c.mode = 'human' OR (c.handoff_at IS NOT NULL AND c.handoff_resolved_at IS NULL)))`;
    for (const r of rows) this.wake(r.id);
  }

  /** Wait until no pass is running in this process (tests). */
  async idle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while ((this.running.size || this.dirty.size) && Date.now() < deadline) await sleep(20);
  }

  private async work(threadId: string): Promise<void> {
    this.busy.add(threadId);
    try {
      for (let round = 0; round < 20; round++) {
        this.dirty.delete(threadId);
        const held = await this.pass(threadId);
        // Another process holds the thread: look again shortly (it may finish before seeing what woke us).
        if (!held) {
          this.wake(threadId, 1000);
          break;
        }
        if (!this.dirty.has(threadId)) break;
      }
    } catch (err) {
      this.log.warn({ err, threadId }, "channel thread pass failed");
      this.wake(threadId, 5000);
    } finally {
      this.busy.delete(threadId);
      if (this.dirty.delete(threadId)) this.wake(threadId);
    }
  }

  // ------------------------------------------------------------------ incoming calls

  /**
   * A call from the provider to `/v1/channels/{widgetId}/webhook`: verified, then every message stored (a repeated one
   * is dropped by its id), and only then answered. The work happens afterwards. 404 for an unknown or disabled widget.
   */
  async receive(widgetId: string, req: InboundRequest): Promise<{ status: number; body: string; contentType: string }> {
    const text = (status: number, body: string) => ({ status, body, contentType: "text/plain; charset=utf-8" });
    const found = await connectionForCall(this.s.sql, widgetId);
    const adapter = found ? adapterOf(found.conn.provider) : null;
    if (!found || !adapter || !found.conn.enabled) return text(404, "not found");
    const conn = resolveConnection(adapter, found.conn, { key: this.s.secretsKey, publicBaseUrl: this.s.cfg.PUBLIC_BASE_URL, allowPrivate: this.s.cfg.OUTBOUND_ALLOW_PRIVATE_NETWORKS, log: this.log });
    // Secrets saved under another SECRET_KEY: nothing can be checked. The provider tries again later.
    if (!conn) return text(503, "unavailable");
    if (req.method === "GET") {
      const h = adapter.handshake?.(req, conn);
      return h ? text(h.status, h.body) : text(404, "not found");
    }
    if (!adapter.verify(req, conn)) {
      this.log.warn({ widgetId, provider: adapter.id }, "channel call refused: its signature or token does not match");
      return text(401, "unauthorized");
    }
    const parsed = adapter.parse(req, conn);
    const threads = await this.storeIncoming(found.widget, parsed.messages);
    if (parsed.messages.length) await noteConnection(this.s.sql, widgetId, { in: true });
    for (const id of threads) this.wake(id);
    const r = parsed.response;
    return r ? { status: r.status ?? 200, body: r.body, contentType: r.contentType } : text(200, "ok");
  }

  /** Store incoming messages, each with its thread; returns the threads that got a new message. */
  async storeIncoming(widget: Pick<WidgetRow, "id" | "tenant_id">, msgs: InboundMessage[]): Promise<string[]> {
    const touched = new Set<string>();
    for (const m of msgs) {
      const stored = await this.s.sql.begin(async (tx) => {
        const [t] = await tx<{ id: string }[]>`
          INSERT INTO channel_threads (id, tenant_id, widget_id, address, display_name)
          VALUES (${newId("thr")}, ${widget.tenant_id}, ${widget.id}, ${m.address.slice(0, 200)}, ${m.name?.slice(0, 200) ?? null})
          ON CONFLICT (widget_id, address) DO UPDATE SET display_name = COALESCE(EXCLUDED.display_name, channel_threads.display_name)
          RETURNING id`;
        const [row] = await tx<{ id: string }[]>`
          INSERT INTO channel_inbound (id, tenant_id, widget_id, thread_id, provider_message_id, kind, text, sent_at)
          VALUES (${newId("cin")}, ${widget.tenant_id}, ${widget.id}, ${t!.id}, ${m.id.slice(0, 300)}, ${m.kind}, ${m.text?.slice(0, 8000) ?? null}, ${m.sentAt})
          ON CONFLICT (widget_id, provider_message_id) DO NOTHING RETURNING id`;
        if (!row) return null;
        await tx`UPDATE channel_threads SET last_in_at = GREATEST(last_in_at, ${m.sentAt}::timestamptz), updated_at = now() WHERE id = ${t!.id}`;
        return t!.id;
      });
      if (stored) touched.add(stored);
    }
    return [...touched];
  }

  // ------------------------------------------------------------------ one pass over a thread

  /** One pass: ask what waits, follow the conversation, send what waits. False when another process holds the thread. */
  private async pass(threadId: string): Promise<boolean> {
    const { sql } = this.s;
    const token = randomUUID();
    const [t] = await sql<ThreadRow[]>`
      UPDATE channel_threads SET lease_until = now() + make_interval(secs => ${this.timing.leaseMs / 1000}), lease_token = ${token}
      WHERE id = ${threadId} AND (lease_until IS NULL OR lease_until < now()) RETURNING *`;
    if (!t) {
      const [exists] = await sql`SELECT 1 FROM channel_threads WHERE id = ${threadId}`;
      return !exists;
    }
    try {
      const ctx = await this.context(t);
      if (!ctx) return true;
      await this.ask(ctx);
      await this.autoRelease(ctx);
      await this.collect(ctx);
      await this.send(ctx);
    } finally {
      await sql`UPDATE channel_threads SET lease_until = NULL, lease_token = NULL WHERE id = ${threadId} AND lease_token = ${token}`;
    }
    return true;
  }

  private async context(t: ThreadRow): Promise<Ctx | null> {
    const { sql } = this.s;
    const [w] = await sql<(WidgetRow & { c: ConnectionRow })[]>`
      SELECT w.*, row_to_json(cc.*) AS c FROM widgets w JOIN channel_connections cc ON cc.widget_id = w.id
      WHERE w.id = ${t.widget_id} AND w.tenant_id = ${t.tenant_id}`;
    if (!w || !w.c.enabled) return null;
    const { c, ...widget } = w;
    const adapter = adapterOf(c.provider);
    if (!adapter) return null;
    const conn = resolveConnection(adapter, { ...c, settings: c.settings ?? {} } as ConnectionRow, { key: this.s.secretsKey, publicBaseUrl: this.s.cfg.PUBLIC_BASE_URL, allowPrivate: this.s.cfg.OUTBOUND_ALLOW_PRIVATE_NETWORKS, log: this.log });
    if (!conn) return null;
    const assistant = await getAssistant(sql, t.tenant_id, widget.assistant_id);
    if (!assistant) return null;
    const caps = adapter.capabilities(conn);
    const conv = t.conversation_id ? await this.conversation(t.tenant_id, t.conversation_id) : null;
    return {
      t,
      widget: widget as WidgetRow,
      assistant,
      adapter,
      conn,
      markup: caps.markup,
      maxText: caps.maxText,
      buttons: caps.buttons,
      windowMs: caps.replyWindowHours === null ? null : caps.replyWindowHours * 3600_000,
      perSecond: caps.perSecond,
      perChatPerSecond: caps.perChatPerSecond,
      conv,
    };
  }

  private async conversation(tenantId: string, id: string): Promise<ConversationRow | null> {
    const [c] = await this.s.sql<ConversationRow[]>`SELECT * FROM conversations WHERE tenant_id = ${tenantId} AND id = ${id} AND deleted_at IS NULL`;
    return c ?? null;
  }

  private async saveThread(ctx: Ctx, fields: Partial<Pick<ThreadRow, "conversation_id" | "noticed_conversation_id" | "told_kinds" | "handoff_open" | "out_cursor_at" | "out_cursor_id" | "ask_refused_since" | "opted_out_at">>): Promise<void> {
    Object.assign(ctx.t, fields);
    const t = ctx.t;
    await this.s.sql`
      UPDATE channel_threads SET conversation_id = ${t.conversation_id}, noticed_conversation_id = ${t.noticed_conversation_id},
        told_kinds = ${t.told_kinds}, handoff_open = ${t.handoff_open}, out_cursor_at = ${t.out_cursor_at}, out_cursor_id = ${t.out_cursor_id},
        ask_refused_since = ${t.ask_refused_since}, opted_out_at = ${t.opted_out_at}
      WHERE id = ${t.id}`;
  }

  /** The language of the server's own lines: the person's latest messages, else the widget's language. */
  private async language(ctx: Ctx): Promise<Language> {
    const rows = ctx.conv
      ? await this.s.sql<{ content: string }[]>`
          SELECT content FROM messages WHERE tenant_id = ${ctx.t.tenant_id} AND conversation_id = ${ctx.conv.id} AND role = 'user'
          ORDER BY created_at DESC, id DESC LIMIT 3`
      : [];
    return visitorLanguage(rows.map((r) => r.content), ctx.widget.default_locale).language;
  }

  // ------------------------------------------------------------------ asking

  /** The conversation for new messages: the current one, or a new one after a day of silence (unless a handoff is open). */
  private async currentConversation(ctx: Ctx): Promise<ConversationRow> {
    const { sql } = this.s;
    const conv = ctx.conv;
    if (conv) {
      if (conv.mode === "human" || waitingSince(conv)) return conv;
      const [last] = await sql<{ at: Date | null }[]>`SELECT max(created_at) AS at FROM messages WHERE conversation_id = ${conv.id}`;
      const lastAt = last?.at ?? conv.created_at;
      if (Date.now() - lastAt.getTime() < this.timing.conversationIdleMs) return conv;
    }
    const created = await createConversation(
      sql,
      { tenantId: ctx.t.tenant_id, widgetId: ctx.widget.id, subjectId: subjectOf(ctx.t.id), assistantId: ctx.widget.assistant_id, subjectKind: "anonymous" },
      null,
    );
    void emitWebhook(sql, created.tenant_id, "conversation.created", {
      conversation: { id: created.id, widgetId: created.widget_id, assistantId: created.assistant_id, createdAt: created.created_at.toISOString() },
      subject: { id: subjectOf(ctx.t.id), kind: "anonymous", name: null },
    }).catch((err) => this.log.warn({ err }, "webhook enqueue failed"));
    await this.saveThread(ctx, { conversation_id: created.id, noticed_conversation_id: null, told_kinds: [], handoff_open: false, out_cursor_at: null, out_cursor_id: null });
    ctx.conv = created;
    return created;
  }

  private async mark(ids: string[], state: string, extra: { run_id?: string; message_id?: string } = {}): Promise<void> {
    if (!ids.length) return;
    // Once in the conversation (or set aside), the text lives in the conversation only.
    await this.s.sql`UPDATE channel_inbound SET state = ${state}, text = NULL, run_id = ${extra.run_id ?? null}, message_id = ${extra.message_id ?? null}
      WHERE id = ANY(${ids}) AND state = 'waiting'`;
  }

  /** The option a person picked: by its id (a button), or by its number where options were listed. */
  private async choiceLabel(ctx: Ctx, kind: string, text: string | null): Promise<string | null> {
    if (!text) return null;
    if (kind === "choice") {
      const [row] = await this.s.sql<{ choices: Choice[] }[]>`
        SELECT choices FROM channel_outbound WHERE thread_id = ${ctx.t.id} AND choices @> ${this.s.sql.json([{ id: text }] as never)} ORDER BY seq DESC LIMIT 1`;
      return row?.choices.find((c) => c.id === text)?.label ?? null;
    }
    if (ctx.buttons > 0 || !/^\s*\d{1,2}\s*[.)]?\s*$/.test(text)) return null;
    const [row] = await this.s.sql<{ choices: Choice[] }[]>`
      SELECT choices FROM channel_outbound WHERE thread_id = ${ctx.t.id} AND choices IS NOT NULL AND conversation_id IS NOT DISTINCT FROM ${ctx.conv?.id ?? null}
      ORDER BY seq DESC LIMIT 1`;
    const n = Number.parseInt(text, 10);
    return row?.choices[n - 1]?.label ?? null;
  }

  /** Incoming messages that wait: asked as one question, passed to the person handling the chat, or answered with a line. */
  private async ask(ctx: Ctx): Promise<void> {
    const { sql } = this.s;
    const rows = await sql<InboundRow[]>`
      SELECT id, kind, text, sent_at, state, created_at FROM channel_inbound WHERE thread_id = ${ctx.t.id} AND state = 'waiting'
      ORDER BY sent_at, created_at, id`;
    if (!rows.length) return;
    const now = Date.now();
    const late = (r: InboundRow) => ctx.windowMs !== null && now - r.sent_at.getTime() > ctx.windowMs;
    // The person wrote: replies kept since the window closed go out now, before anything else.
    if (rows.some((r) => !late(r))) {
      await sql`UPDATE channel_outbound SET state = 'waiting', next_attempt_at = now() WHERE thread_id = ${ctx.t.id} AND state = 'kept'`;
    }
    const conv = await this.currentConversation(ctx);
    const texts: { row: InboundRow; text: string }[] = [];
    for (const r of rows) {
      if (late(r)) {
        // Arrived after its window (the provider repeated it for days): stored and shown, not answered.
        if (r.text && (r.kind === "text" || r.kind === "choice")) {
          const m = await sql.begin(async (tx) => {
            const msg = await insertMessage(tx, { tenantId: conv.tenant_id, conversationId: conv.id, role: "user", content: r.text!, status: "complete" });
            await touchConversation(tx, conv.tenant_id, conv.id, titleFrom(msg.content));
            return msg;
          });
          await this.s.bus.appendConversation(conv.id, "message.created", { message: toMessage(m) });
          await this.mark([r.id], "late", { message_id: m.id });
        } else await this.mark([r.id], "late");
        continue;
      }
      if (r.kind === "text" && isStopWord(r.text)) {
        // Nothing waiting is asked, and nothing more is sent until the person writes again.
        await this.mark(texts.map((x) => x.row.id), "dropped");
        texts.length = 0;
        const t = messages(await this.language(ctx)).channel;
        await this.queue(ctx, { source: `in:${r.id}`, kind: "stopped", parts: [{ text: t.stopped, convert: (x) => plainForMarkup(x, ctx.markup) }] });
        await this.saveThread(ctx, { opted_out_at: new Date() });
        await this.mark([r.id], "told");
        continue;
      }
      if (ctx.t.opted_out_at) await this.saveThread(ctx, { opted_out_at: null });
      if (r.kind === "start") {
        await this.greet(ctx, r.id);
        await this.mark([r.id], "told");
        continue;
      }
      if (r.kind === "text" || r.kind === "choice") {
        const picked = await this.choiceLabel(ctx, r.kind, r.text);
        if (r.kind === "choice" && !picked) {
          await this.mark([r.id], "dropped");
          continue;
        }
        const words = (picked ?? r.text ?? "").trim();
        if (!words) {
          await this.mark([r.id], "dropped");
          continue;
        }
        texts.push({ row: r, text: words });
        continue;
      }
      // A kind the first version does not read: one polite line per conversation for each.
      const group = UNREAD_GROUP[r.kind as UnreadKind] ?? "other";
      if (!ctx.t.told_kinds.includes(group)) {
        const t = messages(await this.language(ctx)).channel;
        await this.queue(ctx, { source: `in:${r.id}`, kind: "unread", parts: [{ text: t.unread[group], convert: (x) => plainForMarkup(x, ctx.markup) }] });
        await this.saveThread(ctx, { told_kinds: [...ctx.t.told_kinds, group] });
      }
      await this.mark([r.id], "told");
    }
    if (!texts.length) return;

    if (conv.mode === "human") {
      // A person handles the conversation: each message goes to them, as the widget's would.
      for (const x of texts) await this.postToPerson(ctx, conv, x.row.id, x.text);
      return;
    }
    // People write in pieces: ask after a moment of quiet, or once the first piece has waited long enough.
    const newest = Math.max(...texts.map((x) => x.row.created_at.getTime()));
    const oldest = Math.min(...texts.map((x) => x.row.created_at.getTime()));
    const quietLeft = this.timing.quietMs - (now - newest);
    const maxLeft = this.timing.batchMaxMs - (now - oldest);
    if (quietLeft > 0 && maxLeft > 0) {
      this.wake(ctx.t.id, Math.min(quietLeft, maxLeft) + 20);
      return;
    }
    // While an answer is being written, what arrives waits and is asked as one question afterwards.
    const [writing] = await sql`
      SELECT 1 FROM runs r WHERE r.conversation_id = ${conv.id} AND r.status IN ('queued', 'running')
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = r.assistant_message_id AND m.status = 'complete') LIMIT 1`;
    if (writing) return;
    const ids = texts.map((x) => x.row.id);
    try {
      const result = await startAnswer(this.s, {
        widget: ctx.widget,
        conv,
        content: texts.map((x) => x.text).join("\n"),
        idempotencyKey: `channel:${ids[0]}`,
        subject: { id: subjectOf(ctx.t.id), kind: "anonymous", name: null, email: null },
        access: ["public"],
        locale: ctx.widget.default_locale,
        // One address for every sender: the sender is the key of the per-address limits.
        limits: { subject: `${ctx.widget.id}:${subjectOf(ctx.t.id)}`, address: subjectOf(ctx.t.id) },
        textOnly: true,
        inTx: async (tx, stored) => {
          await tx`UPDATE channel_inbound SET state = 'asked', text = NULL, run_id = ${stored.run.id}, message_id = ${stored.userMessage.id}
            WHERE id = ANY(${ids}) AND state = 'waiting'`;
        },
      });
      const runId = "replay" in result ? result.replay.id : result.run.id;
      if ("replay" in result) await this.mark(ids, "asked", { run_id: runId });
      if (ctx.t.ask_refused_since) await this.saveThread(ctx, { ask_refused_since: null });
      this.watchRun(runId, ctx.t.id);
    } catch (err) {
      await this.refused(ctx, err, ids);
    }
  }

  /** A question the server did not take: it waits and is asked again; after a minute one line asks to try later. */
  private async refused(ctx: Ctx, err: unknown, ids: string[]): Promise<void> {
    if (err instanceof ApiError && err.code === ErrorCode.Conflict) {
      // Taken over by a person meanwhile, or an answer started: the next pass sees which.
      this.wake(ctx.t.id, 500);
      return;
    }
    const busy = err instanceof ApiError && (err.code === ErrorCode.Busy || err.code === ErrorCode.ModelUnavailable || err.code === ErrorCode.RateLimited);
    if (!busy) this.log.warn({ err, threadId: ctx.t.id }, "a channel question could not be asked");
    const since = ctx.t.ask_refused_since ?? new Date();
    if (!ctx.t.ask_refused_since) await this.saveThread(ctx, { ask_refused_since: since });
    if (busy && Date.now() - since.getTime() < this.timing.refusedForMs) {
      this.wake(ctx.t.id, Math.min(5000, Math.max(200, this.timing.refusedForMs / 6)));
      return;
    }
    const t = messages(await this.language(ctx)).channel;
    await this.queue(ctx, { source: `busy:${ids[0]}`, kind: "busy", parts: [{ text: busy ? t.busy : t.failed, convert: (x) => plainForMarkup(x, ctx.markup) }] });
    await this.mark(ids, "dropped");
    await this.saveThread(ctx, { ask_refused_since: null });
  }

  private async postToPerson(ctx: Ctx, conv: ConversationRow, inboundId: string, text: string): Promise<void> {
    await postVisitorMessage(this.s, {
      conv,
      content: text,
      subject: { id: subjectOf(ctx.t.id), kind: "anonymous", name: null },
      inTx: async (tx, m) => {
        await tx`UPDATE channel_inbound SET state = 'posted', text = NULL, message_id = ${m.id} WHERE id = ${inboundId} AND state = 'waiting'`;
      },
    });
    if (!ctx.t.handoff_open) await this.saveThread(ctx, { handoff_open: true });
  }

  /** Follow a run this process started: its end wakes the thread at once. */
  private watchRun(runId: string, threadId: string): void {
    if (this.watched.has(runId)) return;
    const off = this.s.bus.subscribe(runId, (a) => {
      const type = a.event?.type;
      if (type === "message.completed" || (type && isTerminalEvent(type)) || !a.event) this.wake(threadId);
      if (type && isTerminalEvent(type)) {
        this.watched.get(runId)?.();
        this.watched.delete(runId);
      }
    });
    this.watched.set(runId, off);
    // Never follow forever: a lost run is ended by the reaper, and the sweep looks again.
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.watched.get(runId)?.();
      this.watched.delete(runId);
    }, 10 * 60_000);
    this.timers.add(timer);
  }

  /** The greeting, for a person who opened the chat without a question: the notice, the greeting and the suggested questions. */
  private async greet(ctx: Ctx, inboundId: string): Promise<void> {
    const texts = publicTextsOf(ctx.assistant, ctx.widget).assistant;
    const suggestions = (texts.suggestions ?? []).filter((x) => x.trim()).slice(0, 6);
    const choices: Choice[] = suggestions.map((label) => ({ id: `c_${randomBytes(9).toString("base64url")}`, label }));
    const parts: Part[] = [...(await this.noticeParts(ctx)), { text: texts.greeting || "", convert: (x) => toChannelText(x, ctx.markup) }];
    const lang = await this.language(ctx);
    if (choices.length && ctx.buttons === 0) {
      parts.push({ text: choices.map((c, i) => `${i + 1}. ${c.label}`).join("\n"), convert: (x) => plainForMarkup(x, ctx.markup) });
      parts.push({ text: messages(lang).channel.chooseNumber, convert: (x) => plainForMarkup(x, ctx.markup) });
    }
    await this.queue(ctx, { source: `in:${inboundId}`, kind: "greeting", parts, choices: choices.length ? choices : null, noticed: true });
  }

  /** The AI notice and the privacy link, when this conversation has not had them yet. */
  private async noticeParts(ctx: Ctx): Promise<Part[]> {
    if (!ctx.conv || ctx.t.noticed_conversation_id === ctx.conv.id) return [];
    const lang = await this.language(ctx);
    const notice = publicTextsOf(ctx.assistant, ctx.widget).assistant.disclaimer?.trim() || LANGUAGE_FILES[lang].newAssistant.disclaimer;
    const privacy = ctx.widget.theme.privacyUrl ? messages(lang).channel.privacy.replace("{url}", ctx.widget.theme.privacyUrl) : null;
    return [{ text: privacy ? `${notice}\n${privacy}` : notice, convert: (x) => plainForMarkup(x, ctx.markup) }];
  }

  // ------------------------------------------------------------------ following the conversation

  /**
   * Turn what the conversation stored into outgoing texts, in order: answers (with the notice, a handoff message,
   * a declined action and the sources), a person's replies, one line for a failed answer, and the end of a handoff.
   */
  private async collect(ctx: Ctx): Promise<void> {
    const { sql } = this.s;
    const conv = ctx.conv;
    if (!conv) return;
    const t = ctx.t;
    // Messages stored a moment before the last one turned into texts are looked at again (a slow transaction
    // commits a message with an earlier time); each text is queued once by its source.
    const since = t.out_cursor_at ? new Date(t.out_cursor_at.getTime() - 60_000) : null;
    const rows = await sql<{
      id: string;
      role: "user" | "assistant";
      content: string;
      status: string;
      citations: Citation[];
      author_name: string | null;
      run_id: string | null;
      tool_calls: { name: string; declined?: boolean }[] | null;
      created_at: Date;
      question_run: { id: string; status: string; assistant_message_id: string | null } | null;
    }[]>`
      SELECT m.id, m.role, m.content, m.status, m.citations, m.author_name, m.run_id, m.tool_calls, m.created_at,
        (SELECT json_build_object('id', r.id, 'status', r.status, 'assistant_message_id', r.assistant_message_id)
         FROM runs r WHERE r.user_message_id = m.id LIMIT 1) AS question_run
      FROM messages m
      WHERE m.tenant_id = ${conv.tenant_id} AND m.conversation_id = ${conv.id} ${since ? sql`AND m.created_at > ${since}` : sql``}
      ORDER BY m.created_at, m.id LIMIT 200`;
    let cursor: { at: Date; id: string } | null = null;
    const seen = rows.length
      ? new Set((await sql<{ source: string }[]>`SELECT source FROM channel_outbound WHERE thread_id = ${t.id} AND source = ANY(${rows.flatMap((r) => [`msg:${r.id}`, `run:${r.question_run?.id ?? ""}`])})`).map((r) => r.source))
      : new Set<string>();
    let lang: Language | null = null;
    const texts = async () => messages((lang ??= await this.language(ctx))).channel;
    const plain = (x: string) => plainForMarkup(x, ctx.markup);
    for (const m of rows) {
      if (m.role === "user") {
        const run = m.question_run;
        if (run && !run.assistant_message_id) {
          if (run.status === "queued" || run.status === "running") break;
          // Ended before its answer was written: one line, unless a person took the conversation over.
          if (!(run.status === "cancelled" && conv.mode === "human") && !seen.has(`run:${run.id}`)) {
            await this.queue(ctx, { source: `run:${run.id}`, kind: "failed", parts: [{ text: (await texts()).failed, convert: plain }] });
          }
        }
        cursor = { at: m.created_at, id: m.id };
        continue;
      }
      if (seen.has(`msg:${m.id}`)) {
        cursor = { at: m.created_at, id: m.id };
        continue;
      }
      if (m.author_name) {
        // A person's reply starts with their name: the person must know who answers.
        await this.queue(ctx, { source: `msg:${m.id}`, kind: "reply", prefix: `${plain(m.author_name)}: `, parts: [{ text: m.content, convert: (x) => toChannelText(x, ctx.markup) }] });
        if (!t.handoff_open) await this.saveThread(ctx, { handoff_open: true });
        cursor = { at: m.created_at, id: m.id };
        continue;
      }
      if (m.status === "streaming") break;
      if (m.status !== "complete") {
        if (!(m.status === "cancelled" && conv.mode === "human")) {
          await this.queue(ctx, { source: `msg:${m.id}`, kind: "failed", parts: [{ text: (await texts()).failed, convert: plain }] });
        }
        cursor = { at: m.created_at, id: m.id };
        continue;
      }
      // A complete answer: the whole of it, in one message whenever it fits.
      const [handoff] = m.run_id ? await sql<{ data: { message?: string } }[]>`SELECT data FROM run_events WHERE run_id = ${m.run_id} AND type = 'handoff.requested' LIMIT 1` : [];
      const declined = (m.tool_calls ?? []).some((c) => c.declined);
      const parts: Part[] = [...(await this.noticeParts(ctx))];
      if (m.content.trim()) parts.push({ text: m.content, convert: (x) => toChannelText(x, ctx.markup) });
      const handoffText = handoff?.data.message?.trim();
      if (handoffText && !m.content.includes(handoffText)) parts.push({ text: handoffText, convert: (x) => toChannelText(x, ctx.markup) });
      if (declined) parts.push({ text: (await texts()).declined, convert: plain });
      const answered = m.content.trim() || handoffText;
      if (answered && ctx.widget.features.sources !== false && m.citations?.length) {
        const lines = sourceLines(m.citations, ctx.markup);
        if (lines.length) parts.push({ text: lines.join("\n"), convert: (x) => x });
      }
      if (!answered) parts.splice(0, parts.length, { text: (await texts()).failed, convert: plain });
      await this.queue(ctx, { source: `msg:${m.id}`, kind: handoffText ? "handoff" : answered ? "answer" : "failed", parts, noticed: Boolean(answered) });
      if (handoffText && !t.handoff_open) await this.saveThread(ctx, { handoff_open: true });
      cursor = { at: m.created_at, id: m.id };
    }
    if (cursor) await this.saveThread(ctx, { out_cursor_at: cursor.at, out_cursor_id: cursor.id });
    // A person joined: when the conversation returns to the assistant, one line says so.
    if (conv.mode === "human" && !t.handoff_open) await this.saveThread(ctx, { handoff_open: true });
    const ended = handoffEnded(conv);
    if (t.handoff_open && conv.mode === "assistant" && ended) {
      const at = (ended === "resolved" ? conv.handoff_resolved_at : conv.handoff_released_at) ?? conv.updated_at;
      await this.queue(ctx, { source: `rel:${conv.id}:${at.getTime()}`, kind: "released", parts: [{ text: (await texts()).released, convert: plain }] });
      await this.saveThread(ctx, { handoff_open: false });
    }
  }

  /** Queue one outgoing text (split between paragraphs when longer than the channel takes), once per source. */
  private async queue(
    ctx: Ctx,
    o: { source: string; kind: string; parts: Part[]; choices?: Choice[] | null; noticed?: boolean; prefix?: string },
  ): Promise<void> {
    // A prefix ("Name: ") starts the first message: room is kept for it.
    const prefix = o.prefix ?? "";
    const pieces = composeForChannel(o.parts, ctx.maxText - prefix.length);
    if (!pieces.length) return;
    pieces[0] = prefix + pieces[0];
    const { sql } = this.s;
    const inserted = await sql.begin(async (tx) => {
      let first = true;
      for (const [i, text] of pieces.entries()) {
        const source = i === 0 ? o.source : `${o.source}#${i + 1}`;
        const [row] = await tx<{ id: string }[]>`
          INSERT INTO channel_outbound (id, tenant_id, widget_id, thread_id, conversation_id, source, kind, text, choices)
          VALUES (${newId("cout")}, ${ctx.t.tenant_id}, ${ctx.t.widget_id}, ${ctx.t.id}, ${ctx.conv?.id ?? null}, ${source}, ${o.kind}, ${text},
                  ${i === pieces.length - 1 && o.choices ? tx.json(o.choices as never) : null})
          ON CONFLICT (thread_id, source) DO NOTHING RETURNING id`;
        if (first && !row) return false;
        first = false;
      }
      return true;
    });
    if (inserted && o.noticed && ctx.conv) await this.saveThread(ctx, { noticed_conversation_id: ctx.conv.id });
  }

  /** A handoff that nobody answered or released for 72 hours returns to the assistant by itself, in the audit log. */
  private async autoRelease(ctx: Ctx): Promise<void> {
    const conv = ctx.conv;
    if (!conv || !(conv.mode === "human" || waitingSince(conv))) return;
    const { sql } = this.s;
    const [last] = await sql<{ at: Date | null }[]>`SELECT max(created_at) AS at FROM messages WHERE conversation_id = ${conv.id}`;
    const lastAt = new Date(Math.max(last?.at?.getTime() ?? 0, conv.handoff_at?.getTime() ?? 0, conv.assigned_at?.getTime() ?? 0));
    if (Date.now() - lastAt.getTime() < this.timing.handoffIdleMs) {
      this.wake(ctx.t.id, Math.min(this.timing.handoffIdleMs - (Date.now() - lastAt.getTime()) + 50, 2 ** 31 - 1));
      return;
    }
    const [row] = await sql<ConversationRow[]>`
      UPDATE conversations SET mode = 'assistant', assignee_id = NULL, assignee_key_id = NULL, assignee_key_at = NULL, assignee_name = NULL, assigned_at = NULL,
        handoff_resolved_at = now(), handoff_released_at = NULL
      WHERE tenant_id = ${conv.tenant_id} AND id = ${conv.id} AND (mode = 'human' OR (handoff_at IS NOT NULL AND handoff_resolved_at IS NULL))
      RETURNING *`;
    if (!row) return;
    await recordAudit(sql, {
      tenant_id: conv.tenant_id,
      actor_type: "system",
      actor_id: null,
      actor_name: "channels",
      action: "conversations.release",
      method: "POST",
      route: "/v1/admin/conversations/:id/release",
      target_type: "conversations",
      target_id: conv.id,
      status: 200,
      ip: null,
      user_agent: null,
      request_id: null,
      trace_id: null,
      changes: { resolve: true, reason: "no message from either side for 72 hours" },
    });
    await this.s.bus.appendConversation(conv.id, "conversation.updated", { conversation: toConversation(row) });
    ctx.conv = row;
  }

  // ------------------------------------------------------------------ sending

  private async renew(ctx: Ctx): Promise<boolean> {
    const [r] = await this.s.sql`
      UPDATE channel_threads SET lease_until = now() + make_interval(secs => ${this.timing.leaseMs / 1000})
      WHERE id = ${ctx.t.id} AND lease_token = ${ctx.t.lease_token} RETURNING id`;
    return Boolean(r);
  }

  /** Space sends as the provider asks: per connection, and per chat. */
  private async pace(ctx: Ctx): Promise<void> {
    const now = Date.now();
    const keys: [string, number][] = [[`c:${ctx.widget.id}`, 1000 / Math.max(1, ctx.perSecond)]];
    if (ctx.perChatPerSecond) keys.push([`t:${ctx.t.id}`, 1000 / ctx.perChatPerSecond]);
    const at = Math.max(now, ...keys.map(([k]) => this.nextSend.get(k) ?? 0));
    for (const [k, gap] of keys) this.nextSend.set(k, at + gap);
    if (this.nextSend.size > 20_000) for (const [k, v] of this.nextSend) if (v < now) this.nextSend.delete(k);
    if (at > now) await sleep(at - now);
  }

  /** Send what waits, oldest first; a text that fails for now holds back the ones after it (order). */
  private async send(ctx: Ctx): Promise<void> {
    const { sql } = this.s;
    const rows = await sql<OutboundRow[]>`
      SELECT * FROM channel_outbound WHERE thread_id = ${ctx.t.id} AND state IN ('waiting', 'kept') ORDER BY seq`;
    for (const row of rows) {
      if (this.abort.signal.aborted) return;
      // A text kept for the person's next message holds back the ones after it: they go together, in order.
      if (row.state === "kept") {
        await sql`UPDATE channel_outbound SET state = 'kept' WHERE thread_id = ${ctx.t.id} AND state = 'waiting' AND seq > ${row.seq}`;
        return;
      }
      if (ctx.t.opted_out_at && row.kind !== "stopped") {
        await sql`UPDATE channel_outbound SET state = 'failed', error = 'opted_out' WHERE id = ${row.id} AND state = 'waiting'`;
        continue;
      }
      const due = row.next_attempt_at.getTime() - Date.now();
      if (due > 0) {
        this.wake(ctx.t.id, due + 20);
        return;
      }
      // The reply window closed: kept for the person's next message (the inbox says so).
      if (ctx.windowMs !== null && (!ctx.t.last_in_at || Date.now() - ctx.t.last_in_at.getTime() > ctx.windowMs)) {
        await sql`UPDATE channel_outbound SET state = 'kept' WHERE thread_id = ${ctx.t.id} AND state = 'waiting'`;
        return;
      }
      if (!(await this.renew(ctx))) return;
      await this.pace(ctx);
      const choices = row.choices && ctx.buttons > 0 ? row.choices.slice(0, ctx.buttons) : undefined;
      const result: SendResult = await ctx.adapter
        .send(ctx.conn, { address: ctx.t.address, text: row.text, choices }, AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)]))
        .catch((): SendResult => ({ ok: false, retry: true, error: "the send failed unexpectedly" }));
      if (this.abort.signal.aborted && !result.ok) return;
      if (result.ok) {
        await sql`UPDATE channel_outbound SET state = 'sent', sent_at = now(), provider_message_id = ${result.id}, attempts = attempts + 1, error = NULL WHERE id = ${row.id}`;
        await sql`UPDATE channel_threads SET updated_at = now() WHERE id = ${ctx.t.id}`;
        await noteConnection(sql, ctx.widget.id, { out: true });
        continue;
      }
      await noteConnection(sql, ctx.widget.id, { error: result.error });
      if (result.windowClosed) {
        await sql`UPDATE channel_outbound SET state = 'kept', error = ${result.error} WHERE thread_id = ${ctx.t.id} AND state = 'waiting'`;
        return;
      }
      if (result.optedOut) {
        await this.saveThread(ctx, { opted_out_at: new Date() });
        await sql`UPDATE channel_outbound SET state = 'failed', error = ${result.error}, attempts = attempts + 1 WHERE id = ${row.id}`;
        continue;
      }
      const attempts = row.attempts + 1;
      if (result.retry && attempts < this.timing.maxAttempts) {
        const wait = Math.max(retryDelayMs(this.timing, attempts), result.retryAfterMs ?? 0);
        await sql`UPDATE channel_outbound SET attempts = ${attempts}, error = ${result.error}, next_attempt_at = now() + make_interval(secs => ${wait / 1000}) WHERE id = ${row.id}`;
        this.wake(ctx.t.id, wait + 20);
        return;
      }
      await sql`UPDATE channel_outbound SET state = 'failed', attempts = ${attempts}, error = ${result.error} WHERE id = ${row.id}`;
      this.log.warn({ widgetId: ctx.widget.id, threadId: ctx.t.id, kind: row.kind }, "a channel text could not be sent");
    }
  }

  // ------------------------------------------------------------------ for the admin API

  /** Send one text now, outside any conversation ("Send a test message"). */
  async test(widget: Pick<WidgetRow, "id" | "tenant_id">, adapter: ChannelAdapter, conn: Connection, to: string, text: string) {
    const r = await adapter.send(conn, { address: to, text: plainForMarkup(text, adapter.capabilities(conn).markup) }, AbortSignal.timeout(30_000));
    await noteConnection(this.s.sql, widget.id, r.ok ? { out: true, error: null } : { error: r.error });
    return r;
  }
}
