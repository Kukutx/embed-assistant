/** Evaluation limits: cases answered at once, and a case that runs out of time. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { runEvalJob } from "../src/evals/evals.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { JobWorker } from "../src/knowledge/jobs.js";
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
  available() {
    return true;
  }
  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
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
});
