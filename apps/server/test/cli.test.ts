/**
 * Command-line tools name themselves in their hints as they were started: `pnpm seed` in a
 * source checkout, `node dist/cli/seed.js` on an installed server (where there is no pnpm).
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { commandName } from "../src/cli/command.js";
import { createSql } from "../src/db/pool.js";

const DB = process.env.TEST_DATABASE_URL;

describe("command names in hints", () => {
  it("names the command that was run", () => {
    // The container image: `docker compose exec server node dist/cli/seed.js`, from /app.
    expect(commandName("seed", ["/usr/local/bin/node", "/app/dist/cli/seed.js"], {}, "/app")).toBe("node dist/cli/seed.js");
    expect(commandName("seed", ["/usr/local/bin/node", "/srv/ea/dist/cli/seed.js"], {}, "/srv")).toBe("node ea/dist/cli/seed.js");
    expect(commandName("seed", ["/usr/local/bin/node", "/opt/my app/dist/cli/seed.js"], {}, "/opt/my app/dist")).toBe("node cli/seed.js");
    expect(commandName("seed", ["/usr/local/bin/node", "/opt/my app/dist/cli/seed.js"], {}, "/opt")).toBe('node "my app/dist/cli/seed.js"');
    // A source checkout: the package script, or tsx on the source file.
    expect(commandName("seed", ["/usr/local/bin/node", "/src/apps/server/src/cli/seed.ts"], { npm_lifecycle_event: "seed" }, "/src/apps/server")).toBe("pnpm seed");
    expect(commandName("seed", ["/usr/local/bin/node", "/src/apps/server/src/cli/seed.ts"], { npm_lifecycle_event: "test" }, "/src/apps/server")).toBe("tsx src/cli/seed.ts");
  });

  it.skipIf(!DB)("seed names itself in its hints (postgres)", async () => {
    const sql = createSql(DB!, 1);
    try {
      await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    } finally {
      await sql.end({ timeout: 5 });
    }
    const server = fileURLToPath(new URL("..", import.meta.url));
    const tsx = createRequire(import.meta.url).resolve("tsx/cli");
    const { npm_lifecycle_event: _event, ...env } = process.env;
    const r = spawnSync(process.execPath, [tsx, "src/cli/seed.ts", "--new-admin-key"], {
      cwd: server,
      encoding: "utf8",
      env: { ...env, DATABASE_URL: DB, SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", NODE_ENV: "test" },
    });
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain("No tenant yet: run `tsx src/cli/seed.ts` without flags first.");
  });
});
