/**
 * Channels beyond the widget (1.0.44): a widget of kind `channel` answers on a messaging service (a chat app)
 * through an adapter. These are the admin API's shapes; nothing here names a provider: each adapter describes
 * its own connection fields (ChannelField), so a console draws one form for every adapter.
 */
import { z } from "zod";
import { because, isStorableText, STORABLE_TEXT_HINT } from "./text.js";

const Id = z.string().min(1).max(64);
const Timestamp = z.string();

/** What a widget is: a chat on a website (the default), or a channel on a messaging service. */
export const WidgetKind = z.enum(["website", "channel"]);
export type WidgetKind = z.infer<typeof WidgetKind>;

/**
 * One connection field an adapter asks for. `secret`: write-only (never returned, only whether it is set).
 * `generated`: made by the server when the connection is created; shown to copy at the provider when
 * `shown`, else only used by the server. `readonly`: filled by the server (by registering, say).
 */
export const ChannelFieldKind = z.enum(["text", "secret", "url", "number", "boolean", "choice", "generated", "readonly"]);
export const ChannelField = z.object({
  name: z.string(),
  kind: ChannelFieldKind,
  /** A short label, English (the console translates it). */
  label: z.string(),
  required: z.boolean(),
  default: z.union([z.string(), z.number(), z.boolean()]).nullable(),
  /** For `choice`. */
  options: z.array(z.string()).optional(),
  /** For `generated`: whether the value is shown to copy at the provider. */
  shown: z.boolean().optional(),
  /** One line on what to enter, English. */
  help: z.string().nullable(),
  /** Rarely changed (a gateway's address, an API version): a console may fold it under advanced settings. */
  advanced: z.boolean().optional(),
});
export type ChannelField = z.infer<typeof ChannelField>;

/** What a channel can carry: the console and the core read them. */
export const ChannelCapabilities = z.object({
  /** Longest text of one outgoing message, in UTF-16 units. */
  maxText: z.number().int(),
  /** How bold, italic and links are written: `plain` (none), `stars` (*bold* _italic_), `html` (a small HTML subset). */
  markup: z.enum(["plain", "stars", "html"]),
  /** Hours after the person's last message during which replies may be sent; null = no window. */
  replyWindowHours: z.number().nullable(),
  /** Buttons one message may carry (0 = choices become a numbered list). */
  buttons: z.number().int(),
  /** Outgoing messages per second for the whole connection, and per chat. */
  perSecond: z.number(),
  perChatPerSecond: z.number().nullable(),
  /** Whether the server can set its own address at the provider (`POST …/channel/register`). */
  register: z.boolean(),
  /** Whether messages can be played as if the provider sent them (`POST …/channel/simulate`): the simulator. */
  simulate: z.boolean(),
});
export type ChannelCapabilities = z.infer<typeof ChannelCapabilities>;

export const ChannelAdapterInfo = z.object({
  id: z.string(),
  title: z.string(),
  /** The provider's documentation of the format the adapter speaks. */
  docsUrl: z.string(),
  fields: z.array(ChannelField),
  capabilities: ChannelCapabilities,
});
export type ChannelAdapterInfo = z.infer<typeof ChannelAdapterInfo>;
export const ChannelAdapterList = z.object({ items: z.array(ChannelAdapterInfo) });

const SettingValue = z.union([z.string().max(2048), z.number(), z.boolean(), z.null()]);
const ChannelText = z.string().trim().max(2048).refine(isStorableText, because(STORABLE_TEXT_HINT, "text_unstorable"));

/** Create or change a widget's connection (`PUT /v1/admin/widgets/{id}/channel`). */
export const ChannelConnectionInput = z.object({
  /** An adapter id from `GET /v1/admin/channels/adapters`. Changing it starts the connection again (new generated values). */
  provider: z.string().min(1).max(40),
  /** Off by default: the provider's calls are refused and nothing is sent until it is on. */
  enabled: z.boolean().default(false),
  /** The adapter's non-secret fields; one left out keeps its saved value (or its default). */
  settings: z.record(z.string().max(64), SettingValue).default({}),
  /** Secret fields: a value replaces the saved one, `null` clears it, one left out is kept. Never returned. */
  secrets: z.record(z.string().max(64), ChannelText.nullable()).default({}),
});
export type ChannelConnectionInput = z.infer<typeof ChannelConnectionInput>;

export const ChannelStatus = z.object({
  lastInAt: Timestamp.nullable(),
  lastOutAt: Timestamp.nullable(),
  lastError: z.string().nullable(),
  lastErrorAt: Timestamp.nullable(),
  /** Messages sent since the first day of this month (UTC): the provider may bill past a free number. */
  sentThisMonth: z.number().int(),
  /** Outgoing texts kept until the person writes again (the reply window had closed), and texts that failed. */
  kept: z.number().int(),
  failed: z.number().int(),
});
export type ChannelStatus = z.infer<typeof ChannelStatus>;

export const ChannelConnection = z.object({
  widgetId: Id,
  provider: z.string(),
  enabled: z.boolean(),
  settings: z.record(z.string(), SettingValue),
  /** Each secret field: whether a value is saved. */
  secrets: z.record(z.string(), z.boolean()),
  /** Secret fields saved under another SECRET_KEY: enter them again. */
  secretsUnreadable: z.boolean(),
  /** Generated fields the console shows to copy at the provider (a verify token, say). */
  generated: z.record(z.string(), z.string()),
  /** The address the provider calls (this server's PUBLIC_BASE_URL). */
  webhookUrl: z.string(),
  /** Missing required fields, by name. */
  missing: z.array(z.string()),
  status: ChannelStatus,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ChannelConnection = z.infer<typeof ChannelConnection>;

/** The result of registering, checking or testing a connection at the provider. */
export const ChannelActionResult = z.object({
  ok: z.boolean(),
  /** A stable code when it failed (`unreachable`, `refused`, `not_supported`, `window_closed`, `disabled`, `missing_fields`…). */
  code: z.string().nullable(),
  /** What the provider said, without secrets. */
  detail: z.string().nullable(),
});
export type ChannelActionResult = z.infer<typeof ChannelActionResult>;

export const ChannelTestRequest = z.object({
  /** The address to send to, as the provider names it (a phone number in international format, a chat id). */
  to: z.string().trim().min(1).max(64),
  text: ChannelText.pipe(z.string().min(1)).optional(),
});

/** A message played as if the provider had sent it (simulator connections only): for demos and tests. */
export const ChannelSimulateRequest = z.object({
  from: z.string().trim().min(1).max(64),
  name: z.string().trim().max(100).nullable().default(null),
  text: z.string().max(4096).refine(isStorableText, because(STORABLE_TEXT_HINT, "text_unstorable")).nullable().default(null),
  /** A kind the first version does not read (`image`, `audio`…), to see the polite line; absent = text. */
  kind: z.string().max(20).optional(),
});

/** One person on a channel widget (search by address: GET /v1/admin/channels/threads). */
export const ChannelThread = z.object({
  id: Id,
  widgetId: Id,
  /** The conversations' subject: `channel:<thread id>` (the address is never in it). */
  subjectId: z.string(),
  provider: z.string(),
  /** The person's address at the provider: only for those who may reply to visitors. */
  address: z.string().nullable(),
  displayName: z.string().nullable(),
  conversationId: Id.nullable(),
  lastInAt: Timestamp.nullable(),
  /** When the person asked to receive nothing more, or the provider said they blocked the channel; null otherwise. */
  optedOutAt: Timestamp.nullable(),
});
export type ChannelThread = z.infer<typeof ChannelThread>;
export const ChannelThreadList = z.object({ items: z.array(ChannelThread) });
export const ChannelThreadQuery = z.object({ address: z.string().trim().min(3).max(64) });

export const ChannelOutgoingState = z.enum(["waiting", "sent", "failed", "kept"]);
/** One outgoing text of a conversation and how it went. */
export const ChannelOutgoing = z.object({
  id: Id,
  /** What it carries: `answer`, `reply` (a person), `handoff`, `failed`, `busy`, `unread`, `released`, `greeting`, `stopped`. */
  kind: z.string(),
  text: z.string(),
  state: ChannelOutgoingState,
  attempts: z.number().int(),
  error: z.string().nullable(),
  createdAt: Timestamp,
  sentAt: Timestamp.nullable(),
});
export type ChannelOutgoing = z.infer<typeof ChannelOutgoing>;
/** GET /v1/admin/conversations/{id}/channel: the person, counts, and a page of the outgoing texts (oldest first). */
export const ConversationChannel = z.object({
  thread: ChannelThread,
  /** True when replies wait for the person to write again (the provider's reply window closed). */
  waitingForContact: z.boolean(),
  /** Outgoing texts of the conversation that could not be delivered. */
  failed: z.number().int(),
  items: z.array(ChannelOutgoing),
  /** Pass as `cursor` for the next page; null on the last. */
  nextCursor: z.string().nullable(),
});
export const ConversationChannelQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().regex(/^\d{1,19}$/).optional(),
});
export type ConversationChannel = z.infer<typeof ConversationChannel>;

/** The mark a conversation of a channel widget carries in the admin API: which channel, in place of "anonymous". */
export const ChannelMark = z.object({ provider: z.string(), threadId: Id });
