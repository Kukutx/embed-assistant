/**
 * The pause costs a widget that is not paused no database read when a visitor asks or starts a conversation: the
 * route reads the cached widget first and confirms only a pause it shows on the database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/** Where each pause read on the database came from: a route (by file), or the run itself. */
const reads = vi.hoisted(() => ({ from: [] as string[] }));
vi.mock("../src/db/store.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/db/store.js")>();
  return {
    ...mod,
    widgetPausedNow: (...args: Parameters<typeof mod.widgetPausedNow>) => {
      const stack = new Error().stack ?? "";
      reads.from.push(/executor\.ts/.test(stack) ? "run" : (/routes[\\/](\w+)\.ts/.exec(stack)?.[1] ?? "other"));
      return mod.widgetPausedNow(...args);
    },
  };
});

import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://shop.example";

class EchoModel implements ChatModel {
  readonly id = "echo";
  readonly provider = "test";
  readonly model = "echo";
  available() {
    return true;
  }
  async *stream(): AsyncIterable<ChatChunk> {
    yield { type: "text", text: "Hello." };
  }
}

describe.skipIf(!DB)("pause reads of a widget that is not paused (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey = "";
  let widgetId = "";
  let token = "";
  const req = async (method: string, path: string, key: string, body?: unknown) => {
    const r = await app.request(path, {
      method,
      headers: { origin: ORIGIN, authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  /** Pause reads by routes only (the runs read theirs before each model call and tool). */
  const routeReads = () => reads.from.filter((f) => f !== "run");

  beforeAll(async () => {
    sql = createSql(DB!, 4);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const models = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
    models.register(new EchoModel(), ["standard"]);
    s = createServices(loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" }), {
      sql,
      log: createLogger("silent"),
      models,
    });
    await s.bus.listen();
    app = createApp(s);
    const tenantId = await createTenant(sql, "Reads");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "ops-key", k.hash, k.prefix);
    adminKey = k.key;
    const a = await req("POST", "/v1/admin/assistants", adminKey, { name: "Help", followUps: false, queryRewrite: false });
    widgetId = (await req("POST", "/v1/admin/widgets", adminKey, { assistantId: a.body.id, name: "Shop", allowedOrigins: [ORIGIN] })).body.widget.id;
    const session = await app.request("/v1/sessions", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ widgetId, anonymousId: "pause-reads-abcdefghijklmnop" }) });
    token = ((await session.json()) as { token: string }).token;
  });

  afterAll(async () => {
    await s?.executor.shutdown(1000);
    await sql?.end({ timeout: 5 });
  });

  it("not paused: no route reads the pause on the database; paused: the cached pause is confirmed there", async () => {
    reads.from.length = 0;
    const conv = await req("POST", "/v1/conversations", token, {});
    expect(conv.status).toBe(201);
    const asked = await req("POST", `/v1/conversations/${conv.body.id}/runs`, token, { content: "Hello?" });
    expect(asked.status).toBe(202);
    expect(routeReads()).toEqual([]);
    // Paused (this instance's cache cleared by the pause): both routes confirm it on the database and refuse.
    expect((await req("POST", `/v1/admin/widgets/${widgetId}/pause`, adminKey, { mode: "notice" })).status).toBe(200);
    expect((await req("POST", "/v1/conversations", token, {})).status).toBe(403);
    expect((await req("POST", `/v1/conversations/${conv.body.id}/runs`, token, { content: "Hello again?" })).status).toBe(403);
    expect(routeReads()).toEqual(["chat", "chat"]);
  });
});
