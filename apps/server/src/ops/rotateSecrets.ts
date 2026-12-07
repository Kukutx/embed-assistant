/**
 * Re-encrypt every stored secret with the current SECRET_KEY. Run it after
 * moving the old key to SECRET_KEY_PREVIOUS; once it reports nothing left
 * under an old key, SECRET_KEY_PREVIOUS can be removed.
 */
import type { Logger } from "pino";
import type { Sql } from "../db/pool.js";
import { decrypt, encrypt, isCurrent } from "../lib/crypto.js";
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
      const rows = await tx<{ id: string; value: string }[]>`
        SELECT ${tx(c.id)} AS id, ${tx(c.column)} AS value FROM ${tx(c.table)} WHERE ${tx(c.column)} IS NOT NULL FOR UPDATE`;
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
