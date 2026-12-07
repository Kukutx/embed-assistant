/**
 * Local passwords per organization (`tenants.local_passwords`), next to single sign-on.
 *
 * - Setting up single sign-on turns an organization's passwords off, once per setup (`sso_configs.passwords_off_at`),
 *   as soon as single sign-on is enabled and an enabled owner is linked to its issuer (signed in with it): so
 *   setting it up cannot lock the owners out. A new issuer, or removing it and setting it up again, is a new setup.
 *   The referente approved this default on 2026-12-07; an owner can turn passwords back on.
 * - Off: accounts of the organization do not qualify for a password (sign-in, forgot password, links, sign-ins
 *   waiting for a factor), and password sessions are refused at their next request (`findSessionUser`).
 * - Turning them off by hand needs single sign-on enabled and an owner linked to it; while they are off, single
 *   sign-on cannot be removed, switched off or moved to another issuer. Hashes and factors are kept.
 * - Turning them back on clears the passwords people had, unless the owner keeps them: a password unused since
 *   single sign-on took over may be old or known to others.
 */
import type { Services } from "../http/env.js";
import type { Sql } from "../db/pool.js";
import { recordAudit } from "../lib/audit.js";
import { inBackground } from "../lib/background.js";
import { conflictBecause } from "../lib/errors.js";
import { trySend } from "../lib/mail.js";
import { mailText } from "./mailTexts.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

export const passwordsOffRefusal = () =>
  conflictBecause("passwords are off in this organization: turn on local passwords first, or people could only sign in with admin keys", "passwords_off");

/** Whether an enabled owner of the organization has signed in with this issuer. */
export async function ownerLinked(tx: Tx, tenantId: string, issuer: string): Promise<boolean> {
  const rows = await tx`
    SELECT 1 FROM console_users
    WHERE tenant_id = ${tenantId} AND role = 'owner' AND NOT disabled AND oidc_issuer = ${issuer} AND oidc_subject IS NOT NULL LIMIT 1`;
  return rows.length === 1;
}

/**
 * Ends what a password started in the organization: sign-ins waiting for their next step, set-password links
 * and password sessions. Sessions are also refused while passwords are off (a sign-in finishing at this moment
 * cannot slip past); deleting them keeps them from coming back when passwords are turned on again.
 */
export async function endPasswordWork(tx: Tx, tenantId: string): Promise<void> {
  await tx`DELETE FROM console_pending_sign_ins WHERE user_id IN (SELECT id FROM console_users WHERE tenant_id = ${tenantId})`;
  await tx`DELETE FROM console_password_links WHERE user_id IN (SELECT id FROM console_users WHERE tenant_id = ${tenantId})`;
  await tx`DELETE FROM console_sessions WHERE method = 'password' AND user_id IN (SELECT id FROM console_users WHERE tenant_id = ${tenantId})`;
}

/**
 * Turns the organization's passwords off once per single sign-on setup, when it is enabled and an enabled
 * owner is linked to its issuer. Run it in a transaction: the organization's row, then its single sign-on
 * row, are locked (the order every other change takes). True when it turned them off.
 */
export async function autoPasswordsOff(tx: Tx, tenantId: string): Promise<boolean> {
  const [t] = await tx<{ local_passwords: boolean }[]>`SELECT local_passwords FROM tenants WHERE id = ${tenantId} FOR NO KEY UPDATE`;
  const [sso] = await tx<{ enabled: boolean; issuer: string; passwords_off_at: Date | null }[]>`
    SELECT enabled, issuer, passwords_off_at FROM sso_configs WHERE tenant_id = ${tenantId} FOR UPDATE`;
  if (!t || !sso?.enabled || sso.passwords_off_at) return false;
  if (!(await ownerLinked(tx, tenantId, sso.issuer))) return false;
  await tx`UPDATE sso_configs SET passwords_off_at = now() WHERE tenant_id = ${tenantId}`;
  if (!t.local_passwords) return false;
  await tx`UPDATE tenants SET local_passwords = false WHERE id = ${tenantId}`;
  await endPasswordWork(tx, tenantId);
  return true;
}

/**
 * After autoPasswordsOff turned passwords off: the audit entry (`settings.update`, actor type `system`) and a
 * notice to the organization's enabled owners. `route` names what set it off.
 */
export async function passwordsTurnedOff(s: Services, tenantId: string, route: string, request: { ip: string | null; userAgent: string | null; requestId: string | null }): Promise<void> {
  await recordAudit(s.sql, {
    tenant_id: tenantId,
    actor_type: "system",
    actor_id: null,
    actor_name: "single sign-on set-up",
    action: "settings.update",
    method: "SYSTEM",
    route,
    target_type: "settings",
    target_id: tenantId,
    status: 200,
    ip: request.ip,
    user_agent: request.userAgent?.slice(0, 300) ?? null,
    request_id: request.requestId,
    trace_id: null,
    changes: { localPasswords: false, reason: "single sign-on set up with an owner linked to it" },
  });
  if (!s.mailer.configured) return;
  const owners = await s.sql<{ email: string; name: string }[]>`
    SELECT u.email, t.name FROM console_users u JOIN tenants t ON t.id = u.tenant_id
    WHERE u.tenant_id = ${tenantId} AND u.role = 'owner' AND NOT u.disabled`;
  const at = new Date();
  inBackground(s.log, "passwords-off notice", async () => {
    for (const o of owners) await trySend(s.mailer, s.log, "passwords-off", { to: o.email, ...mailText({ kind: "passwords-off", organisation: o.name, at }) });
  });
}

/**
 * PATCH /v1/admin/settings `localPasswords` (owners only; the caller checks that). Run it in a transaction with the
 * organization's row locked. Off: needs single sign-on enabled with an owner linked to it. On: clears the
 * passwords people had unless `keep`. Returns whether it changed.
 */
export async function setLocalPasswords(tx: Tx, tenantId: string, on: boolean, keep: boolean): Promise<boolean> {
  const [t] = await tx<{ local_passwords: boolean }[]>`SELECT local_passwords FROM tenants WHERE id = ${tenantId}`;
  if (!t || t.local_passwords === on) return false;
  if (!on) {
    const [sso] = await tx<{ enabled: boolean; issuer: string }[]>`SELECT enabled, issuer FROM sso_configs WHERE tenant_id = ${tenantId} FOR UPDATE`;
    if (!sso?.enabled) throw conflictBecause("set up and enable single sign-on first: otherwise people could only sign in with admin keys", "sso_required");
    if (!(await ownerLinked(tx, tenantId, sso.issuer))) {
      throw conflictBecause("an owner must sign in with single sign-on first: otherwise no owner could sign in", "sso_owner_required");
    }
    // Counts as this setup's switch: the automatic one does not come back after an owner turns passwords on again.
    await tx`UPDATE sso_configs SET passwords_off_at = coalesce(passwords_off_at, now()) WHERE tenant_id = ${tenantId}`;
    await tx`UPDATE tenants SET local_passwords = false WHERE id = ${tenantId}`;
    await endPasswordWork(tx, tenantId);
    return true;
  }
  await tx`UPDATE tenants SET local_passwords = true WHERE id = ${tenantId}`;
  if (!keep) {
    await tx`
      UPDATE console_users SET password_hash = NULL, password_changed_at = NULL, updated_at = now()
      WHERE tenant_id = ${tenantId} AND password_hash IS NOT NULL`;
  }
  // Nothing a password started before it was turned off comes back.
  await endPasswordWork(tx, tenantId);
  return true;
}
