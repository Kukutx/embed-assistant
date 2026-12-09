/**
 * The readiness items for visitor texts in other languages (1.0.43): `assistant_languages` and `widget_languages`,
 * what a version lacks of the main texts, the AI notice and the privacy review in other languages, the console's
 * copy of the rules, and the items over the API. The API part runs against Postgres (TEST_DATABASE_URL; the schema is
 * dropped and recreated).
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_HANDOFF_MESSAGE, DEFAULT_REFUSAL_MESSAGE, type ReadinessItem } from "@m-ai-a/protocol";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createTenant, insertAdminKey, type AssistantRow, type WidgetRow } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { LANGUAGES } from "../src/i18n/languages/index.js";
import { selfTranslatingTexts } from "../src/i18n/messages.js";
import { ASSISTANT_FIELDS, holds } from "../src/i18n/versions.js";
import { createLogger } from "../src/lib/log.js";
import { ModelRegistry } from "../src/models/registry.js";
import { checkById, evaluate, fingerprint, type ReadinessContext, type ReadinessLanguages, type ReadinessVersion, type StoredConfirmation } from "../src/readiness/checks.js";
import { assistantVersions, widgetVersions } from "../src/readiness/readiness.js";
import { createServices } from "../src/services.js";
import { listTemplates } from "../src/templates/assistants.js";

const DB = process.env.TEST_DATABASE_URL;
const ORIGIN = "https://www.comune.example";

/** An Italian widget of an assistant whose main texts are Italian, with no other language; each test adds some. */
const langs = (over: Partial<ReadinessLanguages> = {}): ReadinessLanguages => ({
  widget: "it",
  installation: "en",
  assistant: "it",
  interfaces: LANGUAGES,
  assistantVersions: {},
  widgetVersions: {},
  ...over,
});
/** A version with every main text, or without those named. */
const version = (...missing: string[]): ReadinessVersion => ({ missing, onScreen: true });
/** A version with only texts the server picks by the language visitors write in (the handoff message, say). */
const serverOnly: ReadinessVersion = { missing: [], onScreen: false };

/** A widget that passes every other computed check, with these languages. */
function ready(languages: ReadinessLanguages): ReadinessContext {
  return {
    widget: {
      id: "wgt_1",
      allowedOrigins: [ORIGIN],
      privacyUrl: "https://www.comune.example/privacy",
      privacyUrls: {},
      privacyAck: { enabled: false, texts: {}, reaskDays: null },
      features: { history: true, storage: "local", voice: false, attachments: false, feedback: true },
      access: "everyone",
      paused: null,
    },
    assistant: {
      id: "ast_1",
      modelAlias: "standard",
      disclaimer: null,
      disclaimers: {},
      sourceIds: ["src_1"],
      groundedOnly: true,
      handoff: { enabled: true, url: "https://www.comune.example/contatti" },
      moderation: true,
      promptInjection: true,
      redactPii: true,
      memory: false,
      clientTools: false,
    },
    dataFlows: { models: ["k-main"], actions: [], mcpServers: [], webhooks: [], weeklyDigest: false },
    template: null,
    tags: new Set(),
    retentionDays: 90,
    sources: [{ id: "src_1", name: "Sito", status: "succeeded", lastIngestedAt: new Date() }],
    languageModel: true,
    writers: [{ id: "mdl_1", name: "Main", connected: true, marking: "upstream", key: "k-main" }],
    writerKeys: ["k-main"],
    firstModel: { key: "k-main", name: "Main" },
    connections: [],
    answerMaxTokens: 4096,
    suites: [{ id: "evs_1", name: "Orari", caseCount: 3, lastRun: { status: "completed", total: 10, passed: 9, createdAt: new Date(), modelAlias: "standard", firstModel: { key: "k-main", name: "Main" } } }],
    operators: 1,
    handoffWebhooks: 0,
    evalPassPercent: 80,
    languages,
    suggestions: { lists: [], feed: null },
  };
}
const itemOf = (l: ReadinessLanguages, id: string): ReadinessItem | undefined => evaluate(ready(l), new Map()).find((i) => i.id === id);
const linesOf = (l: ReadinessLanguages, id: string) => itemOf(l, id)?.params.lines;

describe("readiness: texts in other languages", () => {
  it("say nothing for a widget and an assistant in one language", () => {
    expect(itemOf(langs(), "assistant_languages")).toBeUndefined();
    expect(itemOf(langs(), "widget_languages")).toBeUndefined();
    expect(itemOf(langs({ assistant: null }), "assistant_languages")).toBeUndefined();
    expect(itemOf(langs({ widget: null, assistant: null }), "widget_languages")).toBeUndefined();
  });

  it("are advice, computed, and open the assistant or the widget", () => {
    const l = langs({ assistantVersions: { en: version() }, widgetVersions: { en: version() } });
    expect(itemOf(l, "assistant_languages")).toMatchObject({ severity: "advice", state: "ok", reason: null, manual: false, confirmable: false, fix: { page: "assistants", id: "ast_1" }, params: { main: "it", languages: ["en"] } });
    expect(itemOf(l, "widget_languages")).toMatchObject({ severity: "advice", state: "ok", reason: null, manual: false, confirmable: false, fix: { page: "widgets", id: "wgt_1" }, params: { language: "it", languages: ["en"] } });
    // Open, they are advice: listed after what blocks (here the data-protection review, which a person confirms).
    const open = evaluate(ready(langs({ widget: null, assistant: null, assistantVersions: { en: version("greeting") } })), new Map());
    expect(open.filter((i) => i.state === "todo").map((i) => `${i.id}:${i.reason ?? ""}:${i.severity}`)).toEqual(["privacy_review::blocking", "assistant_languages:not_set:advice", "widget_languages:auto:advice"]);
  });

  it("the widget's language is auto while there are texts in other languages", () => {
    expect(linesOf(langs({ widget: null, widgetVersions: { de: version() } }), "widget_languages")).toEqual([{ reason: "auto" }]);
    // The assistant's texts in other languages count too.
    expect(itemOf(langs({ widget: null, assistant: "en", assistantVersions: { it: version() } }), "widget_languages")).toMatchObject({ state: "todo", reason: "auto", params: { lines: [{ reason: "auto" }] } });
    // Not the handoff message's alone: the server picks it by the language visitors write in.
    expect(itemOf(langs({ widget: null, assistant: null, assistantVersions: { de: serverOnly } }), "widget_languages")).toBeUndefined();
    expect(itemOf(langs({ assistantVersions: { de: version() } }), "widget_languages")).toMatchObject({ state: "ok", params: { language: "it", languages: [] } });
  });

  it("a version without some main texts: one line per language", () => {
    const l = langs({ assistantVersions: { en: version("greeting", "disclaimer"), de: version("name"), fr: version() } });
    expect(linesOf(l, "assistant_languages")).toEqual([
      { reason: "missing", language: "de", texts: ["name"] },
      { reason: "missing", language: "en", texts: ["greeting", "disclaimer"] },
    ]);
    expect(linesOf(langs({ widgetVersions: { en: version("subtitle", "links") } }), "widget_languages")).toEqual([{ reason: "missing", language: "en", texts: ["subtitle", "links"] }]);
  });

  it("a version in a language the chat has no interface for: kept, not shown", () => {
    expect(linesOf(langs({ assistantVersions: { ru: version("greeting") } }), "assistant_languages")).toEqual([{ reason: "no_interface", language: "ru" }]);
    expect(linesOf(langs({ widgetVersions: { ru: version() } }), "widget_languages")).toEqual([{ reason: "no_interface", language: "ru" }]);
    // Texts the server picks by the language visitors write in are used in any language.
    expect(itemOf(langs({ assistantVersions: { ru: serverOnly } }), "assistant_languages")!.state).toBe("ok");
  });

  it("the assistant has texts in other languages but no language for its main texts", () => {
    expect(linesOf(langs({ assistant: null, assistantVersions: { en: version() } }), "assistant_languages")).toEqual([{ reason: "not_set" }]);
    // The handoff message's alone need none.
    expect(itemOf(langs({ assistant: null, assistantVersions: { en: serverOnly } }), "assistant_languages")!.state).toBe("ok");
  });

  it("a version in the main texts' own language is not used", () => {
    expect(linesOf(langs({ assistantVersions: { it: version(), en: version() } }), "assistant_languages")).toEqual([{ reason: "version_in_main", language: "it" }]);
    expect(linesOf(langs({ widgetVersions: { it: version() } }), "widget_languages")).toEqual([{ reason: "version_in_main", language: "it" }]);
  });

  it("the assistant's main texts are in another language than the widget's, which has no version", () => {
    expect(linesOf(langs({ widget: "de", assistant: "it" }), "assistant_languages")).toEqual([{ reason: "no_version_for_widget", main: "it", widget: "de" }]);
    // A widget on auto shows its main texts as the installation's language.
    expect(linesOf(langs({ widget: null, installation: "en", assistant: "it" }), "assistant_languages")).toEqual([{ reason: "no_version_for_widget", main: "it", widget: "en" }]);
    // A version in the widget's language with texts on screen: shown instead, and counted like any other.
    expect(itemOf(langs({ widget: "de", assistant: "it", assistantVersions: { de: version() } }), "assistant_languages")).toMatchObject({ state: "ok", params: { main: "it", languages: ["de"] } });
    expect(linesOf(langs({ widget: "de", assistant: "it", assistantVersions: { de: version("greeting") } }), "assistant_languages")).toEqual([{ reason: "missing", language: "de", texts: ["greeting"] }]);
    expect(linesOf(langs({ widget: "de", assistant: "it", assistantVersions: { de: serverOnly } }), "assistant_languages")).toEqual([{ reason: "no_version_for_widget", main: "it", widget: "de" }]);
  });

  it("several findings: a line each, the first gives the item's reason", () => {
    const a = itemOf(langs({ widget: "de", assistant: "it", assistantVersions: { it: version(), ru: version(), en: version("name") } }), "assistant_languages")!;
    expect(a.reason).toBe("version_in_main");
    expect(a.params.lines).toEqual([
      { reason: "version_in_main", language: "it" },
      { reason: "no_version_for_widget", main: "it", widget: "de" },
      { reason: "missing", language: "en", texts: ["name"] },
      { reason: "no_interface", language: "ru" },
    ]);
  });
});

describe("readiness: what a version lacks of the main texts", () => {
  const assistant = (over: Partial<AssistantRow> = {}): AssistantRow =>
    ({
      id: "ast_1",
      name: "Sportello",
      greeting: "Ciao!",
      suggestions: ["Orari?"],
      placeholder: null,
      disclaimer: "Risposte generate dall'intelligenza artificiale.",
      handoff: { enabled: false, message: "Ti risponde un operatore del Comune.", url: null, label: "Parla con noi", agentName: "URP" },
      guardrails: { refusalMessage: DEFAULT_REFUSAL_MESSAGE },
      texts: {},
      main_language: "it",
      ...over,
    }) as AssistantRow;

  it("the assistant's: texts set in the main ones; handoff texts only while handoff is on; built-in texts never", () => {
    expect(assistantVersions(assistant({ texts: { en: { greeting: "Hi!" } } }))).toEqual({ en: { missing: ["name", "suggestions", "disclaimer"], onScreen: true } });
    const on = assistant({ handoff: { enabled: true, message: "Ti risponde un operatore del Comune.", messages: { de: "Ein Mitarbeiter antwortet." }, url: null, label: "Parla con noi", agentName: "URP" }, guardrails: { refusalMessage: "Su questo non posso aiutarti: chiedi all'URP." } as never, texts: { en: { name: "Desk", greeting: "Hi!", suggestions: ["Hours?"], disclaimer: "AI answers." } } });
    expect(assistantVersions(on)).toEqual({
      en: { missing: ["handoffLabel", "teamName", "refusalMessage", "handoffMessage"], onScreen: true },
      // The handoff message's alone: kept with the others, but nothing on screen.
      de: { missing: ["name", "greeting", "suggestions", "disclaimer", "handoffLabel", "teamName", "refusalMessage"], onScreen: false },
    });
    // A built-in handoff message reaches each visitor in their language: no version needs it.
    const builtIn = assistant({ handoff: { enabled: true, message: DEFAULT_HANDOFF_MESSAGE, url: null, label: null, agentName: null }, texts: { en: { name: "Desk", greeting: "Hi!", suggestions: ["Hours?"], disclaimer: "AI answers." } } });
    expect(assistantVersions(builtIn)).toEqual({ en: { missing: [], onScreen: true } });
    // So does a template's own refusal message.
    const refusal = listTemplates("it").find((t) => t.assistant.refusalMessage)!.assistant.refusalMessage!;
    expect(assistantVersions(assistant({ guardrails: { refusalMessage: refusal } as never, texts: { en: { name: "Desk", greeting: "Hi!", suggestions: ["Hours?"], disclaimer: "AI answers." } } }))).toEqual({
      en: { missing: [], onScreen: true },
    });
    expect(assistantVersions(assistant())).toEqual({});
    // Suggested questions also come from the feed and the verified answers: a language whose list shows some has them.
    const en = assistant({ texts: { en: { greeting: "Hi!" } } });
    expect(assistantVersions(en, (l) => l === "en")).toEqual({ en: { missing: ["name", "disclaimer"], onScreen: true } });
    expect(assistantVersions(en, (l) => l === "de")).toEqual({ en: { missing: ["name", "suggestions", "disclaimer"], onScreen: true } });
  });

  it("a version with only texts the server picks is not said to lack the texts the chat shows: the chat does not offer it", () => {
    const versions = assistantVersions(assistant({ handoff: { enabled: true, message: "Ti risponde un operatore del Comune.", messages: { de: "Ein Mitarbeiter antwortet." }, url: null, label: "Parla con noi", agentName: "URP" } }));
    expect(versions.de).toMatchObject({ onScreen: false, missing: expect.arrayContaining(["name", "greeting"]) });
    expect(itemOf(langs({ assistantVersions: versions }), "assistant_languages")).toMatchObject({ state: "ok", params: { main: "it", languages: ["de"] } });
    // A German widget shows the main texts under its interface: said once, as that.
    expect(linesOf(langs({ widget: "de", assistantVersions: versions }), "assistant_languages")).toEqual([{ reason: "no_version_for_widget", main: "it", widget: "de" }]);
  });

  it("the widget's: texts set in the main ones, the links, the sign-in message only for signed-in visitors, never an address", () => {
    const w = (over: Partial<WidgetRow> = {}): WidgetRow =>
      ({
        id: "wgt_1",
        theme: { subtitle: "Comune di Esempio", intro: null, notice: "Uffici chiusi il 24", noticeUrl: "https://www.comune.example/avvisi", privacyUrl: "https://www.comune.example/privacy", links: [{ label: "Prenota", url: "https://www.comune.example/prenota", description: null }] },
        access: "everyone",
        sign_in_message: "Accedi per continuare.",
        texts: { en: { subtitle: "Town of Example" } },
        ...over,
      }) as WidgetRow;
    expect(widgetVersions(w())).toEqual({ en: { missing: ["notice", "links"], onScreen: true } });
    expect(widgetVersions(w({ access: "signed-in" }))).toEqual({ en: { missing: ["notice", "links", "signInMessage"], onScreen: true } });
    expect(widgetVersions(w({ texts: { en: { subtitle: "Town", notice: "Closed on the 24th", links: [{ label: "Book", url: "https://www.comune.example/book", description: null }] } } }))).toEqual({ en: { missing: [], onScreen: true } });
  });
});

describe("readiness: the AI notice and the privacy review in other languages", () => {
  /** The main notice, and those other languages show instead. */
  const notices = (disclaimer: string | null, disclaimers: Record<string, string>): ReadinessContext => {
    const c = ready(langs());
    return { ...c, assistant: { ...c.assistant, disclaimer, disclaimers } };
  };
  const ai = (ctx: ReadinessContext, confirmations = new Map<string, StoredConfirmation>()) => evaluate(ctx, confirmations).find((i) => i.id === "ai_disclosure")!;
  const confirmed = (id: string, fp: string) => new Map<string, StoredConfirmation>([[id, { by: "Ufficio privacy", at: "2026-12-01T09:00:00.000Z", note: null, scope: "widget", fingerprint: fp }]]);

  it("the AI notice: each notice another language shows is judged too", () => {
    // The main notice names AI, the English one does not: English visitors are not told.
    expect(ai(notices("Risposte generate dall'intelligenza artificiale.", { en: "Answers may be wrong." }))).toMatchObject({
      state: "todo",
      reason: "version_text",
      confirmable: true,
      params: { versions: [{ language: "en", text: "Answers may be wrong." }] },
    });
    expect(ai(notices(null, { de: "Antworten können falsch sein." }))).toMatchObject({ state: "todo", reason: "version_text" });
    expect(ai(notices("Servizio a cura del Comune.", { en: "Answers may be wrong.", de: "KI-Antworten können falsch sein." }))).toMatchObject({
      state: "todo",
      reason: "custom_text",
      params: { text: "Servizio a cura del Comune.", versions: [{ language: "en", text: "Answers may be wrong." }] },
    });
    expect(ai(notices("Risposte generate dall'intelligenza artificiale.", { en: "AI answers may be wrong." }))).toMatchObject({ state: "ok", reason: "says_ai" });
  });

  it("the AI notice: a confirmation given before holds while no other language shows a notice without the words", () => {
    const text = "Servizio a cura del Comune.";
    // As the item computed it before texts in other languages.
    const before = createHash("sha256").update(JSON.stringify(["ai_disclosure", "custom_text", { text }])).digest("base64url");
    expect(ai(notices(text, {}), confirmed("ai_disclosure", before)).state).toBe("confirmed");
    expect(ai(notices(text, { en: "AI answers may be wrong." }), confirmed("ai_disclosure", before)).state).toBe("confirmed");
    expect(ai(notices(text, { en: "Answers may be wrong." }), confirmed("ai_disclosure", before))).toMatchObject({ state: "todo", confirmation: { outdated: true } });
  });

  it("the data-protection review covers the privacy address of each language that has its own", () => {
    const review = checkById("privacy_review")!;
    const urls = (privacyUrls: Record<string, string>): ReadinessContext => {
      const c = ready(langs());
      return { ...c, widget: { ...c.widget, privacyUrls } };
    };
    const state = (ctx: ReadinessContext, fp: string) => evaluate(ctx, confirmed("privacy_review", fp)).find((i) => i.id === "privacy_review")!;
    // Without them it covers what it did before.
    expect((review.covers!(urls({})) as { privacyNotice: unknown }).privacyNotice).toEqual({ url: "https://www.comune.example/privacy", ack: null });
    const without = fingerprint(review, urls({}), null);
    expect(state(urls({}), without).state).toBe("confirmed");
    const en = urls({ en: "https://www.comune.example/en/privacy" });
    expect(state(en, without)).toMatchObject({ state: "todo", confirmation: { outdated: true } });
    expect(state(en, fingerprint(review, en, null)).state).toBe("confirmed");
    expect(state(urls({ en: "https://www.comune.example/en/privacy-notice" }), fingerprint(review, en, null)).state).toBe("todo");
  });
});

describe("console: the notes above Save follow the same rules", () => {
  it("the same fields shown, and the same texts that translate themselves", async () => {
    const rules = await import("../static/admin/lib/versionRules.js");
    expect(rules.SHOWN_FIELDS).toEqual([...ASSISTANT_FIELDS]);
    for (const x of [undefined, null, "", "Orari?", [], ["Orari?"]]) expect(rules.holds(x)).toBe(holds(x));
    // Texts the server picks by the language visitors write in.
    expect(rules.showsAssistantTexts({ teamName: "URP", refusalMessage: "Su questo non posso aiutarti." })).toBe(false);
    expect(rules.showsAssistantTexts({ suggestions: ["Orari?"] })).toBe(true);
    expect(rules.showsWidgetTexts({})).toBe(false);
    expect(rules.showsWidgetTexts({ privacyUrl: "https://www.comune.example/en/privacy" })).toBe(true);
    const template = listTemplates("it").find((t) => t.assistant.refusalMessage)!.assistant.refusalMessage!;
    expect(rules.translatesItself(selfTranslatingTexts("guardrailRefusal"), ` ${template} `)).toBe(true);
    expect(rules.translatesItself(selfTranslatingTexts("guardrailRefusal"), DEFAULT_REFUSAL_MESSAGE)).toBe(true);
    expect(rules.translatesItself(selfTranslatingTexts("guardrailRefusal"), "Su questo non posso aiutarti: chiedi all'URP.")).toBe(false);
  });
});

describe.skipIf(!DB)("readiness: texts in other languages over the API", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let adminKey: string;

  const admin = async (method: string, path: string, body?: unknown, status = 200) => {
    const r = await app.request(`/v1/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    expect(r.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const itemIn = async (widgetId: string, id: string): Promise<ReadinessItem | undefined> => (await admin("GET", `/widgets/${widgetId}/readiness`)).items.find((i: ReadinessItem) => i.id === id);

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"], fast: ["extractive"] } });
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Comune");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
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

  it("reads the saved assistant and widgets, and follows each fix", async () => {
    const a = await admin("POST", "/assistants", { name: "Sportello", greeting: "Ciao!", disclaimer: "Risposte generate dall'intelligenza artificiale.", mainLanguage: "it", texts: { en: { greeting: "Hi!" }, ru: { greeting: "Привет!" } } }, 201);
    const it = (await admin("POST", "/widgets", { assistantId: a.id, name: "Sito", allowedOrigins: [ORIGIN], defaultLocale: "it" }, 201)).widget;
    const de = (await admin("POST", "/widgets", { assistantId: a.id, name: "Seite", allowedOrigins: [ORIGIN], defaultLocale: "de", texts: { en: { subtitle: "Town hall" } } }, 201)).widget;

    expect(await itemIn(it.id, "assistant_languages")).toMatchObject({
      state: "todo",
      severity: "advice",
      reason: "missing",
      // Its name and disclaimer are only in Italian; Russian has no interface.
      params: { lines: [{ reason: "missing", language: "en", texts: ["name", "disclaimer"] }, { reason: "no_interface", language: "ru" }] },
      fix: { page: "assistants", id: a.id },
    });
    expect(await itemIn(it.id, "widget_languages")).toMatchObject({ state: "ok", params: { language: "it", languages: [] } });
    // The German widget shows the Italian texts under a German interface.
    expect((await itemIn(de.id, "assistant_languages"))!.params.lines).toEqual([
      { reason: "no_version_for_widget", main: "it", widget: "de" },
      { reason: "missing", language: "en", texts: ["name", "disclaimer"] },
      { reason: "no_interface", language: "ru" },
    ]);
    expect(await itemIn(de.id, "widget_languages")).toMatchObject({ state: "ok", params: { language: "de", languages: ["en"] }, fix: { page: "widgets", id: de.id } });
    // Advice only: computed, never confirmed by hand.
    const refused = await admin("POST", `/widgets/${it.id}/readiness/confirm`, { check: "assistant_languages", fingerprint: "x", revision: 0 }, 400);
    expect(refused.error.details.reason).toBe("not_confirmable");

    // A widget on auto: its main texts' language is unknown.
    await admin("PATCH", `/widgets/${de.id}`, { defaultLocale: null });
    expect(await itemIn(de.id, "widget_languages")).toMatchObject({ state: "todo", reason: "auto" });

    // The fixes: every text in English, no Russian, a German version, a language for the widget.
    await admin("PATCH", `/assistants/${a.id}`, { texts: { en: { name: "Desk", greeting: "Hi!", disclaimer: "AI answers can be wrong." }, de: { name: "Schalter", greeting: "Hallo!", disclaimer: "KI-Antworten können falsch sein." } } });
    await admin("PATCH", `/widgets/${de.id}`, { defaultLocale: "de" });
    expect(await itemIn(it.id, "assistant_languages")).toMatchObject({ state: "ok", params: { main: "it", languages: ["de", "en"] } });
    expect(await itemIn(de.id, "assistant_languages")).toMatchObject({ state: "ok", params: { main: "it", languages: ["de", "en"] } });
    expect(await itemIn(de.id, "widget_languages")).toMatchObject({ state: "ok" });
    // Per assistant too.
    const all = (await admin("GET", `/readiness?assistantId=${a.id}`)).items;
    expect(all.map((w: { items: ReadinessItem[] }) => w.items.find((i) => i.id === "assistant_languages")!.state)).toEqual(["ok", "ok"]);
  });

  it("judges each language's AI notice and privacy address, and keeps confirmations without them", async () => {
    const a = await admin("POST", "/assistants", { name: "Ufficio", disclaimer: "Risposte generate dall'intelligenza artificiale.", mainLanguage: "it" }, 201);
    const w = (await admin("POST", "/widgets", { assistantId: a.id, name: "Portale", allowedOrigins: [ORIGIN], defaultLocale: "it" }, 201)).widget;
    await admin("PATCH", `/widgets/${w.id}`, { theme: { privacyUrl: "https://www.comune.example/privacy" } });
    const open = (await itemIn(w.id, "privacy_review"))!;
    await admin("POST", `/widgets/${w.id}/readiness/confirm`, { check: "privacy_review", fingerprint: open.fingerprint, revision: open.revision });
    // Texts in another language without a privacy address of their own: the review holds.
    await admin("PATCH", `/widgets/${w.id}`, { texts: { en: { subtitle: "Town hall" } } });
    expect((await itemIn(w.id, "privacy_review"))!.state).toBe("confirmed");
    // Addresses the chat never shows (a version in the widget's own language, one without an interface): it holds too.
    await admin("PATCH", `/widgets/${w.id}`, {
      texts: { it: { subtitle: "Comune", privacyUrl: "https://www.comune.example/privacy-it-versione" }, ru: { subtitle: "Мэрия", privacyUrl: "https://www.comune.example/ru/privacy" } },
    });
    expect((await itemIn(w.id, "privacy_review"))!.state).toBe("confirmed");
    // An English privacy notice of its own: reviewed again.
    await admin("PATCH", `/widgets/${w.id}`, { texts: { en: { subtitle: "Town hall", privacyUrl: "https://www.comune.example/en/privacy" } } });
    expect(await itemIn(w.id, "privacy_review")).toMatchObject({ state: "todo", confirmation: { outdated: true } });

    // An English notice that does not name AI: English visitors are not told.
    expect((await itemIn(w.id, "ai_disclosure"))!.state).toBe("ok");
    await admin("PATCH", `/assistants/${a.id}`, { texts: { en: { greeting: "Hi!", disclaimer: "Answers may be wrong." } } });
    expect(await itemIn(w.id, "ai_disclosure")).toMatchObject({ state: "todo", reason: "version_text", params: { versions: [{ language: "en", text: "Answers may be wrong." }] } });
    // A German widget of this Italian assistant shows its German notice as the main one (the Italian one names AI).
    const de = (await admin("POST", "/widgets", { assistantId: a.id, name: "Seite", allowedOrigins: [ORIGIN], defaultLocale: "de" }, 201)).widget;
    await admin("PATCH", `/assistants/${a.id}`, { texts: { de: { greeting: "Hallo!", disclaimer: "Antworten können falsch sein." } } });
    expect(await itemIn(de.id, "ai_disclosure")).toMatchObject({ state: "todo", reason: "custom_text", params: { text: "Antworten können falsch sein." } });
    expect((await itemIn(de.id, "ai_disclosure"))!.params.versions).toBeUndefined();

    // The console reads the texts that translate themselves from the server.
    const { selfTranslating } = await admin("GET", "/defaults");
    expect(selfTranslating).toEqual({ refusal: selfTranslatingTexts("guardrailRefusal"), handoff: selfTranslatingTexts("handoff") });
    expect(selfTranslating.handoff).toContain(DEFAULT_HANDOFF_MESSAGE);
  });
});
