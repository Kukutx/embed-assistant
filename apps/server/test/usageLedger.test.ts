/**
 * The usage ledger (1.0.45, migration 052): tokens and answers per tenant, widget and UTC day, kept when conversations
 * are deleted. Before, a widget's daily token budget summed its stored runs, so create → ask → delete gave the tokens
 * back and the budget never ran out; usage totals dropped the same way. Needs TEST_DATABASE_URL (the schema is dropped
 * and recreated); skipped otherwise.
 */
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { newId } from "../src/lib/ids.js";
import { createLogger } from "../src/lib/log.js";
import { budgetUsedUp, tokensUsedToday } from "../src/lib/rateLimit.js";
import { purgeExpired } from "../src/lib/retention.js";
import { addUsageOfDeletedRun } from "../src/lib/usageLedger.js";
import { ModelRegistry } from "../src/models/registry.js";
import { type ChatChunk, type ChatModel, type ChatRequest, ModelError } from "../src/models/types.js";
import { deleteTenant, getTenant, toTenant, updateTenant } from "../src/platform/tenants.js";
import { noteFailover, noteHelperUsage } from "../src/runs/timings.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";
const SECRET = "test-secret-key-0123456789abcdefghijkl";
const LEDGER = "052_usage_ledger.sql";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  let v = await read();
  while (!done(v) && Date.now() < end) {
    await sleep(50);
    v = await read();
  }
  return v;
}

interface Gate {
  wait: Promise<void>;
  release: () => void;
  reached: boolean;
}
const gate = (): Gate => {
  let release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  return { wait, release, reached: false };
};

/** A model with fixed usage per answer. It can fail before its first word or after its usage, or wait there (an answer in progress). */
class Metered implements ChatModel {
  readonly provider = "test";
  readonly model = "metered";
  calls = 0;
  /** While set, each answer waits after its first words (before its usage) until released or stopped. */
  gate: Gate | null = null;
  constructor(
    readonly id: string,
    readonly usage: { inputTokens: number; outputTokens: number },
    readonly fails?: "before" | "after",
  ) {}
  available() {
    return true;
  }
  /** Like the real adapters: the usage chunk comes last, and a call that ends early reports what it used instead. */
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    this.calls++;
    if (this.fails === "before") throw new ModelError("connection refused", true);
    let reported = false;
    try {
      yield { type: "text", text: `Answer from ${this.id}.` };
      const g = this.gate;
      if (g) {
        // Runs once the caller took the first words.
        g.reached = true;
        await new Promise<void>((resolve, reject) => {
          void g.wait.then(resolve);
          if (req.signal.aborted) reject(req.signal.reason as Error);
          req.signal.addEventListener("abort", () => reject(req.signal.reason as Error), { once: true });
        });
      }
      if (this.fails === "after") throw new ModelError("the stream broke", false);
      reported = true;
      yield { type: "usage", ...this.usage };
    } finally {
      if (!reported) req.onPartialUsage?.({ ...this.usage });
    }
  }
}

describe.skipIf(!DB)("usage ledger (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key = "";
  let tenantId = "";
  // 100 tokens an answer; failover answers 40; a broken stream 30 before it breaks; a held answer 50; helpers 10.
  const metered = new Metered("metered", { inputTokens: 80, outputTokens: 20 });
  const down = new Metered("down", { inputTokens: 999, outputTokens: 999 }, "before");
  const backup = new Metered("backup", { inputTokens: 30, outputTokens: 10 });
  const broken = new Metered("broken", { inputTokens: 25, outputTokens: 5 }, "after");
  const held = new Metered("held", { inputTokens: 40, outputTokens: 10 });
  const fast = new Metered("fast-helper", { inputTokens: 6, outputTokens: 4 });

  /** With the admin key, unless `auth` says otherwise ("" for none). */
  const req = (method: string, path: string, body?: unknown, auth = `Bearer ${key}`) =>
    app.request(path, {
      method,
      headers: { origin: SITE, ...(auth ? { authorization: auth } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const json = async (r: Response | Promise<Response>, status: number) => {
    const res = await r;
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status = 200) => json(req(method, `/v1/admin${path}`, body), status);
  /** A widget on its own assistant, on `modelAlias`. */
  const widget = async (modelAlias: string, extra: Record<string, unknown> = {}, followUps = false, sourceIds: string[] = []) => {
    const a = await admin("POST", "/assistants", { name: `On ${modelAlias}`, modelAlias, followUps, queryRewrite: false, sourceIds }, 201);
    return (await admin("POST", "/widgets", { assistantId: a.id, name: "Site", allowedOrigins: [SITE], ...extra }, 201)).widget as { id: string };
  };
  /** A visitor of the widget: new conversations, questions, deletion. */
  const visitor = async (widgetId: string) => {
    const anonymousId = `visitor-${newId("anon").slice(-20).toLowerCase()}`;
    const token = (await json(req("POST", "/v1/sessions", { widgetId, anonymousId }, ""), 201)).token as string;
    const call = (method: string, path: string, body?: unknown) => req(method, path, body, `Bearer ${token}`);
    const conversation = async () => (await json(call("POST", "/v1/conversations", {}), 201)).id as string;
    const ask = async (conv: string, content = "What are the opening hours?") => (await json(call("POST", `/v1/conversations/${conv}/runs`, { content }), 202)).run.id as string;
    /** Follows the run to its end: how the answer was written. */
    const answer = async (run: string) => {
      const text = await (await call("GET", `/v1/runs/${run}/events`)).text();
      const events = text
        .split("\n\n")
        .map((f) => f.split("\n").find((l) => l.startsWith("data: ")))
        .filter((l): l is string => !!l)
        .map((l) => JSON.parse(l.slice(6)) as { type: string; data: { message?: { mode?: string | null }; answerMode?: string | null } });
      const done = events.find((e) => e.type === "message.completed")?.data;
      return { mode: done?.message?.mode ?? null, answerMode: done?.answerMode ?? null, end: events.at(-1)?.type };
    };
    const remove = async (conv: string) => expect((await call("DELETE", `/v1/conversations/${conv}`)).status).toBe(204);
    /** A new conversation with one answered question, then deleted: the visitor's way to hide what it cost. */
    const askAndDelete = async () => {
      const conv = await conversation();
      const a = await answer(await ask(conv));
      await remove(conv);
      return a;
    };
    return { conversation, ask, answer, remove, askAndDelete, call, subject: `anon:${anonymousId}` };
  };
  const ledger = async (widgetId: string) => {
    const [r] = await sql<{ inp: string; out: string; runs: number }[]>`
      SELECT coalesce(sum(input_tokens), 0) AS inp, coalesce(sum(output_tokens), 0) AS out, coalesce(sum(runs), 0)::int AS runs
      FROM usage_ledger WHERE tenant_id = ${tenantId} AND widget_id = ${widgetId}`;
    return { inputTokens: Number(r!.inp), outputTokens: Number(r!.out), runs: r!.runs };
  };
  const storedRuns = async (widgetId: string) =>
    (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM runs WHERE tenant_id = ${tenantId} AND widget_id = ${widgetId}`)[0]!.n;

  beforeAll(async () => {
    sql = createSql(DB!, 10);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({
      SECRET_KEY: SECRET,
      DATABASE_URL: DB,
      LOG_LEVEL: "silent",
      SERVE_WIDGET: "false",
      SERVE_CONSOLE: "false",
      DEFAULT_DAILY_TOKEN_BUDGET: "0",
      RATE_LIMIT_RUNS_PER_MINUTE: "1000",
    });
    // Helper calls' tokens go to the run, as the server wires it (services.ts).
    const models = new ModelRegistry(
      { deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], down: ["extractive"] } },
      { onHelperUsage: noteHelperUsage, onFailover: (from, err, helper) => noteFailover(from, err, helper ? "helper" : "answer") },
    );
    models.register(metered, ["metered"]);
    models.register(backup, ["failover"]);
    models.register(down, ["failover", "down"]);
    models.register(broken, ["broken"]);
    models.register(held, ["held"]);
    models.register(fast, ["fast"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
  });

  afterAll(async () => {
    if (!sql) return;
    for (const m of [held, fast]) m.gate?.release();
    await s.executor.shutdown(2000);
    await sql.end({ timeout: 5 });
  });

  it("keeps a widget's tokens counted after the visitor deletes the conversation", async () => {
    const w = await widget("metered");
    const v = await visitor(w.id);
    const conv = await v.conversation();
    expect(await v.answer(await v.ask(conv))).toMatchObject({ answerMode: "model", end: "run.completed" });
    expect(await tokensUsedToday(sql, tenantId, w.id)).toBe(100);
    await v.remove(conv);
    expect(await storedRuns(w.id)).toBe(0);
    expect(await tokensUsedToday(sql, tenantId, w.id)).toBe(100);
    expect(await ledger(w.id)).toEqual({ inputTokens: 80, outputTokens: 20, runs: 1 });
  });

  it("runs the budget out after create, ask and delete, again and again: the next answer is quotes", async () => {
    const w = await widget("metered", { dailyTokenBudget: 250 });
    // Yesterday's use does not count today.
    await sql`INSERT INTO usage_ledger (tenant_id, widget_id, day, input_tokens, output_tokens, runs)
              VALUES (${tenantId}, ${w.id}, (now() AT TIME ZONE 'UTC')::date - 1, 5000, 0, 1)`;
    const v = await visitor(w.id);
    const before = metered.calls;
    for (let i = 0; i < 3; i++) expect(await v.askAndDelete(), `question ${i + 1}`).toMatchObject({ answerMode: "model", mode: null });
    expect(metered.calls - before).toBe(3);
    expect(await storedRuns(w.id)).toBe(0);
    expect(await budgetUsedUp(sql, 0, { tenantId, widgetId: w.id, budget: 250 })).toEqual({ used: 300, budget: 250 });
    // The fourth question: the extractive mode, no model call; the public config says so too.
    const conv = await v.conversation();
    expect(await v.answer(await v.ask(conv))).toMatchObject({ answerMode: "quotes", mode: "quotes_budget" });
    expect(metered.calls - before).toBe(3);
    expect((await json(req("GET", `/v1/widgets/${w.id}/config`, undefined, ""), 200)).answerMode).toBe("quotes");
    expect(await ledger(w.id)).toEqual({ inputTokens: 5240, outputTokens: 60, runs: 5 });
  });

  it("counts the tokens of a failover, of the extractive fallback, of a failed and of a stopped answer, each once", async () => {
    // Failover: the first model fails before its first word, the backup answers.
    const fo = await widget("failover");
    const vf = await visitor(fo.id);
    expect(await vf.answer(await vf.ask(await vf.conversation()))).toMatchObject({ answerMode: "model", end: "run.completed" });
    expect(await ledger(fo.id)).toEqual({ inputTokens: 30, outputTokens: 10, runs: 1 });
    // No language model answers: quotes, counted as an answer without tokens.
    const ex = await widget("down");
    const ve = await visitor(ex.id);
    expect(await ve.answer(await ve.ask(await ve.conversation()))).toMatchObject({ answerMode: "quotes", mode: "quotes_fallback" });
    expect(await ledger(ex.id)).toEqual({ inputTokens: 0, outputTokens: 0, runs: 1 });
    // A stream that breaks after its first words: the run fails with what it used.
    const br = await widget("broken");
    const vb = await visitor(br.id);
    expect(await vb.answer(await vb.ask(await vb.conversation()))).toMatchObject({ end: "run.failed" });
    expect(await ledger(br.id)).toEqual({ inputTokens: 25, outputTokens: 5, runs: 1 });
    // Stopped by the visitor while it is written.
    const st = await widget("held");
    const vs = await visitor(st.id);
    held.gate = gate();
    const run = await vs.ask(await vs.conversation());
    await until(async () => held.gate!.reached, (x) => x);
    await json(vs.call("POST", `/v1/runs/${run}/cancel`), 202);
    expect(await vs.answer(run)).toMatchObject({ end: "run.cancelled" });
    held.gate = null;
    expect(await ledger(st.id)).toEqual({ inputTokens: 40, outputTokens: 10, runs: 1 });
    // Each run's own tokens, as stored with it, are what the ledger holds: nothing twice.
    const [sum] = await sql<{ inp: string; out: string }[]>`
      SELECT sum(input_tokens) AS inp, sum(output_tokens) AS out FROM runs WHERE widget_id IN ${sql([fo.id, ex.id, br.id, st.id])}`;
    expect([Number(sum!.inp), Number(sum!.out)]).toEqual([95, 25]);
  });

  it("counts a run deleted while it is written: by the console, and by the visitor during the follow-up questions", async () => {
    // The console deletes the conversation; the run notices on its next heartbeat.
    const w = await widget("held");
    const v = await visitor(w.id);
    held.gate = gate();
    const conv = await v.conversation();
    await v.ask(conv);
    await until(async () => held.gate!.reached, (x) => x);
    await admin("DELETE", `/conversations/${conv}`, undefined, 204);
    expect(await storedRuns(w.id)).toBe(0);
    expect(await until(() => tokensUsedToday(sql, tenantId, w.id), (n) => n === 50)).toBe(50);
    held.gate.release();
    held.gate = null;
    expect(await ledger(w.id)).toEqual({ inputTokens: 40, outputTokens: 10, runs: 1 });

    // The visitor deletes as soon as the answer is shown, while follow-up questions are asked for (after an answer from passages).
    const hours = await admin("POST", "/sources", { name: "Office", type: "manual" }, 201);
    await admin("PUT", `/sources/${hours.id}/documents`, { title: "Opening hours", content: "# Opening hours\n\nThe opening hours are 9 to 13, Monday to Friday." });
    const f = await widget("metered", {}, true, [hours.id]);
    const vf = await visitor(f.id);
    fast.gate = gate();
    const c2 = await vf.conversation();
    await vf.ask(c2);
    await until(async () => fast.gate!.reached, (x) => x);
    await vf.remove(c2);
    expect(await storedRuns(f.id)).toBe(0);
    // The answer's 100 and the helper's 10.
    expect(await until(() => tokensUsedToday(sql, tenantId, f.id), (n) => n === 110)).toBe(110);
    fast.gate.release();
    fast.gate = null;
  });

  it("adds concurrent runs up exactly", async () => {
    // Through the API: answers at the same time on one widget.
    const w = await widget("metered");
    const visitors = await Promise.all(Array.from({ length: 6 }, () => visitor(w.id)));
    const results = await Promise.all(visitors.map(async (v) => v.answer(await v.ask(await v.conversation()))));
    expect(results.every((r) => r.answerMode === "model")).toBe(true);
    expect(await ledger(w.id)).toEqual({ inputTokens: 480, outputTokens: 120, runs: 6 });
    // In the database: 40 runs whose tokens are written at once, each in a transaction that waits a moment.
    const w2 = await widget("metered");
    const conv = newId("conv");
    const [a] = await sql<{ assistant_id: string }[]>`SELECT assistant_id FROM widgets WHERE id = ${w2.id}`;
    await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES (${conv}, ${tenantId}, ${a!.assistant_id}, ${w2.id}, 'anon:x', 'anonymous')`;
    const ids = Array.from({ length: 40 }, () => newId("run"));
    await Promise.all(
      ids.map(
        (id) => sql`INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version)
                    VALUES (${id}, ${tenantId}, ${conv}, ${w2.id}, 'msg_x', 'running', 'metered', 1)`,
      ),
    );
    await Promise.all(
      ids.map((id, i) =>
        sql.begin(async (tx) => {
          await tx`UPDATE runs SET status = 'completed', input_tokens = ${i + 1}, output_tokens = 2 WHERE id = ${id}`;
          await tx`SELECT pg_sleep(0.005)`;
        }),
      ),
    );
    // A run's tokens written again (the same, then more) count once, at their last value; other columns add nothing.
    await sql`UPDATE runs SET input_tokens = 1, output_tokens = 2 WHERE id = ${ids[0]!}`;
    await sql`UPDATE runs SET input_tokens = 11, output_tokens = 2 WHERE id = ${ids[0]!}`;
    await sql`UPDATE runs SET heartbeat_at = now(), source_count = 3 WHERE id = ${ids[1]!}`;
    expect(await ledger(w2.id)).toEqual({ inputTokens: 820 + 10, outputTokens: 80, runs: 40 });
  });

  it("keeps usage totals, the Insights budgets and the tenant's 30 days when conversations are deleted", async () => {
    const w = await widget("metered", { dailyTokenBudget: 1000 });
    const v = await visitor(w.id);
    const convs = [await v.conversation(), await v.conversation(), await v.conversation()];
    for (const c of convs) await v.answer(await v.ask(c));
    const read = async () => {
      const usage = await admin("GET", "/usage?days=7");
      const cap = await admin("GET", "/capacity?days=7&tz=UTC");
      const budget = cap.budgets.find((b: { widgetId: string }) => b.widgetId === w.id);
      const tenant = toTenant((await getTenant(sql, tenantId))!).usage;
      return { runs: usage.runs, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, usedToday: budget.usedToday, tenantIn: tenant.inputTokens, tenantOut: tenant.outputTokens };
    };
    // Another tenant's use (even under the same widget id) and this tenant's from 40 days ago count nowhere here.
    const other = await createTenant(sql, "Other");
    await sql`INSERT INTO usage_ledger (tenant_id, widget_id, day, input_tokens, output_tokens, runs)
              VALUES (${other}, ${w.id}, (now() AT TIME ZONE 'UTC')::date, 7000, 700, 7),
                     (${tenantId}, ${w.id}, (now() AT TIME ZONE 'UTC')::date - 40, 9000, 900, 9)`;
    const before = await read();
    expect(before.usedToday).toBe(300);
    const own = async (days: number) => {
      const [r] = await sql<{ runs: string; inp: string; out: string }[]>`
        SELECT sum(runs) AS runs, sum(input_tokens) AS inp, sum(output_tokens) AS out FROM usage_ledger
        WHERE tenant_id = ${tenantId} AND day > (now() AT TIME ZONE 'UTC')::date - ${days}::int`;
      return [Number(r!.runs), Number(r!.inp), Number(r!.out)];
    };
    expect([before.runs, before.inputTokens, before.outputTokens]).toEqual(await own(7));
    expect([before.tenantIn, before.tenantOut]).toEqual((await own(30)).slice(1));
    // The usage window is whole UTC days, today the last.
    const usage = await admin("GET", "/usage?days=7");
    const from = new Date(usage.from);
    expect(from.getUTCHours() + from.getUTCMinutes() + from.getUTCSeconds() + from.getUTCMilliseconds()).toBe(0);
    expect(Math.floor((Date.now() - from.getTime()) / 86_400_000)).toBe(6);
    // Deleted by the visitor, by the console, and with the rest of the visitor's data (erasure).
    await v.remove(convs[0]!);
    await admin("DELETE", `/conversations/${convs[1]}`, undefined, 204);
    expect(await admin("DELETE", `/subjects/${encodeURIComponent(v.subject)}`)).toMatchObject({ deletedConversations: 1 });
    expect(await storedRuns(w.id)).toBe(0);
    expect(await read()).toEqual(before);
  });

  it("does not add a run's tokens again while the run is still stored (ended elsewhere)", async () => {
    const w = await widget("metered");
    const v = await visitor(w.id);
    const conv = await v.conversation();
    const run = await v.ask(conv);
    await v.answer(run);
    const [r] = await sql<{ created_at: Date }[]>`SELECT created_at FROM runs WHERE id = ${run}`;
    const again = { runId: run, tenantId, widgetId: w.id, createdAt: r!.created_at, inputTokens: 80, outputTokens: 20 };
    expect(await addUsageOfDeletedRun(sql, again)).toBe(false);
    expect(await ledger(w.id)).toEqual({ inputTokens: 80, outputTokens: 20, runs: 1 });
    // A run whose tenant is gone (deleted meanwhile): nothing to count, and no error.
    expect(await addUsageOfDeletedRun(sql, { ...again, runId: "run_gone", tenantId: "ten_gone" })).toBe(false);
    await v.remove(conv);
    // Once deleted it is counted, on the day the run started (two days ago here).
    expect(await addUsageOfDeletedRun(sql, { ...again, createdAt: new Date(Date.now() - 2 * 86_400_000) })).toBe(true);
    const days = await sql<{ ago: number; input_tokens: string }[]>`
      SELECT (now() AT TIME ZONE 'UTC')::date - day AS ago, input_tokens FROM usage_ledger WHERE widget_id = ${w.id} ORDER BY day DESC`;
    expect(days.map((d) => [d.ago, Number(d.input_tokens)])).toEqual([[0, 80], [2, 80]]);
  });

  it("deletes a tenant while one of its runs stores its tokens (a deadlock is tried once more)", async () => {
    const t = await createTenant(sql, "Leaving");
    await sql`UPDATE tenants SET status = 'suspended' WHERE id = ${t}`;
    await sql`INSERT INTO assistants (id, tenant_id, name, greeting) VALUES ('ast_leaving', ${t}, 'A', 'Hi')`;
    await sql`INSERT INTO widgets (id, tenant_id, assistant_id, name, theme, features, identity_secret) VALUES ('wgt_leaving', ${t}, 'ast_leaving', 'W', '{}', '{}', 'x')`;
    await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES ('conv_leaving', ${t}, 'ast_leaving', 'wgt_leaving', 'anon:x', 'anonymous')`;
    await sql`INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version) VALUES ('run_leaving', ${t}, 'conv_leaving', 'wgt_leaving', 'msg_x', 'running', 'standard', 1)`;
    // The run's end holds its row, then stores its tokens (the trigger needs the tenant); the deletion starts between.
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const end = sql.begin(async (tx) => {
      await tx`SELECT id FROM runs WHERE id = 'run_leaving' FOR UPDATE`;
      await gate;
      await tx`UPDATE runs SET status = 'failed', finished_at = now(), input_tokens = 100, output_tokens = 10 WHERE id = 'run_leaving'`;
    });
    await sleep(100);
    const deleted = deleteTenant(sql, t);
    await sleep(300);
    go();
    const [ended, result] = await Promise.allSettled([end, deleted]);
    expect(ended.status).toBe("fulfilled");
    expect(result).toEqual({ status: "fulfilled", value: "deleted" });
    expect((await sql`SELECT 1 FROM usage_ledger WHERE tenant_id = ${t}`).length).toBe(0);
  });

  it("follows the retention period, keeps a deleted widget's use, and goes with its tenant", async () => {
    const t = await createTenant(sql, "Retention");
    const keep = await createTenant(sql, "Keeps");
    const row = (tenant: string, widgetId: string, daysAgo: number) =>
      sql`INSERT INTO usage_ledger (tenant_id, widget_id, day, input_tokens, output_tokens, runs)
          VALUES (${tenant}, ${widgetId}, (now() AT TIME ZONE 'UTC')::date - ${daysAgo}::int, 10, 1, 1)`;
    for (const d of [0, 5, 9, 10, 11, 30]) {
      await row(t, "wgt_r", d);
      await row(keep, "wgt_k", d);
    }
    await sql`UPDATE tenants SET retention_days = 10 WHERE id = ${t}`;
    await purgeExpired(sql, 0);
    const days = async (tenant: string) =>
      (await sql<{ ago: number }[]>`SELECT (now() AT TIME ZONE 'UTC')::date - day AS ago FROM usage_ledger WHERE tenant_id = ${tenant} ORDER BY day DESC`).map((r) => r.ago);
    // Whole UTC days before the period go; the day it starts in stays.
    expect(await days(t)).toEqual([0, 5, 9, 10]);
    expect(await days(keep)).toEqual([0, 5, 9, 10, 11, 30]);
    // The server default applies to tenants without their own period.
    await purgeExpired(sql, 7);
    expect(await days(keep)).toEqual([0, 5]);

    // A deleted widget's use stays in its tenant's totals.
    const w = await widget("metered");
    const v = await visitor(w.id);
    await v.answer(await v.ask(await v.conversation()));
    const before = (await admin("GET", "/usage?days=1")).inputTokens as number;
    await admin("DELETE", `/widgets/${w.id}`, undefined, 204);
    expect(await ledger(w.id)).toEqual({ inputTokens: 80, outputTokens: 20, runs: 1 });
    expect((await admin("GET", "/usage?days=1")).inputTokens).toBe(before);

    // A deleted tenant takes its ledger with it.
    await updateTenant(sql, t, { status: "suspended" });
    expect(await deleteTenant(sql, t)).toBe("deleted");
    expect(await days(t)).toEqual([]);
  });
});

describe.skipIf(!DB)("migration 052: the ledger from the runs already stored (postgres)", () => {
  let sql: Sql;
  let dir = "";

  beforeAll(() => {
    sql = createSql(DB!, 2);
    dir = mkdtempSync(join(tmpdir(), "ga-migrations-"));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f < LEDGER)) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
  });

  afterAll(async () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    await sql?.end({ timeout: 5 });
  });

  it("holds every stored run per tenant, widget and UTC day, then counts new ones", async () => {
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql, dir);
    const tenants = [await createTenant(sql, "A"), await createTenant(sql, "B")];
    const widgets: { tenant: string; widget: string; conv: string }[] = [];
    for (const [i, t] of [tenants[0]!, tenants[0]!, tenants[1]!].entries()) {
      const a = `ast_${i}`;
      const w = `wgt_${i}`;
      const c = `cnv_${i}`;
      await sql`INSERT INTO assistants (id, tenant_id, name, greeting) VALUES (${a}, ${t}, 'A', 'Hi')`;
      await sql`INSERT INTO widgets (id, tenant_id, assistant_id, name, theme, features, identity_secret)
                VALUES (${w}, ${t}, ${a}, 'W', '{}', '{}', 'x')`;
      await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES (${c}, ${t}, ${a}, ${w}, 'anon:x', 'anonymous')`;
      widgets.push({ tenant: t, widget: w, conv: c });
    }
    let n = 0;
    const run = (x: (typeof widgets)[number], at: string, inp: number | null, out: number | null) =>
      sql`INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version, input_tokens, output_tokens, created_at)
          VALUES (${`run_${n++}`}, ${x.tenant}, ${x.conv}, ${x.widget}, 'msg_x', 'completed', 'standard', 1, ${inp}, ${out}, ${at}::timestamptz)`;
    const [w0, w1, w2] = widgets as [(typeof widgets)[number], (typeof widgets)[number], (typeof widgets)[number]];
    // Either side of midnight UTC, and times written with an offset (counted by their UTC day).
    await run(w0, "2026-11-30T23:59:59Z", 100, 10);
    await run(w0, "2026-12-01T00:00:00Z", 200, 20);
    await run(w0, "2026-12-01T21:30:00+02:00", 1, 1);
    await run(w0, "2026-12-02T01:30:00+02:00", 5, null);
    await run(w1, "2026-12-01T12:00:00Z", null, null);
    await run(w1, "2026-10-01T12:00:00Z", 7, 3);
    await run(w2, "2026-12-01T12:00:00Z", 50, 5);
    await run(w2, "2026-12-01T13:00:00Z", 50, 5);

    expect(await migrate(sql)).toEqual(readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f >= LEDGER).sort());
    const rows = await sql<{ tenant_id: string; widget_id: string; day: string; input_tokens: string; output_tokens: string; runs: number }[]>`
      SELECT tenant_id, widget_id, to_char(day, 'YYYY-MM-DD') AS day, input_tokens, output_tokens, runs FROM usage_ledger ORDER BY widget_id, day`;
    const got = rows.map((r) => [r.widget_id, r.day, Number(r.input_tokens), Number(r.output_tokens), r.runs]);
    expect(got).toEqual([
      ["wgt_0", "2026-11-30", 100, 10, 1],
      ["wgt_0", "2026-12-01", 206, 21, 3],
      ["wgt_1", "2026-10-01", 7, 3, 1],
      ["wgt_1", "2026-12-01", 0, 0, 1],
      ["wgt_2", "2026-12-01", 100, 10, 2],
    ]);
    expect(rows.find((r) => r.widget_id === "wgt_2")!.tenant_id).toBe(tenants[1]);
    // The same as the runs themselves, summed per UTC day.
    const fromRuns = await sql<{ widget_id: string; day: string; inp: string; out: string; runs: number }[]>`
      SELECT widget_id, to_char((created_at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day,
        sum(coalesce(input_tokens, 0)) AS inp, sum(coalesce(output_tokens, 0)) AS out, count(*)::int AS runs
      FROM runs GROUP BY 1, 2 ORDER BY 1, 2`;
    expect(fromRuns.map((r) => [r.widget_id, r.day, Number(r.inp), Number(r.out), r.runs])).toEqual(got);

    // From now on the triggers count: a new run, then its tokens.
    await run(w2, "2026-12-01T14:00:00Z", null, null);
    await sql`UPDATE runs SET input_tokens = 9, output_tokens = 1 WHERE id = ${`run_${n - 1}`}`;
    const [after] = await sql<{ input_tokens: string; output_tokens: string; runs: number }[]>`
      SELECT input_tokens, output_tokens, runs FROM usage_ledger WHERE widget_id = 'wgt_2' AND day = '2026-12-01'`;
    expect([Number(after!.input_tokens), Number(after!.output_tokens), after!.runs]).toEqual([109, 11, 3]);
  });
});
