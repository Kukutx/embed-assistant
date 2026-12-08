/** Console brand: validation, the settings API, the caller's brand and the public sign-in brand; renaming API keys. */
import { BRAND_LOGO_MAX_BYTES, ConsoleBrand, ConsoleBrandPatch, isSafeContact } from "@embed-assistant/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { routePermission } from "../src/auth/permissions.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { defaultLanguage, setDefaultLanguage } from "../src/i18n/messages.js";
import { auditAction } from "../src/lib/audit.js";
import { DEFAULT_BRAND, logoProblem, mergeBrand, toBrand } from "../src/lib/brand.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;

/** A 1×1 PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const png = `data:image/png;base64,${PNG}`;
const b64 = (bytes: number[] | Buffer) => Buffer.from(bytes).toString("base64");
const jpegHead = [0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46];
/** A JPEG from its start to its end marker. */
const jpegWhole = [...jpegHead, 0xff, 0xd9];
const webpHead = [0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
/** RIFF size 16 (24 bytes in all), WEBP, a VP8 chunk of 4 bytes. */
const webpWhole = [0x52, 0x49, 0x46, 0x46, 16, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20, 4, 0, 0, 0, 0, 0, 0, 0];
/** The 1x1 PNG grown to `size` bytes with a text chunk before IEND. */
function pngOfSize(size: number): Buffer {
  const base = Buffer.from(PNG, "base64");
  const iend = base.length - 12;
  const data = size - base.length - 12;
  const chunk = Buffer.alloc(12 + data);
  chunk.writeUInt32BE(data, 0);
  chunk.write("tEXt", 4, "latin1");
  return Buffer.concat([base.subarray(0, iend), chunk, base.subarray(iend)]);
}

describe("console brand checks", () => {
  const ok = (patch: unknown) => ConsoleBrandPatch.safeParse(patch).success;

  it("accepts short one-line texts, a hex colour and raster logos", () => {
    expect(ConsoleBrandPatch.parse({ name: "  City  of   Example ", accentColor: "#1A5FB4" })).toEqual({ name: "City of Example", accentColor: "#1a5fb4" });
    expect(ok({ name: "x".repeat(60), subtitle: "y".repeat(60), supportContact: "z".repeat(120) })).toBe(true);
    expect(ok({ logo: png, name: null, subtitle: null, accentColor: null, supportContact: null })).toBe(true);
    expect(ok({ logo: `data:image/jpeg;base64,${b64(jpegWhole)}` })).toBe(true);
    expect(ok({ logo: `data:image/webp;base64,${b64(webpWhole)}` })).toBe(true);
    // Line breaks become spaces.
    expect(ConsoleBrandPatch.parse({ subtitle: "Back\noffice" }).subtitle).toBe("Back office");
  });

  it("refuses long or empty texts, control characters, bad colours and other images", () => {
    expect(ok({ name: "x".repeat(61) })).toBe(false);
    expect(ok({ subtitle: "y".repeat(61) })).toBe(false);
    expect(ok({ supportContact: "z".repeat(121) })).toBe(false);
    expect(ok({ name: "" })).toBe(false);
    expect(ok({ name: "   " })).toBe(false);
    expect(ok({ name: "Bad\u0007name" })).toBe(false);
    expect(ok({ name: "abc‮dcba" })).toBe(false);
    for (const c of ["#12345", "1a5fb4", "#1a5fb4ff", "red", "#ggg000", "rgb(0,0,0)"]) expect(ok({ accentColor: c }), c).toBe(false);
    expect(ok({ logo: `data:image/svg+xml;base64,${b64(Buffer.from("<svg/>"))}` })).toBe(false);
    expect(ok({ logo: "data:image/gif;base64,R0lGODlhAQABAAAAACw=" })).toBe(false);
    expect(ok({ logo: "https://example.org/logo.png" })).toBe(false);
    expect(ok({ logo: "data:image/png,rawbytes" })).toBe(false);
    expect(ok({ logo: `data:image/png;base64,${"A".repeat(Math.ceil(BRAND_LOGO_MAX_BYTES / 3) * 4 + 40)}` })).toBe(false);
  });

  it("allows only safe links in the support contact; other text stays plain", () => {
    for (const v of ["IT help desk, ext. 1234", "help@example.org", "mailto:help@example.org", "https://help.example.org/console", "Room:12", "tel:+391234", "Help: http://x.example (intranet)"]) expect(isSafeContact(v), v).toBe(true);
    for (const v of ["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,x", "http://help.example.org", "ftp://files.example.org", "mailto:nobody", "https://", "vbscript:x", "file:///etc/passwd"]) expect(isSafeContact(v), v).toBe(false);
    expect(ok({ supportContact: "javascript:alert(1)" })).toBe(false);
  });

  it("checks the logo's bytes, structure and decoded size", () => {
    const problem = (url: string) => logoProblem(url);
    expect(problem(png)).toBeNull();
    expect(problem(`data:image/jpeg;base64,${b64(jpegWhole)}`)).toBeNull();
    expect(problem(`data:image/webp;base64,${b64(webpWhole)}`)).toBeNull();
    // Declared PNG, but the bytes are a JPEG (or text).
    expect(problem(`data:image/png;base64,${b64(jpegWhole)}`)).toMatchObject({ message: expect.stringMatching(/not a valid PNG/), reason: "logo_type" });
    expect(problem(`data:image/jpeg;base64,${b64(Buffer.from("<svg onload=alert(1)>"))}`)).toMatchObject({ message: expect.stringMatching(/not a valid JPEG/), reason: "logo_type" });
    // Only the start of an image, or an image with other data after it.
    expect(problem(`data:image/jpeg;base64,${b64(jpegHead)}`)).toMatchObject({ reason: "logo_invalid" });
    expect(problem(`data:image/webp;base64,${b64(webpHead)}`)).toMatchObject({ reason: "logo_invalid" });
    expect(problem(`data:image/png;base64,${b64(Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from("<html>")]))}`)).toMatchObject({ reason: "logo_invalid" });
    expect(problem(`data:image/png;base64,${b64(Buffer.from(PNG, "base64").subarray(0, 40))}`)).toMatchObject({ reason: "logo_invalid" });
    const big = pngOfSize(BRAND_LOGO_MAX_BYTES + 1);
    expect(problem(`data:image/png;base64,${b64(big)}`)).toMatchObject({ message: expect.stringMatching(/larger than 200 KB/), reason: "logo_size" });
    expect(problem(`data:image/png;base64,${b64(pngOfSize(BRAND_LOGO_MAX_BYTES))}`)).toBeNull();
    expect(problem("data:image/png;base64,iVBORw0")).toMatchObject({ message: expect.stringMatching(/base64/) });
    expect(() => mergeBrand(DEFAULT_BRAND, { logo: `data:image/png;base64,${b64(jpegWhole)}` })).toThrow(/invalid body/);
  });

  it("merges changes and keeps a damaged stored value at the default", () => {
    const a = mergeBrand(DEFAULT_BRAND, { name: "Example", accentColor: "#123456" });
    expect(mergeBrand(a, { name: null, supportContact: "ext. 1" })).toEqual({ ...DEFAULT_BRAND, accentColor: "#123456", supportContact: "ext. 1" });
    expect(toBrand(null)).toEqual(DEFAULT_BRAND);
    expect(toBrand({ name: "Ok", accentColor: "blue", logo: "data:image/svg+xml;base64,PHN2Zy8+", extra: 1 })).toEqual({ ...DEFAULT_BRAND, name: "Ok" });
    expect(Object.keys(ConsoleBrand.shape).sort()).toEqual(Object.keys(DEFAULT_BRAND).sort());
  });

  it("keeps brand and key changes to administrators, and audits them", () => {
    expect(routePermission("PATCH", "/v1/admin/settings")).toBe("security:manage");
    expect(routePermission("PATCH", "/v1/admin/keys/{id}")).toBe("security:manage");
    expect(auditAction("PATCH", "/v1/admin/keys/:id")).toEqual({ action: "keys.update", targetType: "keys", targetParam: "id" });
  });
});

describe.skipIf(!DB)("console brand (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;
  let keyId: string;
  const ENV = { SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" };

  const admin = async (method: string, path: string, body?: unknown, status?: number) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    if (status !== undefined) expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig(ENV);
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Brand");
    const k = generateAdminKey();
    keyId = await insertAdminKey(sql, tenantId, "seed", k.hash, k.prefix);
    adminKey = k.key;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("starts with the product default everywhere", async () => {
    expect((await admin("GET", "/settings", undefined, 200)).brand).toEqual(DEFAULT_BRAND);
    expect((await admin("GET", "/me", undefined, 200)).brand).toEqual(DEFAULT_BRAND);
    const r = await app.request("/auth/brand");
    expect(r.status).toBe(200);
    // The installation language (DEFAULT_LANGUAGE, 1.0.43) comes with it, for the console before sign-in.
    expect(await r.json()).toEqual({ ...DEFAULT_BRAND, logoUrl: null, language: "en" });
    expect(r.headers.get("cache-control")).toBe("public, max-age=60");
  });

  it("takes the installation language from DEFAULT_LANGUAGE when the services start", async () => {
    const before = defaultLanguage();
    // Built as the server builds them at start, with DEFAULT_LANGUAGE=it.
    const other = createServices(loadConfig({ ...ENV, DEFAULT_LANGUAGE: "it" }), { sql, log: createLogger("silent"), models: s.models });
    try {
      const otherApp = createApp(other);
      expect(await (await otherApp.request("/auth/brand")).json()).toMatchObject({ language: "it" });
      const defaults = await otherApp.request("/v1/admin/defaults", { headers: { authorization: `Bearer ${adminKey}` } });
      expect(await defaults.json()).toMatchObject({ language: "it" });
    } finally {
      // One per process: back to this file's, for the tests that follow.
      setDefaultLanguage(before);
      await other.executor.shutdown(1000);
    }
    expect(defaultLanguage()).toBe("en");
  });

  it("saves the brand field by field and audits the change", async () => {
    const one = await admin("PATCH", "/settings", { brand: { name: "City of Example", accentColor: "#1A5FB4", logo: png } }, 200);
    expect(one.brand).toEqual({ ...DEFAULT_BRAND, name: "City of Example", accentColor: "#1a5fb4", logo: png });
    // Other settings and other brand fields stay as they are.
    const two = await admin("PATCH", "/settings", { retentionDays: 90, brand: { supportContact: "IT help desk, ext. 1234", name: null } }, 200);
    expect(two.retentionDays).toBe(90);
    expect(two.brand).toEqual({ ...DEFAULT_BRAND, accentColor: "#1a5fb4", logo: png, supportContact: "IT help desk, ext. 1234" });
    const three = await admin("PATCH", "/settings", { weeklyDigest: true }, 200);
    expect(three.brand).toEqual(two.brand);
    expect((await admin("GET", "/me")).brand).toEqual(two.brand);
    const log = await admin("GET", "/audit-log?action=settings.update", undefined, 200);
    expect(log.items).toHaveLength(3);
    expect(log.items[2].changes.brand).toMatchObject({ name: "City of Example", accentColor: "#1A5FB4" });
  });

  it("refuses unsafe or broken values and changes nothing", async () => {
    const before = (await admin("GET", "/settings")).brand;
    const bad = [
      { logo: `data:image/svg+xml;base64,${b64(Buffer.from("<svg onload=alert(1)>"))}` },
      { logo: `data:image/png;base64,${b64(jpegHead)}` },
      { accentColor: "red" },
      { supportContact: "javascript:alert(1)" },
      { name: "x".repeat(61) },
    ];
    for (const brand of bad) {
      const r = await admin("PATCH", "/settings", { brand, retentionDays: 30 });
      expect(r.error?.code, JSON.stringify(brand)).toBe("bad_request");
      expect(r.error.details[0].path).toMatch(/^brand\./);
    }
    const after = await admin("GET", "/settings");
    expect(after.brand).toEqual(before);
    expect(after.retentionDays).toBe(90);
  });

  it("shows the organization's brand on the sign-in page only while it is the only one", async () => {
    const own = (await admin("GET", "/settings")).brand;
    const r = await app.request("/auth/brand");
    const body = await r.json();
    expect(body).toEqual({ ...own, logoUrl: expect.stringMatching(/^\/auth\/brand\/logo\?v=/), language: "en" });
    // The brand and the installation language, nothing else.
    expect(Object.keys(body).sort()).toEqual(["accentColor", "language", "logo", "logoUrl", "name", "subtitle", "supportContact"]);
    const etag = r.headers.get("etag")!;
    expect(etag).toMatch(/^W\/"/);
    expect((await app.request("/auth/brand", { headers: { "if-none-match": etag } })).status).toBe(304);
    await admin("PATCH", "/settings", { brand: { subtitle: "Back office" } }, 200);
    const changed = await app.request("/auth/brand", { headers: { "if-none-match": etag } });
    expect(changed.status).toBe(200);
    expect((await changed.json()).subtitle).toBe("Back office");
    // A second organization: the sign-in page cannot know whose it is.
    await createTenant(sql, "Other");
    expect(await (await app.request("/auth/brand")).json()).toEqual({ ...DEFAULT_BRAND, logoUrl: null, language: "en" });
    expect((await admin("GET", "/me")).brand.subtitle).toBe("Back office");
  });

  it("resets everything with nulls", async () => {
    const r = await admin("PATCH", "/settings", { brand: { name: null, subtitle: null, logo: null, accentColor: null, supportContact: null } }, 200);
    expect(r.brand).toEqual(DEFAULT_BRAND);
    const [row] = await sql<{ console_brand: unknown }[]>`SELECT console_brand FROM tenants WHERE name = 'Brand'`;
    expect(row!.console_brand).toEqual({});
  });

  it("renames an API key, and audits it", async () => {
    const renamed = await admin("PATCH", `/keys/${keyId}`, { name: "  IT office  " }, 200);
    expect(renamed).toMatchObject({ id: keyId, name: "IT office" });
    expect((await admin("GET", "/me")).name).toBe("IT office");
    await admin("PATCH", `/keys/${keyId}`, { name: "" }, 400);
    await admin("PATCH", `/keys/${keyId}`, { name: "x".repeat(101) }, 400);
    await admin("PATCH", "/keys/key_missing", { name: "x" }, 404);
    const log = await admin("GET", "/audit-log?action=keys.update", undefined, 200);
    expect(log.items).toHaveLength(1);
    expect(log.items[0]).toMatchObject({ target: { type: "keys", id: keyId }, changes: { name: "  IT office  " } });
  });
});
