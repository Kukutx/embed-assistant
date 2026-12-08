/**
 * The job queue takes turns per tenant: one tenant's backlog (hundreds of suggestion checks) never holds another
 * tenant's jobs back, jobs of one tenant keep their order, and neither type of a shared lane waits behind the other's
 * backlog. Needs TEST_DATABASE_URL.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant } from "../src/db/store.js";
import { enqueueJob, JobWorker, type JobRow, type JobType } from "../src/knowledge/jobs.js";
import { createLogger } from "../src/lib/log.js";
import { deleteTenant } from "../src/platform/tenants.js";
import { requestSuggestionCheck } from "../src/suggestions/queue.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger(process.env.TEST_LOG ?? "silent");

describe.skipIf(!DB)("job queue: turns per tenant (postgres)", () => {
  let sql: Sql;
  let big: string;
  let small: string;
  /** Jobs in the order a worker ran them. */
  const ran: JobRow[] = [];
  const record = async (job: JobRow) => void ran.push(job);
  /** Runs every ready job of the lane, one at a time, as one worker does. */
  const drain = async (w: JobWorker, lane: JobType[]) => {
    while (await w.tick(lane));
  };
  const who = (job: JobRow) => (job.tenant_id === big ? "big" : "small");

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    big = await createTenant(sql, "Comune grande");
    small = await createTenant(sql, "Comune piccolo");
  });

  afterEach(async () => {
    ran.length = 0;
    await sql`DELETE FROM jobs`;
    await sql`DELETE FROM job_turns`;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("runs another tenant's suggestion checks between those of a tenant that queued hundreds", async () => {
    const w = new JobWorker(sql, log, { check_suggestions: record });
    for (let i = 0; i < 300; i++) await requestSuggestionCheck(sql, big, `ast_big_${String(i).padStart(3, "0")}`);
    for (let i = 0; i < 3; i++) await requestSuggestionCheck(sql, small, `ast_small_${i}`);

    await drain(w, ["check_suggestions"]);
    // Turns: the small tenant waits at most one check of the big one for each of its own.
    expect(ran.slice(0, 6).map(who)).toEqual(["big", "small", "big", "small", "big", "small"]);
    // Every check ran once, and each tenant's in the order asked.
    expect(ran).toHaveLength(303);
    const order = (tenant: string) => ran.filter((j) => j.tenant_id === tenant).map((j) => j.payload.assistantId);
    expect(order(big)).toEqual(Array.from({ length: 300 }, (_, i) => `ast_big_${String(i).padStart(3, "0")}`));
    expect(order(small)).toEqual(["ast_small_0", "ast_small_1", "ast_small_2"]);
  }, 60_000);

  it("gives a tenant that comes later its turn at once, also after the other tenant ran many", async () => {
    const w = new JobWorker(sql, log, { check_suggestions: record });
    for (let i = 0; i < 50; i++) await enqueueJob(sql, big, "check_suggestions", { assistantId: `ast_big_${i}` });
    for (let i = 0; i < 20; i++) await w.tick(["check_suggestions"]);
    expect(ran.map(who)).toEqual(Array(20).fill("big"));
    await enqueueJob(sql, small, "check_suggestions", { assistantId: "ast_small_late" });
    await w.tick(["check_suggestions"]);
    expect(ran.at(-1)!.payload.assistantId).toBe("ast_small_late");
    await drain(w, ["check_suggestions"]);
    expect(ran).toHaveLength(51);
  }, 60_000);

  it("keeps the turns of each type apart: in a shared lane neither type waits behind the other's backlog", async () => {
    const w = new JobWorker(sql, log, { run_eval: record, analyze_topics: record });
    for (let i = 0; i < 40; i++) await enqueueJob(sql, big, "run_eval", { runId: `evr_${i}` });
    await enqueueJob(sql, big, "analyze_topics", { reportId: "tpr_1" });
    await drain(w, ["run_eval", "analyze_topics"]);
    expect(ran.slice(0, 2).map((j) => j.type).sort()).toEqual(["analyze_topics", "run_eval"]);
    expect(ran).toHaveLength(41);
  }, 60_000);

  it("deletes a tenant's turns with the tenant", async () => {
    const gone = await createTenant(sql, "Comune soppresso");
    const w = new JobWorker(sql, log, { check_suggestions: record });
    await enqueueJob(sql, gone, "check_suggestions", { assistantId: "ast_gone" });
    await drain(w, ["check_suggestions"]);
    expect(await sql`SELECT 1 FROM job_turns WHERE tenant_id = ${gone}`).toHaveLength(1);
    await sql`UPDATE tenants SET status = 'suspended' WHERE id = ${gone}`;
    expect(await deleteTenant(sql, gone)).toBe("deleted");
    expect(await sql`SELECT 1 FROM job_turns WHERE tenant_id = ${gone}`).toHaveLength(0);
  });
});
