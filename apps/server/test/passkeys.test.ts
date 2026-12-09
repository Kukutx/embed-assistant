/**
 * Passkeys as a second factor, against Postgres (TEST_DATABASE_URL; the schema is dropped and recreated),
 * with a software authenticator: origin and relying party, counters, single-use challenges, whose
 * credential it is, other hosts, setup at sign-in and My account.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLoginCode, redeemLoginCode } from "../src/auth/console.js";
import { backgroundIdle } from "../src/lib/background.js";
import { sha256 } from "../src/lib/crypto.js";
import { consoleApp, lockWaiters, ORIGIN, type ConsoleApp } from "./fixtures/consoleApp.js";
import { SoftAuthenticator } from "./fixtures/softAuthenticator.js";
import { secondFactorService } from "../src/http/routes/secondFactor.js";

const DB = process.env.TEST_DATABASE_URL;
const PW = "a quiet bookshelf in the corner";
const RP = new URL(ORIGIN).hostname;

describe.skipIf(!DB)("passkeys (postgres)", () => {
  let t: ConsoleApp;
  let n = 0;
  const ip = () => {
    n++;
    return `10.40.${Math.floor(n / 250)}.${(n % 250) + 1}`;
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
  });

  const post = async (path: string, body: unknown) => {
    const r = await t.auth(path, body, { ip: ip() });
    await backgroundIdle();
    return r;
  };
  const person = async (role: "owner" | "admin" | "editor" = "admin") => {
    const u = await t.user(role);
    await t.sql`UPDATE console_users SET password_hash = ${await t.passwords.hash(PW)} WHERE id = ${u.id}`;
    return u;
  };
  const signIn = async (email: string) => (await post("/auth/password", { email, password: PW })).body;

  /** An admin who set up a passkey at sign-in; returns the authenticator and the session. */
  async function withPasskey(role: "owner" | "admin" = "admin") {
    const u = await person(role);
    const step = await signIn(u.email);
    expect(step.next).toBe("setup");
    const options = (await post("/auth/setup/passkey/options", { pending: step.pending })).body;
    expect(options.rp).toEqual({ name: "Acme", id: RP });
    expect(options.authenticatorSelection).toMatchObject({ residentKey: "preferred", userVerification: "preferred" });
    const key = new SoftAuthenticator(RP, ORIGIN);
    const done = await post("/auth/setup/passkey", { pending: step.pending, response: key.register(options), name: "Work laptop" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ next: "done", user: { secondFactors: ["passkey"] } });
    expect(done.body.recoveryCodes).toHaveLength(10);
    return { ...u, key, token: done.body.token as string, codes: done.body.recoveryCodes as string[] };
  }

  /** Adds a passkey in My account; returns its authenticator. */
  async function addKey(token: string, name = "Second") {
    const options = (await t.call(token, "POST", "/me/passkeys/options", { current: PW })).body;
    const key = new SoftAuthenticator(RP, ORIGIN);
    const r = await t.call(token, "POST", "/me/passkeys", { response: key.register(options), name });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return key;
  }

  /** Holds the rows `lock` locks while `requests` start, until `n` statements wait; then lets them go. */
  async function whileHeld<T>(lock: (tx: any) => Promise<unknown>, n: number, requests: () => Promise<T>[]): Promise<T[]> {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const isHeld = new Promise<void>((r) => (held = r));
    const holder = t.sql.begin(async (tx) => {
      await lock(tx);
      held();
      await released;
    });
    // The requests start once the rows are held: a quick one cannot pass them before the lock and wait for nothing.
    await Promise.race([isHeld, holder]);
    const started = requests();
    try {
      await lockWaiters(t.sql, n);
    } finally {
      release();
    }
    await holder;
    const out = await Promise.all(started);
    await backgroundIdle();
    return out;
  }

  /** A sign-in waiting for its second factor, with a passkey challenge. */
  async function challenge(email: string) {
    const step = await signIn(email);
    expect(step).toMatchObject({ next: "second-factor", methods: expect.arrayContaining(["passkey"]) });
    const options = (await post("/auth/passkey/options", { pending: step.pending })).body;
    return { pending: step.pending as string, options };
  }

  it("sets up a passkey at sign-in, then signs in with it and saves its counter", async () => {
    const u = await withPasskey();
    const [row] = await t.sql<{ rp_id: string; name: string; counter: string }[]>`SELECT rp_id, name, counter FROM console_passkeys WHERE user_id = ${u.id}`;
    expect(row).toMatchObject({ rp_id: RP, name: "Work laptop" });
    const c = await challenge(u.email);
    expect(c.options.allowCredentials).toEqual([{ id: u.key.id, type: "public-key", transports: ["internal"] }]);
    const done = await post("/auth/passkey", { pending: c.pending, response: u.key.assert(c.options) });
    expect(done.body.next).toBe("done");
    const [s] = await t.sql<{ factor: string }[]>`SELECT factor FROM console_sessions WHERE token_hash = ${sha256(done.body.token)}`;
    expect(s!.factor).toBe("passkey");
    expect((await t.sql<{ counter: string }[]>`SELECT counter FROM console_passkeys WHERE user_id = ${u.id}`)[0]!.counter).toBe(String(u.key.counter));
  });

  it("ends the other setup sign-ins when a passkey is set up", async () => {
    const u = await person("admin");
    const [a, b] = [await signIn(u.email), await signIn(u.email)];
    expect([a.next, b.next]).toEqual(["setup", "setup"]);
    const options = (await post("/auth/setup/passkey/options", { pending: a.pending })).body;
    const done = await post("/auth/setup/passkey", { pending: a.pending, response: new SoftAuthenticator(RP, ORIGIN).register(options), name: "Laptop" });
    expect(done.status, JSON.stringify(done.body?.error)).toBe(200);
    const [left] = await t.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM console_pending_sign_ins WHERE user_id = ${u.id} AND purpose = 'setup'`;
    expect(left!.n).toBe(0);
  });

  it("refuses an answer from another origin or for another relying party", async () => {
    const u = await withPasskey();
    for (const wrong of [{ origin: "https://evil.example" }, { origin: "https://console.example.com.evil.example" }, { rpId: "evil.example" }]) {
      const c = await challenge(u.email);
      const r = await post("/auth/passkey", { pending: c.pending, response: u.key.assert(c.options, wrong) });
      expect(r.status, JSON.stringify(wrong)).toBe(401);
      expect(r.body.error.details.reason).toBe("code_wrong");
    }
    // At setup too.
    const other = await person("admin");
    const step = await signIn(other.email);
    const options = (await post("/auth/setup/passkey/options", { pending: step.pending })).body;
    const key = new SoftAuthenticator(RP, ORIGIN);
    expect((await post("/auth/setup/passkey", { pending: step.pending, response: key.register(options, { origin: "https://evil.example" }), name: "x" })).status).toBe(401);
    expect(await t.sql`SELECT 1 FROM console_passkeys WHERE user_id = ${other.id}`).toHaveLength(0);
  });

  it("refuses a counter that did not grow", async () => {
    const u = await withPasskey();
    const first = await challenge(u.email);
    expect((await post("/auth/passkey", { pending: first.pending, response: u.key.assert(first.options, { counter: 5 }) })).body.next).toBe("done");
    const second = await challenge(u.email);
    expect((await post("/auth/passkey", { pending: second.pending, response: u.key.assert(second.options, { counter: 5 }) })).status).toBe(401);
    expect((await post("/auth/passkey", { pending: second.pending, response: u.key.assert({ challenge: (await post("/auth/passkey/options", { pending: second.pending })).body.challenge }, { counter: 6 }) })).body.next).toBe("done");
  });

  it("takes each challenge once, also after a failed answer", async () => {
    const u = await withPasskey();
    const c = await challenge(u.email);
    expect((await post("/auth/passkey", { pending: c.pending, response: u.key.assert(c.options, { origin: "https://evil.example" }) })).status).toBe(401);
    // The right answer to the same challenge no longer works.
    expect((await post("/auth/passkey", { pending: c.pending, response: u.key.assert(c.options) })).status).toBe(401);
    const fresh = (await post("/auth/passkey/options", { pending: c.pending })).body;
    expect((await post("/auth/passkey", { pending: c.pending, response: u.key.assert(fresh) })).body.next).toBe("done");
  });

  it("hands a challenge out once when two answers take it at the same moment", async () => {
    const u = await withPasskey();
    const c = await challenge(u.email);
    // Taking the challenge is the first step of every passkey answer (POST /auth/passkey, the setup and My account).
    const factors = secondFactorService(t.s) as unknown as { takeChallenge(token: string, purpose: "second-factor"): Promise<string | null> };
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // The waiting sign-in held by another request for a moment, so both takes start before either ends.
    const holder = t.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM console_pending_sign_ins WHERE token_hash = ${sha256(c.pending)} FOR UPDATE`;
      locked();
      await released;
    });
    await isLocked;
    const takes = [factors.takeChallenge(c.pending, "second-factor"), factors.takeChallenge(c.pending, "second-factor")];
    try {
      await lockWaiters(t.sql, 2);
    } finally {
      release();
      await holder;
    }
    expect((await Promise.all(takes)).filter((x) => x !== null)).toEqual([c.options.challenge]);
  });

  it("does not accept another person's passkey", async () => {
    const a = await withPasskey();
    const b = await withPasskey();
    const c = await challenge(a.email);
    const r = await post("/auth/passkey", { pending: c.pending, response: b.key.assert(c.options) });
    expect(r.status).toBe(401);
  });

  it("refuses a registration made for another relying party, at setup and in My account", async () => {
    const other = await person("admin");
    const step = await signIn(other.email);
    const options = (await post("/auth/setup/passkey/options", { pending: step.pending })).body;
    expect((await post("/auth/setup/passkey", { pending: step.pending, response: new SoftAuthenticator(RP, ORIGIN).register(options, { rpId: "evil.example" }), name: "x" })).status).toBe(401);
    const e = await person("editor");
    const token = (await signIn(e.email)).token as string;
    const o2 = (await t.call(token, "POST", "/me/passkeys/options", { current: PW })).body;
    expect((await t.call(token, "POST", "/me/passkeys", { response: new SoftAuthenticator(RP, ORIGIN).register(o2, { rpId: "evil.example" }), name: "x" })).status).toBe(409);
  });

  it("registers a credential once, for one person", async () => {
    const a = await withPasskey();
    const b = await person("admin");
    const step = await signIn(b.email);
    const options = (await post("/auth/setup/passkey/options", { pending: step.pending })).body;
    expect((await post("/auth/setup/passkey", { pending: step.pending, response: a.key.register(options), name: "stolen" })).status).toBe(409);
    expect((await t.sql<{ user_id: string }[]>`SELECT user_id FROM console_passkeys WHERE credential_id = ${a.key.id}`).map((x) => x.user_id)).toEqual([a.id]);
  });

  it("never lets the counter go back to 0, also when two answers arrive together", async () => {
    const u = await withPasskey();
    const a = await challenge(u.email);
    const b = await challenge(u.email);
    const ra = u.key.assert(a.options, { counter: 1 });
    const rb = u.key.assert(b.options, { counter: 0 });
    // Both answers are checked against the stored 0, then wait to save it: the one with 1 first.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const holder = t.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM console_passkeys WHERE user_id = ${u.id} FOR UPDATE`;
      await released;
    });
    const one = t.auth("/auth/passkey", { pending: a.pending, response: ra }, { ip: ip() });
    let second!: ReturnType<typeof t.auth>;
    try {
      await lockWaiters(t.sql, 1);
      second = t.auth("/auth/passkey", { pending: b.pending, response: rb }, { ip: ip() });
      await lockWaiters(t.sql, 2);
    } finally {
      release();
    }
    await holder;
    const [ansA, ansB] = [await one, await second];
    await backgroundIdle();
    expect(ansA.body.next).toBe("done");
    expect(ansB.status).toBe(401);
    expect((await t.sql<{ counter: string }[]>`SELECT counter FROM console_passkeys WHERE user_id = ${u.id}`)[0]!.counter).toBe("1");
  });

  it("counts passkey answers like codes: 5 per sign-in, 20 per account, with an audit entry for the hold", async () => {
    const u = await withPasskey();
    const step = await signIn(u.email);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const o = (await post("/auth/passkey/options", { pending: step.pending })).body;
      statuses.push((await post("/auth/passkey", { pending: step.pending, response: u.key.assert(o?.challenge ? o : { challenge: "x" }, { origin: "https://evil.example" }) })).status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 410, 410]);
    let last = 0;
    for (let i = 0; i < 5 && last !== 429; i++) {
      const s = await signIn(u.email);
      for (let j = 0; j < 4 && last !== 429; j++) {
        const o = (await post("/auth/passkey/options", { pending: s.pending })).body;
        last = (await post("/auth/passkey", { pending: s.pending, response: u.key.assert(o, { origin: "https://evil.example" }) })).status;
      }
    }
    expect(last).toBe(429);
    expect((await t.sql<{ changes: unknown }[]>`SELECT changes FROM audit_log WHERE target_id = ${u.id} AND action = 'auth.locked'`).map((r) => r.changes)).toContainEqual({ cause: "code", account: true, seconds: 900 });
  });

  it("does not accept a passkey of another host, even with another one offered", async () => {
    const u = await withPasskey();
    const k2 = await addKey(u.token);
    await t.sql`UPDATE console_passkeys SET rp_id = 'staging.example.com' WHERE credential_id = ${k2.id}`;
    const c = await challenge(u.email);
    expect(c.options.allowCredentials).toHaveLength(1);
    expect((await post("/auth/passkey", { pending: c.pending, response: k2.assert(c.options) })).status).toBe(401);
  });

  it("does not count a passkey of another host as a factor", async () => {
    const u = await withPasskey("admin");
    const k2 = await addKey(u.token);
    await t.sql`UPDATE console_passkeys SET rp_id = 'staging.example.com' WHERE credential_id = ${k2.id}`;
    const sec = (await t.call(u.token, "GET", "/me/security")).body;
    expect(sec.passkeys).toHaveLength(1);
    const r = await t.call(u.token, "DELETE", `/me/passkeys/${sec.passkeys[0].id}`, { current: PW });
    expect(r.status).toBe(409);
    expect(r.body.error.details.reason).toBe("second_factor_required");
    // With only that one, the next sign-in sets a factor up again instead of locking the person out.
    await t.sql`UPDATE console_passkeys SET rp_id = 'staging.example.com' WHERE user_id = ${u.id}`;
    expect((await signIn(u.email)).next).toBe("setup");
  });

  it("keeps an admin's last factor when two removals arrive together", async () => {
    const u = await withPasskey("admin");
    await addKey(u.token);
    const ids = (await t.call(u.token, "GET", "/me/security")).body.passkeys.map((p: { id: string }) => p.id);
    const out = await whileHeld((tx) => tx`SELECT 1 FROM console_users WHERE id = ${u.id} FOR UPDATE`, 2, () =>
      ids.map((id: string) => t.call(u.token, "DELETE", `/me/passkeys/${id}`, { current: PW })),
    );
    expect(out.map((r) => r.status).sort()).toEqual([204, 409]);
    expect(await t.sql`SELECT 1 FROM console_passkeys WHERE user_id = ${u.id}`).toHaveLength(1);
  });

  it("does not offer passkeys made for another address of the console", async () => {
    const u = await withPasskey();
    // An editor with a passkey here and one of another host: only this one is offered.
    const e = await person("editor");
    const token = (await signIn(e.email)).token as string;
    const here = await addKey(token, "Here");
    const there = await addKey(token, "There");
    await t.sql`UPDATE console_passkeys SET rp_id = 'staging.example.com' WHERE credential_id = ${there.id}`;
    const c = await challenge(e.email);
    expect(c.options.allowCredentials.map((x: { id: string }) => x.id)).toEqual([here.id]);
    // Only the other host's: no passkey step at all.
    await t.sql`UPDATE console_passkeys SET rp_id = 'staging.example.com' WHERE user_id = ${u.id}`;
    expect((await signIn(u.email)).next).toBe("setup");
  });

  describe("my account", () => {
    it("adds a passkey after a step-up, with a challenge of this session that works once", async () => {
      const u = await person("editor");
      const token = (await signIn(u.email)).token as string;
      expect((await t.call(token, "POST", "/me/passkeys/options", { current: "not my password at all" })).status).toBe(403);
      const options = (await t.call(token, "POST", "/me/passkeys/options", { current: PW })).body;
      expect(options.rp.id).toBe(RP);
      const key = new SoftAuthenticator(RP, ORIGIN);
      const response = key.register(options);
      const added = await t.call(token, "POST", "/me/passkeys", { response, name: "Phone" });
      expect(added.status).toBe(200);
      expect(added.body.recoveryCodes).toHaveLength(10);
      const again = await t.call(token, "POST", "/me/passkeys", { response, name: "Phone" });
      expect(again.status).toBe(409);
      expect(again.body.error.details.reason).toBe("passkey_invalid");
      const sec = (await t.call(token, "GET", "/me/security")).body;
      expect(sec.passkeys).toEqual([{ id: expect.any(String), name: "Phone", createdAt: expect.any(String), lastUsedAt: null }]);
      expect((await t.call(token, "PATCH", `/me/passkeys/${sec.passkeys[0].id}`, { name: "Old phone" })).status).toBe(204);
      expect((await t.call(token, "GET", "/me/security")).body.passkeys[0].name).toBe("Old phone");
      // From now on it is asked at sign-in.
      const c = await challenge(u.email);
      expect((await post("/auth/passkey", { pending: c.pending, response: key.assert(c.options) })).body.next).toBe("done");
      expect((await t.call(token, "DELETE", `/me/passkeys/${sec.passkeys[0].id}`, { current: PW })).status).toBe(204);
      expect((await signIn(u.email)).next).toBe("done");
    });

    it("does not store a passkey whose session a reset ended while its answer was being checked", async () => {
      const u = await person("editor");
      const token = (await signIn(u.email)).token as string;
      const options = (await t.call(token, "POST", "/me/passkeys/options", { current: PW })).body;
      const key = new SoftAuthenticator(RP, ORIGIN);
      // A reset of the person's factors takes their row, then ends their sessions and passkeys: here it holds the row
      // while the answer takes its challenge, and ends them once the answer waits for the row.
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => (locked = r));
      let go!: () => void;
      const going = new Promise<void>((r) => (go = r));
      const reset = t.sql.begin(async (tx) => {
        await tx`SELECT 1 FROM console_users WHERE id = ${u.id} FOR NO KEY UPDATE`;
        locked();
        await going;
        await tx`DELETE FROM console_sessions WHERE user_id = ${u.id}`;
        await tx`DELETE FROM console_passkeys WHERE user_id = ${u.id}`;
      });
      await isLocked;
      const added = t.call(token, "POST", "/me/passkeys", { response: key.register(options), name: "Phone" });
      try {
        await lockWaiters(t.sql, 1);
      } finally {
        go();
        await Promise.allSettled([reset, added]);
      }
      const r = await added;
      expect(r.status, r.body?.error?.details?.reason).toBe(409);
      expect(r.body.error.details.reason).toBe("no_session");
      const [n] = await t.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM console_passkeys WHERE user_id = ${u.id}`;
      expect(n!.n).toBe(0);
    });

    it("takes the person's row before removing any passkey, an editor's too", async () => {
      const u = await person("editor");
      const token = (await signIn(u.email)).token as string;
      await addKey(token, "Here");
      await addKey(token, "There");
      // A passkey of another host is no factor here, and an editor has no last-factor rule: the row is taken anyway.
      await t.sql`UPDATE console_passkeys SET rp_id = 'staging.example.com' WHERE user_id = ${u.id} AND name = 'There'`;
      const keys = await t.sql<{ id: string; name: string }[]>`SELECT id, name FROM console_passkeys WHERE user_id = ${u.id} ORDER BY name`;
      for (const k of keys) {
        // The row is held only once the request has passed its first checks and its step-up: what waits for it then is
        // the change itself.
        const real = t.s.passwords;
        let checking!: () => void;
        const isChecking = new Promise<void>((r) => (checking = r));
        let go!: () => void;
        const going = new Promise<void>((r) => (go = r));
        t.s.passwords = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
          verify: async (stored: string, password: string) => {
            checking();
            await going;
            return real.verify(stored, password);
          },
        });
        let removed: Promise<{ status: number }> | undefined;
        try {
          removed = t.call(token, "DELETE", `/me/passkeys/${k.id}`, { current: PW });
          await isChecking;
        } finally {
          t.s.passwords = real;
        }
        const [r] = await whileHeld((tx) => tx`SELECT 1 FROM console_users WHERE id = ${u.id} FOR UPDATE`, 1, () => {
          go();
          return [removed!];
        }).catch((err: Error) => {
          throw new Error(`${k.name}: ${err.message}`);
        });
        expect(r!.status, k.name).toBe(204);
      }
    });

    it("lets a sign-out end the session only before or after a passkey is stored with it, not in between", async () => {
      const u = await person("editor");
      const token = (await signIn(u.email)).token as string;
      const options = (await t.call(token, "POST", "/me/passkeys/options", { current: PW })).body;
      const key = new SoftAuthenticator(RP, ORIGIN);
      const other = await person("editor");
      // Another row with the same credential, not committed yet: the passkey's store waits for it, after the session check.
      let undo!: () => void;
      const undone = new Promise<void>((r) => (undo = r));
      let inserted!: () => void;
      const isInserted = new Promise<void>((r) => (inserted = r));
      const holder = t.sql
        .begin(async (tx) => {
          await tx`INSERT INTO console_passkeys (id, user_id, credential_id, public_key, rp_id, name) VALUES ('psk_hold1', ${other.id}, ${key.id}, '\\x00', ${RP}, 'hold')`;
          inserted();
          await undone;
          throw new Error("rolled back");
        })
        .catch(() => undefined);
      await isInserted;
      const order: string[] = [];
      const added = t.call(token, "POST", "/me/passkeys", { response: key.register(options), name: "Phone" }).then((r) => (order.push("added"), r));
      let out = "";
      let logout: Promise<unknown> | undefined;
      try {
        await lockWaiters(t.sql, 1);
        logout = t.call(token, "POST", "/logout").then((r) => (order.push("logout"), r));
        out = await Promise.race([logout.then(() => "signed out first"), lockWaiters(t.sql, 2).then(() => "sign-out waited", () => "no wait")]);
      } finally {
        undo();
        await holder;
      }
      const r = await added;
      await logout;
      expect(r.status, r.body?.error?.details?.reason).toBe(200);
      await backgroundIdle();
      expect(out, "the sign-out waits while the passkey is being stored").toBe("sign-out waited");
      expect(order).toEqual(["added", "logout"]);
      expect((await t.call(token, "GET", "/me")).status).toBe(401);
    });

    it("adds a passkey and removes single sign-on at the same moment one after the other, without a deadlock", async () => {
      await t.sql`INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id) VALUES (${t.tenantId}, true, 'https://idp.example.org', 'c')`;
      // Signed in twice with single sign-on (the older session first in the table), with a password for the step-up.
      const u = await t.user("editor");
      await t.sql`UPDATE console_users SET password_hash = ${await t.passwords.hash(PW)} WHERE id = ${u.id}`;
      const current = (await redeemLoginCode(t.sql, await createLoginCode(t.sql, u.id), 1, { ip: null, userAgent: null }))!.token;
      const options = (await t.call(current, "POST", "/me/passkeys/options", { current: PW })).body;
      const key = new SoftAuthenticator(RP, ORIGIN);
      const other = await person("editor");
      // Another row with the same credential, not committed yet: the passkey's store waits for it, its session held.
      let undo!: () => void;
      const undone = new Promise<void>((r) => (undo = r));
      let inserted!: () => void;
      const isInserted = new Promise<void>((r) => (inserted = r));
      const holder = t.sql
        .begin(async (tx) => {
          await tx`INSERT INTO console_passkeys (id, user_id, credential_id, public_key, rp_id, name) VALUES ('psk_hold2', ${other.id}, ${key.id}, '\\x00', ${RP}, 'hold')`;
          inserted();
          await undone;
          throw new Error("rolled back");
        })
        .catch(() => undefined);
      await isInserted;
      const added = t.call(current, "POST", "/me/passkeys", { response: key.register(options), name: "Phone" });
      let removed: ReturnType<typeof t.call> | undefined;
      try {
        await lockWaiters(t.sql, 1);
        // Single sign-on removed: its sessions end. The removal waits for the person's row, so the passkey's ending of the
        // older session and the removal's ending of both run one after the other.
        removed = t.admin("DELETE", "/sso");
        await lockWaiters(t.sql, 2);
      } finally {
        undo();
        await holder;
      }
      const [a, r] = await Promise.all([added, removed!]);
      await backgroundIdle();
      expect([a.status, r.status], JSON.stringify([a.body?.error, r.body?.error])).toEqual([200, 204]);
      expect(await t.sql`SELECT 1 FROM console_sessions WHERE user_id = ${u.id}`).toHaveLength(0);
    });

    it("ties My account's challenge to the session that asked, for 5 minutes", async () => {
      const u = await person("editor");
      const s1 = (await signIn(u.email)).token as string;
      const s2 = (await signIn(u.email)).token as string;
      const o1 = (await t.call(s1, "POST", "/me/passkeys/options", { current: PW })).body;
      expect((await t.call(s2, "POST", "/me/passkeys", { response: new SoftAuthenticator(RP, ORIGIN).register(o1), name: "x" })).status).toBe(409);
      const o2 = (await t.call(s1, "POST", "/me/passkeys/options", { current: PW })).body;
      await t.sql`UPDATE console_sessions SET webauthn_challenge_until = now() - interval '1 second' WHERE webauthn_challenge IS NOT NULL`;
      const late = await t.call(s1, "POST", "/me/passkeys", { response: new SoftAuthenticator(RP, ORIGIN).register(o2), name: "x" });
      expect(late.status).toBe(409);
      expect(late.body.error.details.reason).toBe("passkey_invalid");
    });

    it("ends the other sessions and waiting sign-ins when a passkey is added or removed", async () => {
      const u = await withPasskey("admin");
      const other = (await (async () => {
        const c = await challenge(u.email);
        return (await post("/auth/passkey", { pending: c.pending, response: u.key.assert(c.options) })).body.token as string;
      })());
      const waiting = await challenge(u.email);
      const k2 = await addKey(u.token);
      expect((await t.call(other, "GET", "/me/security")).status).toBe(401);
      expect((await post("/auth/passkey", { pending: waiting.pending, response: u.key.assert(waiting.options) })).status).toBe(410);
      const third = (await (async () => {
        const c = await challenge(u.email);
        return (await post("/auth/passkey", { pending: c.pending, response: k2.assert(c.options) })).body.token as string;
      })());
      const waiting2 = await challenge(u.email);
      const id = (await t.call(u.token, "GET", "/me/security")).body.passkeys[1].id;
      expect((await t.call(u.token, "DELETE", `/me/passkeys/${id}`, { current: PW })).status).toBe(204);
      expect((await t.call(third, "GET", "/me/security")).status).toBe(401);
      expect((await post("/auth/passkey", { pending: waiting2.pending, response: u.key.assert(waiting2.options) })).status).toBe(410);
      expect((await t.call(u.token, "GET", "/me/security")).status).toBe(200);
    });

    it("keeps an owner's or admin's last second factor", async () => {
      const u = await withPasskey("admin");
      const id = (await t.call(u.token, "GET", "/me/security")).body.passkeys[0].id;
      const r = await t.call(u.token, "DELETE", `/me/passkeys/${id}`, { current: PW });
      expect(r.status).toBe(409);
      expect(r.body.error.details.reason).toBe("second_factor_required");
    });

    it("keeps the request bodies out of the audit log", async () => {
      const u = await person("editor");
      const token = (await signIn(u.email)).token as string;
      const options = (await t.call(token, "POST", "/me/passkeys/options", { current: PW })).body;
      await t.call(token, "POST", "/me/passkeys", { response: new SoftAuthenticator(RP, ORIGIN).register(options), name: "Phone" });
      const id = (await t.call(token, "GET", "/me/security")).body.passkeys[0].id;
      await t.call(token, "PATCH", `/me/passkeys/${id}`, { name: "Renamed" });
      await t.call(token, "DELETE", `/me/passkeys/${id}`, { current: PW, code: "123456" });
      const rows = await t.sql<{ changes: unknown }[]>`SELECT changes FROM audit_log WHERE actor_id = ${u.id} AND changes IS NOT NULL`;
      for (const r of rows) expect(JSON.stringify(r.changes)).not.toMatch(/"current"|"response"|attestationObject|123456|bookshelf/);
      expect(rows.map((r) => r.changes)).toContainEqual({ name: "Renamed" });
      expect(await t.sql`SELECT 1 FROM audit_log WHERE actor_id = ${u.id} AND action = 'auth.second-factor-added'`).toHaveLength(1);
    });
  });
});
