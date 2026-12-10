/**
 * Command-line tools name themselves in their hints as they were started: `pnpm seed` in a
 * source checkout, `node dist/cli/seed.js` on an installed server (where there is no pnpm).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { commandName } from "../src/cli/command.js";
import { demoOrigins, isLocalAddress, readSeedOptions, SEED_DEFAULTS } from "../src/cli/seedSetup.js";
import { createSql } from "../src/db/pool.js";
import { LANGUAGE_FILES } from "../src/i18n/languages/index.js";

const DB = process.env.TEST_DATABASE_URL;
const server = fileURLToPath(new URL("..", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
// Without SEED_* variables from this shell, and not as a package script.
const { npm_lifecycle_event: _event, ...env } = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("SEED_")));

describe("command names in hints", () => {
  it("names the command that was run", () => {
    // The container image: `docker compose exec server node dist/cli/seed.js`, from /app.
    expect(commandName("seed", ["/usr/local/bin/node", "/app/dist/cli/seed.js"], {}, "/app")).toBe("node dist/cli/seed.js");
    expect(commandName("seed", ["/usr/local/bin/node", "/srv/ga/dist/cli/seed.js"], {}, "/srv")).toBe("node ga/dist/cli/seed.js");
    expect(commandName("seed", ["/usr/local/bin/node", "/opt/my app/dist/cli/seed.js"], {}, "/opt/my app/dist")).toBe("node cli/seed.js");
    expect(commandName("seed", ["/usr/local/bin/node", "/opt/my app/dist/cli/seed.js"], {}, "/opt")).toBe('node "my app/dist/cli/seed.js"');
    // A source checkout: the package script, or tsx on the source file.
    expect(commandName("seed", ["/usr/local/bin/node", "/src/apps/server/src/cli/seed.ts"], { npm_lifecycle_event: "seed" }, "/src/apps/server")).toBe("pnpm seed");
    expect(commandName("seed", ["/usr/local/bin/node", "/src/apps/server/src/cli/seed.ts"], { npm_lifecycle_event: "test" }, "/src/apps/server")).toBe("tsx src/cli/seed.ts");
  });

  it("seed: the first assistant's texts come from options, then SEED_* variables, then the defaults", () => {
    expect(readSeedOptions([], {})).toEqual({
      newAdminKey: false,
      demoGallery: false,
      language: "en",
      texts: { assistantName: SEED_DEFAULTS.assistantName, greeting: SEED_DEFAULTS.greeting, suggestions: SEED_DEFAULTS.suggestions, disclaimer: SEED_DEFAULTS.disclaimer },
      textsGiven: false,
    });
    expect(readSeedOptions(["--demo-gallery"], { SEED_OTHER: "x" }).textsGiven).toBe(false);
    expect(readSeedOptions(["--disclaimer", ""], {}).textsGiven).toBe(true);
    // A value starting with "-" in the "=" form, as the docs say.
    expect(readSeedOptions(["--greeting=-Hi"], {}).texts.greeting).toBe("-Hi");
    const env = { SEED_ASSISTANT_NAME: "Sportello", SEED_GREETING: "Buongiorno", SEED_SUGGESTIONS: " Orari | | Certificati ", SEED_DISCLAIMER: "" };
    expect(readSeedOptions(["--new-admin-key"], env)).toEqual({
      newAdminKey: true,
      demoGallery: false,
      language: "en",
      texts: { assistantName: "Sportello", greeting: "Buongiorno", suggestions: ["Orari", "Certificati"], disclaimer: null },
      textsGiven: true,
    });
    // An option wins over its variable; an empty name keeps the default.
    expect(readSeedOptions(["--greeting", "Hello", "--assistant-name", " ", "--suggestions", "", "--demo-gallery"], env)).toMatchObject({
      demoGallery: true,
      texts: { assistantName: SEED_DEFAULTS.assistantName, greeting: "Hello", suggestions: [], disclaimer: null },
    });
    expect(() => readSeedOptions(["--greting", "x"], {})).toThrow(/greting/);
  });

  it("seed: the demo widget allows local development servers only for a server on this computer", () => {
    for (const local of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787", "http://app.localhost"]) {
      expect(isLocalAddress(local), local).toBe(true);
      expect(demoOrigins(local)).toEqual([new URL(local).origin, ...SEED_DEFAULTS.devOrigins]);
    }
    for (const remote of ["https://assistant.example.org", "http://10.0.0.5:8787", "https://localhost.example.org/base"]) {
      expect(isLocalAddress(remote), remote).toBe(false);
      expect(demoOrigins(remote)).toEqual([new URL(remote).origin]);
    }
    expect(demoOrigins("https://assistant.example.org/path/")).toEqual(["https://assistant.example.org"]);
  });

  it.skipIf(!DB)("seed: a real host gets its own site only, and the texts asked for (postgres)", async () => {
    const sql = createSql(DB!, 1);
    try {
      await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
      const run = (args: string[], extra: Record<string, string>) =>
        spawnSync(process.execPath, [tsx, "src/cli/seed.ts", ...args], { cwd: server, encoding: "utf8", env: { ...env, DATABASE_URL: DB, SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", NODE_ENV: "test", ...extra } });
      const bad = run(["--greeting", "x".repeat(501)], { PUBLIC_BASE_URL: "https://assistant.example.org" });
      expect(bad.status, bad.stderr).toBe(2);
      expect(bad.stderr).toMatch(/The assistant's texts do not fit: greeting/);
      expect((await sql`SELECT count(*)::int AS n FROM tenants`)[0]!.n).toBe(0);
      // Texts are checked on the first run only: a long one left in the environment does not stop other runs.
      const keyless = run(["--new-admin-key"], { PUBLIC_BASE_URL: "https://assistant.example.org", SEED_GREETING: "x".repeat(501) });
      expect(keyless.status, keyless.stderr).toBe(1);
      expect(keyless.stderr).toContain("No tenant yet");
      expect(keyless.stderr).not.toContain("do not fit");

      const r = run(["--assistant-name", "Sportello digitale"], { PUBLIC_BASE_URL: "https://assistant.example.org", SEED_GREETING: "Buongiorno, come posso essere utile?", SEED_SUGGESTIONS: "Orari|Certificati" });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("m-ai-a is ready.");
      const [w] = await sql<{ allowed_origins: string[] }[]>`SELECT allowed_origins FROM widgets`;
      expect(w!.allowed_origins).toEqual(["https://assistant.example.org"]);
      const [a] = await sql<{ name: string; greeting: string; suggestions: string[]; disclaimer: string | null }[]>`SELECT name, greeting, suggestions, disclaimer FROM assistants`;
      expect(a).toEqual({ name: "Sportello digitale", greeting: "Buongiorno, come posso essere utile?", suggestions: ["Orari", "Certificati"], disclaimer: SEED_DEFAULTS.disclaimer });

      // Already seeded: a new key works with a long text in the environment, and texts given are reported as not applied.
      const key = run(["--new-admin-key"], { PUBLIC_BASE_URL: "https://assistant.example.org", SEED_GREETING: "x".repeat(501) });
      expect(key.status, key.stderr).toBe(0);
      expect(key.stdout).toMatch(/New admin key for tenant Default .*\n\n {2}ga_admin_\S+/);
      const again = run(["--greeting", "Hello"], { PUBLIC_BASE_URL: "https://assistant.example.org" });
      expect(again.status, again.stderr).toBe(0);
      expect(again.stdout).toContain("Already seeded.");
      expect(again.stdout).toContain("texts given were not applied: change them in the console");
      const plain = run([], { PUBLIC_BASE_URL: "https://assistant.example.org" });
      expect(plain.stdout).toContain("Already seeded.");
      expect(plain.stdout).not.toContain("not applied");
      expect((await sql<{ greeting: string }[]>`SELECT greeting FROM assistants`)[0]!.greeting).toBe("Buongiorno, come posso essere utile?");

      await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
      const local = run([], { PUBLIC_BASE_URL: "http://localhost:8787" });
      expect(local.status, local.stderr).toBe(0);
      const [lw] = await sql<{ allowed_origins: string[] }[]>`SELECT allowed_origins FROM widgets`;
      expect(lw!.allowed_origins).toEqual(["http://localhost:8787", ...SEED_DEFAULTS.devOrigins]);
      const [la] = await sql<{ name: string; greeting: string }[]>`SELECT name, greeting FROM assistants`;
      expect(la).toEqual({ name: SEED_DEFAULTS.assistantName, greeting: SEED_DEFAULTS.greeting });

      // The installation's language (1.0.43): texts from its file, and a demo widget that speaks it.
      const seeded = async () => ({
        assistant: (await sql<{ name: string; greeting: string; suggestions: string[]; disclaimer: string | null }[]>`SELECT name, greeting, suggestions, disclaimer FROM assistants`)[0],
        // The language its texts are in, so widgets in other languages show them as such.
        mainLanguage: (await sql<{ main_language: string | null }[]>`SELECT main_language FROM assistants`)[0]!.main_language,
        locale: (await sql<{ default_locale: string | null }[]>`SELECT default_locale FROM widgets`)[0]!.default_locale,
      });
      await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
      const italian = run([], { PUBLIC_BASE_URL: "https://assistant.example.org", DEFAULT_LANGUAGE: "it" });
      expect(italian.status, italian.stderr).toBe(0);
      expect(await seeded()).toEqual({ assistant: { ...LANGUAGE_FILES.it.seed, name: LANGUAGE_FILES.it.seed.assistantName, assistantName: undefined }, mainLanguage: "it", locale: "it" });
      // --lang wins over DEFAULT_LANGUAGE, and a text given still wins over the language's.
      await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
      const german = run(["--lang", "de", "--greeting", "Willkommen!"], { PUBLIC_BASE_URL: "https://assistant.example.org", DEFAULT_LANGUAGE: "it" });
      expect(german.status, german.stderr).toBe(0);
      expect(await seeded()).toMatchObject({ assistant: { name: LANGUAGE_FILES.de.seed.assistantName, greeting: "Willkommen!", suggestions: LANGUAGE_FILES.de.seed.suggestions }, mainLanguage: "de", locale: "de" });
      const wrong = run(["--lang", "xx"], { PUBLIC_BASE_URL: "https://assistant.example.org" });
      expect(wrong.status).toBe(2);
      expect(wrong.stderr).toContain("--lang must be one of en, it, zh, es, fr, de, ja, pt");
    } finally {
      await sql.end({ timeout: 5 });
    }
  }, 60_000);

  it.skipIf(!DB)("seed names itself in its hints (postgres)", async () => {
    const sql = createSql(DB!, 1);
    try {
      await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    } finally {
      await sql.end({ timeout: 5 });
    }
    const r = spawnSync(process.execPath, [tsx, "src/cli/seed.ts", "--new-admin-key"], {
      cwd: server,
      encoding: "utf8",
      env: { ...env, DATABASE_URL: DB, SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", NODE_ENV: "test" },
    });
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain("No tenant yet: run `tsx src/cli/seed.ts` without flags first.");
  });
});

describe("package scripts", () => {
  it("every tool that reads the configuration loads the checkout's .env, as `pnpm dev` does", () => {
    const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
    const tools = Object.entries(scripts).filter(([, cmd]) => /\bsrc\/(cli\/\w+|main)\.ts\b/.test(cmd));
    const reading = tools.filter(([, cmd]) => {
      const file = cmd.match(/\bsrc\/[\w/]+\.ts\b/)![0];
      // A tool with its own fixed configuration (openapi) passes it in; the others read the environment as it is.
      return /loadConfigOrExit\(\)/.test(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
    });
    expect(reading.map(([name]) => name).sort()).toEqual(["console-access", "dev", "migrate", "rotate-secrets", "seed"]);
    for (const [name, cmd] of reading) expect(cmd, name).toContain("--env-file-if-exists=../../.env");
  });
});

describe("rotate-secrets: its options", () => {
  /** Without a database or SECRET_KEY: what is tested here stops before either is read. */
  const run = (...args: string[]) => {
    const { DATABASE_URL: _db, SECRET_KEY: _key, SECRET_KEY_PREVIOUS: _previous, ...bare } = env;
    return spawnSync(process.execPath, [tsx, "src/cli/rotateSecrets.ts", ...args], { cwd: server, encoding: "utf8", env: { ...bare, NODE_ENV: "test" } });
  };

  it("shows its usage with --help, without a configuration", () => {
    for (const flag of ["--help", "-h"]) {
      const r = run(flag);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("tsx src/cli/rotateSecrets.ts --before-1.0.45");
      expect(r.stdout).toContain("--dry-run");
    }
  }, 60_000);

  it("stops on an option it does not know, before anything is read or changed", () => {
    for (const args of [["--dryrun"], ["--before-1.0.44"], ["help"], ["--dry-run", "--before"]]) {
      const r = run(...args);
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stderr).toContain("Nothing was changed.");
      expect(r.stderr).not.toContain("Invalid configuration");
    }
  }, 60_000);

  it("refuses a dry run of the move back, before anything is read", () => {
    for (const args of [["--dry-run", "--before-1.0.45"], ["--before-1.0.45", "--dry-run"]]) {
      const r = run(...args);
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stderr).toContain("--before-1.0.45 has no dry run");
      expect(r.stderr).not.toContain("Invalid configuration");
    }
  }, 60_000);
});
