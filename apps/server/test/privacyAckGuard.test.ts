/**
 * Privacy acknowledgement (1.0.43): no question, request for a person or message to them is stored before it. A request
 * for a person (with its reason) and a message to that person reach the model later (the handoff summary, the
 * operator's draft), so they get the same 428 as a question. Found by an independent review (rv-o).
 * Set TEST_DATABASE_URL (the schema is dropped and recreated). Skipped otherwise.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";
const NOTICE = "https://www.example.org/privacy";

describe.skipIf(!DB)("privacy acknowledgement before a person is asked or written to (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key = "";
  let widgetId = "";
  let assistantId = "";
  let theme: Record<string, unknown> = {};

  const req = (method: string, path: string, o: { token?: string; body?: unknown; admin?: boolean } = {}) =>
    app.request(path, {
      method,
      headers: {
        origin: SITE,
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        ...(o.admin ? { authorization: `Bearer ${key}` } : {}),
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
  const json = async (r: Promise<Response>, status: number) => {
    const res = await r;
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const setAck = (privacyAck: unknown) =>
    json(req("PATCH", `/v1/admin/widgets/${widgetId}`, { admin: true, body: { theme: { ...theme, privacyUrl: NOTICE, privacyAck } } }), 200);
  const session = async () =>
    (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "anon-privacy-guard-abcdefghijk", locale: "it-IT" } }), 201)).token as string;
  const newConversation = async (token: string) => (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
  const ask = (token: string, conv: string) => req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content: "Come posso pagare la TARI?" } });
  const handoff = (token: string, conv: string) =>
    req("POST", `/v1/conversations/${conv}/handoff`, { token, body: { reason: "Il mio codice fiscale è RSSMRA80A01H501U" } });
  const message = (token: string, conv: string) =>
    req("POST", `/v1/conversations/${conv}/messages`, { token, body: { content: "Abito in via Roma 1, il mio IBAN è IT60X0542811101000000123456" } });
  const stored = async (conv: string) => {
    const [row] = await sql<{ handoff_reason: string | null; handoff_at: Date | null }[]>`
      SELECT handoff_reason, handoff_at FROM conversations WHERE id = ${conv}`;
    const msgs = await sql<{ role: string }[]>`SELECT role FROM messages WHERE conversation_id = ${conv} AND role = 'user'`;
    return { reason: row!.handoff_reason, requested: row!.handoff_at, userMessages: msgs.length };
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Org");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
    const a = await json(req("POST", "/v1/admin/assistants", { admin: true, body: { name: "Assistant" } }), 201);
    assistantId = a.id;
    await json(req("PATCH", `/v1/admin/assistants/${assistantId}`, { admin: true, body: { handoff: { enabled: true, message: "Un operatore arriva", url: null, label: null } } }), 200);
    const w = await json(req("POST", "/v1/admin/widgets", { admin: true, body: { assistantId: a.id, name: "Site", allowedOrigins: [SITE], defaultLocale: "it" } }), 201);
    widgetId = w.widget.id;
    theme = w.widget.theme;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("refuses a request for a person and messages to them, in either mode, until the conversation holds it", async () => {
    await setAck({ enabled: true });
    const token = await session();
    const conv = await newConversation(token);
    const question = (await json(ask(token, conv), 428)).error;

    // The same refusal as a question, with what to show; nothing stored, nobody notified.
    const refused = (await json(handoff(token, conv), 428)).error;
    expect(refused).toMatchObject({ code: "privacy_ack_required", details: question.details });
    expect((await json(message(token, conv), 428)).error.code).toBe("privacy_ack_required");
    expect(await stored(conv)).toEqual({ reason: null, requested: null, userMessages: 0 });
    // A person takes the conversation over from the console: writing to them still needs it.
    await json(req("POST", `/v1/admin/conversations/${conv}/assign`, { admin: true, body: { displayName: "Maria" } }), 200);
    expect((await json(message(token, conv), 428)).error.code).toBe("privacy_ack_required");
    // A question in this mode too: the acknowledgement first, as /messages (not 409 human_mode).
    expect((await json(ask(token, conv), 428)).error).toMatchObject({ code: "privacy_ack_required", details: question.details });
    expect((await stored(conv)).userMessages).toBe(0);

    // Acknowledged: the message goes to the person.
    await json(req("POST", `/v1/conversations/${conv}/privacy-ack`, { token, body: { version: question.details.version } }), 200);
    await json(message(token, conv), 201);
    expect((await stored(conv)).userMessages).toBe(1);

    // A request for a person on an acknowledged conversation goes through, with its reason.
    const other = await newConversation(token);
    await json(req("POST", `/v1/conversations/${other}/privacy-ack`, { token, body: { version: question.details.version } }), 200);
    await json(handoff(token, other), 200);
    expect((await stored(other)).reason).toContain("codice fiscale");
  });

  it("with the acknowledgement off, a person is asked and written to as before", async () => {
    await setAck({ enabled: false });
    const token = await session();
    const conv = await newConversation(token);
    await json(handoff(token, conv), 200);
    await json(req("POST", `/v1/admin/conversations/${conv}/assign`, { admin: true, body: { displayName: "Maria", force: true } }), 200);
    await json(message(token, conv), 201);
    // A question while the person handles it is still the 409 it was.
    expect((await json(ask(token, conv), 409)).error.details).toMatchObject({ reason: "human_mode", mode: "human" });
    // In assistant mode a message to a person is still the 409 it was.
    const fresh = await newConversation(token);
    expect((await json(message(token, fresh), 409)).error.code).toBe("conflict");
  });
});
