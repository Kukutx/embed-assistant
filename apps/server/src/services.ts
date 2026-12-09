import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configWarnings, type Config } from "./config.js";
import { SessionSigner } from "./auth/session.js";
import { createSql, type Sql } from "./db/pool.js";
import { onUnreadableValue } from "./db/store.js";
import { setDefaultLanguage } from "./i18n/messages.js";
import type { Services } from "./http/env.js";
import { deriveKey, keyring, previousKeys } from "./lib/crypto.js";
import { createLogger, type Logger } from "./lib/log.js";
import { metrics } from "./lib/metrics.js";
import { RateLimiter } from "./lib/rateLimit.js";
import { createMailer, type Mailer } from "./lib/mail.js";
import { commonPasswords, PasswordHasher } from "./auth/password.js";
import { setPasskeyHost } from "./auth/console.js";
import { ConnectionSync } from "./models/connections.js";
import { ModelError } from "./models/types.js";
import { loadModelsFile, ModelRegistry } from "./models/registry.js";
import { RunEventBus } from "./runs/events.js";
import { RunExecutor } from "./runs/executor.js";
import { noteFailover, noteHelperUsage } from "./runs/timings.js";
import { usageMeter } from "./insights/usageMeter.js";
import { maskSecrets } from "./lib/secrets.js";
import { setFetchUserAgent } from "./knowledge/safeFetch.js";
import { setResponseLimits } from "./models/limits.js";

const here = dirname(fileURLToPath(import.meta.url));

export function serverVersion(): string {
  try {
    return (JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}

/**
 * The database goes last when the server stops: the last run events are announced to the other
 * instances' streams first (for up to 5 seconds, then their connection closes), then the pool closes
 * (in up to 5 seconds): 10 seconds at most, when the database does not answer.
 */
export async function closeDatabase(s: Pick<Services, "bus" | "sql">): Promise<void> {
  await s.bus.close();
  await s.sql.end({ timeout: 5 });
}

/** Wire every dependency from configuration. Tests pass their own sql/models. */
export function createServices(
  cfg: Config,
  overrides: { sql?: Sql; log?: Logger; models?: ModelRegistry; mailer?: Mailer; passwords?: PasswordHasher; announcer?: () => Sql } = {},
): Services {
  const log = overrides.log ?? createLogger(cfg.LOG_LEVEL);
  const sql = overrides.sql ?? createSql(cfg.DATABASE_URL, cfg.DATABASE_POOL_MAX);
  for (const w of configWarnings(cfg)) log.warn(w);
  // The installation's language: the last fallback of every text (one per process).
  setDefaultLanguage(cfg.DEFAULT_LANGUAGE);
  onUnreadableValue((where) => log.warn(where, "a stored value could not be read; its default is used"));
  setFetchUserAgent(cfg.FETCH_USER_AGENT);
  setResponseLimits({ bodyBytes: cfg.MODEL_RESPONSE_MAX_BYTES, lineBytes: cfg.MODEL_STREAM_LINE_MAX_BYTES, streamBytes: cfg.MODEL_STREAM_MAX_BYTES });
  // A package without the common-password list fails here, not at someone's first password.
  commonPasswords();
  setPasskeyHost(new URL(cfg.PUBLIC_BASE_URL).hostname);
  const models =
    overrides.models ??
    new ModelRegistry(loadModelsFile(cfg), {
      onFailover: (from, err, helper) => {
        metrics.failovers.inc({ from });
        log.warn({ deployment: from, err: maskSecrets(err.message), detail: err instanceof ModelError ? err.detail : undefined, helper }, "model failover");
        noteFailover(from, err, helper ? "helper" : "answer");
      },
      onHelperUsage: (deployment, inputTokens, outputTokens) => {
        metrics.tokens.inc({ direction: "input", deployment }, inputTokens);
        metrics.tokens.inc({ direction: "output", deployment }, outputTokens);
        noteHelperUsage(deployment, inputTokens, outputTokens);
      },
      onCircuitOpen: (deployment, failures) => {
        metrics.circuitOpen.inc({ deployment });
        log.warn({ deployment, failures, cooldownMs: cfg.MODEL_CIRCUIT_COOLDOWN_MS }, "model deployment paused after repeated failures");
      },
      circuit: { failures: cfg.MODEL_CIRCUIT_FAILURES, cooldownMs: cfg.MODEL_CIRCUIT_COOLDOWN_MS },
      minSimilarity: cfg.RETRIEVAL_MIN_SIMILARITY,
      quotesMinRelevance: cfg.QUOTES_MIN_RELEVANCE,
      quotesMinSimilarity: cfg.QUOTES_MIN_SIMILARITY,
      vectorSearch: { efSearch: cfg.RETRIEVAL_HNSW_EF_SEARCH, iterativeScan: cfg.RETRIEVAL_HNSW_ITERATIVE_SCAN },
      helperTimeouts: {
        guardrailMs: cfg.GUARDRAIL_TIMEOUT_MS,
        rewriteMs: cfg.QUERY_REWRITE_TIMEOUT_MS,
        suggestionsMs: cfg.SUGGESTIONS_TIMEOUT_MS,
        handoffSummaryMs: cfg.HANDOFF_SUMMARY_TIMEOUT_MS,
      },
    });
  // Model calls outside runs are counted per hour for the usage export (runs keep their own).
  models.setUsageListener(usageMeter(sql, log));
  // Run events are announced on a connection of their own (see RunEventBus), opened with the first.
  const bus = new RunEventBus(sql, { announcer: overrides.announcer ?? (() => createSql(cfg.DATABASE_URL, 1)) });
  // SECRET_KEY rotation: older keys still decrypt stored secrets and verify session tokens.
  const secretsKey = keyring(
    deriveKey(cfg.SECRET_KEY, "widget-secret-encryption"),
    cfg.SECRET_KEY_PREVIOUS.map((k) => deriveKey(k, "widget-secret-encryption")),
  );
  return {
    cfg,
    version: serverVersion(),
    sql,
    log,
    models,
    connections: new ConnectionSync({ sql, key: secretsKey, allowPrivate: cfg.OUTBOUND_ALLOW_PRIVATE_NETWORKS, firstTokenTimeoutMs: cfg.MODEL_FIRST_TOKEN_TIMEOUT_MS, stallTimeoutMs: cfg.MODEL_STALL_TIMEOUT_MS }, models, log),
    bus,
    executor: new RunExecutor(sql, bus, models, log, {
      secretsKey,
      allowPrivateNetworks: cfg.OUTBOUND_ALLOW_PRIVATE_NETWORKS,
      version: serverVersion(),
      maxConcurrent: cfg.MAX_CONCURRENT_RUNS,
      queueMax: cfg.RUN_QUEUE_MAX,
      perIpMax: cfg.MAX_ACTIVE_RUNS_PER_IP,
    }),
    limiter: new RateLimiter(sql, deriveKey(cfg.SECRET_KEY, "rate-limit-keys")),
    sessions: new SessionSigner(
      deriveKey(cfg.SECRET_KEY, "session-token"),
      cfg.SESSION_TTL_SECONDS,
      // Former SECRET_KEY values, and each one's key of the old salt (tokens of servers before 1.0.45).
      previousKeys(keyring(deriveKey(cfg.SECRET_KEY, "session-token"), cfg.SECRET_KEY_PREVIOUS.map((k) => deriveKey(k, "session-token")))),
    ),
    secretsKey,
    passwords: overrides.passwords ?? new PasswordHasher(),
    mailer: overrides.mailer ?? createMailer(cfg),
    ingest: { sql, log, embeddings: models.embeddings, allowPrivate: cfg.INGEST_ALLOW_PRIVATE_NETWORKS, secretsKey, apiPageDelayMs: cfg.API_SOURCE_PAGE_DELAY_MS },
  };
}
