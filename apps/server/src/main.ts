import { serve } from "@hono/node-server";
import { loadConfigOrExit } from "./config.js";
import { debugLevel, exitOnDatabaseProblem, prepareDatabase, startupProblem, targetOf } from "./db/startup.js";
import { createApp } from "./http/app.js";
import { embedStale, ingestGaveUp, ingestJob, repairVectorIndexes, scheduleDueSyncs } from "./knowledge/ingest.js";
import { vectorSupport } from "./knowledge/retrieve.js";
import { JobWorker } from "./knowledge/jobs.js";
import { metrics } from "./lib/metrics.js";
import { compactRunEvents, purgeExpired } from "./lib/retention.js";
import { withMaintenanceLock } from "./lib/maintenance.js";
import { purgeAudit } from "./lib/audit.js";
import { purgeSessions } from "./auth/console.js";
import { closeDatabase, createServices, serverVersion } from "./services.js";
import { initTelemetry } from "./lib/telemetry.js";
import { deliverWebhook } from "./webhooks/webhooks.js";
import { failEvalRun, runEvalJob } from "./evals/evals.js";
import { analyzeTopicsJob, failTopicReport, scheduleDigests } from "./insights/topics.js";
import { logUnreadableSecrets, SALT_MOVE_AFTER_MS, secretSaltMover } from "./ops/rotateSecrets.js";
import { checkSuggestionsJob } from "./suggestions/check.js";
import { scheduleSuggestionChecks } from "./suggestions/queue.js";
import { expireWaits } from "./runs/handoffWaits.js";

// A setting that cannot work stops the server with one line per problem.
const cfg = loadConfigOrExit();
// Tracing must be registered before anything creates spans.
const telemetry = await initTelemetry(serverVersion());
const s = createServices(cfg);
const { log, sql } = s;

// A database that cannot be used stops the server with one line saying what to do (the stack with LOG_LEVEL=debug).
const exitOnDatabase = (err: unknown): never => exitOnDatabaseProblem(startupProblem(err, targetOf(sql, cfg.DATABASE_URL)), debugLevel(cfg.LOG_LEVEL));
const applied = await prepareDatabase(sql, cfg.DATABASE_URL, (warning) => log.warn(warning)).catch(exitOnDatabase);
if (applied.length) log.info({ applied }, "migrations applied");
// Check of the vector extension (warns when filtered vector search may miss results).
void vectorSupport(sql, log).catch((err: unknown) => log.warn({ err }, "could not read the pgvector version"));
// A vector index that an earlier build left invalid, or never built, is not used by search: built again, in the background.
void repairVectorIndexes(sql, { log }).catch((err: unknown) => log.warn({ err }, "the vector indexes could not be checked"));
await s.bus.listen().catch(exitOnDatabase);
// AI models connected in the console; reloaded after each change and every few seconds.
await s.connections.refresh().catch((err: unknown) => log.warn({ err }, "model connections could not be loaded"));
s.connections.start();

const worker = cfg.RUN_WORKER
  ? new JobWorker(sql, log, {
      ingest_source: ingestJob(s.ingest),
      deliver_webhook: (job) =>
        deliverWebhook({ sql, key: s.secretsKey, log, allowPrivate: cfg.OUTBOUND_ALLOW_PRIVATE_NETWORKS }, job).then(
          () => metrics.webhooks.inc({ status: "ok" }),
          (err: unknown) => {
            metrics.webhooks.inc({ status: "error" });
            throw err;
          },
        ),
      run_eval: (job) => runEvalJob({ sql, models: s.models, log, limits: { concurrency: cfg.EVAL_CONCURRENCY, caseTimeoutMs: cfg.EVAL_CASE_TIMEOUT_MS } }, job),
      analyze_topics: (job) => analyzeTopicsJob({ sql, models: s.models, log, publicBaseUrl: cfg.PUBLIC_BASE_URL }, job),
      check_suggestions: (job) => checkSuggestionsJob({ sql, models: s.models, log }, job),
    }, undefined, undefined, {
      maxRunMs: cfg.JOB_MAX_RUN_MS,
      gaveUp: {
        ingest_source: ingestGaveUp(s.ingest),
        run_eval: (job, error) => failEvalRun(sql, String(job.payload.runId), error),
        analyze_topics: (job, error) => failTopicReport(sql, String(job.payload.reportId), error),
      },
    })
  : null;
worker?.start();
// Secrets saved under another SECRET_KEY (a backup restored here, say): one warning each, at start.
void logUnreadableSecrets(sql, s.secretsKey, log).catch((err: unknown) => log.warn({ err }, "stored secrets could not be checked"));
/**
 * A periodic task that runs on one instance at a time: with several replicas, the one that
 * takes the task's advisory lock runs it and the others skip that round.
 */
const maintenance = (task: string, ms: number, fn: () => Promise<unknown>) =>
  setInterval(() => void withMaintenanceLock(sql, task, fn).catch((err) => log.warn({ err, task }, "maintenance task failed")), ms);

/**
 * Documents and source descriptions stored before embeddings were turned on (or with another model)
 * get vectors in the background.
 */
let backfilling = false;
const backfill = () => {
  if (!worker || backfilling) return;
  backfilling = true;
  // One instance at a time: every worker would otherwise read and embed the same chunks.
  void withMaintenanceLock(sql, "embedding-backfill", () => embedStale(s.ingest))
    .catch((err) => log.warn({ err }, "embedding backfill failed"))
    .finally(() => (backfilling = false));
};
backfill();
// Suggested questions not checked in the last day (or never, after an upgrade): at start, then every hour.
const suggestionChecks = () => withMaintenanceLock(sql, "suggestion-checks", () => scheduleSuggestionChecks(sql));
if (worker) void suggestionChecks().catch((err) => log.warn({ err }, "suggestion checks could not be scheduled"));

/** Waits for a person past their limit (1.0.47): one round at a time here; other instances skip what one holds. */
let expiring = false;
const expireDue = () => {
  if (expiring) return;
  expiring = true;
  void expireWaits({ sql, bus: s.bus, log })
    .catch((err) => log.warn({ err }, "handoff wait expiry failed"))
    .finally(() => (expiring = false));
};

const timers = [
  // Every instance looks for lost runs: each run is ended by one UPDATE, so they never clash.
  setInterval(() => void s.executor.reapStale(cfg.RUN_REAPER_STALE_MS).catch((err) => log.warn({ err }, "reaper failed")), cfg.RUN_REAPER_INTERVAL_MS),
  // Every instance ends waits past their limit: each under its conversation's row lock, skipped when another holds it.
  setInterval(expireDue, cfg.HANDOFF_EXPIRY_INTERVAL_MS),
  maintenance("rate-limit-sweep", 3600_000, () => s.limiter.sweep()),
  // Scheduled re-crawls (sources with syncIntervalHours).
  maintenance("sync-scheduler", 5 * 60_000, () => scheduleDueSyncs(sql)),
  setInterval(backfill, 5 * 60_000),
  maintenance("retention", 3600_000, async () => {
    const n = await purgeExpired(sql, cfg.DEFAULT_RETENTION_DAYS);
    if (n) log.info({ deleted: n }, "retention: conversations deleted");
  }),
  // Streamed text pieces of answers that ended over an hour ago (the messages keep the text).
  maintenance("run-event-compaction", 3600_000, () => compactRunEvents(sql)),
  maintenance("audit-purge", 6 * 3600_000, () => purgeAudit(sql, cfg.AUDIT_RETENTION_DAYS)),
  // Weekly insights digests (tenants with weeklyDigest); it takes its own lock.
  setInterval(() => void scheduleDigests(sql).catch((err) => log.warn({ err }, "digest scheduler failed")), 15 * 60_000),
  maintenance("session-purge", 3600_000, () => purgeSessions(sql)),
  maintenance("suggestion-checks", 3600_000, () => scheduleSuggestionChecks(sql)),
  // Stored secrets of servers before 1.0.45 move to the new salt once none of those can be running.
  maintenance("secret-salt", SALT_MOVE_AFTER_MS, secretSaltMover(sql, s.secretsKey, log)),
];

if (!cfg.METRICS_TOKEN && cfg.NODE_ENV === "production") {
  log.warn("/metrics is public: set METRICS_TOKEN, or block /metrics at the proxy");
}

const app = createApp(s);
const server = serve({ fetch: app.fetch, hostname: cfg.HOST, port: cfg.PORT }, (info) => {
  const models = s.models.describe().map((m) => `${m.alias}=${m.deployments.filter((d) => d.available).map((d) => d.id).join(">")}`);
  log.info({ port: info.port, version: s.version, models }, `m-ai-a listening on ${cfg.PUBLIC_BASE_URL}`);
});

let stopping = false;
/**
 * New questions are refused (503) and /readyz fails at once; answers in progress get
 * SHUTDOWN_GRACE_MS to finish, then end as interrupted. Keep it below the orchestrator's
 * grace period (Kubernetes terminationGracePeriodSeconds, Compose stop_grace_period).
 */
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  s.executor.drain();
  log.info({ signal, activeRuns: s.executor.activeCount, graceMs: cfg.SHUTDOWN_GRACE_MS }, "shutting down");
  timers.forEach(clearInterval);
  s.connections.stop();
  server.close();
  await Promise.allSettled([worker?.stop(), s.executor.shutdown(cfg.SHUTDOWN_GRACE_MS)]);
  await closeDatabase(s);
  await telemetry?.shutdown().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
