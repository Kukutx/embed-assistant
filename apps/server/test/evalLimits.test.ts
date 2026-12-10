/** Evaluation limits: cases answered at once, a case that runs out of time, and one run of a suite at a time. */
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
      // A case that runs out of time stops after a number that names no source.
      yield { type: "text", text: req.question.includes("slow") ? "Il Comune è aperto [1]" : "Il Comune è aperto" };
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
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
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
    // The answer so far is kept, without its number.
    expect(slow.answer).toBe("Il Comune è aperto");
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

  /**
   * A run of three cases whose job this attempt claimed (attempt 1, its lock a few minutes old), with `meanwhile`
   * done as the second case is asked, which takes longer than a beat (10 s, on the clock the run reads).
   */
  const attempt = async (name: string, meanwhile: (runId: string, jobId: string) => Promise<unknown>) => {
    const assistant = await admin("POST", "/assistants", { name, followUps: false, queryRewrite: false, guardrails: { moderation: false, promptInjection: false } }, 201);
    const suite = await admin("POST", "/evals", { name, assistantId: assistant.id }, 201);
    await admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question: "Primo: orari?" }, { question: "Secondo: orari?" }, { question: "Terzo: orari?" }] }, 201);
    const run = await admin("POST", `/evals/${suite.id}/runs`, {}, 202);
    const [job] = await sql<JobRow[]>`
      UPDATE jobs SET status = 'running', attempts = 1, locked_at = now() - interval '5 minutes' WHERE type = 'run_eval' AND payload->>'runId' = ${run.id}
      RETURNING id, tenant_id, type, payload, attempts`;
    vi.useFakeTimers({ toFake: ["Date"] });
    model.onQuestion = async (q) => {
      if (!q.startsWith("Secondo")) return;
      await meanwhile(run.id, job!.id);
      vi.setSystemTime(Date.now() + 11_000);
    };
    try {
      await runEvalJob({ sql, models: s.models, log: s.log, limits: { concurrency: 1, caseTimeoutMs: 5000 } }, job!);
    } finally {
      model.onQuestion = null;
      vi.useRealTimers();
    }
    const [end] = await sql<{ status: string; lockOld: boolean }[]>`
      SELECT r.status, j.locked_at < now() - interval '4 minutes' AS "lockOld" FROM eval_runs r, jobs j WHERE r.id = ${run.id} AND j.id = ${job!.id}`;
    const answered = (await sql<{ question: string }[]>`SELECT question FROM eval_results WHERE run_id = ${run.id} ORDER BY created_at`).map((r) => r.question);
    return { ...end!, answered };
  };
  const ALL = ["Primo: orari?", "Secondo: orari?", "Terzo: orari?"];

  it("goes on and ends the run while its attempt holds the job, leaving the job's lock to the worker", async () => {
    expect(await attempt("Tiene", async () => {})).toEqual({ status: "completed", lockOld: true, answered: ALL });
  });

  it("stops when the run is cancelled, as before", async () => {
    expect(await attempt("Annullata", (runId) => sql`UPDATE eval_runs SET status = 'cancelled' WHERE id = ${runId}`)).toEqual({
      status: "cancelled",
      lockOld: true,
      answered: ALL.slice(0, 2),
    });
  });

  it("stops an attempt left behind once another attempt claims its job, leaving the run to it and the newer attempt's lock alone", async () => {
    expect(await attempt("Ripresa", (_, jobId) => sql`UPDATE jobs SET attempts = 2 WHERE id = ${jobId}`)).toEqual({
      status: "running",
      lockOld: true,
      answered: ALL.slice(0, 2),
    });
  });

  it("ends the run, and the worker the job, when the job was set back as stale but not claimed again", async () => {
    const assistant = await admin("POST", "/assistants", { name: "Rimessa", followUps: false, queryRewrite: false, guardrails: { moderation: false, promptInjection: false } }, 201);
    const suite = await admin("POST", "/evals", { name: "Rimessa", assistantId: assistant.id }, 201);
    await admin("POST", `/evals/${suite.id}/cases`, { cases: ALL.map((question) => ({ question })) }, 201);
    // Only this run's job waits (earlier tests leave theirs).
    await sql`DELETE FROM jobs WHERE type = 'run_eval' AND status = 'queued'`;
    const run = await admin("POST", `/evals/${suite.id}/runs`, {}, 202);
    const worker = new JobWorker(sql, s.log, { run_eval: (job) => runEvalJob({ sql, models: s.models, log: s.log, limits: { concurrency: 1, caseTimeoutMs: 5000 } }, job) });
    vi.useFakeTimers({ toFake: ["Date"] });
    model.onQuestion = async (q) => {
      if (!q.startsWith("Secondo")) return;
      await sql`UPDATE jobs SET status = 'queued', locked_at = NULL WHERE type = 'run_eval' AND payload->>'runId' = ${run.id}`;
      vi.setSystemTime(Date.now() + 11_000);
    };
    try {
      expect(await worker.tick(["run_eval"])).toBe(true);
    } finally {
      model.onQuestion = null;
      vi.useRealTimers();
    }
    const done = await admin("GET", `/eval-runs/${run.id}`, undefined, 200);
    expect(done).toMatchObject({ status: "completed", completed: 3 });
    expect((await sql`SELECT status, attempts FROM jobs WHERE type = 'run_eval' AND payload->>'runId' = ${run.id}`)[0]).toEqual({ status: "succeeded", attempts: 1 });
  });

  it("stops an attempt left behind once its job failed, and the run with it", async () => {
    const failed = async (runId: string, jobId: string) => {
      await sql`UPDATE jobs SET status = 'failed', last_error = ${STOPPED_ERROR} WHERE id = ${jobId}`;
      await failEvalRun(sql, runId, STOPPED_ERROR);
    };
    expect(await attempt("Fallita", failed)).toEqual({ status: "failed", lockOld: true, answered: ALL.slice(0, 2) });
  });

  describe("starting a run while others change the suite or its assistant", () => {
    const suiteWithCase = async (name: string) => {
      const assistant = await admin("POST", "/assistants", { name, followUps: false, queryRewrite: false, guardrails: { moderation: false, promptInjection: false } }, 201);
      const suite = await admin("POST", "/evals", { name, assistantId: assistant.id }, 201);
      await admin("POST", `/evals/${suite.id}/cases`, { cases: [{ question: "Orari del Comune?" }] }, 201);
      return { assistant, suite };
    };
    const call = (method: string, path: string) =>
      app.request(`/v1/admin${path}`, { method, headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });
    const start = (suiteId: string) => call("POST", `/evals/${suiteId}/runs`);
    /** Runs `fn` while a new run takes a moment to be written (0.3 s, before its foreign-key checks). */
    const slowRuns = async (fn: () => Promise<void>) => {
      await sql.unsafe("CREATE FUNCTION slow_run() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$");
      await sql.unsafe("CREATE TRIGGER slow_run BEFORE INSERT ON eval_runs FOR EACH ROW EXECUTE FUNCTION slow_run()");
      try {
        await fn();
      } finally {
        await sql.unsafe("DROP TRIGGER slow_run ON eval_runs; DROP FUNCTION slow_run()");
      }
    };
    /** Waits until a statement of this database containing `text` sleeps (PgSleep) or waits for a lock (Lock). */
    const waiting = async (text: string, on: "PgSleep" | "Lock") => {
      for (let i = 0; i < 250; i++) {
        const [x] = await sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
            AND query LIKE ${`%${text}%`} AND ${on} IN (wait_event, wait_event_type)`;
        if (x!.n) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`no statement with "${text}" waits on ${on}`);
    };
    const runsOf = async (suiteId: string) => sql<{ id: string }[]>`SELECT id FROM eval_runs WHERE suite_id = ${suiteId}`;

    it("starts one run when two starts of a suite come at once (two tabs or admins)", async () => {
      const { suite } = await suiteWithCase("Doppio");
      let statuses: number[] = [];
      // The second start checks while the first one's run is not saved yet.
      await slowRuns(async () => {
        statuses = (await Promise.all([start(suite.id), start(suite.id)])).map((r) => r.status);
      });
      expect(statuses.sort()).toEqual([202, 409]);
      const runs = await runsOf(suite.id);
      expect(runs).toHaveLength(1);
      expect(await sql`SELECT 1 FROM jobs WHERE type = 'run_eval' AND payload->>'runId' = ${runs[0]!.id}`).toHaveLength(1);
      await admin("POST", `/eval-runs/${runs[0]!.id}/cancel`, undefined, 200);
    });

    it("and a delete of its assistant at the same moment both end without an error (no deadlock)", async () => {
      const { assistant, suite } = await suiteWithCase("Elimina");
      let statuses: number[] = [];
      await slowRuns(async () => {
        const started = start(suite.id);
        await waiting("INSERT INTO eval_runs", "PgSleep");
        // The delete takes the assistant, then its suite (cascade); the start holds the suite, then checks the assistant.
        const deleted = call("DELETE", `/assistants/${assistant.id}`);
        statuses = [(await started).status, (await deleted).status];
      });
      expect(statuses).toEqual([202, 204]);
      // The run went with the assistant.
      expect(await runsOf(suite.id)).toHaveLength(0);
    });

    it("holds the suite so that a case added meanwhile does not wait for it (FOR NO KEY UPDATE)", async () => {
      const { suite } = await suiteWithCase("Chiave");
      await slowRuns(async () => {
        const started = start(suite.id);
        await waiting("INSERT INTO eval_runs", "PgSleep");
        await sql`INSERT INTO eval_cases (id, suite_id, tenant_id, question) SELECT 'evc_meanwhile', id, tenant_id, 'Altro?' FROM eval_suites WHERE id = ${suite.id}`;
        // Written while the start still held the suite: its run was not saved yet.
        expect(await runsOf(suite.id)).toHaveLength(0);
        expect((await started).status).toBe(202);
      });
      await admin("POST", `/eval-runs/${(await runsOf(suite.id))[0]!.id}/cancel`, undefined, 200);
    });

    /** The start's answer when `table`'s row is deleted while the start waits for it. */
    const deletedMeanwhile = async (table: "eval_suites" | "assistants", id: string, suiteId: string) => {
      let deleted!: () => void;
      let release!: () => void;
      const isDeleted = new Promise<void>((r) => (deleted = r));
      const hold = new Promise<void>((r) => (release = r));
      const deleting = sql.begin(async (tx) => {
        await tx`DELETE FROM ${tx(table)} WHERE id = ${id}`;
        deleted();
        await hold;
      });
      await isDeleted;
      const started = start(suiteId);
      try {
        await waiting(`FROM ${table}`, "Lock");
      } finally {
        release();
        await deleting;
      }
      const r = await started;
      return [r.status, (await r.json()).error.code];
    };

    it("answers 404 when its suite is deleted while it waits for it", async () => {
      const { suite } = await suiteWithCase("Via");
      expect(await deletedMeanwhile("eval_suites", suite.id, suite.id)).toEqual([404, "not_found"]);
    });

    it("answers 400 when its assistant is deleted while it waits for it", async () => {
      const { assistant, suite } = await suiteWithCase("Prima");
      expect(await deletedMeanwhile("assistants", assistant.id, suite.id)).toEqual([400, "bad_request"]);
    });
  });
});
