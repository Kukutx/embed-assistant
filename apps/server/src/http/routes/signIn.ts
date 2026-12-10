/**
 * Console sign-in with the console's own accounts: e-mail and password, set-password links, forgot
 * password. Single sign-on stays in routes/auth.ts; both end in the same bearer session (`ga_cs_`).
 *
 * The POST routes here accept JSON only (a cross-site HTML form cannot post a sign-in) and, when an
 * Origin header is sent, only PUBLIC_BASE_URL's origin; answers are not cached. There is no CORS on /auth.
 */
import type { Hono } from "hono";
import { AuthMethods, ErrorCode, ForgotPassword, PasswordLinkCheck, PasswordLinkInfo, PasswordLinkUse, PasswordSignIn, SignInStep } from "@m-ai-a/protocol";
import { enabledSsoTenants } from "../../auth/console.js";
import { PER_IP, LINK_SECONDS, FORGOT_PER_ACCOUNT } from "../../auth/limits.js";
import { findLink, issueLink, linkUrl, useLink } from "../../auth/links.js";
import { mailText } from "../../auth/mailTexts.js";
import { passwordRule } from "../../auth/password.js";
import { qualifies, requestMeta, SignIns, type AccountRow } from "../../auth/signIn.js";
import { inBackground } from "../../lib/background.js";
import { ApiError, badRequest, conflictBecause, forbidden } from "../../lib/errors.js";
import { trySend } from "../../lib/mail.js";
import { route } from "../define.js";
import type { AppEnv, Services } from "../env.js";

const TAG = "Console sign-in";

/** The POST routes that take the JSON-only and same-origin rules. */
const GUARDED = /^\/auth\/(password|password-link|password-link\/check|forgot-password|second-factor|passkey|passkey\/options|setup\/[a-z/-]+)$/;

/** One answer for a link that is unknown, expired, used or replaced, or whose account cannot use it. */
export const linkInvalid = () =>
  new ApiError(ErrorCode.NotFound, "this link has expired, was used or was replaced; ask whoever invited you for a new one", { reason: "link_invalid" }, undefined, 410);

export const passwordsOff = () =>
  conflictBecause("this organization does not allow passwords: sign in with single sign-on, or ask an owner to turn passwords on", "passwords_off");

/** A new password that breaks a rule: 400 with the rule, so the page can name it. */
export const passwordRuleError = (rule: string) => badRequest(`the password does not meet the rules (${rule})`, { reason: "password_rule", rule });

const signInsOf = new WeakMap<Services, SignIns>();
/** The sign-in service of these services (one per server). */
export const signIns = (s: Services): SignIns => {
  let x = signInsOf.get(s);
  if (!x) signInsOf.set(s, (x = new SignIns(s)));
  return x;
};

export function signInRoutes(app: Hono<AppEnv>, s: Services): void {
  const { sql, cfg } = s;
  const accounts = signIns(s);
  const origin = new URL(cfg.PUBLIC_BASE_URL).origin;

  app.use("/auth/*", async (c, next) => {
    if (c.req.method !== "POST" || !GUARDED.test(c.req.path)) return next();
    c.header("Cache-Control", "no-store");
    if (!/^application\/json\s*(;|$)/i.test(c.req.header("content-type") ?? "")) {
      throw new ApiError(ErrorCode.BadRequest, "send the request as JSON (content-type: application/json)", { reason: "json_required" }, undefined, 415);
    }
    const from = c.req.header("origin");
    // Exact match: "https://console.example.com.evil.example" or "null" are other origins.
    if (from !== undefined && from !== origin) throw forbidden("this request comes from another website", { reason: "origin" });
    await next();
    c.res.headers.set("Cache-Control", "no-store");
  });

  route(app, {
      method: "get", path: "/auth/methods", tag: TAG, summary: "How people can sign in to the console",
      description:
        "`sso`: single sign-on is set up (`tenantRequired`: for several organizations, so the organization id is asked). " +
        "`password`: some organization allows its own passwords; `forgotPassword`: the server can e-mail reset links. " +
        "`keyFirst`: no console account has a password and no single sign-on is set up (a new installation): the admin key comes first. " +
        "`429`: too many requests from this address.",
      auth: "none", response: { status: 200, schema: AuthMethods },
    },
    async (c) => {
      // Unauthenticated and read from the database: limited per address, and never kept by a cache.
      c.header("Cache-Control", "no-store");
      await s.limiter.hit(`auth:methods:${requestMeta(c).ipKey}`, PER_IP.methods.limit, PER_IP.methods.seconds);
      const sso = await enabledSsoTenants(sql);
      const [p] = await sql<{ on: boolean; any: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM tenants WHERE status = 'active' AND local_passwords) AS on,
          EXISTS (SELECT 1 FROM console_users WHERE password_hash IS NOT NULL) AS any`;
      const body: AuthMethods = {
        sso: { enabled: sso.length > 0, tenantRequired: sso.length > 1 },
        password: { enabled: p!.on, forgotPassword: p!.on && s.mailer.configured },
        keyFirst: !p!.any && sso.length === 0,
      };
      return c.json(body);
    });

  route(app, {
      method: "post", path: "/auth/password", tag: TAG, summary: "Sign in with e-mail and password",
      description:
        "Answers `next: done` with a session (as POST /auth/session), `second-factor` (send the code or passkey with `pending`) or `setup` " +
        "(owners and admins set up a second factor first). Every failure is the same `401` (`reason: sign_in_failed`): unknown e-mail, wrong " +
        "password (also of a disabled account), organization suspended or without passwords, attempts held off. `403 account_disabled`: the " +
        "password is right, but only for disabled accounts (before the second factor). `409 tenant_required`: the password is right for " +
        "accounts in several organizations, send `tenant`. `429`: too many attempts from this address. `503 busy`: the server is at capacity, " +
        "retry after Retry-After.",
      auth: "none", body: PasswordSignIn, response: { status: 200, schema: SignInStep },
    },
    async (c, { body }) => c.json(await accounts.signIn(body, requestMeta(c))));

  route(app, {
      method: "post", path: "/auth/forgot-password", tag: TAG, summary: "E-mail a link to set a new password",
      description:
        "Always `202`, at once: whether an account exists, and the e-mail, are dealt with after the answer. A link (30 minutes, single use) " +
        "goes only to accounts that have a password, are enabled and whose organization allows passwords, at most 3 an hour each.",
      auth: "none", body: ForgotPassword, response: { status: 202 },
    },
    async (c, { body }) => {
      const meta = requestMeta(c);
      // Per address before the answer (the same for every e-mail), so no address piles up work; 202 all the same.
      const allowed = await s.limiter.hit(`auth:forgot:${meta.ipKey}`, PER_IP.forgot.limit, PER_IP.forgot.seconds).then(
        () => true,
        () => false,
      );
      if (s.mailer.configured && allowed) {
        inBackground(s.log, "forgot-password", async () => {
          for (const a of await accounts.qualifying(body.email, body.tenant)) {
            try {
              await s.limiter.hit(`auth:forgot-account:${a.id}`, FORGOT_PER_ACCOUNT.limit, FORGOT_PER_ACCOUNT.seconds);
            } catch {
              continue;
            }
            const link = await issueLink(sql, a.id, "reset", "forgot-password");
            await accounts.audit(sql, a, "auth.password-reset-requested", null, meta).catch((err) => accounts.logAuditError(err));
            const text = mailText({ kind: "reset", organisation: a.tenant_name, url: linkUrl(cfg.PUBLIC_BASE_URL, link.token), minutes: LINK_SECONDS.reset / 60 });
            await trySend(s.mailer, s.log, "reset", { to: a.email, ...text });
          }
        });
      }
      return c.body(null, 202);
    });

  /** A link's account may use it: enabled, in an active organization (passwords off is its own answer). */
  const usableLink = async (token: string, ipKey: string) => {
    await s.limiter.hit(`auth:links:${ipKey}`, PER_IP.links.limit, PER_IP.links.seconds);
    const link = await findLink(sql, token);
    if (!link || link.account.disabled || !link.account.tenant_active) throw linkInvalid();
    if (!link.account.local_passwords) throw passwordsOff();
    return link;
  };

  route(app, {
      method: "post", path: "/auth/password-link/check", tag: TAG, summary: "What a set-password link is for",
      description: "Does not use the link up. `410 link_invalid` for a link that is unknown, expired, used or replaced.",
      auth: "none", body: PasswordLinkCheck, response: { status: 200, schema: PasswordLinkInfo },
    },
    async (c, { body }) => {
      const link = await usableLink(body.token, requestMeta(c).ipKey);
      const info: PasswordLinkInfo = { email: link.account.email, organisation: link.account.tenant_name, purpose: link.purpose, expiresAt: link.expires_at.toISOString() };
      return c.json(info);
    });

  route(app, {
      method: "post", path: "/auth/password-link", tag: TAG, summary: "Set a password with a link, then go on signing in",
      description:
        "Sets the password (rules: `400`, `reason: password_rule`, `rule`), ends the person's sessions and sign-in holds, and answers like " +
        "POST /auth/password: a second factor is still asked when the account has one. `410 link_invalid` for a link that cannot be used.",
      auth: "none", body: PasswordLinkUse, response: { status: 200, schema: SignInStep },
    },
    async (c, { body }) => {
      const meta = requestMeta(c);
      const link = await usableLink(body.token, meta.ipKey);
      const rule = passwordRule(body.password, { email: link.account.email, organisation: link.account.tenant_name });
      if (rule) throw passwordRuleError(rule);
      const phc = await s.passwords.hash(body.password);
      const id = link.account.id;
      const step = await sql.begin(async (tx) => {
        // The person's row first, as a role change takes it: then the link.
        await tx`SELECT 1 FROM console_users WHERE id = ${id} FOR NO KEY UPDATE`;
        const issuedBy = await useLink(tx, body.token, id);
        if (issuedBy === null) throw linkInvalid();
        // A first password (an invitation): owners and admins set up their second factor at once. Who issued the link
        // is kept: a password an admin's link set does not carry over to an owner or admin role (updateUser).
        const set = await tx`
          UPDATE console_users SET password_hash = ${phc}, password_changed_at = now(), password_from = ${issuedBy}, updated_at = now(),
            second_factor_due_at = CASE WHEN password_hash IS NULL THEN NULL ELSE second_factor_due_at END
          WHERE id = ${id} AND NOT disabled RETURNING 1`;
        if (!set.length) throw linkInvalid();
        await tx`DELETE FROM console_sessions WHERE user_id = ${id}`;
        await tx`DELETE FROM console_pending_sign_ins WHERE user_id = ${id}`;
        await accounts.clearHolds(tx, link.account);
        await accounts.audit(tx, link.account, "auth.password-set", { purpose: link.purpose }, meta);
        const account: AccountRow | null = await accounts.account(id, tx);
        if (!account || !qualifies(account)) throw linkInvalid();
        // No password attempt was counted for this step: a sign-in that completes from it takes none back.
        return accounts.next(tx, account, meta, false);
      });
      return c.json(step);
    });
}
