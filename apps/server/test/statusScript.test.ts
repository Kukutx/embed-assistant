/**
 * deploy/single-server/status.sh, model end dates: read from the bundled database only while the server uses it,
 * and named (tenant, connection, model) only with --names: the default output reaches the Operations workflow's log.
 * Runs the script with bash and a stand-in for docker: one that answers the database query with fixed rows
 * (skipped without bash), and one that runs it on the test database (TEST_DATABASE_URL).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant } from "../src/db/store.js";

// Every test starts bash and stand-in programs (node for the database ones), several seconds each and more under the
// full suite: a time limit of this file's own.
vi.setConfig({ testTimeout: 60_000 });

const REPO = join(import.meta.dirname, "..", "..", "..");
const SCRIPT = join(REPO, "deploy", "single-server", "status.sh");
const hasBash = spawnSync("bash", ["-c", "exit 0"]).status === 0;
const DB = process.env.TEST_DATABASE_URL;

// Two connections near their end date, with names found nowhere else in the output.
const ROWS = ["Comune Zelandia-Nord\tConnessione Quarzo\tmodello-ottanio-7\t2027-01-07\t-3", "Ente Vulpecola\tChiave Berillio\tmodello-iridio-2\t2027-01-10\t3"];
const NAMES = ["Zelandia", "Quarzo", "ottanio", "Vulpecola", "Berillio", "iridio", "Segreta"];
const SUMMARY = "2 within 60 days (1 ended); the earliest: 2027-01-07, ended 3 days ago";

const slash = (path: string) => path.replace(/\\/g, "/");

/** A stand-in for docker that runs the psql query on the test database and prints it as `psql -A -t -F '\t'` does. */
const DATABASE_DOCKER = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (!args.includes("psql")) process.exit(0);
import(require("node:url").pathToFileURL(process.env.STATUS_PG_MODULE).href).then(async ({ default: postgres }) => {
  const sql = postgres(process.env.STATUS_DB, { max: 1, onnotice: () => {} });
  try {
    const rows = await sql.unsafe(args[args.indexOf("-c") + 1]).raw();
    for (const r of rows) process.stdout.write(r.map((v) => (v === null ? "" : v.toString())).join("\\t") + "\\n");
  } catch (err) {
    console.error(err.message);
    process.exitCode = 3;
  } finally {
    await sql.end();
  }
});
`;

/**
 * Runs status.sh in a folder of its own with this .env; docker and free are stand-ins that log their calls.
 * `via` turns the script's path into the command that runs it (default: bash status.sh <args>); `database`: docker
 * answers from the test database instead of with ROWS.
 */
function run(
  env: string,
  args: string[] = [],
  via?: (script: string) => [string, string[]],
  database = false,
): { out: string; err: string; status: number | null; calls: string } {
  const dir = mkdtempSync(join(tmpdir(), "ea-status-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  copyFileSync(SCRIPT, join(dir, "status.sh"));
  chmodSync(join(dir, "status.sh"), 0o755);
  writeFileSync(join(dir, ".env"), env);
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  };
  const answer = ROWS.map((r) => r.replace(/\t/g, "\\t")).join("\\n");
  stub("docker", database ? DATABASE_DOCKER : `#!/usr/bin/env bash\necho "$*" >> "${slash(join(dir, "calls.log"))}"\ncase "$*" in *psql*) printf '${answer}\\n' ;; esac\nexit 0\n`);
  stub("free", "#!/usr/bin/env bash\nexit 0\n");
  const [cmd, cmdArgs] = via ? via(join(dir, "status.sh")) : ["bash", [join(dir, "status.sh"), ...args]];
  const extra = database ? { STATUS_PG_MODULE: createRequire(import.meta.url).resolve("postgres"), STATUS_DB: DB } : {};
  const r = spawnSync(cmd, cmdArgs, { encoding: "utf8", env: { ...process.env, ...extra, PATH: `${bin}${delimiter}${process.env.PATH}` } });
  let calls = "";
  try {
    calls = readFileSync(join(dir, "calls.log"), "utf8");
  } catch {}
  return { out: r.stdout, err: r.stderr, status: r.status, calls };
}

/** The status action as deploy/ssh-deploy/README.md writes it to /etc/deploy-gate, given one argument as the gate may. */
function viaGate(arg: string): (script: string) => [string, string[]] {
  const readme = readFileSync(join(REPO, "deploy", "ssh-deploy", "README.md"), "utf8");
  const action = /printf '([^']*)' > \/etc\/deploy-gate\/embed-assistant-status/.exec(readme)?.[1];
  expect(action).toContain("/opt/embed-assistant/status.sh");
  return (script) => {
    const file = join(script, "..", "action");
    writeFileSync(file, action!.replace(/\\n/g, "\n").replace("/opt/embed-assistant/status.sh", `'${slash(script)}'`));
    return ["sh", [file, arg]];
  };
}

const expectNoNames = (text: string) => {
  for (const name of NAMES) expect(text).not.toContain(name);
};

describe.skipIf(!hasBash)("status.sh: model end dates", () => {
  it("reads the bundled database when the server uses it, and by default prints counts and the earliest day only", () => {
    for (const env of ["POSTGRES_PASSWORD=x\n", "DATABASE_URL=postgres://postgres:x@db:5432/embed_assistant\n"]) {
      const { out, err, calls } = run(env);
      expect(calls).toContain("psql");
      expect(out, env).toContain(SUMMARY);
      expect(out).toContain("which ones: status.sh --names on the server");
      expectNoNames(out + err);
    }
  });

  it("names nothing on the Operations workflow's path: the status action passes no argument on", () => {
    const { out, err, calls } = run("POSTGRES_PASSWORD=x\n", [], viaGate("--names"));
    expect(calls).toContain("psql");
    expect(out).toContain(SUMMARY);
    expectNoNames(out + err);
    // And the workflow asks for the action alone.
    const workflow = readFileSync(join(REPO, ".github", "workflows", "operations.yml"), "utf8");
    expect(workflow).toContain('"$DEPLOY_USER@$HOST" "$ACTION-$TASK"\n');
    expect(workflow).not.toContain("--names");
  });

  it("names each connection with --names, for a terminal on the server", () => {
    const { out } = run("POSTGRES_PASSWORD=x\n", ["--names"]);
    expect(out).toContain(SUMMARY);
    expect(out).toContain("Comune Zelandia-Nord: Connessione Quarzo (modello-ottanio-7) available until 2027-01-07, ended 3 days ago");
    expect(out).toContain("Ente Vulpecola: Chiave Berillio (modello-iridio-2) available until 2027-01-10, 3 days left");
    expect(out).not.toContain("which ones:");
  });

  it("refuses an argument it does not know, before reading anything", () => {
    const { err, status, calls } = run("POSTGRES_PASSWORD=x\n", ["--name"]);
    expect(status).toBe(2);
    expect(err).toContain("usage: status.sh [--names]");
    expect(calls).toBe("");
  });

  it("does not report the bundled database when DATABASE_URL names another one", () => {
    const { out, calls } = run('DATABASE_URL="postgres://app:x@db.managed.example:5432/embed_assistant"\n');
    expect(out).toContain("not read (the server uses the database in DATABASE_URL");
    expect(out).not.toContain("within 60 days");
    expect(calls).not.toContain("psql");
  });
});

describe.skipIf(!hasBash || !DB)("status.sh: model end dates from the database (postgres)", () => {
  let sql: Sql;
  // The script's today (this machine's date), as `date +%F` gives it.
  const day = (offset: number) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  beforeAll(async () => {
    sql = createSql(DB!, 2);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    // Names with a tab and a line break, as the API and the console accept them.
    const tenant = await createTenant(sql, "Comune Zelandia\tNord");
    const conn = (id: string, name: string, model: string, until: string | null, enabled = true) =>
      sql`INSERT INTO model_connections (id, tenant_id, name, provider, model, aliases, available_until, enabled)
        VALUES (${id}, ${tenant}, ${name}, 'openai-compatible', ${model}, ${["standard"]}, ${until}::date, ${enabled})`;
    await conn("mc_1", "Connessione\tQuarzo", "modello-ottanio-7", day(-3));
    await conn("mc_2", "Chiave Berillio\nSegreta", "modello\tiridio-2", day(3));
    // Not listed: far off, no date, turned off.
    await conn("mc_3", "Lontano Iridio", "modello-iridio-9", day(200));
    await conn("mc_4", "Senza data Quarzo", "modello-ottanio-8", null);
    await conn("mc_5", "Spento Berillio", "modello-iridio-3", day(-1), false);
  });
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  /** The default output: counts and the earliest day, no name. */
  const namesNothing = (r: ReturnType<typeof run>) => {
    expect(r.err).toBe("");
    expect(r.out).toContain(`== model end dates\n2 within 60 days (1 ended); the earliest: ${day(-3)}, ended 3 days ago\n`);
    expectNoNames(r.out);
  };

  it("by default reads no name, also one with a tab or a line break", () => {
    namesNothing(run("POSTGRES_PASSWORD=x\n", [], undefined, true));
  });

  it("reads no name on the Operations workflow's path either (the status action passes no argument on)", () => {
    namesNothing(run("POSTGRES_PASSWORD=x\n", [], viaGate("--names"), true));
  });

  it("with --names, one line per connection, a tab or line break in a name read as a space", () => {
    const { out, err } = run("POSTGRES_PASSWORD=x\n", ["--names"], undefined, true);
    expect(err).toBe("");
    const section = out.slice(out.indexOf("== model end dates")).trim().split("\n");
    expect(section).toEqual([
      "== model end dates",
      `2 within 60 days (1 ended); the earliest: ${day(-3)}, ended 3 days ago`,
      `Comune Zelandia Nord: Connessione Quarzo (modello-ottanio-7) available until ${day(-3)}, ended 3 days ago`,
      `Comune Zelandia Nord: Chiave Berillio Segreta (modello iridio-2) available until ${day(3)}, 3 days left`,
    ]);
  });
});
