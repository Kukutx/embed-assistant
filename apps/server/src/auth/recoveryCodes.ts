/**
 * Recovery codes: 10 one-time codes per person, each 12 Crockford base32 characters (60 random bits),
 * shown as `xxxx-xxxx-xxxx`. Each is stored as an HMAC-SHA-256 over the user id and the code, with a key
 * derived from SECRET_KEY, which is not in the database: a copy of the database alone cannot test guesses,
 * and the user id keeps one guess from being tried against everyone's codes at once. Codes are random and
 * long, so a slow hash would add nothing. Checked with the current key, then with each SECRET_KEY_PREVIOUS
 * (codes made before a rotation work until the old key is removed; then people make a new set).
 */
import { createHash, createHmac, randomInt } from "node:crypto";
import type { Config } from "../config.js";
import type { Sql } from "../db/pool.js";
import { deriveKey } from "../lib/crypto.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

/** Crockford base32: no I, L, O or U, so codes read and type without ambiguity. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const RECOVERY_CODE_COUNT = 10;
const LENGTH = 12;

/** An HMAC key and its id (a hash of the key: it names the key without revealing it). */
export interface RecoveryKey {
  id: string;
  key: Buffer;
}

/** The HMAC keys: the current one first, then those of SECRET_KEY_PREVIOUS. */
export const recoveryKeys = (cfg: Pick<Config, "SECRET_KEY" | "SECRET_KEY_PREVIOUS">): RecoveryKey[] =>
  [cfg.SECRET_KEY, ...cfg.SECRET_KEY_PREVIOUS].map((secret) => {
    const key = deriveKey(secret, "recovery-codes");
    return { id: createHash("sha256").update(key).digest("hex").slice(0, 16), key };
  });

export const formatRecoveryCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;

/**
 * A recovery code as typed, in its stored form: separators and case ignored, O read as 0 and I or L as 1
 * (Crockford). Null when it does not have the shape of one.
 */
export function normalizeRecoveryCode(input: string): string | null {
  const s = input.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return s.length === LENGTH && [...s].every((ch) => ALPHABET.includes(ch)) ? s : null;
}

export const recoveryMac = (key: Buffer, userId: string, code: string): Buffer => createHmac("sha256", key).update(`${userId}\n${code}`).digest();

/**
 * A new set for the person (the old set stops working); returns the codes to show once. Run it in a
 * transaction: a lock per person (an advisory lock, so it never waits on the rows a sign-in locks) makes
 * two requests at once leave one whole set.
 */
export async function replaceRecoveryCodes(tx: Tx, keys: RecoveryKey[], userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => Array.from({ length: LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join(""));
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`console-recovery-codes:${userId}`}, 0))`;
  await tx`DELETE FROM console_recovery_codes WHERE user_id = ${userId}`;
  const rows = codes.map((code) => ({ user_id: userId, code_mac: recoveryMac(keys[0]!.key, userId, code), key_id: keys[0]!.id }));
  await tx`INSERT INTO console_recovery_codes ${tx(rows, "user_id", "code_mac", "key_id")}`;
  return codes.map(formatRecoveryCode);
}

/** Uses a code up: one caller wins (a conditional update); null when it is wrong or used. Returns the codes left. */
export async function useRecoveryCode(tx: Tx, keys: RecoveryKey[], userId: string, input: string): Promise<{ left: number } | null> {
  const code = normalizeRecoveryCode(input);
  if (!code) return null;
  for (const k of keys) {
    const used = await tx`
      UPDATE console_recovery_codes SET used_at = now()
      WHERE user_id = ${userId} AND code_mac = ${recoveryMac(k.key, userId, code)} AND used_at IS NULL RETURNING 1`;
    if (used.length) return { left: await recoveryCodesLeft(tx, keys, userId) };
  }
  return null;
}

/** Unused codes made under a key still configured (those of a key removed since cannot be checked). */
export async function recoveryCodesLeft(tx: Tx, keys: RecoveryKey[], userId: string): Promise<number> {
  const [r] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM console_recovery_codes WHERE user_id = ${userId} AND used_at IS NULL AND key_id IN ${tx(keys.map((k) => k.id))}`;
  return r!.n;
}
