/**
 * deploy/single-server/status.sh, model end dates: read from the bundled database only while the server uses it,
 * and named (tenant, connection, model) only with --names: the default output reaches the Operations workflow's log.
 * Runs the script with bash and a stand-in for docker that answers the database query; skipped without bash.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "..", "..", "..");
const SCRIPT = join(REPO, "deploy", "single-server", "status.sh");
const hasBash = spawnSync("bash", ["-c", "exit 0"]).status === 0;

// Two connections near their end date, with names found nowhere else in the output.
const ROWS = ["Comune Zelandia-Nord\tConnessione Quarzo\tmodello-ottanio-7\t2027-01-07\t-3", "Ente Vulpecola\tChiave Berillio\tmodello-iridio-2\t2027-01-10\t3"];
const NAMES = ["Zelandia", "Quarzo", "ottanio", "Vulpecola", "Berillio", "iridio"];
const SUMMARY = "2 within 60 days (1 ended); the earliest: 2027-01-07, ended 3 days ago";

const slash = (path: string) => path.replace(/\\/g, "/");

/**
 * Runs status.sh in a folder of its own with this .env; docker and free are stand-ins that log their calls.
 * `via` turns the script's path into the command that runs it (default: bash status.sh <args>).
 */
function run(env: string, args: string[] = [], via?: (script: string) => [string, string[]]): { out: string; err: string; status: number | null; calls: string } {
  const dir = mkdtempSync(join(tmpdir(), "ea-status-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  copyFileSync(SCRIPT, join(dir, "status.sh"));
  chmodSync(join(dir, "status.sh"), 0o755);
  writeFileSync(join(dir, ".env"), env);
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  const answer = ROWS.map((r) => r.replace(/\t/g, "\\t")).join("\\n");
  stub("docker", `echo "$*" >> "${slash(join(dir, "calls.log"))}"\ncase "$*" in *psql*) printf '${answer}\\n' ;; esac\nexit 0`);
  stub("free", "exit 0");
  const [cmd, cmdArgs] = via ? via(join(dir, "status.sh")) : ["bash", [join(dir, "status.sh"), ...args]];
  const r = spawnSync(cmd, cmdArgs, { encoding: "utf8", env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } });
  let calls = "";
  try {
    calls = readFileSync(join(dir, "calls.log"), "utf8");
  } catch {}
  return { out: r.stdout, err: r.stderr, status: r.status, calls };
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
    // The status action as deploy/ssh-deploy/README.md writes it to /etc/deploy-gate; the gate may pass one argument.
    const readme = readFileSync(join(REPO, "deploy", "ssh-deploy", "README.md"), "utf8");
    const action = /printf '([^']*)' > \/etc\/deploy-gate\/embed-assistant-status/.exec(readme)?.[1];
    expect(action).toContain("/opt/embed-assistant/status.sh");
    const { out, err, calls } = run("POSTGRES_PASSWORD=x\n", [], (script) => {
      const file = join(script, "..", "action");
      writeFileSync(file, action!.replace(/\\n/g, "\n").replace("/opt/embed-assistant/status.sh", `'${slash(script)}'`));
      return ["sh", [file, "--names"]];
    });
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
