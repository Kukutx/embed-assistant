/**
 * Channels: the address each provider calls (one per channel widget, the widget's id in the path), and the admin API
 * a console uses to connect a channel, check it, and see what was sent. Every feature is an API; pages stay thin.
 */
import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  ChannelActionResult,
  ChannelAdapterList,
  ChannelConnection,
  ChannelConnectionInput,
  ChannelList,
  ChannelSimulateRequest,
  ChannelTestRequest,
  ChannelThreadList,
  ChannelThreadQuery,
  ConversationChannel,
  ConversationChannelQuery,
  type ChannelThread,
} from "@embed-assistant/protocol";
import { can } from "../../auth/permissions.js";
import type { Connection } from "../../channels/adapter.js";
import { adapterInfo, adapterOf, ADAPTERS } from "../../channels/adapters/index.js";
import { hmacSha256Hex } from "../../channels/adapters/http.js";
import { SIMULATOR_SIGNATURE } from "../../channels/adapters/simulator.js";
import { subjectOf } from "../../channels/core.js";
import { getConnection, missingFields, resolveConnection, saveConnection, saveLearned, toChannelConnection, type ConnectionRow } from "../../channels/store.js";
import { getWidget, listWidgets, toWidget, type WidgetRow } from "../../db/store.js";
import { badRequest, conflictBecause, notFound } from "../../lib/errors.js";
import { iso, isoOrNull } from "../../lib/time.js";
import { param, route } from "../define.js";
import type { AppEnv, Services } from "../env.js";

const A = "Admin: channels";

interface ThreadRowLite {
  id: string;
  widget_id: string;
  address: string;
  display_name: string | null;
  conversation_id: string | null;
  last_in_at: Date | null;
  opted_out_at: Date | null;
  provider: string;
}

export function channelRoutes(app: Hono<AppEnv>, s: Services): void {
  const { sql } = s;
  const tid = (c: Context<AppEnv>) => c.get("tenantId");
  const deps = () => ({ key: s.secretsKey, publicBaseUrl: s.cfg.PUBLIC_BASE_URL, allowPrivate: s.cfg.OUTBOUND_ALLOW_PRIVATE_NETWORKS, log: s.log });
  /** Only people who may reply to visitors see a person's address (a phone number). */
  const mayReply = (c: Context<AppEnv>) => can(c.get("actor").role, "conversations:reply");
  const toThread = (r: ThreadRowLite, showAddress: boolean): ChannelThread => ({
    id: r.id,
    widgetId: r.widget_id,
    subjectId: subjectOf(r.id),
    provider: r.provider,
    address: showAddress ? r.address : null,
    displayName: showAddress ? r.display_name : null,
    conversationId: r.conversation_id,
    lastInAt: isoOrNull(r.last_in_at),
    optedOutAt: isoOrNull(r.opted_out_at),
  });

  // ------------------------------------------------------------------ the provider's calls

  const raw = async (c: Context<AppEnv>, method: "GET" | "POST") => ({
    method,
    url: new URL(c.req.url),
    headers: c.req.raw.headers,
    body: method === "POST" ? new Uint8Array(await c.req.arrayBuffer()) : new Uint8Array(),
  });
  const reply = (c: Context<AppEnv>, r: { status: number; body: string; contentType: string }) =>
    c.body(r.body, r.status as 200, { "content-type": r.contentType, "cache-control": "no-store" });

  route(
    app,
    {
      method: "get",
      path: "/v1/channels/{widgetId}/webhook",
      tag: "Channels",
      summary: "A provider's first handshake",
      description: "Answers the provider's verification request (WhatsApp: `hub.mode`, `hub.verify_token`, `hub.challenge`) with the challenge when the token matches; 403 otherwise, 404 for an unknown or disabled channel.",
      auth: "none",
      response: { status: 200, description: "The challenge, as text", contentType: "text/plain" },
    },
    async (c) => reply(c, await channelsOf(s).receive(param(c, "widgetId"), await raw(c, "GET"))),
  );

  route(
    app,
    {
      method: "post",
      path: "/v1/channels/{widgetId}/webhook",
      tag: "Channels",
      summary: "Messages from a provider",
      description:
        "The address a messaging provider calls with incoming messages. The call is checked first (a signature or a secret token, by the " +
        "connection's adapter: 401 when it does not match), every message is stored (a repeated call is dropped by the message's id), and " +
        "only then answered; the answers follow on the provider's API. 404 for an unknown or disabled channel, 503 while its secrets cannot be read.",
      auth: "none",
      rawBody: ["application/json"],
      response: { status: 200, description: "Stored" },
    },
    async (c) => reply(c, await channelsOf(s).receive(param(c, "widgetId"), await raw(c, "POST"))),
  );

  // ------------------------------------------------------------------ admin

  async function channelWidget(c: Context<AppEnv>): Promise<WidgetRow> {
    const w = await getWidget(sql, tid(c), param(c, "id"));
    if (!w) throw notFound("widget");
    if ((w.kind ?? "website") !== "channel") throw conflictBecause("this widget is a website widget; channels connect to widgets of kind channel", "not_a_channel");
    return w;
  }

  async function connectionOf(c: Context<AppEnv>): Promise<{ widget: WidgetRow; row: ConnectionRow; conn: Connection; adapter: NonNullable<ReturnType<typeof adapterOf>> }> {
    const widget = await channelWidget(c);
    const row = await getConnection(sql, widget.tenant_id, widget.id);
    if (!row) throw notFound("channel connection");
    const adapter = adapterOf(row.provider);
    if (!adapter) throw conflictBecause(`this server has no adapter "${row.provider}"`, "unknown_provider");
    const conn = resolveConnection(adapter, row, deps());
    if (!conn) throw conflictBecause("the connection's secrets were saved under another SECRET_KEY: enter them again", "secret_unreadable");
    return { widget, row, conn, adapter };
  }

  route(app, { method: "get", path: "/v1/admin/channels/adapters", tag: A, summary: "Channel adapters of this server", description: "Each adapter's connection fields (to draw one form for all) and capabilities.", auth: "admin", response: { status: 200, schema: ChannelAdapterList } },
    async (c) => c.json({ items: ADAPTERS.map(adapterInfo) }));

  route(app, { method: "get", path: "/v1/admin/widgets/{id}/channel", tag: A, summary: "A channel widget's connection", auth: "admin", response: { status: 200, schema: ChannelConnection } },
    async (c) => {
      const widget = await channelWidget(c);
      const row = await getConnection(sql, widget.tenant_id, widget.id);
      if (!row) throw notFound("channel connection");
      const adapter = adapterOf(row.provider);
      if (!adapter) throw conflictBecause(`this server has no adapter "${row.provider}"`, "unknown_provider");
      return c.json(await toChannelConnection(sql, row, adapter, deps()));
    });

  route(app, {
      method: "put", path: "/v1/admin/widgets/{id}/channel", tag: A, summary: "Connect a channel widget",
      description:
        "Creates or changes the connection: the adapter (`provider`), on or off, settings and secrets (write-only: a value replaces, null clears, " +
        "one left out is kept). Generated values (a verify token, a webhook secret) are made on creation and when the provider changes. " +
        "A connection with required fields missing cannot be switched on (409 `missing_fields`).",
      auth: "admin", body: ChannelConnectionInput, response: { status: 200, schema: ChannelConnection },
    },
    async (c, { body }) => {
      const widget = await channelWidget(c);
      const adapter = adapterOf(body.provider);
      if (!adapter) throw badRequest("invalid body", [{ path: "provider", message: `one of ${ADAPTERS.map((a) => a.id).join(", ")}`, code: "custom", reason: "channel_provider" }]);
      const row = await sql.begin(async (tx) => {
        const saved = await saveConnection(tx, s.secretsKey, widget, adapter, body, s.log);
        const conn = resolveConnection(adapter, saved, deps());
        const missing = missingFields(adapter, conn?.settings ?? {}, conn?.secrets ?? null);
        if (body.enabled && missing.length) throw conflictBecause(`fill in ${missing.join(", ")} before switching the channel on`, "missing_fields", { fields: missing });
        return saved;
      });
      return c.json(await toChannelConnection(sql, row, adapter, deps()));
    });

  route(app, {
      method: "post", path: "/v1/admin/widgets/{id}/channel/register", tag: A, summary: "Set this server's address at the provider",
      description: "For adapters that can (`capabilities.register`; Telegram: setWebhook with the secret token). Others are set in the provider's own console with `webhookUrl`.",
      auth: "admin", response: { status: 200, schema: ChannelActionResult },
    },
    async (c) => {
      const { widget, conn, adapter } = await connectionOf(c);
      if (!adapter.register) return c.json({ ok: false, code: "not_supported", detail: "set the address in the provider's console" });
      const r = await adapter.register(conn, c.req.raw.signal);
      if (r.ok && r.settings) await saveLearned(sql, widget.id, r.settings);
      return c.json({ ok: r.ok, code: r.code, detail: r.detail });
    });

  route(app, { method: "post", path: "/v1/admin/widgets/{id}/channel/check", tag: A, summary: "Check that the provider can be reached with these settings", auth: "admin", response: { status: 200, schema: ChannelActionResult } },
    async (c) => {
      const { conn, adapter } = await connectionOf(c);
      if (!adapter.check) return c.json({ ok: false, code: "not_supported", detail: null });
      const r = await adapter.check(conn, c.req.raw.signal);
      return c.json({ ok: r.ok, code: r.code, detail: r.detail });
    });

  route(app, {
      method: "post", path: "/v1/admin/widgets/{id}/channel/test", tag: A, summary: "Send a test message",
      description: "Sends one text to `to` now, outside any conversation. Where the provider has a reply window, the person must have written in it first (`window_closed`).",
      auth: "admin", body: ChannelTestRequest, response: { status: 200, schema: ChannelActionResult },
    },
    async (c, { body }) => {
      const { widget, conn, adapter } = await connectionOf(c);
      const r = await channelsOf(s).test(widget, adapter, conn, body.to, body.text ?? "Test message from the assistant's console.");
      return c.json(r.ok ? { ok: true, code: null, detail: null } : { ok: false, code: r.windowClosed ? "window_closed" : r.optedOut ? "opted_out" : r.retry ? "unreachable" : "refused", detail: r.error });
    });

  route(app, {
      method: "post", path: "/v1/admin/widgets/{id}/channel/simulate", tag: A, summary: "Play an incoming message (simulator connections)",
      description: "Stores a message as if the provider had sent it, signed with the simulator's secret: for demos and tests with no outside account.",
      auth: "admin", body: ChannelSimulateRequest, response: { status: 200, schema: z.object({ status: z.number().int() }) },
    },
    async (c, { body }) => {
      const { widget, conn, adapter } = await connectionOf(c);
      if (!adapter.capabilities(conn).simulate) throw conflictBecause("only a simulator connection plays messages", "not_simulator");
      const payload = JSON.stringify({ messages: [{ id: `sim-${crypto.randomUUID()}`, from: body.from, name: body.name, text: body.text, kind: body.kind ?? "text" }] });
      const bytes = new TextEncoder().encode(payload);
      const r = await channelsOf(s).receive(widget.id, {
        method: "POST",
        url: new URL(conn.webhookUrl),
        headers: new Headers({ [SIMULATOR_SIGNATURE]: `sha256=${hmacSha256Hex(conn.secrets.secret ?? "", bytes)}` }),
        body: bytes,
      });
      return c.json({ status: r.status });
    });

  route(app, {
      method: "get", path: "/v1/admin/channels/threads", tag: A, summary: "Find a person by their address on a channel",
      description: "Search by a phone number or chat id (exact, or its last digits). Needs `conversations:reply` (the addresses are shown). Erase a person with DELETE /v1/admin/subjects/{subjectId}.",
      auth: "admin", query: ChannelThreadQuery, response: { status: 200, schema: ChannelThreadList },
    },
    async (c, { query }) => {
      const q = query.address.replace(/[\s()-]/g, "");
      const rows = await sql<ThreadRowLite[]>`
        SELECT t.id, t.widget_id, t.address, t.display_name, t.conversation_id, t.last_in_at, t.opted_out_at, cc.provider
        FROM channel_threads t JOIN channel_connections cc ON cc.widget_id = t.widget_id
        WHERE t.tenant_id = ${tid(c)} AND (t.address = ${q} OR replace(t.address, '+', '') = ${q.replace(/^\+/, "")} OR t.address LIKE ${`%${q.replace(/[%_\\]/g, "")}`})
        ORDER BY t.updated_at DESC LIMIT 20`;
      return c.json({ items: rows.map((r) => toThread(r, true)) });
    });

  route(app, {
      method: "get", path: "/v1/admin/conversations/{id}/channel", tag: A, summary: "A conversation's channel: the person and each outgoing text",
      description:
        "The state of each text sent to the person (`waiting`, `sent`, `failed`, `kept` until they write again), oldest first, a page at a time " +
        "(`limit`, `cursor` from `nextCursor`); `waitingForContact` and `failed` count the whole conversation. The address and display name only for those who may reply.",
      auth: "admin", query: ConversationChannelQuery, response: { status: 200, schema: ConversationChannel },
    },
    async (c, { query }) => {
      const [t] = await sql<ThreadRowLite[]>`
        SELECT t.id, t.widget_id, t.address, t.display_name, t.conversation_id, t.last_in_at, t.opted_out_at, cc.provider
        FROM conversations cv JOIN channel_threads t ON cv.subject_id = 'channel:' || t.id AND t.tenant_id = cv.tenant_id
          JOIN channel_connections cc ON cc.widget_id = t.widget_id
        WHERE cv.tenant_id = ${tid(c)} AND cv.id = ${param(c, "id")}`;
      if (!t) throw notFound("channel conversation");
      const [counts] = await sql<{ kept: string; failed: string }[]>`
        SELECT count(*) FILTER (WHERE state = 'kept') AS kept, count(*) FILTER (WHERE state = 'failed') AS failed
        FROM channel_outbound WHERE tenant_id = ${tid(c)} AND conversation_id = ${param(c, "id")}`;
      const out = await sql<{ id: string; seq: string; kind: string; text: string; state: "waiting" | "sent" | "failed" | "kept"; attempts: number; error: string | null; created_at: Date; sent_at: Date | null }[]>`
        SELECT id, seq, kind, text, state, attempts, error, created_at, sent_at FROM channel_outbound
        WHERE tenant_id = ${tid(c)} AND conversation_id = ${param(c, "id")} ${query.cursor ? sql`AND seq > ${query.cursor}` : sql``}
        ORDER BY seq LIMIT ${query.limit + 1}`;
      const page = out.slice(0, query.limit);
      return c.json({
        thread: toThread(t, mayReply(c)),
        waitingForContact: Number(counts?.kept ?? 0) > 0,
        failed: Number(counts?.failed ?? 0),
        items: page.map((o) => ({ id: o.id, kind: o.kind, text: o.text, state: o.state, attempts: o.attempts, error: o.error, createdAt: iso(o.created_at), sentAt: isoOrNull(o.sent_at) })),
        nextCursor: out.length > query.limit ? String(page.at(-1)!.seq) : null,
      });
    });

  route(app, {
      method: "get", path: "/v1/admin/channels", tag: A, summary: "Channel widgets and their connections",
      description: "Every channel widget of the organisation with its connection (null: not connected yet), in one answer: what a Channels page lists.",
      auth: "admin", response: { status: 200, schema: ChannelList },
    },
    async (c) => {
      const widgetRows = await listWidgets(sql, tid(c), "channel");
      const items = await Promise.all(
        widgetRows.map(async (w) => {
          const row = await getConnection(sql, w.tenant_id, w.id);
          const adapter = row ? adapterOf(row.provider) : null;
          return { widget: toWidget(w, s.secretsKey), connection: row && adapter ? await toChannelConnection(sql, row, adapter, deps()) : null };
        }),
      );
      return c.json({ items });
    });
}

function channelsOf(s: Services) {
  if (!s.channels) throw new Error("channels are not set up on this server");
  return s.channels;
}
