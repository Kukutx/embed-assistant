/**
 * 1.0.47 groundwork (operator hours, answer languages, form of address): what is stored and read, the API's checks,
 * the new server texts, and that nothing changes while nothing new is set (public configs and prompts are byte for
 * byte as in 1.0.46, apart from the citation rule's new sentence). The API part needs TEST_DATABASE_URL (the schema is dropped and recreated); it is skipped otherwise.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { AnswerStyle, AssistantInput, type HandoffResult } from "@m-ai-a/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { changedFields } from "../src/assistants/versions.js";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import {
  answerLanguagesOf,
  createConversation,
  createTenant,
  insertAdminKey,
  onUnreadableValue,
  operatorHoursOf,
  saveOperatorHours,
  styleOf,
  tenantOperatorHours,
  toAdminConversation,
  updatedStyle,
  widgetAnswerLanguages,
  type ConversationRow,
} from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { addressLanguages, LANGUAGE_FILES, LANGUAGES, type LanguageAddress } from "../src/i18n/languages/index.js";
import { handoffMessage, localizedDefault, messages, setDefaultLanguage } from "../src/i18n/messages.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { buildSystemPrompt, buildUserTurn } from "../src/runs/prompt.js";
import { handoffEventData, handoffResult } from "../src/runs/tools.js";
import { createServices } from "../src/services.js";
import { PUBLIC_CASES, promptCases } from "./fixtures/p047Cases.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";
/** Outputs of 1.0.46 (2f171a1) for the inputs of p047Cases.ts; system prompts with the citation rule's new sentence of 1.0.47. */
const BEFORE = JSON.parse(readFileSync(new URL("./fixtures/p047-1.0.46.json", import.meta.url), "utf8")) as { publicConfig: Record<string, string>; prompts: Record<string, string> };

/** Stored values that could not be read, as the server would log them. */
const unreadable: { table: string; id: string; column: string }[] = [];
onUnreadableValue((w) => unreadable.push(w));
afterEach(() => {
  unreadable.length = 0;
  setDefaultLanguage("en");
});

const week = { timeZone: "Europe/Rome", weekly: { mon: [{ from: "09:00", to: "13:00" }] } };

describe("nothing changes while nothing new is set", () => {
  it("writes every prompt byte for byte as 1.0.46, apart from the citation rule's new sentence", () => {
    const digest = (t: string) => createHash("sha256").update(t).digest("hex");
    const now: Record<string, string> = {};
    for (const [name, p] of promptCases(AnswerStyle.parse)) now[name] = digest(p.system ? buildSystemPrompt(p.system) : buildUserTurn(p.user!));
    expect(Object.keys(now).length).toBeGreaterThan(400);
    expect(now).toEqual(BEFORE.prompts);
  });

  it("sends the handoff event as before, with the hours' fields only when set", () => {
    // As the executor built it in 1.0.46.
    const before = (r: HandoffResult) => ({ message: r.message, url: r.url, ...(r.lang ? { lang: r.lang } : {}), ...(r.lead ? { lead: r.lead } : {}) });
    const results: HandoffResult[] = [
      { message: "Sent", url: null, requestedAt: "t" },
      { message: "Inviata", url: "https://www.example.org/contact", requestedAt: "t", lang: "it" },
      { message: "Line\nTesto", url: null, requestedAt: "t", lang: "it", lead: { text: "Line", lang: "en" } },
    ];
    for (const r of results) expect(JSON.stringify(handoffEventData(r))).toBe(JSON.stringify(before(r)));
    const closed = { ...results[1]!, available: false, recorded: false, opensAt: "2026-12-14T08:00:00.000Z" };
    expect(JSON.stringify(handoffEventData(closed))).toBe(JSON.stringify({ ...before(closed), available: false, recorded: false, opensAt: "2026-12-14T08:00:00.000Z" }));
    expect(handoffEventData({ ...results[0]!, available: true, recorded: true, opensAt: null })).toEqual({ message: "Sent", url: null, available: true, recorded: true, opensAt: null });
  });

  it("tells the model the same with the request or with its message and link", () => {
    for (const [message, url, answerIn, foreign] of [["Sent", null, undefined, false], ["Inviata", "https://www.example.org/contact", "German", true]] as const) {
      expect(handoffResult({ message, url }, answerIn, foreign)).toBe(handoffResult(message, url, answerIn, foreign));
      expect(handoffResult({ message, url, recorded: true, available: true, opensAt: null }, answerIn, foreign)).toBe(handoffResult(message, url, answerIn, foreign));
    }
  });

  it("gives every form of address the same server texts until a language has its own", () => {
    for (const l of LANGUAGES)
      for (const address of ["default", "formal", "informal"] as const) {
        expect(messages(l, address)).toBe(messages(l));
        expect(localizedDefault(LANGUAGE_FILES.en.messages.handoff, l, "handoff", address)).toBe(localizedDefault(LANGUAGE_FILES.en.messages.handoff, l, "handoff"));
        const assistant = { handoff: { message: LANGUAGE_FILES.en.messages.handoff }, style: { address } };
        expect(handoffMessage(assistant, { language: l, found: l })).toBe(handoffMessage({ handoff: assistant.handoff }, { language: l, found: l }));
      }
    expect(addressLanguages()).toEqual({ formal: [], informal: [] });
  });
});

describe("server texts and forms of address", () => {
  it("records each language's usual form", () => {
    const forms = Object.fromEntries(LANGUAGES.map((l) => [l, (LANGUAGE_FILES[l].address as LanguageAddress).default]));
    expect(forms).toEqual({ en: undefined, it: "informal", zh: "informal", es: "informal", fr: "formal", de: "formal", ja: "formal", pt: "informal" });
    expect(LANGUAGE_FILES.en.address).toEqual({});
  });

  it("has the new texts in every language, with the placeholders of the English ones", () => {
    const placeholders = (t: string) => [...t.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    const keys = ["handoffUnavailable", "nextAvailable", "availableUntil", "handoffRecorded", "answersOnlyIn", "officialIn"] as const;
    for (const key of keys) {
      const en = LANGUAGE_FILES.en.messages[key];
      for (const l of LANGUAGES) {
        const text = LANGUAGE_FILES[l].messages[key];
        expect(text.trim(), `${l} ${key}`).not.toBe("");
        expect(placeholders(text), `${l} ${key}`).toEqual(placeholders(en));
        if (l !== "en") expect(text, `${l} ${key}`).not.toBe(en);
      }
    }
    // The phrases of a day and a time: each kind with the placeholders of the English one.
    for (const l of LANGUAGES)
      for (const form of ["at", "from"] as const)
        for (const kind of ["today", "tomorrow", "weekday", "date"] as const)
          expect(placeholders(LANGUAGE_FILES[l].messages.when[form][kind]), `${l} ${form} ${kind}`).toEqual(placeholders(LANGUAGE_FILES.en.messages.when[form][kind]));
    expect(LANGUAGES.map((l) => LANGUAGE_FILES[l].messages.languageInList)).toEqual(LANGUAGES.map((l) => (l === "fr" ? "en {language}" : "{language}")));
  });
});

describe("stored values", () => {
  it("keeps the saved form of address when an update leaves it out", () => {
    const saved = styleOf({ style: { tone: "formal", address: "formal" } });
    expect(updatedStyle({ tone: "neutral", length: "short", timeZone: null }, saved).address).toBe("formal");
    expect(updatedStyle({ tone: "neutral", length: "short", timeZone: null, quotesMinRelevance: null, address: "informal" }, saved).address).toBe("informal");
    // The default is left out, so a style is written one way; saved before 1.0.47 it has none.
    expect(updatedStyle({ tone: "neutral", length: "short", timeZone: null, address: "default" }, saved)).toEqual({ tone: "neutral", length: "short", timeZone: null, quotesMinRelevance: null });
    expect(styleOf({ style: { tone: "friendly", address: "default" } })).toEqual({ tone: "friendly", length: "medium", timeZone: null, quotesMinRelevance: null });
    expect(styleOf({ style: { tone: "friendly" } })).not.toHaveProperty("address");
    expect(styleOf({ style: null })).toEqual({ tone: "neutral", length: "medium", timeZone: null, quotesMinRelevance: null });
    // A form this version does not know (written by a newer one): the default, and the rest of the style stays.
    expect(styleOf({ style: { tone: "friendly", timeZone: "Europe/Rome", address: "plural" } as never })).toEqual({ tone: "friendly", length: "medium", timeZone: "Europe/Rome", quotesMinRelevance: null });
    expect(styleOf({ style: { tone: "friendly", timeZone: "+02:00", address: "plural" } as never })).toEqual({ tone: "friendly", length: "medium", timeZone: null, quotesMinRelevance: null });
    expect(styleOf({ style: { tone: "friendly", timeZone: "+02:00", address: "formal" } })).toMatchObject({ timeZone: null, address: "formal" });
  });

  it("lists the form of address on its own in the version history; versions saved before it show no change", () => {
    // A whole configuration as versions store it, saved before 1.0.47 (no address).
    const { changeNote: _note, ...config } = AssistantInput.parse({ name: "A", style: { tone: "formal" } });
    const { address: _address, ...style } = config.style;
    const old = { ...config, style };
    expect(changedFields(old, { ...old, style: { ...old.style, address: "default" } })).toEqual([]);
    expect(changedFields(old, old)).toEqual([]);
    expect(changedFields(old, { ...old, style: { ...old.style, address: "formal" } })).toEqual(["style.address"]);
    expect(changedFields(old, { ...old, style: { ...old.style, tone: "neutral", address: "formal" } })).toEqual(["style", "style.address"]);
  });

  it("reads operator hours tolerantly: none or unreadable is always open, logged once", () => {
    expect(operatorHoursOf({ id: "ten_1", operator_hours: null })).toBeNull();
    expect(operatorHoursOf({ id: "ten_1" })).toBeNull();
    expect(unreadable).toEqual([]);
    expect(operatorHoursOf({ id: "ten_1", operator_hours: week })).toMatchObject({ timeZone: "Europe/Rome", outsideHours: "contact", weekly: { mon: [{ from: "09:00", to: "13:00" }], tue: [] } });
    for (const bad of [{ timeZone: "+02:00", weekly: {} }, { weekly: {} }, "closed", [1]]) expect(operatorHoursOf({ id: "ten_2", operator_hours: bad })).toBeNull();
    expect(unreadable).toEqual(Array(4).fill({ table: "tenants", id: "ten_2", column: "operator_hours" }));
  });

  it("reads answer languages tolerantly: no list is the visitor's; codes that are not languages or come again are left out, logged", () => {
    const of = (answer_languages: unknown, source_language_note: boolean | null = false) => answerLanguagesOf({ id: "wgt_1", answer_languages: answer_languages as string[] | null, source_language_note });
    expect(of(null)).toEqual({ mode: "visitor", list: [], sourceNote: false });
    expect(of(undefined, null)).toEqual({ mode: "visitor", list: [], sourceNote: false });
    expect(of([], true)).toEqual({ mode: "visitor", list: [], sourceNote: true });
    expect(of(["it", "de", "sl"])).toEqual({ mode: "list", list: ["it", "de", "sl"], sourceNote: false });
    expect(unreadable).toEqual([]);
    expect(of(["it", "IT", "it-IT", "de", "it"])).toEqual({ mode: "list", list: ["it", "de"], sourceNote: false });
    expect(of(["x", "IT"])).toEqual({ mode: "visitor", list: [], sourceNote: false });
    expect(of(["it", "en", "de", "fr", "es", "pt", "zh", "ja", "sl"]).list).toHaveLength(8);
    expect(of("it")).toEqual({ mode: "visitor", list: [], sourceNote: false });
    expect(unreadable).toHaveLength(4);
  });

  it("marks a conversation whose request was recorded outside hours, and adds nothing otherwise", () => {
    const row = { id: "conv_1", tenant_id: "ten_1", assistant_id: "ast_1", widget_id: "wgt_1", subject_id: "s", subject_kind: "anonymous", title: null, handoff_at: new Date("2026-12-11T19:00:00Z"), mode: "assistant", assignee_id: null, assignee_name: null, created_at: new Date(0), updated_at: new Date(0) } as ConversationRow;
    expect(toAdminConversation(row)).not.toHaveProperty("handoffOutsideHours");
    expect(toAdminConversation({ ...row, handoff_outside_at: null })).not.toHaveProperty("handoffOutsideHours");
    expect(toAdminConversation({ ...row, handoff_outside_at: new Date("2026-12-11T19:00:00Z") }).handoffOutsideHours).toBe(true);
  });
});

describe.skipIf(!DB)("storage and the admin API (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key = "";
  let tenantId = "";

  const req = (method: string, path: string, body?: unknown, admin = true) =>
    app.request(path, {
      method,
      headers: { origin: SITE, ...(admin ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const json = async (r: Response | Promise<Response>, status: number) => {
    const res = await r;
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status = 200) => json(req(method, `/v1/admin${path}`, body), status);
  const configText = async (widgetId: string) => {
    const res = await req("GET", `/v1/widgets/${widgetId}/config`, undefined, false);
    expect(res.status).toBe(200);
    return res.text();
  };
  const widget = async (assistantId: string, extra: Record<string, unknown> = {}, status = 201) => {
    const r = await admin("POST", "/widgets", { assistantId, name: "Site", allowedOrigins: [SITE], ...extra }, status);
    return status === 201 ? r.widget : r;
  };

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    models.register({ id: "writer", provider: "test", model: "writer", available: () => true, async *stream() { yield { type: "text" as const, text: "ok" }; } }, ["standard"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    // createServices logs unreadable values: tests read them here.
    onUnreadableValue((w) => unreadable.push(w));
    app = createApp(s);
    tenantId = await createTenant(sql, "Org");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("adds the five columns, empty or off for what exists", async () => {
    const cols = await sql<{ table_name: string; column_name: string; data_type: string; is_nullable: string; column_default: string | null }[]>`
      SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name IN ('operator_hours', 'handoff_outside_at', 'answer_languages', 'source_language_note', 'language_note_at')
      ORDER BY table_name, column_name`;
    expect(cols.map((c) => `${c.table_name}.${c.column_name} ${c.data_type} ${c.is_nullable} ${c.column_default ?? "-"}`)).toEqual([
      "conversations.handoff_outside_at timestamp with time zone YES -",
      "conversations.language_note_at timestamp with time zone YES -",
      "tenants.operator_hours jsonb YES -",
      "widgets.answer_languages ARRAY YES -",
      "widgets.source_language_note boolean NO false",
    ]);
    // Applying the migrations again changes nothing.
    await migrate(sql);
  });

  it("serves the same public config as 1.0.46 for widgets and assistants without anything new", async () => {
    /**
     * With handoff on, 1.0.47 adds the confirmation card's settings and texts (handoffConfirm.test.ts): exactly these,
     * after what was there, so the rest stays byte for byte. With handoff off the config is unchanged.
     */
    const without1047 = (text: string) => {
      const c = JSON.parse(text) as { handoff?: Record<string, unknown>; languages: Record<string, Record<string, unknown>> };
      if (!c.handoff?.enabled) return text;
      expect(Object.keys(c.handoff)).toEqual(["enabled", "url", "label", "confirm", "waitMinutes", "afterWait", "phone", "email"]);
      for (const k of ["confirm", "waitMinutes", "afterWait", "phone", "email"]) delete c.handoff[k];
      for (const l of Object.values(c.languages)) {
        expect(Object.keys(l).at(-1)).toBe("handoff");
        delete l.handoff;
      }
      return JSON.stringify(c);
    };
    for (const [name, c] of Object.entries(PUBLIC_CASES)) {
      const a = await admin("POST", "/assistants", c.assistant, 201);
      const w = await widget(a.id, c.widget);
      expect(w.answerLanguages).toEqual({ mode: "visitor", list: [], sourceNote: false });
      expect(without1047((await configText(w.id)).replaceAll(w.id, "WIDGET")), name).toBe(BEFORE.publicConfig[name]);
    }
  });

  it("saves answer languages with the widget; the list must hold the widget's language", async () => {
    const a = await admin("POST", "/assistants", { name: "Lingue" }, 201);
    const refused = await widget(a.id, { defaultLocale: "it", answerLanguages: { mode: "list", list: ["de", "en"] } }, 400);
    expect(refused.error.details).toEqual([{ path: "answerLanguages.list", message: "start the list with the widget's main language (it), or change it", code: "custom", reason: "languages_default" }]);
    // The main language must come first.
    expect((await widget(a.id, { defaultLocale: "it", answerLanguages: { mode: "list", list: ["en", "it"] } }, 400)).error.details[0].reason).toBe("languages_default");
    // An automatic language is the installation's (en here).
    expect((await widget(a.id, { answerLanguages: { mode: "list", list: ["it"] } }, 400)).error.details[0].reason).toBe("languages_default");

    const w = await widget(a.id, { defaultLocale: "it-IT", answerLanguages: { mode: "list", list: ["it", "en"], sourceNote: true } });
    expect(w.answerLanguages).toEqual({ mode: "list", list: ["it", "en"], sourceNote: true });
    expect((await admin("GET", `/widgets/${w.id}`)).answerLanguages).toEqual({ mode: "list", list: ["it", "en"], sourceNote: true });
    expect(await widgetAnswerLanguages(sql, w.id)).toEqual({ mode: "list", list: ["it", "en"], sourceNote: true });
    expect(await widgetAnswerLanguages(sql, "wgt_none")).toBeNull();
    const config = JSON.parse(await configText(w.id));
    expect(config.answerLanguages).toEqual(["it", "en"]);
    expect(Object.keys(config).indexOf("answerLanguages")).toBe(Object.keys(config).indexOf("languages") + 1);

    // Left out of a patch: unchanged.
    expect((await admin("PATCH", `/widgets/${w.id}`, { name: "Renamed" })).answerLanguages).toEqual({ mode: "list", list: ["it", "en"], sourceNote: true });
    // A list alone is checked against the saved language (it), not the installation's (en).
    expect((await admin("PATCH", `/widgets/${w.id}`, { answerLanguages: { mode: "list", list: ["it"], sourceNote: true } })).answerLanguages.list).toEqual(["it"]);
    expect((await admin("PATCH", `/widgets/${w.id}`, { answerLanguages: { mode: "list", list: ["it", "en"], sourceNote: true } })).answerLanguages.list).toEqual(["it", "en"]);
    // A patch of the widget's language alone is checked against the saved list, and refused as a whole.
    const moved = await admin("PATCH", `/widgets/${w.id}`, { defaultLocale: "de", name: "Moved" }, 400);
    expect(moved.error.details[0]).toMatchObject({ path: "answerLanguages.list", reason: "languages_default" });
    expect(await admin("GET", `/widgets/${w.id}`)).toMatchObject({ name: "Renamed", defaultLocale: "it" });
    // A listed language that is not first is refused too; with the list in the same patch it is saved.
    expect((await admin("PATCH", `/widgets/${w.id}`, { defaultLocale: "en" }, 400)).error.details[0].reason).toBe("languages_default");
    expect(await admin("PATCH", `/widgets/${w.id}`, { defaultLocale: "en", answerLanguages: { mode: "list", list: ["en", "it"], sourceNote: true } })).toMatchObject({ defaultLocale: "en", answerLanguages: { list: ["en", "it"] } });
    // And a list alone against the saved language.
    expect((await admin("PATCH", `/widgets/${w.id}`, { answerLanguages: { mode: "list", list: ["it"] } }, 400)).error.details[0].reason).toBe("languages_default");
    expect((await admin("PATCH", `/widgets/${w.id}`, { answerLanguages: { mode: "list", list: ["en", "it", "sl"] } })).answerLanguages).toEqual({ mode: "list", list: ["en", "it", "sl"], sourceNote: false });
    expect((await admin("PATCH", `/widgets/${w.id}`, { answerLanguages: { mode: "list", list: ["en", "en"] } }, 400)).error.details[0]).toMatchObject({ path: "answerLanguages.list", reason: "languages_duplicate" });
    expect((await admin("PATCH", `/widgets/${w.id}`, { answerLanguages: { mode: "list", list: [] } }, 400)).error.details[0]).toMatchObject({ path: "answerLanguages.list", reason: "languages_empty" });

    // Back to the visitor's language: the list is not kept, the note is.
    const back = await admin("PATCH", `/widgets/${w.id}`, { answerLanguages: { mode: "visitor", list: ["en"], sourceNote: true } });
    expect(back.answerLanguages).toEqual({ mode: "visitor", list: [], sourceNote: true });
    const [row] = await sql<{ answer_languages: string[] | null; source_language_note: boolean }[]>`SELECT answer_languages, source_language_note FROM widgets WHERE id = ${w.id}`;
    expect(row).toEqual({ answer_languages: null, source_language_note: true });
    expect(JSON.parse(await configText(w.id))).not.toHaveProperty("answerLanguages");
    // In visitor mode the widget's language can change freely.
    expect((await admin("PATCH", `/widgets/${w.id}`, { defaultLocale: "de" })).defaultLocale).toBe("de");
  });

  it("does not refuse a patch that leaves the languages alone, even when the installation's language changed since", async () => {
    const a = await admin("POST", "/assistants", { name: "Auto" }, 201);
    const w = await widget(a.id, { answerLanguages: { mode: "list", list: ["en", "it"] } });
    setDefaultLanguage("de");
    expect((await admin("PATCH", `/widgets/${w.id}`, { name: "Still saved" })).name).toBe("Still saved");
    expect((await admin("PATCH", `/widgets/${w.id}`, { answerLanguages: { mode: "list", list: ["en", "it"] } }, 400)).error.details[0].reason).toBe("languages_default");
  });

  it("keeps the assistant's form of address and sends it in the public config only when not the default", async () => {
    const a = await admin("POST", "/assistants", { name: "Lei", style: { tone: "neutral", length: "medium", timeZone: null, address: "formal" } }, 201);
    expect(a.style.address).toBe("formal");
    // A style sent without it (an older console) keeps it, as quotesMinRelevance.
    expect((await admin("PATCH", `/assistants/${a.id}`, { style: { tone: "formal", length: "short", timeZone: null } })).style).toMatchObject({ tone: "formal", address: "formal" });
    const w = await widget(a.id);
    expect(JSON.parse(await configText(w.id)).assistant.address).toBe("formal");
    expect((await admin("PATCH", `/assistants/${a.id}`, { style: { tone: "formal", length: "short", timeZone: null, address: "default" } })).style).not.toHaveProperty("address");
    expect(JSON.parse(await configText(w.id)).assistant).not.toHaveProperty("address");
    const versions = await admin("GET", `/assistants/${a.id}/versions`);
    expect(versions.items[0].changes).toEqual(["style.address"]);
  });

  it("lists in the defaults, per form of address, the languages whose texts change", async () => {
    expect((await admin("GET", "/defaults")).address).toEqual({ formal: [], informal: [] });
  });

  it("stores operator hours per organization; an unreadable value is always open", async () => {
    expect(await tenantOperatorHours(sql, tenantId)).toBeNull();
    expect(await saveOperatorHours(sql, tenantId, { ...week, weekly: { mon: week.weekly.mon, tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] }, exceptions: [], outsideHours: "message", message: null })).toBe(true);
    expect(await tenantOperatorHours(sql, tenantId)).toMatchObject({ timeZone: "Europe/Rome", outsideHours: "message", weekly: { mon: [{ from: "09:00", to: "13:00" }] } });
    expect(await saveOperatorHours(sql, "ten_none", null)).toBe(false);
    await sql`UPDATE tenants SET operator_hours = '{"timeZone": "Nowhere/City", "weekly": {}}'::jsonb WHERE id = ${tenantId}`;
    unreadable.length = 0;
    expect(await tenantOperatorHours(sql, tenantId)).toBeNull();
    expect(unreadable).toEqual([{ table: "tenants", id: tenantId, column: "operator_hours" }]);
    expect(await saveOperatorHours(sql, tenantId, null)).toBe(true);
    const [t] = await sql<{ operator_hours: unknown }[]>`SELECT operator_hours FROM tenants WHERE id = ${tenantId}`;
    expect(t!.operator_hours).toBeNull();
  });

  it("shows in the inbox a request recorded outside hours", async () => {
    const a = await admin("POST", "/assistants", { name: "Inbox" }, 201);
    const w = await widget(a.id);
    const conv = await createConversation(sql, { tenantId, widgetId: w.id, subjectId: "visitor-1", assistantId: a.id, subjectKind: "anonymous" }, "Help");
    await sql`UPDATE conversations SET handoff_at = now() WHERE id = ${conv.id}`;
    const listed = async () => ((await admin("GET", "/conversations?handoff=waiting")).items ?? []).find((c: { id: string }) => c.id === conv.id);
    expect(await listed()).not.toHaveProperty("handoffOutsideHours");
    await sql`UPDATE conversations SET handoff_outside_at = now() WHERE id = ${conv.id}`;
    expect((await listed()).handoffOutsideHours).toBe(true);
  });
});
