/**
 * Local passwords per organization (`tenants.local_passwords`), next to single sign-on.
 *
 * - Setting up single sign-on turns an organization's passwords off, once per set-up (`sso_configs.passwords_off_at`),
 *   when an enabled owner finishes a single sign-on with it (`owner_signed_in_at`, cleared whenever a value that decides
 *   who can sign in changes): so a wrong client, secret or domain cannot lock everyone out. A new issuer, or removing it
 *   and setting it up again, is a new set-up. The referente approved this default on 2026-12-07; an owner can turn
 *   passwords back on.
 * - Off: accounts of the organization do not qualify for a password (sign-in, forgot password, links, sign-ins
 *   waiting for a factor), and password sessions are refused at their next request (`findSessionUser`).
 * - Turning them off by hand needs the same: single sign-on enabled and an enabled owner who has signed in with it
 *   since it last changed. While they are off, single sign-on cannot be removed, switched off or moved to another
 *   issuer, its e-mail domains cannot leave out every linked owner, and the last enabled owner linked to it cannot be
 *   demoted, disabled or removed. Hashes and factors are kept.
 * - Turning them back on clears the passwords people had, unless the owner keeps them: a password unused since
 *   single sign-on took over may be old or known to others.
 * - Locks: the organization's row first (FOR NO KEY UPDATE, so audit entries and other rows that only reference it are
 *   not held up), then its single sign-on row, then its people's rows (in id order) before what a password started is
 *   ended, as each person's own changes and sign-ins take their row first; then the organization row changes.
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

export const lastSsoOwnerRefusal = () =>
  conflictBecause(
    "while passwords are off, at least one enabled owner must be able to sign in with single sign-on: turn local passwords on first",
    "last_sso_owner",
  );

/** Issuers compare without a final "/" (the saved issuer has none; a provider may send one). */
const trimIssuer = (issuer: string) => issuer.replace(/\/+$/, "");

/**
 * Whether an enabled owner of the organization is linked to this issuer (has signed in with it), other than `except`,
 * and can still sign in with it: their e-mail domain is among single sign-on's e-mail domains, when it has any (as
 * domainsExcludeOwners counts them).
 */
export async function ownerLinked(tx: Tx, tenantId: string, issuer: string, except: string | null = null): Promise<boolean> {
  const wanted = trimIssuer(issuer);
  const rows = await tx`
    SELECT 1 FROM console_users u LEFT JOIN sso_configs s ON s.tenant_id = u.tenant_id
    WHERE u.tenant_id = ${tenantId} AND u.role = 'owner' AND NOT u.disabled AND rtrim(u.oidc_issuer, '/') = ${wanted} AND u.oidc_subject IS NOT NULL
      AND (s.allowed_domains IS NULL OR cardinality(s.allowed_domains) = 0 OR lower(split_part(u.email, '@', 2)) = ANY (s.allowed_domains))
      AND u.id IS DISTINCT FROM ${except} LIMIT 1`;
  return rows.length === 1;
}

/**
 * Whether single sign-on is ready to be the only way in: enabled, an enabled owner signed in with it since it last
 * changed, and still linked to it.
 */
export async function ssoReady(tx: Tx, tenantId: string): Promise<boolean> {
  const [sso] = await tx<{ enabled: boolean; issuer: string; owner_signed_in_at: Date | null }[]>`
    SELECT enabled, issuer, owner_signed_in_at FROM sso_configs WHERE tenant_id = ${tenantId}`;
  return Boolean(sso?.enabled && sso.owner_signed_in_at && (await ownerLinked(tx, tenantId, sso.issuer)));
}

/**
 * Ends what a password started in the organization: set-password links, sign-ins waiting for their next step and
 * password sessions (in the order a link's use takes them). Sessions are also refused while passwords are off; deleting
 * them keeps them from coming back when passwords are turned on again.
 *
 * The people's rows first, in id order: each person's password change, factor change and sign-in takes their row before
 * their sessions and waiting sign-ins, so they run before or after this, never in a deadlock, and a sign-in finishing
 * at this moment (its row taken, its session not committed yet) has its session ended too.
 */
export async function endPasswordWork(tx: Tx, tenantId: string): Promise<void> {
  await tx`SELECT 1 FROM console_users WHERE tenant_id = ${tenantId} ORDER BY id FOR NO KEY UPDATE`;
  await tx`DELETE FROM console_password_links WHERE user_id IN (SELECT id FROM console_users WHERE tenant_id = ${tenantId})`;
  await tx`DELETE FROM console_pending_sign_ins WHERE user_id IN (SELECT id FROM console_users WHERE tenant_id = ${tenantId})`;
  await tx`DELETE FROM console_sessions WHERE method = 'password' AND user_id IN (SELECT id FROM console_users WHERE tenant_id = ${tenantId})`;
}

/**
 * After an enabled owner finished a single sign-on with the organization's current configuration (`issuer` as the
 * provider sent it; `revision`: the configuration's `updated_at` as the sign-in read it): records it, and turns the
 * organization's passwords off once per set-up. Run it in a transaction. True when it turned them off.
 * A configuration saved since the sign-in read it (another owner's new client secret, say) is not counted: it waits
 * for an owner's sign-in with it.
 */
export async function ownerSignedIn(tx: Tx, tenantId: string, issuer: string, revision: Date): Promise<boolean> {
  const [t] = await tx<{ local_passwords: boolean }[]>`SELECT local_passwords FROM tenants WHERE id = ${tenantId} FOR NO KEY UPDATE`;
  const [sso] = await tx<{ enabled: boolean; issuer: string; passwords_off_at: Date | null; updated_at: Date }[]>`
    SELECT enabled, issuer, passwords_off_at, updated_at FROM sso_configs WHERE tenant_id = ${tenantId} FOR NO KEY UPDATE`;
  if (!t || !sso?.enabled || sso.issuer !== trimIssuer(issuer)) return false;
  if (sso.updated_at.getTime() !== revision.getTime()) return false;
  // Checked again under the locks: the owner may have been disabled since the sign-in.
  if (!(await ownerLinked(tx, tenantId, sso.issuer))) return false;
  await tx`UPDATE sso_configs SET owner_signed_in_at = now() WHERE tenant_id = ${tenantId}`;
  if (sso.passwords_off_at) return false;
  await tx`UPDATE sso_configs SET passwords_off_at = now() WHERE tenant_id = ${tenantId}`;
  if (!t.local_passwords) return false;
  await endPasswordWork(tx, tenantId);
  await tx`UPDATE tenants SET local_passwords = false WHERE id = ${tenantId}`;
  return true;
}

/**
 * After ownerSignedIn turned passwords off: the audit entry (`settings.update`, actor type `system`) and a notice to
 * the organization's enabled owners. `route` names what set it off.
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
    changes: { localPasswords: false, reason: "an owner signed in with single sign-on" },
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
 * Turns the organization's passwords on or off (owners in PATCH /v1/admin/settings; `console-access passwords-on`).
 * Run it in a transaction with the organization's row locked (FOR NO KEY UPDATE). Off: needs single sign-on ready
 * (ssoReady). On: clears the passwords people had unless `keep`. Returns whether it changed.
 */
export async function setLocalPasswords(tx: Tx, tenantId: string, on: boolean, keep: boolean): Promise<boolean> {
  const [t] = await tx<{ local_passwords: boolean }[]>`SELECT local_passwords FROM tenants WHERE id = ${tenantId}`;
  if (!t || t.local_passwords === on) return false;
  if (!on) {
    const [sso] = await tx<{ enabled: boolean }[]>`SELECT enabled FROM sso_configs WHERE tenant_id = ${tenantId} FOR NO KEY UPDATE`;
    if (!sso?.enabled) throw conflictBecause("set up and enable single sign-on first: otherwise people could only sign in with admin keys", "sso_required");
    if (!(await ssoReady(tx, tenantId))) {
      throw conflictBecause("an owner must sign in with single sign-on first: otherwise no owner could sign in", "sso_owner_required");
    }
    // Counts as this set-up's switch: the automatic one does not come back after an owner turns passwords on again.
    await tx`UPDATE sso_configs SET passwords_off_at = coalesce(passwords_off_at, now()) WHERE tenant_id = ${tenantId}`;
    await endPasswordWork(tx, tenantId);
    await tx`UPDATE tenants SET local_passwords = false WHERE id = ${tenantId}`;
    return true;
  }
  // Nothing a password started before it was turned off comes back.
  await endPasswordWork(tx, tenantId);
  if (!keep) {
    await tx`
      UPDATE console_users SET password_hash = NULL, password_changed_at = NULL, password_from = NULL, updated_at = now()
      WHERE tenant_id = ${tenantId} AND password_hash IS NOT NULL`;
  }
  await tx`UPDATE tenants SET local_passwords = true WHERE id = ${tenantId}`;
  return true;
}

/**
 * While passwords are off, whether changing or removing `userId` (next: null for removal) would leave no enabled owner
 * linked to the current single sign-on issuer. Call it under lockTenantUsers.
 */
export async function wouldLeaveNoSsoOwner(tx: Tx, tenantId: string, userId: string, next: { role: string; disabled: boolean } | null): Promise<boolean> {
  if (next && next.role === "owner" && !next.disabled) return false;
  const [t] = await tx<{ local_passwords: boolean; issuer: string | null }[]>`
    SELECT t.local_passwords, s.issuer FROM tenants t LEFT JOIN sso_configs s ON s.tenant_id = t.id WHERE t.id = ${tenantId}`;
  if (!t || t.local_passwords || !t.issuer) return false;
  // Only a linked owner going away matters, and only when no other one is left.
  if (!(await ownerLinked(tx, tenantId, t.issuer))) return false;
  return !(await ownerLinked(tx, tenantId, t.issuer, userId));
}

/** While passwords are off, whether these e-mail domains leave out every enabled owner linked to the issuer. */
export async function domainsExcludeOwners(tx: Tx, tenantId: string, issuer: string, domains: string[]): Promise<boolean> {
  if (!domains.length) return false;
  const wanted = trimIssuer(issuer);
  const owners = await tx<{ email: string }[]>`
    SELECT email FROM console_users
    WHERE tenant_id = ${tenantId} AND role = 'owner' AND NOT disabled AND rtrim(oidc_issuer, '/') = ${wanted} AND oidc_subject IS NOT NULL`;
  return owners.length > 0 && !owners.some((o) => domains.includes(o.email.split("@")[1]?.toLowerCase() ?? ""));
}
