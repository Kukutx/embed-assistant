/**
 * The simulator: a channel with no outside account. It records what would be sent (in this process) and takes
 * incoming calls signed with its own secret, so tests play a provider and a console shows the channel working.
 *
 * Incoming call: POST the webhook with `X-Simulator-Signature: sha256=<hex HMAC-SHA256 of the body with the secret>`
 * and a body `{"messages":[{"id","from","name"?,"text"?,"kind"?,"sentAt"?}]}`.
 */
import { randomUUID } from "node:crypto";
import type { ChannelAdapter, Choice, InboundKind, InboundMessage, SendResult } from "../adapter.js";
import { UNREAD_KINDS } from "../adapter.js";
import { hmacSha256Hex, num, sameSecret, str } from "./http.js";

export const SIMULATOR_SIGNATURE = "x-simulator-signature";

export interface SimulatedSend {
  widgetId: string;
  address: string;
  text: string;
  choices: Choice[];
  at: Date;
}

/** What the simulator "sent", per widget, newest last (bounded). */
const sent = new Map<string, SimulatedSend[]>();
/** Results the next sends of a widget return instead of success (tests: a retry, a closed window, a blocked person). */
const scripted = new Map<string, SendResult[]>();

export const simulatorLog = {
  sent: (widgetId: string): SimulatedSend[] => [...(sent.get(widgetId) ?? [])],
  clear: (widgetId?: string) => (widgetId ? sent.delete(widgetId) : sent.clear()),
  /** The next sends of the widget fail like this, in order. */
  failNext: (widgetId: string, ...results: SendResult[]) => scripted.set(widgetId, [...(scripted.get(widgetId) ?? []), ...results]),
};

const KINDS = new Set<string>(["text", "start", "choice", ...UNREAD_KINDS]);

export const simulator: ChannelAdapter = {
  id: "simulator",
  title: "Simulator (no outside account)",
  docsUrl: "https://github.com/Kukutx/m-ai-a/blob/main/docs/channels.md#the-simulator",
  fields: [
    { name: "secret", kind: "generated", label: "Signing secret", required: true, default: null, shown: true, help: "Signs the calls that play incoming messages (X-Simulator-Signature)." },
    { name: "markup", kind: "choice", label: "Markup", required: true, default: "stars", options: ["plain", "stars", "html"], help: "How bold, italic and links are written." },
    { name: "maxText", kind: "number", label: "Longest text", required: true, default: 4096, help: "Characters in one message; longer texts are split between paragraphs." },
    { name: "replyWindowHours", kind: "number", label: "Reply window (hours)", required: false, default: 24, help: "Replies after this many hours of the person's silence wait for them to write again; 0 = no window." },
    { name: "buttons", kind: "number", label: "Buttons", required: false, default: 3, help: "Buttons one message can carry; 0 = options as a numbered list." },
  ],
  capabilities: (conn) => {
    const markup = str(conn.settings.markup, "stars");
    const window = num(conn.settings.replyWindowHours, 24);
    return {
      maxText: Math.max(50, num(conn.settings.maxText, 4096)),
      markup: markup === "plain" || markup === "html" ? markup : "stars",
      replyWindowHours: window > 0 ? window : null,
      buttons: Math.max(0, Math.floor(num(conn.settings.buttons, 3))),
      perSecond: 50,
      perChatPerSecond: null,
      register: false,
      simulate: true,
    };
  },
  verify: (req, conn) => {
    const given = req.headers.get(SIMULATOR_SIGNATURE) ?? "";
    return sameSecret(given, `sha256=${hmacSha256Hex(conn.secrets.secret ?? "", req.body)}`) && Boolean(conn.secrets.secret);
  },
  parse: (req) => {
    let body: { messages?: unknown };
    try {
      body = JSON.parse(new TextDecoder().decode(req.body)) as { messages?: unknown };
    } catch {
      return { messages: [] };
    }
    const messages: InboundMessage[] = [];
    for (const m of Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : []) {
      const id = str(m.id);
      const from = str(m.from);
      if (!id || !from) continue;
      const kind = (KINDS.has(str(m.kind)) ? str(m.kind) : "text") as InboundKind;
      const at = typeof m.sentAt === "string" ? new Date(m.sentAt) : new Date();
      messages.push({ id, address: from, name: typeof m.name === "string" ? m.name : null, kind, text: typeof m.text === "string" ? m.text : null, sentAt: Number.isNaN(at.getTime()) ? new Date() : at });
    }
    return { messages };
  },
  send: async (conn, msg) => {
    const next = scripted.get(conn.widgetId)?.shift();
    if (next && !next.ok) return next;
    const list = sent.get(conn.widgetId) ?? [];
    list.push({ widgetId: conn.widgetId, address: msg.address, text: msg.text, choices: msg.choices ?? [], at: new Date() });
    if (list.length > 500) list.shift();
    sent.set(conn.widgetId, list);
    return { ok: true, id: `sim_${randomUUID()}` };
  },
  check: async () => ({ ok: true, code: null, detail: null }),
};
