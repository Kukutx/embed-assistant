import type { Logger } from "pino";
import type { Config } from "../config.js";
import type { Sql } from "../db/pool.js";
import type { KeyRow, WidgetRow } from "../db/store.js";
import type { SessionClaims, SessionSigner } from "../auth/session.js";
import type { Actor } from "../auth/permissions.js";
import type { IngestDeps } from "../knowledge/ingest.js";
import type { PasswordHasher } from "../auth/password.js";
import type { Mailer } from "../lib/mail.js";
import type { RateLimiter } from "../lib/rateLimit.js";
import type { ConnectionSync } from "../models/connections.js";
import type { ModelRegistry } from "../models/registry.js";
import type { RunEventBus } from "../runs/events.js";
import type { RunExecutor } from "../runs/executor.js";

/** Everything a request handler may use. Built once in main.ts (or a test). */
export interface Services {
  cfg: Config;
  version: string;
  sql: Sql;
  log: Logger;
  models: ModelRegistry;
  /** Loads the AI models tenants connect in the console into `models`. */
  connections: ConnectionSync;
  bus: RunEventBus;
  executor: RunExecutor;
  limiter: RateLimiter;
  sessions: SessionSigner;
  /** Key for encrypting widget identity secrets at rest. */
  secretsKey: Buffer;
  /** Console passwords (argon2id). */
  passwords: PasswordHasher;
  /** Console e-mails; `configured` is false without SMTP_URL. */
  mailer: Mailer;
  ingest: IngestDeps;
}

export interface AppEnv {
  Variables: {
    requestId: string;
    /** Per-IP limit key: the client's IPv4 address, or its IPv6 /64. */
    clientIp: string;
    /** The client's full address, for logs and the audit log. */
    clientAddress: string;
    session: SessionClaims;
    widget: WidgetRow;
    tenantId: string;
    apiKey: KeyRow;
    /** Admin API caller (API key or console user). */
    actor: Actor;
    /** Console session token of the caller, when signed in to the console. */
    consoleToken: string;
    /**
     * What the audit log records as the change, in place of the request body: set by a route whose body does not
     * say exactly what changed (defaults left out, a long list). Stored as given: the route keeps secrets out of it.
     */
    auditChanges: unknown;
  };
}
