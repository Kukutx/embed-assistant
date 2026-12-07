/**
 * Console accounts managed by owners and admins: set-password links and unlocking sign-in attempts.
 * Whoever may manage a person (`canManageRole`, never oneself) may do these; admin keys act as owner.
 * A link (and a second-factor reset) for an owner or admin is for owners only: an admin who could set
 * another admin's password could take that account over.
 */
import type { Context, Hono } from "hono";
import { PasswordLinkInput, PasswordLinkResult, type Role } from "@embed-assistant/protocol";
import { getUser, type UserRow } from "../../auth/console.js";
import { LINK_SECONDS } from "../../auth/limits.js";
import { issueLink, linkUrl } from "../../auth/links.js";
import { mailText } from "../../auth/mailTexts.js";
import { canManageRole, requireOwner } from "../../auth/permissions.js";
import { badRequest, conflictBecause, forbidden, notFound } from "../../lib/errors.js";
import { trySend } from "../../lib/mail.js";
import { actorName, param, route } from "../define.js";
import type { AppEnv, Services } from "../env.js";
import { passwordsOff, signIns } from "./signIn.js";

const A = "Admin: team";

/** The user of the `{id}` path parameter, when the caller may manage them (not themselves; only owners manage owners). */
export async function manageable(c: Context<AppEnv>, sql: Services["sql"]): Promise<UserRow> {
  const actor = c.get("actor");
  const u = await getUser(sql, c.get("tenantId"), param(c, "id"));
  if (!u) throw notFound("user");
  if (actor.type === "user" && u.id === actor.id) throw badRequest("you cannot change or remove yourself; ask another administrator");
  if (!canManageRole(actor.role, u.role)) throw forbidden("only owners can manage owners");
  return u;
}

/**
 * Whether the caller may send a set-password link to, or reset the second factor of, someone with this role:
 * for an owner or admin, only an owner (403 `owner_only`, action `users.sign-in-reset`). Check it again with the
 * role read under the person's row lock.
 */
export const signInResetAllowed =
  (c: Context<AppEnv>) =>
  (role: Role): void => {
    if (role === "owner" || role === "admin") requireOwner(c.get("actor").role, "users.sign-in-reset");
  };

export function accountRoutes(app: Hono<AppEnv>, s: Services): void {
  const { sql, cfg } = s;
  const accounts = signIns(s);

  route(app, {
      method: "post", path: "/v1/admin/users/{id}/password-link", tag: A, summary: "A link for a person to set their password",
      description:
        "`invite` (72 hours) for someone without a password, `reset` (30 minutes) for someone who has one (`409 no_password` or `has_password` otherwise). " +
        "The link works once and ends the person's older links. It is e-mailed when the server can send e-mail (`send`, default true); " +
        "`url` comes back only when it was not e-mailed, for you to hand over. `409 passwords_off` when the organization does not allow passwords. " +
        "For an owner or admin, only owners send one (`403 owner_only`, action `users.sign-in-reset`); a link ends when its person becomes an owner or admin.",
      auth: "admin", body: PasswordLinkInput, response: { status: 200, schema: PasswordLinkResult },
    },
    async (c, { body }) => {
      const u = await manageable(c, sql);
      const allowed = signInResetAllowed(c);
      allowed(u.role);
      const account = (await accounts.account(u.id))!;
      if (!account.local_passwords) throw passwordsOff();
      if (account.disabled) throw conflictBecause("this person is disabled: enable them first", "user_disabled");
      if (body.purpose === "reset" && !account.password_hash) throw conflictBecause("this person has no password yet: send an invitation link", "no_password");
      // An invitation lasts 72 hours; someone who already has a password gets a reset link (30 minutes).
      if (body.purpose === "invite" && account.password_hash) throw conflictBecause("this person already has a password: send a reset link", "has_password");
      const send = body.send ?? s.mailer.configured;
      const actor = c.get("actor");
      const link = await sql.begin(async (tx) => {
        // Under the person's row lock: a promotion at the same moment either ends this link or is seen here.
        const [now] = await tx<{ role: Role }[]>`SELECT role FROM console_users WHERE id = ${u.id} FOR UPDATE`;
        if (!now) throw notFound("user");
        allowed(now.role);
        return issueLink(tx, u.id, body.purpose, `${actor.type}:${actor.id}`);
      });
      const url = linkUrl(cfg.PUBLIC_BASE_URL, link.token);
      const text =
        body.purpose === "invite"
          ? mailText({ kind: "invite", organisation: account.tenant_name, inviter: actor.type === "user" ? actorName(c) : null, url, hours: LINK_SECONDS.invite / 3600 })
          : mailText({ kind: "reset", organisation: account.tenant_name, url, minutes: LINK_SECONDS.reset / 60 });
      const sent = send && (await trySend(s.mailer, s.log, body.purpose, { to: account.email, ...text }));
      const result: PasswordLinkResult = { expiresAt: link.expiresAt.toISOString(), sent, ...(sent ? {} : { url }) };
      return c.json(result);
    });

  route(app, {
      method: "post", path: "/v1/admin/users/{id}/unlock", tag: A, summary: "Let a person's sign-in attempts through again",
      description:
        "Ends every hold on the person's password sign-ins, from any address, and the slow-down of their e-mail. `409 email_shared` when the " +
        "e-mail also has an account in another organization on this server: holds count across organizations, so they end on their own.",
      auth: "admin", response: { status: 204 },
    },
    async (c) => {
      const u = await manageable(c, sql);
      if (!(await accounts.clearHolds(sql, u.email, u.tenant_id))) {
        throw conflictBecause("this e-mail also signs in to another organization on this server: its held attempts end on their own", "email_shared");
      }
      return c.body(null, 204);
    });
}
