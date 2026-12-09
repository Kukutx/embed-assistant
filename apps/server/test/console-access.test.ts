/**
 * The `console-access` recovery command, against Postgres (TEST_DATABASE_URL; the schema is dropped and recreated):
 * a terminal only, the e-mail typed again, a link printed once and never stored in the audit log, every run audited.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTenant } from "../src/db/store.js";
import { backgroundIdle } from "../src/lib/background.js";
import { signIns } from "../src/http/routes/signIn.js";
import { consoleAccess, type AccessIO } from "../src/ops/consoleAccess.js";
import { consoleApp, type ConsoleApp } from "./fixtures/consoleApp.js";

const DB = process.env.TEST_DATABASE_URL;
const PW = "a quiet bookshelf in the corner";

describe.skipIf(!DB)("console-access (postgres)", () => {
  let t: ConsoleApp;

  beforeAll(async () => {
    t = await consoleApp(DB!);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await backgroundIdle();
    await t.sql`DELETE FROM console_users`;
    await t.sql`DELETE FROM console_sign_in_holds`;
    await t.sql`UPDATE tenants SET local_passwords = true`;
    t.mail.sent = [];
  });

  /** Runs the command with typed answers; returns the exit code and what it printed. */
  const run = async (argv: string[], answers: string[] = [], interactive = true) => {
    const out: string[] = [];
    const io: AccessIO = {
      interactive,
      who: "ops@server-1",
      ask: async (q) => {
        out.push(q);
        return answers.shift() ?? "";
      },
      print: (l) => out.push(l),
    };
    const code = await consoleAccess(argv, io, t.s);
    await backgroundIdle();
    return { code, out };
  };
  const runs = () =>
    t.sql<{ actor_type: string; actor_name: string; target_id: string | null; changes: any }[]>`
      SELECT actor_type, actor_name, target_id, changes FROM audit_log WHERE action = 'auth.recovery-cli' ORDER BY id`;
  const secured = async (role: Parameters<ConsoleApp["user"]>[0], email?: string, tenant?: string) => {
    const u = await t.user(role, email, tenant);
    await t.sql`UPDATE console_users SET password_hash = ${await t.passwords.hash(PW)}, totp_secret_enc = 'x' WHERE id = ${u.id}`;
    return u;
  };

  it("does nothing when not run in a terminal", async () => {
    const owner = await secured("owner");
    const before = (await runs()).length;
    for (const command of ["list", "password-link", "reset-second-factor", "unlock"]) {
      const r = await run([command, "--tenant", t.tenantId, "--email", owner.email], [owner.email], false);
      expect(r.code, command).toBe(1);
      expect(r.out.join("\n"), command).toMatch(/only in a terminal/);
    }
    expect(await t.sql`SELECT 1 FROM console_password_links`).toHaveLength(0);
    expect((await t.sql<{ totp: string | null }[]>`SELECT totp_secret_enc AS totp FROM console_users WHERE id = ${owner.id}`)[0]!.totp).toBe("x");
    expect((await runs()).length).toBe(before);
  });

  it("lists the organization's people, audited as the server's command line", async () => {
    await secured("owner", "boss@acme.example");
    await t.user("viewer", "watcher@acme.example");
    const r = await run(["list", "--tenant", t.tenantId]);
    expect(r.code).toBe(0);
    const text = r.out.join("\n");
    expect(text).toMatch(/boss@acme\.example\s+owner.*password.*second factor: totp/);
    expect(text).toMatch(/watcher@acme\.example\s+viewer.*second factor: none/);
    expect((await runs()).at(-1)).toMatchObject({ actor_type: "system", actor_name: "server command line (ops@server-1)", changes: { command: "list" } });
  });

  it("prints a set-password link once, after the e-mail is typed again, and keeps it out of the audit log", async () => {
    const owner = await secured("owner");
    const wrong = await run(["password-link", "--tenant", t.tenantId, "--email", owner.email], ["someone@else.example"]);
    expect(wrong.code).toBe(1);
    expect(await t.sql`SELECT 1 FROM console_password_links`).toHaveLength(0);

    const r = await run(["password-link", "--tenant", t.tenantId, "--email", owner.email.toUpperCase()], [` ${owner.email} `]);
    expect(r.code).toBe(0);
    const urls = r.out.filter((l) => l.includes("/admin/#/set-password?token="));
    expect(urls).toHaveLength(1);
    const token = new URL(urls[0]!.replace("#/set-password", "set-password")).searchParams.get("token")!;
    const check = await t.auth("/auth/password-link/check", { token });
    expect(check.status).toBe(200);
    expect(check.body).toMatchObject({ email: owner.email, purpose: "reset" });
    const entry = (await runs()).at(-1)!;
    expect(entry).toMatchObject({ actor_type: "system", target_id: owner.id, changes: { command: "password-link", email: owner.email, purpose: "reset" } });
    expect(JSON.stringify(await t.sql`SELECT * FROM audit_log`)).not.toContain(token);
  });

  it("refuses a link while the organization's passwords are off, and for a disabled person", async () => {
    const owner = await secured("owner");
    await t.sql`UPDATE tenants SET local_passwords = false WHERE id = ${t.tenantId}`;
    expect((await run(["password-link", "--tenant", t.tenantId, "--email", owner.email], [owner.email])).code).toBe(1);
    await t.sql`UPDATE tenants SET local_passwords = true WHERE id = ${t.tenantId}`;
    await t.sql`UPDATE console_users SET disabled = true WHERE id = ${owner.id}`;
    expect((await run(["password-link", "--tenant", t.tenantId, "--email", owner.email], [owner.email])).code).toBe(1);
    expect(await t.sql`SELECT 1 FROM console_password_links`).toHaveLength(0);
  });

  it("resets a second factor: factors removed, sessions ended, the person told, audited", async () => {
    const owner = await secured("owner");
    const r = await run(["reset-second-factor", "--tenant", t.tenantId, "--email", owner.email], [owner.email]);
    expect(r.code).toBe(0);
    expect((await t.sql<{ totp: string | null }[]>`SELECT totp_secret_enc AS totp FROM console_users WHERE id = ${owner.id}`)[0]!.totp).toBeNull();
    expect(await t.sql`SELECT 1 FROM console_sessions WHERE user_id = ${owner.id}`).toHaveLength(0);
    expect(t.mail.to(owner.email).map((m) => m.text).join("\n")).toMatch(/command line/);
    expect((await runs()).at(-1)).toMatchObject({ target_id: owner.id, changes: { command: "reset-second-factor", email: owner.email } });
  });

  it("unlocks an e-mail, also one shared with another organization", async () => {
    const other = await createTenant(t.sql, "Other org");
    const owner = await secured("owner", "shared-cli@acme.example");
    await secured("editor", "shared-cli@acme.example", other);
    const subject = signIns(t.s).subject(owner.email);
    await t.sql`INSERT INTO console_sign_in_holds (subject, address, failures, held_until) VALUES (${subject}, 'a', 11, now() + interval '1 hour'), (${subject}, '*', 120, NULL)`;
    const r = await run(["unlock", "--tenant", t.tenantId, "--email", owner.email], [owner.email]);
    expect(r.code).toBe(0);
    expect(await t.sql`SELECT 1 FROM console_sign_in_holds WHERE subject = ${subject}`).toHaveLength(0);
    expect((await runs()).at(-1)).toMatchObject({ target_id: owner.id, changes: { command: "unlock", email: owner.email } });
  });

  it("acts only on the named organization's account of a shared e-mail", async () => {
    const other = await createTenant(t.sql, "Other org (shared)");
    const here = await secured("owner", "both@acme.example");
    const there = await secured("owner", "both@acme.example", other);
    const factors = async () =>
      Object.fromEntries((await t.sql<{ id: string; totp: string | null }[]>`SELECT id, totp_secret_enc AS totp FROM console_users WHERE id IN (${here.id}, ${there.id})`).map((r) => [r.id, r.totp]));
    // Each way round: whichever organization sorts first, only the named one changes.
    expect((await run(["reset-second-factor", "--tenant", t.tenantId, "--email", here.email], [here.email])).code).toBe(0);
    expect(await factors()).toEqual({ [here.id]: null, [there.id]: "x" });
    await t.sql`UPDATE console_users SET totp_secret_enc = 'x' WHERE id = ${here.id}`;
    expect((await run(["reset-second-factor", "--tenant", other, "--email", there.email], [there.email])).code).toBe(0);
    expect(await factors()).toEqual({ [here.id]: "x", [there.id]: null });
  });

  it("turns passwords back on, after the organization id is typed again, as a way back in", async () => {
    const owner = await secured("owner");
    await t.sql`UPDATE tenants SET local_passwords = false WHERE id = ${t.tenantId}`;
    expect((await run(["passwords-on", "--tenant", t.tenantId], ["ten_other"])).code).toBe(1);
    expect((await t.sql<{ on: boolean }[]>`SELECT local_passwords AS on FROM tenants WHERE id = ${t.tenantId}`)[0]!.on).toBe(false);
    const r = await run(["passwords-on", "--tenant", t.tenantId], [t.tenantId]);
    expect(r.code).toBe(0);
    expect((await t.sql<{ on: boolean }[]>`SELECT local_passwords AS on FROM tenants WHERE id = ${t.tenantId}`)[0]!.on).toBe(true);
    // Without --keep-passwords, old passwords are cleared: the owner then gets a link.
    expect((await t.sql<{ hash: string | null }[]>`SELECT password_hash AS hash FROM console_users WHERE id = ${owner.id}`)[0]!.hash).toBeNull();
    expect((await runs()).at(-1)).toMatchObject({ changes: { command: "passwords-on", keepPasswords: false, changed: true } });
    expect((await run(["password-link", "--tenant", t.tenantId, "--email", owner.email], [owner.email])).code).toBe(0);
  });

  it("audits refused runs too", async () => {
    const owner = await secured("owner");
    await run(["unlock", "--tenant", t.tenantId, "--email", owner.email], ["typo@acme.example"]);
    await run(["unlock", "--tenant", t.tenantId, "--email", "nobody@acme.example"], []);
    expect((await runs()).slice(-2).map((r) => r.changes.refused)).toEqual(["not_confirmed", "unknown_person"]);
  });

  it("explains its use and refuses unknown organizations and people", async () => {
    expect((await run([])).out[0]).toBe("Usage:");
    expect((await run(["drop-everything", "--tenant", t.tenantId])).code).toBe(1);
    expect((await run(["list", "--tenant", "ten_missing"])).code).toBe(1);
    expect((await run(["unlock", "--tenant", t.tenantId, "--email", "nobody@acme.example"], ["nobody@acme.example"])).code).toBe(1);
    expect((await run(["unlock", "--tenant", t.tenantId])).code).toBe(1);
  });
});
