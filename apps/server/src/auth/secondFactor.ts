/**
 * The second factor of password sign-ins: authenticator codes and recovery codes at sign-in, its setup
 * when owners and admins must have one, and the person's own changes in My account.
 *
 * - A pending sign-in (`pending`) opens only the next step of its purpose, for 5 minutes and 5 code checks
 *   (each check is reserved on it before the code is looked at, so requests at once cannot get past 5);
 *   the step that succeeds uses it up in the session's transaction. A password change, a change of the
 *   authenticator and an admin's reset end the person's pending sign-ins; a `setup` one ends once the
 *   account has a factor, and its later steps say so (`410 factor_added`, kept in console_ended_sign_ins
 *   until it would have expired) rather than that it expired.
 * - Code checks count, before the code is looked at, as attempts for the e-mail and address (holds that
 *   double), and for the e-mail from all addresses (past 20 since the last completed sign-in, the code step
 *   waits for the whole account).
 * - A new authenticator is kept apart (`totp_pending_enc`) until one code confirms it, so an abandoned setup
 *   leaves the one that works. Secrets are encrypted with SECRET_KEY like other stored secrets.
 */
import { ErrorCode, type Role, type SignInStep } from "@m-ai-a/protocol";
import type { Sql } from "../db/pool.js";
import type { Services } from "../http/env.js";
import { inBackground } from "../lib/background.js";
import { readBrand } from "../lib/brand.js";
import { encrypt, sha256 } from "../lib/crypto.js";
import { ApiError, conflictBecause, forbidden, notFound } from "../lib/errors.js";
import { trySend } from "../lib/mail.js";
import { metrics } from "../lib/metrics.js";
import { readSecret } from "../lib/storedSecrets.js";
import { secondFactors, type UserRow } from "./console.js";
import { CODE_CHECKS_PER_ACCOUNT, PENDING_SECONDS, PENDING_WRONG_CODES, PER_IP } from "./limits.js";
import { mailText, type MailKind } from "./mailTexts.js";
import { normalizeRecoveryCode, recoveryCodesLeft, replaceRecoveryCodes, useRecoveryCode, type RecoveryKey } from "./recoveryCodes.js";
import { qualifies, secondFactorRequired, type AccountRow, type Attempt, type RequestMeta, type SignIns } from "./signIn.js";
import { claimTotpStep, newTotpSecret, totpSetup, totpStep } from "./totp.js";
import { Passkeys, type PasskeyRow } from "./passkeys.js";
import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from "@simplewebauthn/server";

type Tx = Sql | import("postgres").TransactionSql<{}>;

export type PendingPurpose = "second-factor" | "setup";

interface PendingRow {
  user_id: string;
  purpose: PendingPurpose;
  postponable: boolean;
  wrong_codes: number;
  challenge: string | null;
  /** Where its password attempt was counted from (SignIns.address), null when none was. */
  address: string | null;
  /** Its code checks from that address. */
  address_checks: number;
}

const PENDING_COLUMNS = ["user_id", "purpose", "postponable", "wrong_codes", "challenge", "address", "address_checks"];

/** One answer for a pending sign-in that is unknown, expired, used, ended or of another purpose. */
export const pendingExpired = () => new ApiError(ErrorCode.NotFound, "this sign-in has expired; start again", { reason: "pending_expired" }, undefined, 410);
/** A setup sign-in ended because a second factor was set up meanwhile (in another tab, or in My account). */
export const factorAdded = () =>
  new ApiError(ErrorCode.NotFound, "a second factor was set up meanwhile (in another tab, say): sign in again and use it", { reason: "factor_added" }, undefined, 410);
/** `left`: the checks this sign-in still has (the client warns before the last one). */
export const codeWrong = (left?: number) =>
  new ApiError(ErrorCode.Unauthorized, "the code is wrong; check that your phone's time is correct", { reason: "code_wrong", ...(left === undefined ? {} : { left }) });
/** A right code whose time step was already used (another tab, or the setup a moment ago): the next one works. */
const codeUsed = (left: number) => new ApiError(ErrorCode.Unauthorized, "this code was already used; wait for the next one (at most 30 seconds)", { reason: "code_used", left });
/** The 5th wrong check ends the sign-in. */
const tooManyCodes = () => new ApiError(ErrorCode.NotFound, "too many wrong codes: for your safety, sign in again from the start", { reason: "too_many_codes" }, undefined, 410);
const held = (seconds: number) => new ApiError(ErrorCode.RateLimited, "too many wrong codes; wait and try again", { reason: "held" }, Math.max(1, seconds));
const stepUpRefused = () => forbidden("confirm with your current password or a code from your authenticator app", { reason: "step_up" });

/** Thrown inside a transaction to undo it when a code is wrong. */
class WrongCode extends Error {
  /** `used`: the code was right but its time step was taken already. */
  constructor(readonly used = false) {
    super();
  }
}

/** What a step-up may carry: the current password, or a current code from the authenticator app. */
export interface StepUp {
  current?: string | undefined;
  code?: string | undefined;
}

export class SecondFactors {
  private readonly keys: RecoveryKey[];
  readonly passkeys: Passkeys;

  constructor(
    private readonly s: Services,
    private readonly signIns: SignIns,
  ) {
    this.keys = signIns.recoveryKeys;
    this.passkeys = new Passkeys(s.cfg);
  }

  /** Unused recovery codes the server can check (those of a key removed from SECRET_KEY_PREVIOUS are not counted). */
  codesLeft(tx: Tx, userId: string): Promise<number> {
    return recoveryCodesLeft(tx, this.keys, userId);
  }

  // ---------------------------------------------------------------- pending sign-ins

  async findPending(tx: Tx, token: string, purpose: PendingPurpose): Promise<PendingRow | null> {
    const [r] = await tx<PendingRow[]>`
      SELECT ${tx(PENDING_COLUMNS)} FROM console_pending_sign_ins
      WHERE token_hash = ${sha256(token)} AND purpose = ${purpose} AND expires_at > now()`;
    return r ?? null;
  }

  /**
   * Why a pending sign-in cannot be used: a setup ended by a factor set up meanwhile says so (until it would have
   * expired); anything else is the one answer for an unknown, expired, used or ended sign-in.
   */
  private async gone(token: string, purpose: PendingPurpose, tx: Tx = this.s.sql): Promise<ApiError> {
    if (purpose !== "setup") return pendingExpired();
    const [r] = await tx`SELECT 1 FROM console_ended_sign_ins WHERE token_hash = ${sha256(token)} AND expires_at > now()`;
    return r ? factorAdded() : pendingExpired();
  }

  /** Uses a pending sign-in up: one caller gets it. */
  private async takePending(tx: Tx, token: string, purpose: PendingPurpose): Promise<PendingRow | null> {
    // The person's row first, then the pending sign-in: the order every change of an account takes them
    // (a password change, a factor change or a reset at the same moment runs before or after, never in a deadlock).
    const [p] = await tx<{ user_id: string }[]>`SELECT user_id FROM console_pending_sign_ins WHERE token_hash = ${sha256(token)}`;
    if (!p) return null;
    await tx`SELECT 1 FROM console_users WHERE id = ${p.user_id} FOR NO KEY UPDATE`;
    const [r] = await tx<PendingRow[]>`
      DELETE FROM console_pending_sign_ins WHERE token_hash = ${sha256(token)} AND purpose = ${purpose} AND expires_at > now()
      RETURNING ${tx(PENDING_COLUMNS)}`;
    if (!r) return null;
    // The account as it is now, under its lock: disabled or with passwords turned off since pendingAccount read it,
    // or (for a setup) with a factor added meanwhile, it does not go on.
    const now = await this.signIns.account(r.user_id, tx);
    if (!now || !qualifies(now)) return null;
    if (purpose === "setup" && secondFactors(now).length) throw factorAdded();
    return r;
  }

  /**
   * The attempts a sign-in counted from the address it completes from, taken back when its e-mail has an account in
   * another organization (SignIns.succeeded): its password when counted from there, and its code checks from there
   * (`code`: this step's check was counted, from here). A check from another address is not taken back here.
   */
  private counted(p: PendingRow, meta: RequestMeta, code: boolean): number {
    const here = p.address !== null && p.address === this.signIns.address(meta);
    if (!code) return here ? 1 : 0;
    return here ? 1 + p.address_checks : 1;
  }

  /**
   * Reserves one code check on a pending sign-in, before the code is looked at: at most 5 per sign-in,
   * also for requests sent at once. Returns how many it has had, or null when it has none left.
   */
  private async reserveCheck(token: string, purpose: PendingPurpose, meta: RequestMeta): Promise<number | null> {
    const [r] = await this.s.sql<{ checks: number }[]>`
      UPDATE console_pending_sign_ins SET wrong_codes = wrong_codes + 1,
        address_checks = address_checks + CASE WHEN address = ${this.signIns.address(meta)} THEN 1 ELSE 0 END
      WHERE token_hash = ${sha256(token)} AND purpose = ${purpose} AND expires_at > now() AND wrong_codes < ${PENDING_WRONG_CODES}
      RETURNING wrong_codes AS checks`;
    return r?.checks ?? null;
  }

  /** The pending sign-in and its account, while the account may still sign in with a password. */
  private async pendingAccount(token: string, purpose: PendingPurpose): Promise<{ pending: PendingRow; account: AccountRow }> {
    const pending = await this.findPending(this.s.sql, token, purpose);
    if (!pending) throw await this.gone(token, purpose);
    const account = await this.signIns.account(pending.user_id);
    if (!account || !qualifies(account)) {
      await this.s.sql`DELETE FROM console_pending_sign_ins WHERE token_hash = ${sha256(token)}`;
      throw pendingExpired();
    }
    // A setup is over once the account has a factor (added meanwhile elsewhere).
    if (purpose === "setup" && secondFactors(account).length) {
      await this.endSetups(this.s.sql, account.id);
      throw factorAdded();
    }
    return { pending, account };
  }

  /**
   * After a wrong code: the pending sign-in ends with its 5th check (then the person is told by e-mail, at
   * most once a day: someone else may know the password); otherwise 401.
   */
  private async wrongOnPending(token: string, checks: number, account: AccountRow, meta: RequestMeta, used = false): Promise<never> {
    if (checks >= PENDING_WRONG_CODES) {
      await this.s.sql`DELETE FROM console_pending_sign_ins WHERE token_hash = ${sha256(token)}`;
      this.signIns.notice(account, "codes", meta);
      throw tooManyCodes();
    }
    throw used ? codeUsed(PENDING_WRONG_CODES - checks) : codeWrong(PENDING_WRONG_CODES - checks);
  }

  /**
   * Ends the person's other setup sign-ins once a first factor is in (another tab cannot add a second one and new
   * codes), kept as ended for that reason until they would have expired, so their later steps say why.
   */
  private async endSetups(tx: Tx, userId: string): Promise<void> {
    await tx`
      WITH ended AS (DELETE FROM console_pending_sign_ins WHERE user_id = ${userId} AND purpose = 'setup' RETURNING token_hash, user_id, expires_at)
      INSERT INTO console_ended_sign_ins (token_hash, user_id, reason, expires_at)
      SELECT token_hash, user_id, 'factor_added', expires_at FROM ended
      ON CONFLICT (token_hash) DO NOTHING`;
  }

  /** Ends every sign-in of the person waiting for its next step. */
  private async endPending(tx: Tx, userId: string): Promise<void> {
    await tx`DELETE FROM console_pending_sign_ins WHERE user_id = ${userId}`;
  }

  /** The person's authenticator secret, or null; one saved under another SECRET_KEY stops with a clear answer. */
  private totpSecret(account: Pick<UserRow, "id" | "tenant_id" | "email">, enc: string | null): string | null {
    if (!enc) return null;
    const secret = readSecret(this.s.secretsKey, enc, { kind: "console_user", id: account.id, tenantId: account.tenant_id, name: account.email }, this.s.log);
    if (secret === null) {
      throw conflictBecause(
        "your authenticator app cannot be checked on this server (it was saved under another SECRET_KEY): use a recovery code, or ask an administrator to reset your second factor",
        "secret_unreadable",
      );
    }
    return secret;
  }

  /** Checks a code against the person's authenticator (taking its time step) or recovery codes, in `tx`. */
  private async checkCode(tx: Tx, account: AccountRow, code: string): Promise<{ factor: "totp" | "recovery"; left?: number } | "used" | null> {
    if (/^\s*\d{3}\s?\d{3}\s*$/.test(code)) {
      const secret = this.totpSecret(account, account.totp_secret_enc);
      const step = secret ? totpStep(secret, code) : null;
      if (step === null) return null;
      // A right code whose step was taken (another tab, or the setup just now): said apart, and still counted.
      return (await claimTotpStep(tx, account.id, step)) ? { factor: "totp" } : "used";
    }
    if (normalizeRecoveryCode(code)) {
      const used = await useRecoveryCode(tx, this.keys, account.id, code);
      return used ? { factor: "recovery", left: used.left } : null;
    }
    return null;
  }

  // ---------------------------------------------------------------- at sign-in

  /**
   * Counts a code check (a code or a passkey answer) before it is looked at: for the e-mail and address,
   * and for the account from all addresses. Refused (429 held) while either waits; a hold that starts here
   * is audited (`auth.locked`) and the person is told.
   */
  private async countCodeCheck(account: AccountRow, meta: RequestMeta): Promise<Attempt> {
    const subject = this.signIns.subject(account.email);
    const attempt = await this.signIns.attempt(subject, this.signIns.address(meta), "code");
    if (!attempt.allowed) {
      this.signIns.recordAttempt([account], attempt, meta, "code", null);
      throw held(attempt.retryAfter);
    }
    // Too many codes for this account from all addresses without a completed sign-in: the code step waits.
    const accountCheck = await this.signIns.takeCodeCheck(this.signIns.accountSubject(account.id));
    if (!accountCheck.allowed) {
      if (accountCheck.holdSeconds !== null) {
        await this.signIns.audit(this.s.sql, account, "auth.locked", { cause: "code", account: true, seconds: accountCheck.holdSeconds }, meta).catch((e) => this.signIns.logAuditError(e));
        this.signIns.notice(account, "codes", meta);
      }
      throw held(accountCheck.retryAfter);
    }
    return attempt;
  }

  /** POST /auth/second-factor: an authenticator code or a recovery code (told apart by shape). */
  async secondFactor(token: string, code: string, meta: RequestMeta): Promise<SignInStep> {
    await this.s.limiter.hit(`auth:codes:${meta.ipKey}`, PER_IP.codes.limit, PER_IP.codes.seconds);
    const { account } = await this.pendingAccount(token, "second-factor");
    const attempt = await this.countCodeCheck(account, meta);
    const checks = await this.reserveCheck(token, "second-factor", meta);
    if (checks === null) throw pendingExpired();
    let used: { factor: "totp" | "recovery"; left?: number } | null = null;
    try {
      const step = await this.s.sql.begin(async (tx) => {
        const taken = await this.takePending(tx, token, "second-factor");
        if (!taken) throw pendingExpired();
        const checked = await this.checkCode(tx, account, code);
        if (!checked || checked === "used") throw new WrongCode(checked === "used");
        used = checked;
        if (used.factor === "recovery") await this.signIns.audit(tx, account, "auth.recovery-code-used", { left: used.left }, meta);
        // After a recovery code, the codes left (the console suggests new ones when few are).
        const extra = used.factor === "recovery" ? { recoveryCodesLeft: used.left ?? 0 } : {};
        return this.signIns.openSession(tx, account, meta, used.factor, extra, this.counted(taken, meta, true));
      });
      this.signIns.recordAttempt([account], attempt, meta, "code", null);
      const u = used as { factor: "totp" | "recovery"; left?: number } | null;
      if (u?.factor === "recovery") this.mail(account, { kind: "recovery-used", organisation: account.tenant_name, email: account.email, at: new Date(), left: u.left ?? 0 });
      return step;
    } catch (err) {
      if (!(err instanceof WrongCode)) throw err;
      metrics.signIns.inc({ outcome: "code_wrong" });
      this.signIns.recordAttempt([account], attempt, meta, "code", () => "second-factor");
      return this.wrongOnPending(token, checks, account, meta, err.used);
    }
  }

  /** The issuer and account name the authenticator app shows: the console's brand (else the organization), and the e-mail. */
  private async appNames(account: AccountRow): Promise<[string, string]> {
    const brand = await readBrand(this.s.sql, account.tenant_id);
    return [brand.name?.trim() || account.tenant_name, `${account.tenant_name} (${account.email})`];
  }

  /** A new authenticator secret kept apart until a code confirms it; returns what the setup screen shows. */
  private async startTotp(account: AccountRow): Promise<{ secret: string; uri: string; qrSvg: string }> {
    const secret = newTotpSecret();
    await this.s.sql`UPDATE console_users SET totp_pending_enc = ${encrypt(this.s.secretsKey, secret)} WHERE id = ${account.id}`;
    const [issuer, label] = await this.appNames(account);
    return totpSetup(secret, issuer, label);
  }

  /**
   * Confirms the authenticator being set up with one of its codes: it replaces any earlier one in one
   * statement (only the secret that was checked moves). Returns false when the code is wrong.
   */
  private async confirmTotp(tx: Tx, account: AccountRow, code: string): Promise<boolean> {
    const [fresh] = await tx<{ totp_pending_enc: string | null }[]>`SELECT totp_pending_enc FROM console_users WHERE id = ${account.id}`;
    const enc = fresh?.totp_pending_enc ?? null;
    const secret = this.totpSecret(account, enc);
    if (!enc || !secret) throw conflictBecause("start setting up the authenticator app again", "setup_missing");
    const step = totpStep(secret, code);
    if (step === null) return false;
    const moved = await tx`
      UPDATE console_users SET totp_secret_enc = totp_pending_enc, totp_pending_enc = NULL, totp_confirmed_at = now(),
        totp_last_step = ${step}, second_factor_due_at = NULL, updated_at = now()
      WHERE id = ${account.id} AND totp_pending_enc = ${enc} RETURNING 1`;
    return moved.length === 1;
  }

  /** Setup and My account code checks: 10 per 15 minutes per person. */
  private async accountCodeLimit(userId: string): Promise<void> {
    await this.s.limiter.hit(`auth:account-codes:${userId}`, CODE_CHECKS_PER_ACCOUNT.limit, CODE_CHECKS_PER_ACCOUNT.seconds);
  }

  /** POST /auth/setup/totp. */
  async setupTotp(token: string, meta: RequestMeta): Promise<{ secret: string; uri: string; qrSvg: string }> {
    await this.s.limiter.hit(`auth:codes:${meta.ipKey}`, PER_IP.codes.limit, PER_IP.codes.seconds);
    const { account } = await this.pendingAccount(token, "setup");
    return this.startTotp(account);
  }

  /** POST /auth/setup/totp/confirm: the authenticator counts from now; recovery codes and a session come back. */
  async confirmSetupTotp(token: string, code: string, meta: RequestMeta): Promise<SignInStep> {
    await this.s.limiter.hit(`auth:codes:${meta.ipKey}`, PER_IP.codes.limit, PER_IP.codes.seconds);
    const { account } = await this.pendingAccount(token, "setup");
    await this.accountCodeLimit(account.id);
    const checks = await this.reserveCheck(token, "setup", meta);
    if (checks === null) throw await this.gone(token, "setup");
    try {
      const step = await this.s.sql.begin(async (tx) => {
        const taken = await this.takePending(tx, token, "setup");
        if (!taken) throw await this.gone(token, "setup", tx);
        if (!(await this.confirmTotp(tx, account, code))) throw new WrongCode();
        await this.endSetups(tx, account.id);
        const recoveryCodes = await replaceRecoveryCodes(tx, this.keys, account.id);
        await this.signIns.audit(tx, account, "auth.second-factor-added", { kind: "totp" }, meta);
        return this.signIns.openSession(tx, account, meta, "totp", { recoveryCodes }, this.counted(taken, meta, false));
      });
      this.mail(account, { kind: "factor-added", organisation: account.tenant_name, email: account.email, at: new Date(), factor: "totp" });
      return step;
    } catch (err) {
      if (!(err instanceof WrongCode)) throw err;
      return this.wrongOnPending(token, checks, account, meta);
    }
  }

  /** POST /auth/setup/postpone: only within the 7 days given to someone promoted without a factor. */
  async postpone(token: string, meta: RequestMeta): Promise<SignInStep> {
    const { account } = await this.pendingAccount(token, "setup");
    return this.s.sql.begin(async (tx) => {
      const [fresh] = await tx<{ due: boolean }[]>`SELECT second_factor_due_at > now() AS due FROM console_users WHERE id = ${account.id}`;
      const pending = await this.takePending(tx, token, "setup");
      if (!pending) throw await this.gone(token, "setup", tx);
      if (!pending.postponable || !fresh?.due) throw forbidden("a second factor is required now: set one up", { reason: "not_postponable" });
      await this.signIns.audit(tx, account, "auth.second-factor-postponed", null, meta);
      return this.signIns.openSession(tx, account, meta, null, {}, this.counted(pending, meta, false));
    });
  }

  // ---------------------------------------------------------------- My account

  /**
   * Checks a step-up: the current password, or a current code of the person's authenticator app (its time
   * step is taken, so it works once). A wrong one is audited (`auth.step-up-denied`) and counts toward the
   * person's code checks.
   */
  async stepUp(account: AccountRow, input: StepUp, action: string, meta: RequestMeta): Promise<void> {
    await this.accountCodeLimit(account.id);
    let ok = false;
    let check: "password" | "code" | "none" = "none";
    if (input.current && account.password_hash) {
      check = "password";
      ok = await this.s.passwords.verify(account.password_hash, input.current);
    } else if (input.code && account.totp_secret_enc) {
      check = "code";
      const secret = this.totpSecret(account, account.totp_secret_enc);
      const step = secret ? totpStep(secret, input.code) : null;
      ok = step !== null && (await claimTotpStep(this.s.sql, account.id, step));
    }
    if (ok) return;
    await this.signIns.audit(this.s.sql, account, "auth.step-up-denied", { check, action }, meta).catch((err) => this.signIns.logAuditError(err));
    throw stepUpRefused();
  }

  /** Ends the person's other sessions (the current one stays). */
  async endOtherSessions(tx: Tx, userId: string, currentToken: string | undefined): Promise<number> {
    const rows = await tx`DELETE FROM console_sessions WHERE user_id = ${userId} ${currentToken ? tx`AND token_hash <> ${sha256(currentToken)}` : tx``} RETURNING 1`;
    return rows.length;
  }

  /** PUT /v1/admin/me/password. */
  async changePassword(account: AccountRow, current: string, password: string, currentToken: string | undefined, meta: RequestMeta, rule: (p: string) => string | null): Promise<void> {
    await this.stepUp(account, { current }, "password", meta);
    const broken = rule(password);
    if (broken) throw new ApiError(ErrorCode.BadRequest, `the password does not meet the rules (${broken})`, { reason: "password_rule", rule: broken });
    const phc = await this.s.passwords.hash(password);
    await this.s.sql.begin(async (tx) => {
      // Only over the password the step-up checked: a reset or another change that landed meanwhile stays.
      const changed = await tx`
        UPDATE console_users SET password_hash = ${phc}, password_changed_at = now(), updated_at = now()
        WHERE id = ${account.id} AND password_hash = ${account.password_hash} RETURNING 1`;
      if (!changed.length) throw conflictBecause("the password was changed meanwhile: sign in again with the new one", "password_changed");
      await this.endOtherSessions(tx, account.id, currentToken);
      // A sign-in started with the old password does not go on.
      await this.endPending(tx, account.id);
    });
    this.mail(account, { kind: "password-changed", organisation: account.tenant_name, email: account.email, at: new Date() });
  }

  /** POST /v1/admin/me/totp: a new authenticator (kept apart until confirmed; the one that works stays until then). */
  async addTotp(account: AccountRow, input: StepUp, meta: RequestMeta): Promise<{ secret: string; uri: string; qrSvg: string }> {
    await this.stepUp(account, input, "totp.add", meta);
    return this.startTotp(account);
  }

  /** POST /v1/admin/me/totp/confirm: returns new recovery codes when the person had none left. */
  async confirmAddTotp(account: AccountRow, code: string, currentToken: string | undefined): Promise<{ recoveryCodes?: string[] }> {
    await this.accountCodeLimit(account.id);
    const out = await this.s.sql.begin(async (tx) => {
      if (!(await this.confirmTotp(tx, account, code))) throw codeWrong();
      await this.endOtherSessions(tx, account.id, currentToken);
      await this.endSetups(tx, account.id);
      await this.endPending(tx, account.id);
      return (await this.codesLeft(tx, account.id)) > 0 ? {} : { recoveryCodes: await replaceRecoveryCodes(tx, this.keys, account.id) };
    });
    this.mail(account, { kind: "factor-added", organisation: account.tenant_name, email: account.email, at: new Date(), factor: "totp" });
    return out;
  }

  /**
   * Whether removing one factor would leave an owner or admin with none, counted under the person's row
   * lock in `tx` (two removals at once cannot both pass). `removing`: the factor going.
   */
  private async wouldLeaveNoFactor(tx: Tx, account: AccountRow, removing: "totp" | "passkey"): Promise<boolean> {
    // The lock first, for every role (the order sign-ins take), then the role and the count in a statement of their
    // own: they see a promotion or a removal that committed before.
    await tx`SELECT 1 FROM console_users WHERE id = ${account.id} FOR NO KEY UPDATE`;
    const [r] = await tx<{ role: Role; totp: boolean; passkeys: number }[]>`
      SELECT u.role, totp_secret_enc IS NOT NULL AS totp,
        (SELECT count(*)::int FROM console_passkeys p WHERE p.user_id = u.id AND p.rp_id = ${this.passkeys.rpID}) AS passkeys
      FROM console_users u WHERE u.id = ${account.id}`;
    if (!r || !secondFactorRequired(r)) return false;
    const left = (r.totp ? 1 : 0) + r.passkeys - 1;
    return left < 1 && (removing === "totp" ? r.totp : r.passkeys > 0);
  }

  private lastFactor = () => conflictBecause("owners and admins keep at least one second factor: add another one first", "second_factor_required");

  /** DELETE /v1/admin/me/totp: owners and admins keep at least one factor (refused before the step-up is used, and again under the lock). */
  async removeTotp(account: AccountRow, input: StepUp, currentToken: string | undefined, meta: RequestMeta): Promise<void> {
    if (account.totp_secret_enc && (await this.wouldLeaveNoFactor(this.s.sql, account, "totp"))) throw this.lastFactor();
    await this.stepUp(account, input, "totp.remove", meta);
    if (!account.totp_secret_enc) return;
    await this.s.sql.begin(async (tx) => {
      if (await this.wouldLeaveNoFactor(tx, account, "totp")) throw this.lastFactor();
      await tx`UPDATE console_users SET totp_secret_enc = NULL, totp_pending_enc = NULL, totp_confirmed_at = NULL, updated_at = now() WHERE id = ${account.id}`;
      await this.endOtherSessions(tx, account.id, currentToken);
      await this.endPending(tx, account.id);
    });
    this.mail(account, { kind: "factor-removed", organisation: account.tenant_name, email: account.email, at: new Date(), factor: "totp" });
  }

  /** POST /v1/admin/me/recovery-codes: a new set (the old one stops working). */
  async newRecoveryCodes(account: AccountRow, input: StepUp, meta: RequestMeta): Promise<string[]> {
    if (!secondFactors(account).length) throw conflictBecause("add a second factor first: recovery codes are a way back in when it is lost", "second_factor_missing");
    await this.stepUp(account, input, "recovery-codes", meta);
    return this.s.sql.begin((tx) => replaceRecoveryCodes(tx, this.keys, account.id));
  }

  /**
   * DELETE /v1/admin/users/{id}/second-factors: everything removed, sessions and waiting sign-ins ended,
   * holds cleared (unless the e-mail is shared with another organization); owners and admins set one up again at once.
   * `allowed` checks the person's role as it is under their row lock (a promotion at the same moment counts).
   */
  async resetFor(account: AccountRow, by: string, allowed?: (role: Role) => void): Promise<void> {
    await this.s.sql.begin(async (tx) => {
      // The person's row first, then their waiting sign-ins (as takePending).
      const [now] = await tx<{ role: Role }[]>`SELECT role FROM console_users WHERE id = ${account.id} FOR NO KEY UPDATE`;
      if (!now) throw notFound("user");
      allowed?.(now.role);
      await tx`
        UPDATE console_users SET totp_secret_enc = NULL, totp_pending_enc = NULL, totp_confirmed_at = NULL, totp_last_step = NULL,
          second_factor_due_at = NULL, updated_at = now()
        WHERE id = ${account.id}`;
      await tx`DELETE FROM console_passkeys WHERE user_id = ${account.id}`;
      await tx`DELETE FROM console_recovery_codes WHERE user_id = ${account.id}`;
      await this.endPending(tx, account.id);
      await tx`DELETE FROM console_sessions WHERE user_id = ${account.id}`;
      await this.signIns.clearHolds(tx, account);
    });
    this.mail(account, { kind: "factor-reset", organisation: account.tenant_name, email: account.email, at: new Date(), by });
  }

  // ---------------------------------------------------------------- passkeys

  /** Stores a challenge on a pending sign-in (the next options replace it). */
  private async setChallenge(token: string, purpose: PendingPurpose, challenge: string): Promise<void> {
    const set = await this.s.sql`
      UPDATE console_pending_sign_ins SET challenge = ${challenge} WHERE token_hash = ${sha256(token)} AND purpose = ${purpose} AND expires_at > now() RETURNING 1`;
    if (!set.length) throw await this.gone(token, purpose);
  }

  /** Takes a pending sign-in's challenge: it works once, whatever the response turns out to be. */
  private async takeChallenge(token: string, purpose: PendingPurpose): Promise<string | null> {
    const [r] = await this.s.sql<{ challenge: string }[]>`
      UPDATE console_pending_sign_ins p SET challenge = NULL
      FROM (SELECT token_hash, challenge FROM console_pending_sign_ins WHERE token_hash = ${sha256(token)} AND purpose = ${purpose} AND expires_at > now() FOR NO KEY UPDATE) old
      WHERE p.token_hash = old.token_hash AND old.challenge IS NOT NULL
      RETURNING old.challenge`;
    return r?.challenge ?? null;
  }

  /** The name the authenticator shows for this console: its brand, else the organization. */
  private async rpName(account: AccountRow): Promise<string> {
    return (await this.appNames(account))[0];
  }

  /** POST /auth/passkey/options: a challenge for one of the person's passkeys. */
  async passkeyOptions(token: string, meta: RequestMeta): Promise<PublicKeyCredentialRequestOptionsJSON> {
    await this.s.limiter.hit(`auth:codes:${meta.ipKey}`, PER_IP.codes.limit, PER_IP.codes.seconds);
    const { account } = await this.pendingAccount(token, "second-factor");
    const options = await this.passkeys.authenticationOptions(this.s.sql, account.id);
    if (!options.allowCredentials?.length) throw conflictBecause("this account has no passkey for this address of the console: use a code", "no_passkey");
    await this.setChallenge(token, "second-factor", options.challenge);
    return options;
  }

  /** POST /auth/passkey: the passkey's answer finishes the sign-in. It counts like a code. */
  async passkeySignIn(token: string, response: AuthenticationResponseJSON, meta: RequestMeta): Promise<SignInStep> {
    await this.s.limiter.hit(`auth:codes:${meta.ipKey}`, PER_IP.codes.limit, PER_IP.codes.seconds);
    const { account } = await this.pendingAccount(token, "second-factor");
    const attempt = await this.countCodeCheck(account, meta);
    const checks = await this.reserveCheck(token, "second-factor", meta);
    if (checks === null) throw pendingExpired();
    const challenge = await this.takeChallenge(token, "second-factor");
    try {
      return await this.s.sql.begin(async (tx) => {
        if (!challenge) throw new WrongCode();
        const taken = await this.takePending(tx, token, "second-factor");
        if (!taken) throw pendingExpired();
        if (!(await this.passkeys.verifyAuthentication(tx, account.id, response, challenge))) throw new WrongCode();
        return this.signIns.openSession(tx, account, meta, "passkey", {}, this.counted(taken, meta, true));
      });
    } catch (err) {
      if (!(err instanceof WrongCode)) throw err;
      metrics.signIns.inc({ outcome: "code_wrong" });
      this.signIns.recordAttempt([account], attempt, meta, "code", () => "second-factor");
      return this.wrongOnPending(token, checks, account, meta);
    }
  }

  /** POST /auth/setup/passkey/options. */
  async setupPasskeyOptions(token: string, meta: RequestMeta): Promise<PublicKeyCredentialCreationOptionsJSON> {
    await this.s.limiter.hit(`auth:codes:${meta.ipKey}`, PER_IP.codes.limit, PER_IP.codes.seconds);
    const { account } = await this.pendingAccount(token, "setup");
    const options = await this.passkeys.registrationOptions(this.s.sql, account, await this.rpName(account));
    await this.setChallenge(token, "setup", options.challenge);
    return options;
  }

  /** POST /auth/setup/passkey: the new passkey counts from now; recovery codes and a session come back. */
  async setupPasskey(token: string, response: RegistrationResponseJSON, name: string, meta: RequestMeta): Promise<SignInStep> {
    await this.s.limiter.hit(`auth:codes:${meta.ipKey}`, PER_IP.codes.limit, PER_IP.codes.seconds);
    const { account } = await this.pendingAccount(token, "setup");
    await this.accountCodeLimit(account.id);
    const checks = await this.reserveCheck(token, "setup", meta);
    if (checks === null) throw await this.gone(token, "setup");
    const challenge = await this.takeChallenge(token, "setup");
    const credential = challenge ? await this.passkeys.verifyRegistration(response, challenge) : null;
    if (!credential) return this.wrongOnPending(token, checks, account, meta);
    const step = await this.s.sql.begin(async (tx) => {
      const taken = await this.takePending(tx, token, "setup");
      if (!taken) throw await this.gone(token, "setup", tx);
      if (!(await this.passkeys.store(tx, account.id, credential, name))) throw conflictBecause("this passkey is already registered", "passkey_exists");
      await this.endSetups(tx, account.id);
      await tx`UPDATE console_users SET second_factor_due_at = NULL, updated_at = now() WHERE id = ${account.id}`;
      const recoveryCodes = await replaceRecoveryCodes(tx, this.keys, account.id);
      await this.signIns.audit(tx, account, "auth.second-factor-added", { kind: "passkey", name }, meta);
      return this.signIns.openSession(tx, account, meta, "passkey", { recoveryCodes }, this.counted(taken, meta, false));
    });
    this.mail(account, { kind: "factor-added", organisation: account.tenant_name, email: account.email, at: new Date(), factor: "passkey" });
    return step;
  }

  /** POST /v1/admin/me/passkeys/options: after a step-up; the challenge is kept on this session for 5 minutes. */
  async addPasskeyOptions(account: AccountRow, input: StepUp, currentToken: string | undefined, meta: RequestMeta): Promise<PublicKeyCredentialCreationOptionsJSON> {
    if (!currentToken) throw conflictBecause("sign in to the console to add a passkey", "no_session");
    await this.stepUp(account, input, "passkey.add", meta);
    const options = await this.passkeys.registrationOptions(this.s.sql, account, await this.rpName(account));
    await this.s.sql`
      UPDATE console_sessions SET webauthn_challenge = ${options.challenge}, webauthn_challenge_until = now() + make_interval(secs => ${PENDING_SECONDS})
      WHERE token_hash = ${sha256(currentToken)}`;
    return options;
  }

  /** POST /v1/admin/me/passkeys: the challenge of this session, once. Ends the other sessions. */
  async addPasskey(account: AccountRow, response: RegistrationResponseJSON, name: string, currentToken: string | undefined): Promise<{ recoveryCodes?: string[] }> {
    await this.accountCodeLimit(account.id);
    const [c] = currentToken
      ? await this.s.sql<{ challenge: string }[]>`
          UPDATE console_sessions s SET webauthn_challenge = NULL, webauthn_challenge_until = NULL
          FROM (SELECT token_hash, webauthn_challenge, webauthn_challenge_until FROM console_sessions WHERE token_hash = ${sha256(currentToken)} FOR NO KEY UPDATE) old
          WHERE s.token_hash = old.token_hash AND old.webauthn_challenge IS NOT NULL AND old.webauthn_challenge_until > now()
          RETURNING old.webauthn_challenge AS challenge`
      : [];
    const credential = c ? await this.passkeys.verifyRegistration(response, c.challenge) : null;
    if (!credential) throw conflictBecause("the passkey could not be checked: start adding it again", "passkey_invalid");
    const out = await this.s.sql.begin(async (tx) => {
      // The person's row first (as a reset takes it), then the session the challenge came from: a reset or a sign-out
      // since the challenge was taken ended it, and the passkey is not stored. Its row is held until the passkey is
      // stored (KEY SHARE: a sign-out of it waits, its last-seen time does not), so a sign-out comes before or after.
      await tx`SELECT 1 FROM console_users WHERE id = ${account.id} FOR NO KEY UPDATE`;
      const [live] = await tx`
        SELECT 1 FROM console_sessions WHERE token_hash = ${sha256(currentToken!)} AND user_id = ${account.id} AND expires_at > now() FOR KEY SHARE`;
      if (!live) throw conflictBecause("sign in to the console to add a passkey", "no_session");
      if (!(await this.passkeys.store(tx, account.id, credential, name))) throw conflictBecause("this passkey is already registered", "passkey_exists");
      await tx`UPDATE console_users SET second_factor_due_at = NULL, updated_at = now() WHERE id = ${account.id}`;
      await this.endOtherSessions(tx, account.id, currentToken);
      await this.endSetups(tx, account.id);
      await this.endPending(tx, account.id);
      return (await this.codesLeft(tx, account.id)) > 0 ? {} : { recoveryCodes: await replaceRecoveryCodes(tx, this.keys, account.id) };
    });
    this.mail(account, { kind: "factor-added", organisation: account.tenant_name, email: account.email, at: new Date(), factor: "passkey" });
    return out;
  }

  /** PATCH /v1/admin/me/passkeys/{id}. */
  async renamePasskey(account: AccountRow, id: string, name: string): Promise<boolean> {
    const rows = await this.s.sql`UPDATE console_passkeys SET name = ${name} WHERE id = ${id} AND user_id = ${account.id} RETURNING 1`;
    return rows.length === 1;
  }

  /** DELETE /v1/admin/me/passkeys/{id}: owners and admins keep at least one factor (refused before the step-up is used). */
  async removePasskey(account: AccountRow, id: string, input: StepUp, currentToken: string | undefined, meta: RequestMeta): Promise<boolean> {
    const [key] = await this.s.sql<PasskeyRow[]>`SELECT * FROM console_passkeys WHERE id = ${id} AND user_id = ${account.id}`;
    if (!key) return false;
    // A passkey of another host is not a factor here: removing it is always allowed.
    const counts = key.rp_id === this.passkeys.rpID;
    if (counts && (await this.wouldLeaveNoFactor(this.s.sql, account, "passkey"))) throw this.lastFactor();
    await this.stepUp(account, input, "passkey.remove", meta);
    await this.s.sql.begin(async (tx) => {
      // The person's row first, for every role and passkey: the order a passkey sign-in takes (no deadlock).
      await tx`SELECT 1 FROM console_users WHERE id = ${account.id} FOR NO KEY UPDATE`;
      if (counts && (await this.wouldLeaveNoFactor(tx, account, "passkey"))) throw this.lastFactor();
      await tx`DELETE FROM console_passkeys WHERE id = ${id} AND user_id = ${account.id}`;
      await this.endOtherSessions(tx, account.id, currentToken);
      await this.endPending(tx, account.id);
    });
    this.mail(account, { kind: "factor-removed", organisation: account.tenant_name, email: account.email, at: new Date(), factor: "passkey" });
    return true;
  }

  /** The person's passkeys for this console's address, for My account. */
  async passkeyList(userId: string): Promise<{ id: string; name: string; createdAt: string; lastUsedAt: string | null }[]> {
    return (await this.passkeys.list(this.s.sql, userId)).map((p) => ({ id: p.id, name: p.name, createdAt: p.created_at.toISOString(), lastUsedAt: p.last_used_at?.toISOString() ?? null }));
  }

  /** A notice to the person's own address (with mail set up), after the answer. */
  private mail(account: AccountRow, m: MailKind): void {
    if (!this.s.mailer.configured) return;
    inBackground(this.s.log, `${m.kind} notice`, async () => {
      await trySend(this.s.mailer, this.s.log, m.kind, { to: account.email, ...mailText(m) });
    });
  }
}
