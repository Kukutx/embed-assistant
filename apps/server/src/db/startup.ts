/**
 * The database at start-up: check the PostgreSQL version, then apply migrations. A failure people
 * often meet when installing (no connection, a wrong password, no pgvector...) becomes one line
 * for whoever runs the server, saying what to do; the driver's message follows as the detail.
 */
import { migrate } from "./migrate.js";
import type { Sql } from "./pool.js";

/** The oldest PostgreSQL supported. Older ones may still work, with a warning (they are past their end of life). */
export const MIN_POSTGRES = 15;

export class DatabaseStartupError extends Error {
  constructor(
    message: string,
    /** What the driver or PostgreSQL said. */
    readonly detail: string,
  ) {
    super(message);
  }
}

/** Where DATABASE_URL points (never its password). */
function target(url: string) {
  try {
    const u = new URL(url);
    const user = decodeURIComponent(u.username) || null;
    const host = u.hostname.replace(/^\[|\]$/g, "") || u.searchParams.get("host");
    return { host, port: u.port || "5432", user, database: decodeURIComponent(u.pathname.slice(1)) || user, ssl: u.searchParams.has("sslmode") || u.searchParams.has("ssl") };
  } catch {
    return { host: null, port: "5432", user: null, database: null, ssl: false };
  }
}

/** A name as written in SQL. */
const ident = (name: string) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`);

const NOT_FOUND = new Set(["ENOTFOUND", "EAI_AGAIN"]);
const NO_CONNECTION = new Set(["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "CONNECT_TIMEOUT"]);

/** What went wrong, for people, or null when it is none of the known cases. `major`: the server's version, once known. */
export function databaseProblem(err: unknown, url: string, major: number | null = null): DatabaseStartupError | null {
  const e = (err ?? {}) as { code?: unknown; message?: unknown; detail?: unknown; severity?: unknown; errors?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  // A name with several addresses (localhost) fails with an AggregateError of one error each, and no message.
  const text = (typeof e.message === "string" && e.message) || (Array.isArray(e.errors) ? e.errors.map((x) => (x as Error)?.message).join("; ") : String(err));
  // PostgreSQL's own errors carry a severity and a SQLSTATE code.
  const fromServer = typeof e.severity === "string";
  const detail = fromServer ? `${text}${typeof e.detail === "string" ? ` (${e.detail})` : ""} [SQLSTATE ${code}]` : text;
  const t = target(url);
  const where = t.host ? `${t.host}:${t.port}` : "the address in DATABASE_URL";
  // ` "name"`, after "user" or "database".
  const user = t.user ? ` "${t.user}"` : "";
  const db = t.database ? ` "${t.database}"` : "";
  const pg = major ? `PostgreSQL ${major}` : "PostgreSQL";
  const say = (message: string) => new DatabaseStartupError(message, detail);

  if (!fromServer) {
    if (NOT_FOUND.has(code)) return say(`Cannot connect to the database: the host name ${t.host ? `"${t.host}" ` : ""}in DATABASE_URL is not found. Check it (with Docker Compose, the name of the database service).`);
    if (NO_CONNECTION.has(code)) {
      return say(`Cannot connect to the database at ${where}: check the host and port in DATABASE_URL, that PostgreSQL is running, and that it accepts connections from this server (listen_addresses, firewall).`);
    }
    return null;
  }
  if (code === "28000" && /pg_hba\.conf/.test(text)) {
    const ssl = /no encryption/.test(text) && !t.ssl ? ", or add ?sslmode=require to DATABASE_URL if it accepts only encrypted connections" : "";
    return say(`PostgreSQL does not accept connections from this server for user${user} and database${db} (pg_hba.conf): add a line for them and this server's address to pg_hba.conf and reload PostgreSQL${ssl}.`);
  }
  if (code === "28P01" || (code === "28000" && /role .* does not exist/.test(text))) {
    return say("The database refused the user name or password in DATABASE_URL: check both (special characters in the password must be percent-encoded, for example @ as %40).");
  }
  if (code === "3D000") {
    const create = t.database ? `CREATE DATABASE ${ident(t.database)};` : "CREATE DATABASE";
    return say(`The database${db} does not exist on the PostgreSQL server at ${where}: create it (${create}) or correct its name in DATABASE_URL.`);
  }
  if (code === "57P03") return say(`PostgreSQL at ${where} is starting up or shutting down: start this server again once the database is ready.`);
  if (code === "53300") return say("PostgreSQL has no free connections (max_connections): lower DATABASE_POOL_MAX on the servers using this database, or raise max_connections.");
  if ((code === "0A000" && /extension "vector" is not available/.test(text)) || (code === "58P01" && /[/\\]vector\.control/.test(text))) {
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
  if (major !== null && major < MIN_POSTGRES) return say(`Preparing the database failed on ${pg}, which is older than this server supports (${MIN_POSTGRES} or later): upgrade PostgreSQL.`);
  return null;
}

/** The warning for a server older than MIN_POSTGRES, or null. */
export function postgresVersionWarning(major: number): string | null {
  return major < MIN_POSTGRES
    ? `PostgreSQL ${major} is not supported (this server needs ${MIN_POSTGRES} or later) and no longer gets security fixes: upgrade PostgreSQL.`
    : null;
}

/** Checks the server's version (`warn` for an old one) and applies migrations; a known failure throws DatabaseStartupError. */
export async function prepareDatabase(sql: Sql, url: string, warn: (message: string) => void): Promise<string[]> {
  let major: number | null = null;
  try {
    const [row] = await sql<{ version: string }[]>`SELECT current_setting('server_version_num') AS version`;
    major = Math.floor(Number(row?.version) / 10_000) || null;
    const warning = major ? postgresVersionWarning(major) : null;
    if (warning) warn(warning);
    return await migrate(sql);
  } catch (err) {
    throw databaseProblem(err, url, major) ?? err;
  }
}

/** For entry points: prints a DatabaseStartupError for people and exits with status 1; any other error is thrown on. */
export function exitOnDatabaseProblem(err: unknown): never {
  if (!(err instanceof DatabaseStartupError)) throw err;
  process.stderr.write(`${err.message}\n  Detail: ${err.detail}\n`);
  process.exit(1);
}
