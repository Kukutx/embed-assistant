/**
 * Access mode of a widget: everyone (default) or signed-in users only.
 * Set TEST_DATABASE_URL (the schema is dropped and recreated). Skipped otherwise.
 */
import { SignJWT } from "jose";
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
const ORIGIN = "https://www.comune.example.com";

describe.skipIf(!DB)("widget access mode (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let widgetId: string;
  let identitySecret: string;

  const req = (method: string, path: string, opts: { token?: string; body?: unknown } = {}) =>
    app.request(path, {
      method,
      headers: {
        origin: ORIGIN,
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  const admin = (method: string, path: string, body?: unknown) =>
    app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const json = async (res: Response | Promise<Response>, status: number) => {
    const r = await res;
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const anonymous = () => req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "anon-access-abcdefghijklmnop" } });
  const userToken = async () => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ sub: "citizen-1", exp: now + 600, name: "Maria" }).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode(identitySecret));
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);

    const tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    const a = await json(admin("POST", "/assistants", { name: "Assistente del Comune" }), 201);
    const w = await json(admin("POST", "/widgets", { assistantId: a.id, name: "Sito", allowedOrigins: [ORIGIN] }), 201);
    widgetId = w.widget.id;
    identitySecret = w.identitySecret;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(5000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("is open to everyone by default, and says so in the public config", async () => {
    const w = await json(admin("GET", `/widgets/${widgetId}`), 200);
    expect(w).toMatchObject({ access: "everyone", signInUrl: null, signInMessage: null });
    const cfg = await json(req("GET", `/v1/widgets/${widgetId}/config`), 200);
    expect(cfg).toMatchObject({ access: "everyone", signInUrl: null, signInMessage: null });
    await json(anonymous(), 201);
  });

  it("validates the setting and keeps it when a patch leaves it out", async () => {
    await json(admin("PATCH", `/widgets/${widgetId}`, { access: "staff" }), 400);
    await json(admin("PATCH", `/widgets/${widgetId}`, { signInUrl: "javascript:alert(1)" }), 400);
    await json(admin("PATCH", `/widgets/${widgetId}`, { signInUrl: "/accedi" }), 400);
    await json(admin("PATCH", `/widgets/${widgetId}`, { signInMessage: "x".repeat(201) }), 400);
    const before = await json(anonymous(), 201);
    const conv = await json(req("POST", "/v1/conversations", { token: before.token, body: {} }), 201);

    const w = await json(
      admin("PATCH", `/widgets/${widgetId}`, { access: "signed-in", signInUrl: "https://www.comune.example.com/accedi", signInMessage: "Accedi con SPID o CIE per usare l'assistente." }),
      200,
    );
    expect(w).toMatchObject({ access: "signed-in", signInUrl: "https://www.comune.example.com/accedi" });
    expect((await json(admin("PATCH", `/widgets/${widgetId}`, { name: "Sito del Comune" }), 200)).access).toBe("signed-in");
    const cfg = await json(req("GET", `/v1/widgets/${widgetId}/config`), 200);
    expect(cfg).toMatchObject({ access: "signed-in", signInUrl: "https://www.comune.example.com/accedi", signInMessage: "Accedi con SPID o CIE per usare l'assistente." });

    // An anonymous session started before the change stops working.
    const refused = await json(req("POST", "/v1/conversations", { token: before.token, body: {} }), 403);
    expect(refused.error.code).toBe("sign_in_required");
    expect((await json(req("POST", `/v1/conversations/${conv.id}/runs`, { token: before.token, body: { content: "Orari dell'anagrafe?" } }), 403)).error.code).toBe("sign_in_required");
    expect((await req("GET", "/v1/conversations", { token: before.token })).status).toBe(403);
  });

  it("refuses anonymous sessions and serves signed-in users as before", async () => {
    const res = await json(anonymous(), 403);
    expect(res.error.code).toBe("sign_in_required");
    // A token that does not verify is never an anonymous session: here, sign in again (and why).
    const bad = await json(req("POST", "/v1/sessions", { body: { widgetId, userToken: "not-a-jwt" } }), 403);
    expect(bad.error).toMatchObject({ code: "sign_in_required", details: { reason: "token_invalid" } });

    const sess = await json(req("POST", "/v1/sessions", { body: { widgetId, userToken: await userToken() } }), 201);
    expect(sess.subject).toMatchObject({ id: "user:citizen-1", kind: "user" });
    const conv = await json(req("POST", "/v1/conversations", { token: sess.token, body: {} }), 201);
    const run = await json(req("POST", `/v1/conversations/${conv.id}/runs`, { token: sess.token, body: { content: "Orari dell'anagrafe?" } }), 202);
    expect(["queued", "running"]).toContain(run.run.status);
  });

  it("opens again to everyone", async () => {
    await json(admin("PATCH", `/widgets/${widgetId}`, { access: "everyone" }), 200);
    const sess = await json(anonymous(), 201);
    await json(req("POST", "/v1/conversations", { token: sess.token, body: {} }), 201);
    // The sign-in page and message are kept for the next time.
    expect(await json(admin("GET", `/widgets/${widgetId}`), 200)).toMatchObject({ access: "everyone", signInUrl: "https://www.comune.example.com/accedi" });
  });
});
