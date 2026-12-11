/**
 * Start-up database errors: one line for whoever runs the server, saying what to do, with the
 * driver's message as the detail. The errors below have the shapes PostgreSQL and the driver give.
 */
import { afterAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { databaseProblem, DatabaseStartupError, defaultDatabases, exitOnDatabaseProblem, postgresVersionWarning, prepareDatabase, targetOf } from "../src/db/startup.js";

const DB = process.env.TEST_DATABASE_URL;
const URL_ = "postgres://app:secret-pw@db.example.com:5433/assistant";
const pgError = (code: string, message: string, extra: Record<string, string> = {}) => Object.assign(new Error(message), { name: "PostgresError", severity: "FATAL", code, ...extra });
const netError = (code: string, message: string, extra: Record<string, string> = {}) => Object.assign(new Error(message), { code, ...extra });

/** Pools only read their settings here (no connection is opened until a query). */
const pools: Sql[] = [];
const target = (url: string) => {
  const sql = createSql(url, 1);
  pools.push(sql);
  return targetOf(sql, url);
};
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end({ timeout: 1 })));
});

describe("start-up database errors", () => {
  it("says what to do in the common cases, keeping the driver's message as the detail", () => {
    const t = target(URL_);
    const cases: [unknown, RegExp, number | null][] = [
      [netError("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.5:5433"), /^Cannot connect to the database at db\.example\.com:5433: check the host and port in DATABASE_URL/, null],
      [Object.assign(new AggregateError([netError("ECONNREFUSED", "connect ECONNREFUSED ::1:5433")], ""), { code: "ECONNREFUSED" }), /^Cannot connect to the database at db\.example\.com:5433/, null],
      [netError("CONNECT_TIMEOUT", "write CONNECT_TIMEOUT db.example.com:5433"), /^Cannot connect to the database at db\.example\.com:5433/, null],
      [netError("ENOTFOUND", "getaddrinfo ENOTFOUND db.example.com"), /host name "db\.example\.com" in DATABASE_URL is not found/, null],
      [pgError("28P01", 'password authentication failed for user "app"'), /refused the user name or password in DATABASE_URL/, null],
      [pgError("28000", 'role "app" does not exist'), /refused the user name or password/, null],
      [pgError("28000", 'role "app" is not permitted to log in'), /^The database user "app" may not log in: a database administrator runs ALTER ROLE app LOGIN;/, null],
      [pgError("28000", 'Peer authentication failed for user "app"'), /peer or ident authentication\): connect over TCP with a password \(host 127\.0\.0\.1/, null],
      [pgError("28000", 'Ident authentication failed for user "app"'), /peer or ident authentication/, null],
      [pgError("3D000", 'database "assistant" does not exist'), /^The database "assistant" does not exist .* create it \(CREATE DATABASE assistant;\)/, null],
      [pgError("28000", 'pg_hba.conf rejects connection for host "10.0.0.9", user "app", database "assistant", no encryption'), /pg_hba\.conf\): add a line .* reload PostgreSQL, or add \?sslmode=require/, null],
      [pgError("28000", 'no pg_hba.conf entry for host "10.0.0.9", user "app", database "assistant", SSL encryption'), /pg_hba\.conf\): add a line .* reload PostgreSQL\.$/, null],
      [pgError("0A000", 'extension "vector" is not available', { severity: "ERROR" }), /^PostgreSQL 16 has no pgvector extension: install pgvector for PostgreSQL 16 .*postgresql-16-pgvector/, 16],
      [pgError("58P01", 'could not open extension control file "/usr/share/postgresql/16/extension/vector.control": No such file or directory'), /^PostgreSQL 16 has no pgvector extension/, 16],
      // An unsupported server: upgrade first, not pgvector for it.
      [pgError("58P01", 'could not open extension control file "/usr/share/postgresql/13/extension/vector.control": No such file or directory'), /^PostgreSQL 13 has no pgvector extension and is older than this server supports \(15 or later\): upgrade PostgreSQL first/, 13],
      [pgError("42501", 'permission denied to create extension "vector"', { hint: "Must be superuser to create this extension." }), /may not create the pgvector extension: a database administrator runs CREATE EXTENSION vector; in database "assistant"/, 16],
      [pgError("42501", "permission denied for schema public"), /user "app" may not create tables in schema public .*ALTER DATABASE assistant OWNER TO app;.*GRANT CREATE ON SCHEMA public TO app;/, 16],
      [pgError("57P03", "the database system is starting up"), /starting up or shutting down/, null],
      [pgError("53300", "sorry, too many clients already"), /no free connections .*DATABASE_POOL_MAX/, null],
      [pgError("55P03", "canceling statement due to lock timeout", { severity: "ERROR" }), /^A database migration waited too long for a table .*nothing was changed\. Start this server again/, null],
      [pgError("42883", "function gen_random_uuid() does not exist"), /^Preparing the database failed on PostgreSQL 12, probably because it is older than this server supports \(15 or later\)/, 12],
    ];
    for (const [err, message, major] of cases) {
      const p = databaseProblem(err, t, major);
      expect(p, String(err)).toBeInstanceOf(DatabaseStartupError);
      expect(p!.message).toMatch(message);
      // The detail is what the driver said, never the password.
      expect(p!.detail).toContain((err as Error).message || "ECONNREFUSED ::1:5433");
      expect(`${p!.message} ${p!.detail}`).not.toContain("secret-pw");
    }
    expect(databaseProblem(pgError("3D000", 'database "assistant" does not exist'), t)!.detail).toBe('database "assistant" does not exist [SQLSTATE 3D000]');
    expect(postgresVersionWarning(13)).not.toBeNull();
    // Names that need quotes in SQL get them.
    expect(databaseProblem(pgError("3D000", "x"), target("postgres://u:p@h/My-DB"))!.message).toMatch(/CREATE DATABASE "My-DB";/);
    // A database of a default name on the same server (an install from before 1.0.45 keeps embed_assistant): use it, never an empty one.
    const moved = databaseProblem(pgError("3D000", 'database "m_ai_a" does not exist'), target("postgres://u:p@h/m_ai_a"), null, ["embed_assistant"])!.message; // embed_assistant: installs before 1.0.45
    expect(moved).toMatch(/^The database "m_ai_a" does not exist on the PostgreSQL server at h:5432, but "embed_assistant" does: set the database in DATABASE_URL \(POSTGRES_DB with Docker Compose\) to embed_assistant/); // installs before 1.0.45
    expect(moved).not.toContain("CREATE DATABASE");
    // Anything else is left as it is (the error and its stack are printed as before), also on an old
    // server, unless it is a feature that server lacks.
    expect(databaseProblem(pgError("42P07", 'relation "x" already exists'), t, 16)).toBeNull();
    expect(databaseProblem(pgError("25006", "cannot execute CREATE TABLE in a read-only transaction"), t, 13)).toBeNull();
    expect(databaseProblem(pgError("42883", "function f() does not exist"), t, 16)).toBeNull();
    expect(databaseProblem(netError("ENOENT", "ENOENT: no such file or directory, scandir 'migrations'", { syscall: "scandir" }), t)).toBeNull();
  });

  it("reads where it connects as the driver does: sockets, and passwords with / ? # never printed", () => {
    const socket = target("postgres://app:pw-socket@/assistant?host=/var/run/postgresql");
    expect(socket).toMatchObject({ path: "/var/run/postgresql/.s.PGSQL.5432", user: "app", database: "assistant" });
    expect(databaseProblem(netError("ENOENT", "connect ENOENT /var/run/postgresql/.s.PGSQL.5432", { syscall: "connect" }), socket)!.message).toMatch(
      /^There is no PostgreSQL socket at \/var\/run\/postgresql\/\.s\.PGSQL\.5432: PostgreSQL is not running, or its socket is in another folder/,
    );
    // An unencoded "/" or "?" ends what the driver reads as the host: "user:pass…".
    for (const [url, pieces] of [
      ["postgres://app:Xk3+q/Zr9@127.0.0.1:56781/appdb", ["Xk3+q/Zr9", "Xk3+q", "Zr9"]],
      ["postgres://app:Xk3?q9Zr@127.0.0.1:56781/appdb", ["Xk3?q9Zr", "Xk3", "q9Zr"]],
    ] as const) {
      const t = target(url);
      for (const err of [netError("ENOTFOUND", `getaddrinfo ENOTFOUND ${t.host}`), pgError("28P01", 'password authentication failed for user "app"')]) {
        const p = databaseProblem(err, t)!;
        expect(p.message).toMatch(/^DATABASE_URL could not be read as postgres:\/\/user:password@host:port\/database: write special characters .* percent-encoded/);
        for (const piece of pieces) expect(`${p.message} ${p.detail}`, url).not.toContain(piece);
      }
    }
    // "#" is read as part of the password by the driver: the host is the right one.
    const hash = target("postgres://weird:123#abc@127.0.0.1:1/weirddb");
    expect(hash).toMatchObject({ host: "127.0.0.1", port: 1, user: "weird", database: "weirddb" });
    const p = databaseProblem(netError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:1"), hash)!;
    expect(p.message).toMatch(/^Cannot connect to the database at 127\.0\.0\.1:1:/);
    // A detail that held the password would show it hidden; only whole pieces, not inside a word.
    expect(databaseProblem(netError("ECONNREFUSED", "connect ECONNREFUSED weird:123#abc"), hash)!.detail).toBe("connect ECONNREFUSED weird:***");
    const vector = pgError("58P01", 'could not open extension control file "/usr/share/postgresql/16/extension/vector.control": No such file or directory');
    expect(databaseProblem(vector, target("postgres://postgres:postgres@db.example.com/assistant"), 16)!.detail).toContain("/usr/share/postgresql/16/");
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

  it("explains a server that does not answer, without the password", async () => {
    const url = "postgres://weird:123#abc@127.0.0.1:1/none";
    const sql = createSql(url, 1);
    try {
      const err = await prepareDatabase(sql, url, () => {}).catch((e: unknown) => e);
      expect(err).toMatchObject({ message: expect.stringMatching(/^Cannot connect to the database at 127\.0\.0\.1:1:/), detail: expect.stringMatching(/ECONNREFUSED/) });
      expect(JSON.stringify(err) + String(err)).not.toMatch(/123|abc/);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it.skipIf(!DB)("finds a database of a default name on the same server (postgres)", async () => {
    const u = new URL(DB!);
    const existing = decodeURIComponent(u.pathname.slice(1));
    u.pathname = `${u.pathname}_missing`;
    const sql = createSql(u.href, 1);
    try {
      expect(await defaultDatabases(sql, [existing, `${existing}_none`])).toEqual([existing]);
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
