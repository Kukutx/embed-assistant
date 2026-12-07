/**
 * Start-up without stack traces: settings that cannot work and unexpected database errors print
 * lines for people (the stack only with LOG_LEVEL=debug). And the User-Agent of the requests that
 * read knowledge sources (FETCH_USER_AGENT).
 */
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigError, exitOnConfigProblem, loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { debugLevel, DatabaseStartupError, exitOnDatabaseProblem, prepareDatabase, startupProblem, targetOf } from "../src/db/startup.js";
import { crawlerNames, parseRobots, robotsAllows } from "../src/knowledge/crawl.js";
import { DEFAULT_USER_AGENT, fetchUserAgent, safeFetch, setFetchUserAgent } from "../src/knowledge/safeFetch.js";

const SECRET = "test-secret-key-0123456789abcdefghijkl";

/** Runs `fn` with stderr and process.exit captured. */
function captured(fn: () => void): { written: string; error: unknown } {
  const written: string[] = [];
  const write = process.stderr.write;
  const exit = process.exit;
  process.stderr.write = ((s: string) => written.push(s)) as never;
  process.exit = ((code: number) => {
    throw new Error(`exit ${code}`);
  }) as never;
  try {
    fn();
    return { written: written.join(""), error: null };
  } catch (error) {
    return { written: written.join(""), error };
  } finally {
    process.stderr.write = write;
    process.exit = exit;
  }
}

describe("configuration errors at start-up", () => {
  it("prints one line per problem and exits with status 1", () => {
    let err: unknown;
    try {
      loadConfig({ SECRET_KEY: "short", PORT: "70000", FETCH_USER_AGENT: "badèagent" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    // The message keeps its earlier form for callers that print it.
    expect((err as Error).message).toMatch(/^Invalid configuration:\n {2}\S/);
    const { written, error } = captured(() => exitOnConfigProblem(err));
    expect(error).toEqual(new Error("exit 1"));
    const lines = written.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    for (const l of lines) expect(l).toMatch(/^Invalid configuration: (SECRET_KEY|PORT|FETCH_USER_AGENT): /);
    expect(written).not.toMatch(/\n\s+at /);
    const other = new Error("not a setting");
    expect(captured(() => exitOnConfigProblem(other)).error).toBe(other);
  });

  it("refuses a DATABASE_URL that is not a PostgreSQL address", () => {
    const problem = (DATABASE_URL: string): unknown => {
      try {
        return loadConfig({ SECRET_KEY: SECRET, DATABASE_URL });
      } catch (e) {
        return e;
      }
    };
    // The driver would read these as a local PostgreSQL (127.0.0.1:5432) and fail there.
    for (const url of ["mysql://app:pw@db.example.com/assistant", "db.example.com:5432/assistant"]) {
      expect(captured(() => exitOnConfigProblem(problem(url))).written, url).toBe(
        "Invalid configuration: DATABASE_URL: must start with postgres:// or postgresql://, e.g. postgres://user:password@db.example.org:5432/embed_assistant\n",
      );
    }
    for (const url of ["postgres://app@db/x", "postgresql://app@db/x", "POSTGRESQL://app@db/x"]) expect(loadConfig({ SECRET_KEY: SECRET, DATABASE_URL: url }).DATABASE_URL).toBe(url);
  });

  it.each(["src/main.ts", "src/cli/seed.ts"])("stops %s the same way, without a stack trace", (entry) => {
    const server = fileURLToPath(new URL("..", import.meta.url));
    const tsx = createRequire(import.meta.url).resolve("tsx/cli");
    const r = spawnSync(process.execPath, [tsx, entry], {
      cwd: server,
      encoding: "utf8",
      // No .env is read by the entry points themselves; nothing here can reach a database.
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", SECRET_KEY: "short", LOG_LEVEL: "silent", RETRIEVAL_MIN_SIMILARITY: "2" },
      timeout: 60_000,
    });
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr.trimEnd().split("\n")).toEqual([
      "Invalid configuration: SECRET_KEY: SECRET_KEY must be at least 32 characters",
      expect.stringMatching(/^Invalid configuration: RETRIEVAL_MIN_SIMILARITY: /),
    ]);
  });
});

describe("unexpected database errors at start-up", () => {
  const pools: Sql[] = [];
  const url = "postgres://app:secret-pw@db.example.com:5433/assistant";
  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end({ timeout: 1 })));
  });

  it("print the message with a hint, the stack only with LOG_LEVEL=debug, and no password", () => {
    const sql = createSql(url, 1);
    pools.push(sql);
    const odd = Object.assign(new Error("relation \"x\" is locked by secret-pw"), { name: "PostgresError", severity: "ERROR", code: "55P03" });
    const problem = startupProblem(odd, targetOf(sql, url));
    expect(problem).toBeInstanceOf(DatabaseStartupError);
    expect(problem.message).toMatch(/^The database could not be prepared: check DATABASE_URL .*LOG_LEVEL=debug prints the full error/);
    expect(problem.detail).toBe('relation "x" is locked by *** [SQLSTATE 55P03]');
    expect(startupProblem(problem, targetOf(sql, url))).toBe(problem);

    const quiet = captured(() => exitOnDatabaseProblem(problem));
    expect(quiet.error).toEqual(new Error("exit 1"));
    expect(quiet.written).toBe(`${problem.message}\n  Detail: ${problem.detail}\n`);
    const loud = captured(() => exitOnDatabaseProblem(problem, true));
    expect(loud.written).toMatch(/\n\s+at /);
    expect(loud.written).not.toContain("secret-pw");
    expect([debugLevel("debug"), debugLevel("trace"), debugLevel("info")]).toEqual([true, true, false]);
  });

  it("come out of prepareDatabase as such a problem, not as the driver's error", async () => {
    const sql = createSql(url, 1);
    pools.push(sql);
    const odd = Object.assign(new Error("relation \"x\" is locked by secret-pw"), { name: "PostgresError", severity: "ERROR", code: "55P03" });
    // A pool whose every query fails that way (it never connects).
    const failing = Object.assign(() => Promise.reject(odd), { options: sql.options }) as unknown as Sql;
    const err = await prepareDatabase(failing, url, () => {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatabaseStartupError);
    expect(err).toMatchObject({ message: expect.stringMatching(/^The database could not be prepared: /), detail: 'relation "x" is locked by *** [SQLSTATE 55P03]' });
  });
});

describe("FETCH_USER_AGENT", () => {
  let site: Server;
  let base: string;
  const seen: string[] = [];

  beforeAll(async () => {
    site = createServer((rq, rs) => {
      seen.push(String(rq.headers["user-agent"]));
      rs.end("ok");
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    setFetchUserAgent(null);
    await new Promise((r) => site.close(r));
  });

  it("is validated like the other settings, and unset keeps the built-in one", () => {
    expect(loadConfig({ SECRET_KEY: SECRET }).FETCH_USER_AGENT).toBeUndefined();
    expect(loadConfig({ SECRET_KEY: SECRET, FETCH_USER_AGENT: "  Comune-assistente/1.0 (+https://www.example.com)  " }).FETCH_USER_AGENT).toBe("Comune-assistente/1.0 (+https://www.example.com)");
    for (const bad of ["a\nb", "x".repeat(257), "caffè/1.0"]) expect(() => loadConfig({ SECRET_KEY: SECRET, FETCH_USER_AGENT: bad }), bad).toThrow(/FETCH_USER_AGENT/);
  });

  it("is sent when reading sources, and names our robots.txt group too", async () => {
    await safeFetch(`${base}/a`, { allowPrivate: true });
    setFetchUserAgent("Comune-assistente/1.0 (+https://www.example.com)");
    await safeFetch(`${base}/b`, { allowPrivate: true });
    // A request that names its own (webhooks, actions) keeps it.
    await safeFetch(`${base}/c`, { allowPrivate: true, userAgent: "embed-assistant-webhooks/1.0" });
    expect(seen).toEqual([DEFAULT_USER_AGENT, "Comune-assistente/1.0 (+https://www.example.com)", "embed-assistant-webhooks/1.0"]);
    expect(crawlerNames()).toEqual(["embed-assistant", "comune-assistente"]);
    expect(robotsAllows(parseRobots("User-agent: *\nDisallow:\n\nUser-agent: Comune-assistente\nDisallow: /privato"), "/privato/x")).toBe(false);
    // The group naming this server wins over the one for every embed-assistant: their rules are not combined.
    // Groups naming it alike are (RFC 9309): "comune" is a start of its name.
    const robots = "User-agent: embed-assistant\nDisallow: /\n\nUser-agent: Comune-assistente\nDisallow: /privato\n\nUser-agent: comune\nAllow: /privato/aperto";
    expect(["/pubblico", "/privato/x", "/privato/aperto"].map((p) => robotsAllows(parseRobots(robots), p))).toEqual([true, false, true]);
    setFetchUserAgent(null);
    expect(fetchUserAgent()).toBe(DEFAULT_USER_AGENT);
    expect(crawlerNames()).toEqual(["embed-assistant"]);
    expect(robotsAllows(parseRobots("User-agent: *\nDisallow:\n\nUser-agent: Comune-assistente\nDisallow: /privato"), "/privato/x")).toBe(true);
    // Without a name of its own, the server follows the group for every embed-assistant.
    expect(robotsAllows(parseRobots(robots), "/pubblico")).toBe(false);
  });

  it("is set from the configuration when the services start", async () => {
    const { createServices } = await import("../src/services.js");
    // No query runs: the pool only reads its settings (an address nothing listens on).
    const cfg = loadConfig({ SECRET_KEY: SECRET, LOG_LEVEL: "silent", DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", FETCH_USER_AGENT: "Ente-bot/2.0" });
    const s = createServices(cfg);
    try {
      expect(fetchUserAgent()).toBe("Ente-bot/2.0");
    } finally {
      setFetchUserAgent(null);
      await s.sql.end({ timeout: 1 });
    }
  });
});
