/**
 * Production hardening against Postgres (TEST_DATABASE_URL; the schema is dropped and recreated):
 * page addresses, sessions without an Origin, ownership before cancelling, run and stream caps,
 * upload quotas, texts in the visitor's language and the shutdown drain.
 */
import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_HANDOFF_MESSAGE } from "@m-ai-a/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig, type Config } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { messages } from "../src/i18n/messages.js";
import { ApiError } from "../src/lib/errors.js";
import { createLogger } from "../src/lib/log.js";
import { RateLimiter } from "../src/lib/rateLimit.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://comune.example";
const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Streams slowly until aborted; sees images. */
class SlowModel implements ChatModel {
  readonly id = "slow";
  readonly provider = "test";
  readonly model = "slow";
  readonly vision = true;
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    for (let i = 0; i < 400; i++) {
      if (req.signal.aborted) throw req.signal.reason;
      yield { type: "text", text: `parte${i} ` };
      await sleep(20);
    }
    yield { type: "usage", inputTokens: 10, outputTokens: 10 };
  }
}

describe.skipIf(!DB)("hardening (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let widgetId: string;
  let identitySecret: string;
  let assistantId: string;
  const cfg = () => s.cfg as Config & Record<string, unknown>;

  const req = (method: string, path: string, opts: { token?: string; body?: unknown; origin?: string | null; raw?: Uint8Array } = {}) =>
    app.request(path, {
      method,
      headers: {
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.raw ? { "content-type": "image/png" } : {}),
        ...(opts.origin === null ? {} : { origin: opts.origin ?? ORIGIN }),
      },
      body: opts.raw ? opts.raw : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status?: number) => json(req(method, `/v1/admin${path}`, { token: adminKey, body, origin: null }), status);
  const session = async (anonymousId: string) => (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId } }), 201)).token as string;
  const conversation = async (token: string) => (await json(req("POST", "/v1/conversations", { token, body: {} }), 201)).id as string;
  const ask = (token: string, conv: string, content: string, extra: Record<string, unknown> = {}) => req("POST", `/v1/conversations/${conv}/runs`, { token, body: { content, ...extra } });
  const events = async (token: string, runId: string) => {
    const text = await (await req("GET", `/v1/runs/${runId}/events`, { token })).text();
    return text
      .split("\n\n")
      .map((f) => f.split("\n").find((l) => l.startsWith("data: ")))
      .filter((l): l is string => !!l)
      .map((l) => JSON.parse(l.slice(6)) as { type: string; data: Record<string, any> });
  };
  const settle = async (token: string, runId: string) => {
    for (let i = 0; i < 200; i++) {
      const run = await json(req("GET", `/v1/runs/${runId}`, { token }));
      if (run.status !== "queued" && run.status !== "running") return run;
      await sleep(25);
    }
    throw new Error("run did not end");
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const c = loadConfig({
      SECRET_KEY: "test-secret-key-0123456789abcdefghijkl",
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      SERVE_WIDGET: "false",
      SERVE_CONSOLE: "false",
      MAX_ACTIVE_RUNS_PER_IP: "2",
      MAX_STREAMS_PER_SUBJECT: "2",
      MAX_FOLLOW_STREAMS_PER_SUBJECT: "3",
    });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    models.register(new SlowModel(), ["slow"]);
    s = createServices(c, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);
    const tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    adminKey = k.key;
    const src = await admin("POST", "/sources", { name: "Servizi", type: "manual" }, 201);
    await admin("PUT", `/sources/${src.id}/documents`, { title: "Carta d'identità", content: "# Carta d'identità\n\nLa carta d'identità elettronica si richiede all'ufficio anagrafe su appuntamento." }, 200);
    assistantId = (await admin("POST", "/assistants", { name: "Sportello", sourceIds: [src.id], followUps: false, queryRewrite: false }, 201)).id;
    const w = await admin("POST", "/widgets", { assistantId, name: "Portale", allowedOrigins: [ORIGIN] }, 201);
    widgetId = w.widget.id;
    identitySecret = w.identitySecret;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("stores the page address without its query string or fragment", async () => {
    const token = await session("page-url-visitor-abcdefghijk");
    const conv = await conversation(token);
    const r = await json(ask(token, conv, "Come richiedo la carta d'identità?", { context: { url: `${ORIGIN}/servizi/anagrafe.php?pratica=123&token=abc#modulo`, title: "Anagrafe" } }), 202);
    await settle(token, r.run.id);
    const [row] = await sql<{ context: { url: string; title: string } }[]>`SELECT context FROM runs WHERE id = ${r.run.id}`;
    expect(row!.context).toEqual({ url: `${ORIGIN}/servizi/anagrafe.php`, title: "Anagrafe" });
  });

  it("refuses anonymous sessions without an Origin unless allowed, and keeps user tokens working", async () => {
    cfg().ANONYMOUS_SESSIONS_WITHOUT_ORIGIN = false;
    try {
      const anon = await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "script-visitor-abcdefghijk" }, origin: null }), 403);
      expect(anon.error.code).toBe("origin_not_allowed");
      await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "page-visitor-abcdefghijklm" } }), 201);
      const now = Math.floor(Date.now() / 1000);
      const userToken = await new SignJWT({ sub: "cittadino-1", exp: now + 600 }).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode(identitySecret));
      await json(req("POST", "/v1/sessions", { body: { widgetId, userToken }, origin: null }), 201);
      cfg().ANONYMOUS_SESSIONS_WITHOUT_ORIGIN = true;
      await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "script-visitor-abcdefghijk" }, origin: null }), 201);
    } finally {
      cfg().ANONYMOUS_SESSIONS_WITHOUT_ORIGIN = undefined;
    }
  });

  it("checks ownership before stopping a conversation's answer", async () => {
    await admin("PATCH", `/assistants/${assistantId}`, { modelAlias: "slow" }, 200);
    const a = await session("owner-visitor-abcdefghijklm");
    const b = await session("other-visitor-abcdefghijklm");
    const conv = await conversation(a);
    const r = await json(ask(a, conv, "Raccontami una storia lunga"), 202);
    await sleep(100);
    await json(req("DELETE", `/v1/conversations/${conv}`, { token: b }), 404);
    await sleep(100);
    expect((await json(req("GET", `/v1/runs/${r.run.id}`, { token: a }), 200)).status).toBe("running");
    await json(req("POST", `/v1/runs/${r.run.id}/cancel`, { token: a }), 202);
    expect((await settle(a, r.run.id)).status).toBe("cancelled");
    await json(req("DELETE", `/v1/conversations/${conv}`, { token: a }), 204);
  });

  it("limits answers in progress per client IP and open event streams per visitor, answers apart from followed chats", async () => {
    await sleep(100); // the places of earlier runs are freed just after they end
    const t1 = await session("busy-visitor-one-abcdefghij");
    const t2 = await session("busy-visitor-two-abcdefghij");
    const c1 = await conversation(t1);
    const c2 = await conversation(t2);
    const c3 = await conversation(t2);
    const r1 = await json(ask(t1, c1, "Prima domanda"), 202);
    const r2 = await json(ask(t2, c2, "Seconda domanda"), 202);
    // The server is busy, not the visitor: a code of its own, with Retry-After.
    const thirdRes = await ask(t2, c3, "Terza domanda");
    expect(thirdRes.headers.get("retry-after")).toBe("10");
    const third = await json(thirdRes, 429);
    expect(third.error.code).toBe("busy");

    // Three followed chats per visitor here (MAX_FOLLOW_STREAMS_PER_SUBJECT=3): the fourth is refused...
    const follows = [];
    for (let k = 0; k < 3; k++) follows.push(await req("GET", `/v1/conversations/${c1}/events`, { token: t1 }));
    expect(follows.map((x) => x.status)).toEqual([200, 200, 200]);
    expect((await req("GET", `/v1/conversations/${c1}/events`, { token: t1 })).status).toBe(429);
    // ...and answers keep places of their own (MAX_STREAMS_PER_SUBJECT=2): chats left open never take them.
    const open = [await req("GET", `/v1/runs/${r1.run.id}/events`, { token: t1 }), await req("GET", `/v1/runs/${r1.run.id}/events`, { token: t1 })];
    expect(open.map((x) => x.status)).toEqual([200, 200]);
    expect((await req("GET", `/v1/runs/${r1.run.id}/events`, { token: t1 })).status).toBe(429);
    for (const f of follows) await f.body?.cancel();

    for (const [t, r] of [[t1, r1], [t2, r2]] as const) {
      await json(req("POST", `/v1/runs/${r.run.id}/cancel`, { token: t }), 202);
      await settle(t, r.run.id);
    }
    for (const o of open) await o.text(); // ends with run.cancelled
    await sleep(50);
    // Their places are freed when they close.
    const followAgain = await req("GET", `/v1/conversations/${c1}/events`, { token: t1 });
    expect(followAgain.status).toBe(200);
    await followAgain.body?.cancel();
    expect((await req("GET", `/v1/runs/${r1.run.id}/events`, { token: t1 })).status).toBe(200);
    // Places are freed when runs end.
    const again = await json(ask(t2, c3, "Terza domanda"), 202);
    await json(req("POST", `/v1/runs/${again.run.id}/cancel`, { token: t2 }), 202);
    await settle(t2, again.run.id);
  });

  it("leaves room by default for visitors who share an IP (offices, schools, mobile carriers)", () => {
    expect(loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB })).toMatchObject({
      MAX_ACTIVE_RUNS_PER_IP: 40,
      RATE_LIMIT_RUNS_PER_HOUR_IP: 3000,
      RATE_LIMIT_SESSIONS_PER_HOUR_IP: 1500,
    });
  });

  it("counts only questions whose answer starts towards the network's hourly allowance", async () => {
    await admin("PATCH", `/assistants/${assistantId}`, { modelAlias: "slow" }, 200);
    await sleep(100); // the places of earlier runs are freed just after they end
    await sql`DELETE FROM rate_limits WHERE key LIKE 'run:ip:%'`;
    cfg().RATE_LIMIT_RUNS_PER_HOUR_IP = 3;
    try {
      const t1 = await session("office-visitor-one-abcdefgh");
      const t2 = await session("office-visitor-two-abcdefgh");
      const t3 = await session("office-visitor-three-abcdef");
      const [c1, c2, c3, c4] = [await conversation(t1), await conversation(t2), await conversation(t3), await conversation(t3)];
      const r1 = await json(ask(t1, c1, "Prima domanda"), 202);
      // Refused: an answer is already being written in this conversation...
      expect((await json(ask(t1, c1, "Ancora?"), 409)).error.details).toEqual({ reason: "run_active" });
      const r2 = await json(ask(t2, c2, "Seconda domanda"), 202);
      // ...and two answers are in progress on this network (MAX_ACTIVE_RUNS_PER_IP=2).
      for (let k = 0; k < 4; k++) expect((await json(ask(t3, c3, "Terza domanda"), 429)).error.code).toBe("busy");
      for (const [t, r] of [[t1, r1], [t2, r2]] as const) {
        await json(req("POST", `/v1/runs/${r.run.id}/cancel`, { token: t }), 202);
        await settle(t, r.run.id);
      }
      await sleep(50);
      // The refusals used none of the allowance: the third answer starts...
      const third = await json(ask(t3, c3, "Terza domanda"), 202);
      // ...and the fourth is over it.
      const over = await ask(t3, c4, "Quarta domanda");
      expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await json(over, 429)).error.code).toBe("rate_limited");
      // Three counted, in one clock hour or across two.
      const [counted] = await sql<{ n: number }[]>`SELECT coalesce(sum(count), 0)::int AS n FROM rate_limits WHERE key LIKE 'run:ip:%'`;
      expect(counted!.n).toBe(3);
      // The question refused for the allowance was not stored.
      expect(await sql`SELECT 1 FROM messages WHERE conversation_id = ${c4}`).toHaveLength(0);
      await json(req("POST", `/v1/runs/${third.run.id}/cancel`, { token: t3 }), 202);
      await settle(t3, third.run.id);
    } finally {
      cfg().RATE_LIMIT_RUNS_PER_HOUR_IP = 3000;
    }
  });

  it("counts requests over the last hour as it slides: a burst at :59 and one at :01 count together", async () => {
    let now = Date.UTC(2026, 11, 8, 9, 59, 0);
    const limiter = new RateLimiter(sql, Buffer.from("sliding-window-test-secret"), () => now);
    const key = `test:ip:sliding-${Date.now()}`;
    for (let k = 0; k < 5; k++) await limiter.hit(key, 6, 3600);
    // Two minutes later, in the next clock hour: 58 of the 60 minutes of 9:00 are still in the last hour.
    now = Date.UTC(2026, 11, 8, 10, 1, 0);
    await limiter.hit(key, 6, 3600);
    const refused = await limiter.hit(key, 6, 3600).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({ code: "rate_limited", details: { limit: 6, windowSeconds: 3600 } });
    // Room again once a fifth of 9:00's requests has slid out (10:12), not at 11:00.
    expect((refused as ApiError).retryAfterSeconds).toBe(11 * 60);
    // Refused requests do not count: asking on while refused does not keep a network out.
    for (let k = 0; k < 5; k++) await expect(limiter.hit(key, 6, 3600)).rejects.toBeInstanceOf(ApiError);
    now = Date.UTC(2026, 11, 8, 10, 12, 1);
    await limiter.hit(key, 6, 3600);
    await expect(limiter.hit(key, 6, 3600)).rejects.toBeInstanceOf(ApiError);
    // Two hours on, the burst has slid out entirely.
    now = Date.UTC(2026, 11, 8, 12, 0, 0);
    for (let k = 0; k < 6; k++) await limiter.hit(key, 6, 3600);
  });

  it("refuses while the last hour still counts, and says when there is room from the counts as they are", async () => {
    let now = Date.UTC(2026, 11, 8, 9, 59, 59);
    const limiter = new RateLimiter(sql, Buffer.from("sliding-window-test-secret"), () => now);
    const fresh = (name: string) => `test:ip:${name}-${Date.now()}`;
    // A full hour just before: the next hour's first request does not fit yet, though that hour has no count of its own.
    const burst = fresh("burst");
    for (let k = 0; k < 6; k++) await limiter.hit(burst, 6, 3600);
    now = Date.UTC(2026, 11, 8, 10, 0, 1);
    await expect(limiter.hit(burst, 6, 3600)).rejects.toBeInstanceOf(ApiError);

    // This hour full and nothing before: room once a third of it has slid out of the last hour, at 14:20.
    const full = fresh("full");
    now = Date.UTC(2026, 11, 8, 13, 10, 0);
    for (let k = 0; k < 3; k++) await limiter.hit(full, 3, 3600);
    expect(((await limiter.hit(full, 3, 3600).catch((err: unknown) => err)) as ApiError).retryAfterSeconds).toBe(70 * 60);
    now = Date.UTC(2026, 11, 8, 14, 19, 0);
    await expect(limiter.hit(full, 3, 3600)).rejects.toBeInstanceOf(ApiError);
    now = Date.UTC(2026, 11, 8, 14, 20, 1);
    await limiter.hit(full, 3, 3600);

    // Requests counted in transactions at the same time (as questions are): the one refused waited for the
    // others' counts, and says when there is room from them, not from what it read before waiting.
    const busy = fresh("busy");
    now = Date.UTC(2026, 11, 8, 20, 0, 0);
    for (let k = 0; k < 4; k++) await limiter.hit(busy, 10, 3600);
    now = Date.UTC(2026, 11, 8, 21, 30, 0); // half of 20:00's 4 still count
    for (let k = 0; k < 5; k++) await limiter.hit(busy, 10, 3600);
    const outcomes = await Promise.all(
      [0, 1, 2, 3].map(async (k) => {
        await sleep(k * 30);
        return sql
          .begin(async (tx) => {
            await limiter.hit(busy, 10, 3600, tx);
            await sleep(300);
          })
          .then(
            () => "counted",
            (err: unknown) => (err as ApiError).retryAfterSeconds,
          );
      }),
    );
    // 2 + 8 counted: the next fits once 20:00's 4 weigh 1, at 21:45.
    expect(outcomes.filter((x) => x === "counted")).toHaveLength(3);
    expect(outcomes.filter((x) => x !== "counted")).toEqual([15 * 60]);
  });

  it("caps uploads per visitor per day, per tenant and per IP", async () => {
    await admin("PATCH", `/widgets/${widgetId}`, { features: { attachments: true } }, 200);
    const upload = (token: string, conv: string) => req("POST", `/v1/conversations/${conv}/attachments?name=shot.png`, { token, raw: PNG });
    const t1 = await session("upload-visitor-one-abcdefgh");
    const c1 = await conversation(t1);
    cfg().UPLOAD_BYTES_PER_DAY_SUBJECT = PNG.byteLength * 2;
    await json(upload(t1, c1), 201);
    // A new conversation does not reset the visitor's quota.
    const c1b = await conversation(t1);
    await json(upload(t1, c1b), 201);
    expect((await json(upload(t1, c1b), 429)).error.code).toBe("rate_limited");

    cfg().UPLOAD_BYTES_PER_DAY_SUBJECT = 50 * 1024 * 1024;
    const [{ used }] = await sql<{ used: string }[]>`SELECT coalesce(sum(size), 0)::bigint AS used FROM attachments`;
    cfg().UPLOAD_STORAGE_PER_TENANT = Number(used) + PNG.byteLength;
    const t2 = await session("upload-visitor-two-abcdefgh");
    const c2 = await conversation(t2);
    await json(upload(t2, c2), 201);
    // Storage full is the site's limit, not the visitor's: 507 storage_full with a time to try again.
    const full = await upload(t2, c2);
    expect(full.headers.get("retry-after")).toBe("3600");
    expect((await json(full, 507)).error).toMatchObject({ code: "storage_full", message: expect.stringMatching(/storage/) });

    cfg().UPLOAD_STORAGE_PER_TENANT = 1024 * 1024 * 1024;
    cfg().UPLOADS_PER_HOUR_IP = 1;
    expect((await json(upload(t2, c2), 429)).error.code).toBe("rate_limited");
    cfg().UPLOADS_PER_HOUR_IP = 60;
  });

  it("keeps the tenant's storage cap under concurrent uploads", async () => {
    const upload = (token: string, conv: string) => req("POST", `/v1/conversations/${conv}/attachments?name=shot.png`, { token, raw: PNG });
    const visitors = await Promise.all(["race-a", "race-b", "race-c"].map(async (v) => {
      const token = await session(`upload-${v}-visitor-abcdefgh`);
      return { token, conv: await conversation(token) };
    }));
    const [{ used }] = await sql<{ used: string }[]>`SELECT coalesce(sum(size), 0)::bigint AS used FROM attachments`;
    cfg().UPLOAD_STORAGE_PER_TENANT = Number(used) + PNG.byteLength; // room for one more image
    try {
      const statuses = (await Promise.all(visitors.map((v) => upload(v.token, v.conv)))).map((r) => r.status);
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      expect(statuses.filter((s) => s === 507)).toHaveLength(2);
    } finally {
      cfg().UPLOAD_STORAGE_PER_TENANT = 0;
    }
  });

  it("counts a visitor's daily bytes only for accepted uploads, and caps tenant storage only when set", async () => {
    const upload = (token: string, conv: string, name = "shot.png", raw = PNG) =>
      req("POST", `/v1/conversations/${conv}/attachments?name=${name}`, { token, raw });
    const token = await session("upload-visitor-three-abcdef");
    const conv = await conversation(token);
    cfg().UPLOAD_BYTES_PER_DAY_SUBJECT = PNG.byteLength * 2;
    try {
      // Refused for the tenant's storage, and a file that cannot be read: neither counts.
      const [{ used }] = await sql<{ used: string }[]>`SELECT coalesce(sum(size), 0)::bigint AS used FROM attachments`;
      cfg().UPLOAD_STORAGE_PER_TENANT = Number(used);
      expect((await json(upload(token, conv), 507)).error.code).toBe("storage_full");
      // 0 turns the cap off.
      cfg().UPLOAD_STORAGE_PER_TENANT = 0;
      expect((await json(upload(token, conv, "programma.exe", Uint8Array.from([0, 1, 2, 3, 250, 251, 252, 253])), 400)).error.code).toBe("file_type");
      await json(upload(token, conv), 201);
      await json(upload(token, conv), 201);
      expect((await json(upload(token, conv), 429)).error.message).toMatch(/daily/);
    } finally {
      cfg().UPLOAD_BYTES_PER_DAY_SUBJECT = 50 * 1024 * 1024;
      cfg().UPLOAD_STORAGE_PER_TENANT = 0;
    }
  });

  it("writes the built-in default texts in the visitor's language", async () => {
    await admin(
      "PATCH",
      `/assistants/${assistantId}`,
      { modelAlias: "standard", handoff: { enabled: true, message: DEFAULT_HANDOFF_MESSAGE, url: null, label: null }, guardrails: { blockedTerms: ["parolaccia"] } },
      200,
    );
    const token = await session("italian-visitor-abcdefghijk");
    const conv = await conversation(token);
    const r = await json(ask(token, conv, "Posso scrivere una parolaccia nella domanda per la carta d'identità?"), 202);
    const evs = await events(token, r.run.id);
    const done = evs.find((e) => e.type === "message.completed")!;
    expect(done.data.message.content).toBe(messages("it").guardrailRefusal);
    expect(done.data.message.citations).toEqual([]);
    const handoff = await json(req("POST", `/v1/conversations/${conv}/handoff`, { token, body: { reason: "voglio parlare con una persona" } }), 200);
    expect(handoff.message).toBe(messages("it").handoff);
    // A visitor who switches language gets it in their newest one, although they wrote more in the first.
    const next = await json(ask(token, conv, "我看不懂意大利语，可以和工作人员说话吗？"), 202);
    await events(token, next.run.id);
    expect((await json(req("POST", `/v1/conversations/${conv}/handoff`, { token, body: {} }), 200)).message).toBe(messages("zh").handoff);
    await admin("PATCH", `/assistants/${assistantId}`, { guardrails: { blockedTerms: [] } }, 200);
  });

  it("on shutdown refuses new questions, then interrupts answers in progress with executor_lost", async () => {
    await admin("PATCH", `/assistants/${assistantId}`, { modelAlias: "slow" }, 200);
    const token = await session("shutdown-visitor-abcdefghij");
    const conv = await conversation(token);
    const other = await conversation(token);
    expect((await app.request("/readyz")).status).toBe(200);
    const r = await json(ask(token, conv, "Come posso richiedere la carta d'identità per mio figlio?"), 202);
    await sleep(100);
    const stopping = s.executor.shutdown(150);
    const refused = await json(ask(token, other, "Un'altra domanda"), 503);
    expect(refused.error.code).toBe("model_unavailable");
    expect((await app.request("/readyz")).status).toBe(503);
    await stopping;
    const evs = await events(token, r.run.id);
    expect(evs.at(-1)).toMatchObject({ type: "run.failed", data: { code: "executor_lost", message: messages("it").failed.executor_lost } });
  });
});
