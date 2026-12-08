/**
 * Telegram through the Bot API, by webhook only (never long polling on a shared server). Merged from the owner's
 * Telegram bot (gram-tg): the secret-token check in constant time, setWebhook with `allowed_updates` and one
 * connection at a time (updates of a chat arrive in order), link previews off, 400/401/403 as permanent failures and
 * 429 waiting for `retry_after`.
 *
 * Formats (Telegram's documentation, https://core.telegram.org/bots/api):
 * - Update, Message, CallbackQuery: #update, #message, #callbackquery
 * - the webhook and its secret token (X-Telegram-Bot-Api-Secret-Token): #setwebhook
 * - sendMessage with parse_mode HTML and an inline keyboard: #sendmessage, #html-style, #inlinekeyboardmarkup
 * - answering a button in the webhook's own answer: #making-requests-when-getting-updates
 * - limits: https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this [U: ~30/s per bot, ~1/s per chat]
 */
import type { ChannelAdapter, InboundKind, InboundMessage, SendResult } from "../adapter.js";
import { retryableStatus } from "../adapter.js";
import { callProvider, networkFailure, providerText, sameSecret, str } from "./http.js";

export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";
/** sendMessage takes at most 4096 characters of text (after entities are parsed). */
export const TELEGRAM_TEXT_MAX = 4096;
/** callback_data holds 1–64 bytes: an opaque id fits, a visitor's words may not (and never travel there). */
const CALLBACK_DATA_MAX = 64;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});

const UNREAD: [string, InboundKind][] = [
  ["photo", "image"],
  ["sticker", "sticker"],
  ["animation", "video"],
  ["video", "video"],
  ["video_note", "video"],
  ["voice", "audio"],
  ["audio", "audio"],
  ["document", "file"],
  ["location", "location"],
  ["venue", "location"],
  ["contact", "contact"],
];

function apiUrl(settings: Record<string, string | number | boolean | null>, token: string, method: string): string {
  const base = str(settings.apiBaseUrl, "https://api.telegram.org").replace(/\/+$/, "");
  return `${base}/bot${token}/${method}`;
}

/** The chat a thread's address sends to: a private chat's id, or the group's part of `group:user`. */
const chatOf = (address: string) => address.split(":")[0]!;

export const telegram: ChannelAdapter = {
  id: "telegram",
  title: "Telegram (Bot API)",
  docsUrl: "https://core.telegram.org/bots/api",
  fields: [
    { name: "botToken", kind: "secret", label: "Bot token", required: true, default: null, help: "From @BotFather (/newbot). Paste it here only, never in chat or mail." },
    { name: "webhookSecret", kind: "generated", label: "Webhook secret", required: true, default: null, shown: false, help: "Sent by Telegram with every call; set by Register." },
    { name: "apiBaseUrl", advanced: true, kind: "url", label: "Bot API address", required: true, default: "https://api.telegram.org", help: "Telegram's, or your own Bot API server." },
    { name: "groups", kind: "boolean", label: "Answer in groups", required: false, default: false, help: "Off: private chats only. On: in groups the bot answers only when mentioned or replied to (keep its privacy mode on)." },
    { name: "botUsername", kind: "readonly", label: "Bot user name", required: false, default: null, help: "Read from Telegram by Register." },
    { name: "botId", kind: "readonly", label: "Bot id", required: false, default: null, help: "Read from Telegram by Register." },
  ],
  capabilities: () => ({ maxText: TELEGRAM_TEXT_MAX, markup: "html", replyWindowHours: null, buttons: 6, perSecond: 25, perChatPerSecond: 1, register: true, simulate: false }),
  verify: (req, conn) => sameSecret(req.headers.get(TELEGRAM_SECRET_HEADER), conn.secrets.webhookSecret),
  parse: (req, conn) => {
    let update: Obj;
    try {
      update = obj(JSON.parse(new TextDecoder().decode(req.body)));
    } catch {
      return { messages: [] };
    }
    const updateId = Number(update.update_id);
    if (!Number.isSafeInteger(updateId)) return { messages: [] };
    // Repeats of a call carry the same update_id: it is the message's id for the core.
    const id = String(updateId);
    const groups = conn.settings.groups === true;
    const username = str(conn.settings.botUsername).toLowerCase();
    const botId = str(conn.settings.botId);

    const cb = obj(update.callback_query);
    if (update.callback_query) {
      const from = obj(cb.from);
      const chat = obj(obj(cb.message).chat);
      const data = str(cb.data);
      const answer = { body: JSON.stringify({ method: "answerCallbackQuery", callback_query_id: str(cb.id) }), contentType: "application/json" };
      if (from.is_bot === true || !data || data.length > CALLBACK_DATA_MAX) return { messages: [], response: answer };
      const isPrivate = str(chat.type) === "private";
      if (!isPrivate && !groups) return { messages: [], response: answer };
      const address = isPrivate ? str(chat.id) : `${str(chat.id)}:${str(from.id)}`;
      if (!str(chat.id)) return { messages: [], response: answer };
      return { messages: [{ id, address, name: personName(from), kind: "choice", text: data, sentAt: new Date() }], response: answer };
    }

    // Edited messages, channel posts and member changes are not questions.
    const m = obj(update.message);
    if (!update.message) return { messages: [] };
    const from = obj(m.from);
    const chat = obj(m.chat);
    if (from.is_bot === true || !str(chat.id)) return { messages: [] };
    const type = str(chat.type);
    const isPrivate = type === "private";
    if (!isPrivate && !(groups && (type === "group" || type === "supergroup"))) return { messages: [] };
    let text = typeof m.text === "string" ? m.text : null;
    if (!isPrivate) {
      // In a group only a message to the bot is read: it names the bot, or replies to one of its messages.
      const mentioned = !!username && (text ?? "").toLowerCase().includes(`@${username}`);
      const replyToBot = !!botId && str(obj(obj(m.reply_to_message).from).id) === botId;
      if (!mentioned && !replyToBot) return { messages: [] };
      if (text && username) text = text.replace(new RegExp(`@${username.replace(/[^a-z0-9_]/g, "")}\\b`, "gi"), "").trim();
    }
    const address = isPrivate ? str(chat.id) : `${str(chat.id)}:${str(from.id)}`;
    const seconds = Number(m.date);
    const sentAt = Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date();
    const base = { id, address, name: personName(from), sentAt };
    let msg: InboundMessage;
    if (text !== null) {
      // /start (the chat's start button) and /help open the chat: the greeting answers them. Another command is read as words.
      const command = /^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
      if (command && (command[1]!.toLowerCase() === "start" || command[1]!.toLowerCase() === "help")) msg = { ...base, kind: "start", text: null };
      else msg = { ...base, kind: "text", text: command ? (command[2] ?? command[1]!).trim() : text };
    } else {
      const kind = UNREAD.find(([k]) => m[k] !== undefined)?.[1] ?? "other";
      msg = { ...base, kind, text: null };
    }
    return { messages: [msg] };
  },
  send: async (conn, msg, signal): Promise<SendResult> => {
    const token = conn.secrets.botToken;
    if (!token) return { ok: false, retry: false, error: "no bot token" };
    const keyboard = (msg.choices ?? []).filter((c) => Buffer.byteLength(c.id) <= CALLBACK_DATA_MAX).map((c) => [{ text: c.label.slice(0, 64), callback_data: c.id }]);
    let res;
    try {
      res = await callProvider(
        conn,
        apiUrl(conn.settings, token, "sendMessage"),
        {
          method: "POST",
          json: {
            chat_id: chatOf(msg.address),
            text: msg.text,
            parse_mode: "HTML",
            // The text is the assistant's: an address in it must not make Telegram fetch a third party's page.
            link_preview_options: { is_disabled: true },
            ...(keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {}),
          },
        },
        signal,
      );
    } catch (err) {
      return networkFailure(err, conn.allowPrivate);
    }
    const body = obj(res.json);
    if (res.status >= 200 && res.status < 300 && body.ok === true) return { ok: true, id: str(obj(body.result).message_id) || null };
    const code = Number(body.error_code ?? res.status);
    const error = `HTTP ${res.status}: ${providerText(body.description ?? "")}`;
    if (code === 429) {
      const after = Number(obj(body.parameters).retry_after);
      return { ok: false, retry: true, retryAfterMs: Number.isFinite(after) ? after * 1000 : undefined, error };
    }
    // Blocked by the person, or the bot was removed from the chat.
    if (code === 403) return { ok: false, retry: false, optedOut: true, error };
    if (retryableStatus(res.status) && code !== 400 && code !== 401 && code !== 404) return { ok: false, retry: true, error };
    return { ok: false, retry: false, error };
  },
  register: async (conn, signal) => {
    const token = conn.secrets.botToken;
    if (!token) return { ok: false, code: "missing_fields", detail: "botToken" };
    if (!/^https:\/\//i.test(conn.webhookUrl)) return { ok: false, code: "not_https", detail: "Telegram calls https:// addresses only: set PUBLIC_BASE_URL to the server's public https address." };
    try {
      const me = await callProvider(conn, apiUrl(conn.settings, token, "getMe"), { method: "GET" }, signal);
      const bot = obj(obj(me.json).result);
      if (me.status !== 200 || obj(me.json).ok !== true) return { ok: false, code: "refused", detail: `HTTP ${me.status}: ${providerText(obj(me.json).description ?? "")}` };
      const res = await callProvider(
        conn,
        apiUrl(conn.settings, token, "setWebhook"),
        {
          method: "POST",
          json: {
            url: conn.webhookUrl,
            secret_token: conn.secrets.webhookSecret,
            allowed_updates: ["message", "callback_query"],
            drop_pending_updates: false,
            // One call at a time: a chat's messages arrive in the order they were written.
            max_connections: 1,
          },
        },
        signal,
      );
      if (res.status !== 200 || obj(res.json).ok !== true) return { ok: false, code: "refused", detail: `HTTP ${res.status}: ${providerText(obj(res.json).description ?? "")}` };
      return { ok: true, code: null, detail: str(bot.username) ? `@${str(bot.username)}` : null, settings: { botUsername: str(bot.username) || null, botId: str(bot.id) || null } };
    } catch (err) {
      const f = networkFailure(err, conn.allowPrivate);
      return { ok: false, code: "unreachable", detail: f.ok ? null : f.error };
    }
  },
  check: async (conn, signal) => {
    const token = conn.secrets.botToken;
    if (!token) return { ok: false, code: "missing_fields", detail: "botToken" };
    try {
      const me = await callProvider(conn, apiUrl(conn.settings, token, "getMe"), { method: "GET" }, signal);
      if (me.status === 200 && obj(me.json).ok === true) return { ok: true, code: null, detail: `@${str(obj(obj(me.json).result).username)}` };
      return { ok: false, code: "refused", detail: `HTTP ${me.status}: ${providerText(obj(me.json).description ?? "")}` };
    } catch (err) {
      const f = networkFailure(err, conn.allowPrivate);
      return { ok: false, code: "unreachable", detail: f.ok ? null : f.error };
    }
  },
};

function personName(from: Obj): string | null {
  const name = [str(from.first_name), str(from.last_name)].filter(Boolean).join(" ").trim();
  return name || (str(from.username) ? `@${str(from.username)}` : null);
}
