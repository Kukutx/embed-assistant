/**
 * Local passwords per organization next to single sign-on, against Postgres (TEST_DATABASE_URL; the schema is
 * dropped and recreated) and a mock OpenID Connect provider: the switch at set-up (once, with an owner linked),
 * the owner's switch, everything a password opens while they are off, and single sign-on kept while they are off.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/console.js";
import { issueLink } from "../src/auth/links.js";
import { clearOidcCaches } from "../src/auth/oidc.js";
import { createTenant } from "../src/db/store.js";
import { backgroundIdle } from "../src/lib/background.js";
import { consoleApp, type ConsoleApp } from "./fixtures/consoleApp.js";

const DB = process.env.TEST_DATABASE_URL;
const PW = "a quiet bookshelf in the corner";

describe.skipIf(!DB)("local passwords and single sign-on (postgres)", () => {
  let t: ConsoleApp;
  let idp: Server;
  let issuer: string;
  let second: string;
  let privateKey: CryptoKey;
  const codes = new Map<string, { nonce: string; challenge: string; claims: Record<string, unknown>; issuer: string }>();
  let n = 0;
  const ip = () => {
    n++;
    return `10.40.${Math.floor(n / 250)}.${(n % 250) + 1}`;
  };

  beforeAll(async () => {
    const keys = await generateKeyPair("RS256");
    privateKey = keys.privateKey;
    const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    // One server, two providers: the root and /second.
    idp = createServer((rq, rs) => {
      const json = (status: number, body: unknown) => rs.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      const url = new URL(rq.url!, issuer);
      const iss = url.pathname.startsWith("/second/") ? second : issuer;
      const path = iss === second ? url.pathname.slice("/second".length) : url.pathname;
      if (path === "/.well-known/openid-configuration") {
        return json(200, { issuer: iss, authorization_endpoint: `${iss}/authorize`, token_endpoint: `${iss}/token`, jwks_uri: `${iss}/jwks`, token_endpoint_auth_methods_supported: ["client_secret_basic"] });
      }
      if (path === "/jwks") return json(200, { keys: [jwk] });
      if (path === "/token" && rq.method === "POST") {
        let raw = "";
        rq.on("data", (d) => (raw += d));
        rq.on("end", async () => {
          const form = new URLSearchParams(raw);
          if (rq.headers.authorization !== `Basic ${Buffer.from("console-app:s3cret").toString("base64")}`) return json(401, { error: "invalid_client" });
          const entry = codes.get(form.get("code") ?? "");
          if (!entry || entry.issuer !== iss) return json(400, { error: "invalid_grant" });
          codes.delete(form.get("code")!);
          if (createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== entry.challenge) return json(400, { error: "invalid_grant" });
          const idToken = await new SignJWT({ nonce: entry.nonce, ...entry.claims })
            .setProtectedHeader({ alg: "RS256", kid: "k1" })
            .setIssuer(iss)
            .setAudience("console-app")
            .setIssuedAt()
            .setExpirationTime("5m")
            .sign(privateKey);
          json(200, { access_token: "at", token_type: "Bearer", id_token: idToken });
        });
        return;
      }
      rs.writeHead(404).end();
    });
    await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
    issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
    second = `${issuer}/second`;
    t = await consoleApp(DB!, { OUTBOUND_ALLOW_PRIVATE_NETWORKS: "true" });
    clearOidcCaches();
  });
  afterAll(async () => {
    idp?.close();
    await t?.close();
  });
  beforeEach(async () => {
    await backgroundIdle();
    await t.sql`DELETE FROM console_users`;
    await t.sql`DELETE FROM sso_configs`;
    await t.sql`UPDATE tenants SET local_passwords = true`;
    t.mail.sent = [];
  });

  // ---------------------------------------------------------------- helpers
  const fragment = (location: string) => Object.fromEntries(new URLSearchParams(new URL(location).hash.split("?")[1]));
  /** The browser side of a single sign-on; returns the console fragment (`code` or `error`). */
  const ssoSignIn = async (claims: Record<string, unknown>, tenant = t.tenantId): Promise<Record<string, string>> => {
    const start = await t.app.request(`/auth/oidc/start?tenant=${tenant}`);
    const loc = new URL(start.headers.get("location")!);
    if (!loc.href.startsWith(issuer)) return fragment(loc.href);
    const code = `code-${codes.size}-${n++}`;
    codes.set(code, { nonce: loc.searchParams.get("nonce")!, challenge: loc.searchParams.get("code_challenge")!, claims, issuer: loc.href.replace(/\/authorize\?.*$/, "") });
    const cb = await t.app.request(`/auth/oidc/callback?code=${code}&state=${encodeURIComponent(loc.searchParams.get("state")!)}`, {
      headers: { cookie: start.headers.get("set-cookie")!.split(";")[0]! },
    });
    await backgroundIdle();
    return fragment(cb.headers.get("location")!);
  };
  const ssoSession = async (claims: Record<string, unknown>, tenant = t.tenantId): Promise<string> => {
    const r = await ssoSignIn(claims, tenant);
    expect(r.error, r.error).toBeUndefined();
    const s = await t.app.request("/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: r.code }) });
    expect(s.status).toBe(200);
    return ((await s.json()) as { token: string }).token;
  };
  const asPerson = (u: { email: string }, sub = u.email) => ({ sub, email: u.email, email_verified: true });
  const setupSso = (extra: Record<string, unknown> = {}) => t.admin("PUT", "/sso", { issuer, clientId: "console-app", clientSecret: "s3cret", ...extra });
  const withPassword = async (role: Parameters<ConsoleApp["user"]>[0], email?: string, tenant?: string) => {
    const u = await t.user(role, email, tenant);
    await t.sql`UPDATE console_users SET password_hash = ${await t.passwords.hash(PW)} WHERE id = ${u.id}`;
    return u;
  };
  const linked = async (role: "owner" | "admin" = "owner", iss = issuer) => {
    const u = await withPassword(role);
    await t.sql`UPDATE console_users SET oidc_issuer = ${iss}, oidc_subject = ${`sub-${u.id}`} WHERE id = ${u.id}`;
    return u;
  };
  const passwordSignIn = async (email: string, tenant?: string) => {
    const r = await t.auth("/auth/password", { email, password: PW, ...(tenant ? { tenant } : {}) }, { ip: ip() });
    await backgroundIdle();
    return r;
  };
  const passwordsOn = async (tenant = t.tenantId) => (await t.sql<{ on: boolean }[]>`SELECT local_passwords AS on FROM tenants WHERE id = ${tenant}`)[0]!.on;
  const systemSwitches = () =>
    t.sql<{ changes: any }[]>`SELECT changes FROM audit_log WHERE tenant_id = ${t.tenantId} AND action = 'settings.update' AND actor_type = 'system' ORDER BY id`;
  const auditCount = async () => (await systemSwitches()).length;

  // ---------------------------------------------------------------- the switch at set-up
  describe("single sign-on set-up", () => {
    it("waits for an owner to sign in with it, then turns passwords off once, audited, with a notice to the owners", async () => {
      const owner = await withPassword("owner", "boss@acme.example");
      const admin = await withPassword("admin", "deputy@acme.example");
      const editor = await withPassword("editor");
      const session = await passwordSignIn(editor.email);
      expect(session.body.next).toBe("done");
      const before = await auditCount();

      const put = await setupSso();
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      expect(put.body).toMatchObject({ passwordsOffAt: null, ownerLinked: false });
      expect(await passwordsOn()).toBe(true);
      // An admin signing in with it is not enough.
      await ssoSession(asPerson(admin));
      expect(await passwordsOn()).toBe(true);

      await ssoSession(asPerson(owner));
      expect(await passwordsOn()).toBe(false);
      const sso = await t.admin("GET", "/sso");
      expect(sso.body).toMatchObject({ passwordsOffAt: expect.any(String), ownerLinked: true });
      expect((await t.admin("GET", "/settings")).body.localPasswords).toBe(false);
      const entries = await systemSwitches();
      expect(entries).toHaveLength(before + 1);
      expect(entries.at(-1)!.changes).toMatchObject({ localPasswords: false });
      await backgroundIdle();
      expect(t.mail.to(owner.email).map((m) => m.subject)).toEqual([expect.stringMatching(/^Passwords are off/)]);
      expect(t.mail.to(admin.email)).toEqual([]);

      // Password sessions and sign-ins stop; single sign-on goes on.
      expect((await t.call(session.body.token, "GET", "/me")).status).toBe(401);
      expect((await passwordSignIn(editor.email)).status).toBe(401);
      // Once per set-up: the owner's next sign-in changes nothing.
      await ssoSession(asPerson(owner));
      expect(await auditCount()).toBe(before + 1);
    });

    it("turns them off when it is saved with an enabled owner already linked; a disabled owner does not count", async () => {
      const owner = await linked("owner");
      await t.sql`UPDATE console_users SET disabled = true WHERE id = ${owner.id}`;
      expect((await setupSso()).body).toMatchObject({ passwordsOffAt: null, ownerLinked: false });
      expect(await passwordsOn()).toBe(true);
      await t.sql`UPDATE console_users SET disabled = false WHERE id = ${owner.id}`;
      const again = await setupSso();
      expect(again.body).toMatchObject({ passwordsOffAt: expect.any(String), ownerLinked: true });
      expect(await passwordsOn()).toBe(false);
    });

    it("does not turn them off while single sign-on is switched off", async () => {
      await linked("owner");
      await setupSso({ enabled: false });
      expect(await passwordsOn()).toBe(true);
      await setupSso({ enabled: true });
      expect(await passwordsOn()).toBe(false);
    });

    it("leaves them on once an owner turns them back on, until single sign-on is set up again", async () => {
      const owner = await linked("owner");
      await setupSso();
      expect(await passwordsOn()).toBe(false);
      expect((await t.admin("PATCH", "/settings", { localPasswords: true, keepPasswords: true })).status).toBe(200);
      expect(await passwordsOn()).toBe(true);
      // Saving it again or the owner signing in again: still on.
      await setupSso();
      await ssoSession({ sub: `sub-${owner.id}`, email: owner.email, email_verified: true });
      expect(await passwordsOn()).toBe(true);
      // Removing it and setting it up again is a new set-up.
      expect((await t.admin("DELETE", "/sso")).status).toBe(204);
      await setupSso();
      expect(await passwordsOn()).toBe(false);
    });

    it("counts a new issuer as a new set-up", async () => {
      await linked("owner");
      await setupSso();
      await t.admin("PATCH", "/settings", { localPasswords: true, keepPasswords: true });
      // Nobody is linked to the second provider yet: passwords stay on.
      const moved = await setupSso({ issuer: second });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      expect(moved.body).toMatchObject({ passwordsOffAt: null, ownerLinked: false });
      expect(await passwordsOn()).toBe(true);
      const newcomer = await t.user("owner", "newcomer@acme.example");
      await ssoSession(asPerson(newcomer, "nc"));
      expect(await passwordsOn()).toBe(false);
    });

    it("leaves other organizations alone, also for the same e-mail", async () => {
      const other = await createTenant(t.sql, "Other org");
      const there = await withPassword("editor", "shared@acme.example", other);
      const owner = await withPassword("owner", "shared@acme.example");
      await setupSso();
      await ssoSession(asPerson(owner));
      expect(await passwordsOn()).toBe(false);
      expect(await passwordsOn(other)).toBe(true);
      const r = await passwordSignIn(there.email, other);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.next).toBe("done");
    });
  });

  // ---------------------------------------------------------------- the owner's switch
  describe("the owner's switch", () => {
    it("is for owners: another role may send only the saved value", async () => {
      const admin = await t.user("admin");
      const refused = await t.call(admin.token, "PATCH", "/settings", { localPasswords: false });
      expect(refused.status).toBe(403);
      expect(refused.body.error.details).toMatchObject({ reason: "owner_only", action: "settings.local-passwords" });
      const same = await t.call(admin.token, "PATCH", "/settings", { localPasswords: true, weeklyDigest: true });
      expect(same.status).toBe(200);
      expect(await passwordsOn()).toBe(true);
    });

    it("turns them off only with single sign-on enabled and an enabled owner linked to it", async () => {
      const owner = await t.user("owner");
      const off = () => t.call(owner.token, "PATCH", "/settings", { localPasswords: false });
      expect((await off()).body.error.details).toMatchObject({ reason: "sso_required" });
      await setupSso({ enabled: false });
      expect((await off()).body.error.details).toMatchObject({ reason: "sso_required" });
      await setupSso();
      expect((await off()).body.error.details).toMatchObject({ reason: "sso_owner_required" });
      // An admin linked to it is not enough.
      await linked("admin");
      expect((await off()).body.error.details).toMatchObject({ reason: "sso_owner_required" });
      expect(await passwordsOn()).toBe(true);
      // An owner signs in with it (which turns them off), an owner turns them on, then off by hand.
      await ssoSession({ sub: "owner-1", email: owner.email, email_verified: true });
      expect(await passwordsOn()).toBe(false);
      const ownerSession = await ssoSession({ sub: "owner-1", email: owner.email, email_verified: true });
      expect((await t.call(ownerSession, "PATCH", "/settings", { localPasswords: true, keepPasswords: true })).status).toBe(200);
      const done = await t.call(ownerSession, "PATCH", "/settings", { localPasswords: false });
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(done.body.localPasswords).toBe(false);
    });

    it("clears the passwords people had when turned back on, unless kept; their factors stay", async () => {
      await linked("owner");
      for (const keep of [false, true]) {
        const editor = await withPassword("editor");
        await t.sql`UPDATE console_users SET totp_secret_enc = 'kept' WHERE id = ${editor.id}`;
        await setupSso();
        await t.admin("PATCH", "/settings", { localPasswords: false });
        expect(await passwordsOn()).toBe(false);
        expect((await t.admin("PATCH", "/settings", { localPasswords: true, ...(keep ? { keepPasswords: true } : {}) })).status).toBe(200);
        const [row] = await t.sql<{ password_hash: string | null; totp_secret_enc: string | null }[]>`SELECT password_hash, totp_secret_enc FROM console_users WHERE id = ${editor.id}`;
        expect(row!.password_hash !== null, `keep ${keep}`).toBe(keep);
        expect(row!.totp_secret_enc).toBe("kept");
        const listed = (await t.admin("GET", "/users")).body.find((u: { id: string }) => u.id === editor.id);
        expect(listed.password).toBe(keep);
      }
    });

    it("does not bring back a password session from before when they are turned on again", async () => {
      await linked("owner");
      const editor = await withPassword("editor");
      const { token } = (await passwordSignIn(editor.email)).body;
      expect((await t.call(token, "GET", "/me")).status).toBe(200);
      await setupSso();
      expect((await t.call(token, "GET", "/me")).status).toBe(401);
      await t.admin("PATCH", "/settings", { localPasswords: true, keepPasswords: true });
      expect((await t.call(token, "GET", "/me")).status).toBe(401);
      // A new password sign-in works again.
      expect((await passwordSignIn(editor.email)).body.next).toBe("done");
    });
  });

  // ---------------------------------------------------------------- while passwords are off
  describe("while passwords are off", () => {
    it("ends waiting sign-ins and set-password links when they turn off, and refuses new ones", async () => {
      await linked("owner");
      const admin = await withPassword("admin");
      const waiting = await passwordSignIn(admin.email);
      expect(waiting.body.next).toBe("setup");
      const invited = await t.user("editor");
      const link = await t.admin("POST", `/users/${invited.id}/password-link`, { purpose: "invite", send: false });
      expect(link.status).toBe(200);
      const token = new URL(link.body.url.replace("#/set-password", "set-password")).searchParams.get("token")!;

      await setupSso();
      expect(await passwordsOn()).toBe(false);
      expect(await t.sql`SELECT 1 FROM console_pending_sign_ins`).toHaveLength(0);
      expect(await t.sql`SELECT 1 FROM console_password_links`).toHaveLength(0);
      expect((await t.auth("/auth/setup/totp", { pending: waiting.body.pending }, { ip: ip() })).status).toBe(410);
      expect((await t.auth("/auth/password-link/check", { token }, { ip: ip() })).status).toBe(410);

      // New ones: refused.
      const again = await t.admin("POST", `/users/${invited.id}/password-link`, { purpose: "invite", send: false });
      expect(again.status).toBe(409);
      expect(again.body.error.details).toMatchObject({ reason: "passwords_off" });
      // A link that exists anyway (made at this moment) is refused when checked and when used.
      const late = await issueLink(t.sql, invited.id, "invite", "test");
      for (const path of ["/auth/password-link/check", "/auth/password-link"]) {
        const r = await t.auth(path, { token: late.token, password: PW }, { ip: ip() });
        expect(r.status, path).toBe(409);
        expect(r.body.error.details, path).toMatchObject({ reason: "passwords_off" });
      }
      expect((await t.sql<{ password_hash: string | null }[]>`SELECT password_hash FROM console_users WHERE id = ${invited.id}`)[0]!.password_hash).toBeNull();
    });

    it("sends no forgot-password mail and refuses the password sign-in", async () => {
      const owner = await linked("owner");
      await setupSso();
      await backgroundIdle();
      t.mail.sent = [];
      expect((await t.auth("/auth/forgot-password", { email: owner.email }, { ip: ip() })).status).toBe(202);
      await backgroundIdle();
      expect(t.mail.to(owner.email)).toEqual([]);
      const r = await passwordSignIn(owner.email);
      expect(r.status).toBe(401);
      expect(r.body.error.details).toEqual({ reason: "sign_in_failed" });
    });

    it("refuses a password session at its next request; single sign-on sessions and admin keys keep working", async () => {
      await linked("owner");
      const editor = await withPassword("editor");
      const sso = await t.user("editor");
      const admin = await withPassword("admin");
      await t.sql`UPDATE console_users SET totp_secret_enc = 'x' WHERE id = ${admin.id}`;
      await setupSso();
      // A password sign-in that finished as they turned off.
      const late = await createSession(t.sql, editor.id, 1, { ip: null, userAgent: null }, "password", null);
      expect((await t.call(late.token, "GET", "/me")).status).toBe(401);
      expect((await t.call(sso.token, "GET", "/me")).status).toBe(200);
      // Admin keys: every kind of change still works.
      expect((await t.admin("GET", "/users")).status).toBe(200);
      expect((await t.admin("PATCH", "/settings", { weeklyDigest: true })).status).toBe(200);
      expect((await t.admin("DELETE", `/users/${admin.id}/second-factors`)).status).toBe(204);
      expect((await t.admin("POST", `/users/${admin.id}/unlock`)).status).toBe(204);
    });

    it("keeps single sign-on: it cannot be removed, switched off or moved to another issuer until passwords are on", async () => {
      await linked("owner");
      await setupSso();
      for (const [what, r] of [
        ["remove", await t.admin("DELETE", "/sso")],
        ["switch off", await setupSso({ enabled: false })],
        ["new issuer", await setupSso({ issuer: second })],
      ] as const) {
        expect(r.status, what).toBe(409);
        expect(r.body.error.details, what).toMatchObject({ reason: "passwords_off" });
      }
      expect((await setupSso()).status).toBe(200);
      expect((await t.admin("GET", "/sso")).body).toMatchObject({ enabled: true, issuer });

      await t.admin("PATCH", "/settings", { localPasswords: true, keepPasswords: true });
      const editor = await withPassword("editor");
      const pw = (await passwordSignIn(editor.email)).body.token;
      const sso = await t.user("viewer");
      expect((await t.admin("DELETE", "/sso")).status).toBe(204);
      // Removing it signs out single sign-on sessions only.
      expect((await t.call(sso.token, "GET", "/me")).status).toBe(401);
      expect((await t.call(pw, "GET", "/me")).status).toBe(200);
    });
  });
});
