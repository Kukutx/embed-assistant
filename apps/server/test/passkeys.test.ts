/**
 * Passkeys as a second factor, against Postgres (TEST_DATABASE_URL; the schema is dropped and recreated),
 * with a software authenticator: origin and relying party, counters, single-use challenges, whose
 * credential it is, other hosts, setup at sign-in and My account.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { backgroundIdle } from "../src/lib/background.js";
import { sha256 } from "../src/lib/crypto.js";
import { consoleApp, ORIGIN, type ConsoleApp } from "./fixtures/consoleApp.js";
import { SoftAuthenticator } from "./fixtures/softAuthenticator.js";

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

  it("does not accept another person's passkey", async () => {
    const a = await withPasskey();
    const b = await withPasskey();
    const c = await challenge(a.email);
    const r = await post("/auth/passkey", { pending: c.pending, response: b.key.assert(c.options) });
    expect(r.status).toBe(401);
  });

  it("does not offer passkeys made for another address of the console", async () => {
    const u = await withPasskey();
    await t.sql`UPDATE console_passkeys SET rp_id = 'staging.example.com' WHERE user_id = ${u.id}`;
    const step = await signIn(u.email);
    expect(step.methods).toEqual(["recovery"]);
    const r = await post("/auth/passkey/options", { pending: step.pending });
    expect(r.status).toBe(409);
    expect(r.body.error.details.reason).toBe("no_passkey");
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
      const rows = await t.sql<{ changes: unknown }[]>`SELECT changes FROM audit_log WHERE actor_id = ${u.id} AND changes IS NOT NULL`;
      for (const r of rows) expect(JSON.stringify(r.changes)).not.toMatch(/"current"|"response"|attestationObject/);
      expect(await t.sql`SELECT 1 FROM audit_log WHERE actor_id = ${u.id} AND action = 'auth.second-factor-added'`).toHaveLength(1);
    });
  });
});
