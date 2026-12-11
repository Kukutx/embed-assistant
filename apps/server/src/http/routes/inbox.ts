/**
 * Live agent inbox: people on the team take over handed-off conversations.
 *
 * Taking over switches the conversation to `human` mode: the AI stops
 * answering, the visitor's messages are stored and forwarded (conversation
 * events and the `message.received` webhook), and replies written here reach
 * the widget in real time. Handing back returns the conversation to the AI.
 *
 * The same endpoints serve helpdesk bridges: an API key can take over and
 * reply with a display name, so a ticketing system can carry the chat.
 * Visitors never see an API key's label (see operatorName).
 */
import type { Context, Hono } from "hono";
import { AdminConversation, AgentDraft, AgentReplyRequest, AssignRequest, DraftQuery, ErrorCode, Message, ReleaseRequest } from "@m-ai-a/protocol";
import type { Actor } from "../../auth/permissions.js";
import type { Sql } from "../../db/pool.js";
import { adminGetConversation, getAssistant, handoffEnded, insertMessage, toAdminConversation, toConversation, toMessage, VISITOR_WAITING, waitExpiry, type ConversationRow } from "../../db/store.js";
import { endWait } from "../../runs/handoffWaits.js";
import { draftReply, DraftUnavailable } from "../../runs/draft.js";
import { operatorName } from "../../runs/handoff.js";
import { preferredLanguage } from "../../i18n/messages.js";
import { ApiError, conflictBecause, notFound } from "../../lib/errors.js";
import { param, route } from "../define.js";
import type { AppEnv, Services } from "../env.js";

const COUNT = "(SELECT count(*) FROM messages m WHERE m.conversation_id = conversations.id) AS message_count";

type Tx = Sql | import("postgres").TransactionSql<{}>;

/**
 * The API key handling the conversation, only when the current take-over stored it: older releases
 * take over and hand back without clearing the key id, but they change assigned_at.
 */
export function assigneeKeyId(conv: Pick<ConversationRow, "assignee_key_id" | "assignee_key_at" | "assigned_at">): string | null {
  const at = conv.assignee_key_at;
  const assigned = conv.assigned_at;
  return conv.assignee_key_id && at && assigned && at.getTime() === assigned.getTime() ? conv.assignee_key_id : null;
}

/**
 * Whether `actor`, answering as `name`, is the one handling the conversation: a console user or an API
 * key by id, whatever name it shows (one key is one handler; a helpdesk bridge may change the name).
 * Take-overs stored by older releases have no key id: there the name decides, or the key's own label stored then.
 */
export function handledBy(conv: ConversationRow, actor: Pick<Actor, "type" | "id" | "name">, name: string): boolean {
  if (actor.type === "user") return conv.assignee_id === actor.id;
  if (conv.assignee_id !== null) return false;
  const keyId = assigneeKeyId(conv);
  if (keyId) return keyId === actor.id;
  return conv.assignee_name === name || conv.assignee_name === actor.name;
}

/** The name the current handler shows, when `actor` is that handler (by id): kept when no new name is sent. */
function ownStoredName(conv: ConversationRow, actor: Pick<Actor, "type" | "id">): string | null {
  if (conv.mode !== "human") return null;
  const same = actor.type === "user" ? conv.assignee_id === actor.id : conv.assignee_id === null && assigneeKeyId(conv) === actor.id;
  return same ? conv.assignee_name : null;
}

const busy = (conv: ConversationRow) =>
  conflictBecause(`${conv.assignee_name ?? "someone else"} is already handling this conversation`, "already_handled", { assignee: conv.assignee_name });

export function inboxRoutes(app: Hono<AppEnv>, s: Services): void {
  const { sql } = s;
  const A = "Admin: inbox";

  /**
   * Run `fn` on the conversation with its row locked, so take-overs, replies and hand-backs of one
   * conversation happen one at a time, each on the state the one before left.
   */
  async function locked<T>(c: Context<AppEnv>, fn: (tx: Tx, conv: ConversationRow) => Promise<T>): Promise<T> {
    return sql.begin(async (tx) => {
      const [conv] = await tx<ConversationRow[]>`SELECT * FROM conversations WHERE tenant_id = ${c.get("tenantId")} AND id = ${param(c, "id")} FOR UPDATE`;
      if (!conv) throw notFound("conversation");
      return fn(tx, conv);
    });
  }

  /** Stop any AI answer in progress (here, or on another instance via its heartbeat). */
  async function stopRuns(conversationId: string): Promise<void> {
    const active = await sql<{ id: string }[]>`SELECT id FROM runs WHERE conversation_id = ${conversationId} AND status IN ('queued', 'running')`;
    for (const r of active) {
      if (!s.executor.cancelLocal(r.id)) await sql`UPDATE runs SET status = 'cancelled' WHERE id = ${r.id} AND status IN ('queued', 'running')`;
    }
  }

  async function announce(row: ConversationRow): Promise<void> {
    await s.bus.appendConversation(row.id, "conversation.updated", { conversation: toConversation(row) });
  }

  /** Take over the locked conversation (409 when someone else handles it, unless `force`). */
  async function takeOver(tx: Tx, actor: Actor, conv: ConversationRow, name: string, force: boolean): Promise<ConversationRow> {
    if (conv.mode === "human" && !force && !handledBy(conv, actor, name)) throw busy(conv);
    const userId = actor.type === "user" ? actor.id : null;
    const keyId = actor.type === "api_key" ? actor.id : null;
    const [row] = await tx<ConversationRow[]>`
      UPDATE conversations SET mode = 'human', assignee_id = ${userId}, assignee_key_id = ${keyId}, assigned_at = now(),
        assignee_key_at = CASE WHEN ${keyId}::text IS NULL THEN NULL ELSE now() END, assignee_name = ${name},
        handoff_at = coalesce(handoff_at, now()), handoff_resolved_at = NULL, handoff_released_at = NULL,
        handoff_wait_ended_at = CASE WHEN ${tx.unsafe(VISITOR_WAITING)} THEN now() ELSE handoff_wait_ended_at END
      WHERE tenant_id = ${conv.tenant_id} AND id = ${conv.id} RETURNING *, ${tx.unsafe(COUNT)}`;
    // Joined before the limit: the wait ends here, so it cannot end at the limit as well.
    await endWait(tx, conv.id);
    return row!;
  }

  /** After a take-over committed: stop the AI and tell the widget when something it shows changed. */
  async function afterTakeOver(before: ConversationRow, row: ConversationRow): Promise<void> {
    await stopRuns(row.id);
    if (before.mode !== "human" || before.assignee_name !== row.assignee_name) await announce(row);
  }

  // Registered after /v1/admin/conversations/export so that path keeps working.
  route(app, { method: "get", path: "/v1/admin/conversations/{id}", tag: A, summary: "Get a conversation (handoff state, assignee)", auth: "admin", response: { status: 200, schema: AdminConversation } },
    async (c) => {
      const [row] = await sql<(ConversationRow & { message_count: string })[]>`
        SELECT c.*, (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count, ${waitExpiry(sql, "c")}
        FROM conversations c WHERE c.tenant_id = ${c.get("tenantId")} AND c.id = ${param(c, "id")}`;
      if (!row) throw notFound("conversation");
      return c.json(toAdminConversation(row));
    });

  route(app, {
      method: "post", path: "/v1/admin/conversations/{id}/assign", tag: A, summary: "Take over a conversation",
      description: "Switches it to `human` mode: the AI stops answering and the visitor sees that a person joined.",
      auth: "admin", body: AssignRequest, response: { status: 200, schema: AdminConversation },
    },
    async (c, { body }) => {
      const actor = c.get("actor");
      const { before, row } = await locked(c, async (tx, conv) => ({
        before: conv,
        row: await takeOver(tx, actor, conv, await operatorName(tx, conv, actor, body.displayName ?? ownStoredName(conv, actor)), body.force),
      }));
      await afterTakeOver(before, row);
      return c.json(toAdminConversation(row));
    });

  route(app, {
      method: "post", path: "/v1/admin/conversations/{id}/reply", tag: A, summary: "Reply to the visitor as a person",
      description:
        "Takes the conversation over first if nobody is handling it. 409 (`details.reason: already_handled`) when someone else is: " +
        "take it over first (assign with `force: true`). The reply reaches the widget immediately.",
      auth: "admin", body: AgentReplyRequest, response: { status: 201, schema: Message },
    },
    async (c, { body }) => {
      const actor = c.get("actor");
      // Decided and stored on the locked row: a reply never lands after a hand-back it did not see.
      const { before, row, msg } = await locked(c, async (tx, conv) => {
        // A key's own label stored as the name by older releases: taken over again under the right name.
        const bridged = conv.mode === "human" && conv.assignee_id === null && conv.assignee_name !== null;
        const label = bridged && actor.type === "api_key" && !assigneeKeyId(conv) && conv.assignee_name === actor.name;
        // Without a displayName only the handler itself (by id) keeps the stored name. Take-overs stored by
        // older releases have no key id: there every key, the one that took over too, must send the same
        // displayName, else 409.
        const name = await operatorName(tx, conv, actor, body.displayName ?? ownStoredName(conv, actor));
        let row = conv;
        if (conv.mode !== "human" || label) row = await takeOver(tx, actor, conv, name, label);
        else if (!handledBy(conv, actor, name)) throw busy(conv);
        else if (conv.assignee_name !== name) {
          // The same handler under another name: visitors see the new one from now on.
          const [renamed] = await tx<ConversationRow[]>`UPDATE conversations SET assignee_name = ${name} WHERE id = ${conv.id} RETURNING *, ${tx.unsafe(COUNT)}`;
          row = renamed!;
        }
        const msg = await insertMessage(tx, { tenantId: conv.tenant_id, conversationId: conv.id, role: "assistant", content: body.content, status: "complete", authorName: name });
        await tx`UPDATE conversations SET updated_at = now() WHERE id = ${conv.id}`;
        return { before: conv, row, msg };
      });
      if (row !== before) await afterTakeOver(before, row);
      const message = toMessage(msg);
      await s.bus.appendConversation(row.id, "message.created", { message });
      return c.json(message, 201);
    });

  route(app, {
      method: "post", path: "/v1/admin/conversations/{id}/draft", tag: A, summary: "Draft a reply with AI",
      description:
        "Writes a reply to the visitor's latest message from the conversation and the assistant's knowledge (searched with the visitor's access), " +
        "for a person to edit and send with `/reply`. Nothing is sent or stored, and the conversation is not taken over. `toFill` lists the parts in square brackets " +
        "still to fill in. 409 without a language model, without a visitor message, or (`no_new_visitor_message`) when the team wrote last, unless `followUp=true`.",
      auth: "admin", query: DraftQuery, response: { status: 200, schema: AgentDraft },
    },
    async (c, { query }) => {
      const conv = await adminGetConversation(sql, c.get("tenantId"), param(c, "id"));
      if (!conv) throw notFound("conversation");
      const assistant = await getAssistant(sql, conv.tenant_id, conv.assistant_id);
      if (!assistant) throw notFound("assistant");
      try {
        const operatorLocale = preferredLanguage(c.req.header("accept-language"));
        return c.json(await draftReply({ sql, models: s.models, log: s.log }, { conversation: conv, assistant, signal: c.req.raw.signal, operatorLocale, followUp: query.followUp === "true" }));
      } catch (err) {
        if (err instanceof DraftUnavailable) throw err.modelFailed ? new ApiError(ErrorCode.ModelUnavailable, err.message) : conflictBecause(err.message, err.reason);
        throw err;
      }
    });

  route(app, {
      method: "post", path: "/v1/admin/conversations/{id}/release", tag: A, summary: "Hand the conversation back to the assistant",
      description:
        "With `resolve: true` (default) the handoff leaves the inbox; with false it goes back to the waiting queue. " +
        "Either way the widget stops waiting and tells the visitor (`handoffEnded` on the conversation).",
      auth: "admin", body: ReleaseRequest, response: { status: 200, schema: AdminConversation },
    },
    async (c, { body }) => {
      const { conv, row } = await locked(c, async (tx, conv) => {
        const [row] = await tx<ConversationRow[]>`
          UPDATE conversations SET mode = 'assistant', assignee_id = NULL, assignee_key_id = NULL, assignee_key_at = NULL, assignee_name = NULL, assigned_at = NULL,
            handoff_resolved_at = ${body.resolve ? tx`now()` : null}, handoff_released_at = ${body.resolve ? null : tx`now()`},
            handoff_wait_ended_at = CASE WHEN ${tx.unsafe(VISITOR_WAITING)} THEN now() ELSE handoff_wait_ended_at END
          WHERE tenant_id = ${conv.tenant_id} AND id = ${conv.id} RETURNING *, ${tx.unsafe(COUNT)}`;
        // The visitor no longer waits (closed, or handed back): no limit runs on.
        await endWait(tx, conv.id);
        return { conv, row };
      });
      // Also when nobody had joined: the visitor is no longer waiting.
      if (conv.mode === "human" || handoffEnded(conv) !== handoffEnded(row!)) await announce(row!);
      return c.json(toAdminConversation(row!));
    });
}
