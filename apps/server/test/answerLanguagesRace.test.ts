/**
 * Two admin saves of one widget at the same time (1.0.47): the answer languages are checked against the widget's
 * language on the row as it is when the save takes its lock, so neither a list without the main language first nor
 * a lost field is stored. Needs TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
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
const SITE = "https://www.example.org";

describe.skipIf(!DB)("two saves of one widget at once (postgres)", () => {
  let sql: Sql;
  let holder: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key = "";
  let assistantId = "";

  const req = (method: string, path: string, body?: unknown) =>
    app.request(`/v1/admin${path}`, {
      method,
      headers: { origin: SITE, authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const newWidget = async (name: string, extra: Record<string, unknown> = {}) => {
    const res = await req("POST", "/widgets", { assistantId, name, allowedOrigins: [SITE], defaultLocale: "it", ...extra });
    expect(res.status).toBe(201);
    return ((await res.json()) as { widget: { id: string } }).widget.id;
  };

  beforeAll(async () => {
    sql = createSql(DB!, 10);
    holder = createSql(DB!, 2);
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
    assistantId = ((await (await req("POST", "/assistants", { name: "A" })).json()) as { id: string }).id;
  });

  afterAll(async () => {
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await holder?.end({ timeout: 5 });
      await sql?.end({ timeout: 5 });
    }
  });

  /** Sends both patches while another connection holds the widget's row lock, so both wait for it together. */
  async function race(id: string, a: unknown, b: unknown) {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const held = holder.begin(async (t) => {
      await t`SELECT id FROM widgets WHERE id = ${id} FOR NO KEY UPDATE`;
      locked();
      await released;
    });
    await isLocked;
    const pa = req("PATCH", `/widgets/${id}`, a);
    const pb = req("PATCH", `/widgets/${id}`, b);
    await new Promise((r) => setTimeout(r, 300));
    release();
    await held;
    const [ra, rb] = await Promise.all([pa, pb]);
    const [row] = await sql<{ default_locale: string | null; answer_languages: string[] | null; source_language_note: boolean; name: string }[]>`
      SELECT default_locale, answer_languages, source_language_note, name FROM widgets WHERE id = ${id}`;
    return { statuses: [ra.status, rb.status], row: row! };
  }

  it("saves one of a list and a change of the widget's language that do not fit together, and refuses the other", async () => {
    const list = { answerLanguages: { mode: "list", list: ["it", "en"], sourceNote: true } };
    const move = { defaultLocale: "de" };
    for (let i = 0; i < 4; i++) {
      const id = await newWidget(`W${i}`);
      const r = await race(id, i % 2 ? move : list, i % 2 ? list : move);
      expect([...r.statuses].sort(), JSON.stringify(r)).toEqual([200, 400]);
      if (r.row.answer_languages) expect(r.row.answer_languages[0], JSON.stringify(r)).toBe(r.row.default_locale);
      else expect(r.row.default_locale, JSON.stringify(r)).toBe("de");
    }
  }, 60_000);

  it("keeps both of two saves of different fields", async () => {
    for (let i = 0; i < 4; i++) {
      const id = await newWidget(`X${i}`);
      const rename = { name: `Renamed${i}` };
      const list = { answerLanguages: { mode: "list", list: ["it", "de"], sourceNote: true } };
      const r = await race(id, i % 2 ? list : rename, i % 2 ? rename : list);
      expect(r.statuses).toEqual([200, 200]);
      expect(r.row).toEqual({ name: `Renamed${i}`, answer_languages: ["it", "de"], source_language_note: true, default_locale: "it" });
    }
  }, 60_000);
});
