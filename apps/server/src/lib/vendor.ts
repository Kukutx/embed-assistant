/**
 * Vendor settings: who supplies and runs this installation (legal name, address, privacy and security contacts,
 * support period, hosting provider and country), for the documents a data-protection officer or a tender asks for.
 * One set per installation, in instance_settings under 'vendor'; empty by default. Shared by every tenant, so a tenant
 * changes them only while it is the installation's only one and the platform API is off (else the operator does),
 * and a tenant never sees the name of another tenant's person who saved them.
 */
import { COUNTRY_CODES, isEuCountry, VendorSettingsPatch, type VendorSettings, type VendorSettingsView } from "@m-ai-a/protocol";
import type { Sql } from "../db/pool.js";
import { iso } from "./time.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

const KEY = "vendor";
export const EMPTY_VENDOR: VendorSettings = {
  legalName: null,
  address: null,
  privacyContact: null,
  securityContact: null,
  supportPeriodMonths: null,
  hostingProvider: null,
  hostingCountry: null,
};
const FIELDS = Object.keys(EMPTY_VENDOR) as (keyof VendorSettings)[];

/** Stored settings; a field that no longer passes the checks counts as not set. */
export function toVendor(raw: unknown): VendorSettings {
  const out: VendorSettings = { ...EMPTY_VENDOR };
  const stored = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  for (const key of FIELDS) {
    const r = VendorSettingsPatch.shape[key].safeParse(stored[key] ?? null);
    if (r.success && r.data !== undefined) (out as Record<string, unknown>)[key] = r.data;
  }
  return out;
}

export interface StoredVendor {
  vendor: VendorSettings;
  updatedAt: Date | null;
  updatedBy: string | null;
  /** The tenant of whoever saved them; null for the platform operator. */
  updatedByTenant: string | null;
}

/** Who saved them when the platform operator did. */
export const PLATFORM_OPERATOR = "platform operator";

interface Row {
  value: unknown;
  updated_at: Date;
  updated_by: string | null;
  updated_by_tenant: string | null;
}
const stored = (row: Row): StoredVendor => ({ vendor: toVendor(row.value), updatedAt: row.updated_at, updatedBy: row.updated_by, updatedByTenant: row.updated_by_tenant });

export async function readVendor(sql: Tx): Promise<StoredVendor> {
  const [row] = await sql<Row[]>`SELECT value, updated_at, updated_by, updated_by_tenant FROM instance_settings WHERE key = ${KEY}`;
  return row ? stored(row) : { vendor: { ...EMPTY_VENDOR }, updatedAt: null, updatedBy: null, updatedByTenant: null };
}

/** Whether a tenant may change them: not with the platform API on, nor once the installation has another tenant. */
export async function tenantMayChangeVendor(sql: Tx, platformApi: boolean): Promise<boolean> {
  if (platformApi) return false;
  const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM (SELECT 1 FROM tenants LIMIT 2) t`;
  return r!.n <= 1;
}

/** The country the installation runs in, or null: models on its network are where it is. */
export const hostingCountry = async (sql: Tx): Promise<string | null> => (await readVendor(sql)).vendor.hostingCountry;

/**
 * Applies a change in one statement (fields left out stay; null clears one), so two saves of different fields both hold.
 * `by`: who saves (`tenantId` null for the platform operator). A change of nothing keeps who saved them and when
 * (`changed: false`). A tenant's change holds only while it is the installation's only tenant, checked in the same
 * statement, so one sent as a second tenant is created changes nothing once that tenant exists: null.
 */
export async function writeVendor(sql: Tx, patch: VendorSettingsPatch, by: { name: string | null; tenantId: string | null }): Promise<(StoredVendor & { changed: boolean }) | null> {
  const change = Object.fromEntries(FIELDS.filter((k) => patch[k] !== undefined).map((k) => [k, patch[k]]));
  const json = sql.json(change as never);
  const [r] = await sql<(Partial<Row> & { allowed: boolean })[]>`
    WITH allowed AS (SELECT ${by.tenantId}::text IS NULL OR (SELECT count(*) FROM (SELECT 1 FROM tenants LIMIT 2) t) <= 1 AS ok),
    w AS (
      INSERT INTO instance_settings (key, value, updated_at, updated_by, updated_by_tenant)
      SELECT ${KEY}, jsonb_strip_nulls(${json}::jsonb), now(), ${by.name}, ${by.tenantId}
      WHERE (SELECT ok FROM allowed) AND (jsonb_strip_nulls(${json}::jsonb) <> '{}'::jsonb OR EXISTS (SELECT 1 FROM instance_settings WHERE key = ${KEY}))
      ON CONFLICT (key) DO UPDATE SET value = jsonb_strip_nulls(instance_settings.value || ${json}::jsonb),
        updated_at = now(), updated_by = EXCLUDED.updated_by, updated_by_tenant = EXCLUDED.updated_by_tenant
      WHERE instance_settings.value IS DISTINCT FROM jsonb_strip_nulls(instance_settings.value || ${json}::jsonb)
      RETURNING value, updated_at, updated_by, updated_by_tenant)
    SELECT (SELECT ok FROM allowed) AS allowed, w.* FROM (SELECT 1) one LEFT JOIN w ON true`;
  if (!r!.allowed) return null;
  return r!.updated_at ? { ...stored(r as Row), changed: true } : { ...(await readVendor(sql)), changed: false };
}

const COUNTRIES = COUNTRY_CODES.map((code) => ({ code, eu: isEuCountry(code) }));

/**
 * What the API returns: the settings, whether this caller may change them here, and the countries to choose from.
 * `viewer`: the tenant asking, or null for the platform operator. A person of another tenant is not named (null).
 */
export const vendorView = (s: StoredVendor, editable: boolean, viewer: string | null): VendorSettingsView => ({
  vendor: s.vendor,
  editable,
  hostingInEu: s.vendor.hostingCountry ? isEuCountry(s.vendor.hostingCountry) : null,
  updatedAt: s.updatedAt ? iso(s.updatedAt) : null,
  updatedBy: viewer === null || s.updatedByTenant === viewer || (s.updatedByTenant === null && s.updatedBy === PLATFORM_OPERATOR) ? s.updatedBy : null,
  countries: COUNTRIES,
});
