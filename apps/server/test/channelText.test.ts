/**
 * Channels without a database: how answers read on each markup (direction rule 7), splitting, sources, stop words,
 * and the adapters' checks and parsing against recorded payloads in the providers' documented formats
 * (test/fixtures/channels/README.md links the formats).
 */
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Connection, InboundRequest } from "../src/channels/adapter.js";
import { simulator } from "../src/channels/adapters/simulator.js";
import { telegram, TELEGRAM_SECRET_HEADER } from "../src/channels/adapters/telegram.js";
import { whatsapp } from "../src/channels/adapters/whatsapp.js";
import { isStopWord } from "../src/channels/core.js";
import { composeForChannel, plainForMarkup, sourceLines, toChannelText } from "../src/channels/text.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/channels/${name}`, import.meta.url));
const conn = (settings: Connection["settings"], secrets: Record<string, string>): Connection => ({
  widgetId: "wgt_1",
  tenantId: "ten_1",
  settings,
  secrets,
  webhookUrl: "https://assistant.example.com/v1/channels/wgt_1/webhook",
  allowPrivate: false,
});
const post = (body: Uint8Array, headers: Record<string, string>): InboundRequest => ({
  method: "POST",
  url: new URL("https://assistant.example.com/v1/channels/wgt_1/webhook"),
  headers: new Headers(headers),
  body,
});
const sign = (secret: string, body: Uint8Array) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

describe("channel text", () => {
  const md = "## Opening hours\n\n**Monday** to *Friday*, see [the page](https://example.com/hours?a=1&b=2) [1].\n\n- one\n- two\n\nUse `code` & <tags>.";

  it("writes Markdown in each channel's markup", () => {
    expect(toChannelText(md, "stars")).toBe(
      "*Opening hours*\n\n*Monday* to _Friday_, see the page (https://example.com/hours?a=1&b=2) [1].\n\n• one\n• two\n\nUse `code` & <tags>.",
    );
    expect(toChannelText(md, "html")).toBe(
      '<b>Opening hours</b>\n\n<b>Monday</b> to <i>Friday</i>, see <a href="https://example.com/hours?a=1&amp;b=2">the page</a> [1].\n\n• one\n• two\n\nUse <code>code</code> &amp; &lt;tags&gt;.',
    );
    expect(toChannelText(md, "plain")).toBe("Opening hours\n\nMonday to Friday, see the page (https://example.com/hours?a=1&b=2) [1].\n\n• one\n• two\n\nUse code & <tags>.");
  });

  it("escapes everything the HTML markup does not use, also inside links and code", () => {
    const out = toChannelText('A <script>alert("x")</script> & [x](https://example.com/?q="a"<b>) `<i>`', "html");
    expect(out).not.toMatch(/<script|<\/script|<i>(?!<)/);
    expect(out).toContain("&lt;script&gt;");
    expect(out).toContain("<code>&lt;i&gt;</code>");
    // Only the tags the converter writes, all closed.
    const tags = [...out.matchAll(/<\/?([a-z]+)[^>]*>/g)].map((m) => m[1]);
    expect(new Set(tags)).toEqual(new Set(["code"]));
  });

  it("keeps underscores and stars inside addresses and words", () => {
    expect(toChannelText("See https://example.com/a_b_c and snake_case_name, 2*3*4.", "stars")).toBe("See https://example.com/a_b_c and snake_case_name, 2*3*4.");
    expect(toChannelText("A link to [mail](mailto:x@example.com) keeps its words.", "html")).toBe("A link to mail keeps its words.");
  });

  it("turns tables into lines", () => {
    const table = "| Office | Hours |\n|---|---|\n| Registry | 9–12 |\n| Library | 14–18 |";
    expect(toChannelText(table, "plain")).toBe("• Office: Registry · Hours: 9–12\n• Office: Library · Hours: 14–18");
  });

  it("lists at most three sources, a link where the channel has them, the title alone without an address", () => {
    const cites = [
      { index: 2, title: "Library", url: "https://example.com/library" },
      { index: 1, title: "Registry & certificates", url: "https://example.com/registry" },
      { index: 3, title: "Leaflet", url: null },
      { index: 4, title: "Fourth", url: "https://example.com/4" },
    ];
    expect(sourceLines(cites, "stars")).toEqual(["1. Registry & certificates: https://example.com/registry", "2. Library: https://example.com/library", "3. Leaflet"]);
    expect(sourceLines(cites, "html")[0]).toBe('1. <a href="https://example.com/registry">Registry &amp; certificates</a>');
  });

  it("puts one answer in one message whenever it fits, and splits a longer one between paragraphs", () => {
    const conv = (x: string) => toChannelText(x, "plain");
    expect(composeForChannel([{ text: "Notice", convert: (x) => x }, { text: "Short answer.", convert: conv }], 4096)).toEqual(["Notice\n\nShort answer."]);
    const para = (c: string) => c.repeat(1500);
    const pieces = composeForChannel([{ text: `${para("a")}\n\n${para("b")}\n\n${para("c")}`, convert: conv }], 4096);
    expect(pieces).toEqual([`${para("a")}\n\n${para("b")}`, para("c")]);
    // A paragraph longer than the limit is cut at a sentence, never in the middle of a surrogate pair.
    const long = `${"Word ".repeat(1000)}😀😀😀. ${"Tail ".repeat(10)}`;
    const cut = composeForChannel([{ text: long, convert: conv }], 1000);
    for (const p of cut) {
      expect(p.length).toBeLessThanOrEqual(1000);
      expect(/[\ud800-\udbff]$/.test(p)).toBe(false);
    }
    expect(cut.join(" ").replace(/\s+/g, " ")).toBe(long.trim().replace(/\s+/g, " "));
  });

  it("splits Telegram text at 4096 with every piece's HTML whole", () => {
    const text = Array.from({ length: 30 }, (_, i) => `**Step ${i}** & <more> ${"x".repeat(200)}`).join("\n\n");
    const pieces = composeForChannel([{ text, convert: (x) => toChannelText(x, "html") }], 4096);
    expect(pieces.length).toBeGreaterThan(1);
    for (const p of pieces) {
      expect(p.length).toBeLessThanOrEqual(4096);
      expect((p.match(/<b>/g) ?? []).length).toBe((p.match(/<\/b>/g) ?? []).length);
      expect(p).not.toMatch(/<more>/);
    }
  });

  it("reads a whole message asking for nothing more as a stop, in any language, and nothing else", () => {
    for (const w of ["STOP", "stop.", " Stop! ", "退订", "Stopp"]) expect(isStopWord(w), w).toBe(true);
    for (const w of ["stop the noise", "please stop", "", null, "bus stop times?"]) expect(isStopWord(w), String(w)).toBe(false);
  });

  it("escapes a plain line for HTML only", () => {
    expect(plainForMarkup("A & B <c>", "html")).toBe("A &amp; B &lt;c&gt;");
    expect(plainForMarkup("A & B <c>", "stars")).toBe("A & B <c>");
  });
});

describe("WhatsApp adapter", () => {
  const settings = { phoneNumberId: "106540352242922", verification: "signature", apiBaseUrl: "https://graph.facebook.com", apiVersion: "v24.0", messagesPath: "{version}/{phoneNumberId}/messages", authHeader: "Authorization", verifyHeader: "X-Webhook-Token" };
  const c = conn(settings, { accessToken: "token", appSecret: "app-secret", verifyToken: "verify-me" });

  it("accepts only calls signed with the app secret (X-Hub-Signature-256)", () => {
    const body = fixture("whatsapp-text.json");
    expect(whatsapp.verify(post(body, { "x-hub-signature-256": sign("app-secret", body) }), c)).toBe(true);
    expect(whatsapp.verify(post(body, { "x-hub-signature-256": sign("another-secret", body) }), c)).toBe(false);
    expect(whatsapp.verify(post(body, { "x-hub-signature-256": sign("app-secret", body).slice(0, 20) }), c)).toBe(false);
    expect(whatsapp.verify(post(body, {}), c)).toBe(false);
    // The body changed after signing.
    const changed = new TextEncoder().encode(new TextDecoder().decode(body).replace("color", "colour"));
    expect(whatsapp.verify(post(changed, { "x-hub-signature-256": sign("app-secret", body) }), c)).toBe(false);
    // Without an app secret nothing passes.
    expect(whatsapp.verify(post(body, { "x-hub-signature-256": sign("", body) }), conn(settings, { verifyToken: "verify-me" }))).toBe(false);
  });

  it("answers the first handshake only with the verify token", () => {
    const get = (q: string): InboundRequest => ({ method: "GET", url: new URL(`https://assistant.example.com/v1/channels/wgt_1/webhook?${q}`), headers: new Headers(), body: new Uint8Array() });
    expect(whatsapp.handshake!(get("hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=1158201444"), c)).toEqual({ status: 200, body: "1158201444" });
    expect(whatsapp.handshake!(get("hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1"), c)).toEqual({ status: 403, body: "forbidden" });
  });

  it("parses texts, kinds it does not read, button replies; drops reactions, statuses and other numbers", () => {
    const parse = (f: string, cc = c) => whatsapp.parse(post(fixture(f), {}), cc).messages;
    expect(parse("whatsapp-text.json")).toEqual([
      { id: "wamid.HBgLMTY1MDM4Nzk0MzkVAgASGBQzQTRBNjU5OUFFRTAzODEwMTQ0RgA=", address: "16505551234", name: "Sheena Nelson", kind: "text", text: "Does it come in another color?", sentAt: new Date(1749416383_000) },
    ]);
    expect(parse("whatsapp-image.json").map((m) => [m.kind, m.text])).toEqual([["image", null]]);
    expect(parse("whatsapp-button-reply.json").map((m) => [m.kind, m.text])).toEqual([["choice", "c_opaque-choice-id"]]);
    expect(parse("whatsapp-reaction.json")).toEqual([]);
    expect(parse("whatsapp-status.json")).toEqual([]);
    expect(parse("whatsapp-text.json", conn({ ...settings, phoneNumberId: "999" }, c.secrets))).toEqual([]);
  });

  it("checks a gateway's calls by a header when set so", () => {
    const g = conn({ ...settings, verification: "header" }, { accessToken: "k", verifyToken: "verify-me" });
    const body = fixture("whatsapp-text.json");
    expect(whatsapp.verify(post(body, { "x-webhook-token": "verify-me" }), g)).toBe(true);
    expect(whatsapp.verify(post(body, { "x-webhook-token": "nope" }), g)).toBe(false);
    expect(whatsapp.requiredFor!({ ...settings, verification: "header" })).toEqual(["verifyHeader"]);
    expect(whatsapp.requiredFor!(settings)).toEqual(["appSecret"]);
  });
});

describe("Telegram adapter", () => {
  const c = conn({ apiBaseUrl: "https://api.telegram.org", groups: false, botUsername: "comune_example_bot", botId: "7000000001" }, { botToken: "123456:ABC", webhookSecret: "s3cret-token" });

  it("accepts only calls with the secret token of setWebhook", () => {
    const body = fixture("telegram-text.json");
    expect(telegram.verify(post(body, { [TELEGRAM_SECRET_HEADER]: "s3cret-token" }), c)).toBe(true);
    expect(telegram.verify(post(body, { [TELEGRAM_SECRET_HEADER]: "s3cret-tokeN" }), c)).toBe(false);
    // Part of the token, or the token with more after it, is not the token.
    expect(telegram.verify(post(body, { [TELEGRAM_SECRET_HEADER]: "s3cret" }), c)).toBe(false);
    expect(telegram.verify(post(body, { [TELEGRAM_SECRET_HEADER]: "s3cret-token-and-more" }), c)).toBe(false);
    expect(telegram.verify(post(body, {}), c)).toBe(false);
    expect(telegram.verify(post(body, { [TELEGRAM_SECRET_HEADER]: "" }), conn(c.settings, { botToken: "x" }))).toBe(false);
  });

  it("parses updates by update_id: text, /start, a voice note, a button (answered in the webhook's own answer)", () => {
    const parse = (f: string, cc = c) => telegram.parse(post(fixture(f), {}), cc);
    expect(parse("telegram-text.json").messages).toEqual([
      { id: "849571001", address: "1111111111", name: "Ada Rossi", kind: "text", text: "Quali sono gli orari dell'anagrafe?", sentAt: new Date(1765190400_000) },
    ]);
    expect(parse("telegram-start.json").messages.map((m) => [m.kind, m.text])).toEqual([["start", null]]);
    expect(parse("telegram-voice.json").messages.map((m) => m.kind)).toEqual(["audio"]);
    const cb = parse("telegram-callback.json");
    expect(cb.messages.map((m) => [m.id, m.kind, m.text, m.address])).toEqual([["849571003", "choice", "c_opaque-choice-id", "1111111111"]]);
    expect(JSON.parse(cb.response!.body)).toEqual({ method: "answerCallbackQuery", callback_query_id: "4382bfdwdsb323b2d9" });
  });

  it("reads groups only when switched on, and then only messages to the bot", () => {
    expect(telegram.parse(post(fixture("telegram-group.json"), {}), c).messages).toEqual([]);
    const on = conn({ ...c.settings, groups: true }, c.secrets);
    const [m] = telegram.parse(post(fixture("telegram-group.json"), {}), on).messages;
    expect(m).toMatchObject({ address: "-1001234567890:2222222222", kind: "text", text: "when is the library open?" });
    const chatter = JSON.parse(fixture("telegram-group.json").toString()) as { message: { text: string } };
    chatter.message.text = "nice weather today";
    expect(telegram.parse(post(new TextEncoder().encode(JSON.stringify(chatter)), {}), on).messages).toEqual([]);
  });
});

describe("simulator adapter", () => {
  it("accepts only calls signed with its secret", () => {
    const c = conn({}, { secret: "sim" });
    const body = new TextEncoder().encode(JSON.stringify({ messages: [{ id: "1", from: "+390000", text: "hi" }] }));
    expect(simulator.verify(post(body, { "x-simulator-signature": sign("sim", body) }), c)).toBe(true);
    expect(simulator.verify(post(body, { "x-simulator-signature": sign("other", body) }), c)).toBe(false);
    expect(simulator.verify(post(body, { "x-simulator-signature": sign("", body) }), conn({}, {}))).toBe(false);
  });
});
