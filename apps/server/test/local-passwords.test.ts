/**
 * Local passwords per organization next to single sign-on, against Postgres (TEST_DATABASE_URL; the schema is
 * dropped and recreated) and a mock OpenID Connect provider: the switch when an owner first signs in with a set-up,
 * the owner's switch, everything a password opens while they are off, and single sign-on kept usable while they are off.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth/console.js";
import { issueLink } from "../src/auth/links.js";
import { ownerSignedIn } from "../src/auth/localPasswords.js";
import { clearOidcCaches } from "../src/auth/oidc.js";
import { createTenant } from "../src/db/store.js";
import { recordAudit } from "../src/lib/audit.js";
import { backgroundIdle } from "../src/lib/background.js";
import { consoleApp, lockWaiters, type ConsoleApp } from "./fixtures/consoleApp.js";

const DB = process.env.TEST_DATABASE_URL;
const PW = "a quiet bookshelf in the corner";

describe.skipIf(!DB)("local passwords and single sign-on (postgres)", () => {
  let t: ConsoleApp;
  let idp: Server;
  let base: string;
  let issuer: string;
  let second: string;
  let slashed: string;
  let privateKey: CryptoKey;
  const codes = new Map<string, { nonce: string; challenge: string; claims: Record<string, unknown>; endpoint: string }>();
  let n = 0;
  const ip = () => {
    n++;
    return `10.40.${Math.floor(n / 250)}.${(n % 250) + 1}`;
  };

  beforeAll(async () => {
    const keys = await generateKeyPair("RS256");
    privateKey = keys.privateKey;
    const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    // One server, three providers: the root, /second, and /slash whose issuer ends with "/" (as Auth0's does).
    idp = createServer((rq, rs) => {
      const json = (status: number, body: unknown) => rs.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      const url = new URL(rq.url!, base);
      const prefix = ["/second", "/slash"].find((p) => url.pathname.startsWith(`${p}/`)) ?? "";
      const endpoint = `${base}${prefix}`;
      const iss = prefix === "/slash" ? `${endpoint}/` : endpoint;
      const path = url.pathname.slice(prefix.length);
      if (path === "/.well-known/openid-configuration") {
        return json(200, { issuer: iss, authorization_endpoint: `${endpoint}/authorize`, token_endpoint: `${endpoint}/token`, jwks_uri: `${endpoint}/jwks`, token_endpoint_auth_methods_supported: ["client_secret_basic"] });
      }
      if (path === "/jwks") return json(200, { keys: [jwk] });
      if (path === "/token" && rq.method === "POST") {
        let raw = "";
        rq.on("data", (d) => (raw += d));
        rq.on("end", async () => {
          const form = new URLSearchParams(raw);
          if (rq.headers.authorization !== `Basic ${Buffer.from("console-app:s3cret").toString("base64")}`) return json(401, { error: "invalid_client" });
          const entry = codes.get(form.get("code") ?? "");
          if (!entry || entry.endpoint !== endpoint) return json(400, { error: "invalid_grant" });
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
    base = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
    issuer = base;
    second = `${base}/second`;
    slashed = `${base}/slash/`;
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
    if (!loc.href.startsWith(base)) return fragment(loc.href);
    const code = `code-${codes.size}-${n++}`;
    codes.set(code, { nonce: loc.searchParams.get("nonce")!, challenge: loc.searchParams.get("code_challenge")!, claims, endpoint: loc.href.replace(/\/authorize\?.*$/, "") });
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
  const asPerson = (u: { id?: string; email: string }, sub = u.id ? `sub-${u.id}` : u.email) => ({ sub, email: u.email, email_verified: true });
  const setupSso = (extra: Record<string, unknown> = {}) => t.admin("PUT", "/sso", { issuer, clientId: "console-app", clientSecret: "s3cret", ...extra });
  const withPassword = async (role: Parameters<ConsoleApp["user"]>[0], email?: string, tenant?: string) => {
    const u = await t.user(role, email, tenant);
    await t.sql`UPDATE console_users SET password_hash = ${await t.passwords.hash(PW)} WHERE id = ${u.id}`;
    return u;
  };
  /** A person with a password, linked to `iss` as if they had signed in with it (subject `sub-<id>`). */
  const linked = async (role: "owner" | "admin" = "owner", iss = issuer) => {
    const u = await withPassword(role);
    await t.sql`UPDATE console_users SET oidc_issuer = ${iss}, oidc_subject = ${`sub-${u.id}`} WHERE id = ${u.id}`;
    return u;
  };
  /** Single sign-on set up and an owner signed in with it: passwords off. Returns the owner and their session. */
  const ready = async () => {
    const owner = await linked("owner");
    expect((await setupSso()).status).toBe(200);
    const session = await ssoSession(asPerson(owner));
    expect(await passwordsOn()).toBe(false);
    return { owner, session };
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

    it("does not turn them off when it is saved, even with an owner linked from before: only an owner's sign-in with it does", async () => {
      const owner = await linked("owner");
      await t.sql`UPDATE console_users SET disabled = true WHERE id = ${owner.id}`;
      expect((await setupSso()).body).toMatchObject({ passwordsOffAt: null, ownerLinked: false });
      // A disabled owner cannot sign in.
      expect((await ssoSignIn(asPerson(owner))).error).toMatch(/disabled/);
      expect(await passwordsOn()).toBe(true);
      await t.sql`UPDATE console_users SET disabled = false WHERE id = ${owner.id}`;
      expect((await setupSso()).body).toMatchObject({ passwordsOffAt: null, ownerLinked: false });
      expect(await passwordsOn()).toBe(true);
      await ssoSession(asPerson(owner));
      expect(await passwordsOn()).toBe(false);
      expect((await t.admin("GET", "/sso")).body).toMatchObject({ passwordsOffAt: expect.any(String), ownerLinked: true });
    });

    it("does not turn them off after a new set-up with a wrong secret, though the owner was linked before", async () => {
      const { owner } = await ready();
      expect((await t.admin("PATCH", "/settings", { localPasswords: true, keepPasswords: true })).status).toBe(200);
      expect((await t.admin("DELETE", "/sso")).status).toBe(204);
      expect((await setupSso({ clientSecret: "typo" })).body).toMatchObject({ passwordsOffAt: null, ownerLinked: false });
      expect((await ssoSignIn(asPerson(owner))).error).toBeDefined();
      expect(await passwordsOn()).toBe(true);
      // Nor by hand: nobody has signed in with this configuration.
      expect((await t.admin("PATCH", "/settings", { localPasswords: false })).body.error.details).toMatchObject({ reason: "sso_owner_required" });
    });

    it("does not turn them off while single sign-on is switched off", async () => {
      const owner = await linked("owner");
      await setupSso({ enabled: false });
      expect((await ssoSignIn(asPerson(owner))).error).toBeDefined();
      expect(await passwordsOn()).toBe(true);
      await setupSso({ enabled: true });
      await ssoSession(asPerson(owner));
      expect(await passwordsOn()).toBe(false);
    });

    it("leaves them on once an owner turns them back on, until single sign-on is set up again", async () => {
      const { owner } = await ready();
      expect((await t.admin("PATCH", "/settings", { localPasswords: true, keepPasswords: true })).status).toBe(200);
      expect(await passwordsOn()).toBe(true);
      // Saving it again or the owner signing in again: still on.
      await setupSso();
      await ssoSession(asPerson(owner));
      expect(await passwordsOn()).toBe(true);
      // Removing it and setting it up again is a new set-up: off at the owner's next sign-in.
      expect((await t.admin("DELETE", "/sso")).status).toBe(204);
      await setupSso();
      expect(await passwordsOn()).toBe(true);
      await ssoSession(asPerson(owner));
      expect(await passwordsOn()).toBe(false);
    });

    it("counts a new issuer as a new set-up", async () => {
      await ready();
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

    it("counts an owner linked to an issuer that ends with a slash", async () => {
      const owner = await t.user("owner", "slash@acme.example");
      expect((await t.admin("PUT", "/sso", { issuer: slashed, clientId: "console-app", clientSecret: "s3cret" })).status).toBe(200);
      const session = await ssoSession(asPerson(owner, "slash-sub"));
      expect(await passwordsOn()).toBe(false);
      expect((await t.admin("GET", "/sso")).body.ownerLinked).toBe(true);
      expect((await t.call(session, "PATCH", "/settings", { localPasswords: true, keepPasswords: true })).status).toBe(200);
      expect((await t.call(session, "PATCH", "/settings", { localPasswords: false })).status).toBe(200);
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

    it("turns them off only with single sign-on enabled and an enabled owner signed in with it since it changed", async () => {
      const owner = await t.user("owner");
      const off = () => t.call(owner.token, "PATCH", "/settings", { localPasswords: false });
      expect((await off()).body.error.details).toMatchObject({ reason: "sso_required" });
      await setupSso({ enabled: false });
      expect((await off()).body.error.details).toMatchObject({ reason: "sso_required" });
      await setupSso();
      expect((await off()).body.error.details).toMatchObject({ reason: "sso_owner_required" });
      // An admin signed in with it is not enough.
      const admin = await t.user("admin", "deputy@acme.example");
      await ssoSession(asPerson(admin, "deputy"));
      expect((await off()).body.error.details).toMatchObject({ reason: "sso_owner_required" });
      expect(await passwordsOn()).toBe(true);
      // An owner signs in with it (which turns them off), an owner turns them on, then off by hand.
      const ownerSession = await ssoSession({ sub: "owner-1", email: owner.email, email_verified: true });
      expect(await passwordsOn()).toBe(false);
      expect((await t.call(ownerSession, "PATCH", "/settings", { localPasswords: true, keepPasswords: true })).status).toBe(200);
      const done = await t.call(ownerSession, "PATCH", "/settings", { localPasswords: false });
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(done.body.localPasswords).toBe(false);
      // After a new secret is saved, an owner signs in again before they can be turned off.
      await t.call(ownerSession, "PATCH", "/settings", { localPasswords: true, keepPasswords: true });
      expect((await t.call(ownerSession, "PUT", "/sso", { issuer, clientId: "console-app", clientSecret: "s3cret" })).body.ownerLinked).toBe(false);
      expect((await off()).body.error.details).toMatchObject({ reason: "sso_owner_required" });
      await ssoSession({ sub: "owner-1", email: owner.email, email_verified: true });
      expect((await off()).status).toBe(200);
    });

    it("clears the passwords people had when turned back on, unless kept; their factors stay", async () => {
      await ready();
      for (const keep of [false, true]) {
        const editor = await withPassword("editor");
        await t.sql`UPDATE console_users SET totp_secret_enc = 'kept' WHERE id = ${editor.id}`;
        expect((await t.admin("PATCH", "/settings", { localPasswords: false })).status).toBe(200);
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
      const editor = await withPassword("editor");
      const first = (await passwordSignIn(editor.email)).body.token;
      expect((await t.call(first, "GET", "/me")).status).toBe(200);
      // Off by the owner's sign-in, then on again.
      await ready();
      expect((await t.call(first, "GET", "/me")).status).toBe(401);
      await t.admin("PATCH", "/settings", { localPasswords: true, keepPasswords: true });
      expect((await t.call(first, "GET", "/me")).status).toBe(401);
      // Off by hand, then on again.
      const next = (await passwordSignIn(editor.email)).body.token;
      expect((await t.call(next, "GET", "/me")).status).toBe(200);
      await t.admin("PATCH", "/settings", { localPasswords: false });
      expect((await t.call(next, "GET", "/me")).status).toBe(401);
      await t.admin("PATCH", "/settings", { localPasswords: true, keepPasswords: true });
      expect((await t.call(next, "GET", "/me")).status).toBe(401);
      // A new password sign-in works again.
      expect((await passwordSignIn(editor.email)).body.next).toBe("done");
    });

    it("is readable in the audit log", async () => {
      await ready();
      await t.admin("PATCH", "/settings", { localPasswords: true, keepPasswords: false });
      const [e] = await t.sql<{ changes: any }[]>`
        SELECT changes FROM audit_log WHERE tenant_id = ${t.tenantId} AND action = 'settings.update' AND actor_type <> 'system' ORDER BY id DESC LIMIT 1`;
      expect(e!.changes).toMatchObject({ localPasswords: true, keepPasswords: false });
    });

    it("does not deadlock with a set-password link being used at the same moment", async () => {
      await ready();
      await t.admin("PATCH", "/settings", { localPasswords: true, keepPasswords: true });
      const viewer = await t.user("viewer");
      await issueLink(t.sql, viewer.id, "invite", "test");
      const [r] = await t.sql<{ retention_days: number | null }[]>`SELECT retention_days FROM tenants WHERE id = ${t.tenantId}`;
      let release!: () => void;
      const go = new Promise<void>((res) => (release = res));
      // The order a link's use takes: the link row, then its audit entry (which references the organization).
      const redeem = t.sql
        .begin(async (tx) => {
          await tx`UPDATE console_password_links SET used_at = now() WHERE user_id = ${viewer.id}`;
          await go;
          await recordAudit(tx, {
            tenant_id: t.tenantId, actor_type: "user", actor_id: viewer.id, actor_name: null, action: "auth.password-set", method: "POST",
            route: "/auth/password-link", target_type: "users", target_id: viewer.id, status: 200, ip: null, user_agent: null, request_id: null, trace_id: null, changes: null,
          });
        })
        .then(() => "ok", (err: { code?: string }) => `failed ${err.code}`);
      const patch = t.admin("PATCH", "/settings", { retentionDays: r!.retention_days, localPasswords: false });
      try {
        await lockWaiters(t.sql, 1);
      } finally {
        release();
      }
      const [a, b] = await Promise.all([redeem, patch]);
      expect({ redeem: a, patch: b.status }).toEqual({ redeem: "ok", patch: 200 });
    });
  });

  // ---------------------------------------------------------------- while passwords are off
  describe("while passwords are off", () => {
    it("ends waiting sign-ins and set-password links when they turn off, and refuses new ones", async () => {
      const owner = await linked("owner");
      const admin = await withPassword("admin");
      const waiting = await passwordSignIn(admin.email);
      expect(waiting.body.next).toBe("setup");
      const invited = await t.user("editor");
      const link = await t.admin("POST", `/users/${invited.id}/password-link`, { purpose: "invite", send: false });
      expect(link.status).toBe(200);
      const token = new URL(link.body.url.replace("#/set-password", "set-password")).searchParams.get("token")!;

      await setupSso();
      await ssoSession(asPerson(owner));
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
      const { owner } = await ready();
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
      const editor = await withPassword("editor");
      const sso = await t.user("editor");
      const admin = await withPassword("admin");
      await t.sql`UPDATE console_users SET totp_secret_enc = 'x' WHERE id = ${admin.id}`;
      await ready();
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

    it("keeps single sign-on: it cannot be removed, switched off, moved or limited to other domains until passwords are on", async () => {
      await ready();
      for (const [what, r, reason] of [
        ["remove", await t.admin("DELETE", "/sso"), "passwords_off"],
        ["switch off", await setupSso({ enabled: false }), "passwords_off"],
        ["new issuer", await setupSso({ issuer: second }), "passwords_off"],
        ["other domains", await setupSso({ allowedDomains: ["elsewhere.example"] }), "last_sso_owner"],
      ] as const) {
        expect(r.status, what).toBe(409);
        expect(r.body.error.details, what).toMatchObject({ reason });
      }
      expect((await setupSso({ allowedDomains: ["acme.example", "elsewhere.example"] })).status).toBe(200);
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

    it("keeps an enabled owner who signs in with single sign-on: the last one cannot be demoted, disabled or removed", async () => {
      const { owner: a, session } = await ready();
      // Another owner, linked to an older provider only: cannot sign in with this one.
      const b = await linked("owner", "https://old.example");
      for (const [what, r] of [
        ["demote", await t.admin("PATCH", `/users/${a.id}`, { role: "admin" })],
        ["disable", await t.call(b.token, "PATCH", `/users/${a.id}`, { disabled: true })],
        ["remove", await t.admin("DELETE", `/users/${a.id}`)],
      ] as const) {
        expect(r.status, what).toBe(409);
        expect(r.body.error.details, what).toMatchObject({ reason: "last_sso_owner" });
      }
      // With a second owner signed in with it, either may go.
      const c = await t.user("owner", "carol@acme.example");
      await ssoSession(asPerson(c, "carol"));
      expect((await t.admin("PATCH", `/users/${a.id}`, { disabled: true })).status).toBe(200);
      expect((await t.admin("PATCH", `/users/${c.id}`, { disabled: true })).body.error.details).toMatchObject({ reason: "last_sso_owner" });
      void session;
    });

    it("counts only owners whose e-mail domain single sign-on still admits", async () => {
      const { owner: a } = await ready();
      // Another owner linked to the same provider, from a domain the e-mail domains then leave out.
      const b = await t.user("owner", "bea@elsewhere.example");
      await ssoSession(asPerson(b, "bea"));
      expect((await setupSso({ allowedDomains: ["acme.example"] })).status).toBe(200);
      for (const [what, r] of [
        ["demote", await t.admin("PATCH", `/users/${a.id}`, { role: "admin" })],
        ["disable", await t.admin("PATCH", `/users/${a.id}`, { disabled: true })],
        ["remove", await t.admin("DELETE", `/users/${a.id}`)],
      ] as const) {
        expect(r.status, what).toBe(409);
        expect(r.body.error.details, what).toMatchObject({ reason: "last_sso_owner" });
      }
      // Admitted again: either may go.
      expect((await setupSso({ allowedDomains: ["acme.example", "elsewhere.example"] })).status).toBe(200);
      expect((await t.admin("PATCH", `/users/${a.id}`, { role: "admin" })).status).toBe(200);
    });
  });

  describe("a single sign-on finished with settings saved over meanwhile", () => {
    it("does not count it: the new settings wait for an owner's sign-in with them", async () => {
      const owner = await linked("owner");
      expect((await setupSso()).status).toBe(200);
      const [used] = await t.sql<{ updated_at: Date }[]>`SELECT updated_at FROM sso_configs WHERE tenant_id = ${t.tenantId}`;
      // Another owner saves a wrong client secret while this sign-in talks to the provider.
      expect((await setupSso({ clientSecret: "typo" })).status).toBe(200);
      expect(await t.sql.begin((tx) => ownerSignedIn(tx, t.tenantId, issuer, used!.updated_at))).toBe(false);
      expect(await passwordsOn()).toBe(true);
      expect((await t.admin("GET", "/sso")).body).toMatchObject({ ownerLinked: false });
      expect((await t.admin("PATCH", "/settings", { localPasswords: false })).body.error.details).toMatchObject({ reason: "sso_owner_required" });
      // With the settings it used, it counts.
      const [now] = await t.sql<{ updated_at: Date }[]>`SELECT updated_at FROM sso_configs WHERE tenant_id = ${t.tenantId}`;
      expect(await t.sql.begin((tx) => ownerSignedIn(tx, t.tenantId, issuer, now!.updated_at))).toBe(true);
      expect(await passwordsOn()).toBe(false);
      void owner;
    });
  });
});
