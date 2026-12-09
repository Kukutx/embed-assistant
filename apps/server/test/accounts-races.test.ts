/**
 * Console accounts across organizations and at the same moment, against Postgres (TEST_DATABASE_URL; the schema is
 * dropped and recreated): an account with the same e-mail elsewhere neither adds to nor clears a person's count of
 * wrong codes; Unlock answers alike; a promotion and a link use, a reset and a code sign-in, run one after the other.
 */
import { Secret, TOTP } from "otpauth";
import type { TransactionSql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLoginCode, createSession, createUser, redeemLoginCode, updateUser } from "../src/auth/console.js";
import { issueLink } from "../src/auth/links.js";
import { ownerSignedIn } from "../src/auth/localPasswords.js";
import { PasswordHasher } from "../src/auth/password.js";
import { newTotpSecret } from "../src/auth/totp.js";
import { createTenant } from "../src/db/store.js";
import { moveSecretsSalt, rotateSecrets } from "../src/ops/rotateSecrets.js";
import { backgroundIdle } from "../src/lib/background.js";
import { encrypt, sha256 } from "../src/lib/crypto.js";
import { consoleApp, lockWaiters, type ConsoleApp } from "./fixtures/consoleApp.js";

const DB = process.env.TEST_DATABASE_URL;
const PW = "a quiet bookshelf in the corner";
const PW_V = "victim passphrase on the far hill";
const PW_A = "attacker passphrase in the bay";

const totp = (secret: string) => new TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: Secret.fromBase32(secret) });
const codeOf = (secret: string) => totp(secret).generate();
/** A 6-digit code that matches none of the steps accepted now. */
const wrongOf = (secret: string) => {
  const ok = new Set([-30_000, 0, 30_000].map((d) => totp(secret).generate({ timestamp: Date.now() + d })));
  for (let i = 0; ; i++) {
    const c = String((123456 + i * 7919) % 1_000_000).padStart(6, "0");
    if (!ok.has(c)) return c;
  }
};

describe.skipIf(!DB)("console accounts across organizations and at the same moment (postgres)", () => {
  let t: ConsoleApp;
  let n = 0;
  const ip = () => {
    n++;
    return `10.77.${Math.floor(n / 250)}.${(n % 250) + 1}`;
  };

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
    await t.sql`DELETE FROM sso_configs`;
    await t.sql`UPDATE tenants SET local_passwords = true`;
    t.mail.sent = [];
  });

  const account = async (tenant: string, email: string, role: "owner" | "admin" | "editor", pw: string) => {
    const u = await createUser(t.sql, tenant, { email, name: null, role });
    const secret = newTotpSecret();
    await t.sql`UPDATE console_users SET password_hash = ${await t.passwords.hash(pw)}, totp_secret_enc = ${encrypt(t.s.secretsKey, secret)} WHERE id = ${u!.id}`;
    return { id: u!.id, secret };
  };
  const pendingFor = async (email: string, pw: string, tenant?: string) => {
    const r = await t.auth("/auth/password", { email, password: pw, ...(tenant ? { tenant } : {}) }, { ip: ip() });
    await backgroundIdle();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.next).toBe("second-factor");
    return r.body.pending as string;
  };
  const code = async (pending: string, c: string) => {
    const r = await t.auth("/auth/second-factor", { pending, code: c }, { ip: ip() });
    await backgroundIdle();
    return r;
  };
  /** Holds the person's row until release(), from a connection of its own. */
  const holdRow = async (table: "console_users" | "console_passkeys", column: "id" | "user_id", id: string) => {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const done = t.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM ${tx(table)} WHERE ${tx(column)} = ${id} FOR UPDATE`;
      locked();
      await released;
    });
    await isLocked;
    return { release, done };
  };
  const inviteToken = async (by: string, id: string) => {
    const r = await t.call(by, "POST", `/users/${id}/password-link`, { purpose: "invite", send: false });
    expect(r.status).toBe(200);
    return new URL(r.body.url.replace("#/set-password", "set-password")).searchParams.get("token")!;
  };

  it("does not let wrong codes on an account of the same e-mail elsewhere hold a person's code step", async () => {
    const other = await createTenant(t.sql, "Other org");
    const email = "shared.person@example.org";
    const victim = await account(t.tenantId, email, "owner", PW_V);
    const mine = await account(other, email, "owner", PW_A);
    let last: { status: number } | null = null;
    for (let p = 0; p < 6 && last?.status !== 429; p++) {
      const pending = await pendingFor(email, PW_A, other);
      for (let i = 0; i < 5; i++) {
        last = await code(pending, wrongOf(mine.secret));
        if (last.status !== 401) break;
      }
    }
    expect(last!.status).toBe(429);
    const done = await code(await pendingFor(email, PW_V, t.tenantId), codeOf(victim.secret));
    expect(done.status, JSON.stringify(done.body)).toBe(200);
  });

  it("keeps counting a person's wrong codes when an account of the same e-mail elsewhere signs in", async () => {
    const other = await createTenant(t.sql, "Other org B");
    const email = "shared.two@example.org";
    const victim = await account(t.tenantId, email, "owner", PW_V);
    const mine = await account(other, email, "owner", PW_A);
    let wrong = 0;
    for (let p = 0; p < 4 && wrong < 19; p++) {
      const pending = await pendingFor(email, PW_V, t.tenantId);
      for (let i = 0; i < 5 && wrong < 19; i++) {
        // 401, or 410 for the fifth, which ends that sign-in.
        expect([401, 410]).toContain((await code(pending, wrongOf(victim.secret))).status);
        wrong++;
      }
    }
    expect((await code(await pendingFor(email, PW_A, other), codeOf(mine.secret))).status).toBe(200);
    const pending = await pendingFor(email, PW_V, t.tenantId);
    expect((await code(pending, wrongOf(victim.secret))).status).toBe(401);
    // The 21st: the person's code step waits.
    expect((await code(pending, wrongOf(victim.secret))).status).toBe(429);
  });

  it("answers Unlock alike whether or not the e-mail has an account in another organization", async () => {
    const other = await createTenant(t.sql, "Other org C");
    await createUser(t.sql, other, { email: "someone@elsewhere.example", name: null, role: "viewer" });
    const admin = await t.user("admin");
    const probe = async (email: string) => {
      const u = (await t.call(admin.token, "POST", "/users", { email, role: "viewer" })).body;
      const r = await t.call(admin.token, "POST", `/users/${u.id}/unlock`);
      return [r.status, r.body];
    };
    expect(await probe("someone@elsewhere.example")).toEqual(await probe("nobody@elsewhere.example"));
  });

  it("clears an admin-set password at a promotion that comes while the link is being used", async () => {
    const admin = await t.user("admin");
    const owner = await t.user("owner");
    const viewer = await t.user("viewer");
    const token = await inviteToken(admin.token, viewer.id);
    const hold = await holdRow("console_users", "id", viewer.id);
    const use = t.auth("/auth/password-link", { token, password: PW }, { ip: ip() });
    await lockWaiters(t.sql, 1);
    const promote = t.call(owner.token, "PATCH", `/users/${viewer.id}`, { role: "owner" });
    await lockWaiters(t.sql, 2);
    hold.release();
    await hold.done;
    const [u, p] = await Promise.all([use, promote]);
    expect([u.status, p.status]).toEqual([200, 200]);
    const [row] = await t.sql<{ role: string; has: boolean }[]>`SELECT role, password_hash IS NOT NULL AS has FROM console_users WHERE id = ${viewer.id}`;
    expect(row).toEqual({ role: "owner", has: false });
    expect((await t.auth("/auth/password", { email: viewer.email, password: PW }, { ip: ip() })).status).toBe(401);
  });

  it("ends the link when the promotion comes first, without a deadlock", async () => {
    const admin = await t.user("admin");
    const owner = await t.user("owner");
    const viewer = await t.user("viewer");
    const token = await inviteToken(admin.token, viewer.id);
    const hold = await holdRow("console_users", "id", viewer.id);
    const promote = t.call(owner.token, "PATCH", `/users/${viewer.id}`, { role: "admin" });
    await lockWaiters(t.sql, 1);
    const use = t.auth("/auth/password-link", { token, password: PW }, { ip: ip() });
    await lockWaiters(t.sql, 2);
    hold.release();
    await hold.done;
    const [u, p] = await Promise.all([use, promote]);
    expect([u.status, p.status]).toEqual([410, 200]);
  });

  it("lets a person sign in while a change of that person waits to end", async () => {
    const viewer = await t.user("viewer");
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let changed!: () => void;
    const changing = new Promise<void>((r) => (changed = r));
    // An admin's change of the person, held open before it ends.
    const change = t.sql.begin(async (tx) => {
      await updateUser(tx, t.tenantId, viewer.id, { name: "Renamed" });
      changed();
      await released;
    });
    let signIn: Promise<unknown> | undefined;
    try {
      await Promise.race([changing, change]);
      // The new session refers to the person's row, which the change holds (the id, its key, never changes).
      signIn = createSession(t.sql, viewer.id, 1, { ip: null, userAgent: null }, "password", "totp");
      const waited = await Promise.race([signIn.then(() => false), new Promise<boolean>((ok) => setTimeout(() => ok(true), 2000))]);
      expect(waited, "the sign-in waits for the change to end").toBe(false);
    } finally {
      // Also when it waited: the change ends, and both are over before the test is.
      release();
      await Promise.allSettled([change, signIn]);
    }
    await change;
  });

  it("opens no session with a password that a promotion cleared while the sign-in was finishing", async () => {
    const admin = await t.user("admin");
    const viewer = await t.user("viewer");
    // A password set through an admin's link: a promotion to admin clears it (updateUser).
    expect((await t.auth("/auth/password-link", { token: await inviteToken(admin.token, viewer.id), password: PW }, { ip: ip() })).body.next).toBe("done");
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let changed!: () => void;
    const changing = new Promise<void>((r) => (changed = r));
    // An owner's promotion of the person, held open before it commits.
    const promote = t.sql.begin(async (tx) => {
      await updateUser(tx, t.tenantId, viewer.id, { role: "admin" });
      changed();
      await released;
    });
    let signIn: ReturnType<typeof t.auth> | undefined;
    try {
      await Promise.race([changing, promote]);
      // The sign-in reads the account and checks the password while the promotion is not committed yet.
      signIn = t.auth("/auth/password", { email: viewer.email, password: PW }, { ip: ip() });
      await lockWaiters(t.sql, 1);
    } finally {
      release();
      await Promise.allSettled([promote, signIn]);
    }
    const r = await signIn!;
    // The answer only by its step or reason: a body that opened a session holds its token.
    expect(r.status, r.body?.next ?? r.body?.error?.details?.reason).toBe(401);
    expect(r.body.error.details.reason).toBe("sign_in_failed");
    const [u] = await t.sql<{ role: string; cleared: boolean; sessions: number }[]>`
      SELECT role, password_hash IS NULL AS cleared, (SELECT count(*)::int FROM console_sessions s WHERE s.user_id = u.id) AS sessions
      FROM console_users u WHERE id = ${viewer.id}`;
    expect(u).toEqual({ role: "admin", cleared: true, sessions: 0 });
  });

  it("opens no session with a password that was replaced while the sign-in was finishing", async () => {
    const admin = await t.user("admin");
    const viewer = await t.user("viewer");
    const other = await t.user("viewer");
    for (const [id, password] of [[viewer.id, PW], [other.id, PW_A]] as const) {
      expect((await t.auth("/auth/password-link", { token: await inviteToken(admin.token, id), password }, { ip: ip() })).body.next).toBe("done");
    }
    const sessions = async () =>
      (await t.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM console_sessions WHERE user_id = ${viewer.id}`)[0]!.n;
    const before = await sessions();
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let changed!: () => void;
    const changing = new Promise<void>((r) => (changed = r));
    // A new password for the person (another valid one, as a reset link stores it), held open before it commits.
    const replace = t.sql.begin(async (tx) => {
      await tx`UPDATE console_users SET password_hash = (SELECT password_hash FROM console_users WHERE id = ${other.id}) WHERE id = ${viewer.id}`;
      changed();
      await released;
    });
    let signIn: ReturnType<typeof t.auth> | undefined;
    try {
      await Promise.race([changing, replace]);
      // The sign-in checks the old password while the new one is not committed yet.
      signIn = t.auth("/auth/password", { email: viewer.email, password: PW }, { ip: ip() });
      await lockWaiters(t.sql, 1);
    } finally {
      release();
      await Promise.allSettled([replace, signIn]);
    }
    const r = await signIn!;
    expect(r.status, r.body?.next ?? r.body?.error?.details?.reason).toBe(401);
    expect(r.body.error.details.reason).toBe("sign_in_failed");
    expect(await sessions()).toBe(before);
  });

  /** A person with this password, stored by `hasher` (today's parameters by default). */
  const withPassword = async (id: string, password: string, hasher: PasswordHasher = t.passwords) => {
    await t.sql`UPDATE console_users SET password_hash = ${await hasher.hash(password)} WHERE id = ${id}`;
  };
  const sessionsOf = async (id: string) => (await t.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM console_sessions WHERE user_id = ${id}`)[0]!.n;
  /** Starts `request` while `change` holds the person's row uncommitted; the change commits once a statement waits for it. */
  const whileHeld = async <T>(change: (tx: TransactionSql<{}>) => Promise<unknown>, request: () => Promise<T>): Promise<T> => {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let changed!: () => void;
    const changing = new Promise<void>((r) => (changed = r));
    const held = t.sql.begin(async (tx) => {
      await change(tx);
      changed();
      await released;
    });
    let started: Promise<T> | undefined;
    try {
      await Promise.race([changing, held]);
      started = request();
      await lockWaiters(t.sql, 1);
    } finally {
      release();
      await Promise.allSettled([held, started]);
    }
    return started!;
  };
  /** A password sign-in that checks the password while `change` holds the person's row uncommitted; then it commits. */
  const signInDuring = (change: (tx: TransactionSql<{}>) => Promise<unknown>, email: string, password: string) =>
    whileHeld(change, () => t.auth("/auth/password", { email, password }, { ip: ip() }));

  it("opens no session for a person disabled while the sign-in was finishing", async () => {
    const viewer = await t.user("viewer");
    await withPassword(viewer.id, PW);
    // Disabling keeps the password and ends the person's sessions (updateUser).
    const r = await signInDuring((tx) => updateUser(tx, t.tenantId, viewer.id, { disabled: true }), viewer.email, PW);
    expect(r.status, r.body?.next ?? r.body?.error?.details?.reason).toBe(401);
    expect(r.body.error.details.reason).toBe("sign_in_failed");
    const [u] = await t.sql<{ disabled: boolean; kept: boolean }[]>`SELECT disabled, password_hash IS NOT NULL AS kept FROM console_users WHERE id = ${viewer.id}`;
    expect(u).toEqual({ disabled: true, kept: true });
    expect(await sessionsOf(viewer.id)).toBe(0);
  });

  it("keeps a new password set while a sign-in stores the old one under today's parameters", async () => {
    const viewer = await t.user("viewer");
    const older = new PasswordHasher({ params: { ...t.passwords.params, passes: t.passwords.params.passes + 1 } });
    try {
      await withPassword(viewer.id, PW, older);
    } finally {
      await older.close();
    }
    const fresh = await t.passwords.hash(PW_A);
    // The sign-in's rehash waits for the new password; it must not write the old one back over it.
    const r = await signInDuring((tx) => tx`UPDATE console_users SET password_hash = ${fresh} WHERE id = ${viewer.id}`, viewer.email, PW);
    expect(r.status, r.body?.next ?? r.body?.error?.details?.reason).toBe(401);
    expect(r.body.error.details.reason).toBe("sign_in_failed");
    const [u] = await t.sql<{ password_hash: string }[]>`SELECT password_hash FROM console_users WHERE id = ${viewer.id}`;
    expect(u!.password_hash === fresh, "the new password was replaced").toBe(true);
  });

  it("finishes no code sign-in for a person disabled while the code was being checked", async () => {
    const email = "disabled.race@acme.example";
    const v = await account(t.tenantId, email, "editor", PW_V);
    const pending = await pendingFor(email, PW_V);
    // Disabling ends the sessions but not the waiting sign-in: the code step must see the account as it is now.
    const r = await whileHeld((tx) => updateUser(tx, t.tenantId, v.id, { disabled: true }), () => code(pending, codeOf(v.secret)));
    expect(r.status, r.body?.next ?? r.body?.error?.details?.reason).toBe(410);
    expect(r.body.error.details.reason).toBe("pending_expired");
    expect(await sessionsOf(v.id)).toBe(0);
  });

  it("keeps a password that a reset stored while the person was changing theirs", async () => {
    const u = await t.user("editor");
    await withPassword(u.id, PW);
    const reset = await t.passwords.hash(PW_A);
    const r = await whileHeld(
      (tx) => tx`UPDATE console_users SET password_hash = ${reset} WHERE id = ${u.id}`,
      () => t.call(u.token, "PUT", "/me/password", { current: PW, password: "seven green bottles on the wall" }),
    );
    expect(r.status, r.body?.error?.details?.reason).toBe(409);
    expect(r.body.error.details.reason).toBe("password_changed");
    const [row] = await t.sql<{ password_hash: string }[]>`SELECT password_hash FROM console_users WHERE id = ${u.id}`;
    expect(row!.password_hash === reset, "the reset password was replaced").toBe(true);
  });

  it("keeps the last factor of an editor promoted to admin while removing it", async () => {
    const email = "promoted.race@acme.example";
    const v = await account(t.tenantId, email, "editor", PW_V);
    const { token } = await createSession(t.sql, v.id, 1, { ip: null, userAgent: null }, "password", "totp");
    const r = await whileHeld((tx) => updateUser(tx, t.tenantId, v.id, { role: "admin" }), () => t.call(token, "DELETE", "/me/totp", { current: PW_V }));
    expect(r.status, r.body?.error?.details?.reason).toBe(409);
    expect(r.body.error.details.reason).toBe("second_factor_required");
    const [row] = await t.sql<{ role: string; totp: boolean }[]>`SELECT role, totp_secret_enc IS NOT NULL AS totp FROM console_users WHERE id = ${v.id}`;
    expect(row).toEqual({ role: "admin", totp: true });
  });

  it("ends a setup in another tab once the first factor is in", async () => {
    const admin = await t.user("admin");
    await withPassword(admin.id, PW);
    const step = await t.auth("/auth/password", { email: admin.email, password: PW }, { ip: ip() });
    expect(step.body.next).toBe("setup");
    const setup = (await t.auth("/auth/setup/totp", { pending: step.body.pending }, { ip: ip() })).body;
    // Another tab's authenticator is confirmed first; this tab's code must not replace it and its recovery codes.
    const first = encrypt(t.s.secretsKey, newTotpSecret());
    const r = await whileHeld(
      (tx) => tx`UPDATE console_users SET totp_secret_enc = ${first}, totp_confirmed_at = now() WHERE id = ${admin.id}`,
      () => t.auth("/auth/setup/totp/confirm", { pending: step.body.pending, code: codeOf(setup.secret) }, { ip: ip() }),
    );
    expect(r.status, r.body?.next ?? r.body?.error?.details?.reason).toBe(410);
    expect(r.body.error.details.reason).toBe("factor_added");
    const [row] = await t.sql<{ kept: boolean; codes: number }[]>`
      SELECT totp_secret_enc = ${first} AS kept, (SELECT count(*)::int FROM console_recovery_codes c WHERE c.user_id = u.id) AS codes
      FROM console_users u WHERE id = ${admin.id}`;
    expect(row).toEqual({ kept: true, codes: 0 });
  });

  it("ends the other setup sign-ins when an authenticator app is set up", async () => {
    const admin = await t.user("admin");
    await withPassword(admin.id, PW);
    const [a, b] = [await t.auth("/auth/password", { email: admin.email, password: PW }, { ip: ip() }), await t.auth("/auth/password", { email: admin.email, password: PW }, { ip: ip() })];
    expect([a.body.next, b.body.next]).toEqual(["setup", "setup"]);
    const setup = (await t.auth("/auth/setup/totp", { pending: a.body.pending }, { ip: ip() })).body;
    expect((await t.auth("/auth/setup/totp/confirm", { pending: a.body.pending, code: codeOf(setup.secret) }, { ip: ip() })).status).toBe(200);
    const [left] = await t.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM console_pending_sign_ins WHERE user_id = ${admin.id} AND purpose = 'setup'`;
    expect(left!.n).toBe(0);
  });

  it("tells a setup ended by a factor set up in another tab from one that expired", async () => {
    const admin = await t.user("admin");
    await withPassword(admin.id, PW);
    const start = async () => {
      const r = await t.auth("/auth/password", { email: admin.email, password: PW }, { ip: ip() });
      expect(r.body.next).toBe("setup");
      return r.body.pending as string;
    };
    const ended = (r: { status: number; body: any }) => [r.status, r.body?.error?.details?.reason];
    // Expired: said as such.
    const late = await start();
    await t.sql`UPDATE console_pending_sign_ins SET expires_at = now() - interval '1 second' WHERE token_hash = ${sha256(late)}`;
    expect(ended(await t.auth("/auth/setup/totp", { pending: late }, { ip: ip() }))).toEqual([410, "pending_expired"]);
    // Another tab sets up the authenticator app first: every step of this one says why it ended.
    const [a, b] = [await start(), await start()];
    const setupB = (await t.auth("/auth/setup/totp", { pending: b }, { ip: ip() })).body;
    const setupA = (await t.auth("/auth/setup/totp", { pending: a }, { ip: ip() })).body;
    expect((await t.auth("/auth/setup/totp/confirm", { pending: a, code: codeOf(setupA.secret) }, { ip: ip() })).status).toBe(200);
    expect(ended(await t.auth("/auth/setup/totp/confirm", { pending: b, code: codeOf(setupB.secret) }, { ip: ip() }))).toEqual([410, "factor_added"]);
    expect(ended(await t.auth("/auth/setup/totp", { pending: b }, { ip: ip() }))).toEqual([410, "factor_added"]);
    expect(ended(await t.auth("/auth/setup/passkey/options", { pending: b }, { ip: ip() }))).toEqual([410, "factor_added"]);
    expect(ended(await t.auth("/auth/setup/postpone", { pending: b }, { ip: ip() }))).toEqual([410, "factor_added"]);
    // Its token says nothing on the code step, and nothing once it would have expired.
    expect(ended(await t.auth("/auth/second-factor", { pending: b, code: "000000" }, { ip: ip() }))).toEqual([410, "pending_expired"]);
    await t.sql`UPDATE console_ended_sign_ins SET expires_at = now() - interval '1 second' WHERE token_hash = ${sha256(b)}`;
    expect(ended(await t.auth("/auth/setup/totp", { pending: b }, { ip: ip() }))).toEqual([410, "pending_expired"]);
  });

  it("tells a setup that a factor was added in My account meanwhile", async () => {
    const owner = await t.user("owner");
    const admin = await t.user("editor");
    await withPassword(admin.id, PW);
    // Promoted with 7 days to set one up: the setup can be postponed, and the person signed in meanwhile.
    expect((await t.call(owner.token, "PATCH", `/users/${admin.id}`, { role: "admin" })).status).toBe(200);
    const first = await t.auth("/auth/password", { email: admin.email, password: PW }, { ip: ip() });
    expect(first.body).toMatchObject({ next: "setup", postponable: true });
    const session = (await t.auth("/auth/setup/postpone", { pending: first.body.pending }, { ip: ip() })).body.token as string;
    const other = await t.auth("/auth/password", { email: admin.email, password: PW }, { ip: ip() });
    const s = (await t.call(session, "POST", "/me/totp", { current: PW })).body;
    expect((await t.call(session, "POST", "/me/totp/confirm", { code: codeOf(s.secret) })).status).toBe(200);
    const r = await t.auth("/auth/setup/totp", { pending: other.body.pending }, { ip: ip() });
    expect([r.status, r.body?.error?.details?.reason]).toEqual([410, "factor_added"]);
  });

  it("asks for the second factor a person set up while the sign-in was finishing", async () => {
    const viewer = await t.user("viewer");
    await withPassword(viewer.id, PW);
    const before = await sessionsOf(viewer.id);
    // An authenticator app confirmed from another tab: the sign-in that checked the password must now ask for its code.
    const secret = encrypt(t.s.secretsKey, newTotpSecret());
    const r = await signInDuring((tx) => tx`UPDATE console_users SET totp_secret_enc = ${secret} WHERE id = ${viewer.id}`, viewer.email, PW);
    expect(r.status, r.body?.next ?? r.body?.error?.details?.reason).toBe(200);
    expect(r.body.next).toBe("second-factor");
    expect(r.body.methods).toContain("totp");
    expect(await sessionsOf(viewer.id)).toBe(before);
  });

  it("runs an owner's second-factor reset and the person's code sign-in one after the other, without a deadlock", async () => {
    const owner = await t.user("owner");
    const email = "reset.race@acme.example";
    const v = await account(t.tenantId, email, "admin", PW_V);
    await t.sql`INSERT INTO console_passkeys (id, user_id, credential_id, public_key, rp_id, name) VALUES ('psk_race1', ${v.id}, 'cred-race-1', '\\x00', 'console.example.com', 'k')`;
    const pending = await pendingFor(email, PW_V);
    const hold = await holdRow("console_passkeys", "user_id", v.id);
    const reset = t.call(owner.token, "DELETE", `/users/${v.id}/second-factors`);
    await lockWaiters(t.sql, 1);
    const signIn = t.auth("/auth/second-factor", { pending, code: codeOf(v.secret) }, { ip: ip() });
    await lockWaiters(t.sql, 2);
    hold.release();
    await hold.done;
    const [r, s] = await Promise.all([reset, signIn]);
    expect(r.status).toBe(204);
    expect(s.status).toBe(410);
  });

  it("shows held sign-ins alike whether or not the e-mail has an account in another organization", async () => {
    const other = await createTenant(t.sql, "Other org I");
    await createUser(t.sql, other, { email: "elsewhere@probe.example", name: null, role: "viewer" });
    const admin = await t.user("admin");
    const probe = async (email: string) => {
      const u = (await t.call(admin.token, "POST", "/users", { email, role: "viewer" })).body;
      const a = ip();
      for (let i = 0; i < 11; i++) await t.auth("/auth/password", { email, password: "wrong wrong wrong wrong" }, { ip: a });
      await backgroundIdle();
      return (await t.call(admin.token, "GET", "/users")).body.find((x: { id: string }) => x.id === u.id).signInHeld;
    };
    expect(await probe("elsewhere@probe.example")).toBe(await probe("nowhere@probe.example"));
  });

  it("does not let a sign-in of an account of the same e-mail elsewhere reset the held attempts from that address", async () => {
    const other = await createTenant(t.sql, "Other org K");
    const email = "shared.k@example.org";
    const victim = await account(t.tenantId, email, "editor", PW_V);
    await account(other, email, "editor", PW_A);
    await t.sql`UPDATE console_users SET totp_secret_enc = NULL WHERE email = ${email}`;
    const a = ip();
    for (let i = 0; i < 9; i++) await t.auth("/auth/password", { email, password: `guess number ${i} for the victim`, tenant: t.tenantId }, { ip: a });
    expect((await t.auth("/auth/password", { email, password: PW_A, tenant: other }, { ip: a })).body.next).toBe("done");
    // The 11th attempt from this address for the e-mail starts the hold, the attacker's sign-in notwithstanding.
    expect((await t.auth("/auth/password", { email, password: "one more guess for the victim", tenant: t.tenantId }, { ip: a })).status).toBe(401);
    const before = t.passwords.count;
    const held = await t.auth("/auth/password", { email, password: PW_V, tenant: t.tenantId }, { ip: a });
    expect(held.status).toBe(401);
    void before;
    void victim;
  });

  it("runs a password change in My account and the person's code sign-in one after the other, without a deadlock", async () => {
    const email = "change.race@acme.example";
    const v = await account(t.tenantId, email, "editor", PW_V);
    const current = (await redeemLoginCode(t.sql, await createLoginCode(t.sql, v.id), 1, { ip: null, userAgent: null }))!.token;
    const other = await createSession(t.sql, v.id, 1, { ip: null, userAgent: null }, "password", "totp");
    const pending = await pendingFor(email, PW_V);
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // Another request on the person's other session holds that row for a moment.
    const hold = t.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM console_sessions WHERE user_id = ${v.id} AND token_hash = ${sha256(other.token)} FOR UPDATE`;
      locked();
      await released;
    });
    await isLocked;
    const change = t.call(current, "PUT", "/me/password", { current: PW_V, password: "a brand new passphrase for the evening tide" });
    let signIn: ReturnType<typeof t.auth> | null = null;
    try {
      await lockWaiters(t.sql, 1);
      signIn = t.auth("/auth/second-factor", { pending, code: codeOf(v.secret) }, { ip: ip() });
      await lockWaiters(t.sql, 2);
    } finally {
      release();
      await hold;
    }
    const [c, s] = await Promise.all([change, signIn!]);
    expect(c.status).toBe(204);
    // The change ends the waiting sign-in.
    expect(s.status).toBe(410);
  });

  /** Single sign-on ready to be the only way in (an enabled owner linked to it): passwords may be turned off. Returns that owner. */
  const ssoReadyOwner = async () => {
    const issuer = "https://idp.example.org";
    await t.sql`INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id, owner_signed_in_at) VALUES (${t.tenantId}, true, ${issuer}, 'c', now())`;
    const owner = await t.user("owner");
    await t.sql`UPDATE console_users SET oidc_issuer = ${issuer}, oidc_subject = ${`sub-${owner.id}`} WHERE id = ${owner.id}`;
    return owner;
  };

  it("runs a password change and passwords turned off one after the other, without a deadlock", async () => {
    const owner = await ssoReadyOwner();
    const email = "change.off@acme.example";
    const v = await account(t.tenantId, email, "editor", PW_V);
    const current = (await redeemLoginCode(t.sql, await createLoginCode(t.sql, v.id), 1, { ip: null, userAgent: null }))!.token;
    const other = await createSession(t.sql, v.id, 1, { ip: null, userAgent: null }, "password", "totp");
    await pendingFor(email, PW_V);
    // Another request on the person's password session holds that row for a moment: the password change (the person's
    // row, then their sessions, then their waiting sign-ins) and turning passwords off (the organization's waiting
    // sign-ins and password sessions) both wait for it.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const hold = t.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM console_sessions WHERE token_hash = ${sha256(other.token)} FOR UPDATE`;
      locked();
      await released;
    });
    await isLocked;
    const change = t.call(current, "PUT", "/me/password", { current: PW_V, password: "a brand new passphrase for the evening tide" });
    let off: ReturnType<typeof t.call> | null = null;
    try {
      await lockWaiters(t.sql, 1);
      off = t.call(owner.token, "PATCH", "/settings", { localPasswords: false });
      await lockWaiters(t.sql, 2);
    } finally {
      release();
      await hold;
    }
    const [c, o] = await Promise.all([change, off!]);
    expect([c.status, o.status], JSON.stringify([c.body?.error, o.body?.error])).toEqual([204, 200]);
    const [left] = await t.sql<{ sessions: number; pending: number; on: boolean }[]>`
      SELECT (SELECT count(*)::int FROM console_sessions WHERE user_id = ${v.id} AND method = 'password') AS sessions,
        (SELECT count(*)::int FROM console_pending_sign_ins WHERE user_id = ${v.id}) AS pending,
        (SELECT local_passwords FROM tenants WHERE id = ${t.tenantId}) AS on`;
    expect(left).toEqual({ sessions: 0, pending: 0, on: false });
  });

  it("keeps no session of a password sign-in finishing while passwords go off and on again", async () => {
    const owner = await ssoReadyOwner();
    const viewer = await t.user("viewer");
    await withPassword(viewer.id, PW);
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let opened!: () => void;
    const isOpened = new Promise<void>((r) => (opened = r));
    let token = "";
    // The end of a password sign-in: the person's row, the account checked under it, then the session, held before it commits.
    const signIn = t.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM console_users WHERE id = ${viewer.id} FOR NO KEY UPDATE`;
      token = (await createSession(tx, viewer.id, 1, { ip: null, userAgent: null }, "password", null)).token;
      opened();
      await released;
    });
    await isOpened;
    const off = t.call(owner.token, "PATCH", "/settings", { localPasswords: false });
    // Turning passwords off waits for the sign-in to end: what it opened is then ended with the rest.
    const waited = await Promise.race([off.then(() => false), lockWaiters(t.sql, 1).then(() => true, () => false)]);
    release();
    await signIn;
    expect((await off).status).toBe(200);
    expect((await t.call(owner.token, "PATCH", "/settings", { localPasswords: true, keepPasswords: true })).status).toBe(200);
    expect(waited, "turning passwords off waited for the sign-in").toBe(true);
    expect((await t.call(token, "GET", "/me")).status).toBe(401);
    expect(await t.sql`SELECT 1 FROM console_sessions WHERE user_id = ${viewer.id} AND method = 'password'`).toHaveLength(0);
  });

  it("ends a person's waiting sign-ins when they are disabled or their role changes, so they cannot finish later", async () => {
    const owner = await t.user("owner");
    const email = "disabled.later@acme.example";
    const v = await account(t.tenantId, email, "editor", PW_V);
    const pending = await pendingFor(email, PW_V);
    expect((await t.call(owner.token, "PATCH", `/users/${v.id}`, { disabled: true })).status).toBe(200);
    expect((await t.call(owner.token, "PATCH", `/users/${v.id}`, { disabled: false })).status).toBe(200);
    const late = await code(pending, codeOf(v.secret));
    expect(late.status, late.body?.next ?? late.body?.error?.details?.reason).toBe(410);
    expect(late.body.error.details.reason).toBe("pending_expired");
    // A role change: the sign-in began under the old one.
    await t.sql`UPDATE console_users SET totp_last_step = NULL WHERE id = ${v.id}`;
    const before = await pendingFor(email, PW_V);
    expect((await t.call(owner.token, "PATCH", `/users/${v.id}`, { role: "admin" })).status).toBe(200);
    const promoted = await code(before, codeOf(v.secret));
    expect(promoted.status, promoted.body?.next ?? promoted.body?.error?.details?.reason).toBe(410);
    expect(await sessionsOf(v.id)).toBe(0);
  });

  it("does not hold a person who signs in again and again with a code, whose e-mail has an account elsewhere", async () => {
    const other = await createTenant(t.sql, "Other org M");
    const email = "shared.m@example.org";
    const v = await account(t.tenantId, email, "editor", PW_V);
    await account(other, email, "editor", PW_A);
    const a = ip();
    // Without taking them back, the 8th code check would start a hold.
    for (let i = 1; i <= 10; i++) {
      // Each sign-in its own time step (a code works once).
      await t.sql`UPDATE console_users SET totp_last_step = NULL WHERE id = ${v.id}`;
      const p = await t.auth("/auth/password", { email, password: PW_V, tenant: t.tenantId }, { ip: a });
      expect(p.status, `password ${i}: ${p.body?.error?.details?.reason}`).toBe(200);
      // A wrong code first, as a person may type: also taken back when the sign-in completes.
      if (i % 3 === 0) expect((await t.auth("/auth/second-factor", { pending: p.body.pending, code: wrongOf(v.secret) }, { ip: a })).status).toBe(401);
      const r = await t.auth("/auth/second-factor", { pending: p.body.pending, code: codeOf(v.secret) }, { ip: a });
      expect(r.status, `code ${i}: ${r.body?.error?.details?.reason}`).toBe(200);
    }
    await backgroundIdle();
  }, 60_000);

  it("takes back only what a sign-in counted from the address it completes from", async () => {
    const other = await createTenant(t.sql, "Other org N");
    const email = "shared.n@example.org";
    await account(t.tenantId, email, "editor", PW_V);
    const mine = await account(other, email, "editor", PW_A);
    const [y, x] = [ip(), ip()];
    for (let i = 0; i < 9; i++) expect((await t.auth("/auth/password", { email, password: `guess ${i} for the victim`, tenant: t.tenantId }, { ip: y })).status).toBe(401);
    // The account elsewhere: its password and two wrong codes from one address, its right code from the address of the guesses.
    const p = await t.auth("/auth/password", { email, password: PW_A, tenant: other }, { ip: x });
    expect(p.body.next).toBe("second-factor");
    for (let i = 0; i < 2; i++) expect((await t.auth("/auth/second-factor", { pending: p.body.pending, code: wrongOf(mine.secret) }, { ip: x })).status).toBe(401);
    expect((await t.auth("/auth/second-factor", { pending: p.body.pending, code: codeOf(mine.secret) }, { ip: y })).status).toBe(200);
    // Only its last code was counted from there, and only that is taken back there (not what was counted from the other
    // address): the 10th guess is let through, the 11th starts the hold.
    expect((await t.auth("/auth/password", { email, password: "one more guess for the victim", tenant: t.tenantId }, { ip: y })).status).toBe(401);
    const held = await t.auth("/auth/password", { email, password: PW_V, tenant: t.tenantId }, { ip: y });
    expect(held.status, held.body?.next).toBe(401);
    await backgroundIdle();
  });

  /** `n` wrong passwords for the person of this organization with `email`, from address `a`: each refused as wrong. */
  const guesses = async (email: string, n: number, a: string) => {
    for (let i = 0; i < n; i++) expect((await t.auth("/auth/password", { email, password: `guess ${i} for the victim`, tenant: t.tenantId }, { ip: a })).status).toBe(401);
  };
  /** That person's right password from `a`: 401 once the address is held (past 10 attempts), 200 before. */
  const rightFrom = async (email: string, a: string) => (await t.auth("/auth/password", { email, password: PW_V, tenant: t.tenantId }, { ip: a })).status;

  it("takes back no code check made from another address", async () => {
    const other = await createTenant(t.sql, "Other org P");
    const email = "shared.p@example.org";
    await account(t.tenantId, email, "editor", PW_V);
    const mine = await account(other, email, "editor", PW_A);
    const [x, y] = [ip(), ip()];
    await guesses(email, 7, x);
    // The account elsewhere: its password and its right code from the address of the guesses, two wrong codes from another.
    const p = await t.auth("/auth/password", { email, password: PW_A, tenant: other }, { ip: x });
    expect(p.body.next).toBe("second-factor");
    for (let i = 0; i < 2; i++) expect((await t.auth("/auth/second-factor", { pending: p.body.pending, code: wrongOf(mine.secret) }, { ip: y })).status).toBe(401);
    expect((await t.auth("/auth/second-factor", { pending: p.body.pending, code: codeOf(mine.secret) }, { ip: x })).status).toBe(200);
    // Its password and its last code are taken back there, not the codes from the other address: 3 more guesses, then the hold.
    await guesses(email, 3, x);
    expect(await rightFrom(email, x)).toBe(401);
    await backgroundIdle();
  });

  it("takes back nothing at an address a setup completes from when its password was counted elsewhere", async () => {
    const other = await createTenant(t.sql, "Other org Q");
    const email = "shared.q@example.org";
    await account(t.tenantId, email, "editor", PW_V);
    const mine = await createUser(t.sql, other, { email, name: null, role: "admin" });
    await withPassword(mine!.id, PW_A);
    const [x, y] = [ip(), ip()];
    await guesses(email, 9, y);
    const p = await t.auth("/auth/password", { email, password: PW_A, tenant: other }, { ip: x });
    expect(p.body.next).toBe("setup");
    const setup = (await t.auth("/auth/setup/totp", { pending: p.body.pending }, { ip: y })).body;
    expect((await t.auth("/auth/setup/totp/confirm", { pending: p.body.pending, code: codeOf(setup.secret) }, { ip: y })).body.next).toBe("done");
    // Nothing of this sign-in was counted from there, so nothing is taken back: the 10th guess, then the hold.
    await guesses(email, 1, y);
    expect(await rightFrom(email, y)).toBe(401);
    await backgroundIdle();
  });

  it("takes back no password for a sign-in begun with a set-password link", async () => {
    const other = await createTenant(t.sql, "Other org R");
    const email = "shared.r@example.org";
    await account(t.tenantId, email, "editor", PW_V);
    const mine = await account(other, email, "editor", PW_A);
    const y = ip();
    await guesses(email, 9, y);
    const { token } = await issueLink(t.sql, mine.id, "reset", "test");
    const step = await t.auth("/auth/password-link", { token, password: "a new passphrase for the other organization" }, { ip: y });
    expect(step.body.next).toBe("second-factor");
    expect((await t.auth("/auth/second-factor", { pending: step.body.pending, code: codeOf(mine.secret) }, { ip: y })).status).toBe(200);
    // Only its code was counted, and only that is taken back: the 10th guess, then the hold.
    await guesses(email, 1, y);
    expect(await rightFrom(email, y)).toBe(401);
    await backgroundIdle();
  });

  it("ends a setup whose account got a factor between its reads of the sign-in and the account, and says why", async () => {
    const admin = await t.user("admin");
    await withPassword(admin.id, PW);
    const r = await t.auth("/auth/password", { email: admin.email, password: PW }, { ip: ip() });
    expect(r.body.next).toBe("setup");
    const pending = r.body.pending as string;
    // What a step sees when another tab's setup commits between its two reads: the sign-in still there, the factor in.
    await t.sql`UPDATE console_users SET totp_secret_enc = ${encrypt(t.s.secretsKey, newTotpSecret())} WHERE id = ${admin.id}`;
    const ended = (x: { status: number; body: any }) => [x.status, x.body?.error?.details?.reason];
    expect(ended(await t.auth("/auth/setup/totp", { pending }, { ip: ip() }))).toEqual([410, "factor_added"]);
    expect(await t.sql`SELECT 1 FROM console_pending_sign_ins WHERE token_hash = ${sha256(pending)}`).toHaveLength(0);
    expect(ended(await t.auth("/auth/setup/postpone", { pending }, { ip: ip() }))).toEqual([410, "factor_added"]);
  });

  it("ends a person's single sign-on login codes when they are disabled, so re-enabling them does not let one through", async () => {
    const owner = await t.user("owner");
    const v = await t.user("editor");
    // The provider sent the person back: the console holds a one-time code for 60 seconds.
    const code = await createLoginCode(t.sql, v.id);
    expect((await t.call(owner.token, "PATCH", `/users/${v.id}`, { disabled: true })).status).toBe(200);
    expect((await t.call(owner.token, "PATCH", `/users/${v.id}`, { disabled: false })).status).toBe(200);
    expect((await t.auth("/auth/session", { code })).status).toBe(401);
  });

  it("leaves no session of a login code redeemed while the person is being disabled, also after re-enabling them", async () => {
    const owner = await t.user("owner");
    const v = await t.user("editor");
    const code = await createLoginCode(t.sql, v.id);
    // Another statement holds the code's row for a moment: the redemption, then the disable, wait for it.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const hold = t.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM console_login_codes WHERE code_hash = ${sha256(code)} FOR UPDATE`;
      locked();
      await released;
    });
    await isLocked;
    const redeemed = t.auth("/auth/session", { code });
    let disabled: ReturnType<typeof t.call> | undefined;
    try {
      await lockWaiters(t.sql, 1);
      disabled = t.call(owner.token, "PATCH", `/users/${v.id}`, { disabled: true });
      await lockWaiters(t.sql, 2);
    } finally {
      release();
      await hold;
    }
    const [r, d] = await Promise.all([redeemed, disabled!]);
    expect(d.status).toBe(200);
    expect((await t.call(owner.token, "PATCH", `/users/${v.id}`, { disabled: false })).status).toBe(200);
    expect(await sessionsOf(v.id)).toBe(0);
    if (r.body?.token) expect((await t.call(r.body.token, "GET", "/me")).status).toBe(401);
  });

  it("ends the login codes not yet redeemed when single sign-on is removed", async () => {
    await t.sql`INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id) VALUES (${t.tenantId}, true, 'https://idp.example.org', 'c')`;
    const v = await t.user("editor");
    // The provider sent the person back just before: the console holds a one-time code for 60 seconds.
    const code = await createLoginCode(t.sql, v.id);
    expect((await t.admin("DELETE", "/sso")).status).toBe(204);
    expect((await t.auth("/auth/session", { code })).status).toBe(401);
  });

  // Both take every row of console_users that holds a secret: the rotation, and the move to the new salt a server does once.
  it.each([
    ["rotates the secrets", () => rotateSecrets(t.sql, t.s.secretsKey)],
    ["moves the secrets to the new salt", () => moveSecretsSalt(t.sql, t.s.secretsKey, "new")],
  ])("%s while an organization's people are taken in id order, one after the other, without a deadlock", async (_, takeAll) => {
    const [lo, hi] = [
      await createUser(t.sql, t.tenantId, { email: "rotate.a@acme.example", name: null, role: "editor" }),
      await createUser(t.sql, t.tenantId, { email: "rotate.b@acme.example", name: null, role: "editor" }),
    ].sort((a, b) => (a!.id < b!.id ? -1 : 1));
    // The lower id written last: a table scan meets the higher one first (checked, as it depends on where rows land).
    for (const u of [hi, lo]) await t.sql`UPDATE console_users SET totp_secret_enc = ${encrypt(t.s.secretsKey, newTotpSecret())} WHERE id = ${u!.id}`;
    const scanned = async () => (await t.sql<{ id: string }[]>`SELECT id FROM console_users WHERE totp_secret_enc IS NOT NULL`).map((r) => r.id);
    for (let i = 0; i < 5 && (await scanned())[0] !== hi!.id; i++) await t.sql`UPDATE console_users SET updated_at = now() WHERE id = ${lo!.id}`;
    expect(await scanned()).toEqual([hi!.id, lo!.id]);
    // Turning passwords off (or removing single sign-on) has taken the lower one and goes on to the higher one.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const people = t.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM console_users WHERE id = ${lo!.id} FOR NO KEY UPDATE`;
      locked();
      await released;
      await tx`SELECT 1 FROM console_users WHERE id = ${hi!.id} FOR NO KEY UPDATE`;
    });
    await isLocked;
    const rotation = takeAll();
    try {
      await lockWaiters(t.sql, 1);
    } finally {
      release();
    }
    const [p, r] = await Promise.allSettled([people, rotation]);
    expect([p.status, r.status], JSON.stringify([p, r].map((x) => (x.status === "rejected" ? String(x.reason?.code ?? x.reason) : "ok")))).toEqual(["fulfilled", "fulfilled"]);
  });

  it("does not turn passwords off for an owner disabled since their single sign-on", async () => {
    const issuer = "https://idp.example.org";
    await t.sql`INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id) VALUES (${t.tenantId}, true, ${issuer}, 'c')`;
    const o1 = await t.user("owner");
    const o2 = await t.user("owner");
    await t.sql`UPDATE console_users SET oidc_issuer = ${issuer}, oidc_subject = 'sub-1' WHERE id = ${o1.id}`;
    expect((await t.call(o2.token, "PATCH", `/users/${o1.id}`, { disabled: true })).status).toBe(200);
    const [sso] = await t.sql<{ updated_at: Date }[]>`SELECT updated_at FROM sso_configs WHERE tenant_id = ${t.tenantId}`;
    expect(await t.sql.begin((tx) => ownerSignedIn(tx, t.tenantId, issuer, sso!.updated_at))).toBe(false);
    expect((await t.sql<{ on: boolean }[]>`SELECT local_passwords AS on FROM tenants WHERE id = ${t.tenantId}`)[0]!.on).toBe(true);
  });
});
