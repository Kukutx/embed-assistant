/**
 * The fixed numbers of console accounts: link lifetimes, sign-in holds, per-address limits, the grace for a
 * second factor. Named once here, not settings: nobody asked to tune them, and each is a security default.
 */

const MINUTE = 60;
const HOUR = 3600;

/** Set-password links: an invitation lasts 72 hours, a reset 30 minutes; both work once. */
export const LINK_SECONDS = { invite: 72 * HOUR, reset: 30 * MINUTE } as const;

/** A sign-in between the password and the second factor (or its setup) lasts 5 minutes, at most 5 wrong codes. */
export const PENDING_SECONDS = 5 * MINUTE;
export const PENDING_WRONG_CODES = 5;

/** Owners and admins promoted without a second factor get this many days before it is required. */
export const SECOND_FACTOR_GRACE_DAYS = 7;

/** Passwords: 15 to 128 characters after NFKC normalization. */
export const PASSWORD_MIN = 15;
export const PASSWORD_MAX = 128;

/**
 * Holds per account and address: after this many failures in a row (wrong passwords or codes) the address
 * waits HOLD_SECONDS; holds caused by codes double each time up to CODE_HOLD_MAX_SECONDS, until a correct code.
 */
export const HOLD_FAILURES = 10;
export const HOLD_SECONDS = 15 * MINUTE;
export const CODE_HOLD_MAX_SECONDS = 24 * HOUR;

/** Over this many failures in an hour on one account (all addresses), each address may try it once a minute. */
export const BACKOFF_FAILURES_PER_HOUR = 100;
export const BACKOFF_TRY_SECONDS = MINUTE;

/**
 * Wrong second-factor codes for one e-mail from all addresses since its last completed sign-in: past this,
 * the code step waits for the whole account (HOLD_SECONDS, doubling up to CODE_HOLD_MAX_SECONDS). Only
 * someone who knows the password gets this far (NIST SP 800-63B: at most 100 failures in a row per account).
 */
export const CODE_FAILURES_PER_ACCOUNT = 20;

/** A notice e-mail about held attempts or wrong codes goes to an account at most once a day. */
export const NOTICE_EVERY_SECONDS = 24 * HOUR;

/** Per client address (an IPv4 address, or an IPv6 /64). */
export const PER_IP = {
  /** Password sign-ins. */
  password: { limit: 30, seconds: 15 * MINUTE },
  /** Forgot-password requests (beyond: still 202, no mail). */
  forgot: { limit: 10, seconds: HOUR },
  /** Checking and using set-password links. */
  links: { limit: 30, seconds: HOUR },
  /** Second-factor and setup steps of a sign-in. */
  codes: { limit: 30, seconds: 15 * MINUTE },
  /** The sign-in page asking for the ways to sign in (each visit, each "Try again"): generous, for offices (and test runs) behind one address. */
  methods: { limit: 300, seconds: 15 * MINUTE },
} as const;

/** Forgot-password mails per account (beyond: still 202, no mail). */
export const FORGOT_PER_ACCOUNT = { limit: 3, seconds: HOUR } as const;

/** Code checks in setup and self-service, per account. */
export const CODE_CHECKS_PER_ACCOUNT = { limit: 10, seconds: 15 * MINUTE } as const;

/** Accounts one sign-in checks the password against (one e-mail in several organizations). */
export const MAX_ACCOUNTS_PER_SIGN_IN = 5;

/** Holds untouched this long are removed (longer than the longest hold). */
export const HOLD_KEEP_DAYS = 7;
