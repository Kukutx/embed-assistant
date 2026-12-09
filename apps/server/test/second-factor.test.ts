/**
 * The second factor of password sign-ins, against Postgres (TEST_DATABASE_URL; the schema is dropped and
 * recreated): authenticator codes (replay, window, setup), recovery codes, who must have one, pending
 * sign-ins, My account (step-up, last factor, sessions), an admin's reset, and key rotation.
 */
import { createHmac } from "node:crypto";
import { Secret, TOTP } from "otpauth";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { deriveKey, encrypt, keyring, sha256 } from "../src/lib/crypto.js";
import { backgroundIdle } from "../src/lib/background.js";
import { rotateSecrets } from "../src/ops/rotateSecrets.js";
import { signIns } from "../src/http/routes/signIn.js";
import { metrics } from "../src/lib/metrics.js";
import { issueLink } from "../src/auth/links.js";
import { createSql } from "../src/db/pool.js";
import { consoleApp, lockWaiters, type ConsoleApp } from "./fixtures/consoleApp.js";

const DB = process.env.TEST_DATABASE_URL;
const PW = "a quiet bookshelf in the corner";
const SECRET_KEY = "test-secret-key-0123456789abcdefghijkl";

/** The code an authenticator app shows for `secret` (base32, spaces allowed) at `at` (ms). */
const codeOf = (secret: string, at = Date.now()) =>
  new TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: Secret.fromBase32(secret.replace(/\s/g, "")) }).generate({ timestamp: at });

describe.skipIf(!DB)("second factor (postgres)", () => {
  let t: ConsoleApp;
  let n = 0;
  const ip = () => {
    n++;
    return `10.30.${Math.floor(n / 250)}.${(n % 250) + 1}`;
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
    t.mail.sent = [];
  });

  const signIn = async (email: string, password = PW, from = ip()) => {
    const r = await t.auth("/auth/password", { email, password }, { ip: from });
    await backgroundIdle();
    return r;
  };
  const code = async (pending: string, c: string, from = ip()) => {
    const r = await t.auth("/auth/second-factor", { pending, code: c }, { ip: from });
    await backgroundIdle();
    return r;
  };
  const audits = (userId: string, action: string) => t.sql<{ changes: any }[]>`SELECT changes FROM audit_log WHERE target_id = ${userId} AND action = ${action} ORDER BY id`;
  /** Codes actually checked and found wrong so far (the public metric). */
  const wrongChecks = () => Number(/^ga_console_password_sign_ins_total\{outcome="code_wrong"\} (\d+)$/m.exec(metrics.signIns.render())?.[1] ?? 0);

  /** An account with a password and, when asked, an authenticator app set up at sign-in (returns its secret and codes). */
  async function person(role: "owner" | "admin" | "editor" = "admin") {
    const u = await t.user(role);
    await t.sql`UPDATE console_users SET password_hash = ${await t.passwords.hash(PW)} WHERE id = ${u.id}`;
    return u;
  }
  async function withTotp(role: "owner" | "admin" | "editor" = "admin") {
    const u = await person(role);
    const step = (await signIn(u.email)).body;
    if (step.next !== "setup") {
      // Editors set one up in My account.
      const s = (await t.call(u.token, "POST", "/me/totp", { current: PW })).body;
      const r = await t.call(u.token, "POST", "/me/totp/confirm", { code: codeOf(s.secret) });
      expect(r.status).toBe(200);
      return { ...u, secret: s.secret as string, codes: r.body.recoveryCodes as string[] };
    }
    const setup = (await t.auth("/auth/setup/totp", { pending: step.pending }, { ip: ip() })).body;
    const done = await t.auth("/auth/setup/totp/confirm", { pending: step.pending, code: codeOf(setup.secret) }, { ip: ip() });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    // The step just taken cannot be used again: the next code is from the next step.
    await t.sql`UPDATE console_users SET totp_last_step = totp_last_step - 1 WHERE id = ${u.id}`;
    return { ...u, secret: setup.secret as string, codes: done.body.recoveryCodes as string[], token: done.body.token as string };
  }

  describe("setup at sign-in", () => {
    it("makes owners and admins set up an authenticator app, then shows recovery codes once with the session", async () => {
      for (const role of ["owner", "admin"] as const) {
        const u = await person(role);
        const step = (await signIn(u.email)).body;
        expect(step).toMatchObject({ next: "setup", postponable: false });
        // Never reset: nothing to explain.
        expect(step).not.toHaveProperty("afterReset");
        const setup = await t.auth("/auth/setup/totp", { pending: step.pending }, { ip: ip() });
        expect(setup.status).toBe(200);
        expect(setup.body.uri).toMatch(/^otpauth:\/\/totp\/.*secret=/);
        expect(setup.body.uri).toContain(encodeURIComponent("Acme"));
        expect(setup.body.qrSvg).toMatch(/^data:image\/svg\+xml;base64,/);
        expect(setup.body.secret).toMatch(/^([A-Z2-7]{4} )+[A-Z2-7]{1,4}$/);
        expect((await t.auth("/auth/setup/totp/confirm", { pending: step.pending, code: "000000" }, { ip: ip() })).status).toBe(401);
        const done = await t.auth("/auth/setup/totp/confirm", { pending: step.pending, code: codeOf(setup.body.secret) }, { ip: ip() });
        expect(done.body).toMatchObject({ next: "done", token: expect.stringMatching(/^ga_cs_/), user: { secondFactors: ["totp"] } });
        expect(done.body.recoveryCodes).toHaveLength(10);
        for (const c of done.body.recoveryCodes) expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
        expect((await audits(u.id, "auth.second-factor-added")).map((a) => a.changes)).toEqual([{ kind: "totp" }]);
        // The secret is stored encrypted, never as it was shown.
        const [row] = await t.sql<{ totp_secret_enc: string }[]>`SELECT totp_secret_enc FROM console_users WHERE id = ${u.id}`;
        expect(row!.totp_secret_enc.startsWith("v1.")).toBe(true);
        expect(row!.totp_secret_enc).not.toContain(setup.body.secret.replace(/\s/g, ""));
      }
    });

    it("lets an editor in without a second factor", async () => {
      const u = await person("editor");
      expect((await signIn(u.email)).body.next).toBe("done");
    });

    it("gives someone promoted to admin 7 days, then requires it", async () => {
      const u = await person("editor");
      expect((await t.admin("PATCH", `/users/${u.id}`, { role: "admin" })).status).toBe(200);
      const [row] = await t.sql<{ due: Date }[]>`SELECT second_factor_due_at AS due FROM console_users WHERE id = ${u.id}`;
      expect(Math.abs(row!.due.getTime() - (Date.now() + 7 * 86400_000))).toBeLessThan(60_000);
      const step = (await signIn(u.email)).body;
      expect(step).toMatchObject({ next: "setup", postponable: true, dueAt: row!.due.toISOString() });
      const later = await t.auth("/auth/setup/postpone", { pending: step.pending }, { ip: ip() });
      expect(later.body).toMatchObject({ next: "done", token: expect.stringMatching(/^ga_cs_/) });
      expect(await audits(u.id, "auth.second-factor-postponed")).toHaveLength(1);
      // The due date passes.
      await t.sql`UPDATE console_users SET second_factor_due_at = now() - interval '1 minute' WHERE id = ${u.id}`;
      const forced = (await signIn(u.email)).body;
      expect(forced).toMatchObject({ next: "setup", postponable: false, dueAt: null });
      const refused = await t.auth("/auth/setup/postpone", { pending: forced.pending }, { ip: ip() });
      expect(refused.status).toBe(403);
      expect(refused.body.error.details.reason).toBe("not_postponable");
    });

    it("ends a sign-in waiting for setup when the person changes the password or adds a factor meanwhile", async () => {
      for (const change of ["password", "factor"] as const) {
        const u = await person("editor");
        await t.admin("PATCH", `/users/${u.id}`, { role: "admin" });
        // The person signs in and postpones; someone else who knows the password starts a sign-in.
        const own = (await signIn(u.email)).body;
        const token = (await t.auth("/auth/setup/postpone", { pending: own.pending }, { ip: ip() })).body.token as string;
        const other = (await signIn(u.email)).body;
        expect(other.next).toBe("setup");
        if (change === "password") {
          expect((await t.call(token, "PUT", "/me/password", { current: PW, password: "a different sentence the attacker lacks" })).status).toBe(204);
        } else {
          const s = (await t.call(token, "POST", "/me/totp", { current: PW })).body;
          expect((await t.call(token, "POST", "/me/totp/confirm", { code: codeOf(s.secret) })).status).toBe(200);
        }
        expect((await t.auth("/auth/setup/postpone", { pending: other.pending }, { ip: ip() })).status, change).toBe(410);
        expect((await t.auth("/auth/setup/totp", { pending: other.pending }, { ip: ip() })).status, change).toBe(410);
      }
    });

    it("gives an invited owner or admin no grace: the first password asks for setup at once", async () => {
      const u = await t.user("editor");
      await t.admin("PATCH", `/users/${u.id}`, { role: "admin" });
      const { token } = await issueLink(t.sql, u.id, "invite", "test");
      const set = await t.auth("/auth/password-link", { token, password: PW }, { ip: ip() });
      expect(set.body).toMatchObject({ next: "setup", postponable: false, dueAt: null });
    });

    it("does not let a sign-in postpone once the due date passed meanwhile", async () => {
      const u = await person("editor");
      await t.admin("PATCH", `/users/${u.id}`, { role: "admin" });
      const step = (await signIn(u.email)).body;
      expect(step.postponable).toBe(true);
      await t.sql`UPDATE console_users SET second_factor_due_at = now() - interval '1 minute' WHERE id = ${u.id}`;
      const r = await t.auth("/auth/setup/postpone", { pending: step.pending }, { ip: ip() });
      expect(r.status).toBe(403);
      expect(r.body.error.details.reason).toBe("not_postponable");
    });
  });

  describe("authenticator codes at sign-in", () => {
    it("takes each code once, and one step either side of now", async () => {
      const u = await withTotp();
      const first = (await signIn(u.email)).body;
      expect(first).toMatchObject({ next: "second-factor", methods: ["totp", "recovery"] });
      const c = codeOf(u.secret);
      const done = (await code(first.pending, c)).body;
      expect(done.next).toBe("done");
      // Only a recovery code says how many are left.
      expect(done).not.toHaveProperty("recoveryCodesLeft");
      // The same code again, on a new sign-in: refused, saying it was used (not that it is wrong).
      const second = (await signIn(u.email)).body;
      const again = await code(second.pending, c);
      expect(again.status).toBe(401);
      expect(again.body.error.details).toEqual({ reason: "code_used", left: 4 });
      expect(again.body.error.message).toMatch(/already used/);
      // A used code is a failed attempt all the same: recorded, and counted toward holds.
      await backgroundIdle();
      expect((await audits(u.id, "auth.login-denied")).map((a) => a.changes)).toEqual([{ reason: "second-factor" }]);
      // Two steps ahead: outside the window, so wrong. One step ahead: inside.
      const ahead = await code(second.pending, codeOf(u.secret, Date.now() + 60_000));
      expect(ahead.status).toBe(401);
      expect(ahead.body.error.details).toEqual({ reason: "code_wrong", left: 3 });
      expect((await code(second.pending, codeOf(u.secret, Date.now() + 30_000))).body.next).toBe("done");
    });

    it("uses a pending sign-in up with the code that succeeds", async () => {
      const u = await withTotp();
      const p = (await signIn(u.email)).body.pending;
      expect((await code(p, codeOf(u.secret))).body.next).toBe("done");
      expect((await code(p, u.codes[0]!)).status).toBe(410);
      const admin = await person("admin");
      const s = (await signIn(admin.email)).body.pending;
      const setup = (await t.auth("/auth/setup/totp", { pending: s }, { ip: ip() })).body;
      expect((await t.auth("/auth/setup/totp/confirm", { pending: s, code: codeOf(setup.secret) }, { ip: ip() })).status).toBe(200);
      expect((await t.auth("/auth/setup/totp/confirm", { pending: s, code: codeOf(setup.secret, Date.now() + 30_000) }, { ip: ip() })).status).toBe(410);
    });

    it("checks at most 5 codes per sign-in, also when they arrive together", async () => {
      const u = await withTotp();
      const p = (await signIn(u.email)).body.pending;
      const before = wrongChecks();
      // The person's row held: every request reserves its check, then waits for the row before its code is looked at.
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => (locked = r));
      const hold = t.sql.begin(async (tx) => {
        await tx`SELECT 1 FROM console_users WHERE id = ${u.id} FOR UPDATE`;
        locked();
        await released;
      });
      await isLocked;
      const early: { status: number; reason: string }[] = [];
      const requests = Array.from({ length: 12 }, () =>
        t.auth("/auth/second-factor", { pending: p, code: "000000" }, { ip: ip() }).then((r) => {
          early.push({ status: r.status, reason: r.body?.error?.details?.reason });
          return r;
        }),
      );
      let waiting = 0;
      // Its own connection: the requests may take all of the pool's.
      const probe = createSql(DB!, 1);
      try {
        // Every request either answered at once or waits for the row.
        for (const until = Date.now() + 8000; Date.now() < until; await new Promise((r) => setTimeout(r, 20))) {
          [{ n: waiting }] = await probe<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          if (early.length + waiting >= 12) break;
        }
        // Exactly 5 got a check; the other 7 had none left and were answered at once, no code looked at.
        expect({ waiting, answered: early.length }).toEqual({ waiting: 5, answered: 7 });
        expect(early).toEqual(Array.from({ length: 7 }, () => ({ status: 410, reason: "pending_expired" })));
        expect(wrongChecks() - before).toBe(0);
      } finally {
        release();
        await hold;
        await probe.end({ timeout: 5 });
      }
      const answers = await Promise.all(requests);
      await backgroundIdle();
      expect(answers.filter((r) => r.status === 401 || r.status === 410)).toHaveLength(12);
      // The 5th check ends the sign-in (once); a check reserved before it but run after finds it gone (410).
      expect(answers.filter((r) => r.body?.error?.details?.reason === "too_many_codes")).toHaveLength(1);
      expect(wrongChecks() - before).toBeGreaterThan(0);
      expect(wrongChecks() - before).toBeLessThanOrEqual(5);
      expect(await t.sql`SELECT 1 FROM console_pending_sign_ins WHERE token_hash = ${sha256(p)}`).toHaveLength(0);
    });

    it("checks at most 20 codes for one account, also when they arrive together from many addresses", async () => {
      const u = await withTotp();
      const pendings = [];
      for (let i = 0; i < 30; i++) pendings.push((await signIn(u.email)).body.pending as string);
      const before = wrongChecks();
      const answers = await Promise.all(pendings.flatMap((p) => [0, 1].map(() => t.auth("/auth/second-factor", { pending: p, code: "000000" }, { ip: ip() }))));
      await backgroundIdle();
      expect(wrongChecks() - before).toBe(20);
      expect(answers.filter((r) => r.status === 429)).toHaveLength(40);
    });

    it("starts the count for the account again after a correct code", async () => {
      const u = await withTotp();
      const wrong = async (n: number) => {
        for (let left = n; left > 0; ) {
          const p = (await signIn(u.email)).body.pending;
          for (let i = 0; i < 4 && left > 0; i++, left--) await code(p, "000000");
        }
      };
      await wrong(15);
      expect((await code((await signIn(u.email)).body.pending, codeOf(u.secret, Date.now() + 30_000))).body.next).toBe("done");
      await wrong(15);
      expect((await code((await signIn(u.email)).body.pending, u.codes[3]!)).body.next).toBe("done");
    });

    it("holds the code step for the whole account after 20 wrong codes from any addresses", async () => {
      const u = await withTotp();
      // Each address: the password and 4 wrong codes (below its own hold).
      for (let i = 0; i < 6; i++) {
        const from = ip();
        const p = (await signIn(u.email, PW, from)).body.pending;
        for (let j = 0; j < 4; j++) await code(p, "000000", from);
      }
      expect((await audits(u.id, "auth.locked")).map((a) => a.changes)).toContainEqual({ cause: "code", account: true, seconds: 900 });
      const p = (await signIn(u.email)).body.pending;
      const refused = await code(p, codeOf(u.secret, Date.now() + 30_000));
      expect(refused.status).toBe(429);
      expect(refused.body.error.details.reason).toBe("held");
      expect((await t.admin("GET", "/users")).body.find((x: { id: string }) => x.id === u.id).signInHeld).toBe(true);
      // Unlock lets the code step go on.
      expect((await t.admin("POST", `/users/${u.id}/unlock`)).status).toBe(204);
      expect((await code(p, codeOf(u.secret, Date.now() + 30_000))).body.next).toBe("done");
    });

    it("lets one of two sign-ins with the same code through when they arrive together", async () => {
      const u = await withTotp();
      const a = (await signIn(u.email)).body.pending;
      const b = (await signIn(u.email)).body.pending;
      const c = codeOf(u.secret);
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      const holder = t.sql.begin(async (tx) => {
        await tx`SELECT 1 FROM console_users WHERE id = ${u.id} FOR UPDATE`;
        await released;
      });
      const one = t.auth("/auth/second-factor", { pending: a, code: c }, { ip: ip() });
      const two = t.auth("/auth/second-factor", { pending: b, code: c }, { ip: ip() });
      try {
        await lockWaiters(t.sql, 2);
      } finally {
        release();
      }
      await holder;
      expect([(await one).status, (await two).status].sort()).toEqual([200, 401]);
      await backgroundIdle();
    });

    it("ends a sign-in after 5 wrong codes, says how many tries are left, and tells the person once", async () => {
      const u = await withTotp();
      const p = (await signIn(u.email)).body.pending;
      const from = ip();
      for (let i = 0; i < 4; i++) {
        const r = await code(p, "000000", from);
        expect(r.status).toBe(401);
        expect(r.body.error.details).toEqual({ reason: "code_wrong", left: 4 - i });
      }
      const fifth = await code(p, "000000", from);
      expect(fifth.status).toBe(410);
      expect(fifth.body.error.details.reason).toBe("too_many_codes");
      // Even the right code no longer works on it.
      expect((await code(p, codeOf(u.secret), from)).status).toBe(410);
      expect(t.mail.to(u.email).filter((m) => /Wrong second-factor codes/.test(m.subject))).toHaveLength(1);
      expect((await audits(u.id, "auth.login-denied")).map((a) => a.changes)).toContainEqual({ reason: "second-factor" });
    });

    it("holds an address off after repeated wrong codes, longer each time", async () => {
      const u = await withTotp();
      const from = ip();
      /** One password and 4 wrong codes: 5 attempts without a completed sign-in. */
      const round = async () => {
        const step = (await signIn(u.email, PW, from)).body;
        expect(step.next).toBe("second-factor");
        for (let i = 0; i < 4; i++) expect((await code(step.pending, "000000", from)).status).toBe(401);
        return step.pending as string;
      };
      for (const seconds of [900, 1800]) {
        await round();
        const pending = await round();
        // The 11th attempt in a row, a code, starts the hold: refused without being checked.
        const held = await code(pending, codeOf(u.secret, Date.now() + 30_000), from);
        expect(held.status).toBe(429);
        expect(held.body.error.details.reason).toBe("held");
        expect(Number(held.headers.get("retry-after"))).toBeGreaterThan(seconds - 5);
        // The hold ends.
        await t.sql`UPDATE console_sign_in_holds SET held_until = now() - interval '1 second' WHERE held_until IS NOT NULL`;
      }
      const locks = (await audits(u.id, "auth.locked")).map((a) => a.changes);
      expect(locks).toEqual([{ cause: "code", seconds: 900 }, { cause: "code", seconds: 1800 }]);
      // A correct code ends the doubling.
      const p = (await signIn(u.email, PW, from)).body.pending;
      expect((await code(p, codeOf(u.secret, Date.now() + 30_000), from)).body.next).toBe("done");
      const [row] = await t.sql<{ code_holds: number }[]>`SELECT code_holds FROM console_sign_in_holds WHERE subject = ${signIns(t.s).subject(u.email)} AND address <> '*' AND code_holds > 0`;
      expect(row).toBeUndefined();
    });

    it("keeps a pending sign-in to its purpose, and away from the admin API", async () => {
      const setupUser = await person("admin");
      const setup = (await signIn(setupUser.email)).body;
      expect(setup.next).toBe("setup");
      expect((await code(setup.pending, "123456")).status).toBe(410);
      expect((await t.call(setup.pending, "GET", "/me")).status).toBe(401);
      const u = await withTotp("editor");
      const second = (await signIn(u.email)).body;
      expect((await t.auth("/auth/setup/totp", { pending: second.pending }, { ip: ip() })).status).toBe(410);
      expect((await t.auth("/auth/setup/postpone", { pending: second.pending }, { ip: ip() })).status).toBe(410);
    });

    it("says when the authenticator cannot be read on this server, and a recovery code still works", async () => {
      const u = await withTotp();
      const other = encrypt(deriveKey("another-server-key-only-for-tests-0123456789", "widget-secret-encryption"), "JBSWY3DPEHPK3PXP");
      await t.sql`UPDATE console_users SET totp_secret_enc = ${other} WHERE id = ${u.id}`;
      const p = (await signIn(u.email)).body.pending;
      const r = await code(p, codeOf(u.secret));
      expect(r.status).toBe(409);
      expect(r.body.error.details.reason).toBe("secret_unreadable");
      expect((await code(p, u.codes[0]!)).body.next).toBe("done");
    });
  });

  describe("recovery codes", () => {
    it("works once each, is stored as a keyed HMAC of the user and the code, and tells the person", async () => {
      const u = await withTotp();
      const raw = u.codes[0]!.replace(/-/g, "");
      const key = deriveKey(SECRET_KEY, "recovery-codes");
      const expected = createHmac("sha256", key).update(`${u.id}\n${raw}`).digest();
      expect(await t.sql`SELECT 1 FROM console_recovery_codes WHERE user_id = ${u.id} AND code_mac = ${expected}`).toHaveLength(1);
      expect(await t.sql`SELECT 1 FROM console_recovery_codes WHERE code_mac = ${sha256(raw)}`).toHaveLength(0);
      const p = (await signIn(u.email)).body.pending;
      const done = await code(p, u.codes[0]!.toLowerCase().replace(/-/g, " "));
      expect(done.body.next).toBe("done");
      // The console tells the person how many are left, once.
      expect(done.body.recoveryCodesLeft).toBe(9);
      expect((await audits(u.id, "auth.recovery-code-used")).map((a) => a.changes)).toEqual([{ left: 9 }]);
      expect(t.mail.to(u.email).some((m) => /recovery code was used/.test(m.subject))).toBe(true);
      const [s] = await t.sql<{ factor: string }[]>`SELECT factor FROM console_sessions WHERE token_hash = ${sha256(done.body.token)}`;
      expect(s!.factor).toBe("recovery");
      const p2 = (await signIn(u.email)).body.pending;
      expect((await code(p2, u.codes[0]!)).status).toBe(401);
    });

    it("lets a code be used once when two sign-ins send it together", async () => {
      const u = await withTotp();
      const a = (await signIn(u.email)).body.pending;
      const b = (await signIn(u.email)).body.pending;
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      const holder = t.sql.begin(async (tx) => {
        await tx`SELECT 1 FROM console_recovery_codes WHERE user_id = ${u.id} FOR UPDATE`;
        await released;
      });
      const one = t.auth("/auth/second-factor", { pending: a, code: u.codes[1] }, { ip: ip() });
      const two = t.auth("/auth/second-factor", { pending: b, code: u.codes[1] }, { ip: ip() });
      try {
        await lockWaiters(t.sql, 2);
      } finally {
        release();
      }
      await holder;
      expect([(await one).status, (await two).status].sort()).toEqual([200, 401]);
      await backgroundIdle();
    });

    it("makes one whole new set when several are asked for at once, and the old set stops working", async () => {
      const u = await withTotp("editor");
      // Hold the old set, so that all four requests are inside their change when it is let go.
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      const holder = t.sql.begin(async (tx) => {
        await tx`SELECT 1 FROM console_recovery_codes WHERE user_id = ${u.id} FOR UPDATE`;
        await released;
      });
      const pending = [1, 2, 3, 4].map(() => t.call(u.token, "POST", "/me/recovery-codes", { current: PW }));
      try {
        await lockWaiters(t.sql, 4);
      } finally {
        release();
      }
      await holder;
      const made = await Promise.all(pending);
      expect(made.every((r) => r.status === 200)).toBe(true);
      const key = deriveKey(SECRET_KEY, "recovery-codes");
      const stored = new Set((await t.sql<{ m: Buffer }[]>`SELECT code_mac AS m FROM console_recovery_codes WHERE user_id = ${u.id} AND used_at IS NULL`).map((r) => r.m.toString("hex")));
      expect(stored.size).toBe(10);
      const inStore = made.map((r) => (r.body.codes as string[]).filter((c) => stored.has(createHmac("sha256", key).update(`${u.id}\n${c.replace(/-/g, "")}`).digest("hex"))).length);
      expect(inStore.sort()).toEqual([0, 0, 0, 10]);
      const p = (await signIn(u.email)).body.pending;
      expect((await code(p, u.codes[0]!)).status).toBe(401);
    });

    it("does not count codes made under a key that is no longer configured", async () => {
      const u = await withTotp("editor");
      const rotated = await consoleAppSharing({ SECRET_KEY: "rotated-secret-key-0123456789abcdefghijkl" });
      try {
        const step = (await rotated.auth("/auth/password", { email: u.email, password: PW }, { ip: ip() })).body;
        expect(step.methods).toEqual(["totp"]);
        const token = (await rotated.call(u.token, "GET", "/me/security")).body;
        expect(token.recoveryCodesLeft).toBe(0);
      } finally {
        await rotated.close();
      }
    });

    it("still takes codes made before a key rotation while the old key is SECRET_KEY_PREVIOUS", async () => {
      const u = await withTotp();
      const rotated = await consoleAppSharing({ SECRET_KEY: "rotated-secret-key-0123456789abcdefghijkl", SECRET_KEY_PREVIOUS: SECRET_KEY });
      try {
        const p = (await rotated.auth("/auth/password", { email: u.email, password: PW }, { ip: ip() })).body.pending;
        expect((await rotated.auth("/auth/second-factor", { pending: p, code: u.codes[2] }, { ip: ip() })).body.next).toBe("done");
      } finally {
        await rotated.close();
      }
    });
  });

  describe("my account", () => {
    it("asks for the password or a code before a change to the second factor, and records a refusal", async () => {
      const u = await withTotp("editor");
      for (const [method, path] of [["POST", "/me/totp"], ["DELETE", "/me/totp"], ["POST", "/me/recovery-codes"]] as const) {
        const r = await t.call(u.token, method, path, { current: "not my password at all" });
        expect(r.status, path).toBe(403);
        expect(r.body.error.details.reason).toBe("step_up");
        expect((await t.call(u.token, method, path, {})).status, path).toBe(403);
      }
      expect((await audits(u.id, "auth.step-up-denied")).map((a) => a.changes)).toContainEqual({ check: "password", action: "totp.remove" });
      const fresh = await t.call(u.token, "POST", "/me/recovery-codes", { code: codeOf(u.secret, Date.now() + 30_000) });
      expect(fresh.body.codes).toHaveLength(10);
    });

    it("takes a step-up code once, and at most 10 checks in 15 minutes", async () => {
      const u = await withTotp("editor");
      const c = codeOf(u.secret, Date.now() + 30_000);
      expect((await t.call(u.token, "POST", "/me/recovery-codes", { code: c })).status).toBe(200);
      expect((await t.call(u.token, "POST", "/me/recovery-codes", { code: c })).status).toBe(403);
      for (let i = 0; i < 8; i++) await t.call(u.token, "POST", "/me/recovery-codes", { current: "not my password at all" });
      const r = await t.call(u.token, "POST", "/me/recovery-codes", { current: PW });
      expect(r.status).toBe(429);
    });

    it("makes no recovery codes without a second factor", async () => {
      const u = await person("editor");
      const token = (await signIn(u.email)).body.token as string;
      const r = await t.call(token, "POST", "/me/recovery-codes", { current: PW });
      expect(r.status).toBe(409);
      expect(r.body.error.details.reason).toBe("second_factor_missing");
    });

    it("ends the other sessions when the authenticator is added or removed", async () => {
      const u = await withTotp("editor");
      const other = async () => (await code((await signIn(u.email)).body.pending, codeOf(u.secret, Date.now() + 30_000))).body.token as string;
      const second = await other();
      const s = (await t.call(u.token, "POST", "/me/totp", { current: PW })).body;
      expect((await t.call(u.token, "POST", "/me/totp/confirm", { code: codeOf(s.secret) })).status).toBe(200);
      expect((await t.call(second, "GET", "/me")).status).toBe(401);
      expect((await t.call(u.token, "GET", "/me")).status).toBe(200);
      u.secret = s.secret;
      await t.sql`UPDATE console_users SET totp_last_step = totp_last_step - 1 WHERE id = ${u.id}`;
      const third = await other();
      expect((await t.call(u.token, "DELETE", "/me/totp", { current: PW })).status).toBe(204);
      expect((await t.call(third, "GET", "/me")).status).toBe(401);
    });

    it("keeps an owner's or admin's last second factor", async () => {
      const u = await withTotp("admin");
      const r = await t.call(u.token, "DELETE", "/me/totp", { current: PW });
      expect(r.status).toBe(409);
      expect(r.body.error.details.reason).toBe("second_factor_required");
      // An editor may remove theirs.
      const e = await withTotp("editor");
      expect((await t.call(e.token, "DELETE", "/me/totp", { current: PW })).status).toBe(204);
      expect((await signIn(e.email)).body.next).toBe("done");
    });

    it("keeps the working authenticator until the new one is confirmed", async () => {
      const u = await withTotp("editor");
      const started = await t.call(u.token, "POST", "/me/totp", { current: PW });
      expect(started.status).toBe(200);
      // Abandoned: the old app still signs in.
      const p = (await signIn(u.email)).body.pending;
      expect((await code(p, codeOf(u.secret, Date.now() + 30_000))).body.next).toBe("done");
      const again = await t.call(u.token, "POST", "/me/totp", { current: PW });
      const s = await t.call(u.token, "POST", "/me/totp/confirm", { code: codeOf(again.body.secret) });
      expect(s.status).toBe(200);
      const p2 = (await signIn(u.email)).body.pending;
      expect((await code(p2, codeOf(u.secret, Date.now() - 30_000))).status).toBe(401);
    });

    it("changes the password with the current one, and ends the other sessions only", async () => {
      const u = await withTotp("editor");
      const other = (await signIn(u.email)).body.pending;
      const second = (await code(other, codeOf(u.secret, Date.now() + 30_000))).body.token as string;
      const wrong = await t.call(u.token, "PUT", "/me/password", { current: "a wrong current password", password: "a brand new sentence to remember" });
      expect(wrong.status).toBe(403);
      const rule = await t.call(u.token, "PUT", "/me/password", { current: PW, password: "short" });
      expect(rule.body.error.details).toEqual({ reason: "password_rule", rule: "too_short" });
      expect((await t.call(u.token, "PUT", "/me/password", { current: PW, password: "a brand new sentence to remember" })).status).toBe(204);
      expect((await t.call(u.token, "GET", "/me")).status).toBe(200);
      expect((await t.call(second, "GET", "/me")).status).toBe(401);
      expect(t.mail.to(u.email).some((m) => /password was changed/.test(m.subject))).toBe(true);
    });

    it("lists the sessions and signs out the others", async () => {
      const u = await withTotp("editor");
      const second = (await code((await signIn(u.email)).body.pending, codeOf(u.secret, Date.now() + 30_000))).body.token as string;
      const sec = (await t.call(u.token, "GET", "/me/security")).body;
      expect(sec).toMatchObject({ password: true, secondFactors: ["totp"], recoveryCodesLeft: 10 });
      expect(sec.sessions.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
      expect(sec.sessions.some((s: { method: string; factor: string }) => s.method === "password" && s.factor === "totp")).toBe(true);
      expect((await t.call(u.token, "DELETE", "/me/sessions")).body.ended).toBeGreaterThanOrEqual(1);
      expect((await t.call(second, "GET", "/me")).status).toBe(401);
      expect((await t.call(u.token, "GET", "/me")).status).toBe(200);
    });

    it("is not for admin keys", async () => {
      const r = await t.admin("GET", "/me/security");
      expect(r.status).toBe(400);
      expect(r.body.error.details.reason).toBe("not_a_user");
    });

    it("keeps passwords and codes out of the audit log", async () => {
      const u = await withTotp("editor");
      const NEW = "another long sentence for the test";
      expect((await t.call(u.token, "PUT", "/me/password", { current: PW, password: NEW })).status).toBe(204);
      expect((await t.call(u.token, "POST", "/me/recovery-codes", { current: NEW })).status).toBe(200);
      const s = (await t.call(u.token, "POST", "/me/totp", { current: NEW })).body;
      expect((await t.call(u.token, "POST", "/me/totp/confirm", { code: codeOf(s.secret) })).status).toBe(200);
      expect((await t.call(u.token, "DELETE", "/me/totp", { current: NEW })).status).toBe(204);
      await t.call(u.token, "DELETE", "/me/totp", { current: "a wrong one, to be refused here" });
      // Nothing the person sent is kept, under any name.
      const mine = await t.sql<{ changes: unknown }[]>`SELECT changes FROM audit_log WHERE actor_id = ${u.id} AND action LIKE 'auth.%' AND changes IS NOT NULL`;
      for (const r of mine) for (const k of ["current", "code", "password"]) expect(JSON.stringify(r.changes)).not.toContain(`"${k}":"`);
      const text = (await t.sql<{ t: string }[]>`SELECT coalesce(changes::text, '') AS t FROM audit_log`).map((r) => r.t).join("\n");
      for (const s of [PW, "another long sentence for the test", "a wrong one, to be refused here", ...u.codes]) expect(text.includes(s), s).toBe(false);
      expect(await t.sql`SELECT 1 FROM audit_log WHERE action = 'auth.password-changed' AND actor_id = ${u.id}`).toHaveLength(1);
    });
  });

  describe("reset by an owner or admin", () => {
    it("explains a setup only until the person adds a factor again", async () => {
      const u = await withTotp("editor");
      expect((await t.admin("DELETE", `/users/${u.id}/second-factors`)).status).toBe(204);
      // An editor signs in without one, then adds an authenticator app in My account and removes it again.
      const token = (await signIn(u.email)).body.token as string;
      const s = (await t.call(token, "POST", "/me/totp", { current: PW })).body;
      expect((await t.call(token, "POST", "/me/totp/confirm", { code: codeOf(s.secret) })).status).toBe(200);
      expect((await t.call(token, "DELETE", "/me/totp", { current: PW })).status).toBe(204);
      // Promoted to admin: a setup again, but not because of the reset.
      expect((await t.admin("PATCH", `/users/${u.id}`, { role: "admin" })).status).toBe(200);
      const step = (await signIn(u.email)).body;
      expect(step).toMatchObject({ next: "setup" });
      expect(step).not.toHaveProperty("afterReset");
      // Reset again (nothing left to remove, but recorded): it is explained again.
      await t.sql`INSERT INTO audit_log (id, tenant_id, at, actor_type, action, method, route, target_type, target_id, status)
        VALUES ('01TESTRESET' || ${u.id}, ${t.tenantId}, now() + interval '1 second', 'api_key', 'users.second-factor-reset', 'DELETE', '/users/:id/second-factors', 'users', ${u.id}, 204)`;
      expect((await signIn(u.email)).body).toMatchObject({ next: "setup", afterReset: true });
    });

    it("removes every factor, ends the sessions, and asks for a new one at the next sign-in", async () => {
      const u = await withTotp("admin");
      expect((await t.admin("DELETE", `/users/${u.id}/second-factors`)).status).toBe(204);
      expect((await t.call(u.token, "GET", "/me")).status).toBe(401);
      expect(await t.sql`SELECT 1 FROM console_recovery_codes WHERE user_id = ${u.id}`).toHaveLength(0);
      // The setup says why it is asked again.
      expect((await signIn(u.email)).body).toMatchObject({ next: "setup", postponable: false, afterReset: true });
      expect(t.mail.to(u.email).some((m) => /second factor was reset/.test(m.subject))).toBe(true);
      expect(await t.sql`SELECT 1 FROM audit_log WHERE action = 'users.second-factor-reset' AND target_id = ${u.id}`).toHaveLength(1);
    });

    it("ends sign-ins waiting for a code and lets a held address in again", async () => {
      const u = await withTotp("editor");
      const waiting = (await signIn(u.email)).body.pending;
      const from = ip();
      for (let i = 0; i < 11; i++) await signIn(u.email, "wrong password, guessed", from);
      expect((await t.admin("DELETE", `/users/${u.id}/second-factors`)).status).toBe(204);
      expect((await code(waiting, u.codes[0]!)).status).toBe(410);
      expect((await signIn(u.email, PW, from)).body.next).toBe("done");
    });

    it("is only for whoever manages the person", async () => {
      const owner = await withTotp("owner");
      const admin = await t.user("admin");
      expect((await t.call(admin.token, "DELETE", `/users/${owner.id}/second-factors`)).status).toBe(403);
      expect((await t.call(owner.token, "DELETE", `/users/${owner.id}/second-factors`)).status).toBe(400);
    });

    it("still asks for the factor after a password reset link", async () => {
      const u = await withTotp("editor");
      const { url } = (await t.admin("POST", `/users/${u.id}/password-link`, { purpose: "reset", send: false })).body;
      const token = new URL(url.replace("#/set-password", "set-password")).searchParams.get("token")!;
      const set = await t.auth("/auth/password-link", { token, password: "a new sentence after the reset" }, { ip: ip() });
      expect(set.body.next).toBe("second-factor");
    });
  });

  it("re-encrypts authenticator secrets when SECRET_KEY rotates", async () => {
    const u = await withTotp();
    const old = deriveKey(SECRET_KEY, "widget-secret-encryption");
    const next = deriveKey("rotated-secret-key-0123456789abcdefghijkl", "widget-secret-encryption");
    const report = await rotateSecrets(t.sql, keyring(next, [old]));
    expect(report.find((r) => r.table === "console_users" && r.column === "totp_secret_enc")).toMatchObject({ total: 1, rotated: 1 });
    const rotated = await consoleAppSharing({ SECRET_KEY: "rotated-secret-key-0123456789abcdefghijkl" });
    try {
      const p = (await rotated.auth("/auth/password", { email: u.email, password: PW }, { ip: ip() })).body.pending;
      expect((await rotated.auth("/auth/second-factor", { pending: p, code: codeOf(u.secret, Date.now() + 30_000) }, { ip: ip() })).body.next).toBe("done");
    } finally {
      await rotated.close();
    }
  });

  /** A second server on the same database with other settings (a key rotation), without resetting the schema. */
  async function consoleAppSharing(env: Record<string, string>) {
    return consoleApp(DB!, env, { keepSchema: true });
  }
  void generateAdminKey;
  void createTenant;
  void insertAdminKey;
});
