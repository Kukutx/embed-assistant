/**
 * Authenticator codes (TOTP, RFC 6238) with `otpauth`: a 20-byte secret, SHA-1, 6 digits, 30 seconds,
 * which every authenticator app accepts; one step either side for clock drift. A code's time step must be
 * later than the last one accepted for the person (one conditional update), so no code works twice.
 * The QR code is an SVG from `uqr`, sent as a data URL (the console's CSP allows data: images).
 */
import { Secret, TOTP } from "otpauth";
import { renderSVG } from "uqr";
import type { Sql } from "../db/pool.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

const PERIOD = 30;
const DIGITS = 6;
/** Steps accepted either side of now. */
export const TOTP_WINDOW = 1;

/** A new secret in base32 (20 random bytes). */
export const newTotpSecret = (): string => new Secret({ size: 20 }).base32;

/** The secret in groups of four, for typing it into an app. */
export const groupSecret = (base32: string): string => base32.replace(/(.{4})(?=.)/g, "$1 ");

/** What the setup screen shows: the otpauth:// address, its QR code, the secret for typing. */
export function totpSetup(base32: string, issuer: string, account: string): { secret: string; uri: string; qrSvg: string } {
  const uri = new TOTP({ issuer, label: account, algorithm: "SHA1", digits: DIGITS, period: PERIOD, secret: Secret.fromBase32(base32) }).toString();
  const svg = renderSVG(uri, { border: 2 });
  return { secret: groupSecret(base32), uri, qrSvg: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}` };
}

/** The time step a 6-digit code matches (now, or one step either side); null when it matches none. */
export function totpStep(base32: string, code: string, now = Date.now()): number | null {
  const token = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(token)) return null;
  const delta = TOTP.validate({ token, secret: Secret.fromBase32(base32), algorithm: "SHA1", digits: DIGITS, period: PERIOD, timestamp: now, window: TOTP_WINDOW });
  return delta === null ? null : Math.floor(now / 1000 / PERIOD) + delta;
}

/** Takes a time step for the person: true for one caller, and only when it is later than the last one taken. */
export async function claimTotpStep(tx: Tx, userId: string, step: number): Promise<boolean> {
  const rows = await tx`
    UPDATE console_users SET totp_last_step = ${step}
    WHERE id = ${userId} AND (totp_last_step IS NULL OR totp_last_step < ${step}) RETURNING 1`;
  return rows.length === 1;
}
