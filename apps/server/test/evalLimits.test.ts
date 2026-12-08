/** Evaluation limits: cases answered at once, and a case that runs out of time. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { failEvalRun, runEvalJob } from "../src/evals/evals.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { JobWorker, STOPPED_ERROR, type JobRow } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest } from "../src/models/types.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;

/** A local model that answers "slow" questions too slowly; counts the calls in progress. */
class SlowModel implements ChatModel {
  readonly id = "local";
  readonly provider = "openai-compatible";
  readonly model = "slow";
  active = 0;
  peak = 0;
  /** Called as each question is asked. */
  onQuestion: ((question: string) => Promise<void>) | null = null;
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    await this.onQuestion?.(req.question);
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    try {
      yield { type: "text", text: "Il Comune è aperto" };
      const ms = req.question.includes("slow") ? 60_000 : 50;
      await new Promise<void>((ok, fail) => {
        const t = setTimeout(ok, ms);
        req.signal.addEventListener("abort", () => (clearTimeout(t), fail(req.signal.reason)), { once: true });
      });
      yield { type: "text", text: " dal lunedì al venerdì." };
    } finally {
      this.active--;
    }
  }
}

describe.skipIf(!DB)("evaluation limits (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  const model = new SlowModel();
  const admin = async (method: string, path: string, body?: unknown, status?: number) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [], aliases: { standard: [] } });
    models.register(model, ["standard"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Evals");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "ci", k.hash, k.prefix);
    adminKey = k.key;
  });

  afterAll(async () => {
    if (!sql) return;
    await s.executor.shutdown(1000);
    await sql.end({ timeout: 5 });
  });

  it("answers one case at a time when asked, and records a clear error for a case that ran out of time", async () => {
    const assistant = await admin("POST", "/assistants", { name: "Comune", followUps: false, queryRewrite: false, guardrails: { moderation: false, promptInjection: false } }, 201);
    const suite = await admin("POST", "/evals", { name: "Orari", assistantId: assistant.id }, 201);
    await admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question: "Orari del Comune?" }, { question: "slow: orari dell'anagrafe?" }, { question: "Orari della biblioteca?" }] }, 201);
    const run = await admin("POST", `/evals/${suite.id}/runs`, {}, 202);
    const worker = new JobWorker(sql, s.log, {
      ingest_source: async () => {},
      deliver_webhook: async () => {},
      run_eval: (job) => runEvalJob({ sql, models: s.models, log: s.log, limits: { concurrency: 1, caseTimeoutMs: 500 } }, job),
    });
    while (await worker.tick(["run_eval"])) {}
    const done = await admin("GET", `/eval-runs/${run.id}`, undefined, 200);
    expect(done).toMatchObject({ status: "completed", completed: 3, passed: 2 });
    expect(model.peak).toBe(1);
    const slow = done.results.find((r: { question: string }) => r.question.startsWith("slow"));
    expect(slow).toMatchObject({ passed: false, score: 0 });
    expect(slow.error).toMatch(/^timed out after 1 s \(EVAL_CASE_TIMEOUT_MS\)/);
  });

  it("ends a run as failed when its job is found stale after its last attempt, so the suite can run again; a run that ended stays as it is", async () => {
    const assistant = await admin("POST", "/assistants", { name: "Ferma", followUps: false, queryRewrite: false, guardrails: { moderation: false, promptInjection: false } }, 201);
    const suite = await admin("POST", "/evals", { name: "Ferma", assistantId: assistant.id }, 201);
    await admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question: "Orari del Comune?" }] }, 201);
    const run = await admin("POST", `/evals/${suite.id}/runs`, {}, 202);
    // Its worker stopped during its last attempt (2 at most), with the run started.
    await sql`UPDATE eval_runs SET status = 'running' WHERE id = ${run.id}`;
    await sql`UPDATE jobs SET status = 'running', attempts = 2, locked_at = now() - interval '16 minutes' WHERE type = 'run_eval' AND payload->>'runId' = ${run.id}`;
    await admin("POST", `/evals/${suite.id}/runs`, {}, 409);
    const worker = new JobWorker(sql, s.log, { run_eval: async () => {} }, 1000, undefined, {
      gaveUp: { run_eval: (job, error) => failEvalRun(sql, String(job.payload.runId), error) },
    });
    expect(await worker.tick(["run_eval"])).toBe(false);
    expect(await admin("GET", `/eval-runs/${run.id}`, undefined, 200)).toMatchObject({ status: "failed", error: STOPPED_ERROR });
    const next = await admin("POST", `/evals/${suite.id}/runs`, {}, 202);
    // One that has ended (its handler ended after all) keeps its status.
    await sql`UPDATE eval_runs SET status = 'completed' WHERE id = ${next.id}`;
    await failEvalRun(sql, next.id, STOPPED_ERROR);
    expect(await admin("GET", `/eval-runs/${next.id}`, undefined, 200)).toMatchObject({ status: "completed", error: null });
  });

  it("leaves the job's lock to the worker and still stops when cancelled: an attempt taken over never renews the newer attempt's lock", async () => {
    const assistant = await admin("POST", "/assistants", { name: "Ripresa", followUps: false, queryRewrite: false, guardrails: { moderation: false, promptInjection: false } }, 201);
    const suite = await admin("POST", "/evals", { name: "Ripresa", assistantId: assistant.id }, 201);
    await admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question: "Primo: orari?" }, { question: "Secondo: orari?" }, { question: "Terzo: orari?" }] }, 201);
    const run = await admin("POST", `/evals/${suite.id}/runs`, {}, 202);
    // This attempt claimed the job; a newer one took it over, and its lock is old.
    const [job] = await sql<JobRow[]>`
      UPDATE jobs SET status = 'running', attempts = 1, locked_at = now() WHERE type = 'run_eval' AND payload->>'runId' = ${run.id}
      RETURNING id, tenant_id, type, payload, attempts`;
    await sql`UPDATE jobs SET attempts = 2, locked_at = now() - interval '16 minutes' WHERE id = ${job!.id}`;
    // The second case is cancelled and takes longer than a beat (10 s, on the clock the run reads).
    vi.useFakeTimers({ toFake: ["Date"] });
    model.onQuestion = async (q) => {
      if (!q.startsWith("Secondo")) return;
      await sql`UPDATE eval_runs SET status = 'cancelled' WHERE id = ${run.id}`;
      vi.setSystemTime(Date.now() + 11_000);
    };
    try {
      await runEvalJob({ sql, models: s.models, log: s.log, limits: { concurrency: 1, caseTimeoutMs: 5000 } }, job!);
    } finally {
      model.onQuestion = null;
      vi.useRealTimers();
    }
    expect((await sql`SELECT 1 FROM jobs WHERE id = ${job!.id} AND locked_at < now() - interval '15 minutes'`).length).toBe(1);
    expect((await sql<{ question: string }[]>`SELECT question FROM eval_results WHERE run_id = ${run.id} ORDER BY created_at`).map((r) => r.question)).toEqual(["Primo: orari?", "Secondo: orari?"]);
  });
});
