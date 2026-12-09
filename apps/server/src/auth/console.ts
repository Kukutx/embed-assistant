/** Console users, single sign-on configuration, login codes and console sessions. */
import type { ConsoleUser, OwnerAction, Role, SsoConfig } from "@m-ai-a/protocol";
import type { Sql } from "../db/pool.js";
import { secretMoves, secretOriginChanged } from "../lib/storedSecrets.js";
import { encrypt, sha256 } from "../lib/crypto.js";
import { isUnreadable, readSecret } from "../lib/storedSecrets.js";
import { OidcError } from "./oidc.js";
import { newId, randomToken } from "../lib/ids.js";
import { iso, isoOrNull } from "../lib/time.js";
import { HOLD_KEEP_DAYS, SECOND_FACTOR_GRACE_DAYS } from "./limits.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

export const CONSOLE_SESSION_PREFIX = "ga_cs_";

export interface UserRow {
  id: string;
  tenant_id: string;
  email: string;
  name: string | null;
  role: Role;
  disabled: boolean;
  oidc_issuer: string | null;
  oidc_subject: string | null;
  created_at: Date;
  updated_at: Date;
  last_login_at: Date | null;
  /** argon2id PHC string; null: no password (single sign-on only, or an invitation not taken up). */
  password_hash: string | null;
  password_changed_at: Date | null;
  /** Who issued the set-password link that set the password: `user:<id>`, `api_key:<id>`, `system:…`, `forgot-password`. */
  password_from: string | null;
  /** An owner or admin without a second factor must set one up from then on (null: at once). */
  second_factor_due_at: Date | null;
  totp_secret_enc: string | null;
  totp_pending_enc: string | null;
  totp_last_step: string | null;
  totp_confirmed_at: Date | null;
  lock_notice_at: Date | null;
  code_notice_at: Date | null;
  /** Read with userExtras(): the user has a passkey. */
  has_passkey?: boolean;
  /** Set by the caller (SignIns.heldUsers): sign-in attempts are held off or slowed down. */
  held?: boolean;
}

/** The host passkeys are made for (PUBLIC_BASE_URL's), set when the services start; passkeys of another host do not count. */
let passkeyHost: string | null = null;
export const setPasskeyHost = (host: string): void => {
  passkeyHost = host;
};

/** Columns computed for a user row (alias `t`): has_passkey (a passkey for this host). */
export const userExtras = (sql: Tx, t: string) =>
  sql`EXISTS (SELECT 1 FROM console_passkeys p WHERE p.user_id = ${sql(t)}.id ${passkeyHost ? sql`AND p.rp_id = ${passkeyHost}` : sql``}) AS has_passkey`;

/** The second factors a user has (recovery codes are a way back in, not a factor). */
export const secondFactors = (r: UserRow): ("totp" | "passkey")[] => [...(r.totp_secret_enc ? (["totp"] as const) : []), ...(r.has_passkey ? (["passkey"] as const) : [])];

export const toConsoleUser = (r: UserRow): ConsoleUser => ({
  id: r.id,
  email: r.email,
  name: r.name,
  role: r.role,
  disabled: r.disabled,
  lastLoginAt: isoOrNull(r.last_login_at),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
  password: r.password_hash !== null,
  sso: r.oidc_subject !== null,
  secondFactors: secondFactors(r),
  secondFactorDueAt: isoOrNull(r.second_factor_due_at),
  ...(r.held !== undefined ? { signInHeld: r.held } : {}),
});

export async function listUsers(sql: Tx, tenantId: string): Promise<UserRow[]> {
  return sql<UserRow[]>`SELECT u.*, ${userExtras(sql, "u")} FROM console_users u WHERE tenant_id = ${tenantId} ORDER BY lower(email)`;
}

export async function getUser(sql: Tx, tenantId: string, id: string): Promise<UserRow | null> {
  const [r] = await sql<UserRow[]>`SELECT u.*, ${userExtras(sql, "u")} FROM console_users u WHERE tenant_id = ${tenantId} AND id = ${id}`;
  return r ?? null;
}

/** Returns null when the e-mail is already taken in this tenant. */
export async function createUser(sql: Tx, tenantId: string, u: { email: string; name: string | null; role: Role }): Promise<UserRow | null> {
  const [r] = await sql<UserRow[]>`
    INSERT INTO console_users (id, tenant_id, email, name, role) VALUES (${newId("usr")}, ${tenantId}, ${u.email}, ${u.name}, ${u.role})
    ON CONFLICT DO NOTHING RETURNING *`;
  return r ?? null;
}

/** Owners and admins: what a link from someone else may not hand over. */
const privileged = (role: Role | undefined) => role === "owner" || role === "admin";

export async function updateUser(sql: Tx, tenantId: string, id: string, p: { name?: string | null; role?: Role; disabled?: boolean }): Promise<UserRow | null> {
  // Under the person's row lock: a set-password link being used at the same moment is seen whole (it locks the row first too).
  const [before] = await sql<{ role: Role; password_from: string | null }[]>`
    SELECT role, password_from FROM console_users WHERE tenant_id = ${tenantId} AND id = ${id} FOR NO KEY UPDATE`;
  const [r] = await sql<UserRow[]>`
    UPDATE console_users SET
      name = ${p.name !== undefined ? p.name : sql`name`},
      role = ${p.role ?? sql`role`},
      disabled = ${p.disabled ?? sql`disabled`},
      second_factor_due_at = ${
        p.role === "owner" || p.role === "admin"
          ? sql`CASE WHEN role NOT IN ('owner', 'admin') AND totp_secret_enc IS NULL
              AND NOT EXISTS (SELECT 1 FROM console_passkeys k WHERE k.user_id = console_users.id)
              THEN now() + make_interval(days => ${SECOND_FACTOR_GRACE_DAYS}) ELSE second_factor_due_at END`
          : sql`second_factor_due_at`
      },
      updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${id} RETURNING *, ${userExtras(sql, "console_users")}`;
  // A disabled user or a role change takes effect now: end their single sign-on login codes not yet redeemed, their
  // sessions and their sign-ins waiting for a next step (begun under the old role, or before the disable: re-enabling
  // must not let them finish). The codes first: a redemption at this moment holds its code until its session is
  // committed, so this waits for it and the session is deleted next.
  if (r && (p.disabled || p.role)) {
    await sql`DELETE FROM console_login_codes WHERE user_id = ${id}`;
    await sql`DELETE FROM console_sessions WHERE user_id = ${id}`;
    await sql`DELETE FROM console_pending_sign_ins WHERE user_id = ${id}`;
  }
  // A set-password link sent before someone became an owner or admin may have come from an admin: it ends.
  if (r && privileged(p.role)) await sql`DELETE FROM console_password_links WHERE user_id = ${id}`;
  // A password set through an admin's link (the admin may have used it): not carried into an owner or admin role,
  // nor the factors added with it. An owner sends a new link.
  if (r && before && privileged(p.role) && !privileged(before.role) && (await fromNonOwner(sql, tenantId, before.password_from))) {
    await sql`
      UPDATE console_users SET password_hash = NULL, password_changed_at = NULL, password_from = NULL, second_factor_due_at = NULL,
        totp_secret_enc = NULL, totp_pending_enc = NULL, totp_confirmed_at = NULL, totp_last_step = NULL, updated_at = now()
      WHERE id = ${id}`;
    await sql`DELETE FROM console_passkeys WHERE user_id = ${id}`;
    await sql`DELETE FROM console_recovery_codes WHERE user_id = ${id}`;
    await sql`DELETE FROM console_pending_sign_ins WHERE user_id = ${id}`;
    return getUser(sql, tenantId, id);
  }
  return r ?? null;
}

/** Whether a password came through a link issued by a person who is not an enabled owner of the organization now. */
async function fromNonOwner(sql: Tx, tenantId: string, from: string | null): Promise<boolean> {
  if (!from?.startsWith("user:")) return false;
  const [o] = await sql`SELECT 1 FROM console_users WHERE id = ${from.slice("user:".length)} AND tenant_id = ${tenantId} AND role = 'owner' AND NOT disabled`;
  return !o;
}

export async function deleteUser(sql: Tx, tenantId: string, id: string): Promise<boolean> {
  return (await sql`DELETE FROM console_users WHERE tenant_id = ${tenantId} AND id = ${id} RETURNING id`).length > 0;
}

/**
 * Locks the organization's row for a change to its users: changes that could leave it without an enabled
 * owner run one at a time. NO KEY UPDATE: rows that only reference the organization are not held up.
 */
export async function lockTenantUsers(tx: Tx, tenantId: string): Promise<void> {
  await tx`SELECT 1 FROM tenants WHERE id = ${tenantId} FOR NO KEY UPDATE`;
}

/**
 * Whether changing `user` to `next` (null: removing it) would leave the organization without an enabled
 * owner. Call it under lockTenantUsers, with the user read under the same lock.
 */
export async function wouldRemoveLastOwner(tx: Tx, user: UserRow, next: { role: Role; disabled: boolean } | null): Promise<boolean> {
  if (user.role !== "owner" || user.disabled) return false;
  if (next && next.role === "owner" && !next.disabled) return false;
  const [r] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM console_users WHERE tenant_id = ${user.tenant_id} AND role = 'owner' AND NOT disabled AND id <> ${user.id}`;
  return r!.n === 0;
}

// ------------------------------------------------------------------ SSO config

export interface SsoRow {
  tenant_id: string;
  enabled: boolean;
  issuer: string;
  client_id: string;
  client_secret_enc: string | null;
  allowed_domains: string[];
  auto_provision_role: Role | null;
  updated_at: Date;
  /** When setting it up turned the organization's passwords off (once per setup). */
  passwords_off_at: Date | null;
}

export const ssoRedirectUri = (publicBaseUrl: string) => `${publicBaseUrl.replace(/\/+$/, "")}/auth/oidc/callback`;

/** `key` reads the client secret, to say when it cannot be read. */
export const toSsoConfig = (r: SsoRow | null, publicBaseUrl: string, key: Buffer, ownerLinked = false): SsoConfig => ({
  enabled: r?.enabled ?? false,
  issuer: r?.issuer ?? "",
  clientId: r?.client_id ?? "",
  hasClientSecret: Boolean(r?.client_secret_enc),
  clientSecretUnreadable: isUnreadable(key, r?.client_secret_enc),
  allowedDomains: r?.allowed_domains ?? [],
  autoProvisionRole: r?.auto_provision_role ?? null,
  redirectUri: ssoRedirectUri(publicBaseUrl),
  updatedAt: r ? iso(r.updated_at) : null,
  passwordsOffAt: isoOrNull(r?.passwords_off_at ?? null),
  ownerLinked,
});

export async function getSso(sql: Tx, tenantId: string): Promise<SsoRow | null> {
  // A suspended tenant cannot sign in: its SSO configuration is not offered.
  const [r] = await sql<SsoRow[]>`
    SELECT s.* FROM sso_configs s JOIN tenants t ON t.id = s.tenant_id WHERE s.tenant_id = ${tenantId} AND t.status = 'active'`;
  return r ?? null;
}

/** Single sign-on settings as saved (the issuer without a final "/"); no client secret keeps the stored one. */
export interface SsoSettings {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret?: string | undefined;
  allowedDomains: string[];
  autoProvisionRole: Role | null;
}

/**
 * The owner-only actions that saving `next` over `saved` takes: setting up or changing the provider
 * (`sso.issuer`), switching single sign-on off (`sso.disable`), and changing anything else
 * (`sso.settings`: the client id or secret, the e-mail domains, accounts on first sign-in, switching
 * it on). Values sent as they are saved change nothing (domains in any order). Any client secret sent
 * counts as a change: comparing it with the stored one would tell another role whether a guess is right.
 */
export function ssoChanges(saved: SsoRow | null, next: SsoSettings): OwnerAction[] {
  if (!saved) return ["sso.issuer"];
  const out: OwnerAction[] = [];
  if (saved.issuer !== next.issuer) out.push("sso.issuer");
  if (saved.enabled && !next.enabled) out.push("sso.disable");
  const domains = (list: string[]) => [...new Set(list)].sort().join(",");
  if (
    (!saved.enabled && next.enabled) ||
    saved.client_id !== next.clientId ||
    next.clientSecret !== undefined ||
    domains(saved.allowed_domains) !== domains(next.allowedDomains) ||
    saved.auto_provision_role !== next.autoProvisionRole
  ) {
    out.push("sso.settings");
  }
  return out;
}

export async function putSso(sql: Tx, key: Buffer, tenantId: string, c: SsoSettings): Promise<SsoRow> {
  // The saved client secret goes only to the issuer's origin it was saved for: another one needs it again.
  const saved = c.clientSecret === undefined ? await getSso(sql, tenantId) : null;
  if (saved?.client_secret_enc && secretMoves(saved.issuer, c.issuer)) throw secretOriginChanged("clientSecret", "client secret", saved.issuer);
  const secret = c.clientSecret !== undefined ? encrypt(key, c.clientSecret) : null;
  const [r] = await sql<SsoRow[]>`
    INSERT INTO sso_configs (tenant_id, enabled, issuer, client_id, client_secret_enc, allowed_domains, auto_provision_role)
    VALUES (${tenantId}, ${c.enabled}, ${c.issuer}, ${c.clientId}, ${secret}, ${c.allowedDomains}, ${c.autoProvisionRole})
    ON CONFLICT (tenant_id) DO UPDATE SET
      enabled = EXCLUDED.enabled, issuer = EXCLUDED.issuer, client_id = EXCLUDED.client_id,
      client_secret_enc = coalesce(EXCLUDED.client_secret_enc, sso_configs.client_secret_enc),
      allowed_domains = EXCLUDED.allowed_domains, auto_provision_role = EXCLUDED.auto_provision_role, updated_at = now()
    RETURNING *`;
  return r!;
}

/**
 * The client secret; null when none is stored. One saved under another SECRET_KEY (logged once)
 * stops the sign-in with an OidcError saying so.
 */
export function ssoClientSecret(key: Buffer, r: SsoRow, log?: { warn: (obj: object, msg: string) => void }): string | null {
  if (!r.client_secret_enc) return null;
  const secret = readSecret(key, r.client_secret_enc, { kind: "sso", id: r.tenant_id, tenantId: r.tenant_id }, log);
  if (secret === null) {
    throw new OidcError("single sign-on cannot be used until an administrator enters its client secret again (it was saved under another SECRET_KEY); admin API keys still sign in");
  }
  return secret;
}

/** Tenants with SSO switched on (used to start a sign-in without naming the tenant). */
export async function enabledSsoTenants(sql: Tx, limit = 2): Promise<string[]> {
  return (await sql<{ tenant_id: string }[]>`SELECT s.tenant_id FROM sso_configs s JOIN tenants t ON t.id = s.tenant_id WHERE s.enabled AND t.status = 'active' ORDER BY s.tenant_id LIMIT ${limit}`).map((r) => r.tenant_id);
}

// ------------------------------------------------------------------ sign-in

export type LoginResult = { ok: true; user: UserRow } | { ok: false; reason: string };

/**
 * Find (or provision) the console user for a verified identity:
 * 1. a user already linked to this issuer + subject;
 * 2. otherwise an invited user with the same verified e-mail, which gets linked;
 * 3. otherwise a new user, if the tenant auto-provisions and the domain is allowed.
 */
export async function resolveLogin(
  sql: Sql,
  sso: SsoRow,
  id: { issuer: string; subject: string; email: string | null; emailVerified: boolean; name: string | null },
): Promise<LoginResult> {
  const domain = id.email?.split("@")[1] ?? "";
  const domainOk = sso.allowed_domains.length === 0 || sso.allowed_domains.includes(domain);
  return sql.begin(async (tx) => {
    let [user] = await tx<UserRow[]>`
      SELECT * FROM console_users WHERE tenant_id = ${sso.tenant_id} AND oidc_issuer = ${id.issuer} AND oidc_subject = ${id.subject}`;
    if (!user) {
      if (!id.email || !id.emailVerified) return { ok: false, reason: "your identity provider did not share a verified e-mail address" } as const;
      if (!domainOk) return { ok: false, reason: `sign-in is not allowed for ${domain}` } as const;
      [user] = await tx<UserRow[]>`
        UPDATE console_users SET oidc_issuer = ${id.issuer}, oidc_subject = ${id.subject}, updated_at = now()
        WHERE tenant_id = ${sso.tenant_id} AND lower(email) = ${id.email} AND oidc_subject IS NULL RETURNING *`;
      if (!user && sso.auto_provision_role) {
        [user] = await tx<UserRow[]>`
          INSERT INTO console_users (id, tenant_id, email, name, role, oidc_issuer, oidc_subject)
          VALUES (${newId("usr")}, ${sso.tenant_id}, ${id.email}, ${id.name}, ${sso.auto_provision_role}, ${id.issuer}, ${id.subject})
          ON CONFLICT DO NOTHING RETURNING *`;
      }
      if (!user) return { ok: false, reason: "you have not been invited to this console; ask an administrator" } as const;
    } else if (!domainOk) {
      return { ok: false, reason: `sign-in is not allowed for ${domain}` } as const;
    }
    if (user.disabled) return { ok: false, reason: "your account is disabled" } as const;
    const [updated] = await tx<UserRow[]>`
      UPDATE console_users SET last_login_at = now(), name = coalesce(name, ${id.name}) WHERE id = ${user.id} RETURNING *`;
    return { ok: true, user: updated! } as const;
  });
}

/** One-time code (60 s) that the console exchanges for a session token. */
export async function createLoginCode(sql: Tx, userId: string): Promise<string> {
  const code = randomToken(32);
  await sql`DELETE FROM console_login_codes WHERE expires_at < now()`;
  await sql`INSERT INTO console_login_codes (code_hash, user_id, expires_at) VALUES (${sha256(code)}, ${userId}, now() + interval '60 seconds')`;
  return code;
}

export async function redeemLoginCode(
  sql: Sql,
  code: string,
  hours: number,
  meta: { ip: string | null; userAgent: string | null },
): Promise<{ token: string; expiresAt: Date; user: UserRow } | null> {
  return sql.begin(async (tx) => {
    const [c] = await tx<{ user_id: string }[]>`
      DELETE FROM console_login_codes WHERE code_hash = ${sha256(code)} AND expires_at > now() RETURNING user_id`;
    if (!c) return null;
    const [user] = await tx<UserRow[]>`SELECT u.*, ${userExtras(tx, "u")} FROM console_users u WHERE id = ${c.user_id} AND NOT disabled`;
    if (!user) return null;
    return { ...(await createSession(tx, user.id, hours, meta, "sso", null)), user };
  });
}

export type SignInMethod = "sso" | "password";
export type SecondFactor = "totp" | "passkey" | "recovery";

/** A new console session token (shown once; only its hash is stored), with how the user signed in. */
export async function createSession(
  tx: Tx,
  userId: string,
  hours: number,
  meta: { ip: string | null; userAgent: string | null },
  method: SignInMethod,
  factor: SecondFactor | null,
): Promise<{ token: string; expiresAt: Date }> {
  const token = CONSOLE_SESSION_PREFIX + randomToken(32);
  const [s] = await tx<{ expires_at: Date }[]>`
    INSERT INTO console_sessions (token_hash, user_id, expires_at, ip, user_agent, method, factor)
    VALUES (${sha256(token)}, ${userId}, now() + make_interval(hours => ${hours}), ${meta.ip}, ${meta.userAgent?.slice(0, 300) ?? null}, ${method}, ${factor})
    RETURNING expires_at`;
  return { token, expiresAt: s!.expires_at };
}

/**
 * The active, enabled user behind a console session token. A password session counts only while the
 * organization allows passwords (also one opened by a sign-in that finished as they were turned off).
 */
export async function findSessionUser(sql: Tx, token: string): Promise<UserRow | null> {
  const hash = sha256(token);
  const [r] = await sql<(UserRow & { last_seen_at: Date })[]>`
    SELECT u.*, s.last_seen_at FROM console_sessions s JOIN console_users u ON u.id = s.user_id
      JOIN tenants t ON t.id = u.tenant_id
    WHERE s.token_hash = ${hash} AND s.expires_at > now() AND NOT u.disabled AND t.status = 'active'
      AND (s.method = 'sso' OR t.local_passwords)`;
  if (r && Date.now() - r.last_seen_at.getTime() > 60_000) {
    await sql`UPDATE console_sessions SET last_seen_at = now() WHERE token_hash = ${hash}`;
  }
  return r ?? null;
}

export async function endSession(sql: Tx, token: string): Promise<void> {
  await sql`DELETE FROM console_sessions WHERE token_hash = ${sha256(token)}`;
}

export async function purgeSessions(sql: Tx): Promise<void> {
  await sql`DELETE FROM console_sessions WHERE expires_at < now()`;
  await sql`DELETE FROM console_login_codes WHERE expires_at < now()`;
  await sql`DELETE FROM console_password_links WHERE expires_at < now() OR used_at IS NOT NULL`;
  await sql`DELETE FROM console_pending_sign_ins WHERE expires_at < now()`;
  await sql`DELETE FROM console_ended_sign_ins WHERE expires_at < now()`;
  // Holds untouched for longer than the longest hold.
  await sql`DELETE FROM console_sign_in_holds WHERE updated_at < now() - make_interval(days => ${HOLD_KEEP_DAYS}) AND (held_until IS NULL OR held_until < now())`;
}
