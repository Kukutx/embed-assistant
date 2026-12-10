/**
 * Console sign-in with a password, against Postgres (TEST_DATABASE_URL; the schema is dropped and recreated):
 * one answer for every failure, holds per account and address, the account-wide slow-down, notices,
 * set-password links, forgot password, the request rules of /auth and the audit log.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "@m-ai-a/protocol";
import { ApiError } from "../src/lib/errors.js";
import { sha256 } from "../src/lib/crypto.js";
import { backgroundIdle } from "../src/lib/background.js";
import { createTenant } from "../src/db/store.js";
import { HashQueue, PasswordHasher } from "../src/auth/password.js";
import { metrics } from "../src/lib/metrics.js";
import { defaultLanguage, setDefaultLanguage } from "../src/i18n/messages.js";
import { signIns } from "../src/http/routes/signIn.js";
import { issueLink } from "../src/auth/links.js";
import { updateUser } from "../src/auth/console.js";
import { PER_IP } from "../src/auth/limits.js";
import { consoleApp, lockWaiters, type ConsoleApp } from "./fixtures/consoleApp.js";

const DB = process.env.TEST_DATABASE_URL;
const PW = "a quiet bookshelf in the corner";
const OTHER = "seven green bottles on the wall";

describe.skipIf(!DB)("password sign-in (postgres)", () => {
  let t: ConsoleApp;
  /** Every password and token used, for the audit scan at the end. */
  const secrets = new Set<string>([PW, OTHER]);
  let n = 0;
  /** A fresh client address for each use, so the per-address limits of one test do not reach another. */
  const ip = () => {
    n++;
    return `10.20.${Math.floor(n / 250)}.${(n % 250) + 1}`;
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
    t.mail.fail = false;
  });

  const setPassword = async (id: string, password = PW) => {
    await t.sql`UPDATE console_users SET password_hash = ${await t.passwords.hash(password)} WHERE id = ${id}`;
  };
  const account = async (role: Parameters<ConsoleApp["user"]>[0] = "editor", password = PW, tenant?: string, email?: string) => {
    const u = await t.user(role, email, tenant);
    await setPassword(u.id, password);
    return u;
  };
  /** Signs in, then waits for what is counted after the answer (failures, holds, notices). */
  const signIn = async (email: string, password: string, from = ip(), tenant?: string) => {
    const r = await t.auth("/auth/password", { email, password, ...(tenant ? { tenant } : {}) }, { ip: from });
    await backgroundIdle();
    return r;
  };
  const failureBody = (r: { body: any }) => ({ code: r.body.error.code, message: r.body.error.message, details: r.body.error.details });
  const audits = (userId: string, action: string) =>
    t.sql<{ changes: any; ip: string | null }[]>`SELECT changes, ip FROM audit_log WHERE target_id = ${userId} AND action = ${action} ORDER BY id`;

  describe("request rules", () => {
    it("tells which sign-in methods the server offers", async () => {
      const r = await t.auth("/auth/methods");
      expect(r.status).toBe(200);
      // Nobody has a password yet and there is no single sign-on: the admin key comes first.
      expect(r.body).toEqual({ sso: { enabled: false, tenantRequired: false }, password: { enabled: true, forgotPassword: true }, keyFirst: true });
      // Single sign-on set up: people sign in with it.
      await t.sql`INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id) VALUES (${t.tenantId}, true, 'https://login.example.com', 'console')`;
      expect((await t.auth("/auth/methods")).body.keyFirst).toBe(false);
      await t.sql`DELETE FROM sso_configs WHERE tenant_id = ${t.tenantId}`;
      // An invited person without a password does not change that; a password does.
      const u = await t.user("editor");
      expect((await t.auth("/auth/methods")).body.keyFirst).toBe(true);
      await t.sql`UPDATE console_users SET password_hash = ${await t.passwords.hash(PW)} WHERE id = ${u.id}`;
      expect((await t.auth("/auth/methods")).body.keyFirst).toBe(false);
    });

    it("answers the sign-in methods uncached, and only so often per address", async () => {
      const ip = "203.0.113.77";
      const first = await t.auth("/auth/methods", undefined, { ip });
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("no-store");
      // As if this address had asked all but once in this window.
      const counted = await t.sql`UPDATE rate_limits SET count = ${PER_IP.methods.limit - 1} WHERE key = ${t.s.limiter.storedKey(`auth:methods:${ip}`)} RETURNING key`;
      expect(counted).toHaveLength(1);
      expect((await t.auth("/auth/methods", undefined, { ip })).status).toBe(200);
      expect((await t.auth("/auth/methods", undefined, { ip })).status).toBe(429);
      // Another address is not affected.
      expect((await t.auth("/auth/methods", undefined, { ip: "203.0.113.78" })).status).toBe(200);
    });

    it("accepts JSON only, so a cross-site form cannot post a sign-in", async () => {
      const u = await account();
      const form = await t.auth("/auth/password", undefined, { raw: `email=${u.email}&password=${PW}`, contentType: "application/x-www-form-urlencoded", ip: ip() });
      expect(form.status).toBe(415);
      const text = await t.auth("/auth/password", undefined, { raw: JSON.stringify({ email: u.email, password: PW }), contentType: "text/plain", ip: ip() });
      expect(text.status).toBe(415);
      expect(text.body.error.details.reason).toBe("json_required");
      expect(text.headers.get("cache-control")).toBe("no-store");
    });

    it("accepts only the console's own origin when the browser names one", async () => {
      const u = await account();
      for (const origin of ["https://console.example.com.evil.example", "https://evil.example", "null", "http://console.example.com"]) {
        const r = await t.auth("/auth/password", { email: u.email, password: PW }, { origin, ip: ip() });
        expect(r.status, origin).toBe(403);
        expect(r.body.error.details.reason).toBe("origin");
        expect(r.headers.get("cache-control")).toBe("no-store");
      }
      // Scripts and servers send no Origin.
      expect((await t.auth("/auth/password", { email: u.email, password: PW }, { origin: null, ip: ip() })).status).toBe(200);
    });

    it("is never cached", async () => {
      const u = await account();
      expect((await signIn(u.email, PW)).headers.get("cache-control")).toBe("no-store");
      expect((await signIn(u.email, "wrong password, wrong")).headers.get("cache-control")).toBe("no-store");
    });

    it("limits password attempts per client address, whatever the e-mail", async () => {
      const from = ip();
      for (let i = 0; i < 30; i++) expect((await signIn(`nobody-${i}@nowhere.example`, PW, from)).status).toBe(401);
      const r = await signIn("one-more@nowhere.example", PW, from);
      expect(r.status).toBe(429);
      expect(r.headers.get("retry-after")).toMatch(/^\d+$/);
      expect((await signIn("one-more@nowhere.example", PW, ip())).status).toBe(401);
    });

    it("answers 503 busy with Retry-After when the password queue is full", async () => {
      const u = await account();
      const real = t.s.passwords;
      const full = new HashQueue(0, 0);
      t.s.passwords = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
        verify: () => full.run(async () => true),
        dummy: () => full.run(async () => undefined),
      });
      try {
        const r = await signIn(u.email, PW);
        expect(r.status).toBe(503);
        expect(r.headers.get("retry-after")).toBe("1");
        expect(r.body.error).toMatchObject({ code: "busy", details: { reason: "password_queue" } });
      } finally {
        t.s.passwords = real;
      }
    });
  });

  describe("one answer for every failure", () => {
    it("answers an unknown e-mail, a wrong password and a disabled account alike, with one hash each", async () => {
      const known = await account();
      const off = await account();
      await t.sql`UPDATE console_users SET disabled = true WHERE id = ${off.id}`;
      const sso = await t.user("editor");
      const answers = [];
      // A disabled account with a wrong password (the right one says why: see "a disabled account" below).
      for (const [email, password] of [["unknown@acme.example", PW], [known.email, OTHER], [off.email, OTHER], [sso.email, PW]] as const) {
        const before = t.passwords.count;
        const r = await signIn(email, password);
        expect(t.passwords.count - before, email).toBe(1);
        expect(r.status).toBe(401);
        answers.push(failureBody(r));
      }
      expect(answers[0]).toEqual({ code: "unauthorized", message: expect.any(String), details: { reason: "sign_in_failed" } });
      for (const a of answers) expect(a).toEqual(answers[0]);
      // Known accounts get a line in their organization's audit log; the unknown e-mail none.
      expect((await audits(known.id, "auth.login-denied"))[0]?.changes).toEqual({ reason: "password" });
      expect((await audits(off.id, "auth.login-denied"))[0]?.changes).toEqual({ reason: "disabled" });
      expect(await t.sql`SELECT 1 FROM audit_log WHERE actor_name = 'unknown@acme.example'`).toHaveLength(0);
    });

    it("counts an attempt for an unknown e-mail exactly as for a known one, before answering", async () => {
      const u = await account();
      const a = ip();
      const rows = async (email: string) =>
        (await t.sql<{ address: string; failures: number; held: boolean }[]>`
          SELECT address, failures, held_until IS NOT NULL AS held FROM console_sign_in_holds WHERE subject = ${signIns(t.s).subject(email)} ORDER BY address`).map((r) => ({ ...r, address: r.address === "*" ? "*" : "address" }));
      // No background work is awaited here: the counting is done when the answer comes.
      expect((await t.auth("/auth/password", { email: u.email, password: OTHER }, { ip: a })).status).toBe(401);
      expect((await t.auth("/auth/password", { email: "nobody-counted@acme.example", password: OTHER }, { ip: a })).status).toBe(401);
      expect(await rows(u.email)).toEqual([{ address: "*", failures: 1, held: false }, { address: "address", failures: 1, held: false }]);
      expect(await rows("nobody-counted@acme.example")).toEqual(await rows(u.email));
      await backgroundIdle();
    });

    it("refuses alike while held off, for a known and an unknown e-mail, with the same hashes", async () => {
      const u = await account();
      const a = ip();
      for (let i = 0; i < 11; i++) await signIn(u.email, OTHER, a);
      for (let i = 0; i < 11; i++) await signIn("nobody-held@acme.example", OTHER, a);
      for (const email of [u.email, "nobody-held@acme.example"]) {
        const before = t.passwords.count;
        const r = await signIn(email, email === u.email ? PW : OTHER, a);
        expect(r.status).toBe(401);
        expect(r.body.error.details).toEqual({ reason: "sign_in_failed" });
        expect(t.passwords.count - before, email).toBe(1);
      }
    });

    it("refuses the right password in an organization with passwords off or suspended", async () => {
      for (const change of ["passwords off", "suspended"] as const) {
        const org = await createTenant(t.sql, `Org ${change}`);
        const u = await account("editor", PW, org);
        await (change === "passwords off" ? t.sql`UPDATE tenants SET local_passwords = false WHERE id = ${org}` : t.sql`UPDATE tenants SET status = 'suspended' WHERE id = ${org}`);
        const r = await signIn(u.email, PW);
        expect(r.status, change).toBe(401);
        expect(r.body.error.details).toEqual({ reason: "sign_in_failed" });
      }
    });

    it("counts every refusal alike in the public metrics", async () => {
      const u = await account();
      const read = async () => {
        const text = await (await t.app.request("/metrics")).text();
        return [...text.matchAll(/^ga_console_password_sign_ins_total\{outcome="([^"]+)"\} (\d+)$/gm)].map((m) => [m[1], Number(m[2])] as const);
      };
      const delta = async (email: string) => {
        const before = Object.fromEntries(await read());
        await signIn(email, OTHER);
        const after = Object.fromEntries(await read());
        return Object.fromEntries(Object.keys(after).map((k) => [k, after[k]! - (before[k] ?? 0)]).filter(([, d]) => d !== 0));
      };
      expect(await delta(u.email)).toEqual({ refused: 1 });
      expect(await delta("unknown-metrics@acme.example")).toEqual({ refused: 1 });
      void metrics;
    });

    it("checks at most 5 accounts that share an e-mail", async () => {
      const email = "many@shared.example";
      for (let i = 0; i < 6; i++) await account("editor", PW, await createTenant(t.sql, `Org ${i}`), email);
      const before = t.passwords.count;
      expect((await signIn(email, OTHER)).status).toBe(401);
      expect(t.passwords.count - before).toBe(5);
    });
  });

  describe("a disabled account: the right password says why, nothing else changes", () => {
    const THIRD = "a third sentence that nobody types";
    const DISABLED = { code: "forbidden", message: "your access has been deactivated: ask an owner or administrator", details: { reason: "account_disabled" } };
    /** Disables or enables a person as the team page does (updateUser), in any organization. */
    const setDisabled = async (id: string, disabled = true) => {
      const [u] = await t.sql<{ tenant_id: string }[]>`SELECT tenant_id FROM console_users WHERE id = ${id}`;
      expect(await updateUser(t.sql, u!.tenant_id, id, { disabled })).toMatchObject({ disabled });
    };
    /** The answer an unknown e-mail gets: every other failure must be the same. */
    const generic = async () => failureBody(await signIn(`nobody-${++n}@nowhere.example`, PW));

    /**
     * Signs in as the console does, counting the hashes and the calls of the server's database client: those made
     * before the answer, and all of them once the work after the answer (the audit log) is done too.
     */
    const measured = async (email: string, password: string, from = ip(), tenant?: string) => {
      const real = t.s.sql;
      let calls = 0;
      let atAnswer = -1;
      t.s.sql = new Proxy(real, { apply: (target, self, args) => (calls++, Reflect.apply(target, self, args)) });
      const service = signIns(t.s);
      const original = service.signIn.bind(service);
      // Settled before the work after the answer starts (it waits for the next turn of the event loop).
      const spy = vi.spyOn(service, "signIn").mockImplementation((input, meta) => original(input, meta).finally(() => (atAnswer = calls)));
      const hashes = t.passwords.count;
      try {
        const r = await t.auth("/auth/password", { email, password, ...(tenant ? { tenant } : {}) }, { ip: from });
        await backgroundIdle();
        return { status: r.status, body: r.body, hashes: t.passwords.count - hashes, beforeAnswer: atAnswer, calls };
      } finally {
        spy.mockRestore();
        t.s.sql = real;
      }
    };

    it("tells a disabled person who enters the right password why, before the second factor, and nobody else", async () => {
      const u = await account("admin");
      await t.sql`UPDATE console_users SET totp_secret_enc = 'v1.x.y.z' WHERE id = ${u.id}`;
      await setDisabled(u.id);
      const r = await signIn(u.email, PW);
      expect(r.status).toBe(403);
      expect(failureBody(r)).toEqual(DISABLED);
      expect(r.headers.get("cache-control")).toBe("no-store");
      // No step after the password: no code asked, nothing waiting, no session.
      expect(await t.sql`SELECT 1 FROM console_pending_sign_ins WHERE user_id = ${u.id}`).toHaveLength(0);
      expect(await t.sql`SELECT 1 FROM console_sessions WHERE user_id = ${u.id}`).toHaveLength(0);
      // A wrong password, or no password check at all, gets the one answer.
      const wrong = await signIn(u.email, OTHER);
      expect(wrong.status).toBe(401);
      expect(failureBody(wrong)).toEqual(await generic());
    });

    it("keeps the one answer for a disabled account whose organization is suspended or has passwords off, or while held off", async () => {
      const expected = await generic();
      for (const change of ["passwords off", "suspended"] as const) {
        const org = await createTenant(t.sql, `Org disabled ${change}`);
        const u = await account("editor", PW, org);
        await t.sql`UPDATE console_users SET disabled = true WHERE id = ${u.id}`;
        await (change === "passwords off" ? t.sql`UPDATE tenants SET local_passwords = false WHERE id = ${org}` : t.sql`UPDATE tenants SET status = 'suspended' WHERE id = ${org}`);
        const r = await measured(u.email, PW);
        expect(r.status, change).toBe(401);
        expect(failureBody(r), change).toEqual(expected);
        expect(r.hashes, change).toBe(1);
      }
      const u = await account();
      await setDisabled(u.id);
      const a = ip();
      for (let i = 0; i < 10; i++) expect((await signIn(u.email, OTHER, a)).status).toBe(401);
      // The 11th attempt is held off: refused without looking at the password, in the time a check takes.
      const held = await measured(u.email, PW, a);
      expect(held.status).toBe(401);
      expect(failureBody(held)).toEqual(expected);
      expect(held.hashes).toBe(1);
    });

    it("answers 503 busy as before when the password queue is full, and records the attempt as disabled", async () => {
      const u = await account();
      await setDisabled(u.id);
      const real = t.s.passwords;
      const full = new HashQueue(0, 0);
      t.s.passwords = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
        verify: () => full.run(async () => true),
        dummy: () => full.run(async () => undefined),
      });
      try {
        const r = await signIn(u.email, PW);
        expect(r.status).toBe(503);
        expect(r.body.error).toMatchObject({ code: "busy", details: { reason: "password_queue" } });
      } finally {
        t.s.passwords = real;
      }
      expect((await audits(u.id, "auth.login-denied")).map((x) => x.changes)).toEqual([{ reason: "disabled" }]);
    });

    it("takes the same hashes and database work before the answer, whatever the password and whether the account is disabled", async () => {
      const on = await account();
      const off = await account();
      await setDisabled(off.id);
      const paths = {
        unknown: await measured(`nobody-${++n}@nowhere.example`, PW),
        wrong: await measured(on.email, OTHER),
        disabledWrong: await measured(off.email, OTHER),
        disabledRight: await measured(off.email, PW),
      };
      expect(paths.disabledRight.status).toBe(403);
      for (const [name, p] of Object.entries(paths)) {
        expect(p.hashes, name).toBe(1);
        expect(p.beforeAnswer, name).toBeGreaterThan(0);
        expect(p.beforeAnswer, name).toBe(paths.unknown.beforeAnswer);
      }
      // After the answer, the known account's audit entry: the same work for a right and a wrong password.
      expect(paths.disabledRight.calls).toBe(paths.disabledWrong.calls);
      expect(paths.disabledWrong.calls).toBe(paths.wrong.calls);
    });

    it("checks the password of every account of an e-mail, disabled or not, so the hashes do not tell them apart", async () => {
      const email = `two-${++n}@shared.example`;
      await account("editor", PW, t.tenantId, email);
      const d = await account("editor", OTHER, await createTenant(t.sql, `Org two ${n}`), email);
      // Both enabled.
      expect((await measured(email, THIRD)).hashes).toBe(2);
      await setDisabled(d.id);
      const paths = {
        wrong: await measured(email, THIRD),
        rightForTheEnabledOne: await measured(email, PW),
        rightForTheDisabledOne: await measured(email, OTHER),
      };
      for (const [name, p] of Object.entries(paths)) expect(p.hashes, name).toBe(2);
      expect(paths.wrong.status).toBe(401);
      expect(paths.rightForTheEnabledOne.body.next).toBe("done");
      expect(failureBody(paths.rightForTheDisabledOne)).toEqual(DISABLED);
      expect(paths.rightForTheDisabledOne.beforeAnswer).toBe(paths.wrong.beforeAnswer);
      expect(paths.rightForTheDisabledOne.calls).toBe(paths.wrong.calls);
    });

    it("runs as many hashes when held off as the check would, disabled accounts included", async () => {
      const email = `held-${++n}@shared.example`;
      await account("editor", PW, t.tenantId, email);
      const d = await account("editor", OTHER, await createTenant(t.sql, `Org held ${n}`), email);
      await setDisabled(d.id);
      const a = ip();
      for (let i = 0; i < 10; i++) await signIn(email, THIRD, a);
      const held = await measured(email, OTHER, a);
      expect(held.status).toBe(401);
      expect(failureBody(held)).toEqual(await generic());
      expect(held.hashes).toBe(2);
    });

    it("counts a right password of a disabled account as a failed attempt, holds it like one, and records it as disabled", async () => {
      const u = await account();
      await setDisabled(u.id);
      const rows = async () =>
        (await t.sql<{ address: string; failures: number; held: boolean }[]>`
          SELECT address, failures, held_until IS NOT NULL AS held FROM console_sign_in_holds WHERE subject = ${signIns(t.s).subject(u.email)} ORDER BY address`).map((r) => ({ ...r, address: r.address === "*" ? "*" : "address" }));
      const read = async () => {
        const text = await (await t.app.request("/metrics")).text();
        return Object.fromEntries([...text.matchAll(/^ga_console_password_sign_ins_total\{outcome="([^"]+)"\} (\d+)$/gm)].map((m) => [m[1], Number(m[2])]));
      };
      const a = ip();
      const before = await read();
      expect((await signIn(u.email, PW, a)).status).toBe(403);
      const after = await read();
      // One more refusal in the public metrics, as for any failure.
      expect(Object.fromEntries(Object.keys(after).map((k) => [k, after[k]! - (before[k] ?? 0)]).filter(([, d]) => d !== 0))).toEqual({ refused: 1 });
      expect(await rows()).toEqual([{ address: "*", failures: 1, held: false }, { address: "address", failures: 1, held: false }]);
      for (let i = 0; i < 9; i++) expect((await signIn(u.email, PW, a)).status).toBe(403);
      // The 11th starts the hold: the one answer, even with the right password.
      const held = await signIn(u.email, PW, a);
      expect(held.status).toBe(401);
      expect(failureBody(held)).toEqual(await generic());
      expect((await audits(u.id, "auth.login-denied")).map((x) => x.changes)).toEqual(Array.from({ length: 10 }, () => ({ reason: "disabled" })));
      expect((await audits(u.id, "auth.locked")).map((x) => x.changes)).toEqual([{ cause: "password", seconds: 900 }]);
      // A disabled account is never mailed about holds.
      expect(t.mail.to(u.email)).toHaveLength(0);
    });

    it("signs in the enabled account that the password works for, and says disabled only when every account it works for is", async () => {
      const email = `orgs-${++n}@shared.example`;
      const beta = await createTenant(t.sql, `Beta ${n}`);
      const gamma = await createTenant(t.sql, `Gamma ${n}`);
      const a = await account("editor", PW, t.tenantId, email);
      const d = await account("editor", PW, beta, email);
      await setDisabled(d.id);
      // The same password for an enabled and a disabled account: the enabled one signs in.
      expect((await signIn(email, PW)).body).toMatchObject({ next: "done", user: { id: a.id } });
      // Asked in the disabled account's organization: only that account is checked.
      expect(failureBody(await signIn(email, PW, ip(), beta))).toEqual(DISABLED);
      // Two enabled accounts take it: the organization is asked, as before.
      await account("editor", PW, gamma, email);
      expect((await signIn(email, PW)).body.error.details.reason).toBe("tenant_required");
      // A password only the disabled account has.
      await t.sql`UPDATE console_users SET password_hash = ${await t.passwords.hash(OTHER)} WHERE id = ${d.id}`;
      expect(failureBody(await signIn(email, OTHER))).toEqual(DISABLED);
      // Every account it works for is disabled.
      await t.sql`UPDATE console_users SET disabled = true WHERE lower(email) = ${email}`;
      expect(failureBody(await signIn(email, PW))).toEqual(DISABLED);
      // A password none of them has: the one answer.
      expect(failureBody(await signIn(email, THIRD))).toEqual(await generic());
    });

    it("checks the enabled accounts first: a disabled one never takes the place of one that may sign in", async () => {
      const email = `six-${++n}@shared.example`;
      const made = [];
      for (let i = 0; i < 6; i++) made.push(await createTenant(t.sql, `Org six ${n}.${i}`));
      // In the order the accounts of an e-mail are read.
      const orgs = (await t.sql<{ id: string }[]>`SELECT id FROM tenants WHERE id IN ${t.sql(made)} ORDER BY id`).map((r) => r.id);
      const off = await account("editor", PW, orgs[0], email);
      await setDisabled(off.id);
      for (const org of orgs.slice(1, 5)) await account("editor", OTHER, org, email);
      const last = await account("editor", THIRD, orgs[5], email);
      const before = t.passwords.count;
      expect((await signIn(email, THIRD)).body).toMatchObject({ next: "done", user: { id: last.id } });
      expect(t.passwords.count - before).toBe(5);
    });

    it("signs in as before once enabled again, second factor included", async () => {
      const u = await account("editor");
      await t.sql`UPDATE console_users SET totp_secret_enc = 'v1.x.y.z' WHERE id = ${u.id}`;
      const owner = await account("admin");
      for (const p of [u, owner]) {
        await setDisabled(p.id);
        expect(failureBody(await signIn(p.email, PW))).toEqual(DISABLED);
        await setDisabled(p.id, false);
      }
      expect((await signIn(u.email, PW)).body).toEqual({ next: "second-factor", pending: expect.any(String), methods: ["totp"] });
      // An admin without a second factor sets one up first, as before.
      expect((await signIn(owner.email, PW)).body).toEqual({ next: "setup", pending: expect.any(String), postponable: false, dueAt: null });
    });

    it("sends no set-password link to a disabled account, with the same answer as for any e-mail", async () => {
      const u = await account();
      await setDisabled(u.id);
      const r = await t.auth("/auth/forgot-password", { email: u.email }, { ip: ip() });
      expect(r.status).toBe(202);
      expect(r.body).toBeNull();
      await backgroundIdle();
      expect(t.mail.to(u.email)).toHaveLength(0);
      expect(await audits(u.id, "auth.password-reset-requested")).toHaveLength(0);
    });

    it("leaves admin keys as they are: a key works, a wrong one gets its own answer", async () => {
      const u = await account();
      await setDisabled(u.id);
      expect((await t.admin("GET", "/me")).body).toMatchObject({ type: "api_key" });
      const wrong = await t.call("ga_admin_not_a_key_0000000000000000000000", "GET", "/me");
      expect(wrong.status).toBe(401);
      expect(wrong.body.error).toEqual({ code: "invalid_key", message: "this key is not valid: check it, or ask for a new one", requestId: expect.any(String) });
    });
  });

  describe("signing in", () => {
    it("gives an editor a console session, recorded with its method", async () => {
      const u = await account("editor");
      const r = await signIn(u.email.toUpperCase(), PW);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ next: "done", token: expect.stringMatching(/^ga_cs_/), user: { id: u.id, password: true, secondFactors: [] } });
      expect((await t.call(r.body.token, "GET", "/me")).status).toBe(200);
      const [s] = await t.sql<{ method: string; factor: string | null }[]>`SELECT method, factor FROM console_sessions WHERE token_hash = ${sha256(r.body.token)}`;
      expect(s).toEqual({ method: "password", factor: null });
      expect((await audits(u.id, "auth.login")).map((a) => a.changes)).toEqual([{ method: "password", factor: null }]);
    });

    it("sends owners and admins without a second factor to its setup, postponable only within their grace", async () => {
      for (const role of ["owner", "admin"] as const) {
        const u = await account(role);
        const r = await signIn(u.email, PW);
        expect(r.body).toEqual({ next: "setup", pending: expect.any(String), postponable: false, dueAt: null });
        // Only its hash is stored.
        expect(await t.sql`SELECT 1 FROM console_pending_sign_ins WHERE token_hash = ${sha256(r.body.pending)}`).toHaveLength(1);
        expect(await t.sql`SELECT 1 FROM console_pending_sign_ins WHERE position(${r.body.pending}::bytea in token_hash) > 0`).toHaveLength(0);
        // The pending sign-in opens nothing else.
        expect((await t.call(r.body.pending, "GET", "/me")).status).toBe(401);
        const due = new Date(Date.now() + 3 * 86400_000);
        await t.sql`UPDATE console_users SET second_factor_due_at = ${due} WHERE id = ${u.id}`;
        expect((await signIn(u.email, PW)).body).toMatchObject({ next: "setup", postponable: true, dueAt: due.toISOString() });
      }
    });

    it("asks for the second factor of an account that has one", async () => {
      const u = await account("editor");
      await t.sql`UPDATE console_users SET totp_secret_enc = 'v1.x.y.z' WHERE id = ${u.id}`;
      expect((await signIn(u.email, PW)).body).toEqual({ next: "second-factor", pending: expect.any(String), methods: ["totp"] });
      expect(await t.sql`SELECT 1 FROM console_sessions WHERE user_id = ${u.id} AND method = 'password'`).toHaveLength(0);
    });

    it("asks for the organization when one e-mail and password work in two", async () => {
      const email = "twice@shared.example";
      const beta = await createTenant(t.sql, "Beta");
      await account("editor", PW, t.tenantId, email);
      const b = await account("editor", PW, beta, email);
      const r = await signIn(email, PW);
      expect(r.status).toBe(409);
      expect(r.body.error.details.reason).toBe("tenant_required");
      expect((await signIn(email, PW, ip(), beta)).body).toMatchObject({ next: "done", user: { id: b.id } });
    });

    it("writes the sign-in's audit entry with the session: no entry, no session", async () => {
      const u = await account("editor");
      await t.sql.unsafe(`
        CREATE FUNCTION refuse_login_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.action = 'auth.login' THEN RAISE EXCEPTION 'audit store refused'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER refuse_login BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION refuse_login_audit();`);
      try {
        expect((await signIn(u.email, PW)).status).toBe(500);
      } finally {
        await t.sql.unsafe("DROP TRIGGER refuse_login ON audit_log; DROP FUNCTION refuse_login_audit();");
      }
      expect(await t.sql`SELECT 1 FROM console_sessions WHERE user_id = ${u.id} AND method = 'password'`).toHaveLength(0);
    });

    it("signs in with a password stored under older parameters, and stores it again under today's", async () => {
      const u = await t.user("editor");
      const older = new PasswordHasher({ params: { ...t.passwords.params, passes: t.passwords.params.passes + 1 } });
      try {
        await t.sql`UPDATE console_users SET password_hash = ${await older.hash(PW)} WHERE id = ${u.id}`;
      } finally {
        await older.close();
      }
      expect((await signIn(u.email, PW)).body.next).toBe("done");
      const [row] = await t.sql<{ password_hash: string }[]>`SELECT password_hash FROM console_users WHERE id = ${u.id}`;
      expect(t.passwords.needsRehash(row!.password_hash)).toBe(false);
      expect(await t.passwords.verify(row!.password_hash, PW)).toBe(true);
    });
  });

  describe("holds", () => {
    it("holds one address off after 10 failures, while the right password from another address signs in", async () => {
      const u = await account("editor");
      const a = ip();
      for (let i = 0; i < 10; i++) expect((await signIn(u.email, OTHER, a)).status).toBe(401);
      // The 11th attempt in a row starts the hold: refused, even with the right password.
      expect((await signIn(u.email, PW, a)).status).toBe(401);
      expect((await signIn(u.email, PW, a)).status).toBe(401);
      expect((await signIn(u.email, PW, ip())).body.next).toBe("done");
      expect((await audits(u.id, "auth.locked")).map((x) => x.changes)).toEqual([{ cause: "password", seconds: 900 }]);
      expect((await audits(u.id, "auth.locked"))[0]!.ip).toBe(a);
      // The team list shows the mark; Unlock clears it and lets the address in.
      expect((await t.admin("GET", "/users")).body.find((x: { id: string }) => x.id === u.id).signInHeld).toBe(true);
      expect((await t.admin("POST", `/users/${u.id}/unlock`)).status).toBe(204);
      expect((await t.admin("GET", "/users")).body.find((x: { id: string }) => x.id === u.id).signInHeld).toBe(false);
      expect((await signIn(u.email, PW, a)).body.next).toBe("done");
      expect(await t.sql`SELECT 1 FROM audit_log WHERE action = 'users.unlocked' AND target_id = ${u.id}`).toHaveLength(1);
    });

    /** Runs `fn` with the server's password checks going through `queue` (the hasher's own work is unchanged). */
    const withQueue = async <T>(queue: HashQueue, fn: () => Promise<T>): Promise<T> => {
      const real = t.s.passwords;
      t.s.passwords = Object.assign(Object.create(Object.getPrototypeOf(real)), real, { queue });
      try {
        return await fn();
      } finally {
        t.s.passwords = real;
      }
    };

    it("holds a burst of attempts sent at the same moment after the first 10", async () => {
      const u = await account("editor");
      const a = ip();
      // A queue with room for the whole burst: what a full one answers is the next test's.
      const answers = await withQueue(new HashQueue(2, 50), () =>
        Promise.all(Array.from({ length: 20 }, () => t.auth("/auth/password", { email: u.email, password: OTHER }, { ip: a }))),
      );
      // Any other answer, with its status and error, so a failure says what came back.
      expect(answers.filter((r) => r.status !== 401).map((r) => ({ status: r.status, error: r.body?.error }))).toEqual([]);
      await backgroundIdle();
      expect(await audits(u.id, "auth.login-denied")).toHaveLength(10);
      expect((await audits(u.id, "auth.locked")).map((x) => x.changes)).toEqual([{ cause: "password", seconds: 900 }]);
      expect((await signIn(u.email, PW, a)).status).toBe(401);
      expect((await signIn(u.email, PW, ip())).body.next).toBe("done");
    });

    it("counts and records a burst the full password queue refused, and holds it after the first 10", async () => {
      const u = await account("editor");
      const a = ip();
      // No room at all (as a burst on the WebAssembly hasher, 1 running and 10 waiting, meets in the end): every answer is
      // 503 busy, never 500, and every attempt still counts, with its audit entry and the hold's.
      const answers = await withQueue(new HashQueue(0, 0), () =>
        Promise.all(Array.from({ length: 20 }, () => t.auth("/auth/password", { email: u.email, password: OTHER }, { ip: a }))),
      );
      expect(new Set(answers.map((r) => `${r.status} ${r.body?.error?.details?.reason}`))).toEqual(new Set(["503 password_queue"]));
      await backgroundIdle();
      expect((await audits(u.id, "auth.login-denied")).map((x) => x.changes)).toEqual(Array.from({ length: 10 }, () => ({ reason: "busy" })));
      expect((await audits(u.id, "auth.locked")).map((x) => x.changes)).toEqual([{ cause: "password", seconds: 900 }]);
      expect((await signIn(u.email, PW, a)).status).toBe(401);
      expect((await signIn(u.email, PW, ip())).body.next).toBe("done");
    });

    it("makes the fixed hash for unknown e-mails again when a full queue refused it", async () => {
      const h = new PasswordHasher({ params: t.passwords.params });
      const open = h.queue;
      const set = (q: HashQueue) => ((h as unknown as { queue: HashQueue }).queue = q);
      try {
        // Made when the hasher was created: as if that had failed, it is made at the first use.
        await h.dummy(PW);
        (h as unknown as { dummyHash: Promise<string> | null }).dummyHash = null;
        set(new HashQueue(0, 0));
        await expect(h.dummy(PW)).rejects.toMatchObject({ status: 503 });
        // The queue has room again: an unknown e-mail answers as a known one does, not 503 for good.
        set(open);
        await expect(h.dummy(PW)).resolves.toBeUndefined();
      } finally {
        await h.close();
      }
    });

    it("makes the fixed hash for unknown e-mails when it starts: the first unknown e-mail takes one hash, as a known one does", async () => {
      const h = new PasswordHasher({ params: t.passwords.params });
      try {
        const runs = vi.spyOn(h.queue, "run");
        await h.dummy(PW);
        expect(runs).toHaveBeenCalledTimes(1);
      } finally {
        await h.close();
      }
    });

    it("signs in when the queue is full at the rehash, and stores today's hash at a later sign-in", async () => {
      const u = await t.user("editor");
      const older = new PasswordHasher({ params: { ...t.passwords.params, passes: t.passwords.params.passes + 1 } });
      try {
        await t.sql`UPDATE console_users SET password_hash = ${await older.hash(PW)} WHERE id = ${u.id}`;
      } finally {
        await older.close();
      }
      const stored = async () => (await t.sql<{ password_hash: string }[]>`SELECT password_hash FROM console_users WHERE id = ${u.id}`)[0]!.password_hash;
      const before = await stored();
      const real = t.s.passwords;
      t.s.passwords = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
        hash: () => Promise.reject(new ApiError(ErrorCode.Busy, "the server is busy checking passwords; try again in a moment", { reason: "password_queue" }, 1, 503)),
      });
      try {
        const r = await signIn(u.email, PW);
        expect(r.status, r.body?.error?.details?.reason).toBe(200);
        expect(r.body.next).toBe("done");
      } finally {
        t.s.passwords = real;
      }
      expect((await stored()) === before, "the hash waits for a later sign-in").toBe(true);
      expect((await signIn(u.email, PW)).body.next).toBe("done");
      expect(t.passwords.needsRehash(await stored())).toBe(false);
    });

    it("answers 503 with Retry-After when the database ended a transaction to be tried again (deadlock, serialization)", async () => {
      const u = await account();
      for (const code of ["40P01", "40001"]) {
        const spy = vi.spyOn(signIns(t.s), "signIn").mockRejectedValueOnce(Object.assign(new Error("deadlock detected"), { name: "PostgresError", code }));
        try {
          const r = await signIn(u.email, PW);
          expect(r.status, code).toBe(503);
          expect(r.headers.get("retry-after"), code).toBe("1");
          expect(r.body.error, code).toMatchObject({ code: "busy", details: { reason: "retry" } });
        } finally {
          spy.mockRestore();
        }
      }
      expect((await signIn(u.email, PW)).body.next).toBe("done");
    });

    it("does not count attempts refused while held off", async () => {
      const u = await account("editor");
      const a = ip();
      for (let i = 0; i < 11; i++) await signIn(u.email, OTHER, a);
      for (let i = 0; i < 5; i++) await signIn(u.email, OTHER, a);
      // The hold ends: the address has its 10 attempts again, the refused ones not counted.
      await t.sql`UPDATE console_sign_in_holds SET held_until = now() - interval '1 second' WHERE held_until IS NOT NULL`;
      for (let i = 0; i < 9; i++) await signIn(u.email, OTHER, a);
      expect((await signIn(u.email, PW, a)).body.next).toBe("done");
    });

    it("runs as many hashes when held off as a check would, for an e-mail in two organizations too", async () => {
      const email = "held-twice@shared.example";
      await account("editor", PW, t.tenantId, email);
      await account("editor", PW, await createTenant(t.sql, "Gamma"), email);
      const a = ip();
      for (let i = 0; i < 11; i++) await signIn(email, OTHER, a);
      const before = t.passwords.count;
      expect((await signIn(email, PW, a)).status).toBe(401);
      expect(t.passwords.count - before).toBe(2);
    });

    it("does not let another organization see or clear the holds of an e-mail it shares", async () => {
      const email = "shared-holds@victim.example";
      const victimOrg = await createTenant(t.sql, "Victim");
      await account("editor", PW, victimOrg, email);
      const a = ip();
      for (let i = 0; i < 11; i++) await signIn(email, OTHER, a);
      // Acme invites someone with the same e-mail.
      const mine = await account("editor", "another long sentence nobody guesses", t.tenantId, email);
      // Shown as held, as for any e-mail (the list does not tell a shared e-mail apart), but not cleared.
      const listed = (await t.admin("GET", "/users")).body.find((x: { id: string }) => x.id === mine.id);
      expect(listed.signInHeld).toBe(true);
      // Unlock answers as for any e-mail, and the shared holds stay.
      expect((await t.admin("POST", `/users/${mine.id}/unlock`)).status).toBe(204);
      // A password set with a link in Acme does not clear them either.
      const { token } = await issueLink(t.sql, mine.id, "reset", "test");
      expect((await t.auth("/auth/password-link", { token, password: "a third sentence for the shared e-mail" }, { ip: ip() })).status).toBe(200);
      expect((await signIn(email, PW, a)).status).toBe(401);
    });

    it("writes nothing for attempts refused while held off", async () => {
      const u = await account("editor");
      const a = ip();
      for (let i = 0; i < 11; i++) await signIn(u.email, OTHER, a);
      for (let i = 0; i < 5; i++) await signIn(u.email, OTHER, a);
      expect(await audits(u.id, "auth.login-denied")).toHaveLength(10);
      expect(await audits(u.id, "auth.locked")).toHaveLength(1);
    });

    it("starts counting again after a sign-in from the same address", async () => {
      const u = await account("editor");
      const a = ip();
      for (let i = 0; i < 9; i++) await signIn(u.email, OTHER, a);
      expect((await signIn(u.email, PW, a)).body.next).toBe("done");
      for (let i = 0; i < 9; i++) await signIn(u.email, OTHER, a);
      expect((await signIn(u.email, PW, a)).body.next).toBe("done");
    });

    it("does not count a password that another account with the same e-mail accepted", async () => {
      const email = "two-orgs@shared.example";
      const beta = await createTenant(t.sql, "Beta");
      await account("editor", PW, t.tenantId, email);
      const b = await account("editor", OTHER, beta, email);
      const a = ip();
      for (let i = 0; i < 10; i++) expect((await signIn(email, PW, a)).body.next).toBe("done");
      expect((await signIn(email, OTHER, a)).body).toMatchObject({ next: "done", user: { id: b.id } });
    });

    it("slows every address to one try a minute after 100 failures in an hour, without locking anyone out", async () => {
      const u = await account("editor");
      for (let addr = 0; addr < 12; addr++) {
        const a = ip();
        for (let i = 0; i < 9; i++) expect((await signIn(u.email, OTHER, a)).status).toBe(401);
      }
      // A new address gets one try a minute: the second one is refused even with the right password.
      const c = ip();
      expect((await signIn(u.email, OTHER, c)).status).toBe(401);
      expect((await signIn(u.email, PW, c)).status).toBe(401);
      // Not a lock: another address's one try with the right password signs in.
      expect((await signIn(u.email, PW, ip())).body.next).toBe("done");
      // One try a minute means one: two at the same moment from a new address, one gets through.
      const d = ip();
      const both = await Promise.all([t.auth("/auth/password", { email: u.email, password: PW }, { ip: d }), t.auth("/auth/password", { email: u.email, password: PW }, { ip: d })]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
      expect((await audits(u.id, "auth.locked")).map((x) => x.changes)).toContainEqual({ cause: "password", slowDown: true });
      expect((await t.admin("GET", "/users")).body.find((x: { id: string }) => x.id === u.id).signInHeld).toBe(true);
    });

    it("tells the account's owner by e-mail, at most once a day, and never an unknown, disabled or password-less address", async () => {
      const u = await account("editor");
      const ua = "Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Visit https://phish.example now";
      for (const a of [ip(), ip()]) for (let i = 0; i < 11; i++) await t.auth("/auth/password", { email: u.email, password: OTHER }, { ip: a, userAgent: ua });
      await backgroundIdle();
      expect(t.mail.to(u.email)).toHaveLength(1);
      expect(t.mail.to(u.email)[0]!.subject).toMatch(/held off/);
      expect(t.mail.to(u.email)[0]!.text).toMatch(/10\.20\.\d+\.\*/);
      // The browser is named from a fixed list; text a sender put in it never reaches the e-mail.
      expect(t.mail.to(u.email)[0]!.text).toContain("Chrome, Windows");
      expect(t.mail.to(u.email)[0]!.text).not.toContain("phish");
      const off = await account("editor");
      await t.sql`UPDATE console_users SET disabled = true WHERE id = ${off.id}`;
      // Single sign-on only (no password): attempts are held, nobody is mailed.
      const sso = await t.user("editor");
      const unknown = "ghost@acme.example";
      const a = ip();
      const [b, c] = [ip(), ip()];
      for (let i = 0; i < 11; i++) {
        await signIn(sso.email, PW, a);
        await signIn(unknown, PW, b);
        await signIn(off.email, OTHER, c);
      }
      await backgroundIdle();
      expect(t.mail.to(sso.email)).toHaveLength(0);
      expect(t.mail.to(unknown)).toHaveLength(0);
      expect(t.mail.to(off.email)).toHaveLength(0);
      expect(await audits(off.id, "auth.locked")).toHaveLength(1);
    });
  });

  describe("set-password links", () => {
    const linkOf = (text: string) => /#\/set-password\?token=([\w-]+)/.exec(text)?.[1] ?? null;

    it("e-mails an invitation, which sets the password once and then signs in", async () => {
      const u = await t.user("editor");
      const r = await t.admin("POST", `/users/${u.id}/password-link`, { purpose: "invite" });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ expiresAt: expect.any(String), sent: true });
      expect(Date.parse(r.body.expiresAt) - Date.now()).toBeGreaterThan(71 * 3600_000);
      const mail = t.mail.to(u.email)[0]!;
      expect(mail.text).toContain("https://console.example.com/admin/#/set-password?token=");
      const token = linkOf(mail.text)!;
      secrets.add(token);
      // Only its hash is stored.
      const [row] = await t.sql<{ token_hash: Buffer }[]>`SELECT token_hash FROM console_password_links WHERE user_id = ${u.id}`;
      expect(row!.token_hash.equals(sha256(token))).toBe(true);
      expect(await t.sql`SELECT 1 FROM console_password_links WHERE position(${token}::bytea in token_hash) > 0`).toHaveLength(0);
      const check = await t.auth("/auth/password-link/check", { token }, { ip: ip() });
      expect(check.body).toEqual({ email: u.email, organisation: "Acme", purpose: "invite", expiresAt: r.body.expiresAt });
      const set = await t.auth("/auth/password-link", { token, password: PW }, { ip: ip() });
      expect(set.body).toMatchObject({ next: "done", user: { id: u.id, password: true } });
      // Setting it ended the session single sign-on had opened.
      expect((await t.call(u.token, "GET", "/me")).status).toBe(401);
      expect((await t.auth("/auth/password-link", { token, password: OTHER }, { ip: ip() })).status).toBe(410);
      expect((await signIn(u.email, PW)).body.next).toBe("done");
      expect((await audits(u.id, "auth.password-set")).map((x) => x.changes)).toEqual([{ purpose: "invite" }]);
    });

    it("lets a link work for one of two requests at the same moment", async () => {
      const u = await t.user("editor");
      await t.admin("POST", `/users/${u.id}/password-link`, { purpose: "invite" });
      const token = linkOf(t.mail.to(u.email)[0]!.text)!;
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      const holder = t.sql.begin(async (tx) => {
        await tx`SELECT 1 FROM console_password_links WHERE user_id = ${u.id} FOR UPDATE`;
        await released;
      });
      const one = t.auth("/auth/password-link", { token, password: PW }, { ip: ip() });
      const two = t.auth("/auth/password-link", { token, password: OTHER }, { ip: ip() });
      try {
        await lockWaiters(t.sql, 2);
      } finally {
        release();
      }
      await holder;
      expect([(await one).status, (await two).status].sort()).toEqual([200, 410]);
    });

    it("gives a working link after one that was used", async () => {
      const u = await t.user("editor");
      const first = await issueLink(t.sql, u.id, "invite", "test");
      expect((await t.auth("/auth/password-link", { token: first.token, password: PW }, { ip: ip() })).status).toBe(200);
      const second = await issueLink(t.sql, u.id, "reset", "test");
      expect((await t.auth("/auth/password-link/check", { token: second.token }, { ip: ip() })).status).toBe(200);
    });

    it("ends older links, and refuses expired ones", async () => {
      const u = await t.user("editor");
      await t.admin("POST", `/users/${u.id}/password-link`, { purpose: "invite", send: false });
      const first = (await t.admin("POST", `/users/${u.id}/password-link`, { purpose: "invite", send: false })).body.url as string;
      const second = (await t.admin("POST", `/users/${u.id}/password-link`, { purpose: "invite", send: false })).body.url as string;
      const tok = (url: string) => new URL(url.replace("#/set-password", "set-password")).searchParams.get("token")!;
      expect((await t.auth("/auth/password-link/check", { token: tok(first) }, { ip: ip() })).status).toBe(410);
      expect((await t.auth("/auth/password-link/check", { token: tok(second) }, { ip: ip() })).status).toBe(200);
      await t.sql`UPDATE console_password_links SET expires_at = now() - interval '1 second' WHERE user_id = ${u.id}`;
      expect((await t.auth("/auth/password-link/check", { token: tok(second) }, { ip: ip() })).status).toBe(410);
      const expired = await t.auth("/auth/password-link", { token: tok(second), password: PW }, { ip: ip() });
      expect(expired.status).toBe(410);
      expect(expired.body.error.details.reason).toBe("link_invalid");
    });

    it("keeps one link per person when two are made at the same moment", async () => {
      const u = await t.user("editor");
      const made = await Promise.all([1, 2, 3].map(() => t.admin("POST", `/users/${u.id}/password-link`, { purpose: "invite", send: false })));
      expect(made.map((r) => r.status)).toEqual([200, 200, 200]);
      const tok = (url: string) => new URL(url.replace("#/set-password", "set-password")).searchParams.get("token")!;
      const valid = [];
      for (const r of made) if ((await t.auth("/auth/password-link/check", { token: tok(r.body.url) }, { ip: ip() })).status === 200) valid.push(r);
      expect(valid).toHaveLength(1);
    });

    it("refuses a link whose person was disabled or whose organization was suspended", async () => {
      for (const change of ["disabled", "suspended"] as const) {
        const org = await createTenant(t.sql, `Org link ${change}`);
        const u = await t.user("editor", undefined, org);
        const { token } = await issueLink(t.sql, u.id, "invite", "test");
        await (change === "disabled" ? t.sql`UPDATE console_users SET disabled = true WHERE id = ${u.id}` : t.sql`UPDATE tenants SET status = 'suspended' WHERE id = ${org}`);
        expect((await t.auth("/auth/password-link/check", { token }, { ip: ip() })).status, change).toBe(410);
        expect((await t.auth("/auth/password-link", { token, password: PW }, { ip: ip() })).status, change).toBe(410);
      }
    });

    for (const change of ["disabled", "passwords off"] as const) {
      it(`refuses the link when the person is ${change} while it is being used`, async () => {
        const u = await t.user("editor");
        const url = (await t.admin("POST", `/users/${u.id}/password-link`, { purpose: "invite", send: false })).body.url;
        const token = new URL(url.replace("#/set-password", "set-password")).searchParams.get("token")!;
        let release!: () => void;
        const released = new Promise<void>((r) => (release = r));
        const holder = t.sql.begin(async (tx) => {
          await tx`SELECT 1 FROM console_users WHERE id = ${u.id} FOR UPDATE`;
          await released;
          if (change === "disabled") await tx`UPDATE console_users SET disabled = true WHERE id = ${u.id}`;
          else await tx`UPDATE tenants SET local_passwords = false WHERE id = ${t.tenantId}`;
        });
        const r = t.auth("/auth/password-link", { token, password: PW }, { ip: ip() });
        try {
          await lockWaiters(t.sql, 1);
        } finally {
          release();
        }
        await holder;
        try {
          expect((await r).status).toBe(410);
          expect(await t.sql`SELECT 1 FROM console_sessions WHERE user_id = ${u.id} AND method = 'password'`).toHaveLength(0);
        } finally {
          await t.sql`UPDATE tenants SET local_passwords = true WHERE id = ${t.tenantId}`;
        }
      });
    }

    it("hands the link to the admin only when it was not e-mailed", async () => {
      const u = await t.user("editor");
      const kept = await t.admin("POST", `/users/${u.id}/password-link`, { purpose: "invite", send: false });
      expect(kept.body).toEqual({ expiresAt: expect.any(String), sent: false, url: expect.stringMatching(/^https:\/\/console\.example\.com\/admin\/#\/set-password\?token=/) });
      t.mail.fail = true;
      const failed = await t.admin("POST", `/users/${u.id}/password-link`, { purpose: "invite" });
      expect(failed.body).toMatchObject({ sent: false, url: expect.any(String) });
      // The audit entry keeps what was asked, never the link.
      const [entry] = await t.sql<{ changes: unknown }[]>`SELECT changes FROM audit_log WHERE action = 'users.password-link' AND target_id = ${u.id} ORDER BY id DESC LIMIT 1`;
      expect(entry!.changes).toEqual({ purpose: "invite" });
      secrets.add(kept.body.url).add(failed.body.url);
    });

    it("gives a reset link only to someone with a password, and only by whoever manages them", async () => {
      const none = await t.user("editor");
      const r = await t.admin("POST", `/users/${none.id}/password-link`, { purpose: "reset" });
      expect(r.status).toBe(409);
      expect(r.body.error.details.reason).toBe("no_password");
      // Someone with a password gets a reset (30 minutes), not a 72-hour invitation.
      const has = await account("editor");
      const inv = await t.admin("POST", `/users/${has.id}/password-link`, { purpose: "invite" });
      expect(inv.status).toBe(409);
      expect(inv.body.error.details.reason).toBe("has_password");
      const owner = await account("owner");
      const admin = await t.user("admin");
      expect((await t.call(admin.token, "POST", `/users/${owner.id}/password-link`, { purpose: "reset" })).status).toBe(403);
      expect((await t.call(admin.token, "POST", `/users/${admin.id}/password-link`, { purpose: "invite" })).status).toBe(400);
      const editor = await t.user("editor");
      expect((await t.call(editor.token, "POST", `/users/${admin.id}/password-link`, { purpose: "invite" })).status).toBe(403);
    });

    it("names the rule a new password breaks, and the link still works after", async () => {
      const u = await t.user("editor", "carla.bianchi@acme.example");
      const { url } = (await t.admin("POST", `/users/${u.id}/password-link`, { purpose: "invite", send: false })).body;
      const token = new URL(url.replace("#/set-password", "set-password")).searchParams.get("token")!;
      for (const [password, rule] of [["too short", "too_short"], ["carla.bianchi is my name", "contains_email"], ["1qaz2wsx3edc4rfv", "common"], ["we at acme corporation", "contains_org"]]) {
        const r = await t.auth("/auth/password-link", { token, password }, { ip: ip() });
        expect(r.status, password).toBe(400);
        expect(r.body.error.details).toEqual({ reason: "password_rule", rule });
      }
      expect((await t.auth("/auth/password-link", { token, password: PW }, { ip: ip() })).status).toBe(200);
    });

    it("never skips the second factor, and ends holds and sessions", async () => {
      const u = await account("editor");
      await t.sql`UPDATE console_users SET totp_secret_enc = 'v1.x.y.z' WHERE id = ${u.id}`;
      const a = ip();
      // A sign-in waiting for its code, then a hold.
      expect((await signIn(u.email, PW, a)).body.next).toBe("second-factor");
      for (let i = 0; i < 11; i++) await signIn(u.email, OTHER, a);
      const { url } = (await t.admin("POST", `/users/${u.id}/password-link`, { purpose: "reset", send: false })).body;
      const token = new URL(url.replace("#/set-password", "set-password")).searchParams.get("token")!;
      const set = await t.auth("/auth/password-link", { token, password: OTHER }, { ip: a });
      expect(set.body).toEqual({ next: "second-factor", pending: expect.any(String), methods: ["totp"] });
      expect(await t.sql`SELECT 1 FROM console_sign_in_holds WHERE subject = ${signIns(t.s).subject(u.email)}`).toHaveLength(0);
      // The sign-in that waited before the new password is gone; only the new one remains.
      expect(await t.sql`SELECT 1 FROM console_pending_sign_ins WHERE user_id = ${u.id}`).toHaveLength(1);
      expect((await signIn(u.email, OTHER, a)).body.next).toBe("second-factor");
    });
  });

  describe("forgot password", () => {
    const forgot = (email: string, from = ip()) => t.auth("/auth/forgot-password", { email }, { ip: from });

    it("answers 202 at once and sends the link afterwards, only to an account with a password", async () => {
      const u = await account("editor");
      const sso = await t.user("editor");
      t.mail.holding = true;
      try {
        const r = await Promise.race([forgot(u.email), new Promise<"waited">((res) => setTimeout(() => res("waited"), 3000))]);
        expect(r).not.toBe("waited");
        expect((r as { status: number }).status).toBe(202);
      } finally {
        t.mail.release();
      }
      await backgroundIdle();
      const mail = t.mail.to(u.email);
      expect(mail).toHaveLength(1);
      expect(mail[0]!.text).toMatch(/30 minutes/);
      const token = /token=([\w-]+)/.exec(mail[0]!.text)![1]!;
      secrets.add(token);
      expect((await t.auth("/auth/password-link", { token, password: OTHER }, { ip: ip() })).body.next).toBe("done");
      expect((await signIn(u.email, PW)).status).toBe(401);
      for (const email of [sso.email, "nobody@acme.example"]) expect((await forgot(email)).status).toBe(202);
      await backgroundIdle();
      expect(t.mail.to(sso.email)).toHaveLength(0);
      expect(t.mail.to("nobody@acme.example")).toHaveLength(0);
      expect(await audits(u.id, "auth.password-reset-requested")).toHaveLength(1);
    });

    it("writes the e-mail in the installation's language when the console has it, otherwise in English", async () => {
      const before = defaultLanguage();
      try {
        for (const [language, subject] of [["it", /^Nuova password per la console di /], ["zh", /控制台设置新密码$/], ["de", /^Set a new password for the /]] as const) {
          setDefaultLanguage(language);
          const u = await account("editor");
          expect((await forgot(u.email)).status).toBe(202);
          await backgroundIdle();
          expect(t.mail.to(u.email)[0]?.subject, language).toMatch(subject);
        }
      } finally {
        setDefaultLanguage(before);
      }
    });

    it("counts the per-address limit before answering", async () => {
      const u = await account("editor");
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => (locked = r));
      const holder = t.sql.begin(async (tx) => {
        await tx`LOCK TABLE rate_limits IN EXCLUSIVE MODE`;
        locked();
        await released;
      });
      await isLocked;
      const r = forgot(u.email);
      try {
        expect(await Promise.race([r.then(() => "answered"), new Promise((res) => setTimeout(() => res("waiting"), 500))])).toBe("waiting");
      } finally {
        release();
      }
      await holder;
      expect((await r).status).toBe(202);
    });

    it("mails at most 10 times an hour for one address", async () => {
      const from = ip();
      const people = [];
      for (let i = 0; i < 11; i++) people.push(await account("editor", PW, t.tenantId, `forgot-${i}@acme.example`));
      for (const p of people) expect((await forgot(p.email, from)).status).toBe(202);
      await backgroundIdle();
      expect(people.filter((p) => t.mail.to(p.email).length > 0)).toHaveLength(10);
    });

    it("mails one account at most 3 times an hour", async () => {
      const u = await account("editor");
      for (let i = 0; i < 4; i++) expect((await forgot(u.email)).status).toBe(202);
      await backgroundIdle();
      expect(t.mail.to(u.email)).toHaveLength(3);
    });
  });

  it("keeps passwords, codes and link tokens out of the audit log", async () => {
    await backgroundIdle();
    const rows = await t.sql<{ text: string }[]>`SELECT coalesce(changes::text, '') || ' ' || coalesce(actor_name, '') AS text FROM audit_log`;
    expect(rows.length).toBeGreaterThan(10);
    const all = rows.map((r) => r.text).join("\n");
    for (const s of secrets) {
      const token = s.includes("token=") ? new URL(s.replace("#/set-password", "set-password")).searchParams.get("token")! : s;
      expect(all.includes(token), "a secret in the audit log").toBe(false);
    }
  });
});
