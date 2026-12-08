/**
 * Visitor texts per language and the installation's default language (1.0.43, plan row 43): the rules of the
 * public config, the texts the server picks itself, the last fallback, the language files, and the admin API.
 * The API part needs TEST_DATABASE_URL (the schema is dropped and recreated); it is skipped otherwise.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { DEFAULT_SUPPORT_MESSAGE, MAX_TEXT_LANGUAGES, PRIVACY_ACK_TEXTS } from "@embed-assistant/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { rowAtVersion } from "../src/assistants/versions.js";
import { generateAdminKey } from "../src/auth/adminKey.js";
import { readSeedOptions } from "../src/cli/seedSetup.js";
import { loadConfig } from "../src/config.js";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createConversation, createTenant, insertAdminKey, updateWidget, type AssistantRow } from "../src/db/store.js";
import { createApp } from "../src/http/app.js";
import type { Services } from "../src/http/env.js";
import { LANGUAGE_FILES } from "../src/i18n/languages/index.js";
import { answerLanguage, defaultLanguage, LANGUAGES, messages, ownVersion, setDefaultLanguage, visitorLanguage } from "../src/i18n/messages.js";
import { publicTexts, type MainAssistantTexts } from "../src/i18n/versions.js";
import { createLogger } from "../src/lib/log.js";
import { ackNotice, ackText, languagePrivacyUrls, privacyAckOf } from "../src/lib/privacyAck.js";
import { ModelRegistry } from "../src/models/registry.js";
import { lostRunMessage } from "../src/runs/executor.js";
import { verdict } from "../src/runs/guardrails.js";
import { createServices } from "../src/services.js";

const DB = process.env.TEST_DATABASE_URL;
const SITE = "https://www.example.org";

const main: MainAssistantTexts = {
  name: "Sportello",
  greeting: "Buongiorno, come posso aiutarti?",
  suggestions: ["Come pago la TARI?"],
  placeholder: "Scrivi una domanda",
  disclaimer: "Risposte generate automaticamente.",
  handoffLabel: "Parla con un operatore",
};
const english = { name: "Front desk", greeting: "Good morning, how can I help?", suggestions: ["How do I pay the waste tax?"], handoffLabel: "Talk to a person" };

describe("the public config's texts per language", () => {
  const texts = (o: { mainLanguage?: string | null; assistant?: Record<string, object>; widget?: Record<string, object>; locale?: string | null; fallback?: "en" | "it" }) =>
    publicTexts({
      assistant: { main, texts: o.assistant ?? {}, mainLanguage: o.mainLanguage ?? null },
      widget: { defaultLocale: o.locale === undefined ? "it" : o.locale, texts: o.widget ?? {} },
      defaultLanguage: o.fallback ?? "en",
    });

  it("without versions: the main texts as before, one language, and no other", () => {
    expect(texts({})).toEqual({ mainLocale: "it", assistant: main, texts: {}, languages: { it: { name: "Italiano", quotesNotice: expect.any(String) } } });
    // The widget's language as its language alone; "auto" is the installation's default.
    expect(texts({ locale: "pt-BR" }).mainLocale).toBe("pt");
    expect(texts({ locale: null, fallback: "it" }).mainLocale).toBe("it");
    expect(texts({ locale: null }).mainLocale).toBe("en");
  });

  it("merges the assistant's and the widget's versions, leaving out the widget's own language", () => {
    const t = texts({
      assistant: { en: english, de: { greeting: "Guten Tag!" } },
      widget: { en: { subtitle: "Municipality of Example", links: [{ label: "Contacts", url: "https://www.example.org/contacts", description: null }] }, it: { subtitle: "Ignored" }, fr: { intro: "Bonjour." } },
    });
    expect(t.assistant).toEqual(main);
    expect(t.texts).toEqual({
      de: { greeting: "Guten Tag!" },
      en: { ...english, subtitle: "Municipality of Example", links: [{ label: "Contacts", url: "https://www.example.org/contacts", description: null }] },
      fr: { intro: "Bonjour." },
    });
    expect(Object.keys(t.languages)).toEqual(["it", "de", "en", "fr"]);
    expect(t.languages.en).toEqual({ name: "English", quotesNotice: expect.any(String) });
  });

  it("serves an assistant written in another language than the widget: its version as main, its main texts under their language", () => {
    const t = texts({ mainLanguage: "it", locale: "en", assistant: { en: english } });
    expect(t.mainLocale).toBe("en");
    expect(t.assistant).toEqual({ ...main, ...english });
    expect(t.texts).toEqual({ it: main });
    expect(t.languages).toEqual({ en: { name: "English", quotesNotice: expect.any(String) }, it: { name: "Italiano", quotesNotice: expect.any(String) } });
    // No version in the widget's language: the main texts field by field, but no suggestions in another language.
    const bare = texts({ mainLanguage: "it", locale: "en" });
    expect(bare.assistant).toEqual({ ...main, suggestions: [] });
    expect(bare.texts.it?.suggestions).toEqual(main.suggestions);
    // The assistant's version in its own main language is not used.
    expect(texts({ mainLanguage: "it", assistant: { it: { greeting: "Unused" } } }).texts).toEqual({});
  });

  it("sends only languages the widget ships, and only versions that show something", () => {
    const t = texts({ assistant: { ru: { greeting: "Здравствуйте" }, pt: { refusalMessage: "Desculpe." }, es: { suggestions: [] } } });
    expect(t.texts).toEqual({});
    expect(t.languages).toEqual({ it: { name: "Italiano", quotesNotice: expect.any(String) } });
  });

  it("names a widget language the server has no file for by the runtime's name", () => {
    expect(texts({ locale: "ru" }).languages).toEqual({ ru: { name: "Русский", quotesNotice: expect.any(String) } });
  });
});

describe("texts the server picks for the visitor", () => {
  const assistant = {
    handoff: { message: "Un operatore ti risponderà.", messages: { pt: "Um atendente vai responder." } },
    texts: { pt: { refusalMessage: " Desculpe, não posso ajudar. ", supportMessage: "Procure ajuda.", teamName: "Equipe da prefeitura" }, en: { refusalMessage: "  " } },
    main_language: null as string | null,
  };

  it("takes the version in the language the visitor writes in, else none", () => {
    const pt = visitorLanguage(["Quero falar com uma pessoa, por favor"], "it");
    expect(ownVersion(assistant, "refusalMessage", pt)).toBe("Desculpe, não posso ajudar.");
    expect(ownVersion(assistant, "teamName", pt)).toBe("Equipe da prefeitura");
    expect(ownVersion(assistant, "handoff", pt)).toBe("Um atendente vai responder.");
    expect(ownVersion(assistant, "refusalMessage", { found: "pt-BR" })).toBe("Desculpe, não posso ajudar.");
    // Blank, missing, unknown or nothing found: the main text.
    for (const found of ["en", "de", null, "constructor"]) expect(ownVersion(assistant, "refusalMessage", { found }), String(found)).toBeNull();
  });

  it("uses the main text when the visitor writes in the language the main texts are in", () => {
    expect(ownVersion({ ...assistant, main_language: "pt" }, "refusalMessage", { found: "pt" })).toBeNull();
    expect(ownVersion({ ...assistant, main_language: "pt" }, "handoff", { found: "pt" })).toBeNull();
  });

  it("refuses with the version, the support message included", () => {
    const g = { refusalMessage: "Mi dispiace.", supportMessage: DEFAULT_SUPPORT_MESSAGE } as Parameters<typeof verdict>[0];
    const own = { assistant, visitor: { found: "pt" } };
    expect(verdict(g, { kind: "term", detail: "x" }, "pt", own).message).toBe("Desculpe, não posso ajudar.");
    expect(verdict(g, { kind: "harmful", detail: "self_harm" }, "pt", own).message).toBe("Procure ajuda.");
    // Without a version: as before (the admin's text as written, a built-in one in the run's language).
    expect(verdict(g, { kind: "term", detail: "x" }, "de", { assistant, visitor: { found: "de" } }).message).toBe("Mi dispiace.");
    expect(verdict(g, { kind: "harmful", detail: "self_harm" }, "de").message).toBe(messages("de").guardrailSupport);
  });
});

describe("the privacy acknowledgement with a notice per language", () => {
  const NOTICE = "https://www.example.org/privacy";
  const widget = (texts: Record<string, object>, locale: string | null = "it") =>
    ({ id: "wgt_1", default_locale: locale, theme: { privacyUrl: NOTICE, privacyAck: { enabled: true, texts: {}, reaskDays: null } }, texts }) as unknown as Parameters<typeof privacyAckOf>[0];

  it("links the version's address for its language, and asks again when one changes", () => {
    const plain = privacyAckOf(widget({}))!;
    // Without addresses per language the version is computed as without them: nobody is asked again by the upgrade.
    const before = createHash("sha256")
      .update(JSON.stringify([NOTICE, [], Object.keys(PRIVACY_ACK_TEXTS).sort().map((k) => [k, PRIVACY_ACK_TEXTS[k]])]))
      .digest("base64url")
      .slice(0, 16);
    expect(plain.version).toBe(before);
    expect(privacyAckOf(widget({ en: { subtitle: "Help" }, de: { privacyUrl: NOTICE } }))!.version).toBe(before);
    const english = privacyAckOf(widget({ en: { privacyUrl: `${NOTICE}-en` } }))!;
    expect(english.version).not.toBe(before);
    expect(privacyAckOf(widget({ en: { privacyUrl: `${NOTICE}-en-2` } }))!.version).not.toBe(english.version);
    expect(ackNotice(english, "en-GB", "it")).toMatchObject({ url: `${NOTICE}-en`, links: [{ url: `${NOTICE}-en` }] });
    expect(ackNotice(english, "it", "it")).toMatchObject({ url: NOTICE, links: [{ url: NOTICE }] });
  });

  it("counts only the addresses of languages the chat offers, as the public config", () => {
    const plain = privacyAckOf(widget({}))!;
    // A version in the widget's own language (its main texts are in it) and one without an interface: never shown.
    const unused = { it: { subtitle: "Comune", privacyUrl: `${NOTICE}-it` }, ru: { subtitle: "Мэрия", privacyUrl: `${NOTICE}-ru` } };
    const ack = privacyAckOf(widget(unused))!;
    expect([ack.urls, ack.version]).toEqual([{}, plain.version]);
    expect(ackNotice(ack, "it-IT", "it").url).toBe(NOTICE);
    expect(ackNotice(ack, "ru", "it").url).toBe(NOTICE);
    // The same widget in English offers the Italian version, with its address.
    const english = privacyAckOf(widget(unused, "en-GB"))!;
    expect(english.urls).toEqual({ it: `${NOTICE}-it` });
    expect(english.version).not.toBe(plain.version);
    expect(ackNotice(english, "it-IT", "en").url).toBe(`${NOTICE}-it`);
    // Without a language of its own, the widget's is the installation's (English in the tests).
    expect(privacyAckOf(widget(unused, null))!.urls).toEqual({ it: `${NOTICE}-it` });
    expect(privacyAckOf(widget({ en: { privacyUrl: `${NOTICE}-en` } }, null))!.urls).toEqual({});
    // `pt-BR` is a Portuguese widget: its `pt` version holds its main texts.
    expect(languagePrivacyUrls(widget({ ...unused, pt: { privacyUrl: `${NOTICE}-pt` } }, "pt-BR"))).toEqual({ it: `${NOTICE}-it` });
  });
});

describe("the installation's default language", () => {
  afterEach(() => setDefaultLanguage("en"));

  it("is the last fallback of the server's texts instead of English", () => {
    expect(defaultLanguage()).toBe("en");
    expect(answerLanguage("password reset")).toBe("en");
    setDefaultLanguage("it");
    expect(messages("xx").refusal).toBe(messages("it").refusal);
    expect(messages(null).extractiveNothing).toBe(LANGUAGE_FILES.it.messages.extractiveNothing);
    expect(answerLanguage("password reset")).toBe("it");
    expect(answerLanguage("password reset", "ru-RU")).toBe("it");
    expect(visitorLanguage([]).language).toBe("it");
    expect(lostRunMessage(null, null, null)).toBe(LANGUAGE_FILES.it.messages.failed.executor_lost);
    // A locale the server has texts for still comes first, and so does the question's own language.
    expect(answerLanguage("password reset", "de-DE")).toBe("de");
    expect(answerLanguage("How do I change my password?")).toBe("en");
    // The privacy acknowledgement of a widget without a language.
    expect(ackText({ texts: {} }, "ru", null)).toBe("Ho letto l'[informativa privacy]");
  });

  it("stops the start with one line naming the variable and the accepted values", () => {
    const base = { SECRET_KEY: "x".repeat(32) };
    expect(loadConfig(base).DEFAULT_LANGUAGE).toBe("en");
    expect(loadConfig({ ...base, DEFAULT_LANGUAGE: "it" }).DEFAULT_LANGUAGE).toBe("it");
    for (const wrong of ["xx", "it-IT", "Italian", "IT"]) {
      expect(() => loadConfig({ ...base, DEFAULT_LANGUAGE: wrong }), wrong).toThrow(/^Invalid configuration:\n {2}DEFAULT_LANGUAGE: must be one of en, it, zh, es, fr, de, ja, pt$/);
    }
  });
});

describe("the server's language files", () => {
  it("are the eight the widget speaks, Japanese and Portuguese included, each complete", () => {
    expect(LANGUAGES).toEqual(["en", "it", "zh", "es", "fr", "de", "ja", "pt"]);
    const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Object.values(v as object).flatMap(strings));
    for (const l of LANGUAGES) {
      const f = LANGUAGE_FILES[l];
      for (const s of strings(f)) expect(s.trim(), l).not.toBe("");
      expect(f.seed.suggestions.length, l).toBeGreaterThan(0);
      // The same keys as the English file.
      expect(Object.keys(f.messages).sort(), l).toEqual(Object.keys(LANGUAGE_FILES.en.messages).sort());
    }
    expect(messages("ja").teamName).toBe("サポート担当");
    expect(messages("pt-BR").handoff).toMatch(/atendente/);
  });

  it("fail the build when a text is missing (a scratch copy with one key deleted)", () => {
    const here = fileURLToPath(new URL("../src/i18n/languages/", import.meta.url));
    const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
    const dir = mkdtempSync(join(tmpdir(), "ea-lang-"));
    try {
      for (const f of ["types.ts", "ja.ts"]) copyFileSync(join(here, f), join(dir, f));
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: "nodenext", moduleResolution: "nodenext", types: [] }, include: ["*.ts"] }));
      const check = () => spawnSync(process.execPath, [tsc, "-p", dir], { encoding: "utf8" });
      expect(check().status, check().stdout).toBe(0);
      const file = join(dir, "ja.ts");
      const text = readFileSync(file, "utf8");
      writeFileSync(file, text.replace(/^ {4}draftFailed:.*\n/m, ""));
      expect(readFileSync(file, "utf8")).not.toContain("draftFailed");
      const broken = check();
      expect(broken.status).not.toBe(0);
      expect(broken.stdout).toMatch(/draftFailed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("seed language", () => {
  it("takes --lang, else DEFAULT_LANGUAGE, for the texts and the widget; a text given still wins", () => {
    expect(readSeedOptions(["--lang", "it"], {})).toMatchObject({ language: "it", texts: LANGUAGE_FILES.it.seed });
    expect(readSeedOptions([], {}, "it")).toMatchObject({ language: "it", texts: LANGUAGE_FILES.it.seed });
    expect(readSeedOptions(["--lang", "de"], {}, "it")).toMatchObject({ language: "de", texts: LANGUAGE_FILES.de.seed });
    expect(readSeedOptions(["--lang", "it", "--greeting", "Salve!"], { SEED_ASSISTANT_NAME: "Comune" }, "en").texts).toMatchObject({
      assistantName: "Comune",
      greeting: "Salve!",
      suggestions: LANGUAGE_FILES.it.seed.suggestions,
    });
    // Not LANG, which the operating system sets.
    expect(readSeedOptions([], { LANG: "it_IT.UTF-8" }).language).toBe("en");
    expect(() => readSeedOptions(["--lang", "xx"], {})).toThrow(/--lang must be one of en, it, zh, es, fr, de, ja, pt/);
  });
});

describe("version history rows", () => {
  it("evaluates a saved version with its texts and main language", () => {
    const row = { id: "ast_1", texts: {}, main_language: null } as unknown as AssistantRow;
    const config = { texts: { en: { greeting: "Hi" } }, mainLanguage: "it" } as unknown as Parameters<typeof rowAtVersion>[1];
    expect(rowAtVersion(row, config, 3)).toMatchObject({ texts: { en: { greeting: "Hi" } }, main_language: "it", version: 3 });
  });
});

describe.skipIf(!DB)("texts per language in the admin API and the public config (postgres)", () => {
  let sql: Sql;
  let s: Services;
  let app: ReturnType<typeof createApp>;
  let key = "";

  const req = (method: string, path: string, body?: unknown, admin = true) =>
    app.request(path, {
      method,
      headers: { origin: SITE, ...(admin ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const json = async (r: Promise<Response>, status: number) => {
    const res = await r;
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return text ? JSON.parse(text) : null;
  };
  const admin = (method: string, path: string, body?: unknown, status = 200) => json(req(method, `/v1/admin${path}`, body), status);
  const config = (widgetId: string) => json(req("GET", `/v1/widgets/${widgetId}/config`, undefined, false), 200);
  const widget = async (assistantId: string, extra: Record<string, unknown> = {}) =>
    (await admin("POST", "/widgets", { assistantId, name: "Site", allowedOrigins: [SITE], ...extra }, 201)).widget;

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    const cfg = loadConfig({ SECRET_KEY: "test-secret-key-0123456789abcdefghijkl", DATABASE_URL: DB, LOG_LEVEL: "silent", SERVE_WIDGET: "false", SERVE_CONSOLE: "false" });
    const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { standard: ["extractive"] } });
    // A language model answers: the config sends every typed suggestion (only quotes would send those ready for quotes).
    models.register({ id: "writer", provider: "test", model: "writer", available: () => true, async *stream() { yield { type: "text" as const, text: "ok" }; } }, ["standard"]);
    s = createServices(cfg, { sql, log: createLogger("silent"), models });
    app = createApp(s);
    const tenantId = await createTenant(sql, "Org");
    const k = generateAdminKey();
    await insertAdminKey(sql, tenantId, "test", k.hash, k.prefix);
    key = k.key;
  });

  afterAll(async () => {
    if (!sql) return;
    // Closed also when the set-up failed before the services were made.
    try {
      await s?.executor.shutdown(1000);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("keeps, replaces and drops versions on POST and PATCH, assistants and widgets alike", async () => {
    const plain = await admin("POST", "/assistants", { name: "Plain" }, 201);
    expect(plain).toMatchObject({ texts: {}, mainLanguage: null });
    const a = await admin("POST", "/assistants", { name: "Comune", mainLanguage: "it", texts: { en: { greeting: "  Hello!  ", suggestions: ["Opening hours?"] }, de: {} } }, 201);
    // Trimmed, and an empty version dropped.
    expect(a).toMatchObject({ mainLanguage: "it", texts: { en: { greeting: "Hello!", suggestions: ["Opening hours?"] } } });
    expect(Object.keys(a.texts)).toEqual(["en"]);
    // Omitted: unchanged, mainLanguage included.
    expect(await admin("PATCH", `/assistants/${a.id}`, { greeting: "Buongiorno" })).toMatchObject({ mainLanguage: "it", texts: { en: { greeting: "Hello!" } } });
    // Sent: replaces the map as a whole; {} removes every version; null names no language.
    expect((await admin("PATCH", `/assistants/${a.id}`, { texts: { fr: { name: "Mairie" } } })).texts).toEqual({ fr: { name: "Mairie" } });
    expect(await admin("PATCH", `/assistants/${a.id}`, { texts: {}, mainLanguage: null })).toMatchObject({ texts: {}, mainLanguage: null });

    const w = await widget(plain.id, { texts: { en: { subtitle: "Help", links: [{ label: "Contacts", url: "https://www.example.org/contacts" }] } } });
    expect(w.texts).toEqual({ en: { subtitle: "Help", links: [{ label: "Contacts", url: "https://www.example.org/contacts", description: null }] } });
    expect((await admin("PATCH", `/widgets/${w.id}`, { name: "Renamed" })).texts.en.subtitle).toBe("Help");
    expect((await admin("PATCH", `/widgets/${w.id}`, { texts: { de: { teaser: "Fragen?" } } })).texts).toEqual({ de: { teaser: "Fragen?" } });
    expect((await admin("GET", "/widgets")).find((x: { id: string }) => x.id === w.id).texts).toEqual({ de: { teaser: "Fragen?" } });
  });

  it("refuses a region, a wrong code, more than 30 languages and a too long field, saying where", async () => {
    const a = await admin("POST", "/assistants", { name: "Limits" }, 201);
    const region = await admin("PATCH", `/assistants/${a.id}`, { texts: { "pt-BR": { greeting: "Olá" } } }, 400);
    expect(region.error.details[0]).toMatchObject({ path: "texts.pt-BR", reason: "language_code" });
    for (const code of ["IT", "italian", "e", ""]) {
      expect((await admin("PATCH", `/assistants/${a.id}`, { texts: { [code]: { greeting: "x" } } }, 400)).error.details[0].reason, code).toBe("language_code");
    }
    expect((await admin("PATCH", `/assistants/${a.id}`, { mainLanguage: "it-IT" }, 400)).error.details[0]).toMatchObject({ path: "mainLanguage", reason: "language_code" });
    const codes = Array.from({ length: MAX_TEXT_LANGUAGES + 1 }, (_, i) => `a${String.fromCharCode(97 + (i % 26))}${i < 26 ? "" : "x"}`);
    const many = (n: number) => Object.fromEntries(codes.slice(0, n).map((c) => [c, { greeting: "x" }]));
    expect((await admin("PATCH", `/assistants/${a.id}`, { texts: many(31) }, 400)).error.details[0]).toMatchObject({ path: "texts", reason: "languages_max" });
    expect(Object.keys((await admin("PATCH", `/assistants/${a.id}`, { texts: many(30) })).texts)).toHaveLength(30);
    const long = await admin("PATCH", `/assistants/${a.id}`, { texts: { en: { greeting: "x".repeat(501) } } }, 400);
    expect(long.error.details[0]).toMatchObject({ path: "texts.en.greeting", code: "too_big" });
    const blank = await admin("PATCH", `/assistants/${a.id}`, { texts: { en: { suggestions: ["ok", " "] } } }, 400);
    expect(blank.error.details[0].path).toBe("texts.en.suggestions.1");
    const w = await widget(a.id);
    const url = await admin("PATCH", `/widgets/${w.id}`, { texts: { en: { noticeUrl: "javascript:alert(1)" } } }, 400);
    expect(url.error.details[0]).toMatchObject({ path: "texts.en.noticeUrl", reason: "web_url" });
    expect((await admin("PATCH", `/widgets/${w.id}`, { texts: { "en-GB": { intro: "x" } } }, 400)).error.details[0]).toMatchObject({ path: "texts.en-GB", reason: "language_code" });
  });

  it("stores and restores versions in the history; a version saved before them still reads and restores", async () => {
    const a = await admin("POST", "/assistants", { name: "History", texts: { en: { greeting: "Hello" } }, mainLanguage: "it" }, 201);
    await admin("PATCH", `/assistants/${a.id}`, { texts: { en: { greeting: "Hi there" } } });
    await admin("PATCH", `/assistants/${a.id}`, { mainLanguage: "de" });
    const list = await admin("GET", `/assistants/${a.id}/versions`);
    expect(list.items.map((v: { changes: string[] }) => v.changes)).toEqual([["mainLanguage"], ["texts"], []]);
    expect((await admin("GET", `/assistants/${a.id}/versions/1`)).config).toMatchObject({ texts: { en: { greeting: "Hello" } }, mainLanguage: "it" });
    expect(await admin("POST", `/assistants/${a.id}/versions/1/restore`, {})).toMatchObject({ texts: { en: { greeting: "Hello" } }, mainLanguage: "it" });
    // As saved by a release without the fields: no versions, no main language; not counted as a change.
    await sql`UPDATE assistant_versions SET config = config - 'texts' - 'mainLanguage' WHERE assistant_id = ${a.id} AND version = 1`;
    expect((await admin("GET", `/assistants/${a.id}/versions/1`)).config).toMatchObject({ texts: {}, mainLanguage: null });
    expect(await admin("POST", `/assistants/${a.id}/versions/1/restore`, {})).toMatchObject({ texts: {}, mainLanguage: null });
    // Read with today's defaults: the main language named in version 2 is a change from none.
    expect((await admin("GET", `/assistants/${a.id}/versions`)).items.find((v: { version: number }) => v.version === 2).changes).toEqual(["mainLanguage", "texts"]);
  });

  it("leaves out a stored language it cannot read, keeps the others, and does not overwrite it on an unrelated save", async () => {
    const a = await admin("POST", "/assistants", { name: "Broken" }, 201);
    const stored = { "pt-BR": { greeting: "Olá" }, de: { greeting: 5 }, en: { greeting: "Hello" } };
    await sql`UPDATE assistants SET texts = ${sql.json(stored)}, main_language = 'Italian' WHERE id = ${a.id}`;
    expect(await admin("GET", `/assistants/${a.id}`)).toMatchObject({ texts: { en: { greeting: "Hello" } }, mainLanguage: null });
    expect(Object.keys((await admin("GET", `/assistants/${a.id}`)).texts)).toEqual(["en"]);
    expect((await config((await widget(a.id, { defaultLocale: "it" })).id)).texts).toEqual({ en: { greeting: "Hello" } });
    await admin("PATCH", `/assistants/${a.id}`, { greeting: "Buongiorno" });
    expect((await sql`SELECT texts FROM assistants WHERE id = ${a.id}`)[0]!.texts).toEqual(stored);
    // Not an object: none, and still kept as stored.
    await sql`UPDATE assistants SET texts = '"garbage"'::jsonb WHERE id = ${a.id}`;
    expect((await admin("GET", `/assistants/${a.id}`)).texts).toEqual({});
    // Sent: replaced.
    expect((await admin("PATCH", `/assistants/${a.id}`, { texts: { fr: { greeting: "Bonjour" } } })).texts).toEqual({ fr: { greeting: "Bonjour" } });
  });

  it("keeps a widget's texts saved while another save of it waits, which sends none (two saves at once)", async () => {
    const a = await admin("POST", "/assistants", { name: "Overlap" }, 201);
    const w = await widget(a.id, { texts: { en: { subtitle: "Help" } } });
    const [{ tenant_id: tenantId }] = await sql<{ tenant_id: string }[]>`SELECT tenant_id FROM widgets WHERE id = ${w.id}`;
    // The first save changes the texts and holds its transaction open until the second one waits for the widget.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let saved!: () => void;
    const saving = new Promise<void>((r) => (saved = r));
    const first = sql.begin(async (tx) => {
      await updateWidget(tx, tenantId, w.id, { texts: { en: { subtitle: "Help desk" } } });
      saved();
      await released;
    });
    let second!: Promise<{ name: string; texts: unknown }>;
    try {
      await Promise.race([saving, first]);
      // The second, from another tab or client, renames it and sends no texts.
      second = admin("PATCH", `/widgets/${w.id}`, { name: "Renamed" });
      for (let i = 0; ; i++) {
        const [r] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (r!.n >= 1) break;
        if (i > 300) throw new Error("the second save does not wait for the widget");
        await new Promise((ok) => setTimeout(ok, 10));
      }
    } finally {
      // Also when the wait failed: the first save ends, and both are over before the test is.
      release();
      await Promise.allSettled([first, second]);
    }
    await first;
    expect(await second).toMatchObject({ name: "Renamed", texts: { en: { subtitle: "Help desk" } } });
    expect((await admin("GET", `/widgets/${w.id}`)).texts).toEqual({ en: { subtitle: "Help desk" } });
  });

  it("keeps the texts of a save sent together with renames of the same widget, in any order", async () => {
    const a = await admin("POST", "/assistants", { name: "Burst" }, 201);
    const w = await widget(a.id, { texts: { en: { subtitle: "Help" } } });
    for (let round = 0; round < 10; round++) {
      const texts = { en: { subtitle: `Help ${round}` } };
      // Seven saves at once, one of them with texts, at another place each round; the others rename it and send none.
      const saves = Array.from({ length: 7 }, (_, i) =>
        admin("PATCH", `/widgets/${w.id}`, i === round % 7 ? { texts } : { name: `Site ${round}.${i}` }),
      );
      await Promise.all(saves);
      expect((await admin("GET", `/widgets/${w.id}`)).texts, `round ${round}`).toEqual(texts);
    }
  });

  it("lets a new conversation of a widget start while a save of the widget waits to end", async () => {
    const a = await admin("POST", "/assistants", { name: "Busy" }, 201);
    const w = await widget(a.id);
    const [{ tenant_id: tenantId }] = await sql<{ tenant_id: string }[]>`SELECT tenant_id FROM widgets WHERE id = ${w.id}`;
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let saved!: () => void;
    const saving = new Promise<void>((r) => (saved = r));
    const save = sql.begin(async (tx) => {
      await updateWidget(tx, tenantId, w.id, { name: "Saving" });
      saved();
      await released;
    });
    let started: Promise<unknown> | undefined;
    try {
      await Promise.race([saving, save]);
      // A visitor's first question meanwhile: the conversation refers to the widget, which the save holds.
      started = createConversation(sql, { tenantId, widgetId: w.id, assistantId: a.id, subjectId: "visitor-busy", subjectKind: "anonymous" }, null);
      const waited = await Promise.race([started.then(() => false), new Promise<boolean>((ok) => setTimeout(() => ok(true), 2000))]);
      expect(waited, "the new conversation waits for the save to end").toBe(false);
    } finally {
      // Also when it waited: the save ends, and both are over before the test is.
      release();
      await Promise.allSettled([save, started]);
    }
    await save;
  });

  it("saves a regional widget language as its language, and reads an old one the same way", async () => {
    const a = await admin("POST", "/assistants", { name: "Regional" }, 201);
    const w = await widget(a.id, { defaultLocale: "pt-BR" });
    expect(w.defaultLocale).toBe("pt");
    expect((await sql`SELECT default_locale FROM widgets WHERE id = ${w.id}`)[0]!.default_locale).toBe("pt");
    expect((await admin("PATCH", `/widgets/${w.id}`, { defaultLocale: "zh_Hans_CN" })).defaultLocale).toBe("zh");
    await sql`UPDATE widgets SET default_locale = 'pt-BR' WHERE id = ${w.id}`;
    s.widgets?.invalidate?.(w.id);
    expect((await admin("GET", `/widgets/${w.id}`)).defaultLocale).toBe("pt");
    const c = await config(w.id);
    expect(c).toMatchObject({ defaultLocale: "pt", mainLocale: "pt" });
  });

  it("merges the assistant's and the widget's versions in the public config, without the widget's own language", async () => {
    const a = await admin("POST", "/assistants", { name: "Sportello", greeting: "Buongiorno!", suggestions: ["Orari?"], texts: { en: { name: "Front desk", greeting: "Good morning!", suggestions: ["Opening hours?"] }, ru: { greeting: "Здравствуйте" } } }, 201);
    const w = await widget(a.id, { defaultLocale: "it", theme: { subtitle: "Comune" }, texts: { en: { subtitle: "Municipality" }, it: { subtitle: "Unused" } } });
    const c = await config(w.id);
    expect(c.assistant).toMatchObject({ name: "Sportello", greeting: "Buongiorno!", suggestions: ["Orari?"] });
    expect(c.mainLocale).toBe("it");
    // Russian: kept in the admin API, not sent (the widget has no Russian interface).
    expect(c.texts).toEqual({ en: { name: "Front desk", greeting: "Good morning!", suggestions: ["Opening hours?"], suggestionsQuotesReady: [false], subtitle: "Municipality" } });
    expect(c.languages).toEqual({ it: { name: "Italiano", quotesNotice: expect.any(String) }, en: { name: "English", quotesNotice: expect.any(String) } });
    expect((await admin("GET", `/assistants/${a.id}`)).texts.ru).toEqual({ greeting: "Здравствуйте" });
    // Without versions: one language, as before.
    const plain = await config((await widget((await admin("POST", "/assistants", { name: "Plain" }, 201)).id)).id);
    expect(plain).toMatchObject({ defaultLocale: null, mainLocale: "en", texts: {}, languages: { en: { name: "English", quotesNotice: expect.any(String) } } });
  });

  it("shows an Italian assistant with an English version on an English widget in English, and its Italian texts under Italiano", async () => {
    const a = await admin("POST", "/assistants", {
      name: "Sportello", greeting: "Buongiorno!", suggestions: ["Orari?"], mainLanguage: "it",
      handoff: { enabled: true, message: "Un operatore risponderà.", url: null, label: "Parla con noi" },
      texts: { en: { name: "Front desk", greeting: "Good morning!", suggestions: ["Opening hours?"], handoffLabel: "Talk to us" } },
    }, 201);
    const c = await config((await widget(a.id, { defaultLocale: "en" })).id);
    expect(c.mainLocale).toBe("en");
    expect(c.assistant).toMatchObject({ name: "Front desk", greeting: "Good morning!", suggestions: ["Opening hours?"] });
    expect(c.handoff.label).toBe("Talk to us");
    expect(c.texts).toEqual({ it: { name: "Sportello", greeting: "Buongiorno!", suggestions: ["Orari?"], suggestionsQuotesReady: [false], handoffLabel: "Parla con noi" } });
    expect(Object.keys(c.languages)).toEqual(["en", "it"]);
  });

  const REFUSAL = { it: "Mi dispiace, non posso aiutarti con questo.", pt: "Desculpe, não posso ajudar com isso." };
  const QUESTION = { it: "Posso pagare la tassa con bitcoin?", pt: "Não consigo pagar a taxa com bitcoin, o que devo fazer?" };
  /** An Italian assistant that blocks "bitcoin", with a Portuguese version of its refusal. */
  const refusing = () =>
    admin("POST", "/assistants", {
      name: "Sportello", mainLanguage: "it",
      guardrails: { blockedTerms: ["bitcoin"], refusalMessage: REFUSAL.it },
      texts: { pt: { refusalMessage: REFUSAL.pt } },
    }, 201);

  it("refuses a blocked term with the version in the visitor's language when answering once (the preview)", async () => {
    const a = await refusing();
    const ask = (question: string) => admin("POST", "/assistants/preview", { assistantId: a.id, question });
    expect(await ask(QUESTION.pt)).toMatchObject({ refused: true, guardrail: { kind: "term" }, answer: REFUSAL.pt });
    // In the main language: the main text.
    expect(await ask(QUESTION.it)).toMatchObject({ refused: true, answer: REFUSAL.it });
  });

  it("refuses a blocked term with the version in the visitor's language in a widget conversation", async () => {
    const a = await refusing();
    const w = await widget(a.id);
    const post = async (path: string, body: unknown, token?: string) =>
      app.request(path, { method: "POST", headers: { origin: SITE, "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    const token = (await json(post("/v1/sessions", { widgetId: w.id, anonymousId: "refusal-visitor-abcdefghijk" }), 201)).token as string;
    /** The answer to a question asked in a new conversation, once its run has ended. */
    const answer = async (content: string) => {
      const conv = (await json(post("/v1/conversations", {}, token), 201)).id as string;
      const runId = (await json(post(`/v1/conversations/${conv}/runs`, { content }, token), 202)).run.id as string;
      for (const end = Date.now() + 8000; Date.now() < end; await new Promise((ok) => setTimeout(ok, 30))) {
        const [r] = await sql<{ content: string }[]>`
          SELECT m.content FROM runs r JOIN messages m ON m.id = r.assistant_message_id WHERE r.id = ${runId} AND r.finished_at IS NOT NULL`;
        if (r) return r.content;
      }
      throw new Error("the run did not end");
    };
    expect(await answer(QUESTION.pt)).toBe(REFUSAL.pt);
    // In the main language: the main text.
    expect(await answer(QUESTION.it)).toBe(REFUSAL.it);
  });

  it("stays within a bound at the largest allowed versions", async () => {
    const url = (n: number) => `https://www.example.org/${"p".repeat(2048 - 26)}${String(n).padStart(2, "0")}`;
    const line = (n: number) => "x".repeat(n);
    const assistantVersion = {
      name: line(100), greeting: line(500), placeholder: line(120), disclaimer: line(300), suggestions: Array.from({ length: 6 }, () => line(120)),
      handoffLabel: line(60), teamName: line(80), refusalMessage: line(1000), supportMessage: line(1000),
    };
    const widgetVersion = {
      subtitle: line(80), intro: line(300), notice: line(200), noticeUrl: url(1), suggestionsTitle: line(60), linksTitle: line(60), launcherLabel: line(40),
      teaser: line(140), privacyUrl: url(2), signInMessage: line(200), signInUrl: url(3),
      links: Array.from({ length: 6 }, (_, i) => ({ label: line(60), url: url(10 + i), description: line(140) })),
    };
    // 30 languages each, the most allowed: only the seven the widget ships besides the main one travel.
    const codes = [...LANGUAGES, ...Array.from({ length: 22 }, (_, i) => `q${String.fromCharCode(97 + i)}`)];
    expect(codes).toHaveLength(30);
    const a = await admin("POST", "/assistants", { name: line(100), greeting: line(500), suggestions: Array.from({ length: 6 }, () => line(120)), placeholder: line(120), disclaimer: line(300), mainLanguage: "en", texts: Object.fromEntries(codes.map((c) => [c, assistantVersion])) }, 201);
    const w = await widget(a.id, { defaultLocale: "it", texts: Object.fromEntries(codes.map((c) => [c, widgetVersion])) });
    const res = await req("GET", `/v1/widgets/${w.id}/config`, undefined, false);
    const body = await res.text();
    expect(Object.keys(JSON.parse(body).texts)).toHaveLength(7);
    // About 25 KB a language at the limits (mostly web addresses): a field added later cannot grow it unseen.
    expect(body.length).toBeLessThan(200_000);
  });
});
