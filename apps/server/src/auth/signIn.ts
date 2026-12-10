/**
 * Console sign-in with a password, next to single sign-on.
 *
 * - Accounts that qualify for a password: they have one, are not disabled, and their organization is
 *   active and allows passwords. Forgot-password uses the same test. One e-mail may have accounts in up
 *   to 5 organizations; each is checked.
 * - The password is checked against the e-mail's accounts that have one in an active organization that allows
 *   passwords, disabled or not (enabled ones first, at most 5), so the hashes do not depend on whether an account
 *   is disabled, nor on the password being right.
 * - Every failure looks the same to the client (401 sign_in_failed); an unknown e-mail runs one hash
 *   against a fixed value, and the database work before the answer is the same for every e-mail, so the
 *   time taken does not tell accounts apart either. One exception, for someone who knows the password: when
 *   only disabled accounts accept it, the answer is 403 account_disabled (before the second factor), so the
 *   person learns why, with the same work before it. The attempt still counts as a failed one.
 * - Holds per e-mail and client address, counted before anything is checked (a burst of requests at once
 *   cannot get past them): after 10 attempts without a completed sign-in, that address waits 15 minutes
 *   (after wrong codes: doubling, up to 24 hours). Someone who knows an e-mail cannot lock its owner out
 *   from elsewhere. Over 100 attempts in an hour for one e-mail, every address may try once a minute (a
 *   slow-down, never a lock). Holds live in console_sign_in_holds, keyed by HMACs of the e-mail and the
 *   address; the row with address '*' counts the e-mail's attempts in the current hour.
 * - A sign-in ends in the same `ga_cs_` session as single sign-on; its `auth.login` audit entry is
 *   written in the session's transaction, so there is no session without its entry.
 */
import { createHmac } from "node:crypto";
import type { Context } from "hono";
import { ErrorCode, type SignInStep } from "@m-ai-a/protocol";
import type { Sql } from "../db/pool.js";
import type { AppEnv, Services } from "../http/env.js";
import { recordAudit } from "../lib/audit.js";
import { inBackground } from "../lib/background.js";
import { deriveKey, sha256 } from "../lib/crypto.js";
import { ApiError, conflictBecause } from "../lib/errors.js";
import { randomToken } from "../lib/ids.js";
import { trySend } from "../lib/mail.js";
import { metrics } from "../lib/metrics.js";
import { activeTraceIds } from "../lib/telemetry.js";
import { iso } from "../lib/time.js";
import { createSession, secondFactors, toConsoleUser, userExtras, type SecondFactor, type UserRow } from "./console.js";
import {
  BACKOFF_FAILURES_PER_HOUR,
  BACKOFF_TRY_SECONDS,
  CODE_FAILURES_PER_ACCOUNT,
  CODE_HOLD_MAX_SECONDS,
  HOLD_FAILURES,
  HOLD_SECONDS,
  MAX_ACCOUNTS_PER_SIGN_IN,
  NOTICE_EVERY_SECONDS,
  PENDING_SECONDS,
  PER_IP,
} from "./limits.js";
import { approximateAddress, mailText } from "./mailTexts.js";
import { recoveryCodesLeft, recoveryKeys, type RecoveryKey } from "./recoveryCodes.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

/** A console user with what sign-in needs to know about their organization. */
export interface AccountRow extends UserRow {
  tenant_name: string;
  tenant_active: boolean;
  local_passwords: boolean;
}

/** The columns of an AccountRow, for a query over `console_users u JOIN tenants t`. */
export const accountColumns = (sql: Tx) => sql`u.*, ${userExtras(sql, "u")}, t.name AS tenant_name, (t.status = 'active') AS tenant_active, t.local_passwords`;

/** May sign in with a password: has one, is enabled, and the organization is active and allows passwords. */
export const qualifies = (a: AccountRow): boolean => a.password_hash !== null && !a.disabled && a.tenant_active && a.local_passwords;

/** Would qualify but is disabled: its password is checked too, so that a right one can say why it does not sign in. */
const disabledButQualifies = (a: AccountRow): boolean => a.disabled && qualifies({ ...a, disabled: false });

/** Who is asking: for the limits, the holds, the audit log and notices. */
export interface RequestMeta {
  /** The full client address (audit log, notices). */
  ip: string | null;
  /** The per-IP limit key: an IPv4 address, or an IPv6 /64. */
  ipKey: string;
  userAgent: string | null;
  requestId: string | null;
  method: string;
  route: string;
}

export const requestMeta = (c: Context<AppEnv>): RequestMeta => ({
  ip: c.get("clientAddress") ?? null,
  ipKey: c.get("clientIp") ?? "unknown",
  userAgent: c.req.header("user-agent")?.slice(0, 300) ?? null,
  requestId: c.get("requestId") ?? null,
  method: c.req.method,
  route: c.req.routePath || c.req.path,
});

/** The one answer for every failed sign-in. */
export const signInFailed = () =>
  new ApiError(ErrorCode.Unauthorized, "e-mail or password is wrong, or there were too many attempts; wait a few minutes and try again", { reason: "sign_in_failed" });

/**
 * A right password that only disabled accounts accept (no enabled one): 403, since the password was right but the
 * account may not sign in, as for other refusals that signing in again would not change. Never without the password.
 */
export const accountDisabled = () =>
  new ApiError(ErrorCode.Forbidden, "your access has been deactivated: ask an owner or administrator", { reason: "account_disabled" });

export type FailureCause = "password" | "code";
/** Why an attempt on a known account failed, as `auth.login-denied` records it. */
/** `busy`: counted, but the password was not checked (the hash queue was full: the answer was 503). */
export type DeniedReason = "password" | "second-factor" | "disabled" | "passwords_off" | "busy";

/** The row of console_sign_in_holds that counts an e-mail's attempts in the current hour (all addresses). */
const ACCOUNT_ROW = "*";
/** The row that counts an e-mail's wrong second-factor codes since its last completed sign-in (all addresses). */
const CODES_ROW = "codes";

/** What one attempt led to: let through or refused, and what it started (for the audit log and notices). */
export interface Attempt {
  allowed: boolean;
  /** A hold of this address started now, this long (seconds). */
  holdSeconds: number | null;
  /** The e-mail's slow-down started now. */
  slowDown: boolean;
  /** When refused: seconds until this address may try again. */
  retryAfter: number;
}

export class SignIns {
  private readonly holdKey: Buffer;
  readonly recoveryKeys: RecoveryKey[];

  constructor(private readonly s: Services) {
    this.holdKey = deriveKey(s.cfg.SECRET_KEY, "sign-in-address");
    this.recoveryKeys = recoveryKeys(s.cfg);
  }

  private mac(kind: string, value: string): string {
    return createHmac("sha256", this.holdKey).update(`${kind}\n${value}`).digest("base64url").slice(0, 32);
  }

  /** The stored form of a client address (an IPv4 address or an IPv6 /64): an HMAC, never the address. */
  address(meta: RequestMeta): string {
    return this.mac("address", meta.ipKey);
  }

  /** The stored form of an e-mail for holds, whether an account has it or not: an HMAC of it in lower case. */
  subject(email: string): string {
    return this.mac("email", email.trim().toLowerCase());
  }

  /**
   * The stored form of one account for its count of wrong second-factor codes: an HMAC of its id. Per account, not
   * per e-mail: the code step comes after the password picked the account, so an account of the same e-mail in
   * another organization neither adds to it nor clears it.
   */
  accountSubject(userId: string): string {
    return this.mac("account", userId);
  }

  /** Every account with this e-mail (only in `tenant` when given), the first 20 by organization. */
  async accountsByEmail(email: string, tenant?: string): Promise<AccountRow[]> {
    const { sql } = this.s;
    return sql<AccountRow[]>`
      SELECT ${accountColumns(sql)} FROM console_users u JOIN tenants t ON t.id = u.tenant_id
      WHERE lower(u.email) = ${email.trim().toLowerCase()} ${tenant ? sql`AND u.tenant_id = ${tenant}` : sql``}
      ORDER BY u.tenant_id LIMIT 20`;
  }

  /** The accounts that qualify for a password with this e-mail, at most 5. */
  async qualifying(email: string, tenant?: string): Promise<AccountRow[]> {
    return (await this.accountsByEmail(email, tenant)).filter(qualifies).slice(0, MAX_ACCOUNTS_PER_SIGN_IN);
  }

  async account(userId: string, tx: Tx = this.s.sql): Promise<AccountRow | null> {
    const [r] = await tx<AccountRow[]>`SELECT ${accountColumns(tx)} FROM console_users u JOIN tenants t ON t.id = u.tenant_id WHERE u.id = ${userId}`;
    return r ?? null;
  }

  // ---------------------------------------------------------------- attempts and holds

  /**
   * Takes one attempt for this e-mail from this address, before anything is checked and in the same way
   * whether the e-mail has an account or not, so neither the answer nor its time tells them apart:
   * - while the address is held off: refused, and not counted;
   * - after HOLD_FAILURES attempts without a completed sign-in, the next one starts a hold of this address
   *   (HOLD_SECONDS; after codes, doubling each time up to CODE_HOLD_MAX_SECONDS) and is refused;
   * - over BACKOFF_FAILURES_PER_HOUR counted attempts this hour for the e-mail, each address may try once a
   *   minute (a slow-down, never a lock).
   * Two requests at once are counted one after the other (each statement updates one row).
   */
  async attempt(subject: string, address: string, cause: FailureCause): Promise<Attempt> {
    const { sql } = this.s;
    const [row] = await sql<{ failures: number; held: boolean; left: number }[]>`
      INSERT INTO console_sign_in_holds (subject, address, failures) VALUES (${subject}, ${address}, 1)
      ON CONFLICT (subject, address) DO UPDATE SET
        failures = CASE WHEN console_sign_in_holds.held_until > now() THEN console_sign_in_holds.failures ELSE console_sign_in_holds.failures + 1 END,
        updated_at = now()
      RETURNING failures, coalesce(held_until > now(), false) AS held, coalesce(ceil(extract(epoch FROM held_until - now())), 0)::int AS left`;
    if (row!.held) return { allowed: false, holdSeconds: null, slowDown: false, retryAfter: row!.left };
    if (row!.failures > HOLD_FAILURES) {
      const length = cause === "code" ? sql`least(${HOLD_SECONDS} * power(2, code_holds), ${CODE_HOLD_MAX_SECONDS})` : sql`${HOLD_SECONDS}`;
      // One caller starts it: the count is reset in the same statement.
      const [h] = await sql<{ seconds: number }[]>`
        UPDATE console_sign_in_holds SET
          failures = 0, code_holds = code_holds + ${cause === "code" ? 1 : 0}, held_until = now() + make_interval(secs => ${length}), updated_at = now()
        WHERE subject = ${subject} AND address = ${address} AND failures > ${HOLD_FAILURES}
        RETURNING round(extract(epoch FROM held_until - now()))::int AS seconds`;
      return { allowed: false, holdSeconds: h?.seconds ?? null, slowDown: false, retryAfter: h?.seconds ?? HOLD_SECONDS };
    }
    const [hour] = await sql<{ failures: number }[]>`
      INSERT INTO console_sign_in_holds (subject, address, failures) VALUES (${subject}, ${ACCOUNT_ROW}, 1)
      ON CONFLICT (subject, address) DO UPDATE SET
        failures = CASE WHEN console_sign_in_holds.updated_at < date_trunc('hour', now()) THEN 1 ELSE console_sign_in_holds.failures + 1 END,
        updated_at = now()
      RETURNING failures`;
    const slowDown = hour!.failures === BACKOFF_FAILURES_PER_HOUR + 1;
    if (hour!.failures > BACKOFF_FAILURES_PER_HOUR) {
      // This address's one try for the next minute; a request at the same moment does not get it too.
      const taken = await sql`
        UPDATE console_sign_in_holds SET held_until = now() + make_interval(secs => ${BACKOFF_TRY_SECONDS}), updated_at = now()
        WHERE subject = ${subject} AND address = ${address} AND (held_until IS NULL OR held_until <= now()) RETURNING 1`;
      if (!taken.length) return { allowed: false, holdSeconds: null, slowDown, retryAfter: BACKOFF_TRY_SECONDS };
    }
    return { allowed: true, holdSeconds: null, slowDown, retryAfter: 0 };
  }

  /**
   * After the answer, for the known accounts of the e-mail (any organization that is active): `auth.locked`
   * when a hold or the slow-down started, with a notice to accounts that sign in with a password;
   * `auth.login-denied` for an attempt that was checked and failed (`denied`). Attempts refused while
   * held off write nothing (the metric counts them), so an attack cannot flood the log.
   */
  recordAttempt(accounts: AccountRow[], attempt: Attempt, meta: RequestMeta, cause: FailureCause, denied: ((a: AccountRow) => DeniedReason) | null): void {
    const known = accounts.filter((a) => a.tenant_active);
    if (!known.length || (attempt.holdSeconds === null && !attempt.slowDown && !(attempt.allowed && denied))) return;
    inBackground(this.s.log, "sign-in audit", async () => {
      for (const a of known) {
        const write = (action: string, changes: unknown) => this.audit(this.s.sql, a, action, changes, meta).catch((err) => this.logAuditError(err));
        if (attempt.holdSeconds !== null) await write("auth.locked", { cause, seconds: attempt.holdSeconds });
        if (attempt.slowDown) await write("auth.locked", { cause, slowDown: true });
        if (attempt.allowed && denied) await write("auth.login-denied", { reason: denied(a) });
        if ((attempt.holdSeconds !== null || attempt.slowDown) && qualifies(a)) this.notice(a, "held", meta);
      }
    });
  }

  /** Seconds the code step of this account (accountSubject) still waits for, from every address (0: it does not). */
  async codeStepHeld(subject: string): Promise<number> {
    const [r] = await this.s.sql<{ left: number }[]>`
      SELECT coalesce(ceil(extract(epoch FROM held_until - now())), 0)::int AS left FROM console_sign_in_holds
      WHERE subject = ${subject} AND address = ${CODES_ROW} AND held_until > now()`;
    return r?.left ?? 0;
  }

  /**
   * Takes one second-factor code check for the account (accountSubject) from all addresses, before the code is looked at (a
   * burst of requests cannot get past it): refused while the code step waits; the check after
   * CODE_FAILURES_PER_ACCOUNT without a completed sign-in starts the wait (each time twice as long) and is
   * refused. A correct code ends the count (see succeeded).
   */
  async takeCodeCheck(subject: string): Promise<{ allowed: boolean; retryAfter: number; holdSeconds: number | null }> {
    const { sql } = this.s;
    const [row] = await sql<{ failures: number }[]>`
      INSERT INTO console_sign_in_holds (subject, address, failures) VALUES (${subject}, ${CODES_ROW}, 1)
      ON CONFLICT (subject, address) DO UPDATE SET failures = console_sign_in_holds.failures + 1, updated_at = now()
        WHERE console_sign_in_holds.held_until IS NULL OR console_sign_in_holds.held_until <= now()
      RETURNING failures`;
    if (!row) return { allowed: false, retryAfter: Math.max(1, await this.codeStepHeld(subject)), holdSeconds: null };
    if (row.failures <= CODE_FAILURES_PER_ACCOUNT) return { allowed: true, retryAfter: 0, holdSeconds: null };
    // One caller starts it: the count is reset in the same statement.
    const [h] = await sql<{ seconds: number }[]>`
      UPDATE console_sign_in_holds SET
        failures = 0, code_holds = code_holds + 1,
        held_until = now() + make_interval(secs => least(${HOLD_SECONDS} * power(2, code_holds), ${CODE_HOLD_MAX_SECONDS})), updated_at = now()
      WHERE subject = ${subject} AND address = ${CODES_ROW} AND failures > ${CODE_FAILURES_PER_ACCOUNT}
      RETURNING round(extract(epoch FROM held_until - now()))::int AS seconds`;
    return { allowed: false, retryAfter: h?.seconds ?? Math.max(1, await this.codeStepHeld(subject)), holdSeconds: h?.seconds ?? null };
  }

  /**
   * A completed sign-in from this address: its count starts again; after a correct code, the code holds of
   * this address and the account's count of wrong codes too. `counted`: the attempts this sign-in counted from
   * this address (its password, its code checks).
   */
  private async succeeded(tx: Tx, account: AccountRow, meta: RequestMeta, codeChecked: boolean, counted: number): Promise<void> {
    // The count of an e-mail shared with another organization also guards that organization's account: a sign-in
    // here takes back only the attempts it counted from this address, so wrong guesses against the other account stay
    // counted.
    const shared = (await this.sharedEmails(tx, account.tenant_id, [account.email])).size > 0;
    await tx`
      UPDATE console_sign_in_holds SET
        ${shared ? tx`failures = greatest(failures - ${counted}, 0),` : tx`failures = 0, held_until = NULL, ${codeChecked ? tx`code_holds = 0,` : tx``}`}
        updated_at = now()
      WHERE subject = ${this.subject(account.email)} AND address = ${this.address(meta)}`;
    if (codeChecked) await tx`DELETE FROM console_sign_in_holds WHERE subject = ${this.accountSubject(account.id)} AND address = ${CODES_ROW}`;
  }

  /**
   * The e-mails among these that also have an account in another organization. Holds count per e-mail
   * across organizations, so one organization neither sees nor clears them for such an e-mail: they end
   * on their own.
   */
  async sharedEmails(tx: Tx, tenantId: string, emails: string[]): Promise<Set<string>> {
    const list = [...new Set(emails.map((e) => e.trim().toLowerCase()))];
    if (!list.length) return new Set();
    const rows = await tx<{ email: string }[]>`
      SELECT DISTINCT lower(email) AS email FROM console_users WHERE lower(email) IN ${tx(list)} AND tenant_id <> ${tenantId}`;
    return new Set(rows.map((r) => r.email));
  }

  /**
   * Ends the holds of one account (Unlock; a password set with a link; a reset): its wait for wrong codes, and every
   * hold and the slow-down of its e-mail when all the e-mail's accounts are in its organization. Holds of an e-mail
   * shared with another organization count for both, so they are not cleared from one: they end on their own.
   */
  async clearHolds(tx: Tx, account: Pick<AccountRow, "id" | "email" | "tenant_id">): Promise<void> {
    await tx`DELETE FROM console_sign_in_holds WHERE subject = ${this.accountSubject(account.id)} AND address = ${CODES_ROW}`;
    if ((await this.sharedEmails(tx, account.tenant_id, [account.email])).size) return;
    await tx`DELETE FROM console_sign_in_holds WHERE subject = ${this.subject(account.email)}`;
  }

  /**
   * The people among these whose sign-in is held off or slowed down: their own wait for wrong codes, or the holds of
   * their e-mail (also one shared with another organization, shown alike so the list does not tell it apart; Unlock
   * cannot clear those, they end on their own). Returns their ids.
   */
  async heldUsers(users: { id: string; email: string }[]): Promise<Set<string>> {
    const bySubject = new Map<string, string[]>();
    const add = (subject: string, id: string) => bySubject.set(subject, [...(bySubject.get(subject) ?? []), id]);
    for (const u of users) {
      add(this.accountSubject(u.id), u.id);
      add(this.subject(u.email), u.id);
    }
    if (!bySubject.size) return new Set();
    const rows = await this.s.sql<{ subject: string }[]>`
      SELECT DISTINCT subject FROM console_sign_in_holds
      WHERE subject IN ${this.s.sql([...bySubject.keys()])}
        AND (held_until > now() OR (address = ${ACCOUNT_ROW} AND failures > ${BACKOFF_FAILURES_PER_HOUR} AND updated_at >= date_trunc('hour', now())))`;
    return new Set(rows.flatMap((r) => bySubject.get(r.subject)!));
  }

  // ---------------------------------------------------------------- sign-in

  /** POST /auth/password. */
  async signIn(input: { email: string; password: string; tenant?: string | undefined }, meta: RequestMeta): Promise<SignInStep> {
    const { sql, passwords } = this.s;
    await this.s.limiter.hit(`auth:password:${meta.ipKey}`, PER_IP.password.limit, PER_IP.password.seconds);
    const all = await this.accountsByEmail(input.email, input.tenant);
    // Enabled accounts first, so a disabled one never takes the place of one that may sign in.
    const candidates = [...all.filter(qualifies), ...all.filter(disabledButQualifies)].slice(0, MAX_ACCOUNTS_PER_SIGN_IN);
    const attempt = await this.attempt(this.subject(input.email), this.address(meta), "password");
    const matched: AccountRow[] = [];
    try {
      if (attempt.allowed) {
        for (const a of candidates) if (await passwords.verify(a.password_hash!, input.password)) matched.push(a);
        if (!candidates.length) await passwords.dummy(input.password);
      } else {
        // Refused without looking, in the time the checks would take.
        for (let i = 0; i < Math.max(1, candidates.length); i++) await passwords.dummy(input.password);
      }
    } catch (err) {
      // The hash queue was full (503 busy): the attempt counted above is still recorded, and a hold it started too.
      if (err instanceof ApiError && err.code === ErrorCode.Busy) {
        this.recordAttempt(all, attempt, meta, "password", (a) => (a.disabled ? "disabled" : !a.local_passwords ? "passwords_off" : "busy"));
      }
      throw err;
    }
    // A right password of a disabled account signs nobody in: an enabled account that accepts it wins.
    const accepted = matched.filter(qualifies);
    if (!accepted.length) {
      // One count for every refusal: the public metrics must not tell known e-mails from unknown ones.
      metrics.signIns.inc({ outcome: "refused" });
      this.recordAttempt(all, attempt, meta, "password", (a) => (a.disabled ? "disabled" : !a.local_passwords ? "passwords_off" : "password"));
      // Only someone who knows the password learns that the account is disabled, after the same work as any refusal.
      throw matched.length ? accountDisabled() : signInFailed();
    }
    this.recordAttempt(all, attempt, meta, "password", null);
    if (accepted.length > 1) {
      throw conflictBecause("this e-mail and password work in more than one organization: enter the organization id", "tenant_required");
    }
    const account = accepted[0]!;
    let verified = account.password_hash!;
    if (passwords.needsRehash(verified)) {
      // A full queue leaves it for a later sign-in: the password was right, and the check below compares the hash checked.
      const phc = await passwords.hash(input.password).catch((err: unknown) => {
        if (err instanceof ApiError && err.code === ErrorCode.Busy) return null;
        throw err;
      });
      const rehashed = phc ? await sql`UPDATE console_users SET password_hash = ${phc} WHERE id = ${account.id} AND password_hash = ${verified} RETURNING 1` : [];
      if (phc && rehashed.length) verified = phc;
    }
    return sql.begin(async (tx) => {
      // The account as it is now, under the person's row lock (as a role change takes it): a promotion, a reset or a
      // change of the password since it was read above cleared or replaced the password checked, so this sign-in fails.
      await tx`SELECT 1 FROM console_users WHERE id = ${account.id} FOR NO KEY UPDATE`;
      const now = await this.account(account.id, tx);
      if (!now || !qualifies(now) || now.password_hash !== verified) {
        metrics.signIns.inc({ outcome: "refused" });
        throw signInFailed();
      }
      return this.next(tx, now, meta, true);
    });
  }

  /**
   * After a correct password (or a password set with a link): the second factor when the account has
   * one, its setup for owners and admins without one, otherwise a session. `counted`: this request counted a
   * password attempt from its address (not after a link).
   */
  async next(tx: Tx, account: AccountRow, meta: RequestMeta, counted: boolean): Promise<SignInStep> {
    const factors = secondFactors(account);
    const address = counted ? this.address(meta) : null;
    if (factors.length) {
      const left = await recoveryCodesLeft(tx, this.recoveryKeys, account.id);
      // `has_passkey` counts passkeys of this address of the console only (not those of a copied database).
      const pending = await this.createPending(tx, account.id, "second-factor", false, address);
      const methods = [...(account.totp_secret_enc ? (["totp"] as const) : []), ...(account.has_passkey ? (["passkey"] as const) : []), ...(left > 0 ? (["recovery"] as const) : [])];
      return { next: "second-factor", pending, methods };
    }
    if (secondFactorRequired(account)) {
      const due = account.second_factor_due_at;
      const postponable = due !== null && due.getTime() > Date.now();
      const pending = await this.createPending(tx, account.id, "setup", postponable, address);
      // Reset by an owner or admin, and no factor added by the person since: the setup says why it is asked again.
      // (Factors added in My account are recorded with the person as actor, not as target.)
      const [r] = await tx<{ reset: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM audit_log r
          WHERE r.tenant_id = ${account.tenant_id} AND r.target_id = ${account.id} AND r.action = 'users.second-factor-reset'
            AND NOT EXISTS (
              SELECT 1 FROM audit_log a
              WHERE a.tenant_id = ${account.tenant_id} AND a.actor_id = ${account.id} AND a.action = 'auth.second-factor-added' AND a.at > r.at)
        ) AS reset`;
      return { next: "setup", pending, postponable, dueAt: postponable ? iso(due) : null, ...(r!.reset ? { afterReset: true } : {}) };
    }
    return this.openSession(tx, account, meta, null, {}, counted ? 1 : 0);
  }

  /**
   * A pending sign-in: shown once, only its hash stored; it opens nothing but the next step of its purpose.
   * `address`: where its password attempt was counted from (address()), null when none was.
   */
  async createPending(tx: Tx, userId: string, purpose: "second-factor" | "setup", postponable: boolean, address: string | null): Promise<string> {
    const token = randomToken(32);
    await tx`
      INSERT INTO console_pending_sign_ins (token_hash, user_id, purpose, postponable, expires_at, address)
      VALUES (${sha256(token)}, ${userId}, ${purpose}, ${postponable}, now() + make_interval(secs => ${PENDING_SECONDS}), ${address})`;
    return token;
  }

  /**
   * The session at the end of a password sign-in, its `auth.login` entry in the same transaction, and a
   * fresh count for this address. `factor`: the second factor just checked (null: none needed or postponed).
   * `counted`: the attempts this sign-in counted from this address (see succeeded).
   */
  async openSession(
    tx: Tx,
    account: AccountRow,
    meta: RequestMeta,
    factor: SecondFactor | null,
    extra: { recoveryCodes?: string[]; recoveryCodesLeft?: number } = {},
    counted = 0,
  ): Promise<SignInStep> {
    const s = await createSession(tx, account.id, this.s.cfg.CONSOLE_SESSION_HOURS, { ip: meta.ip, userAgent: meta.userAgent }, "password", factor);
    await tx`UPDATE console_users SET last_login_at = now() WHERE id = ${account.id}`;
    await this.audit(tx, account, "auth.login", { method: "password", factor }, meta);
    await this.succeeded(tx, account, meta, factor === "totp" || factor === "passkey" || factor === "recovery", counted);
    metrics.signIns.inc({ outcome: "done" });
    const user = (await this.account(account.id, tx))!;
    return { next: "done", token: s.token, expiresAt: s.expiresAt.toISOString(), user: toConsoleUser(user), ...extra };
  }

  // ---------------------------------------------------------------- audit and notices

  /** An audit entry for a sign-in step, filed under the account's organization. */
  async audit(tx: Tx, account: Pick<UserRow, "id" | "tenant_id" | "email">, action: string, changes: unknown, meta: RequestMeta): Promise<void> {
    const ids = activeTraceIds();
    await recordAudit(tx, {
      tenant_id: account.tenant_id,
      actor_type: "user",
      actor_id: account.id,
      actor_name: account.email,
      action,
      method: meta.method,
      route: meta.route,
      target_type: "users",
      target_id: account.id,
      status: 200,
      ip: meta.ip,
      user_agent: meta.userAgent,
      request_id: meta.requestId,
      trace_id: "trace_id" in ids ? ids.trace_id : null,
      changes,
    });
  }

  logAuditError(err: unknown): void {
    this.s.log.error({ err }, "audit log write failed");
  }

  /**
   * A notice to the account's own address (only accounts with a password, only with mail set up), at most
   * one a day of each kind: attempts held off, or wrong codes after a correct password. Sent after the answer.
   */
  notice(account: AccountRow, kind: "held" | "codes", meta: RequestMeta): void {
    const { sql, mailer, log } = this.s;
    if (!mailer.configured || account.password_hash === null) return;
    const column = kind === "held" ? "lock_notice_at" : "code_notice_at";
    inBackground(log, `${kind} notice`, async () => {
      const [r] = await sql<{ email: string }[]>`
        UPDATE console_users SET ${sql(column)} = now()
        WHERE id = ${account.id} AND (${sql(column)} IS NULL OR ${sql(column)} < now() - make_interval(secs => ${NOTICE_EVERY_SECONDS}))
        RETURNING email`;
      if (!r) return;
      const text = mailText({ kind, organisation: account.tenant_name, email: r.email, at: new Date(), address: approximateAddress(meta.ip), browser: meta.userAgent ?? "" });
      await trySend(mailer, log, kind, { to: r.email, ...text });
    });
  }
}

/** Owners and admins who sign in with a password must use a second factor. */
export const secondFactorRequired = (u: Pick<UserRow, "role">): boolean => u.role === "owner" || u.role === "admin";
