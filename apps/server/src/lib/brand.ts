/**
 * Console brand: how the admin console looks for one tenant (name, subtitle, logo, accent colour,
 * support contact). Stored in tenants.console_brand; '{}' means the product default everywhere.
 */
import { createHash } from "node:crypto";
import { BRAND_LOGO_MAX_BYTES, ConsoleBrand } from "@embed-assistant/protocol";
import { sniffImage } from "../attachments/attachments.js";
import type { Sql } from "../db/pool.js";
import { badRequest } from "./errors.js";

type Brand = ConsoleBrand;
type Tx = Sql | import("postgres").TransactionSql<{}>;

export const DEFAULT_BRAND: Brand = { name: null, subtitle: null, logo: null, accentColor: null, supportContact: null };
const FIELDS = Object.keys(DEFAULT_BRAND) as (keyof Brand)[];

/** A stored brand; a field that no longer passes the checks falls back to the default. */
export function toBrand(raw: unknown): Brand {
  const out: Brand = { ...DEFAULT_BRAND };
  const stored = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  for (const key of FIELDS) {
    const r = ConsoleBrand.shape[key].safeParse(stored[key] ?? null);
    if (r.success) (out as Record<string, unknown>)[key] = r.data;
  }
  return out;
}

/** Why a logo was refused: a message for people and a stable reason for clients. */
export interface LogoProblem {
  message: string;
  reason: "logo_type" | "logo_size" | "logo_invalid";
}

/**
 * Checks a logo beyond its shape: the decoded size, that the bytes really are the declared image
 * type (PNG, JPEG or WebP) and that the file is whole, with nothing after its end (see
 * imageIsWhole). Returns the problem, or null when the logo is fine.
 */
export function logoProblem(dataUrl: string): LogoProblem | null {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!m) return { message: "must be a PNG, JPEG or WebP image as a base64 data URL", reason: "logo_type" };
  if (m[2]!.length % 4 !== 0) return { message: "is not valid base64", reason: "logo_invalid" };
  const bytes = Buffer.from(m[2]!, "base64");
  if (bytes.length > BRAND_LOGO_MAX_BYTES) return { message: `is larger than ${BRAND_LOGO_MAX_BYTES / 1024} KB`, reason: "logo_size" };
  const type = m[1]!.slice(6).toUpperCase();
  if (sniffImage(bytes) !== m[1]) return { message: `is not a valid ${type} image`, reason: "logo_type" };
  if (!imageIsWhole(bytes, m[1]!)) return { message: `is not a whole ${type} image (damaged, or with other data in it)`, reason: "logo_invalid" };
  return null;
}

/**
 * The basic structure of an image file, so a file that only starts like an image (an HTML page
 * behind a PNG signature, say) is refused: PNG chunks from IHDR to IEND with nothing after; JPEG
 * from SOI to EOI; WebP's RIFF size matching the file.
 */
export function imageIsWhole(b: Buffer, type: string): boolean {
  if (type === "image/png") {
    // Signature, then chunks: length, type (4 letters), data, CRC.
    let at = 8;
    let first = true;
    while (at + 12 <= b.length) {
      const len = b.readUInt32BE(at);
      const name = b.toString("latin1", at + 4, at + 8);
      if (!/^[A-Za-z]{4}$/.test(name) || at + 12 + len > b.length) return false;
      if (first && (name !== "IHDR" || len !== 13 || b.readUInt32BE(at + 8) === 0 || b.readUInt32BE(at + 12) === 0)) return false;
      first = false;
      at += 12 + len;
      if (name === "IEND") return len === 0 && at === b.length;
    }
    return false;
  }
  if (type === "image/jpeg") return b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9;
  if (type === "image/webp") {
    if (b.length < 20) return false;
    const size = b.readUInt32LE(4);
    const chunk = b.toString("latin1", 12, 16);
    // The RIFF size counts from byte 8; a file of odd size has one padding byte.
    return (size + 8 === b.length || size + 9 === b.length) && /^VP8[ LX]$/.test(chunk);
  }
  return false;
}

/** The current brand with a change applied (null resets a field). Throws 400 for a bad logo. */
export function mergeBrand(current: Brand, patch: Partial<Brand>): Brand {
  if (patch.logo) {
    const problem = logoProblem(patch.logo);
    if (problem) throw badRequest("invalid body", [{ path: "brand.logo", message: problem.message, code: "custom", reason: problem.reason }]);
  }
  const out: Brand = { ...current };
  for (const key of FIELDS) if (patch[key] !== undefined) (out as Record<string, unknown>)[key] = patch[key];
  return out;
}

export async function readBrand(sql: Tx, tenantId: string): Promise<Brand> {
  const [t] = await sql<{ console_brand: unknown }[]>`SELECT console_brand FROM tenants WHERE id = ${tenantId}`;
  return toBrand(t?.console_brand);
}

export async function writeBrand(sql: Tx, tenantId: string, brand: Brand): Promise<void> {
  // Only the fields that differ from the default are stored.
  const stored = Object.fromEntries(Object.entries(brand).filter(([, v]) => v !== null));
  await sql`UPDATE tenants SET console_brand = ${sql.json(stored as never)} WHERE id = ${tenantId}`;
}

/**
 * Whose brand the sign-in page shows, before anyone is signed in: the tenant's own when the
 * installation has exactly one active tenant (suspended ones do not count), otherwise nobody's
 * (the product default: the page cannot know whose it is).
 */
export async function signInTenant(sql: Tx): Promise<{ id: string; brand: Brand } | null> {
  const rows = await sql<{ id: string; console_brand: unknown }[]>`
    SELECT id, console_brand FROM tenants WHERE status = 'active' ORDER BY created_at LIMIT 2`;
  return rows.length === 1 ? { id: rows[0]!.id, brand: toBrand(rows[0]!.console_brand) } : null;
}

export async function signInBrand(sql: Tx): Promise<Brand> {
  return (await signInTenant(sql))?.brand ?? { ...DEFAULT_BRAND };
}

/** Weak validator of a brand response, for conditional requests. */
export const brandEtag = (brand: object) => `W/"${createHash("sha256").update(JSON.stringify(brand)).digest("base64url").slice(0, 27)}"`;

/** The logo as bytes to serve: its type, its bytes and a short hash of them. */
export interface LogoImage {
  type: string;
  bytes: Buffer;
  hash: string;
}

/** Checked logos by data URL: public pages ask for them often, and checking and hashing one takes time. */
const checkedLogos = new Map<string, LogoImage | null>();
const CHECKED_LOGOS_MAX = 50;

/** A logo data URL as an image to serve, or null when it no longer passes the checks. */
export function logoImage(dataUrl: string | null | undefined): LogoImage | null {
  if (!dataUrl) return null;
  if (checkedLogos.has(dataUrl)) return checkedLogos.get(dataUrl)!;
  let logo: LogoImage | null = null;
  if (!logoProblem(dataUrl)) {
    const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
    logo = { type: dataUrl.slice(5, dataUrl.indexOf(";")), bytes, hash: createHash("sha256").update(bytes).digest("base64url").slice(0, 16) };
  }
  if (checkedLogos.size >= CHECKED_LOGOS_MAX) checkedLogos.delete(checkedLogos.keys().next().value!);
  checkedLogos.set(dataUrl, logo);
  return logo;
}

/** The organization's logo as an image, or null when there is none or it no longer passes the checks. */
export async function readLogo(sql: Tx, tenantId: string): Promise<LogoImage | null> {
  const [t] = await sql<{ logo: string | null }[]>`SELECT console_brand->>'logo' AS logo FROM tenants WHERE id = ${tenantId}`;
  return logoImage(t?.logo);
}

/** Logos read for public widget requests, per tenant, kept briefly (other instances see a change within this time). */
const LOGO_TTL_MS = 30_000;
const LOGO_CACHE_MAX = 1000;
const tenantLogos = new Map<string, { at: number; logo: Promise<LogoImage | null> }>();

/** readLogo for public requests, which have no rate limit: at most one read per tenant every LOGO_TTL_MS. */
export function cachedLogo(sql: Tx, tenantId: string, now = Date.now()): Promise<LogoImage | null> {
  const hit = tenantLogos.get(tenantId);
  if (hit && now - hit.at >= 0 && now - hit.at < LOGO_TTL_MS) return hit.logo;
  const entry = { at: now, logo: readLogo(sql, tenantId) };
  tenantLogos.delete(tenantId);
  if (tenantLogos.size >= LOGO_CACHE_MAX) tenantLogos.delete(tenantLogos.keys().next().value!);
  tenantLogos.set(tenantId, entry);
  // A failed read is not kept.
  entry.logo.catch(() => {
    if (tenantLogos.get(tenantId) === entry) tenantLogos.delete(tenantId);
  });
  return entry.logo;
}

/** After the brand changed here: this instance serves the new logo at once. */
export function forgetLogo(tenantId: string): void {
  tenantLogos.delete(tenantId);
}

/**
 * Headers for serving a logo: shown as an image only, never run (no sniffing, no scripts), cacheable,
 * revalidated with its ETag. `crossOrigin`: loadable from other sites (the widget's hosts).
 */
export function logoHeaders(logo: LogoImage, crossOrigin: boolean): Record<string, string> {
  return {
    "content-type": logo.type,
    "cache-control": "public, max-age=300",
    etag: `"${logo.hash}"`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cross-origin-resource-policy": crossOrigin ? "cross-origin" : "same-origin",
  };
}

/** Address of the sign-in page's logo (same origin as the console); the hash changes with the image. */
export const signInLogoUrl = (logo: LogoImage) => `/auth/brand/logo?v=${logo.hash}`;

/** Public address of a widget's logo; the hash changes with the image, so caches never show an old one. */
export const widgetLogoUrl = (publicBaseUrl: string, widgetId: string, logo: LogoImage) =>
  `${publicBaseUrl.replace(/\/+$/, "")}/v1/widgets/${encodeURIComponent(widgetId)}/logo?v=${logo.hash}`;
