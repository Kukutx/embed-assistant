/**
 * WhatsApp through Meta's Cloud API format: a company's own Meta app, a partner gateway that speaks the same format,
 * or Proxima as a Tech Provider. The provider's address, the API version, the path of the send call, the header the
 * token travels in and the way a call is verified are settings, so one adapter covers all three.
 *
 * Formats (Meta's documentation):
 * - incoming calls: https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/payload-examples
 * - their signature (X-Hub-Signature-256, HMAC-SHA256 of the body with the app secret):
 *   https://developers.facebook.com/docs/graph-api/webhooks/getting-started#validate-payloads
 * - the first handshake (hub.mode, hub.verify_token, hub.challenge): same page, "Verification Requests"
 * - sending a text: https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages
 * - error codes: https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes
 */
import type { ChannelAdapter, InboundKind, InboundMessage, SendResult } from "../adapter.js";
import { retryableStatus } from "../adapter.js";
import { callProvider, hmacSha256Hex, networkFailure, providerText, retryAfterMs, sameSecret, str } from "./http.js";

/** Meta's error codes that mean: wait and try again (limits, a temporary failure). */
const RETRY_CODES = new Set([1, 2, 4, 17, 341, 613, 80007, 130429, 131000, 131016, 131056, 133004]);
/** Re-engagement: more than 24 hours since the person last wrote. The text is kept for their next message. */
const WINDOW_CLOSED = 131047;
/** The person stopped receiving the business's messages (the service told us). */
const OPTED_OUT_CODES = new Set([131050]);

const KIND_OF: Record<string, InboundKind> = {
  image: "image",
  sticker: "sticker",
  audio: "audio",
  video: "video",
  document: "file",
  location: "location",
  contacts: "contact",
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? (v as Obj[]) : []);

function messagesUrl(settings: Record<string, string | number | boolean | null>): string {
  const base = str(settings.apiBaseUrl, "https://graph.facebook.com").replace(/\/+$/, "");
  const path = str(settings.messagesPath, "{version}/{phoneNumberId}/messages")
    .replace("{version}", encodeURIComponent(str(settings.apiVersion)))
    .replace("{phoneNumberId}", encodeURIComponent(str(settings.phoneNumberId)))
    .replace(/^\/+/, "");
  return `${base}/${path}`;
}

function authHeaders(settings: Record<string, string | number | boolean | null>, token: string | undefined): Record<string, string> {
  if (!token) return {};
  const name = str(settings.authHeader, "Authorization").trim() || "Authorization";
  return { [name]: name.toLowerCase() === "authorization" ? `Bearer ${token}` : token };
}

export const whatsapp: ChannelAdapter = {
  id: "whatsapp",
  title: "WhatsApp (Meta Cloud API format)",
  docsUrl: "https://developers.facebook.com/docs/whatsapp/cloud-api",
  fields: [
    { name: "phoneNumberId", kind: "text", label: "Phone number ID", required: true, default: null, help: "The number's ID in WhatsApp Manager (not the phone number itself)." },
    { name: "accessToken", kind: "secret", label: "Access token", required: true, default: null, help: "A system user's permanent token with whatsapp_business_messaging, or the partner's API key." },
    { name: "appSecret", kind: "secret", label: "App secret", required: false, default: null, help: "The Meta app's secret: it signs each call (X-Hub-Signature-256). Needed with the signature check." },
    { name: "verifyToken", kind: "generated", label: "Verify token", required: true, default: null, shown: true, help: "Paste it with the callback address in the app's WhatsApp webhook settings." },
    { name: "verification", advanced: true, kind: "choice", label: "How calls are checked", required: true, default: "signature", options: ["signature", "header"], help: "signature: Meta's X-Hub-Signature-256. header: a gateway that sends the verify token in a header of its calls." },
    { name: "verifyHeader", advanced: true, kind: "text", label: "Header with the verify token", required: false, default: "X-Webhook-Token", help: "Only with the header check." },
    { name: "apiBaseUrl", advanced: true, kind: "url", label: "Provider address", required: true, default: "https://graph.facebook.com", help: "Meta's Graph API, or the partner gateway's address." },
    { name: "apiVersion", advanced: true, kind: "text", label: "API version", required: false, default: "v24.0", help: "Meta retires versions: use one listed as current in the Graph API changelog." },
    { name: "messagesPath", advanced: true, kind: "text", label: "Send path", required: true, default: "{version}/{phoneNumberId}/messages", help: "Path of the send call after the provider address; a gateway may use another (e.g. messages)." },
    { name: "authHeader", advanced: true, kind: "text", label: "Token header", required: true, default: "Authorization", help: "Authorization sends Bearer <token>; another name sends the token as it is." },
  ],
  capabilities: () => ({
    maxText: 4096,
    markup: "stars",
    replyWindowHours: 24,
    // Interactive buttons are for a later version: options come as a numbered list.
    buttons: 0,
    // Default throughput of a Cloud API number [U: depends on the number's tier]; Meta answers 130429 above it.
    perSecond: 60,
    perChatPerSecond: 1,
    register: false,
    simulate: false,
  }),
  requiredFor: (settings) => (str(settings.verification, "signature") === "signature" ? ["appSecret"] : ["verifyHeader"]),
  handshake: (req, conn) => {
    const q = req.url.searchParams;
    if (q.get("hub.mode") === null && q.get("hub.verify_token") === null) return null;
    if (q.get("hub.mode") === "subscribe" && sameSecret(q.get("hub.verify_token"), conn.secrets.verifyToken)) {
      return { status: 200, body: q.get("hub.challenge") ?? "" };
    }
    return { status: 403, body: "forbidden" };
  },
  verify: (req, conn) => {
    if (str(conn.settings.verification, "signature") === "header") {
      const name = str(conn.settings.verifyHeader, "X-Webhook-Token").trim();
      return Boolean(name) && sameSecret(req.headers.get(name), conn.secrets.verifyToken);
    }
    const secret = conn.secrets.appSecret;
    if (!secret) return false;
    return sameSecret(req.headers.get("x-hub-signature-256"), `sha256=${hmacSha256Hex(secret, req.body)}`);
  },
  parse: (req, conn) => {
    let body: Obj;
    try {
      body = obj(JSON.parse(new TextDecoder().decode(req.body)));
    } catch {
      return { messages: [] };
    }
    const out: InboundMessage[] = [];
    const number = str(conn.settings.phoneNumberId);
    for (const entry of arr(body.entry)) {
      for (const change of arr(entry.changes)) {
        if (str(change.field) !== "messages") continue;
        const value = obj(change.value);
        // Several numbers can share one Meta app: only this widget's number is read here.
        if (number && str(obj(value.metadata).phone_number_id) !== number) continue;
        const names = new Map(arr(value.contacts).map((c) => [str(c.wa_id), str(obj(c.profile).name) || null]));
        for (const m of arr(value.messages)) {
          const id = str(m.id);
          const from = str(m.from);
          if (!id || !from) continue;
          const type = str(m.type);
          // A reaction is not a question; it gets no answer.
          if (type === "reaction") continue;
          let kind: InboundKind = KIND_OF[type] ?? "other";
          let text: string | null = null;
          if (type === "text") {
            kind = "text";
            text = str(obj(m.text).body);
          } else if (type === "button") {
            kind = "text";
            text = str(obj(m.button).text);
          } else if (type === "interactive") {
            const i = obj(m.interactive);
            const reply = obj(i.button_reply ?? i.list_reply);
            kind = "choice";
            text = str(reply.id);
          }
          const seconds = Number(str(m.timestamp));
          out.push({ id, address: from, name: names.get(from) ?? null, kind, text, sentAt: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date() });
        }
      }
    }
    return { messages: out };
  },
  send: async (conn, msg, signal): Promise<SendResult> => {
    let res;
    try {
      res = await callProvider(
        conn,
        messagesUrl(conn.settings),
        {
          method: "POST",
          headers: authHeaders(conn.settings, conn.secrets.accessToken),
          json: { messaging_product: "whatsapp", recipient_type: "individual", to: msg.address, type: "text", text: { preview_url: false, body: msg.text } },
        },
        signal,
      );
    } catch (err) {
      return networkFailure(err, conn.allowPrivate);
    }
    if (res.status >= 200 && res.status < 300) {
      const id = str(arr(obj(res.json).messages)[0]?.id) || null;
      return { ok: true, id };
    }
    const e = obj(obj(res.json).error);
    const code = Number(e.code);
    const detail = providerText(e.message ?? obj(e.error_data).details ?? `HTTP ${res.status}`);
    const error = `HTTP ${res.status}${Number.isFinite(code) ? ` (${code})` : ""}: ${detail}`;
    if (code === WINDOW_CLOSED) return { ok: false, retry: false, windowClosed: true, error };
    if (OPTED_OUT_CODES.has(code)) return { ok: false, retry: false, optedOut: true, error };
    if (RETRY_CODES.has(code) || retryableStatus(res.status)) return { ok: false, retry: true, retryAfterMs: retryAfterMs(res.headers), error };
    return { ok: false, retry: false, error };
  },
  check: async (conn, signal) => {
    const base = str(conn.settings.apiBaseUrl, "https://graph.facebook.com").replace(/\/+$/, "");
    const url = `${base}/${encodeURIComponent(str(conn.settings.apiVersion))}/${encodeURIComponent(str(conn.settings.phoneNumberId))}?fields=display_phone_number,verified_name`;
    try {
      const res = await callProvider(conn, url, { method: "GET", headers: authHeaders(conn.settings, conn.secrets.accessToken) }, signal);
      if (res.status >= 200 && res.status < 300) return { ok: true, code: null, detail: providerText(obj(res.json).verified_name ?? null) || null };
      return { ok: false, code: "refused", detail: `HTTP ${res.status}: ${providerText(obj(obj(res.json).error).message ?? "")}` };
    } catch (err) {
      const f = networkFailure(err, conn.allowPrivate);
      return { ok: false, code: "unreachable", detail: f.ok ? null : f.error };
    }
  },
};
