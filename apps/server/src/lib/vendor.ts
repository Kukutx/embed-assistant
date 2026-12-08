/**
 * Vendor settings: who supplies and runs this installation (legal name, address, privacy and security contacts,
 * support period, hosting provider and country), for the documents a data-protection officer or a tender asks for.
 * One set per installation, in instance_settings under 'vendor'; empty by default.
 */
import { COUNTRY_CODES, isEuCountry, VendorSettingsPatch, type VendorSettings, type VendorSettingsView } from "@embed-assistant/protocol";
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
}

export async function readVendor(sql: Tx): Promise<StoredVendor> {
  const [row] = await sql<{ value: unknown; updated_at: Date; updated_by: string | null }[]>`
    SELECT value, updated_at, updated_by FROM instance_settings WHERE key = ${KEY}`;
  return row ? { vendor: toVendor(row.value), updatedAt: row.updated_at, updatedBy: row.updated_by } : { vendor: { ...EMPTY_VENDOR }, updatedAt: null, updatedBy: null };
}

/** The country the installation runs in, or null: models on its network are where it is. */
export const hostingCountry = async (sql: Tx): Promise<string | null> => (await readVendor(sql)).vendor.hostingCountry;

/** Applies a change in one statement (fields left out stay; null clears one), so two saves of different fields both hold. */
export async function writeVendor(sql: Tx, patch: VendorSettingsPatch, by: string | null): Promise<StoredVendor> {
  const change = Object.fromEntries(FIELDS.filter((k) => patch[k] !== undefined).map((k) => [k, patch[k]]));
  const [row] = await sql<{ value: unknown; updated_at: Date; updated_by: string | null }[]>`
    INSERT INTO instance_settings (key, value, updated_at, updated_by)
    VALUES (${KEY}, jsonb_strip_nulls(${sql.json(change as never)}::jsonb), now(), ${by})
    ON CONFLICT (key) DO UPDATE SET value = jsonb_strip_nulls(instance_settings.value || ${sql.json(change as never)}::jsonb),
      updated_at = now(), updated_by = EXCLUDED.updated_by
    RETURNING value, updated_at, updated_by`;
  return { vendor: toVendor(row!.value), updatedAt: row!.updated_at, updatedBy: row!.updated_by };
}

const COUNTRIES = COUNTRY_CODES.map((code) => ({ code, eu: isEuCountry(code) }));

/** What the API returns: the settings, whether this caller may change them here, and the countries to choose from. */
export const vendorView = (s: StoredVendor, editable: boolean): VendorSettingsView => ({
  vendor: s.vendor,
  editable,
  hostingInEu: s.vendor.hostingCountry ? isEuCountry(s.vendor.hostingCountry) : null,
  updatedAt: s.updatedAt ? iso(s.updatedAt) : null,
  updatedBy: s.updatedBy,
  countries: COUNTRIES,
});
