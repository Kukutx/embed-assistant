/**
 * The Telegram and WhatsApp adapters end to end, against local stand-ins of the providers' APIs that answer in their
 * documented formats (Bot API: https://core.telegram.org/bots/api; Cloud API:
 * https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages) and the recorded payloads in
 * fixtures/channels. Never the real services.
 */
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { messages } from "../src/i18n/messages.js";
import { LANGUAGE_FILES } from "../src/i18n/languages/index.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const T = messages("en").channel;
const BOT_TOKEN = "123456789:AAHtest-token-abcdefghijklmnopqrstu";
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/channels/${name}`, import.meta.url), "utf8")) as Record<string, unknown>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 10_000, what = "condition"): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(40);
  }
}

class EchoModel implements ChatModel {
  readonly id = "echo";
  readonly provider = "test";
  readonly model = "echo";
  questions: string[] = [];
  answer: ((q: string) => string) | null = null;
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    this.questions.push(req.question);
    yield { type: "text", text: this.answer ? this.answer(req.question) : `Answer to: ${req.question}` };
  }
}

interface Call {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown> | null;
  at: number;
}

/** A provider stand-in: records each call; `script` answers the next calls of a path instead of the default. */
function provider(port: number, answer: (c: Call) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  const script: { match: (c: Call) => boolean; reply: { status: number; body: unknown } }[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const call: Call = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null, at: Date.now() };
      calls.push(call);
      const i = script.findIndex((s) => s.match(call));
      const r = i >= 0 ? script.splice(i, 1)[0]!.reply : answer(call);
      res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
    });
  });
  return {
    calls,
    script,
    start: () => new Promise<void>((ok) => server.listen(port, "127.0.0.1", ok)),
    close: () => server.close(),
  };
}

describe.skipIf(!DB)("channel adapters (postgres, provider stand-ins)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let assistantId: string;
  const model = new EchoModel();
  let messageId = 5000;
  const telegramApi = provider(9001, (c) => {
    if (c.path.endsWith("/getMe")) return { status: 200, body: { ok: true, result: { id: 7000000001, is_bot: true, first_name: "Comune", username: "comune_example_bot" } } };
    if (c.path.endsWith("/setWebhook")) return { status: 200, body: { ok: true, result: true, description: "Webhook was set" } };
    if (c.path.endsWith("/sendMessage")) return { status: 200, body: { ok: true, result: { message_id: ++messageId, date: 0, chat: { id: c.body?.chat_id, type: "private" }, text: c.body?.text } } };
    return { status: 404, body: { ok: false, error_code: 404, description: "Not Found" } };
  });
  const graphApi = provider(9002, (c) => {
    if (c.method === "POST" && /\/v24\.0\/106540352242922\/messages$/.test(c.path)) {
      return { status: 200, body: { messaging_product: "whatsapp", contacts: [{ input: c.body?.to, wa_id: c.body?.to }], messages: [{ id: `wamid.out${++messageId}` }] } };
    }
    if (c.method === "GET" && c.path.startsWith("/v24.0/106540352242922")) return { status: 200, body: { display_phone_number: "15550783881", verified_name: "Comune di Esempio", id: "106540352242922" } };
    return { status: 400, body: { error: { message: "Unsupported request", type: "GraphMethodException", code: 100 } } };
  });

  const req = (method: string, path: string, opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) =>
    app.request(path, {
      method,
      headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.body !== undefined || opts.raw ? { "content-type": "application/json" } : {}), ...opts.headers },
      body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    });
  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return text;
    }
  };
  const admin = (method: string, path: string, body?: unknown, status?: number) => json(req(method, `/v1/admin${path}`, { token: adminKey, body }), status);

  beforeAll(async () => {
    await telegramApi.start();
    await graphApi.start();
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", OUTBOUND_ALLOW_PRIVATE_NETWORKS: "true", PUBLIC_BASE_URL: "https://assistant.example.com" });
    const models = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
    models.register(model, ["standard"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);
    s.channels!.start({ timing: { quietMs: 150, batchMaxMs: 600, retryBaseMs: 50, retryMaxMs: 200 } });
    const tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    const a = await admin("POST", "/assistants", { name: "Help", greeting: "Ciao! Come posso aiutarti?", suggestions: ["Orari dell'anagrafe", "Carta d'identità"], followUps: false, queryRewrite: false }, 201);
    assistantId = a.id;
  });

  afterAll(async () => {
    telegramApi.close();
    graphApi.close();
    if (!sql) return;
    await s.channels?.stop(1000);
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  describe("Telegram", () => {
    let widgetId: string;
    let secretToken: string;
    const sends = () => telegramApi.calls.filter((c) => c.path.endsWith("/sendMessage"));
    const update = (body: unknown, token = secretToken) => req("POST", `/v1/channels/${widgetId}/webhook`, { raw: JSON.stringify(body), headers: { "x-telegram-bot-api-secret-token": token } });
    let nextUpdate = 900_000_000;
    const text = (chat: number, words: string) => ({
      update_id: ++nextUpdate,
      message: { message_id: nextUpdate, from: { id: chat, is_bot: false, first_name: "Ada" }, chat: { id: chat, type: "private", first_name: "Ada" }, date: Math.floor(Date.now() / 1000), text: words },
    });

    it("connects with the bot token only, registers its address with a secret token, and learns the bot's name", async () => {
      const w = await admin("POST", "/widgets", { kind: "channel", assistantId, name: "Telegram", defaultLocale: "it", theme: { privacyUrl: "https://example.com/privacy" } }, 201);
      widgetId = w.widget.id;
      const conn = await admin("PUT", `/widgets/${widgetId}/channel`, { provider: "telegram", enabled: true, settings: { apiBaseUrl: "http://127.0.0.1:9001" }, secrets: { botToken: BOT_TOKEN } }, 200);
      expect(conn.secrets).toEqual({ botToken: true });
      expect(JSON.stringify(conn)).not.toContain(BOT_TOKEN);
      // The webhook secret is the server's: never shown.
      expect(conn.generated).toEqual({});
      const r = await admin("POST", `/widgets/${widgetId}/channel/register`, undefined, 200);
      expect(r).toEqual({ ok: true, code: null, detail: "@comune_example_bot" });
      const set = telegramApi.calls.find((c) => c.path.endsWith("/setWebhook"))!;
      expect(set.path).toBe(`/bot${BOT_TOKEN}/setWebhook`);
      expect(set.body).toMatchObject({ url: `https://assistant.example.com/v1/channels/${widgetId}/webhook`, allowed_updates: ["message", "callback_query"], max_connections: 1, drop_pending_updates: false });
      secretToken = String(set.body!.secret_token);
      expect(secretToken.length).toBeGreaterThanOrEqual(24);
      expect((await admin("GET", `/widgets/${widgetId}/channel`, undefined, 200)).settings.botUsername).toBe("comune_example_bot");
      expect(await admin("POST", `/widgets/${widgetId}/channel/check`, undefined, 200)).toMatchObject({ ok: true });
      // The audit log keeps no token.
      const audit = await admin("GET", "/audit-log?action=channels", undefined, 200);
      expect(JSON.stringify(audit)).not.toContain(BOT_TOKEN);
    });

    it("refuses an update without the secret token, and drops a repeated update_id", async () => {
      const start = fixture("telegram-start.json");
      expect((await update(start, "wrong-token")).status).toBe(401);
      expect((await req("POST", `/v1/channels/${widgetId}/webhook`, { raw: JSON.stringify(start) })).status).toBe(401);
      expect((await update(start)).status).toBe(200);
      expect((await update(start)).status).toBe(200);
      await waitFor(() => sends().length === 1);
      await sleep(400);
      expect(sends()).toHaveLength(1);
    });

    it("greets /start with HTML, link previews off, and the suggested questions as buttons with opaque ids", async () => {
      const [greeting] = sends();
      expect(greeting!.path).toBe(`/bot${BOT_TOKEN}/sendMessage`);
      expect(greeting!.body).toMatchObject({ chat_id: "1111111111", parse_mode: "HTML", link_preview_options: { is_disabled: true } });
      const notice = `${LANGUAGE_FILES.it.newAssistant.disclaimer}\n${messages("it").channel.privacy.replace("{url}", "https://example.com/privacy")}`;
      expect(String(greeting!.body!.text)).toBe(`${notice}\n\nCiao! Come posso aiutarti?`);
      const keyboard = (greeting!.body!.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
      expect(keyboard.map((row) => row[0]!.text)).toEqual(["Orari dell'anagrafe", "Carta d'identità"]);
      for (const row of keyboard) expect(row[0]!.callback_data).toMatch(/^c_[A-Za-z0-9_-]{12}$/);
    });

    it("answers a button in the webhook's own answer and asks the option picked", async () => {
      const keyboard = (sends()[0]!.body!.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
      const cb = fixture("telegram-callback.json") as { callback_query: { data: string } };
      cb.callback_query.data = keyboard[0]![0]!.callback_data;
      const res = await update(cb);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ method: "answerCallbackQuery", callback_query_id: "4382bfdwdsb323b2d9" });
      await waitFor(() => model.questions.includes("Orari dell'anagrafe"));
      await waitFor(() => sends().length === 2);
      expect(sends()[1]!.body!.text).toBe("Answer to: Orari dell'anagrafe");
    });

    it("escapes what the HTML markup does not use and splits at 4096 characters", async () => {
      try {
        model.answer = () => "**Bold** & <script>alert(1)</script> [link](https://example.com/?a=1&b=2)";
        await update(text(2222, "escape please"));
        const escaped = await waitFor(() => sends().find((c) => c.body?.chat_id === "2222"));
        // After the AI notice that opens the conversation.
        expect(String(escaped.body!.text).split("\n\n").at(-1)).toBe('<b>Bold</b> &amp; &lt;script&gt;alert(1)&lt;/script&gt; <a href="https://example.com/?a=1&amp;b=2">link</a>');
        model.answer = () => Array.from({ length: 12 }, (_, i) => `Paragraph ${i} & <x> ${"y".repeat(700)}`).join("\n\n");
        await update(text(3333, "a long one"));
        const pieces = await waitFor(async () => {
          await sleep(300);
          const p = sends().filter((c) => c.body?.chat_id === "3333");
          return p.length >= 3 && p;
        });
        for (const p of pieces) expect(String(p.body!.text).length).toBeLessThanOrEqual(4096);
        const all = pieces.map((p) => String(p.body!.text)).join("\n\n");
        for (let i = 0; i < 12; i++) expect(all).toContain(`Paragraph ${i} &amp; &lt;x&gt; ${"y".repeat(700)}`);
      } finally {
        model.answer = null;
      }
    });

    it("waits for retry_after on a 429, says once that a voice note is not read, and stops for a person who blocked the bot", async () => {
      telegramApi.script.push({ match: (c) => c.path.endsWith("/sendMessage") && c.body?.chat_id === "4444", reply: { status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } } } });
      await update(text(4444, "busy provider"));
      const tries = await waitFor(() => {
        const t = sends().filter((c) => c.body?.chat_id === "4444");
        return t.length === 2 && t;
      }, 10_000, "a second try");
      expect(tries[1]!.at - tries[0]!.at).toBeGreaterThanOrEqual(950);

      const voice = fixture("telegram-voice.json") as { update_id: number; message: { chat: { id: number }; from: { id: number } } };
      voice.update_id = ++nextUpdate;
      voice.message.chat.id = voice.message.from.id = 5555;
      await update(voice);
      await waitFor(() => sends().some((c) => c.body?.chat_id === "5555"));
      expect(sends().find((c) => c.body?.chat_id === "5555")!.body!.text).toBe(messages("it").channel.unread.audio);

      telegramApi.script.push({ match: (c) => c.path.endsWith("/sendMessage") && c.body?.chat_id === "6666", reply: { status: 403, body: { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" } } });
      await update(text(6666, "then I block the bot"));
      const t = await waitFor(async () => (await sql<{ opted_out_at: Date | null }[]>`SELECT opted_out_at FROM channel_threads WHERE address = '6666'`)[0]?.opted_out_at);
      expect(t).toBeTruthy();
      const conn = await admin("GET", `/widgets/${widgetId}/channel`, undefined, 200);
      expect(conn.status.lastError).toContain("blocked");
      expect(conn.status.lastError).not.toContain(BOT_TOKEN);
    });
  });

  describe("WhatsApp", () => {
    let widgetId: string;
    let verifyToken: string;
    const APP_SECRET = "meta-app-secret";
    const sends = () => graphApi.calls.filter((c) => c.method === "POST");
    const signed = (body: unknown, secret = APP_SECRET) => {
      const raw = JSON.stringify(body);
      return req("POST", `/v1/channels/${widgetId}/webhook`, { raw, headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}` } });
    };
    let wamid = 0;
    const inbound = (from: string, words: string) => {
      const p = fixture("whatsapp-text.json") as { entry: { changes: { value: { contacts: { wa_id: string }[]; messages: Record<string, unknown>[] } }[] }[] };
      const v = p.entry[0]!.changes[0]!.value;
      v.contacts[0]!.wa_id = from;
      v.messages[0] = { ...v.messages[0], from, id: `wamid.test${++wamid}`, timestamp: String(Math.floor(Date.now() / 1000)), text: { body: words } };
      return p;
    };

    it("connects, shows the verify token to paste, and answers Meta's first handshake with it only", async () => {
      const w = await admin("POST", "/widgets", { kind: "channel", assistantId, name: "WhatsApp", defaultLocale: "en" }, 201);
      widgetId = w.widget.id;
      const conn = await admin("PUT", `/widgets/${widgetId}/channel`, {
        provider: "whatsapp",
        enabled: true,
        settings: { phoneNumberId: "106540352242922", apiBaseUrl: "http://127.0.0.1:9002" },
        secrets: { accessToken: "EAAG-test-access-token", appSecret: APP_SECRET },
      }, 200);
      verifyToken = conn.generated.verifyToken;
      expect(verifyToken.length).toBeGreaterThanOrEqual(24);
      expect(conn.webhookUrl).toBe(`https://assistant.example.com/v1/channels/${widgetId}/webhook`);
      const ok = await req("GET", `/v1/channels/${widgetId}/webhook?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=${encodeURIComponent(verifyToken)}`);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("1158201444");
      expect((await req("GET", `/v1/channels/${widgetId}/webhook?hub.mode=subscribe&hub.challenge=1&hub.verify_token=wrong`)).status).toBe(403);
      expect(await admin("POST", `/widgets/${widgetId}/channel/register`, undefined, 200)).toMatchObject({ ok: false, code: "not_supported" });
      expect(await admin("POST", `/widgets/${widgetId}/channel/check`, undefined, 200)).toEqual({ ok: true, code: null, detail: "Comune di Esempio" });
    });

    it("accepts only calls signed with the app secret, and sends the answer through the Cloud API", async () => {
      expect((await signed(inbound("16505550001", "Unsigned?"), "not-the-app-secret")).status).toBe(401);
      expect((await signed(inbound("16505550001", "Hello, **is it open**?"))).status).toBe(200);
      const [send] = await waitFor(() => sends().length === 1 && sends());
      expect(send!.path).toBe("/v24.0/106540352242922/messages");
      expect(send!.headers.authorization).toBe("Bearer EAAG-test-access-token");
      expect(send!.body).toMatchObject({ messaging_product: "whatsapp", recipient_type: "individual", to: "16505550001", type: "text", text: { preview_url: false } });
      expect((send!.body!.text as { body: string }).body).toContain("Answer to: Hello, *is it open*?");
    });

    it("keeps a reply refused for the closed window (131047) until the person writes again", async () => {
      await signed(inbound("16505550002", "First"));
      await waitFor(() => sends().some((c) => c.body?.to === "16505550002"));
      const [t] = await sql<{ id: string; conversation_id: string }[]>`SELECT id, conversation_id FROM channel_threads WHERE address = '16505550002'`;
      graphApi.script.push({
        match: (c) => c.method === "POST" && c.body?.to === "16505550002",
        reply: { status: 400, body: { error: { message: "(#131047) Re-engagement message", type: "OAuthException", code: 131047, error_data: { messaging_product: "whatsapp", details: "Message failed to send because more than 24 hours have passed since the customer last replied to this number." } } } },
      });
      await admin("POST", `/conversations/${t!.conversation_id}/reply`, { content: "Your card is ready.", displayName: "Paola" }, 201);
      await waitFor(async () => (await sql`SELECT 1 FROM channel_outbound WHERE thread_id = ${t!.id} AND state = 'kept'`).length);
      await admin("POST", `/conversations/${t!.conversation_id}/release`, { resolve: true }, 200);
      await signed(inbound("16505550002", "Hello again"));
      const bodies = await waitFor(() => {
        const b = sends().filter((c) => c.body?.to === "16505550002").map((c) => (c.body!.text as { body: string }).body);
        return b.length >= 5 && b;
      });
      expect(bodies.slice(2)).toEqual(["Paola: Your card is ready.", T.released, "Answer to: Hello again"]);
    });

    it("drops reactions and status updates without answering", async () => {
      const before = sends().length;
      await signed(fixture("whatsapp-status.json"));
      const reaction = fixture("whatsapp-reaction.json") as { entry: { changes: { value: { messages: { timestamp: string }[] } }[] }[] };
      reaction.entry[0]!.changes[0]!.value.messages[0]!.timestamp = String(Math.floor(Date.now() / 1000));
      expect((await signed(reaction)).status).toBe(200);
      await sleep(500);
      expect(sends().length).toBe(before);
    });
  });
});
