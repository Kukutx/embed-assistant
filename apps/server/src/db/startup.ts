/**
 * The database at start-up: check the PostgreSQL version, apply migrations, then remove what an older
 * version left. A failure people often meet when installing (no connection, a wrong password, no
 * pgvector...) becomes one line for whoever runs the server, saying what to do; the driver's message
 * follows as the detail.
 */
import { isIP } from "node:net";
import postgres from "postgres";
import { migrate } from "./migrate.js";
import type { Sql } from "./pool.js";
import { dropOrphanConfirmations } from "./store.js";

/** The oldest PostgreSQL supported. Older ones may still work, with a warning (they are past their end of life). */
export const MIN_POSTGRES = 15;

export class DatabaseStartupError extends Error {
  constructor(
    message: string,
    /** What the driver or PostgreSQL said. */
    readonly detail: string,
    /** The original error with its stack, passwords hidden: printed only with LOG_LEVEL=debug. */
    readonly trace: string | null = null,
  ) {
    super(message);
  }
}

/** Where the driver connects, as it read DATABASE_URL (and PGHOST, PGPORT…). */
export interface DatabaseTarget {
  host: string | null;
  port: number | null;
  /** A Unix socket (host= a folder). */
  path: string | null;
  user: string | null;
  database: string | null;
  ssl: boolean;
  /** The password and its pieces, never to be printed. */
  secrets: string[];
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * The password's text and its pieces: as the driver read it, and as written in the URL (up to the
 * last "@": an unencoded "/", "?" or "#" makes parsers cut it elsewhere, into the host or the
 * database name). Pieces shorter than 3 characters are left (they would hide ordinary words).
 */
function secretsOf(url: string, pass: unknown): string[] {
  const rest = url.slice(url.indexOf("://") + 3);
  const userinfo = rest.slice(0, Math.max(rest.lastIndexOf("@"), 0));
  const written = userinfo.includes(":") ? userinfo.slice(userinfo.indexOf(":") + 1) : "";
  const out = new Set<string>();
  for (const p of [typeof pass === "string" ? pass : "", written]) {
    for (const v of [p, decode(p)]) for (const piece of [v, ...v.split(/[/?#]/)]) if (piece.length >= 3) out.add(piece);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** The target of a pool, from the driver's own reading of its settings. */
export function targetOf(sql: Sql, url: string): DatabaseTarget {
  const o = sql.options;
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    host: text(o.host?.[0]),
    port: o.port?.[0] ?? null,
    path: text(o.path),
    user: text(o.user),
    database: text(o.database),
    ssl: !!o.ssl,
    secrets: secretsOf(url, o.pass),
  };
}

/** The database's default names: today's, and the one installs before 1.0.45 keep (embed_assistant). */
const DEFAULT_DATABASES = ["m_ai_a", "embed_assistant"]; // embed_assistant: installs before 1.0.45

/** A name as written in SQL. */
const ident = (name: string) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`);

const NO_CONNECTION = new Set(["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "CONNECT_TIMEOUT"]);
/** Errors of a feature an old PostgreSQL lacks (not supported, syntax, unknown function or object). */
const MISSING_FEATURE = new Set(["0A000", "42601", "42883", "42704"]);

type DriverError = { code?: unknown; message?: unknown; detail?: unknown; severity?: unknown; errors?: unknown; syscall?: unknown; stack?: unknown };

/** The error's text, the password hidden, and whether PostgreSQL itself sent it. */
function readError(err: unknown, t: DatabaseTarget) {
  const e = (err ?? {}) as DriverError;
  const code = typeof e.code === "string" ? e.code : "";
  // A name with several addresses (localhost) fails with an AggregateError of one error each, and no message.
  const text = (typeof e.message === "string" && e.message) || (Array.isArray(e.errors) ? e.errors.map((x) => (x as Error)?.message).join("; ") : String(err));
  // PostgreSQL's own errors carry a severity and a SQLSTATE code.
  const fromServer = typeof e.severity === "string";
  // Whole pieces only (not inside a word): a password "postgres" leaves "/usr/share/postgresql" as it is.
  const scrub = (s: string) => t.secrets.reduce((acc, secret) => acc.replace(new RegExp(`(?<![A-Za-z0-9])${secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "g"), "***"), s);
  const detail = scrub(fromServer ? `${text}${typeof e.detail === "string" ? ` (${e.detail})` : ""} [SQLSTATE ${code}]` : text);
  const trace = typeof e.stack === "string" ? scrub(e.stack) : null;
  return { e, code, text, fromServer, scrub, detail, trace };
}

/**
 * What went wrong, for people, or null when it is none of the known cases. `major`: the server's version, once known.
 * `existing`: databases of a default name on the same server, when the configured one is missing.
 */
export function databaseProblem(err: unknown, t: DatabaseTarget, major: number | null = null, existing: string[] = []): DatabaseStartupError | null {
  const { e, code, text, fromServer, scrub, detail, trace } = readError(err, t);
  const say = (message: string) => new DatabaseStartupError(scrub(message), detail, trace);

  // An unencoded "/" or "?" in the password leaves the driver a host such as "user:pass".
  if (t.host && !t.path && (t.host.includes("@") || (t.host.includes(":") && isIP(t.host) !== 6))) {
    return say(
      "DATABASE_URL could not be read as postgres://user:password@host:port/database: write special characters of the user name and password percent-encoded (as encodeURIComponent does: / as %2F, ? as %3F, # as %23).",
    );
  }
  const where = t.path ?? (t.host ? `${t.host}:${t.port ?? 5432}` : "the address in DATABASE_URL");
  // ` "name"`, after "user" or "database".
  const user = t.user ? ` "${t.user}"` : "";
  const db = t.database ? ` "${t.database}"` : "";
  const pg = major ? `PostgreSQL ${major}` : "PostgreSQL";
  const old = major !== null && major < MIN_POSTGRES;

  if (!fromServer) {
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
      return say(`Cannot connect to the database: the host name ${t.host ? `"${t.host}" ` : ""}in DATABASE_URL is not found. Check it (with Docker Compose, the name of the database service).`);
    }
    if (code === "ENOENT" && e.syscall === "connect") {
      return say(`There is no PostgreSQL socket at ${where}: PostgreSQL is not running, or its socket is in another folder (set host= in DATABASE_URL to that folder, or connect over TCP, for example to 127.0.0.1).`);
    }
    if (NO_CONNECTION.has(code)) {
      return say(`Cannot connect to the database at ${where}: check the host and port in DATABASE_URL, that PostgreSQL is running, and that it accepts connections from this server (listen_addresses, firewall).`);
    }
    return null;
  }
  if (code === "28000" && /pg_hba\.conf/.test(text)) {
    const ssl = /no encryption/.test(text) && !t.ssl ? ", or add ?sslmode=require to DATABASE_URL if it accepts only encrypted connections" : "";
    return say(`PostgreSQL does not accept connections from this server for user${user} and database${db} (pg_hba.conf): add a line for them and this server's address to pg_hba.conf and reload PostgreSQL${ssl}.`);
  }
  if (code === "28000" && /^(?:Peer|Ident) authentication failed/.test(text)) {
    return say(
      `PostgreSQL refused user${user} after checking the operating-system user (peer or ident authentication): connect over TCP with a password (host 127.0.0.1 in DATABASE_URL), or run this server as the operating-system user of that name.`,
    );
  }
  if (code === "28000" && /is not permitted to log in/.test(text)) {
    return say(`The database user${user} may not log in: a database administrator runs ALTER ROLE ${t.user ? ident(t.user) : "<user>"} LOGIN; then start this server again.`);
  }
  if (code === "28P01" || (code === "28000" && /role .* does not exist/.test(text))) {
    return say("The database refused the user name or password in DATABASE_URL: check both (special characters in the password must be percent-encoded, for example @ as %40).");
  }
  if (code === "3D000") {
    // Most likely an install from before 1.0.45 started with the new default name: point to its data, not to an empty database.
    if (existing.length) {
      const names = existing.map((n) => `"${n}"`).join(" and ");
      return say(
        `The database${db} does not exist on the PostgreSQL server at ${where}, but ${names} ${existing.length > 1 ? "do" : "does"}: set the database in DATABASE_URL (POSTGRES_DB with Docker Compose) to ${existing.join(" or ")}, the one holding your data. Creating${db} would start with an empty database.`,
      );
    }
    const create = t.database ? `CREATE DATABASE ${ident(t.database)};` : "CREATE DATABASE";
    return say(`The database${db} does not exist on the PostgreSQL server at ${where}: create it (${create}) or correct its name in DATABASE_URL.`);
  }
  if (code === "57P03") return say(`PostgreSQL at ${where} is starting up or shutting down: start this server again once the database is ready.`);
  // A migration's lock_timeout: another connection kept a table it changes; the whole run was rolled back.
  if (code === "55P03") {
    return say(
      "A database migration waited too long for a table another connection was using (a long transaction, for example of a server still running the previous version): nothing was changed. Start this server again (Docker Compose restarts it by itself); if it keeps happening, end that transaction or stop the older servers first.",
    );
  }
  if (code === "53300") return say("PostgreSQL has no free connections (max_connections): lower DATABASE_POOL_MAX on the servers using this database, or raise max_connections.");
  if ((code === "0A000" && /extension "vector" is not available/.test(text)) || (code === "58P01" && /[/\\]vector\.control/.test(text))) {
    // An unsupported server: upgrade it first, then install pgvector for the new version.
    if (old) return say(`${pg} has no pgvector extension and is older than this server supports (${MIN_POSTGRES} or later): upgrade PostgreSQL first, then install pgvector for the new version.`);
    const packages = major ? ` (on Debian or Ubuntu the package postgresql-${major}-pgvector, with Docker the image pgvector/pgvector:pg${major})` : "";
    return say(`${pg} has no pgvector extension: install pgvector for ${major ? pg : "this PostgreSQL version"} on the database server${packages}, then start this server again.`);
  }
  if (code === "42501") {
    const role = t.user ? ident(t.user) : "<user>";
    const dbName = t.database ? ident(t.database) : "<database>";
    if (/extension "vector"/.test(text)) {
      return say(`The database user${user} may not create the pgvector extension: a database administrator runs CREATE EXTENSION vector; in database${db} once, then start this server again.`);
    }
    if (/schema public/.test(text)) {
      return say(
        `The database user${user} may not create tables in schema public (PostgreSQL 15 and later do not allow it by default): a database administrator makes it the database's owner (ALTER DATABASE ${dbName} OWNER TO ${role};) or, in database${db}, runs GRANT CREATE ON SCHEMA public TO ${role}; then start this server again.`,
      );
    }
    return say(`The database user${user} lacks a permission this server needs: make it the owner of database${db} and its tables, or use the user that created them.`);
  }
  // A feature an old server lacks; other errors on it are not blamed on its version.
  if (old && MISSING_FEATURE.has(code)) {
    return say(`Preparing the database failed on ${pg}, probably because it is older than this server supports (${MIN_POSTGRES} or later): upgrade PostgreSQL.`);
  }
  return null;
}

/**
 * Any database error at start-up, for people: a known case says what to do; any other gives its
 * message with a hint (the stack only with LOG_LEVEL=debug).
 */
export function startupProblem(err: unknown, t: DatabaseTarget, major: number | null = null): DatabaseStartupError {
  if (err instanceof DatabaseStartupError) return err;
  const known = databaseProblem(err, t, major);
  if (known) return known;
  const { detail, trace } = readError(err, t);
  return new DatabaseStartupError(
    "The database could not be prepared: check DATABASE_URL and the database server's log, then start this server again (LOG_LEVEL=debug prints the full error).",
    detail,
    trace,
  );
}

/** The warning for a server older than MIN_POSTGRES, or null. */
export function postgresVersionWarning(major: number): string | null {
  return major < MIN_POSTGRES
    ? `PostgreSQL ${major} is not supported (this server needs ${MIN_POSTGRES} or later) and no longer gets security fixes: upgrade PostgreSQL.`
    : null;
}

/**
 * Checks the server's version, applies migrations and removes what an older version left; a failure
 * throws DatabaseStartupError (see startupProblem). `warn` gets what that removed, if anything, and
 * the warning for an old server after the migrations, or before an unknown error (a known one says
 * what to do, the version included where it matters).
 */
export async function prepareDatabase(sql: Sql, url: string, warn: (message: string) => void): Promise<string[]> {
  let major: number | null = null;
  let applied: string[];
  try {
    const [row] = await sql<{ version: string }[]>`SELECT current_setting('server_version_num') AS version`;
    major = Math.floor(Number(row?.version) / 10_000) || null;
    applied = await migrate(sql);
    // A version before 1.0.43, run again after a rollback, deletes widgets and assistants without their readiness
    // confirmations (the reviewer's name and note).
    const removed = await dropOrphanConfirmations(sql, null);
    if (removed) warn(`Removed ${removed} readiness confirmation${removed === 1 ? "" : "s"} of widgets that no longer exist (deleted by a version before 1.0.43, after a rollback).`);
  } catch (err) {
    const existing = (err as { code?: unknown })?.code === "3D000" ? await defaultDatabases(sql) : [];
    const problem = databaseProblem(err, targetOf(sql, url), major, existing);
    if (problem) throw problem;
    if (major) {
      const warning = postgresVersionWarning(major);
      if (warning) warn(warning);
    }
    throw startupProblem(err, targetOf(sql, url), major);
  }
  const warning = major ? postgresVersionWarning(major) : null;
  if (warning) warn(warning);
  return applied;
}

/** Databases of a default name on the pool's server, other than its own; empty when they cannot be listed. */
export async function defaultDatabases(sql: Sql, names = DEFAULT_DATABASES): Promise<string[]> {
  const options = { ...sql.options, database: "postgres", max: 1, connect_timeout: 5, scheduler: false, idle_timeout: null, max_lifetime: null, fetch_types: false, no_subscribe: true, onnotice: () => {} };
  const probe = postgres(options as unknown as postgres.Options<{}>);
  try {
    const rows = await probe<{ datname: string }[]>`SELECT datname FROM pg_database WHERE datname = ANY(${names}) ORDER BY datname`;
    return rows.map((r) => r.datname).filter((n) => n !== sql.options.database);
  } catch {
    return [];
  } finally {
    await probe.end({ timeout: 1 }).catch(() => {});
  }
}

/**
 * For entry points: prints a DatabaseStartupError for people and exits with status 1, with the
 * original stack only when `debug` (LOG_LEVEL=debug or trace); any other error is thrown on.
 */
export function exitOnDatabaseProblem(err: unknown, debug = false): never {
  if (!(err instanceof DatabaseStartupError)) throw err;
  process.stderr.write(`${err.message}\n  Detail: ${err.detail}\n${debug && err.trace ? `${err.trace}\n` : ""}`);
  process.exit(1);
}

/** LOG_LEVEL values that print stacks of start-up errors. */
export const debugLevel = (level: string) => level === "debug" || level === "trace";
