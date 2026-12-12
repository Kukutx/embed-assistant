/**
 * Pausing a widget: questions refused at once, nothing new started for the questions already taken (no model call, no
 * tool), conversations with a person go on, resume restores everything (on every server instance at once).
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { createLoginCode, createUser, redeemLoginCode } from "../src/auth/console.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey, pauseOf } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { ModelError, type ChatChunk, type ChatModel, type ChatRequest } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://shop.example";

/** Records every call: a paused widget must make none for visitors. */
class RecordingModel implements ChatModel {
  readonly id = "rec";
  readonly provider = "test";
  readonly model = "rec";
  requests: ChatRequest[] = [];
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    this.requests.push(req);
    yield { type: "text", text: `AI: ${req.question}` };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

describe("pauseOf", () => {
  it("reads a stored pause; a mode it does not know keeps the chat with the notice", () => {
    const at = new Date("2026-12-08T10:00:00Z");
    expect(pauseOf({ paused_at: null, paused_by: "x", pause_mode: "hide" })).toBeNull();
    expect(pauseOf({ paused_at: at, paused_by: "Ada", pause_mode: "hide" })).toEqual({ at, by: "Ada", mode: "hide" });
    expect(pauseOf({ paused_at: at, paused_by: null, pause_mode: "notice" })).toEqual({ at, by: null, mode: "notice" });
    expect(pauseOf({ paused_at: at, paused_by: undefined, pause_mode: "later-mode" })).toEqual({ at, by: null, mode: "notice" });
    expect(pauseOf({ paused_at: at, paused_by: null, pause_mode: null })?.mode).toBe("notice");
  });
});

describe.skipIf(!DB)("widget pause (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  /** Audit rows from here on are this file's pauses and resumes. */
  let since: Date;
  let widgetId: string;
  let token: string;
  /** Asked before the pause, still with the assistant. */
  let asking: string;
  /** Taken over by a person before the pause. */
  let withPerson: string;
  const tokens: Record<string, string> = {};
  const model = new RecordingModel();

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
  const json = async (res: Response | Promise<Response>, status?: number) => {
    const r = await res;
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status = 200, key = adminKey) => json(req(method, `/v1/admin${path}`, { token: key, body }), status);
  const visitor = (method: string, path: string, body?: unknown, status?: number) => json(req(method, path, { token, body }), status);
  const config = () => json(req("GET", `/v1/widgets/${widgetId}/config`), 200);
  const waitRun = async (runId: string) => {
    for (let i = 0; i < 100; i++) {
      const r = await visitor("GET", `/v1/runs/${runId}`);
      if (r.status !== "queued" && r.status !== "running") return r;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    throw new Error("run did not finish");
  };
  const ask = async (conv: string, content: string) => {
    const created = await visitor("POST", `/v1/conversations/${conv}/runs`, { content }, 202);
    return waitRun(created.run.id);
  };
  const paused = (body: { error?: { code?: string } }) => expect(body.error?.code).toBe("widget_paused");
  const handoffJobs = async () =>
    (await sql<{ body: string }[]>`SELECT payload->>'body' AS body FROM jobs WHERE type = 'deliver_webhook' AND payload->>'event' = 'handoff.requested' ORDER BY created_at`).map(
      (j) => JSON.parse(j.body).data as { conversation: { id: string }; summary: string | null },
    );
  const readinessItem = async () => ((await admin("GET", `/widgets/${widgetId}/readiness`)).items as { id: string }[]).find((x) => x.id === "paused");

  beforeAll(async () => {
    sql = createSql(DB!, 6);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
    models.register(model, ["standard"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);
    const tenantId = await createTenant(sql, "Pause");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "ops-key", k.hash, k.prefix);
    adminKey = k.key;
    for (const role of ["admin", "editor", "analyst", "agent", "viewer"] as const) {
      const user = await createUser(sql, tenantId, { email: `${role}@pause.example`, name: `${role[0]!.toUpperCase()}${role.slice(1)} User`, role });
      tokens[role] = (await redeemLoginCode(sql, await createLoginCode(sql, user!.id), 1, { ip: null, userAgent: null }))!.token;
    }
    const a = await admin("POST", "/assistants", { name: "Help", handoff: { enabled: true, message: "A person will join.", url: null, label: null }, followUps: false, queryRewrite: false }, 201);
    const w = await admin("POST", "/widgets", { assistantId: a.id, name: "Shop", allowedOrigins: [ORIGIN], features: { helpCenter: true } }, 201);
    widgetId = w.widget.id;
    await admin("POST", "/webhooks", { url: "https://helpdesk.example/hook", events: ["handoff.requested"] }, 201);
    token = (await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "pause-test-abcdefghijklmnop" } }), 201)).token;
    asking = (await visitor("POST", "/v1/conversations", {}, 201)).id;
    await ask(asking, "Where is my parcel?");
    withPerson = (await visitor("POST", "/v1/conversations", {}, 201)).id;
    await ask(withPerson, "I need help with a refund");
    await visitor("POST", `/v1/conversations/${withPerson}/handoff`, { reason: "refund" }, 200);
    await admin("POST", `/conversations/${withPerson}/assign`, { displayName: "Maria" });
  });

  afterAll(async () => {
    if (!sql) return;
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("is not paused by default", async () => {
    expect((await admin("GET", `/widgets/${widgetId}`)).paused).toBeNull();
    expect((await admin("GET", "/widgets"))[0].paused).toBeNull();
    expect((await config()).paused).toBeNull();
    expect(await readinessItem()).toBeUndefined();
    expect((await admin("GET", "/overview")).attention.pausedWidgets).toEqual([]);
  });

  it("refuses roles without config:write", async () => {
    for (const role of ["editor", "analyst", "agent", "viewer"]) {
      const refused = await admin("POST", `/widgets/${widgetId}/pause`, { mode: "hide" }, 403, tokens[role]);
      expect(refused.error.code).toBe("forbidden");
      await admin("POST", `/widgets/${widgetId}/resume`, undefined, 403, tokens[role]);
    }
    expect((await admin("GET", `/widgets/${widgetId}`)).paused).toBeNull();
  });

  it("checks the request", async () => {
    await admin("POST", `/widgets/${widgetId}/pause`, {}, 400);
    await admin("POST", `/widgets/${widgetId}/pause`, { mode: "off" }, 400);
    await admin("POST", "/widgets/wdg_missing/pause", { mode: "hide" }, 404);
    await admin("POST", "/widgets/wdg_missing/resume", undefined, 404);
    expect((await admin("GET", `/widgets/${widgetId}`)).paused).toBeNull();
  });

  it("refuses a question at once, while the cached configuration still says it is not paused", async () => {
    const before = model.requests.length;
    // The widget row is now cached for this process (5 s); the pause is written behind the cache's back.
    await visitor("GET", `/v1/conversations/${asking}`, undefined, 200);
    expect((await config()).paused).toBeNull();
    await sql`UPDATE widgets SET paused_at = now(), paused_by = 'someone', pause_mode = 'hide' WHERE id = ${widgetId}`;
    // The cache still says not paused: a new conversation is still accepted, the config still says not paused...
    await visitor("POST", "/v1/conversations", {}, 201);
    expect((await config()).paused).toBeNull();
    // ...but the question is checked on the database.
    paused(await visitor("POST", `/v1/conversations/${asking}/runs`, { content: "Still there?" }, 403));
    expect(model.requests.length).toBe(before);
    // Resumed through the API, which also clears this process's cache.
    await admin("POST", `/widgets/${widgetId}/resume`);
  });

  it("waits for a pause being saved and then refuses the question", async () => {
    await visitor("GET", `/v1/conversations/${asking}`, undefined, 200);
    let release!: () => void;
    const gate = new Promise<void>((ok) => (release = ok));
    let locked!: (pid: number) => void;
    const isLocked = new Promise<number>((ok) => (locked = ok));
    const pausing = sql.begin(async (tx) => {
      await tx`UPDATE widgets SET paused_at = now(), pause_mode = 'notice' WHERE id = ${widgetId}`;
      locked((await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
      await gate;
    });
    try {
      const pausePid = await isLocked;
      let settled = false;
      const question = visitor("POST", `/v1/conversations/${asking}/runs`, { content: "Racing the pause" }).then((r) => ((settled = true), r));
      // The question's read of the widget row waits for the pause being saved (not merely a slow request).
      let waiting = 0;
      for (let i = 0; i < 100 && !waiting; i++) {
        await new Promise((ok) => setTimeout(ok, 50));
        [{ waiting }] = await sql<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE ${pausePid}::int = ANY(pg_blocking_pids(pid)) AND query ILIKE '%FROM widgets%FOR SHARE%'`;
      }
      expect(waiting).toBe(1);
      expect(settled).toBe(false);
      release();
      await pausing;
      paused(await question);
    } finally {
      release();
      await pausing.catch(() => {});
    }
    await admin("POST", `/widgets/${widgetId}/resume`);
  });

  it("pauses: hides the chat, refuses questions, records who and when, audited", async () => {
    [{ since }] = await sql<{ since: Date }[]>`SELECT now() AS since`;
    const before = model.requests.length;
    const { updatedAt } = await admin("GET", `/widgets/${widgetId}`);
    // Cached as not paused: the pause clears this process's cache.
    expect((await config()).paused).toBeNull();
    const w = await admin("POST", `/widgets/${widgetId}/pause`, { mode: "hide" }, 200, tokens.admin);
    expect(w.paused).toEqual({ at: expect.any(String), by: "Admin User", mode: "hide" });
    expect(w.updatedAt).toBe(updatedAt);
    expect((await admin("GET", "/widgets"))[0].paused).toEqual(w.paused);
    // Visitors learn only the mode.
    expect((await config()).paused).toEqual({ mode: "hide" });

    paused(await visitor("POST", "/v1/conversations", {}, 403));
    paused(await visitor("POST", `/v1/conversations/${asking}/runs`, { content: "Hello?" }, 403));
    paused(await visitor("POST", "/v1/search", { query: "refunds" }, 403));
    paused(await visitor("GET", "/v1/help/collections", undefined, 403));
    paused(await visitor("GET", "/v1/help/articles?q=refund", undefined, 403));
    expect(model.requests.length).toBe(before);
    // What was said stays readable.
    expect((await visitor("GET", `/v1/conversations/${asking}`, undefined, 200)).id).toBe(asking);
    await json(req("POST", "/v1/sessions", { body: { widgetId, anonymousId: "pause-test-abcdefghijklmnop" } }), 201);

    const [row] = await sql<{ actor_type: string; actor_name: string; target_id: string; changes: unknown }[]>`
      SELECT actor_type, actor_name, target_id, changes FROM audit_log WHERE action = 'widgets.pause' AND at >= ${since}`;
    expect(row).toEqual({ actor_type: "user", actor_name: "admin@pause.example", target_id: widgetId, changes: { mode: "hide" } });
  });

  it("lets a conversation with a person go on", async () => {
    const before = model.requests.length;
    const sent = await visitor("POST", `/v1/conversations/${withPerson}/messages`, { content: "Any news on my refund?" }, 201);
    expect(sent).toMatchObject({ role: "user", content: "Any news on my refund?" });
    const reply = await admin("POST", `/conversations/${withPerson}/reply`, { content: "Yes, it is on its way." }, 201);
    expect(reply).toMatchObject({ author: { type: "human", name: "Maria" } });
    const seen = await visitor("GET", `/v1/conversations/${withPerson}`, undefined, 200);
    expect(seen.mode).toBe("human");
    // A question to the assistant there is refused as before: a person handles it.
    const refused = await visitor("POST", `/v1/conversations/${withPerson}/runs`, { content: "And the AI?" }, 409);
    expect(refused.error.details).toMatchObject({ reason: "human_mode" });
    expect(model.requests.length).toBe(before);
  });

  it("still takes a request for a person, without asking a model for the summary", async () => {
    const before = model.requests.length;
    const jobs = (await handoffJobs()).length;
    const done = await visitor("POST", `/v1/conversations/${asking}/handoff`, { reason: "paused chat" }, 200);
    expect(done.message).toBe("A person will join.");
    const sent = (await handoffJobs()).slice(jobs);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ conversation: { id: asking }, summary: null });
    expect(model.requests.length).toBe(before);
    expect((await admin("GET", "/conversations?handoff=waiting")).items.map((x: { id: string }) => x.id)).toContain(asking);
  });

  it("keeps the pause through other changes and changes only the mode when paused again", async () => {
    const first = (await admin("GET", `/widgets/${widgetId}`)).paused;
    await admin("PATCH", `/widgets/${widgetId}`, { name: "Shop (renamed)" });
    const patched = await admin("GET", `/widgets/${widgetId}`);
    expect(patched.paused).toEqual(first);
    // PATCH cannot resume it.
    await req("PATCH", `/v1/admin/widgets/${widgetId}`, { token: adminKey, body: { paused: null, pausedAt: null } });
    expect((await admin("GET", `/widgets/${widgetId}`)).paused).toEqual(first);

    const again = await admin("POST", `/widgets/${widgetId}/pause`, { mode: "notice" });
    expect(again.paused).toEqual({ at: first.at, by: "Admin User", mode: "notice" });
    expect((await config()).paused).toEqual({ mode: "notice" });
    paused(await visitor("POST", `/v1/conversations/${asking}/runs`, { content: "Hello?" }, 403));
  });

  it("shows the pause on the overview and as a readiness warning nobody confirms", async () => {
    const at = (await admin("GET", `/widgets/${widgetId}`)).paused.at;
    expect((await admin("GET", "/overview")).attention.pausedWidgets).toEqual([{ id: widgetId, name: "Shop (renamed)", pausedAt: at, pausedBy: "Admin User", mode: "notice" }]);
    // Paused longest first: a widget paused later comes after, though its name comes first.
    const assistantId = (await admin("GET", `/widgets/${widgetId}`)).assistantId;
    const later = (await admin("POST", "/widgets", { assistantId, name: "Aardvark", allowedOrigins: [ORIGIN] }, 201)).widget.id;
    await admin("POST", `/widgets/${later}/pause`, { mode: "hide" });
    expect((await admin("GET", "/overview")).attention.pausedWidgets.map((x: { id: string }) => x.id)).toEqual([widgetId, later]);
    await admin("POST", `/widgets/${later}/resume`);
    const item = await readinessItem();
    expect(item).toMatchObject({ id: "paused", severity: "advice", state: "todo", manual: false, confirmable: false, reason: "paused", fingerprint: null });
    const readiness = await admin("GET", `/widgets/${widgetId}/readiness`);
    expect(readiness.open.advice).toBeGreaterThan(0);
    const refused = await admin("POST", `/widgets/${widgetId}/readiness/confirm`, { check: "paused", fingerprint: "x", revision: 0 }, 400);
    expect(refused.error.details).toMatchObject({ reason: "not_confirmable" });
  });

  it("resumes: everything works again, audited", async () => {
    // Cached as paused: the resume clears this process's cache.
    expect((await config()).paused).toEqual({ mode: "notice" });
    const { updatedAt } = await admin("GET", `/widgets/${widgetId}`);
    const w = await admin("POST", `/widgets/${widgetId}/resume`, undefined, 200, tokens.admin);
    expect(w.paused).toBeNull();
    expect(w.updatedAt).toBe(updatedAt);
    // Resuming twice is fine.
    expect((await admin("POST", `/widgets/${widgetId}/resume`)).paused).toBeNull();
    expect((await config()).paused).toBeNull();
    const conv = (await visitor("POST", "/v1/conversations", {}, 201)).id;
    const before = model.requests.length;
    const run = await ask(conv, "Is the shop open?");
    expect(run.status).toBe("completed");
    expect(model.requests.length).toBeGreaterThan(before);
    await visitor("POST", "/v1/search", { query: "refunds" }, 200);
    await visitor("GET", "/v1/help/collections", undefined, 200);
    expect(await readinessItem()).toBeUndefined();
    expect((await admin("GET", "/overview")).attention.pausedWidgets).toEqual([]);
    // The summary for the team is written again.
    const jobs = (await handoffJobs()).length;
    await visitor("POST", `/v1/conversations/${conv}/handoff`, {}, 200);
    expect((await handoffJobs()).slice(jobs)[0]!.summary).toEqual(expect.any(String));

    const rows = await sql<{ action: string; actor_name: string; changes: unknown }[]>`
      SELECT action, actor_name, changes FROM audit_log
      WHERE action IN ('widgets.pause', 'widgets.resume') AND target_id = ${widgetId} AND at >= ${since} ORDER BY at, id`;
    expect(rows).toEqual([
      { action: "widgets.pause", actor_name: "admin@pause.example", changes: { mode: "hide" } },
      { action: "widgets.pause", actor_name: "ops-key", changes: { mode: "notice" } },
      { action: "widgets.resume", actor_name: "admin@pause.example", changes: null },
      { action: "widgets.resume", actor_name: "ops-key", changes: null },
    ]);
    // Only the organization's own widgets.
    const other = await createTenant(sql, "Other");
    const k = generateAdminKey();
    await insertAdminKey(sql, other, "other", k.hash, k.prefix);
    await admin("POST", `/widgets/${widgetId}/pause`, { mode: "hide" }, 404, k.key);
    expect((await admin("GET", `/widgets/${widgetId}`)).paused).toBeNull();
  });

  it("with whilePaused, changes what visitors see only while it is still paused", async () => {
    [{ since }] = await sql<{ since: Date }[]>`SELECT now() AS since`;
    // Resumed meanwhile (the test before): a form opened while it was paused must not pause it again.
    const refused = await admin("POST", `/widgets/${widgetId}/pause`, { mode: "notice", whilePaused: true }, 409);
    expect(refused.error.details).toMatchObject({ reason: "not_paused" });
    expect((await admin("GET", `/widgets/${widgetId}`)).paused).toBeNull();
    expect((await config()).paused).toBeNull();
    // A widget that does not exist (or is another organization's) stays 404.
    await admin("POST", "/widgets/wgt_missing/pause", { mode: "hide", whilePaused: true }, 404);
    // Still paused: only the mode changes, as without it.
    const p = (await admin("POST", `/widgets/${widgetId}/pause`, { mode: "hide" })).paused;
    expect((await admin("POST", `/widgets/${widgetId}/pause`, { mode: "notice", whilePaused: true })).paused).toEqual({ ...p, mode: "notice" });
    await admin("POST", `/widgets/${widgetId}/resume`);
    // The refused one is not in the audit log.
    const rows = await sql<{ action: string; changes: unknown }[]>`
      SELECT action, changes FROM audit_log WHERE target_id = ${widgetId} AND at >= ${since} ORDER BY at, id`;
    expect(rows).toEqual([
      { action: "widgets.pause", changes: { mode: "hide" } },
      { action: "widgets.pause", changes: { mode: "notice", whilePaused: true } },
      { action: "widgets.resume", changes: null },
    ]);
  });

  it("says it is paused before asking for the privacy acknowledgement", async () => {
    const assistantId = (await admin("GET", `/widgets/${widgetId}`)).assistantId;
    const theme = { privacyUrl: "https://shop.example/privacy", privacyAck: { enabled: true } };
    const other = (await admin("POST", "/widgets", { assistantId, name: "Acknowledged", allowedOrigins: [ORIGIN], theme }, 201)).widget.id;
    const own = (await json(req("POST", "/v1/sessions", { body: { widgetId: other, anonymousId: "pause-ack-abcdefghijklmnop" } }), 201)).token;
    const conv = (await json(req("POST", "/v1/conversations", { token: own, body: {} }), 201)).id;
    await admin("POST", `/widgets/${other}/pause`, { mode: "notice" });
    paused(await json(req("POST", `/v1/conversations/${conv}/runs`, { token: own, body: { content: "Hello?" } }), 403));
    await admin("POST", `/widgets/${other}/resume`);
    const ask = await json(req("POST", `/v1/conversations/${conv}/runs`, { token: own, body: { content: "Hello?" } }), 428);
    expect(ask.error.code).toBe("privacy_ack_required");
  });
});

/**
 * Writes "Writing…", then waits until the test lets it finish; a question about the cart first asks the page for it
 * (a page tool). Records the question of every call.
 */
class GatedModel implements ChatModel {
  readonly id = "gated";
  readonly provider = "test";
  readonly model = "gated";
  calls: string[] = [];
  private gate: Promise<void> = Promise.resolve();
  release: () => void = () => {};
  hold() {
    this.gate = new Promise((r) => (this.release = r));
  }
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    this.calls.push(req.question);
    if (req.question.includes("cart") && !req.messages.some((m) => m.role === "tool") && req.tools?.some((t) => t.name === "get_cart")) {
      yield { type: "tool_call", call: { id: `tu_${this.calls.length}`, name: "get_cart", input: {} } };
      return;
    }
    yield { type: "text", text: "Writing… " };
    await this.gate;
    yield { type: "text", text: `AI: ${req.question}` };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

describe.skipIf(!DB)("widget pause and the questions already taken (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let widgetId: string;
  let token: string;
  const model = new GatedModel();

  const req = (method: string, path: string, key: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { origin: ORIGIN, authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const json = async (res: Promise<Response>, status: number) => {
    const r = await res;
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const visitor = (method: string, path: string, body?: unknown, status = 200) => json(req(method, path, token, body), status);
  const admin = (path: string, body?: unknown) => json(req("POST", `/v1/admin${path}`, adminKey, body), 200);
  const adminGet = (path: string) => json(req("GET", `/v1/admin${path}`, adminKey), 200);
  /** Failed answers as Overview (Needs attention) and Usage count them. */
  const failures = async () => [(await adminGet("/overview")).attention.failedAnswers, (await adminGet("/usage?days=1")).failedRuns];
  const until = async (test: () => Promise<boolean> | boolean, what: string) => {
    for (let i = 0; i < 200; i++) {
      if (await test()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`timed out: ${what}`);
  };
  const runRow = async (id: string) => (await sql<{ status: string; error_code: string | null }[]>`SELECT status, error_code FROM runs WHERE id = ${id}`)[0]!;
  const events = (id: string) => sql<{ type: string; data: Record<string, any> }[]>`SELECT type, data FROM run_events WHERE run_id = ${id} ORDER BY seq`;
  /** Ended, with its last event written: the status is stored just before it, so a busy machine may read one without the other. */
  const ended = (id: string) =>
    until(
      async () => !["queued", "running"].includes((await runRow(id)).status) && (await events(id)).some((e) => ["run.completed", "run.failed", "run.cancelled"].includes(e.type)),
      `run ${id} ended`,
    );
  const ask = async (content: string, extra: Record<string, unknown> = {}) => {
    const conv = (await visitor("POST", "/v1/conversations", {}, 201)).id as string;
    return (await visitor("POST", `/v1/conversations/${conv}/runs`, { content, ...extra }, 202)).run.id as string;
  };

  beforeAll(async () => {
    sql = createSql(DB!, 6);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    // One answer at a time: a second question waits for a place.
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", MAX_CONCURRENT_RUNS: "1" });
    const models = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
    models.register(model, ["standard"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    await s.bus.listen();
    app = createApp(s);
    const tenantId = await createTenant(sql, "Pause runs");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "ops-key", k.hash, k.prefix);
    adminKey = k.key;
    const a = await json(req("POST", "/v1/admin/assistants", adminKey, { name: "Help", followUps: false, queryRewrite: false }), 201);
    widgetId = (await json(req("POST", "/v1/admin/widgets", adminKey, { assistantId: a.id, name: "Shop", allowedOrigins: [ORIGIN] }), 201)).widget.id;
    token = (await json(app.request("/v1/sessions", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ widgetId, anonymousId: "pause-runs-abcdefghijklmnop" }) }), 201)).token;
  });

  afterAll(async () => {
    if (!sql) return;
    model.release();
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("a question waiting for a place ends without reaching the model, stopped and not failed; the answer being written finishes", async () => {
    model.hold();
    const writing = await ask("first question");
    await until(() => model.calls.includes("first question"), "the first answer started");
    const waiting = await ask("second question");
    expect((await runRow(waiting)).status).toBe("queued");
    await admin(`/widgets/${widgetId}/pause`, { mode: "notice" });
    model.release();
    await ended(writing);
    await ended(waiting);
    expect(await runRow(writing)).toMatchObject({ status: "completed", error_code: null });
    expect((await events(writing)).find((e) => e.type === "message.completed")!.data.message.content).toContain("AI: first question");
    // An administrator's act, not a failure: stopped, with its own code.
    expect(await runRow(waiting)).toMatchObject({ status: "cancelled", error_code: "widget_paused" });
    const last = (await events(waiting)).at(-1)!;
    expect(last).toMatchObject({ type: "run.cancelled", data: { reason: "widget_paused", message: "The assistant is paused for now. Please try again later." } });
    expect(model.calls).not.toContain("second question");
    expect(await failures()).toEqual([0, 0]);
    await admin(`/widgets/${widgetId}/resume`);
  });

  it("a question waiting for the page's tool result ends without calling the model again", async () => {
    model.calls.length = 0;
    const run = await ask("What is in my cart?", { clientTools: [{ name: "get_cart", description: "Items in the visitor's cart", parameters: { type: "object", properties: {} } }] });
    await until(async () => (await events(run)).some((e) => e.type === "tool.input_required"), "the page was asked for its tool");
    const callId = (await events(run)).find((e) => e.type === "tool.input_required")!.data.callId as string;
    await admin(`/widgets/${widgetId}/pause`, { mode: "hide" });
    await visitor("POST", `/v1/runs/${run}/tool-results`, { callId, output: { items: 2 } }, 204);
    await ended(run);
    expect(await runRow(run)).toMatchObject({ status: "cancelled", error_code: "widget_paused" });
    expect((await events(run)).at(-1)).toMatchObject({ type: "run.cancelled", data: { reason: "widget_paused" } });
    // The answer begun before the tool is stopped with it.
    const [answer] = await sql<{ status: string }[]>`SELECT m.status FROM messages m JOIN runs r ON r.assistant_message_id = m.id WHERE r.id = ${run}`;
    expect(answer).toEqual({ status: "cancelled" });
    expect(model.calls).toEqual(["What is in my cart?"]);
    expect(await failures()).toEqual([0, 0]);
    await admin(`/widgets/${widgetId}/resume`);
  });

  it("resumed, questions are answered again", async () => {
    const run = await ask("third question");
    await ended(run);
    expect(await runRow(run)).toMatchObject({ status: "completed" });
  });
});

/** Arguments of the tools a "Later: <tool>" question calls. */
const LATER_INPUT: Record<string, Record<string, unknown>> = { cancel_order: { orderId: "A-42" }, wx__get_weather: { city: "Rome" }, wxa__get_weather: { city: "Rome" } };

/**
 * Answers by keywords and records every call by kind: an action to cancel an order (confirmed by the visitor), one to
 * read an order's status and a knowledge search, each after a first sentence; "Later: <tool>" writes "One moment." and
 * then calls that tool; else "Writing…" and the answer. `hold()` keeps an answer (or a tool call) waiting until
 * `release()`; `helperGate` keeps the guardrail check or the rewrite of a question for the search waiting.
 */
class ToolModel implements ChatModel {
  readonly id = "tools";
  readonly provider = "test";
  readonly model = "tools";
  calls: { kind: "answer" | "classifier" | "rewrite" | "suggestions"; q: string; at: number }[] = [];
  private gate: Promise<void> = Promise.resolve();
  release: () => void = () => {};
  helperGate: Promise<void> | null = null;
  hold() {
    this.gate = new Promise((r) => (this.release = r));
  }
  available() {
    return true;
  }
  /** Calls of a kind made after `t`. */
  after(t: number, kind: "answer" | "classifier" | "rewrite" | "suggestions" = "answer") {
    return this.calls.filter((c) => c.kind === kind && c.at > t);
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    if (req.system?.startsWith("You suggest follow-up")) {
      this.calls.push({ kind: "suggestions", q: req.question, at: Date.now() });
      yield { type: "text", text: "And on Saturday?" };
      return;
    }
    if (req.system?.startsWith("You rewrite the user's latest message")) {
      this.calls.push({ kind: "rewrite", q: req.question, at: Date.now() });
      if (this.helperGate) await this.helperGate;
      yield { type: "text", text: "registry office opening hours on Saturday" };
      return;
    }
    if ((req.maxOutputTokens ?? 9999) <= 50) {
      this.calls.push({ kind: "classifier", q: req.question, at: Date.now() });
      if (this.helperGate) await this.helperGate;
      yield { type: "text", text: "ALLOW" };
      return;
    }
    this.calls.push({ kind: "answer", q: req.question, at: Date.now() });
    const has = (n: string) => req.tools?.some((t) => t.name === n);
    if (req.messages.at(-1)!.role !== "tool") {
      const later = /^Later: (\w+)$/.exec(req.question)?.[1];
      if (later && has(later)) {
        yield { type: "text", text: "One moment." };
        await this.gate;
        yield { type: "tool_call", call: { id: `tu_l_${this.calls.length}`, name: later, input: LATER_INPUT[later] ?? {} } };
        return;
      }
      if (/cancel order/.test(req.question) && has("cancel_order")) {
        yield { type: "text", text: "Let me cancel it." };
        yield { type: "tool_call", call: { id: `tu_c_${this.calls.length}`, name: "cancel_order", input: { orderId: "A-42" } } };
        return;
      }
      if (/order status/.test(req.question) && has("get_order_status")) {
        yield { type: "text", text: "Let me check." };
        await this.gate;
        yield { type: "tool_call", call: { id: `tu_s_${this.calls.length}`, name: "get_order_status", input: { orderId: "A-42" } } };
        return;
      }
      if (/look it up/.test(req.question) && has("search_knowledge")) {
        yield { type: "text", text: "Let me look." };
        await this.gate;
        yield { type: "tool_call", call: { id: `tu_k_${this.calls.length}`, name: "search_knowledge", input: { query: "opening hours" } } };
        return;
      }
    }
    yield { type: "text", text: "Writing… " };
    await this.gate;
    yield { type: "text", text: `AI: ${req.question}` };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

describe.skipIf(!DB)("after a pause nothing new starts: no model call, no tool (two server instances, postgres)", () => {
  let sqlA: Sql;
  let sqlB: Sql;
  let A: Services;
  let B: Services;
  let appA: ReturnType<typeof createApp>;
  let appB: ReturnType<typeof createApp>;
  let action: Server;
  /** Requests the actions' server received, and when. */
  const hits: { url: string; at: number }[] = [];
  /** An MCP server (the legacy protocol, plain JSON replies) with one read-only tool; the tools it was asked to run. */
  let mcp: Server;
  const mcpCalls: string[] = [];
  const model = new ToolModel();
  let adminKey: string;
  /**
   * Widgets of an assistant with actions (and the help center), of one with a knowledge search, of one with a guardrail,
   * of one with an MCP server, and of one with an MCP server whose tool asks the visitor first.
   */
  const widget = { shop: "", knowledge: "", rewritten: "", guarded: "", agent: "", agentAsks: "" };
  let shopAssistant = "";

  type App = ReturnType<typeof createApp>;
  const call = (app: App, method: string, path: string, key: string | null, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        origin: ORIGIN,
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const json = async (res: Promise<Response>) => {
    const r = await res;
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const admin = async (app: App, method: string, path: string, body?: unknown, status = 200) => {
    const r = await json(call(app, method, `/v1/admin${path}`, adminKey, body));
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    return r.body;
  };
  const pause = (app: App, id: string) => admin(app, "POST", `/widgets/${id}/pause`, { mode: "notice" });
  const resume = (app: App, id: string) => admin(app, "POST", `/widgets/${id}/resume`);
  let visitors = 0;
  const session = async (app: App, w: string) => (await json(call(app, "POST", "/v1/sessions", null, { widgetId: w, anonymousId: `after-pause-${++visitors}-abcdefghijklmnop` }))).body.token as string;
  const conversation = async (app: App, token: string) => (await json(call(app, "POST", "/v1/conversations", token, {}))).body.id as string;
  const ask = (app: App, token: string, conv: string, content: string) => json(call(app, "POST", `/v1/conversations/${conv}/runs`, token, { content }));
  /** A question in a new conversation of `w`, on instance A; its run's id and the visitor's token. */
  const asked = async (w: string, content: string) => {
    const token = await session(appA, w);
    const r = await ask(appA, token, await conversation(appA, token), content);
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    return { id: r.body.run.id as string, token };
  };
  const runRow = async (id: string) =>
    (await sqlA<{ status: string; error_code: string | null; assistant_message_id: string | null }[]>`
      SELECT status, error_code, assistant_message_id FROM runs WHERE id = ${id}`)[0]!;
  const answerOf = async (id: string) =>
    (await sqlA<{ status: string; content: string }[]>`SELECT m.status, m.content FROM messages m JOIN runs r ON r.assistant_message_id = m.id WHERE r.id = ${id}`)[0];
  const events = (id: string) => sqlA<{ type: string; data: Record<string, any> }[]>`SELECT type, data FROM run_events WHERE run_id = ${id} ORDER BY seq`;
  const until = async (test: () => Promise<boolean> | boolean, what: string) => {
    for (let i = 0; i < 400; i++) {
      if (await test()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`timed out: ${what}`);
  };
  /** Ended, with its last event written (the status is stored just before it). */
  const ended = (id: string) =>
    until(async () => !["queued", "running"].includes((await runRow(id)).status) && (await events(id)).some((e) => /^run\.(completed|failed|cancelled)$/.test(e.type)), `run ${id} ended`);
  /** Stopped by the pause: cancelled with its code, its last event saying so. */
  const cutByPause = async (id: string) => {
    expect(await runRow(id)).toMatchObject({ status: "cancelled", error_code: "widget_paused" });
    expect((await events(id)).at(-1)).toMatchObject({ type: "run.cancelled", data: { reason: "widget_paused" } });
  };
  const newWidget = async (assistantId: string, name: string) =>
    (await admin(appA, "POST", "/widgets", { assistantId, name, allowedOrigins: [ORIGIN], features: { helpCenter: true } }, 201)).widget.id as string;
  /** Runs counted by status in /metrics (all deployments). */
  const runMetrics = async () => {
    const text = await (await appA.request("/metrics")).text();
    const out: Record<string, number> = {};
    for (const [, labels, n] of text.matchAll(/^ga_runs_total\{([^}]*)\} (\d+)/gm)) {
      const status = /status="(\w+)"/.exec(labels!)![1]!;
      out[status] = (out[status] ?? 0) + Number(n);
    }
    return out;
  };
  /** A guarded question cut while its guardrail check runs (no answer begun); returns its run id. */
  const cutWhilePrepared = async () => {
    let release!: () => void;
    model.helperGate = new Promise((r) => (release = r));
    const before = model.calls.length;
    const { id } = await asked(widget.guarded, "guarded question");
    await until(() => model.calls.slice(before).some((c) => c.kind === "classifier"), "the guardrail check started");
    await pause(appB, widget.guarded);
    const pausedAt = Date.now();
    release();
    model.helperGate = null;
    await ended(id);
    await resume(appA, widget.guarded);
    return { id, pausedAt };
  };

  beforeAll(async () => {
    action = createServer((rq, rs) => {
      rq.resume();
      rq.on("end", () => {
        hits.push({ url: rq.url!, at: Date.now() });
        rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rq.url!.endsWith("/cancel") ? { cancelled: true } : { status: "shipped" }));
      });
    });
    await new Promise<void>((r) => action.listen(0, "127.0.0.1", r));
    const actions = `http://127.0.0.1:${(action.address() as AddressInfo).port}`;
    mcp = createServer((rq, rs) => {
      let raw = "";
      rq.on("data", (c) => (raw += c));
      rq.on("end", () => {
        const m = JSON.parse(raw) as { id?: string; method: string; params?: { name?: string } };
        const reply = (body: unknown) => rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...(body as object) }));
        if (m.method === "notifications/initialized") return rs.writeHead(202).end();
        if (m.method === "initialize") return reply({ result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "weather", version: "1" } } });
        if (m.method === "tools/list") {
          const tool = { name: "get_weather", description: "Weather in a city.", inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] }, annotations: { readOnlyHint: true } };
          return reply({ result: { tools: [tool] } });
        }
        if (m.method === "tools/call") {
          mcpCalls.push(m.params?.name ?? "");
          return reply({ result: { content: [{ type: "text", text: "Sunny" }], isError: false } });
        }
        reply({ error: { code: -32601, message: "Method not found" } });
      });
    });
    await new Promise<void>((r) => mcp.listen(0, "127.0.0.1", r));
    sqlA = createSql(DB!, 6);
    await sqlA.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sqlA);
    sqlB = createSql(DB!, 6);
    const env = { SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", OUTBOUND_ALLOW_PRIVATE_NETWORKS: "true" };
    const registry = () => {
      const m = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
      m.register(model, ["standard"]);
      return m;
    };
    A = createServices(loadConfig(env), { sql: sqlA, log: createLogger("silent"), models: registry() });
    B = createServices(loadConfig(env), { sql: sqlB, log: createLogger("silent"), models: registry() });
    await A.bus.listen();
    await B.bus.listen();
    appA = createApp(A);
    appB = createApp(B);
    const tenantId = await createTenant(sqlA, "After pause");
    const k = generateAdminKey();
    await insertAdminKey(sqlA, tenantId, "ops-key", k.hash, k.prefix);
    adminKey = k.key;
    const cancel = await admin(appA, "POST", "/actions", {
      name: "cancel_order", title: "Cancelling your order", description: "Cancel an order.", method: "POST",
      url: `${actions}/orders/{orderId}/cancel`,
      parameters: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] }, confirm: true,
    }, 201);
    const status = await admin(appA, "POST", "/actions", {
      name: "get_order_status", title: "Checking your order", description: "Look up an order.", method: "GET",
      url: `${actions}/orders/{orderId}`,
      parameters: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] },
    }, 201);
    const shop = await admin(appA, "POST", "/assistants", { name: "Shop", followUps: false, queryRewrite: false, actionIds: [cancel.id, status.id] }, 201);
    const source = await admin(appA, "POST", "/sources", { name: "Office", type: "manual" }, 201);
    await admin(appA, "PUT", `/sources/${source.id}/documents`, { title: "Opening hours", content: "The registry office is open Monday to Friday, 9 to 13." });
    const knowledge = await admin(appA, "POST", "/assistants", { name: "Office", followUps: true, queryRewrite: false, agenticSearch: true, sourceIds: [source.id] }, 201);
    const rewritten = await admin(appA, "POST", "/assistants", { name: "Office, rewritten", followUps: false, queryRewrite: true, sourceIds: [source.id] }, 201);
    const guarded = await admin(appA, "POST", "/assistants", { name: "Guarded", followUps: false, queryRewrite: false, guardrails: { moderation: true } }, 201);
    shopAssistant = shop.id;
    widget.shop = await newWidget(shop.id, "Shop");
    widget.knowledge = await newWidget(knowledge.id, "Office");
    widget.rewritten = await newWidget(rewritten.id, "Office, rewritten");
    widget.guarded = await newWidget(guarded.id, "Guarded");
    // The model is offered a remote tool only once a person approves it as listed (1.0.45); a call asks the visitor
    // first when both the server and the approval say so.
    const person = await createUser(sqlA, tenantId, { email: "approver@pause.example", name: "Approver", role: "admin" });
    const personToken = (await redeemLoginCode(sqlA, await createLoginCode(sqlA, person!.id), 1, { ip: null, userAgent: null }))!.token;
    const mcpAgent = async (name: string, confirm: boolean) => {
      const server = await admin(appA, "POST", "/mcp-servers", { name, title: "Weather", url: `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`, confirm }, 201);
      const approved = await json(call(appA, "POST", `/v1/admin/mcp-servers/${server.id}/approve`, personToken, {
        tools: (server.tools as { name: string; digest: string }[]).map((t) => ({ name: t.name, digest: t.digest, confirm })),
      }));
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      const agent = await admin(appA, "POST", "/assistants", { name: `Agent ${name}`, followUps: false, queryRewrite: false, mcpServerIds: [server.id] }, 201);
      return newWidget(agent.id, `Agent ${name}`);
    };
    widget.agent = await mcpAgent("wx", false);
    widget.agentAsks = await mcpAgent("wxa", true);
  });

  afterAll(async () => {
    model.release();
    await A?.executor.shutdown(1000);
    await B?.executor.shutdown(1000);
    await sqlA?.end({ timeout: 5 });
    await sqlB?.end({ timeout: 5 });
    action?.close();
    mcp?.close();
  });

  it("an action the visitor approves after the pause is not performed; the answer begun stays, stopped", async () => {
    hits.length = 0;
    const { id, token } = await asked(widget.shop, "Please cancel order A-42");
    await until(async () => (await events(id)).some((e) => e.type === "tool.input_required"), "the visitor was asked to confirm");
    const callId = (await events(id)).find((e) => e.type === "tool.input_required")!.data.callId as string;
    const answers = model.calls.filter((c) => c.kind === "answer").length;
    await pause(appB, widget.shop);
    // The approval is still taken (as documented); the run then ends without performing the action.
    expect((await json(call(appA, "POST", `/v1/runs/${id}/tool-results`, token, { callId, approved: true }))).status).toBe(204);
    await ended(id);
    await cutByPause(id);
    expect(hits).toEqual([]);
    expect((await events(id)).map((e) => e.type)).not.toContain("tool.completed");
    expect(await answerOf(id)).toEqual({ status: "cancelled", content: "Let me cancel it." });
    expect(model.calls.filter((c) => c.kind === "answer")).toHaveLength(answers);
    // Resumed, the question asked again performs the action once.
    await resume(appA, widget.shop);
    const again = await asked(widget.shop, "Please cancel order A-42");
    await until(async () => (await events(again.id)).some((e) => e.type === "tool.input_required"), "asked again to confirm");
    const callId2 = (await events(again.id)).find((e) => e.type === "tool.input_required")!.data.callId as string;
    await json(call(appA, "POST", `/v1/runs/${again.id}/tool-results`, again.token, { callId: callId2, approved: true }));
    await ended(again.id);
    expect((await runRow(again.id)).status).toBe("completed");
    expect(hits.map((h) => h.url)).toEqual(["/orders/A-42/cancel"]);
  });

  it("an answer being written whose model then calls an action: the action does not run, what was written stays", async () => {
    hits.length = 0;
    model.hold();
    const { id } = await asked(widget.shop, "What is my order status?");
    await until(async () => (await events(id)).some((e) => e.type === "message.delta"), "the answer is being written");
    await pause(appB, widget.shop);
    model.release();
    await ended(id);
    await cutByPause(id);
    expect(hits).toEqual([]);
    expect((await events(id)).map((e) => e.type)).not.toContain("tool.started");
    expect(await answerOf(id)).toEqual({ status: "cancelled", content: "Let me check." });
    await resume(appA, widget.shop);
  });

  for (const [what, tool] of [
    ["a page tool", "fill_form"],
    ["an MCP server's tool", "wx__get_weather"],
    ["an MCP server's tool that asks the visitor first", "wxa__get_weather"],
    ["an action that asks the visitor first", "cancel_order"],
  ] as const) {
    it(`${what} the model asks for after the pause does not start, and nobody is asked to confirm it`, async () => {
      hits.length = 0;
      mcpCalls.length = 0;
      model.hold();
      const w = tool === "wx__get_weather" ? widget.agent : tool === "wxa__get_weather" ? widget.agentAsks : widget.shop;
      const token = await session(appA, w);
      const conv = await conversation(appA, token);
      const page = tool === "fill_form" ? { clientTools: [{ name: "fill_form", description: "Fill in the form on the page", parameters: { type: "object", properties: {} } }] } : {};
      const r = await json(call(appA, "POST", `/v1/conversations/${conv}/runs`, token, { content: `Later: ${tool}`, ...page }));
      expect(r.status, JSON.stringify(r.body)).toBe(202);
      const id = r.body.run.id as string;
      await until(async () => (await events(id)).some((e) => e.type === "message.delta"), "the answer is being written");
      await pause(appB, w);
      model.release();
      await ended(id);
      await cutByPause(id);
      const types = (await events(id)).map((e) => e.type);
      expect(types).not.toContain("tool.input_required");
      expect(types).not.toContain("tool.started");
      expect(hits).toEqual([]);
      expect(mcpCalls).toEqual([]);
      expect(await answerOf(id)).toEqual({ status: "cancelled", content: "One moment." });
      await resume(appA, w);
    });
  }

  it("a knowledge search the model asks for after the pause is not run", async () => {
    model.hold();
    const { id } = await asked(widget.knowledge, "Can you look it up for me?");
    await until(async () => (await events(id)).some((e) => e.type === "message.delta"), "the answer is being written");
    await pause(appA, widget.knowledge);
    const pausedAt = Date.now();
    model.release();
    await ended(id);
    await cutByPause(id);
    const types = (await events(id)).map((e) => e.type);
    expect(types).not.toContain("tool.started");
    // Only the search made before the answer began.
    expect(types.filter((t) => t === "retrieval.completed")).toHaveLength(1);
    expect(model.after(pausedAt)).toEqual([]);
    await resume(appA, widget.knowledge);
  });

  it("an answer that needs no tool finishes in full; no model is asked for follow-up questions after the pause", async () => {
    model.hold();
    const { id } = await asked(widget.knowledge, "When is the registry office open?");
    await until(async () => (await events(id)).some((e) => e.type === "message.delta"), "the answer is being written");
    await pause(appB, widget.knowledge);
    const pausedAt = Date.now();
    model.release();
    await ended(id);
    expect(await runRow(id)).toMatchObject({ status: "completed", error_code: null });
    expect(await answerOf(id)).toEqual({ status: "complete", content: "Writing… AI: When is the registry office open?" });
    expect((await events(id)).map((e) => e.type)).not.toContain("message.suggestions");
    expect(model.calls.filter((c) => c.at > pausedAt)).toEqual([]);
    // Running, the same answer gets its follow-up questions.
    await resume(appA, widget.knowledge);
    const again = await asked(widget.knowledge, "When is the registry office open?");
    await ended(again.id);
    expect((await events(again.id)).find((e) => e.type === "message.suggestions")?.data.suggestions).toEqual(["And on Saturday?"]);
  });

  it("a question still being prepared when the pause returns (its guardrail check running) never reaches the model", async () => {
    const { id, pausedAt } = await cutWhilePrepared();
    await cutByPause(id);
    expect(model.after(pausedAt)).toEqual([]);
    // No answer was begun: the visitor sees nothing written for it.
    expect((await runRow(id)).assistant_message_id).toBeNull();
    expect((await events(id)).map((e) => e.type)).not.toContain("message.started");
  });

  it("a follow-up question paused while it is rewritten for the search: the search (its embedding model) does not start", async () => {
    const token = await session(appA, widget.rewritten);
    const conv = await conversation(appA, token);
    const first = await ask(appA, token, conv, "When is the registry office open?");
    await ended(first.body.run.id);
    let release!: () => void;
    model.helperGate = new Promise((r) => (release = r));
    const before = model.calls.length;
    const id = (await ask(appA, token, conv, "And on Saturday?")).body.run.id as string;
    await until(() => model.calls.slice(before).some((c) => c.kind === "rewrite"), "the question is being rewritten");
    await pause(appB, widget.rewritten);
    const pausedAt = Date.now();
    release();
    model.helperGate = null;
    await ended(id);
    await cutByPause(id);
    expect((await events(id)).map((e) => e.type)).not.toContain("retrieval.completed");
    expect(model.after(pausedAt)).toEqual([]);
    await resume(appA, widget.rewritten);
  });

  it("runs cut by a pause count as stopped, not as failed: the runs metric and the health page", async () => {
    const before = await runMetrics();
    await cutWhilePrepared();
    const after = await runMetrics();
    expect(after.cancelled ?? 0).toBe((before.cancelled ?? 0) + 1);
    expect(after.failed ?? 0).toBe(before.failed ?? 0);
    const health = await admin(appA, "GET", "/capacity?days=1&tz=UTC");
    expect(health.current.failed).toBe(0);
  });

  it("a resume on another instance counts there at once: questions, new conversations, searches and the help center", async () => {
    // A widget instance A has not read yet; a visitor with a conversation from before the pause, through instance B.
    const w = await newWidget(shopAssistant, "Shop, two instances");
    const token = await session(appB, w);
    const conv = await conversation(appB, token);
    await pause(appB, w);
    // Instance A reads the widget now, paused (kept for 5 s), and refuses.
    expect((await json(call(appA, "GET", `/v1/conversations/${conv}`, token))).status).toBe(200);
    expect((await ask(appA, token, conv, "Still there?")).body.error.code).toBe("widget_paused");
    expect((await json(call(appA, "POST", "/v1/search", token, { query: "hours" }))).status).toBe(403);
    await resume(appB, w);
    // At once on A, whatever it keeps: the pause it read is confirmed on the database first.
    expect((await json(call(appA, "POST", "/v1/conversations", token, {}))).status).toBe(201);
    const r = await ask(appA, token, conv, "Hello again");
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect((await json(call(appA, "POST", "/v1/search", token, { query: "hours" }))).status).toBe(200);
    expect((await json(call(appA, "GET", "/v1/help/collections", token))).status).toBe(200);
    await ended(r.body.run.id);
  });
});

type CallKind = "answer" | "classifier" | "rewrite" | "suggestions" | "summary";
/** What each kind of call answers when it does not fail. */
const FLAKY_TEXT: Record<Exclude<CallKind, "answer">, string> = { classifier: "ALLOW", rewrite: "registry office opening hours", suggestions: "And on Saturday?", summary: "- The visitor wants help." };

/**
 * One deployment of two: it fails the kinds of call in `fails` (a 503 before any text, which fails over to the next
 * deployment) once `release()` lets it; other calls it answers. Records every call by kind.
 */
class FlakyModel implements ChatModel {
  readonly provider = "test";
  readonly model = "flaky";
  calls: CallKind[] = [];
  fails = new Set<CallKind>();
  private gate: Promise<void> = Promise.resolve();
  release: () => void = () => {};
  constructor(readonly id: string) {}
  hold() {
    this.gate = new Promise((r) => (this.release = r));
  }
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    const kind: CallKind = req.system.startsWith("You suggest follow-up")
      ? "suggestions"
      : req.system.startsWith("You rewrite")
        ? "rewrite"
        : req.system.startsWith("Summarize a support conversation")
          ? "summary"
          : req.maxOutputTokens <= 50
            ? "classifier"
            : "answer";
    this.calls.push(kind);
    if (this.fails.has(kind)) {
      await this.gate;
      throw new ModelError("overloaded (503)", true, 503);
    }
    yield { type: "text", text: kind === "answer" ? `${this.id}: ${req.question}` : FLAKY_TEXT[kind] };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

describe.skipIf(!DB)("after a pause no model call goes on to another deployment (two server instances, postgres)", () => {
  let sqlA: Sql;
  let sqlB: Sql;
  let A: Services;
  let B: Services;
  let appA: ReturnType<typeof createApp>;
  let appB: ReturnType<typeof createApp>;
  let adminKey = "";
  /** Tried first; the second deployment answers when it fails. */
  const first = new FlakyModel("first");
  const second = new FlakyModel("second");
  /**
   * Widgets of an assistant that answers only, one with a guardrail, one that rewrites follow-up questions, one with
   * both, one with follow-up suggestions, one with a request for a person.
   */
  const widget = { plain: "", guarded: "", rewritten: "", both: "", followUps: "", handoff: "" };

  type App = ReturnType<typeof createApp>;
  const call = (app: App, method: string, path: string, key: string | null, body?: unknown) =>
    app.request(path, {
      method,
      headers: { origin: ORIGIN, ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const json = async (res: Promise<Response>) => {
    const r = await res;
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const admin = async (app: App, method: string, path: string, body?: unknown, status = 200) => {
    const r = await json(call(app, method, `/v1/admin${path}`, adminKey, body));
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    return r.body;
  };
  let visitors = 0;
  /** A visitor of `w` (on instance A) with a conversation. */
  const visitor = async (w: string) => {
    const token = (await json(call(appA, "POST", "/v1/sessions", null, { widgetId: w, anonymousId: `failover-${++visitors}-abcdefghijklmnop` }))).body.token as string;
    const conv = (await json(call(appA, "POST", "/v1/conversations", token, {}))).body.id as string;
    const ask = async (content: string) => {
      const r = await json(call(appA, "POST", `/v1/conversations/${conv}/runs`, token, { content }));
      expect(r.status, JSON.stringify(r.body)).toBe(202);
      return r.body.run.id as string;
    };
    return { token, conv, ask };
  };
  const runRow = async (id: string) =>
    (await sqlA<{ status: string; error_code: string | null; assistant_message_id: string | null }[]>`SELECT status, error_code, assistant_message_id FROM runs WHERE id = ${id}`)[0]!;
  const events = (id: string) => sqlA<{ type: string; data: Record<string, any> }[]>`SELECT type, data FROM run_events WHERE run_id = ${id} ORDER BY seq`;
  const until = async (test: () => Promise<boolean> | boolean, what: string) => {
    for (let i = 0; i < 400; i++) {
      if (await test()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`timed out: ${what}`);
  };
  const ended = (id: string) =>
    until(async () => !["queued", "running"].includes((await runRow(id)).status) && (await events(id)).some((e) => /^run\.(completed|failed|cancelled)$/.test(e.type)), `run ${id} ended`);
  const cutByPause = async (id: string) => {
    expect(await runRow(id)).toMatchObject({ status: "cancelled", error_code: "widget_paused" });
    expect((await events(id)).at(-1)).toMatchObject({ type: "run.cancelled", data: { reason: "widget_paused" } });
  };
  /**
   * `start` asks; the first deployment fails its `kinds` of call, which wait until the pause (on instance B) has
   * returned. Returns when `done` resolves (the run ended, by default), the widget resumed, with the calls the second
   * deployment got once the pause had returned.
   */
  const failingAfterPause = async (w: string, kinds: CallKind[], start: () => Promise<string | void>, done?: () => Promise<unknown>) => {
    first.fails = new Set(kinds);
    first.hold();
    const before = first.calls.length;
    const id = await start();
    await until(() => kinds.every((k) => first.calls.slice(before).includes(k)), `the first deployment was asked (${kinds.join(", ")})`);
    await admin(appB, "POST", `/widgets/${w}/pause`, { mode: "notice" });
    const paused = second.calls.length;
    first.release();
    if (done) await done();
    else await ended(id!);
    first.fails.clear();
    await admin(appA, "POST", `/widgets/${w}/resume`);
    return { id: id as string, afterPause: second.calls.slice(paused) };
  };

  beforeAll(async () => {
    sqlA = createSql(DB!, 6);
    await sqlA.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sqlA);
    sqlB = createSql(DB!, 6);
    const env = { SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" };
    const registry = () => {
      const m = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
      // The one registered last is tried first.
      m.register(second, ["standard"]);
      m.register(first, ["standard"]);
      return m;
    };
    A = createServices(loadConfig(env), { sql: sqlA, log: createLogger("silent"), models: registry() });
    B = createServices(loadConfig(env), { sql: sqlB, log: createLogger("silent"), models: registry() });
    await A.bus.listen();
    await B.bus.listen();
    appA = createApp(A);
    appB = createApp(B);
    const tenantId = await createTenant(sqlA, "Failover");
    const k = generateAdminKey();
    await insertAdminKey(sqlA, tenantId, "ops-key", k.hash, k.prefix);
    adminKey = k.key;
    const source = await admin(appA, "POST", "/sources", { name: "Office", type: "manual" }, 201);
    await admin(appA, "PUT", `/sources/${source.id}/documents`, { title: "Opening hours", content: "The registry office is open Monday to Friday, 9 to 13." });
    await admin(appA, "POST", "/webhooks", { url: "https://helpdesk.example/hook", events: ["handoff.requested"] }, 201);
    const assistants = {
      plain: { followUps: false, queryRewrite: false },
      guarded: { followUps: false, queryRewrite: false, guardrails: { moderation: true } },
      rewritten: { followUps: false, queryRewrite: true, sourceIds: [source.id] },
      both: { followUps: false, queryRewrite: true, sourceIds: [source.id], guardrails: { moderation: true } },
      followUps: { followUps: true, queryRewrite: false, sourceIds: [source.id] },
      handoff: { followUps: false, queryRewrite: false, handoff: { enabled: true, message: "A person will join.", url: null, label: null } },
    };
    for (const [name, settings] of Object.entries(assistants) as [keyof typeof widget, object][]) {
      const a = await admin(appA, "POST", "/assistants", { name, ...settings }, 201);
      widget[name] = (await admin(appA, "POST", "/widgets", { assistantId: a.id, name, allowedOrigins: [ORIGIN] }, 201)).widget.id;
    }
  });

  afterAll(async () => {
    first.release();
    await A?.executor.shutdown(1000);
    await B?.executor.shutdown(1000);
    await sqlA?.end({ timeout: 5 });
    await sqlB?.end({ timeout: 5 });
  });

  it("the answer: the run ends stopped by the pause, the other deployment is not asked", async () => {
    const { ask } = await visitor(widget.plain);
    const { id, afterPause } = await failingAfterPause(widget.plain, ["answer"], () => ask("Opening hours?"));
    await cutByPause(id);
    expect(afterPause).toEqual([]);
    // Not paused, the same failure goes on to the other deployment, which answers.
    first.fails = new Set(["answer"]);
    const again = await ask("Opening hours?");
    await ended(again);
    first.fails.clear();
    expect((await runRow(again)).status).toBe("completed");
    expect((await events(again)).find((e) => e.type === "message.completed")!.data.message.content).toBe("second: Opening hours?");
  });

  it("the guardrail check: the run ends stopped by the pause before an answer begins, the other deployment is not asked", async () => {
    const { ask } = await visitor(widget.guarded);
    const { id, afterPause } = await failingAfterPause(widget.guarded, ["classifier"], () => ask("Opening hours?"));
    await cutByPause(id);
    expect((await runRow(id)).assistant_message_id).toBeNull();
    expect(afterPause).toEqual([]);
  });

  it("the rewrite of a follow-up question for the search: the run ends stopped by the pause, no search, the other deployment is not asked", async () => {
    const { ask } = await visitor(widget.rewritten);
    await ended(await ask("When is the registry office open?"));
    const { id, afterPause } = await failingAfterPause(widget.rewritten, ["rewrite"], () => ask("And on Saturday?"));
    await cutByPause(id);
    expect((await events(id)).map((e) => e.type)).not.toContain("retrieval.completed");
    expect(afterPause).toEqual([]);
  });

  it("the guardrail check and the rewrite stopped together: the run ends stopped by the pause, the server goes on", async () => {
    const { ask } = await visitor(widget.both);
    await ended(await ask("When is the registry office open?"));
    const { id, afterPause } = await failingAfterPause(widget.both, ["classifier", "rewrite"], () => ask("And on Saturday?"));
    await cutByPause(id);
    expect(afterPause).toEqual([]);
    // The check stopped both calls; the one the run no longer waited for is let go without an unhandled rejection.
    await new Promise((r) => setTimeout(r, 50));
    await ended(await ask("And on Sunday?"));
  });

  it("the follow-up suggestions: none, the answer and its run complete, the other deployment is not asked", async () => {
    const { ask } = await visitor(widget.followUps);
    const { id, afterPause } = await failingAfterPause(widget.followUps, ["suggestions"], () => ask("Opening hours?"));
    expect(await runRow(id)).toMatchObject({ status: "completed", error_code: null });
    expect((await events(id)).map((e) => e.type)).not.toContain("message.suggestions");
    expect(afterPause).toEqual([]);
  });

  it("the summary for the team of a request for a person: none, the request is taken, the other deployment is not asked", async () => {
    const { token, conv, ask } = await visitor(widget.handoff);
    await ended(await ask("I need help with a refund"));
    const jobs = () =>
      sqlA<{ body: string }[]>`SELECT payload->>'body' AS body FROM jobs WHERE type = 'deliver_webhook' AND payload->>'event' = 'handoff.requested'`.then((rows) =>
        rows.map((j) => JSON.parse(j.body).data as { conversation: { id: string }; summary: string | null }).filter((d) => d.conversation.id === conv),
      );
    let request!: Promise<{ status: number }>;
    const { afterPause } = await failingAfterPause(
      widget.handoff,
      ["summary"],
      async () => {
        request = json(call(appA, "POST", `/v1/conversations/${conv}/handoff`, token, { reason: "refund" }));
      },
      () => request,
    );
    expect((await request).status).toBe(200);
    expect(await jobs()).toEqual([expect.objectContaining({ summary: null })]);
    expect(afterPause).toEqual([]);
  });
});
