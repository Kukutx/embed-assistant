/**
 * deploy/single-server/status.sh, model end dates: read from the bundled database only while the server uses it.
 * Runs the script with bash and a stand-in for docker that answers the database query; skipped without bash.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "..", "..", "deploy", "single-server", "status.sh");
const hasBash = spawnSync("bash", ["-c", "exit 0"]).status === 0;

/** Runs status.sh in a folder of its own with this .env; docker and free are stand-ins that log their calls. */
function run(env: string): { out: string; calls: string } {
  const dir = mkdtempSync(join(tmpdir(), "ea-status-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  copyFileSync(SCRIPT, join(dir, "status.sh"));
  writeFileSync(join(dir, ".env"), env);
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  // The bundled database answers with one connection near its end date.
  stub("docker", `echo "$*" >> "${join(dir, "calls.log").replace(/\\/g, "/")}"\ncase "$*" in *psql*) printf 'Comune\\tAssistente\\tm-x\\t2027-01-10\\t3\\n' ;; esac\nexit 0`);
  stub("free", "exit 0");
  const r = spawnSync("bash", [join(dir, "status.sh")], { encoding: "utf8", env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } });
  let calls = "";
  try {
    calls = readFileSync(join(dir, "calls.log"), "utf8");
  } catch {}
  return { out: r.stdout, calls };
}

describe.skipIf(!hasBash)("status.sh: model end dates", () => {
  it("reads the bundled database when the server uses it", () => {
    for (const env of ["POSTGRES_PASSWORD=x\n", "DATABASE_URL=postgres://postgres:x@db:5432/embed_assistant\n"]) {
      const { out, calls } = run(env);
      expect(out, env).toContain("Comune: Assistente (m-x) available until 2027-01-10, 3 days left");
      expect(calls).toContain("psql");
    }
  });

  it("does not report the bundled database when DATABASE_URL names another one", () => {
    const { out, calls } = run('DATABASE_URL="postgres://app:x@db.managed.example:5432/embed_assistant"\n');
    expect(out).toContain("not read (the server uses the database in DATABASE_URL");
    expect(out).not.toContain("available until");
    expect(calls).not.toContain("psql");
  });
});
