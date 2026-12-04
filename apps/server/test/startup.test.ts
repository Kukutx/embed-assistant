/**
 * Start-up database errors: one line for whoever runs the server, saying what to do, with the
 * driver's message as the detail. The errors below have the shapes PostgreSQL and the driver give.
 */
import { describe, expect, it } from "vitest";
import { createSql } from "../src/db/pool.js";
import { databaseProblem, DatabaseStartupError, exitOnDatabaseProblem, postgresVersionWarning, prepareDatabase } from "../src/db/startup.js";

const DB = process.env.TEST_DATABASE_URL;
const URL_ = "postgres://app:secret-pw@db.example.com:5433/assistant";
const pgError = (code: string, message: string, extra: Record<string, string> = {}) => Object.assign(new Error(message), { name: "PostgresError", severity: "FATAL", code, ...extra });
const netError = (code: string, message: string) => Object.assign(new Error(message), { code });

describe("start-up database errors", () => {
  it("says what to do in the common cases, keeping the driver's message as the detail", () => {
    const cases: [unknown, RegExp, number | null][] = [
      [netError("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.5:5433"), /^Cannot connect to the database at db\.example\.com:5433: check the host and port in DATABASE_URL/, null],
      [Object.assign(new AggregateError([netError("ECONNREFUSED", "connect ECONNREFUSED ::1:5433")], ""), { code: "ECONNREFUSED" }), /^Cannot connect to the database at db\.example\.com:5433/, null],
      [netError("CONNECT_TIMEOUT", "write CONNECT_TIMEOUT db.example.com:5433"), /^Cannot connect to the database at db\.example\.com:5433/, null],
      [netError("ENOTFOUND", "getaddrinfo ENOTFOUND db.example.com"), /host name "db\.example\.com" in DATABASE_URL is not found/, null],
      [pgError("28P01", 'password authentication failed for user "app"'), /refused the user name or password in DATABASE_URL/, null],
      [pgError("28000", 'role "app" does not exist'), /refused the user name or password/, null],
      [pgError("3D000", 'database "assistant" does not exist'), /^The database "assistant" does not exist .* create it \(CREATE DATABASE assistant;\)/, null],
      [pgError("28000", 'pg_hba.conf rejects connection for host "10.0.0.9", user "app", database "assistant", no encryption'), /pg_hba\.conf\): add a line .* reload PostgreSQL, or add \?sslmode=require/, null],
      [pgError("28000", 'no pg_hba.conf entry for host "10.0.0.9", user "app", database "assistant", SSL encryption'), /pg_hba\.conf\): add a line .* reload PostgreSQL\.$/, null],
      [pgError("0A000", 'extension "vector" is not available', { severity: "ERROR" }), /^PostgreSQL 16 has no pgvector extension: install pgvector for PostgreSQL 16 .*postgresql-16-pgvector/, 16],
      [pgError("58P01", 'could not open extension control file "/usr/share/postgresql/13/extension/vector.control": No such file or directory'), /^PostgreSQL 13 has no pgvector extension/, 13],
      [pgError("42501", 'permission denied to create extension "vector"', { hint: "Must be superuser to create this extension." }), /may not create the pgvector extension: a database administrator runs CREATE EXTENSION vector; in database "assistant"/, 16],
      [pgError("42501", "permission denied for schema public"), /user "app" may not create tables in schema public .*ALTER DATABASE assistant OWNER TO app;.*GRANT CREATE ON SCHEMA public TO app;/, 16],
      [pgError("57P03", "the database system is starting up"), /starting up or shutting down/, null],
      [pgError("53300", "sorry, too many clients already"), /no free connections .*DATABASE_POOL_MAX/, null],
      [pgError("42P07", 'relation "x" already exists'), /^Preparing the database failed on PostgreSQL 12, which is older than this server supports \(15 or later\)/, 12],
    ];
    for (const [err, message, major] of cases) {
      const p = databaseProblem(err, URL_, major);
      expect(p, String(err)).toBeInstanceOf(DatabaseStartupError);
      expect(p!.message).toMatch(message);
      // The detail is what the driver said, never the password.
      expect(p!.detail).toContain((err as Error).message || "ECONNREFUSED ::1:5433");
      expect(`${p!.message} ${p!.detail}`).not.toContain("secret-pw");
    }
    expect(databaseProblem(pgError("3D000", 'database "assistant" does not exist'), URL_)!.detail).toBe('database "assistant" does not exist [SQLSTATE 3D000]');
    // Names that need quotes in SQL get them.
    expect(databaseProblem(pgError("3D000", "x"), "postgres://u:p@h/My-DB")!.message).toMatch(/CREATE DATABASE "My-DB";/);
    // Anything else is left as it is (the error and its stack are printed as before).
    expect(databaseProblem(pgError("42P07", 'relation "x" already exists'), URL_, 16)).toBeNull();
    expect(databaseProblem(netError("ENOENT", "no such file or directory"), URL_)).toBeNull();
  });

  it("warns about PostgreSQL older than 15, without refusing it", () => {
    expect(postgresVersionWarning(13)).toMatch(/PostgreSQL 13 is not supported \(this server needs 15 or later\) and no longer gets security fixes/);
    expect(postgresVersionWarning(14)).toMatch(/PostgreSQL 14/);
    expect([postgresVersionWarning(15), postgresVersionWarning(18)]).toEqual([null, null]);
  });

  it("prints the line and the detail, and exits with status 1", () => {
    const written: string[] = [];
    const write = process.stderr.write;
    const exit = process.exit;
    process.stderr.write = ((s: string) => written.push(s)) as never;
    process.exit = ((code: number) => {
      throw new Error(`exit ${code}`);
    }) as never;
    try {
      expect(() => exitOnDatabaseProblem(new DatabaseStartupError("Cannot connect.", "connect ECONNREFUSED"))).toThrow("exit 1");
      expect(written.join("")).toBe("Cannot connect.\n  Detail: connect ECONNREFUSED\n");
      const other = new Error("something else");
      expect(() => exitOnDatabaseProblem(other)).toThrow(other);
    } finally {
      process.stderr.write = write;
      process.exit = exit;
    }
  });

  it("explains a server that does not answer", async () => {
    const url = "postgres://postgres:postgres@127.0.0.1:1/none";
    const sql = createSql(url, 1);
    try {
      await expect(prepareDatabase(sql, url, () => {})).rejects.toMatchObject({ message: expect.stringMatching(/^Cannot connect to the database at 127\.0\.0\.1:1:/), detail: expect.stringMatching(/ECONNREFUSED/) });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it.skipIf(!DB)("explains a database that does not exist (postgres)", async () => {
    const u = new URL(DB!);
    u.pathname = `${u.pathname}_missing`;
    const sql = createSql(u.href, 1);
    try {
      await expect(prepareDatabase(sql, u.href, () => {})).rejects.toMatchObject({ message: expect.stringMatching(/^The database ".+_missing" does not exist/) });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });
});
