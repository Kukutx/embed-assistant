/**
 * Console sign-in with OpenID Connect, console users and roles, SSO settings.
 *
 * Browser flow: /auth/oidc/start -> identity provider -> /auth/oidc/callback,
 * which redirects to the console with a one-time code; the console exchanges
 * it at POST /auth/session for a bearer session token (`ga_cs_...`) that it
 * sends to the admin API like an API key. The admin API never uses cookies,
 * so it needs no CSRF protection; the only cookie is the short-lived, signed
 * sign-in state scoped to /auth/oidc.
 */
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import { ConsoleLogin, ConsoleUser, ConsoleUserInput, ConsoleUserPatch, Me, SignInBrand, SsoConfig, SsoConfigInput } from "@m-ai-a/protocol";
import {
  createLoginCode,
  createUser,
  deleteUser,
  enabledSsoTenants,
  endSession,
  getSso,
  getUser,
  listUsers,
  lockTenantUsers,
  putSso,
  redeemLoginCode,
  ssoChanges,
  resolveLogin,
  ssoClientSecret,
  ssoRedirectUri,
  toConsoleUser,
  toSsoConfig,
  updateUser,
  wouldRemoveLastOwner,
} from "../../auth/console.js";
import {
  domainsExcludeOwners,
  lastSsoOwnerRefusal,
  ownerSignedIn,
  passwordsOffRefusal,
  passwordsTurnedOff,
  ssoReady,
  wouldLeaveNoSsoOwner,
} from "../../auth/localPasswords.js";
import { authorizationUrl, completeLogin, discover, newAuthRequest, OidcError, type AuthRequest } from "../../auth/oidc.js";
import { canManageRole, permissionsOf, requireOwner } from "../../auth/permissions.js";
import { recordAudit } from "../../lib/audit.js";
import { brandEtag, DEFAULT_BRAND, logoHeaders, logoImage, readBrand, signInLogoUrl, signInTenant } from "../../lib/brand.js";
import { deriveKey, oldSaltKey } from "../../lib/crypto.js";
import { badRequest, conflictBecause, forbidden, notFound, unauthorized } from "../../lib/errors.js";
import { activeTraceIds } from "../../lib/telemetry.js";
import { defaultLanguage } from "../../i18n/messages.js";
import { param, route } from "../define.js";
import type { AppEnv, Services } from "../env.js";
import { matchesEtag } from "../middleware.js";
import { manageable } from "./accounts.js";
import { signIns } from "./signIn.js";

const STATE_COOKIE = "ga_oidc";
/** A sign-in started before 1.0.45 carries the old cookie name: read and cleared too, until 1.0.48. */
const OLD_STATE_COOKIE = "ea_oidc"; // alias until 1.0.48
const STATE_PATH = "/auth/oidc";

interface PendingLogin extends AuthRequest {
  tenantId: string;
}

export function authRoutes(app: Hono<AppEnv>, s: Services): void {
  const { sql, cfg } = s;
  const stateKeys = deriveKey(cfg.SECRET_KEY, "oidc-state");
  const stateKey = new Uint8Array(stateKeys);
  // A sign-in started on a server before 1.0.45 signed its state with the old HKDF salt: alias until 1.0.48.
  const oldStateKey = new Uint8Array(oldSaltKey(stateKeys)!);
  const redirectUri = ssoRedirectUri(cfg.PUBLIC_BASE_URL);
  const secure = cfg.PUBLIC_BASE_URL.startsWith("https://");
  const allowPrivate = cfg.OUTBOUND_ALLOW_PRIVATE_NETWORKS;
  const consoleUrl = (fragment: Record<string, string>) => `${cfg.PUBLIC_BASE_URL.replace(/\/+$/, "")}/admin/#/login?${new URLSearchParams(fragment)}`;

  const audit = (c: Context<AppEnv>, tenantId: string, action: string, actor: { id: string | null; name: string | null }, changes: unknown = null) => {
    const ids = activeTraceIds();
    return recordAudit(sql, {
      tenant_id: tenantId,
      actor_type: "user",
      actor_id: actor.id,
      actor_name: actor.name,
      action,
      method: c.req.method,
      route: c.req.routePath,
      target_type: "users",
      target_id: actor.id,
      status: 200,
      ip: c.get("clientAddress") ?? null,
      user_agent: c.req.header("user-agent")?.slice(0, 300) ?? null,
      request_id: c.get("requestId") ?? null,
      trace_id: "trace_id" in ids ? ids.trace_id : null,
      changes,
    }).catch((err: unknown) => s.log.error({ err }, "audit log write failed"));
  };

  /**
   * An enabled owner finished a single sign-on with the configuration saved at `revision`: recorded, and the
   * organization's passwords turned off once per set-up (in its own transaction, after the one that linked them). A
   * failure is logged: the next owner sign-in tries again.
   */
  const afterOwnerSignIn = async (c: Context<AppEnv>, tenantId: string, issuer: string, revision: Date) => {
    try {
      if (await sql.begin((tx) => ownerSignedIn(tx, tenantId, issuer, revision))) {
        await passwordsTurnedOff(s, tenantId, c.req.routePath, {
          ip: c.get("clientAddress") ?? null,
          userAgent: c.req.header("user-agent") ?? null,
          requestId: c.get("requestId") ?? null,
        });
      }
    } catch (err) {
      s.log.error({ err }, "turning passwords off after single sign-on was set up failed");
    }
  };

  // ------------------------------------------------------------------ public sign-in endpoints
  route(app, {
      method: "get", path: "/auth/sso", tag: "Console sign-in", summary: "Whether single sign-on is available",
      description: "`tenantRequired` is true when several tenants use SSO; pass `?tenant=` to /auth/oidc/start then.",
      auth: "none", response: { status: 200, schema: z.object({ enabled: z.boolean(), tenantRequired: z.boolean() }) },
    },
    async (c) => {
      const t = await enabledSsoTenants(sql);
      return c.json({ enabled: t.length > 0, tenantRequired: t.length > 1 });
    });

  route(app, {
      method: "get", path: "/auth/brand", tag: "Console sign-in", summary: "How the sign-in page looks",
      description:
        "Name, subtitle, logo address (`logoUrl`), accent colour and support contact for the console's sign-in page: the organization's own when " +
        "the installation has exactly one active organization, otherwise the product default (all null); and the installation's language " +
        "(`language`, DEFAULT_LANGUAGE), which the console uses when neither a saved choice nor the browser gives one it has. Nothing else is returned. Supports If-None-Match.",
      auth: "none", response: { status: 200, schema: SignInBrand },
    },
    async (c) => {
      const brand = (await signInTenant(sql))?.brand ?? { ...DEFAULT_BRAND };
      const logo = logoImage(brand.logo);
      // `logo` (inline) stays for consoles that do not read logoUrl yet.
      const body: SignInBrand = { ...brand, logoUrl: logo ? signInLogoUrl(logo) : null, language: defaultLanguage() };
      const etag = brandEtag(body);
      c.header("Cache-Control", "public, max-age=60");
      c.header("ETag", etag);
      if (matchesEtag(c.req.header("if-none-match"), etag)) return c.body(null, 304);
      return c.json(body);
    });

  route(app, {
      method: "get", path: "/auth/brand/logo", tag: "Console sign-in", summary: "The sign-in page's logo",
      description: "The image `logoUrl` of GET /auth/brand points to; 404 without one. Cacheable for 5 minutes; answers If-None-Match with 304.",
      auth: "none", response: { status: 200, description: "The logo (PNG, JPEG or WebP)", contentType: "image/*" },
    },
    async (c) => {
      const logo = logoImage((await signInTenant(sql))?.brand.logo);
      if (!logo) throw notFound("logo");
      const headers = logoHeaders(logo, false);
      if (matchesEtag(c.req.header("if-none-match"), headers.etag!)) return c.body(null, 304, headers);
      return c.body(new Uint8Array(logo.bytes), 200, { ...headers, "content-length": String(logo.bytes.byteLength) });
    });

  app.get("/auth/oidc/start", async (c) => {
    try {
      let tenantId = c.req.query("tenant")?.trim();
      if (!tenantId) {
        const t = await enabledSsoTenants(sql);
        if (t.length !== 1) throw new OidcError(t.length ? "choose your organization (tenant id)" : "single sign-on is not set up");
        tenantId = t[0]!;
      }
      const sso = await getSso(sql, tenantId);
      if (!sso?.enabled) throw new OidcError("single sign-on is not set up for this organization");
      // A client secret that cannot be read stops the sign-in here, before the identity provider is asked.
      ssoClientSecret(s.secretsKey, sso, s.log);
      const meta = await discover(sso.issuer, allowPrivate);
      const req = newAuthRequest();
      const pending: PendingLogin = { ...req, tenantId };
      const jwt = await new SignJWT({ ...pending }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("10m").sign(stateKey);
      setCookie(c, STATE_COOKIE, jwt, { path: STATE_PATH, httpOnly: true, secure, sameSite: "Lax", maxAge: 600 });
      const hint = c.req.query("login_hint");
      return c.redirect(authorizationUrl(meta, { clientId: sso.client_id, redirectUri, req, loginHint: hint && hint.length <= 320 ? hint : undefined }), 302);
    } catch (err) {
      return c.redirect(consoleUrl({ error: err instanceof OidcError ? err.message : "single sign-on is unavailable" }), 302);
    }
  });

  app.get("/auth/oidc/callback", async (c) => {
    const raw = getCookie(c, STATE_COOKIE) ?? getCookie(c, OLD_STATE_COOKIE);
    deleteCookie(c, STATE_COOKIE, { path: STATE_PATH, secure });
    if (getCookie(c, OLD_STATE_COOKIE) !== undefined) deleteCookie(c, OLD_STATE_COOKIE, { path: STATE_PATH, secure });
    const fail = (message: string) => c.redirect(consoleUrl({ error: message }), 302);
    let pending: PendingLogin;
    try {
      if (!raw) return fail("the sign-in took too long or was started in another browser; try again");
      const verify = (key: Uint8Array) => jwtVerify(raw, key, { algorithms: ["HS256"] });
      pending = (await verify(stateKey).catch(() => verify(oldStateKey))).payload as unknown as PendingLogin; // old salt: alias until 1.0.48
    } catch {
      return fail("the sign-in expired; try again");
    }
    if (c.req.query("state") !== pending.state) return fail("the sign-in could not be verified (state mismatch); try again");
    const idpError = c.req.query("error");
    if (idpError) return fail(`your identity provider refused the sign-in: ${(c.req.query("error_description") ?? idpError).slice(0, 200)}`);
    const code = c.req.query("code");
    if (!code) return fail("no authorization code was returned");
    try {
      const sso = await getSso(sql, pending.tenantId);
      if (!sso?.enabled) return fail("single sign-on is not set up for this organization");
      const meta = await discover(sso.issuer, allowPrivate);
      const identity = await completeLogin(meta, {
        clientId: sso.client_id,
        clientSecret: ssoClientSecret(s.secretsKey, sso, s.log),
        redirectUri,
        code,
        req: pending,
        allowPrivate,
      });
      const result = await resolveLogin(sql, sso, identity);
      if (!result.ok) {
        await audit(c, sso.tenant_id, "auth.login-denied", { id: null, name: identity.email ?? identity.subject }, { reason: result.reason });
        return fail(result.reason);
      }
      await audit(c, sso.tenant_id, "auth.login", { id: result.user.id, name: result.user.email });
      if (result.user.role === "owner") await afterOwnerSignIn(c, sso.tenant_id, identity.issuer, sso.updated_at);
      return c.redirect(consoleUrl({ code: await createLoginCode(sql, result.user.id) }), 302);
    } catch (err) {
      if (!(err instanceof OidcError)) s.log.error({ err }, "single sign-on failed");
      return fail(err instanceof OidcError ? err.message : "single sign-on failed");
    }
  });

  route(app, {
      method: "post", path: "/auth/session", tag: "Console sign-in", summary: "Exchange a one-time sign-in code for a console session token",
      auth: "none", body: z.object({ code: z.string().min(10).max(200) }), response: { status: 200, schema: ConsoleLogin },
    },
    async (c, { body }) => {
      const r = await redeemLoginCode(sql, body.code, cfg.CONSOLE_SESSION_HOURS, { ip: c.get("clientAddress") ?? null, userAgent: c.req.header("user-agent") ?? null });
      if (!r) throw unauthorized("this sign-in link has expired; sign in again");
      return c.json({ token: r.token, expiresAt: r.expiresAt.toISOString(), user: toConsoleUser(r.user) });
    });

  // ------------------------------------------------------------------ who am I
  const A = "Admin: team";
  route(app, { method: "get", path: "/v1/admin/me", tag: A, summary: "The caller: API key or console user, role, permissions and the console brand", auth: "admin", response: { status: 200, schema: Me } },
    async (c) => {
      const a = c.get("actor");
      const brand = await readBrand(sql, a.tenantId);
      return c.json({ type: a.type, id: a.id, name: a.name, email: a.email, role: a.role, permissions: permissionsOf(a.role), tenantId: a.tenantId, brand });
    });

  route(app, { method: "post", path: "/v1/admin/logout", tag: A, summary: "End the console session", auth: "admin", response: { status: 204 } },
    async (c) => {
      const token = c.get("consoleToken");
      if (token) await endSession(sql, token);
      return c.body(null, 204);
    });

  // ------------------------------------------------------------------ users
  route(app, { method: "get", path: "/v1/admin/users", tag: A, summary: "List console users", auth: "admin", response: { status: 200, schema: z.array(ConsoleUser) } },
    async (c) => {
      const users = await listUsers(sql, c.get("tenantId"));
      const held = await signIns(s).heldUsers(users);
      return c.json(users.map((u) => toConsoleUser({ ...u, held: held.has(u.id) })));
    });

  route(app, {
      method: "post", path: "/v1/admin/users", tag: A, summary: "Invite a console user",
      description:
        "The person signs in with single sign-on using this e-mail address, or, where the organization allows passwords, with a password set " +
        "through a link (POST /v1/admin/users/{id}/password-link).",
      auth: "admin", body: ConsoleUserInput, response: { status: 201, schema: ConsoleUser },
    },
    async (c, { body }) => {
      if (!canManageRole(c.get("actor").role, body.role)) throw forbidden("only owners can add owners");
      const u = await createUser(sql, c.get("tenantId"), body);
      if (!u) throw conflictBecause("a user with this e-mail already exists", "user_exists");
      return c.json(toConsoleUser(u), 201);
    });

  const LAST_OWNER = "the organization needs an enabled owner: make someone else an owner first";

  route(app, {
      method: "patch", path: "/v1/admin/users/{id}", tag: A, summary: "Change a user's name, role or status",
      description: "Changing the role or disabling ends the user's sessions. A change that would leave the organization without an enabled owner is refused (409, `reason: last_owner`).",
      auth: "admin", body: ConsoleUserPatch, response: { status: 200, schema: ConsoleUser },
    },
    async (c, { body }) => {
      const u = await manageable(c, sql);
      if (body.role && !canManageRole(c.get("actor").role, body.role)) throw forbidden("only owners can grant the owner role");
      const tenantId = c.get("tenantId");
      const updated = await sql.begin(async (tx) => {
        // Two owners demoting each other at once: the second sees the first one's change.
        await lockTenantUsers(tx, tenantId);
        const now = await getUser(tx, tenantId, u.id);
        if (!now) throw notFound("user");
        // The role read before the lock may have changed meanwhile (promoted to owner).
        if (!canManageRole(c.get("actor").role, now.role)) throw forbidden("only owners can manage owners");
        const next = { role: body.role ?? now.role, disabled: body.disabled ?? now.disabled };
        if (await wouldRemoveLastOwner(tx, now, next)) throw conflictBecause(LAST_OWNER, "last_owner");
        if (await wouldLeaveNoSsoOwner(tx, tenantId, now.id, next)) throw lastSsoOwnerRefusal();
        return updateUser(tx, tenantId, u.id, { ...body, ...(body.role === now.role ? { role: undefined } : {}) });
      });
      return c.json(toConsoleUser(updated!));
    });

  route(app, {
      method: "delete", path: "/v1/admin/users/{id}", tag: A, summary: "Remove a console user",
      description: "Removing the organization's last enabled owner is refused (409, `reason: last_owner`).",
      auth: "admin", response: { status: 204 },
    },
    async (c) => {
      const u = await manageable(c, sql);
      const tenantId = c.get("tenantId");
      await sql.begin(async (tx) => {
        await lockTenantUsers(tx, tenantId);
        const now = await getUser(tx, tenantId, u.id);
        if (now && !canManageRole(c.get("actor").role, now.role)) throw forbidden("only owners can manage owners");
        if (now && (await wouldRemoveLastOwner(tx, now, null))) throw conflictBecause(LAST_OWNER, "last_owner");
        if (now && (await wouldLeaveNoSsoOwner(tx, tenantId, now.id, null))) throw lastSsoOwnerRefusal();
        await deleteUser(tx, tenantId, u.id);
      });
      return c.body(null, 204);
    });

  // ------------------------------------------------------------------ SSO settings
  route(app, { method: "get", path: "/v1/admin/sso", tag: A, summary: "Single sign-on settings", auth: "admin", response: { status: 200, schema: SsoConfig } },
    async (c) => {
      const row = await getSso(sql, c.get("tenantId"));
      return c.json(toSsoConfig(row, cfg.PUBLIC_BASE_URL, s.secretsKey, row ? await ssoReady(sql, row.tenant_id) : false));
    });

  route(app, {
      method: "put", path: "/v1/admin/sso", tag: A, summary: "Configure single sign-on (OpenID Connect)",
      description:
        "The issuer's discovery document is checked before saving. Register `redirectUri` with your identity provider. " +
        "Only owners change anything here; another role may send the saved values unchanged, without `clientSecret` (any secret it sends is refused, even the stored one, so the answer cannot confirm a guess). " +
        "The action refused is `sso.issuer` for setting up or changing the provider (whoever controls it can sign in as any invited person), " +
        "`sso.disable` for switching it off (people who sign in only through it would be locked out), and `sso.settings` for any other value " +
        "(a wrong client, secret or e-mail domain locks everyone out of signing in with it). " +
        "When an enabled owner first signs in with it, the organization's passwords are turned off, once per set-up " +
        "(`passwordsOffAt`; a new issuer is a new set-up). Changing the issuer, client, secret, e-mail domains or switching it on waits for an owner's " +
        "sign-in again (`ownerLinked`). While passwords are off, switching it off or changing the issuer is refused (`409 passwords_off`), and so are " +
        "e-mail domains that leave out every owner who signs in with it (`409 last_sso_owner`).",
      auth: "admin", body: SsoConfigInput, response: { status: 200, schema: SsoConfig },
    },
    async (c, { body }) => {
      const tenantId = c.get("tenantId");
      const issuer = body.issuer.replace(/\/+$/, "");
      // Checked before the provider is called, and again under the lock when saving.
      const ownerChanges = async (tx: Parameters<typeof getSso>[0]) => {
        const [action] = ssoChanges(await getSso(tx, tenantId), { ...body, issuer });
        if (action) requireOwner(c.get("actor").role, action);
      };
      await ownerChanges(sql);
      try {
        await discover(body.issuer, allowPrivate, true);
      } catch (err) {
        throw badRequest(`cannot use this issuer: ${err instanceof OidcError ? err.message : (err as Error).message}`);
      }
      const row = await sql.begin(async (tx) => {
        // The tenant row serializes saves, so what an owner changed meanwhile is not undone by values that were unchanged before.
        const [t] = await tx<{ local_passwords: boolean }[]>`SELECT local_passwords FROM tenants WHERE id = ${tenantId} FOR NO KEY UPDATE`;
        await ownerChanges(tx);
        const saved = await getSso(tx, tenantId);
        if (t && !t.local_passwords && saved) {
          // With passwords off, people could then only sign in with admin keys.
          if (!body.enabled || saved.issuer !== issuer) throw passwordsOffRefusal();
          if (await domainsExcludeOwners(tx, tenantId, issuer, body.allowedDomains)) throw lastSsoOwnerRefusal();
        }
        const next = await putSso(tx, s.secretsKey, tenantId, { ...body, issuer });
        // A new provider is a new set-up: passwords are turned off again once an owner signs in with it.
        if (saved && saved.issuer !== issuer) await tx`UPDATE sso_configs SET passwords_off_at = NULL WHERE tenant_id = ${tenantId}`;
        // Who can sign in may have changed: it counts as ready again after an owner's next sign-in.
        if (ssoChanges(saved, { ...body, issuer }).length) await tx`UPDATE sso_configs SET owner_signed_in_at = NULL WHERE tenant_id = ${tenantId}`;
        return next;
      });
      const now = await getSso(sql, tenantId);
      return c.json(toSsoConfig(now ?? row, cfg.PUBLIC_BASE_URL, s.secretsKey, await ssoReady(sql, tenantId)));
    });

  route(app, {
      method: "delete", path: "/v1/admin/sso", tag: A, summary: "Remove single sign-on",
      description:
        "People who signed in with it are signed out; passwords and API keys keep working. Refused while the organization's passwords are off " +
        "(`409 passwords_off`): turn them on first.",
      auth: "admin", owner: "sso.issuer", response: { status: 204 },
    },
    async (c) => {
      const tenantId = c.get("tenantId");
      await sql.begin(async (tx) => {
        const [t] = await tx<{ local_passwords: boolean }[]>`SELECT local_passwords FROM tenants WHERE id = ${tenantId} FOR NO KEY UPDATE`;
        if (t && !t.local_passwords) throw passwordsOffRefusal();
        await tx`DELETE FROM sso_configs WHERE tenant_id = ${tenantId}`;
        // The people's rows before their sessions, in id order (as endPasswordWork): each person's own changes take their
        // row first, so they run before or after this, never in a deadlock.
        await tx`SELECT 1 FROM console_users WHERE tenant_id = ${tenantId} ORDER BY id FOR NO KEY UPDATE`;
        // Codes not yet redeemed, then the sessions (as updateUser): one redeemed at this moment has its session ended too.
        await tx`DELETE FROM console_login_codes WHERE user_id IN (SELECT id FROM console_users WHERE tenant_id = ${tenantId})`;
        await tx`DELETE FROM console_sessions WHERE method = 'sso' AND user_id IN (SELECT id FROM console_users WHERE tenant_id = ${tenantId})`;
      });
      return c.body(null, 204);
    });
}
