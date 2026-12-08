/**
 * The job queue against Postgres: a job that runs long, in a worker whose other lanes keep ticking, runs once and
 * ends as it should; its lock is renewed while it runs, up to the longest run time, when it is left behind.
 */
import type { Logger } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant } from "../src/db/store.js";
import { enqueueJob, JobWorker, STOPPED_ERROR, type JobRow } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger(process.env.TEST_LOG ?? "silent");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!DB)("job worker (postgres)", () => {
  let sql: Sql;
  let tenantId: string;
  /** Handlers held until the test lets them end (ok or with an error). */
  const running: { end: (fail?: boolean) => void }[] = [];
  const handler = () => new Promise<void>((ok, ko) => running.push({ end: (fail) => (fail ? ko(new Error("crawl failed")) : ok()) }));
  const started = async (n: number) => {
    for (let i = 0; i < 300 && running.length < n; i++) await sleep(10);
    expect(running).toHaveLength(n);
  };
  const state = async (id: string) => (await sql<{ status: string; attempts: number }[]>`SELECT status, attempts FROM jobs WHERE id = ${id}`)[0];
  /** The job has run longer than the stale limit (15 minutes) without its lock being renewed. */
  const longAgo = (id: string) => sql`UPDATE jobs SET locked_at = now() - interval '16 minutes' WHERE id = ${id}`;
  /** Its lock was renewed in the last minute. */
  const renewed = async (id: string) => (await sql`SELECT 1 FROM jobs WHERE id = ${id} AND locked_at > now() - interval '1 minute'`).length;

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    tenantId = await createTenant(sql, "Comune");
  });

  afterEach(async () => {
    for (const r of running.splice(0)) r.end();
    await sql`DELETE FROM jobs`;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("ends a long job once, as succeeded, when another lane of its worker finds it stale meanwhile", async () => {
    const w = new JobWorker(sql, log, { ingest_source: handler, deliver_webhook: async () => {} });
    const id = await enqueueJob(sql, tenantId, "ingest_source", { sourceId: "src_long" });
    const crawl = w.tick(["ingest_source"]);
    await started(1);
    await longAgo(id);
    // The webhook lane ticks and sets it back to queued; the crawl goes on and ends.
    await w.tick(["deliver_webhook"]);
    expect(await state(id)).toEqual({ status: "queued", attempts: 1 });
    running[0]!.end();
    await crawl;
    expect(await state(id)).toEqual({ status: "succeeded", attempts: 1 });
    // Nothing to run again.
    expect(await w.tick(["ingest_source"])).toBe(false);
    expect(running).toHaveLength(1);
  });

  it("fails a long job that keeps failing after its last attempt", async () => {
    const w = new JobWorker(sql, log, { ingest_source: handler, deliver_webhook: async () => {} });
    const id = await enqueueJob(sql, tenantId, "ingest_source", { sourceId: "src_failing" });
    for (let attempt = 1; attempt <= 3; attempt++) {
      await sql`UPDATE jobs SET run_after = now() WHERE id = ${id}`;
      const crawl = w.tick(["ingest_source"]);
      await started(attempt);
      await longAgo(id);
      await w.tick(["deliver_webhook"]);
      running[attempt - 1]!.end(true);
      await crawl;
      expect(await state(id)).toEqual({ status: attempt < 3 ? "queued" : "failed", attempts: attempt });
    }
    await sql`UPDATE jobs SET run_after = now() WHERE id = ${id}`;
    expect(await w.tick(["ingest_source"])).toBe(false);
  });

  it("fails a job found stale at its last attempt, and has its work ended; one with attempts left is set back as before", async () => {
    const ended: [string, string][] = [];
    const w = new JobWorker(sql, log, { check_suggestions: handler, deliver_webhook: async () => {} }, 1000, undefined, {
      gaveUp: { check_suggestions: async (job: JobRow, error: string) => void ended.push([job.id, error]) },
    });
    // Two checks (2 attempts at most) whose worker stopped: one at its last attempt, one at its first.
    const last = await enqueueJob(sql, tenantId, "check_suggestions", { assistantId: "ast_last" });
    const first = await enqueueJob(sql, tenantId, "check_suggestions", { assistantId: "ast_first" });
    await sql`UPDATE jobs SET status = 'running', attempts = CASE WHEN id = ${last} THEN 2 ELSE 1 END, locked_at = now() - interval '16 minutes' WHERE id IN ${sql([last, first])}`;
    expect(await w.tick(["deliver_webhook"])).toBe(false);
    expect(await state(last)).toEqual({ status: "failed", attempts: 2 });
    expect((await sql<{ last_error: string }[]>`SELECT last_error FROM jobs WHERE id = ${last}`)[0]!.last_error).toBe(STOPPED_ERROR);
    expect(ended).toEqual([[last, STOPPED_ERROR]]);
    expect(await state(first)).toEqual({ status: "queued", attempts: 1 });
    // Not run again: only the one with an attempt left.
    const again = w.tick(["check_suggestions"]);
    await started(1);
    expect(await state(first)).toEqual({ status: "running", attempts: 2 });
    running[0]!.end();
    await again;
    expect(await w.tick(["check_suggestions"])).toBe(false);
    expect(await state(last)).toEqual({ status: "failed", attempts: 2 });
  });

  it("goes on when ending the work of a job failed as stale fails: the job stays failed, a warning says so, the next job runs", async () => {
    const warned: string[] = [];
    const watched = Object.assign(Object.create(log) as Logger, { warn: (_: unknown, msg?: string) => void warned.push(String(msg)) });
    const w = new JobWorker(sql, watched, { check_suggestions: handler }, 1000, undefined, {
      gaveUp: { check_suggestions: async () => Promise.reject(new Error("the database went away")) },
    });
    const stale = await enqueueJob(sql, tenantId, "check_suggestions", { assistantId: "ast_stale" });
    await sql`UPDATE jobs SET status = 'running', attempts = 2, locked_at = now() - interval '16 minutes' WHERE id = ${stale}`;
    const next = await enqueueJob(sql, tenantId, "check_suggestions", { assistantId: "ast_next" });
    const ticking = w.tick(["check_suggestions"]);
    await started(1);
    running[0]!.end();
    expect(await ticking).toBe(true);
    expect(await state(stale)).toEqual({ status: "failed", attempts: 2 });
    expect(await state(next)).toEqual({ status: "succeeded", attempts: 1 });
    expect(warned).toContain("the work of a failed job could not be set failed");
  });

  it("keeps a job failed as stale after its last attempt failed when that attempt ends at last, as it succeeds or fails", async () => {
    const w = new JobWorker(sql, log, { check_suggestions: handler, deliver_webhook: async () => {} });
    const ok = await enqueueJob(sql, tenantId, "check_suggestions", { assistantId: "ast_late_ok" });
    const ko = await enqueueJob(sql, tenantId, "check_suggestions", { assistantId: "ast_late_ko" });
    // Their last attempt (2 at most).
    await sql`UPDATE jobs SET attempts = 1 WHERE id IN ${sql([ok, ko])}`;
    const endsOk = w.tick(["check_suggestions"]);
    await started(1);
    const endsKo = w.tick(["check_suggestions"]);
    await started(2);
    await longAgo(ok);
    await longAgo(ko);
    await w.tick(["deliver_webhook"]);
    const failed = async (id: string) => (await sql`SELECT status, attempts, last_error FROM jobs WHERE id = ${id}`)[0];
    expect(await failed(ok)).toEqual({ status: "failed", attempts: 2, last_error: STOPPED_ERROR });
    running[0]!.end();
    running[1]!.end(true);
    await endsOk;
    await endsKo;
    expect(await failed(ok)).toEqual({ status: "failed", attempts: 2, last_error: STOPPED_ERROR });
    expect(await failed(ko)).toEqual({ status: "failed", attempts: 2, last_error: STOPPED_ERROR });
  });

  it("renews the lock of a job while it runs, so it is never taken for stale", async () => {
    const w = new JobWorker(sql, log, { ingest_source: handler, deliver_webhook: async () => {} }, 1000, undefined, { heartbeatMs: 50 });
    const id = await enqueueJob(sql, tenantId, "ingest_source", { sourceId: "src_beating" });
    const crawl = w.tick(["ingest_source"]);
    await started(1);
    await longAgo(id);
    // Renewed within a beat or two.
    await expect.poll(async () => (await sql`SELECT 1 FROM jobs WHERE id = ${id} AND locked_at > now() - interval '1 minute'`).length, { timeout: 2000 }).toBe(1);
    await w.tick(["deliver_webhook"]);
    // Still running, so another worker cannot claim it.
    expect(await state(id)).toEqual({ status: "running", attempts: 1 });
    const other = new JobWorker(sql, log, { ingest_source: handler });
    expect(await other.tick(["ingest_source"])).toBe(false);
    running[0]!.end();
    await crawl;
    expect(await state(id)).toEqual({ status: "succeeded", attempts: 1 });
    // Not after it ended (each job would leave a query a minute behind): even on a row that looks running.
    await sql`UPDATE jobs SET status = 'running' WHERE id = ${id}`;
    await longAgo(id);
    await sleep(200);
    expect((await sql`SELECT 1 FROM jobs WHERE id = ${id} AND locked_at > now() - interval '1 minute'`).length).toBe(0);
  });

  it("never renews the lock of a newer attempt: an attempt taken over leaves it alone", async () => {
    const w = new JobWorker(sql, log, { ingest_source: handler }, 1000, undefined, { heartbeatMs: 50 });
    const id = await enqueueJob(sql, tenantId, "ingest_source", { sourceId: "src_taken" });
    const crawl = w.tick(["ingest_source"]);
    await started(1);
    // Another worker took it over (attempt 2), and its lock is now some minutes old.
    const [{ lockedAt }] = await sql<{ lockedAt: Date }[]>`UPDATE jobs SET attempts = 2, locked_at = now() - interval '5 minutes' WHERE id = ${id} RETURNING locked_at AS "lockedAt"`;
    await sleep(250);
    // The first attempt beat several times meanwhile, but not on the newer attempt's lock.
    expect((await sql<{ lockedAt: Date }[]>`SELECT locked_at AS "lockedAt" FROM jobs WHERE id = ${id}`)[0]!.lockedAt).toEqual(lockedAt);
    running[0]!.end();
    await crawl;
    expect(await state(id)).toEqual({ status: "running", attempts: 2 });
  });

  it("leaves a job still running after the longest run time behind: its lane takes the next job, it runs again once stale, and the first attempt's end records nothing", async () => {
    const warned: string[] = [];
    const watched = Object.assign(Object.create(log) as Logger, { warn: (_: unknown, msg?: string) => void warned.push(String(msg)) });
    const ceilings = () => warned.filter((m) => m.includes("JOB_MAX_RUN_MS")).length;
    const w = new JobWorker(sql, watched, { ingest_source: handler }, 1000, undefined, { heartbeatMs: 50, maxRunMs: 500 });
    const id = await enqueueJob(sql, tenantId, "ingest_source", { sourceId: "src_hanging" });
    const next = await enqueueJob(sql, tenantId, "ingest_source", { sourceId: "src_next" });
    const first = w.tick(["ingest_source"]);
    await started(1);
    // Renewed within the limit.
    await longAgo(id);
    await expect.poll(() => renewed(id), { timeout: 2000 }).toBe(1);
    // Past it: the tick ends while the handler still runs, said once; the lock is no longer renewed.
    expect(await first).toBe(true);
    expect(ceilings()).toBe(1);
    expect(await state(id)).toEqual({ status: "running", attempts: 1 });
    await sql`UPDATE jobs SET locked_at = now() - interval '5 minutes' WHERE id = ${id}`;
    await sleep(250);
    expect(await renewed(id)).toBe(0);
    // The lane takes its next job.
    const second = w.tick(["ingest_source"]);
    await started(2);
    running[1]!.end();
    await second;
    expect(await state(next)).toEqual({ status: "succeeded", attempts: 1 });
    // The handler left behind ends before anything took its job over: still nothing recorded.
    running[0]!.end();
    await sleep(200);
    expect(await state(id)).toEqual({ status: "running", attempts: 1 });
    // Stale: set back and run again, by the same worker.
    await longAgo(id);
    const again = w.tick(["ingest_source"]);
    await started(3);
    expect(await state(id)).toEqual({ status: "running", attempts: 2 });
    running[2]!.end();
    await again;
    expect(await state(id)).toEqual({ status: "succeeded", attempts: 2 });
    expect(ceilings()).toBe(1);
  });
});
