/**
 * Citation numbers across turns, against Postgres (TEST_DATABASE_URL; the schema is dropped and
 * recreated): an earlier answer's markers name the passages of its own search, so the model never
 * sees them in the history, where it could copy one that now names another passage.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey, insertMessage } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://comune.example";

/** Repeats its previous answer, as a model asked to go on often does, markers included. */
class Repeater implements ChatModel {
  readonly id = "repeater";
  readonly provider = "test";
  readonly model = "repeater";
  readonly seen: string[] = [];
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    const earlier = req.messages.filter((m) => m.role === "assistant" && typeof m.content === "string").at(-1);
    this.seen.push(JSON.stringify(req.messages));
    yield { type: "text", text: earlier ? String(earlier.content) : "Nothing to repeat." };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

describe.skipIf(!DB)("citations across turns (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let tenantId: string;
  let adminKey: string;
  let assistantId: string;
  let widgetId: string;
  const model = new Repeater();
  const EARLIER = "The office opens on Monday at 9 [2].";

  const req = (method: string, path: string, o: { token?: string; body?: unknown } = {}) =>
    app.request(path, {
      method,
      headers: {
        origin: ORIGIN,
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
  const json = async (res: Response | Promise<Response>, status: number) => {
    const r = await res;
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body: unknown, status: number) => json(req(method, `/v1/admin${path}`, { token: adminKey, body }), status);

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    models.register(model, ["repeater"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);
    tenantId = await createTenant(sql, "Citations");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    const src = await admin("POST", "/sources", { name: "Offices", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Registry office", content: "The registry office opens on Tuesday at 8." }, 200);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Tax office", content: "The tax office opens on Tuesday at 10." }, 200);
    const a = await admin("POST", "/assistants", { name: "Offices", modelAlias: "repeater", sourceIds: [src.id], followUps: false, queryRewrite: false }, 201);
    assistantId = a.id;
    widgetId = (await admin("POST", "/widgets", { assistantId, name: "Offices", allowedOrigins: [ORIGIN] }, 201)).widget.id;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("keeps an earlier answer's markers out of a preview's next answer", async () => {
    const from = model.seen.length;
    const r = await admin("POST", "/assistants/preview", { assistantId, question: "And on Tuesday, when do the offices open?", history: [{ role: "user", content: "When does the office open?" }, { role: "assistant", content: EARLIER }] }, 200);
    expect(model.seen.slice(from).join("\n")).not.toContain("[2]");
    // Repeated without the marker: the second passage of this search is not cited for it.
    expect(r.answer).toBe("The office opens on Monday at 9.");
    expect(r.citations).toEqual([]);
  });

  it("keeps an earlier answer's markers out of a conversation's next answer", async () => {
    const token = (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "citations-visitor-abcdefghijklmnop" } }), 201)).token as string;
    const conv = (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
    await insertMessage(sql, { tenantId, conversationId: conv, role: "user", content: "When does the office open?", status: "complete" });
    await insertMessage(sql, { tenantId, conversationId: conv, role: "assistant", content: EARLIER, status: "complete" });
    const from = model.seen.length;
    const run = (await json(req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content: "And on Tuesday, when do the offices open?" } }), 202)).run.id as string;
    let done: { message: { content: string; citations: unknown[] } } | undefined;
    for (const end = Date.now() + 8000; !done && Date.now() < end; ) {
      const [row] = await sql<{ data: typeof done }[]>`SELECT data FROM run_events WHERE run_id = ${run} AND type = 'message.completed' LIMIT 1`;
      done = row?.data;
      if (!done) await new Promise((r) => setTimeout(r, 30));
    }
    expect(model.seen.slice(from).join("\n")).not.toContain("[2]");
    expect(done?.message.content).toBe("The office opens on Monday at 9.");
    expect(done?.message.citations).toEqual([]);
  });
});
