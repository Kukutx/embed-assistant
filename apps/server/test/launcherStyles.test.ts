/**
 * Button styles and moving hints (1.0.47): a widget that sets none of the new settings serves its public config byte
 * for byte as before them; one that sets them serves them as saved, and a save without them drops them.
 * Needs TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
 */
import { readFileSync } from "node:fs";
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
import { LAUNCHER_CASES } from "./fixtures/launcherCases.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";
/** Public configs before the button settings (a2bcff7) for the widgets of launcherCases.ts. */
const BEFORE = JSON.parse(readFileSync(new URL("./fixtures/launcher-before.json", import.meta.url), "utf8")) as Record<string, string>;
const NEW = ["launcherStyle", "launcherSize", "teaserMode", "teaserOnHover", "iconUrlAnimated"];

describe.skipIf(!DB)("button styles and moving hints in the public config (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key = "";
  let assistantId = "";

  const req = (method: string, path: string, body?: unknown, auth = true) =>
    app.request(path, {
      method,
      headers: { origin: SITE, ...(auth ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const json = async (r: Promise<Response>, status: number) => {
    const res = await r;
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const configText = async (widgetId: string) => {
    const res = await req("GET", `/v1/widgets/${widgetId}/config`, undefined, false);
    expect(res.status).toBe(200);
    return res.text();
  };
  const widget = async (extra: Record<string, unknown>, status = 201) => {
    const r = await json(req("POST", "/v1/admin/widgets", { assistantId, name: "Site", allowedOrigins: [SITE], ...extra }), status);
    return status === 201 ? r.widget : r;
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Org");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
    assistantId = (await json(req("POST", "/v1/admin/assistants", { name: "A" }), 201)).id;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("serves the same public config as before for widgets without the new settings", async () => {
    for (const [name, extra] of Object.entries(LAUNCHER_CASES)) {
      const w = await widget(extra);
      for (const k of NEW) expect(w.theme, name).not.toHaveProperty(k);
      expect((await configText(w.id)).replaceAll(w.id, "WIDGET"), name).toBe(BEFORE[name]);
    }
  });

  it("serves the new settings as saved, and a save without them drops them", async () => {
    const set = {
      launcherStyle: "avatar-capsule",
      launcherSize: 64,
      teaserMode: "rotate",
      teaserOnHover: true,
      iconUrl: "https://cdn.example.org/still.png",
      iconUrlAnimated: "https://cdn.example.org/moving.webp",
    };
    const w = await widget({ theme: { launcherLabel: "Chiedi a noi", teaser: "Domande?", ...set } });
    expect(w.theme).toMatchObject(set);
    expect(JSON.parse(await configText(w.id)).theme).toMatchObject(set);
    const { theme: plain } = await json(req("PATCH", `/v1/admin/widgets/${w.id}`, { theme: { launcherLabel: "Chiedi a noi", teaser: "Domande?", iconUrl: set.iconUrl } }), 200);
    const read = JSON.parse(await configText(w.id)).theme;
    for (const k of NEW) {
      expect(plain).not.toHaveProperty(k);
      expect(read).not.toHaveProperty(k);
    }
  });

  it("refuses values that are not one of them", async () => {
    for (const theme of [{ launcherSize: 60 }, { launcherStyle: "neon" }, { teaserMode: "loop" }, { iconUrlAnimated: "http://cdn.example.org/moving.webp" }]) {
      const r = await widget({ theme }, 400);
      expect(r.error.code, JSON.stringify(theme)).toBe("bad_request");
    }
  });
});
