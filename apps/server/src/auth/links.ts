/**
 * Set-password links: 32 random bytes, only their SHA-256 stored; single use (one conditional update);
 * an invitation lasts 72 hours, a reset 30 minutes; a new link for a person ends their older ones.
 * The token travels in the address's fragment (`/admin/#/set-password?token=…`), so it never reaches
 * server logs or a Referer.
 */
import type { Sql } from "../db/pool.js";
import { sha256 } from "../lib/crypto.js";
import { randomToken } from "../lib/ids.js";
import { LINK_SECONDS } from "./limits.js";
import { accountColumns, type AccountRow } from "./signIn.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

export type LinkPurpose = keyof typeof LINK_SECONDS;

export const linkUrl = (publicBaseUrl: string, token: string) => `${publicBaseUrl.replace(/\/+$/, "")}/admin/#/set-password?token=${encodeURIComponent(token)}`;

/** A new link for `userId`; it replaces the person's older one (one row per person, in one statement). */
export async function issueLink(tx: Tx, userId: string, purpose: LinkPurpose, createdBy: string): Promise<{ token: string; expiresAt: Date }> {
  const token = randomToken(32);
  const [r] = await tx<{ expires_at: Date }[]>`
    INSERT INTO console_password_links (token_hash, user_id, purpose, created_by, expires_at)
    VALUES (${sha256(token)}, ${userId}, ${purpose}, ${createdBy.slice(0, 320)}, now() + make_interval(secs => ${LINK_SECONDS[purpose]}))
    ON CONFLICT (user_id) DO UPDATE SET
      token_hash = EXCLUDED.token_hash, purpose = EXCLUDED.purpose, created_by = EXCLUDED.created_by,
      expires_at = EXCLUDED.expires_at, used_at = NULL
    RETURNING expires_at`;
  return { token, expiresAt: r!.expires_at };
}

export interface LinkRow {
  purpose: LinkPurpose;
  expires_at: Date;
  account: AccountRow;
}

/** A link that is unused and unexpired, with its account; null otherwise (one answer for every reason). */
export async function findLink(sql: Tx, token: string): Promise<LinkRow | null> {
  const [r] = await sql<(AccountRow & { link_purpose: LinkPurpose; link_expires_at: Date })[]>`
    SELECT ${accountColumns(sql)}, l.purpose AS link_purpose, l.expires_at AS link_expires_at
    FROM console_password_links l JOIN console_users u ON u.id = l.user_id JOIN tenants t ON t.id = u.tenant_id
    WHERE l.token_hash = ${sha256(token)} AND l.used_at IS NULL AND l.expires_at > now()`;
  if (!r) return null;
  const { link_purpose, link_expires_at, ...account } = r;
  return { purpose: link_purpose, expires_at: link_expires_at, account };
}

/**
 * Uses the link up, for exactly one caller while it is unused and unexpired: who issued it (`created_by`), or null
 * when it cannot be used.
 */
export async function useLink(tx: Tx, token: string, userId: string): Promise<string | null> {
  const [r] = await tx<{ created_by: string }[]>`
    UPDATE console_password_links SET used_at = now()
    WHERE token_hash = ${sha256(token)} AND user_id = ${userId} AND used_at IS NULL AND expires_at > now() RETURNING created_by`;
  return r?.created_by ?? null;
}
