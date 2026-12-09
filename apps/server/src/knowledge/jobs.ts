import { hostname } from "node:os";
import type { Logger } from "pino";
import { JOB_MAX_RUN_MS_DEFAULT } from "../config.js";
import type { Sql } from "../db/pool.js";
import { newId } from "../lib/ids.js";
import { withSpan } from "../lib/telemetry.js";

export type JobType = "ingest_source" | "deliver_webhook" | "run_eval" | "analyze_topics" | "check_suggestions";
export interface JobRow {
  id: string;
  tenant_id: string;
  type: JobType;
  payload: Record<string, unknown>;
  attempts: number;
}

/** Webhooks retry for about 4 hours (30s, 1m, 2m ... 64m); ingestion three times. */
const MAX_ATTEMPTS: Record<JobType, number> = { ingest_source: 3, deliver_webhook: 9, run_eval: 2, analyze_topics: 2, check_suggestions: 2 };
const STALE_AFTER = "15 minutes";
/** What a job found stale at its last attempt fails with: no attempt ended it. */
export const STOPPED_ERROR = "stopped without finishing: its worker stopped, or it ran longer than JOB_MAX_RUN_MS";
/** How often a running job's lock is renewed, well within STALE_AFTER. */
const HEARTBEAT_MS = 60_000;

/** Whether this run of a job is its last attempt: a failure is not tried again. */
export const isLastAttempt = (job: Pick<JobRow, "type" | "attempts">): boolean => job.attempts >= (MAX_ATTEMPTS[job.type] ?? 3);

/**
 * The job, while it is still this attempt's: no later attempt has claimed it (each claim counts one more) and it has
 * not ended. A job reset as stale but not claimed again is still this attempt's to end; one claimed again, or failed
 * as stale after its last attempt, is not.
 */
export const held = (sql: Sql, job: Pick<JobRow, "id" | "attempts">) =>
  sql`id = ${job.id} AND attempts = ${job.attempts} AND status IN ('running', 'queued')`;

export async function enqueueJob(sql: Sql | import("postgres").TransactionSql<{}>, tenantId: string, type: JobType, payload: Record<string, unknown>): Promise<string> {
  const id = newId("job");
  await sql`INSERT INTO jobs (id, tenant_id, type, payload) VALUES (${id}, ${tenantId}, ${type}, ${sql.json(payload as never)})`;
  return id;
}

/**
 * Lanes run independently, so slow work (a crawl, an evaluation run) never
 * delays webhook deliveries, nor the checks of suggested questions.
 */
export const DEFAULT_LANES: JobType[][] = [["deliver_webhook"], ["ingest_source"], ["run_eval", "analyze_topics"], ["check_suggestions"]];

/**
 * Postgres-backed job queue (FOR UPDATE SKIP LOCKED): safe with many workers,
 * survives restarts, no extra infrastructure.
 */
export class JobWorker {
  private stopped = false;
  private loop: Promise<unknown> | null = null;
  private readonly workerId = `${hostname()}:${process.pid}`;

  constructor(
    private readonly sql: Sql,
    private readonly log: Logger,
    /** Only job types with a handler are claimed. */
    private readonly handlers: Partial<Record<JobType, (job: JobRow) => Promise<void>>>,
    private readonly idleMs = 1000,
    private readonly lanes: JobType[][] = DEFAULT_LANES,
    /**
     * How often a running job's lock is renewed, and how long a job is waited for at most. gaveUp ends, by job type,
     * the work of a job failed as stale (a sync, an evaluation run, a report), which no handler ends.
     */
    private readonly options: {
      heartbeatMs?: number;
      maxRunMs?: number;
      gaveUp?: Partial<Record<JobType, (job: JobRow, error: string) => Promise<void>>>;
    } = {},
  ) {}

  start(): void {
    this.loop ??= Promise.all(
      this.lanes.map((types) => types.filter((t) => this.handlers[t])).filter((types) => types.length).map((types) => this.run(types)),
    );
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.loop;
  }

  /** Claim and run one job (of the given types, default any); returns false when the queue is empty. */
  async tick(only?: JobType[]): Promise<boolean> {
    const types = (only ?? (Object.keys(this.handlers) as JobType[])).filter((t) => this.handlers[t]);
    if (!types.length) return false;
    // Stale: its worker stopped, or left it behind (JOB_MAX_RUN_MS). Set back, or failed after its last attempt.
    const last = () => this.sql`attempts >= coalesce((${this.sql.json(MAX_ATTEMPTS)}::jsonb ->> type)::int, 3)`;
    const reset = await this.sql<(JobRow & { status: string })[]>`
      UPDATE jobs SET status = CASE WHEN ${last()} THEN 'failed' ELSE 'queued' END,
        last_error = CASE WHEN ${last()} THEN ${STOPPED_ERROR} ELSE last_error END, locked_at = NULL, locked_by = NULL, updated_at = now()
      WHERE status = 'running' AND locked_at < now() - ${STALE_AFTER}::interval
      RETURNING id, tenant_id, type, payload, attempts, status`;
    for (const job of reset) if (job.status === "failed") await this.gaveUp(job);
    // Tenants take turns: the ready job of the tenant whose last job of that type was claimed longest ago (or never),
    // the oldest first within a tenant, so one tenant's backlog never holds another's jobs back. Each type keeps its
    // own turns, so neither type of a shared lane waits behind the other's backlog.
    const rows = await this.sql<JobRow[]>`
      WITH next AS (
        SELECT j.id FROM jobs j
        LEFT JOIN job_turns t ON t.type = j.type AND t.tenant_id = j.tenant_id
        WHERE j.status = 'queued' AND j.run_after <= now() AND j.type = ANY(${types})
        ORDER BY t.claimed_at NULLS FIRST, j.created_at
        FOR UPDATE OF j SKIP LOCKED LIMIT 1
      ), claimed AS (
        UPDATE jobs SET status = 'running', locked_at = now(), locked_by = ${this.workerId},
                        attempts = attempts + 1, updated_at = now()
        WHERE id = (SELECT id FROM next)
        RETURNING id, tenant_id, type, payload, attempts
      ), turn AS (
        INSERT INTO job_turns (type, tenant_id, claimed_at) SELECT type, tenant_id, now() FROM claimed
        ON CONFLICT (type, tenant_id) DO UPDATE SET claimed_at = EXCLUDED.claimed_at
      )
      SELECT id, tenant_id, type, payload, attempts FROM claimed`;
    const job = rows[0];
    if (!job) return false;
    try {
      const ended = await withSpan(`job ${job.type}`, { attributes: { "m_ai_a.job_id": job.id, "m_ai_a.job_attempt": job.attempts } }, () =>
        this.beating(job, () => this.handlers[job.type]!(job)),
      );
      // Left behind at the longest run time: nothing is recorded, the stale reset takes the job.
      if (ended) await this.sql`UPDATE jobs SET status = 'succeeded', last_error = NULL, updated_at = now() WHERE ${held(this.sql, job)}`;
    } catch (err) {
      const message = (err as Error).message?.slice(0, 1000) ?? String(err);
      const final = isLastAttempt(job);
      this.log.warn({ job: job.id, type: job.type, attempt: job.attempts, err: message }, "job failed");
      await this.sql`
        UPDATE jobs SET status = ${final ? "failed" : "queued"}, last_error = ${message}, locked_at = NULL,
          run_after = now() + (${Math.min(3600, 15 * 2 ** job.attempts)} || ' seconds')::interval, updated_at = now()
        WHERE ${held(this.sql, job)}`;
    }
    return true;
  }

  /** A job failed as stale: said, and its work ended by its type's gaveUp. */
  private async gaveUp(job: JobRow): Promise<void> {
    this.log.warn({ job: job.id, type: job.type, attempt: job.attempts, err: STOPPED_ERROR }, "job failed");
    const end = this.options.gaveUp?.[job.type];
    if (end) await end(job, STOPPED_ERROR).catch((err: unknown) => this.log.warn({ err, job: job.id }, "the work of a failed job could not be set failed"));
  }

  /**
   * Runs the handler with the job's lock renewed meanwhile: a job still running never looks stale, to any lane or
   * worker. Up to the longest run time: a handler still running then (a database call that hangs) is left behind, so
   * its lane takes the next job, and its job goes to the stale reset; how that handler ends is never recorded.
   * Returns whether the handler ended (it throws when the handler failed).
   */
  private async beating(job: JobRow, run: () => Promise<void>): Promise<boolean> {
    const maxRunMs = this.options.maxRunMs ?? JOB_MAX_RUN_MS_DEFAULT;
    const beat = setInterval(() => {
      this.sql`UPDATE jobs SET locked_at = now() WHERE ${held(this.sql, job)} AND status = 'running'`.catch((err: unknown) =>
        this.log.warn({ err, job: job.id }, "job lock could not be renewed"),
      );
    }, this.options.heartbeatMs ?? HEARTBEAT_MS);
    beat.unref();
    let ceiling: NodeJS.Timeout | undefined;
    const overdue = new Promise<false>((r) => (ceiling = setTimeout(() => r(false), maxRunMs)).unref());
    const running = Promise.resolve().then(run);
    try {
      const ended = await Promise.race([running.then(() => true), overdue]);
      if (!ended) {
        this.log.warn({ job: job.id, type: job.type, attempt: job.attempts, maxRunMs }, "job still running after JOB_MAX_RUN_MS: left behind, it runs again once stale (15 minutes), or fails if that was its last attempt");
        running.then(
          () => this.log.info({ job: job.id, attempt: job.attempts }, "a job left behind at JOB_MAX_RUN_MS ended: not recorded"),
          (err: unknown) => this.log.info({ job: job.id, attempt: job.attempts, err: (err as Error)?.message }, "a job left behind at JOB_MAX_RUN_MS failed: not recorded"),
        );
      }
      return ended;
    } finally {
      clearInterval(beat);
      clearTimeout(ceiling);
    }
  }

  private async run(types: JobType[]): Promise<void> {
    while (!this.stopped) {
      let worked = false;
      try {
        worked = await this.tick(types);
      } catch (err) {
        this.log.error({ err }, "job worker error");
      }
      if (!worked) await new Promise((r) => setTimeout(r, this.idleMs));
    }
  }
}
