/**
 * Re-encrypt every stored secret with the current SECRET_KEY. Run it after
 * moving the old key to SECRET_KEY_PREVIOUS; once it reports nothing left
 * under an old key, SECRET_KEY_PREVIOUS can be removed.
 */
import type { Logger } from "pino";
import type { Sql } from "../db/pool.js";
import { decrypt, encrypt, isCurrent, isOldSalt, oldSaltKey } from "../lib/crypto.js";
import { isUnreadable, warnUnreadable } from "../lib/storedSecrets.js";

/**
 * Every encrypted column: table, primary key, column; what holds it (`kind`), the column that names it and,
 * when that is empty, an address column whose host names it instead (a webhook's full address may hold a token).
 */
export const ENCRYPTED_COLUMNS = [
  { table: "widgets", id: "id", column: "identity_secret", kind: "widget", name: "name" },
  { table: "actions", id: "id", column: "headers", kind: "action", name: "title" },
  { table: "webhooks", id: "id", column: "secret", kind: "webhook", name: "description", host: "url" },
  { table: "mcp_servers", id: "id", column: "headers", kind: "mcp_server", name: "title" },
  { table: "sso_configs", id: "tenant_id", column: "client_secret_enc", kind: "sso", name: "issuer" },
  { table: "model_connections", id: "id", column: "api_key_enc", kind: "model_connection", name: "name" },
  { table: "knowledge_sources", id: "id", column: "secret_headers_enc", kind: "source", name: "name" },
  // Named by id: the Overview is open to roles that do not see the team. A secret being set up is not
  // listed: under another key the person starts the setup again.
  { table: "console_users", id: "id", column: "totp_secret_enc", kind: "console_user", name: "id" },
] as const;

export type SecretKind = (typeof ENCRYPTED_COLUMNS)[number]["kind"];

/** A stored secret no configured key reads: saved under another SECRET_KEY. */
export interface UnreadableSecret {
  kind: SecretKind;
  id: string;
  tenantId: string;
  /** What the console calls it (a webhook: its description, else its host). */
  name: string;
}

const hostOf = (address: string | null) => {
  try {
    return address ? new URL(address).host : "";
  } catch {
    return "";
  }
};

async function scan(sql: Sql, key: Buffer, tenantId?: string): Promise<(UnreadableSecret & { value: string })[]> {
  const parts = ENCRYPTED_COLUMNS.map(
    (c) => sql`
      SELECT ${c.kind}::text AS kind, ${sql(c.id)}::text AS id, tenant_id, ${sql(c.name)}::text AS name,
        ${"host" in c ? sql`${sql(c.host)}::text` : sql`NULL::text`} AS address, ${sql(c.column)} AS value
      FROM ${sql(c.table)} WHERE ${sql(c.column)} IS NOT NULL ${tenantId ? sql`AND tenant_id = ${tenantId}` : sql``}`,
  );
  const rows = await sql<{ kind: SecretKind; id: string; tenant_id: string; name: string | null; address: string | null; value: string }[]>`${parts.reduce((a, b) => sql`${a} UNION ALL ${b}`)}`;
  return rows
    .filter((r) => isUnreadable(key, r.value))
    .map((r) => ({ kind: r.kind, id: r.id, tenantId: r.tenant_id, name: r.name?.trim() || hostOf(r.address), value: r.value }));
}

/** The stored secrets of a tenant (or of every tenant) that no configured key reads. */
export async function unreadableSecrets(sql: Sql, key: Buffer, tenantId?: string): Promise<UnreadableSecret[]> {
  return (await scan(sql, key, tenantId)).map((x) => ({ kind: x.kind, id: x.id, tenantId: x.tenantId, name: x.name }));
}

/** Logs every stored secret no configured key reads, once each (at start, after a restore under another key). */
export async function logUnreadableSecrets(sql: Sql, key: Buffer, log: Pick<Logger, "warn">): Promise<number> {
  const found = await scan(sql, key);
  for (const x of found) warnUnreadable(x.value, { kind: x.kind, id: x.id, tenantId: x.tenantId, name: x.name }, log);
  return found.length;
}

export interface RotationReport {
  table: string;
  column: string;
  total: number;
  rotated: number;
  /** Values no configured key can decrypt (left unchanged). */
  unreadable: number;
}

export async function rotateSecrets(sql: Sql, key: Buffer, opts: { dryRun?: boolean } = {}): Promise<RotationReport[]> {
  const out: RotationReport[] = [];
  for (const c of ENCRYPTED_COLUMNS) {
    const report: RotationReport = { table: c.table, column: c.column, total: 0, rotated: 0, unreadable: 0 };
    await sql.begin(async (tx) => {
      // In id order, as other changes that take many rows of a table do (an organization's people): no deadlock with them.
      const rows = await tx<{ id: string; value: string }[]>`
        SELECT ${tx(c.id)} AS id, ${tx(c.column)} AS value FROM ${tx(c.table)} WHERE ${tx(c.column)} IS NOT NULL ORDER BY ${tx(c.id)} FOR UPDATE`;
      report.total = rows.length;
      for (const r of rows) {
        if (isCurrent(key, r.value)) continue;
        let plain: string;
        try {
          plain = decrypt(key, r.value);
        } catch {
          report.unreadable++;
          continue;
        }
        report.rotated++;
        if (!opts.dryRun) await tx`UPDATE ${tx(c.table)} SET ${tx(c.column)} = ${encrypt(key, plain)} WHERE ${tx(c.id)} = ${r.id}`;
      }
    });
    out.push(report);
  }
  return out;
}

/**
 * Stored secrets written by servers before 1.0.45 (the old HKDF salt) are moved to the new salt by
 * every server, 10 minutes after it starts and every 10 minutes until none is left, once no server
 * before 1.0.45 can still read the database:
 * - such a server cannot read a moved value, so nothing moves while one is connected (a rolling
 *   update, or a rollout that is stuck): they name their connections "postgres.js", 1.0.45 "m-ai-a";
 * - the 10 minutes outlast upgrade.sh's automatic rollback (3 minutes at most) and Helm's --atomic
 *   (5 minutes by default), so a failed upgrade goes back with nothing moved.
 * Going back to a version before 1.0.45 later: `rotateSecrets.js --before-1.0.45` first (moveSecretsSalt "old").
 * Removed with the old salt (1.0.48 at the earliest).
 */
export const SALT_MOVE_AFTER_MS = 10 * 60_000;

/** The default connection name of the driver of servers before 1.0.45. */
const OLDER_SERVER_APP_NAME = "postgres.js";

/** Connections to this database of servers before 1.0.45. */
export async function olderServers(sql: Sql): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND application_name = ${OLDER_SERVER_APP_NAME} AND pid <> pg_backend_pid()`;
  return row?.n ?? 0;
}

export interface SaltMove {
  table: string;
  column: string;
  moved: number;
}

/**
 * Re-encrypt, in one transaction, every stored secret of the current SECRET_KEY: `to: "new"` moves
 * values under the old salt to the new one; `to: "old"` moves them back for a server before 1.0.45.
 * Values under another key, or that no key reads, are left as they are. Safe to run again.
 */
export async function moveSecretsSalt(sql: Sql, key: Buffer, to: "new" | "old"): Promise<SaltMove[]> {
  const old = oldSaltKey(key);
  if (!old) throw new Error("this key has no old-salt key: derive it with deriveKey");
  const pick = to === "new" ? (v: string) => isOldSalt(key, v) : (v: string) => isCurrent(key, v);
  const target = to === "new" ? key : old;
  return sql.begin(async (tx) => {
    const out: SaltMove[] = [];
    for (const c of ENCRYPTED_COLUMNS) {
      // In id order, as in rotateSecrets: no deadlock with a change that takes an organization's people.
      const rows = await tx<{ id: string; value: string }[]>`
        SELECT ${tx(c.id)} AS id, ${tx(c.column)} AS value FROM ${tx(c.table)} WHERE ${tx(c.column)} IS NOT NULL ORDER BY ${tx(c.id)} FOR UPDATE`;
      let moved = 0;
      for (const r of rows) {
        if (!pick(r.value)) continue;
        await tx`UPDATE ${tx(c.table)} SET ${tx(c.column)} = ${encrypt(target, decrypt(key, r.value))} WHERE ${tx(c.id)} = ${r.id}`;
        moved++;
      }
      out.push({ table: c.table, column: c.column, moved });
    }
    return out;
  });
}

/** Whether a stored secret is still under the old salt (read without locks). */
async function anyOldSalt(sql: Sql, key: Buffer): Promise<boolean> {
  for (const c of ENCRYPTED_COLUMNS) {
    const rows = await sql<{ value: string }[]>`SELECT ${sql(c.column)} AS value FROM ${sql(c.table)} WHERE ${sql(c.column)} IS NOT NULL`;
    if (rows.some((r) => isOldSalt(key, r.value))) return true;
  }
  return false;
}

/**
 * The periodic step (see SALT_MOVE_AFTER_MS): moves the stored secrets once it is safe, says once
 * why it waits, and does nothing more once none is left under the old salt.
 */
export function secretSaltMover(sql: Sql, key: Buffer, log: Pick<Logger, "info" | "warn">): () => Promise<void> {
  let settled = false;
  let told = false;
  return async () => {
    if (settled) return;
    if (!(await anyOldSalt(sql, key))) {
      settled = true;
      return;
    }
    const older = await olderServers(sql);
    if (older) {
      if (!told) log.info({ connections: older }, "stored secrets keep the old key while a server before 1.0.45 uses the database");
      told = true;
      return;
    }
    const moved = (await moveSecretsSalt(sql, key, "new")).reduce((n, m) => n + m.moved, 0);
    log.warn({ moved }, "stored secrets moved to the new key, which versions before 1.0.45 cannot read: to go back to one, stop this server, then run node dist/cli/rotateSecrets.js --before-1.0.45 with this version (upgrade.sh does both)");
    settled = true;
  };
}
