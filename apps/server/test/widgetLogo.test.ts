/**
 * The organization logo as a widget icon: the public config links it, GET /v1/widgets/{id}/logo serves it.
 * Set TEST_DATABASE_URL (the schema is dropped and recreated). Skipped otherwise.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const BASE = "https://assistant.example.org";
const SITE = "https://www.comune.example.com";

/** A 1×1 PNG, and a JPEG from its start to its end marker: what the server checks. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const dataUrl = (type: string, bytes: Buffer) => `data:${type};base64,${bytes.toString("base64")}`;

describe.skipIf(!DB)("widget icon from the organization logo (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  /** One organization each: its admin key and its widget. */
  const org: Record<"a" | "b", { key: string; widgetId: string; theme: Record<string, unknown> }> = {} as never;

  const admin = async (who: "a" | "b", method: string, path: string, body?: unknown, status = 200) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${org[who].key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const setIcon = (who: "a" | "b", icon: string) => admin(who, "PATCH", `/widgets/${org[who].widgetId}`, { theme: { ...org[who].theme, icon, iconUrl: null } });
  const setLogo = (who: "a" | "b", logo: string | null) => admin(who, "PATCH", "/settings", { brand: { logo } });
  const config = async (who: "a" | "b") => {
    const r = await app.request(`/v1/widgets/${org[who].widgetId}/config`, { headers: { origin: SITE } });
    expect(r.status).toBe(200);
    return (await r.json()) as { theme: { icon?: string; iconUrl?: string | null } };
  };
  const logo = (widgetId: string, headers: Record<string, string> = {}) => app.request(`/v1/widgets/${widgetId}/logo`, { headers });

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false", PUBLIC_BASE_URL: `${BASE}/` });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    for (const who of ["a", "b"] as const) {
      const tenantId = await createTenant(sql, `Org ${who}`);
      const k = generateAdminKey();
      await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
      org[who] = { key: k.key, widgetId: "", theme: {} };
      const a = await admin(who, "POST", "/assistants", { name: `Assistant ${who}` }, 201);
      const w = await admin(who, "POST", "/widgets", { assistantId: a.id, name: "Site", allowedOrigins: [SITE] }, 201);
      org[who].widgetId = w.widget.id;
      org[who].theme = w.widget.theme;
    }
    await setLogo("a", dataUrl("image/png", PNG));
    await setLogo("b", dataUrl("image/jpeg", JPEG));
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("leaves widgets with a built-in icon as they are, and serves no logo for them", async () => {
    expect((await config("a")).theme).toMatchObject({ icon: "chat", iconUrl: null });
    const r = await logo(org.a.widgetId);
    expect(r.status).toBe(404);
    expect(r.headers.get("content-type")).toMatch(/application\/json/);
  });

  it("links the logo in the public config and serves it as an image", async () => {
    const w = await setIcon("a", "brand");
    expect(w.theme).toMatchObject({ icon: "brand", iconUrl: null });
    const { theme } = await config("a");
    // Visitors get a built-in icon (for older widgets) and the logo's absolute address.
    expect(theme.icon).toBe("chat");
    expect(theme.iconUrl).toMatch(new RegExp(`^${BASE}/v1/widgets/${org.a.widgetId}/logo\\?v=[\\w-]{16}$`));

    const r = await app.request(theme.iconUrl!.slice(BASE.length));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(r.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(r.headers.get("cache-control")).toBe("public, max-age=300");
    expect(r.headers.get("content-length")).toBe(String(PNG.length));
    expect(Buffer.from(await r.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it("answers a known version with 304", async () => {
    const etag = (await logo(org.a.widgetId)).headers.get("etag")!;
    expect(etag).toMatch(/^"[\w-]{16}"$/);
    for (const v of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const r = await logo(org.a.widgetId, { "if-none-match": v });
      expect(r.status, v).toBe(304);
      expect(await r.text()).toBe("");
      expect(r.headers.get("etag")).toBe(etag);
    }
    expect((await logo(org.a.widgetId, { "if-none-match": '"other"' })).status).toBe(200);
  });

  it("serves each organization's own logo only, through its own widgets", async () => {
    // Organization b has a logo, but its widget does not show it.
    expect((await logo(org.b.widgetId)).status).toBe(404);
    await setIcon("b", "brand");
    const b = await logo(org.b.widgetId);
    expect(b.status).toBe(200);
    expect(b.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await b.arrayBuffer()).equals(JPEG)).toBe(true);
    const a = await logo(org.a.widgetId);
    expect(Buffer.from(await a.arrayBuffer()).equals(PNG)).toBe(true);
    expect(a.headers.get("etag")).not.toBe(b.headers.get("etag"));
    // Unknown widgets and other paths say nothing about anyone's brand.
    for (const path of ["/v1/widgets/wgt_unknown/logo", `/v1/widgets/${org.a.widgetId}x/logo`]) {
      const r = await app.request(path);
      expect(r.status, path).toBe(404);
      expect(JSON.stringify(await r.json())).not.toMatch(/base64|Org |image\//);
    }
  });

  it("follows the website rules of the widget", async () => {
    const ok = await logo(org.a.widgetId, { origin: SITE });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe(SITE);
    const other = await logo(org.a.widgetId, { origin: "https://elsewhere.example" });
    expect(other.status).toBe(403);
    expect((await other.json()).error.code).toBe("origin_not_allowed");
  });

  it("changes the address with a new logo, and falls back to the built-in icon without one", async () => {
    const before = (await config("a")).theme.iconUrl;
    const other = Buffer.from(PNG);
    other[other.length - 1] ^= 1; // same PNG signature, other bytes
    await setLogo("a", dataUrl("image/png", other));
    const after = (await config("a")).theme.iconUrl;
    expect(after).not.toBe(before);
    expect(Buffer.from(await (await logo(org.a.widgetId)).arrayBuffer()).equals(other)).toBe(true);

    await setLogo("a", null);
    expect((await config("a")).theme).toMatchObject({ icon: "chat", iconUrl: null });
    expect((await logo(org.a.widgetId)).status).toBe(404);
    // The choice stays saved: the logo comes back as soon as there is one.
    expect((await admin("a", "GET", `/widgets/${org.a.widgetId}`)).theme.icon).toBe("brand");
    await setLogo("a", dataUrl("image/png", PNG));
    expect((await logo(org.a.widgetId)).status).toBe(200);
  });
});
