/**
 * Button styles and moving hints (1.0.47): a widget that sets none of the new settings, or only values that change
 * nothing, serves its public config byte for byte as before them; one that sets them serves them as saved, and a save
 * without them drops them.
 * Needs TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
  /** An assistant with suggested questions, which a rotating hint shows. */
  let asking = "";
  /** One with a suggested question in English only. */
  let askingEn = "";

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
  /** A widget paused with `mode`: "notice" (the button stays, no hint) or "hide" (no button). */
  const paused = async (extra: Record<string, unknown>, mode: "notice" | "hide") => {
    const w = await widget(extra);
    await json(req("POST", `/v1/admin/widgets/${w.id}/pause`, { mode }), 200);
    return w;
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
    asking = (await json(req("POST", "/v1/admin/assistants", { name: "Q", suggestions: ["Come rinnovo la carta d'identità?", "Quando è aperta l'anagrafe?"] }), 201)).id;
    askingEn = (await json(req("POST", "/v1/admin/assistants", { name: "E", mainLanguage: "it", texts: { en: { suggestions: ["Opening hours"] } } }), 201)).id;
  });

  /** With a language model that answers now: the typed questions show (else only those a quote answers). */
  const answering = async <T>(run: () => Promise<T>) => {
    const spy = vi.spyOn(ModelRegistry.prototype, "answersNow").mockReturnValue(true);
    try {
      return await run();
    } finally {
      spy.mockRestore();
    }
  };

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

  it("leaves out the settings at the values that change nothing: no mark, and the public config byte for byte as before", async () => {
    // The round style changes nothing without a button text in any language, the pill with one in every language (the
    // button is so anyway); a rotating hint without a question to show (this assistant lists none) is the hint alone.
    const quiets = [
      { teaserMode: "once", launcherSize: 56, teaserOnHover: false, iconUrlAnimated: null },
      { teaserMode: "rotate", launcherSize: 56 },
    ];
    for (const quiet of quiets)
      for (const [name, extra] of Object.entries(LAUNCHER_CASES)) {
        const theme = extra.theme as Record<string, unknown>;
        // Each case's button text is in its main texts, so in every language.
        const labelled = !!theme.launcherLabel;
        const w = await widget({ ...extra, theme: { ...theme, ...quiet, launcherStyle: labelled ? "pill" : "icon" } });
        // Stored as saved (the console shows them so).
        expect(w.theme, name).toMatchObject(quiet);
        const text = (await configText(w.id)).replaceAll(w.id, "WIDGET");
        expect(JSON.parse(text), name).not.toHaveProperty("launcherLook");
        expect(text, name).toBe(BEFORE[name]);
      }
    for (const [what, extra] of [
      ["a moving image without a still one", { theme: { iconUrlAnimated: "https://cdn.example.org/moving.webp" } }],
      ["the hint on hover without a hint message in any language", { defaultLocale: "it", theme: { teaserOnHover: true }, texts: { en: { launcherLabel: "Help" } } }],
      ["a rotating hint without a question", { theme: { teaserMode: "rotate", teaser: "Ciao!" } }],
      ["a rotating hint whose questions no quote answers yet", { assistantId: asking, theme: { teaserMode: "rotate", teaser: "Ciao!" } }],
      // A language version without its own button text shows the main one: the pill has a text in every language.
      ["the pill with a main text and a version without its own", { defaultLocale: "it", theme: { launcherStyle: "pill", launcherLabel: "Chiedi a noi" }, texts: { en: { teaser: "Hello!" } } }],
    ] as const) {
      const w = await widget(extra);
      const cfg = JSON.parse(await configText(w.id));
      expect(cfg, what).not.toHaveProperty("launcherLook");
      for (const k of NEW) expect(cfg.theme, what).not.toHaveProperty(k);
    }
    // Paused, no hint shows: the hint's settings change nothing (with a notice), and hidden, nothing does.
    for (const [what, extra, mode] of [
      ["the hint on hover, paused with a notice", { theme: { teaserOnHover: true, teaser: "Ciao!" } }, "notice"],
      ["a rotating hint with questions, paused with a notice", { assistantId: asking, theme: { teaserMode: "rotate", teaser: "Ciao!" } }, "notice"],
      ["the size 64, paused and hidden", { theme: { launcherSize: 64, launcherStyle: "avatar-capsule", teaserOnHover: true, teaser: "Ciao!" } }, "hide"],
    ] as const) {
      const w = await paused(extra, mode);
      const cfg = await answering(async () => JSON.parse(await configText(w.id)));
      expect(cfg.paused, what).toEqual({ mode });
      expect(cfg, what).not.toHaveProperty("launcherLook");
      for (const k of NEW) expect(cfg.theme, what).not.toHaveProperty(k);
    }
    // For signed-in visitors only, no question is shown, with a language model too.
    const signedIn = await widget({ assistantId: asking, access: "signed-in", signInUrl: "https://www.example.org/accedi", theme: { teaserMode: "rotate", teaser: "Ciao!" } });
    const cfg = await answering(async () => JSON.parse(await configText(signedIn.id)));
    expect(cfg.assistant.suggestions.length).toBeGreaterThan(0);
    expect(cfg).not.toHaveProperty("launcherLook");
    expect(cfg.theme).not.toHaveProperty("teaserMode");
  });

  it("marks a widget whose settings change something, for the loader to fetch the styles' file", async () => {
    for (const [what, extra] of [
      ["size 64", { theme: { launcherSize: 64 } }],
      ["rotation", { assistantId: asking, theme: { teaserMode: "rotate" } }],
      ["rotation with a question in a language", { assistantId: askingEn, defaultLocale: "it", theme: { teaserMode: "rotate" } }],
      ["hover", { theme: { teaserOnHover: true, teaser: "Ciao!" } }],
      ["hover with a hint message in a language", { defaultLocale: "it", theme: { teaserOnHover: true }, texts: { en: { teaser: "Hello!" } } }],
      ["pill", { theme: { launcherStyle: "pill" } }],
      ["pill with a button text in a language", { defaultLocale: "it", theme: { launcherStyle: "pill" }, texts: { en: { launcherLabel: "Help" } } }],
      ["round with a button text", { theme: { launcherStyle: "icon", launcherLabel: "Aiuto" } }],
      ["round with a button text in a language", { defaultLocale: "it", theme: { launcherStyle: "icon" }, texts: { en: { launcherLabel: "Help" } } }],
      ["moving image with a still one", { theme: { iconUrl: "https://cdn.example.org/still.png", iconUrlAnimated: "https://cdn.example.org/moving.webp" } }],
    ] as const) {
      const w = await widget(extra);
      // The suggested questions show (a language model answers).
      const cfg = await answering(async () => JSON.parse(await configText(w.id)));
      if (what === "rotation with a question in a language") expect([cfg.assistant.suggestions, cfg.texts.en?.suggestions]).toEqual([[], ["Opening hours"]]);
      expect(cfg.launcherLook, what).toBe(true);
      for (const [k, v] of Object.entries(extra.theme)) if (NEW.includes(k)) expect(cfg.theme[k], what).toEqual(v);
    }
    // Paused with a notice, the button keeps its look; only the hint's settings are left out.
    const notice = await paused({ assistantId: asking, theme: { launcherSize: 64, launcherStyle: "avatar", iconUrl: "https://cdn.example.org/still.png", teaserMode: "rotate", teaserOnHover: true, teaser: "Ciao!" } }, "notice");
    const kept = await answering(async () => JSON.parse(await configText(notice.id)));
    expect(kept.launcherLook).toBe(true);
    expect(kept.theme).toMatchObject({ launcherSize: 64, launcherStyle: "avatar" });
    for (const k of ["teaserMode", "teaserOnHover"]) expect(kept.theme).not.toHaveProperty(k);
    // A value that changes nothing beside one that does is still left out.
    const w = await widget({ theme: { launcherSize: 64, teaserMode: "rotate", teaserOnHover: true, launcherStyle: "pill", launcherLabel: "Aiuto" } });
    const cfg = JSON.parse(await configText(w.id));
    expect(cfg.launcherLook).toBe(true);
    expect(cfg.theme.launcherSize).toBe(64);
    for (const k of ["teaserMode", "teaserOnHover", "launcherStyle"]) expect(cfg.theme).not.toHaveProperty(k);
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
    const w = await widget({ assistantId: asking, theme: { launcherLabel: "Chiedi a noi", teaser: "Domande?", ...set } });
    expect(w.theme).toMatchObject(set);
    const served = await answering(async () => JSON.parse(await configText(w.id)));
    expect(served.theme).toMatchObject(set);
    expect(served.launcherLook).toBe(true);
    const { theme: plain } = await json(req("PATCH", `/v1/admin/widgets/${w.id}`, { theme: { launcherLabel: "Chiedi a noi", teaser: "Domande?", iconUrl: set.iconUrl } }), 200);
    const again = JSON.parse(await configText(w.id));
    expect(again).not.toHaveProperty("launcherLook");
    const read = again.theme;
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
