import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ConversationEvent, ConversationEventType, RunEvent, RunEventType } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";

const CHANNEL = "ea_run_events";
const CONV_CHANNEL = "ea_conversation_events";
/** Emitted when the notification connection is (re)established: notifications may have been missed. */
const RESYNC = Symbol("resync");
/** Local event for every conversation event (channels follow the conversations they carry). */
const ANY_CONVERSATION = Symbol("any-conversation");
/** Local event for a run whose answer is complete or that ended. */
const ANSWER_DONE = Symbol("answer-done");

export type RunEventData<T extends RunEventType> = Extract<RunEvent, { type: T }>["data"];
/** Appends the next event of a run in progress. */
export type SendRunEvent = <T extends RunEventType>(type: T, data: RunEventData<T>) => Promise<void>;

/**
 * A run event as it reaches a subscriber. `event` is null when it did not fit in the
 * notification (Postgres caps payloads at 8000 bytes), came from an older instance, or
 * notifications may have been missed; the subscriber then reads the table.
 */
export interface RunAnnouncement {
  runId: string;
  seq: number | null;
  event: RunEvent | null;
}

/**
 * Run events are persisted (source of truth, enables resume) and delivered: in-process to this
 * instance's subscribers, and to other instances in the NOTIFY payload, so a stream rarely needs
 * to read the table. Each instance ignores the echo of its own notifications.
 */
export class RunEventBus {
  private readonly local = new EventEmitter();
  private listening: Promise<unknown> | null = null;
  /** Tells this instance's notifications apart from other instances'. */
  readonly instanceId = randomUUID();

  constructor(private readonly sql: Sql) {
    this.local.setMaxListeners(0);
  }

  async listen(): Promise<void> {
    this.listening ??= Promise.all([
      this.sql.listen(CHANNEL, (payload) => this.received(payload), () => this.local.emit(RESYNC)),
      this.sql.listen(CONV_CHANNEL, (payload) => {
        this.local.emit(`conv:${payload}`);
        this.local.emit(ANY_CONVERSATION, payload);
      }),
    ]);
    await this.listening;
  }

  /**
   * Store an event and announce it, in one statement. The run's executor is its only writer and
   * appends one event at a time, so events commit, and are announced, in sequence order.
   */
  async append<T extends RunEventType>(
    runId: string,
    seq: number,
    type: T,
    data: RunEventData<T>,
  ): Promise<void> {
    // Events up to 7500 bytes travel in the payload; larger ones are read from the table.
    const [row] = await this.sql<{ event: string }[]>`
      WITH e AS (
        INSERT INTO run_events (run_id, seq, type, data) VALUES (${runId}, ${seq}, ${type}, ${this.sql.json(data as never)})
        RETURNING run_id, seq, type, data, created_at),
      m AS (
        SELECT run_id, seq, json_build_object('seq', seq, 'runId', run_id, 'type', type, 'data', data,
          'ts', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text AS event
        FROM e)
      SELECT m.event, pg_notify(${CHANNEL}, json_build_object('i', ${this.instanceId}::text, 'r', m.run_id, 's', m.seq,
          'e', CASE WHEN octet_length(m.event) <= 7500 THEN m.event::json END)::text)::text AS notified
      FROM m`;
    this.deliver({ runId, seq, event: JSON.parse(row!.event) as RunEvent });
  }

  /**
   * Append after the run's last stored event: for the reaper, and for a run's final event after
   * a failed append. Retries when another writer took the same number. Returns the event's seq.
   */
  async appendNext<T extends RunEventType>(runId: string, type: T, data: RunEventData<T>): Promise<number> {
    for (let attempt = 1; ; attempt++) {
      const [r] = await this.sql<{ max: number | null }[]>`SELECT max(seq) AS max FROM run_events WHERE run_id = ${runId}`;
      const seq = (r?.max ?? 0) + 1;
      try {
        await this.append(runId, seq, type, data as never);
        return seq;
      } catch (err) {
        if (attempt >= 3 || (err as { code?: string }).code !== "23505") throw err;
      }
    }
  }

  async since(runId: string, afterSeq: number): Promise<RunEvent[]> {
    // `ts` is formatted as in append(), so an event read here is identical to one delivered live.
    const rows = await this.sql<{ seq: number; type: string; data: unknown; ts: string }[]>`
      SELECT seq, type, data, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ts
      FROM run_events WHERE run_id = ${runId} AND seq > ${afterSeq} ORDER BY seq`;
    return rows.map((r) => ({ seq: r.seq, runId, type: r.type, data: r.data, ts: r.ts }) as RunEvent);
  }

  /**
   * Where a run stands, for a stream that heard nothing for a while: its last event, and whether
   * it ended some time ago (`endedMs`) without a final event, i.e. its executor stopped first.
   */
  async lastEvent(runId: string, endedMs: number): Promise<{ seq: number; final: boolean; status: string; abandoned: boolean } | null> {
    const [r] = await this.sql<{ seq: number | null; type: string | null; status: string; ended: boolean }[]>`
      SELECT e.seq, e.type, r.status,
        r.status NOT IN ('queued', 'running') AND coalesce(r.finished_at, r.heartbeat_at, r.created_at) < now() - make_interval(secs => ${endedMs / 1000}) AS ended
      FROM runs r LEFT JOIN LATERAL (SELECT seq, type FROM run_events WHERE run_id = r.id ORDER BY seq DESC LIMIT 1) e ON true
      WHERE r.id = ${runId}`;
    if (!r) return null;
    const final = r.type !== null && FINAL.has(r.type);
    return { seq: r.seq ?? 0, final, status: r.status, abandoned: r.ended && !final };
  }

  /** Follow a run's events on this instance. */
  subscribe(runId: string, fn: (a: RunAnnouncement) => void): () => void {
    const resync = () => fn({ runId, seq: null, event: null });
    this.local.on(runId, fn);
    this.local.on(RESYNC, resync);
    return () => {
      this.local.off(runId, fn);
      this.local.off(RESYNC, resync);
    };
  }

  private deliver(a: RunAnnouncement): void {
    this.local.emit(a.runId, a);
    if (a.event && (FINAL.has(a.event.type) || a.event.type === "message.completed")) this.local.emit(ANSWER_DONE, a.runId);
  }

  /**
   * Every run whose answer is complete or that ended (message.completed and the final events), on this instance or
   * another, when the event came with its content: channels follow answers other instances wrote or a reaper ended.
   */
  onAnswerDone(fn: (runId: string) => void): () => void {
    this.local.on(ANSWER_DONE, fn);
    return () => this.local.off(ANSWER_DONE, fn);
  }

  private received(payload: string): void {
    // Instances before 1.0.41 send the bare run id.
    if (!payload.startsWith("{")) return this.deliver({ runId: payload, seq: null, event: null });
    let m: { i?: unknown; r?: unknown; s?: unknown; e?: unknown };
    try {
      m = JSON.parse(payload) as typeof m;
    } catch {
      return;
    }
    // This instance's own events were delivered when they were appended.
    if (m.i === this.instanceId || typeof m.r !== "string") return;
    this.deliver({ runId: m.r, seq: typeof m.s === "number" ? m.s : null, event: m.e && typeof m.e === "object" ? (m.e as RunEvent) : null });
  }

  // ---------------------------------------------------------------- conversation events

  async appendConversation<T extends ConversationEventType>(
    conversationId: string,
    type: T,
    data: Extract<ConversationEvent, { type: T }>["data"],
  ): Promise<number> {
    const [row] = await this.sql<{ id: string }[]>`
      INSERT INTO conversation_events (conversation_id, type, data) VALUES (${conversationId}, ${type}, ${this.sql.json(data as never)}) RETURNING id`;
    this.local.emit(`conv:${conversationId}`);
    this.local.emit(ANY_CONVERSATION, conversationId);
    await this.sql`SELECT pg_notify(${CONV_CHANNEL}, ${conversationId})`;
    return Number(row!.id);
  }

  async conversationSince(conversationId: string, afterId: number): Promise<ConversationEvent[]> {
    const rows = await this.sql<{ id: string; type: string; data: unknown; created_at: Date }[]>`
      SELECT id, type, data, created_at FROM conversation_events
      WHERE conversation_id = ${conversationId} AND id > ${afterId} ORDER BY id LIMIT 200`;
    return rows.map((r) => ({ id: Number(r.id), conversationId, type: r.type, data: r.data, ts: r.created_at.toISOString() }) as ConversationEvent);
  }

  /** Id of the newest event, so a new subscriber starts from "now". */
  async lastConversationEventId(conversationId: string): Promise<number> {
    const [r] = await this.sql<{ id: string | null }[]>`SELECT max(id) AS id FROM conversation_events WHERE conversation_id = ${conversationId}`;
    return Number(r?.id ?? 0);
  }

  /** Every conversation event, on this instance or another (once each here: this instance's own echo included). */
  onAnyConversation(fn: (conversationId: string) => void): () => void {
    this.local.on(ANY_CONVERSATION, fn);
    return () => this.local.off(ANY_CONVERSATION, fn);
  }

  onConversation(conversationId: string, fn: () => void): () => void {
    const key = `conv:${conversationId}`;
    this.local.on(key, fn);
    return () => this.local.off(key, fn);
  }
}

const FINAL = new Set(["run.completed", "run.failed", "run.cancelled"]);

/**
 * What one stream still has to send, in order. Events delivered with their content are sent
 * as they come; the table is read only to catch up: after an announcement without its event,
 * a gap in the sequence (a lost notification), or a reconnect of the notification connection.
 */
export class RunEventInbox {
  private readonly held = new Map<number, RunEvent>();
  private behind = false;

  constructor(
    /** Seq of the last event sent (0 for none). */
    public last: number,
  ) {}

  add(a: RunAnnouncement): void {
    if (a.event) {
      if (a.event.seq > this.last) this.held.set(a.event.seq, a.event);
    } else if (a.seq === null || a.seq > this.last) {
      this.behind = true;
    }
  }

  /** Events that follow the last one sent, in order; they count as sent. */
  take(): RunEvent[] {
    const out: RunEvent[] = [];
    for (let e = this.held.get(this.last + 1); e; e = this.held.get(this.last + 1)) {
      this.held.delete(e.seq);
      out.push(e);
      this.last = e.seq;
    }
    return out;
  }

  /** After take(): true when the table must be read (an event came without its content, or after a gap). */
  get needsRead(): boolean {
    return this.behind || this.held.size > 0;
  }

  /** Call before reading the table: what arrives from now on may not be in what is read. Returns the seq to read after. */
  reading(): number {
    this.behind = false;
    return this.last;
  }

  /** An event read from the table was sent. */
  sent(seq: number): void {
    if (seq <= this.last) return;
    this.last = seq;
    for (const k of this.held.keys()) if (k <= seq) this.held.delete(k);
  }
}
