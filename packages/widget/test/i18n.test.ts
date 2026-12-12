// Languages of the widget (1.0.43): one file per interface language, the choice of language, the texts of each
// language from the public config, and the language files fetched by the chat UI. Runs without a DOM, as the
// language table must load in Node.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicWidgetConfig } from "@m-ai-a/protocol";
import { LOCALES, STRINGS } from "../src/i18n/index.js";
import { LAUNCHER_TEXTS, ships } from "../src/i18n/launcher.js";
import { LANGUAGE_FILE_WAIT_MS, StringsStore, stringsFrom } from "../src/i18n/load.js";
import { localized } from "../src/i18n/versions.js";
import { chooseLanguage, offeredLanguages, type LanguageConfig } from "../src/shared.js";

const EN = STRINGS.en as unknown as Record<string, string>;

describe("texts in every language", () => {
  const marks = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();

  it("every language has every text, with the same placeholders as English", () => {
    for (const lang of LOCALES) {
      const table = STRINGS[lang] as unknown as Record<string, string>;
      expect(Object.keys(table).sort(), lang).toEqual(Object.keys(EN).sort());
      for (const [k, v] of Object.entries(table)) {
        expect(typeof v === "string" && v.trim().length > 0, `${lang}.${k}`).toBe(true);
        expect(marks(v), `${lang}.${k}`).toBe(marks(EN[k]!));
      }
    }
  });

  it("the texts added in 1.0.42 and 1.0.43 are translated, not copied from English", () => {
    const keys = ["stillWriting", "waitingPrevious", "fileUnavailable", "imageUnavailable", "fileEmpty", "fileUnreadable", "storageFull", "filesUnavailable", "reconnecting", "textCut", "disclaimerDefault", "quotesOnly", "personUnread", "handoffReleased", "handoffMeanwhile", "handoffCancelled", "offerYes", "offerNo", "aiAssistant"] as const;
    for (const lang of LOCALES.filter((l) => l !== "en")) {
      for (const k of keys) expect(STRINGS[lang][k], `${lang}.${k}`).not.toBe(STRINGS.en[k]);
    }
    // "Idioma" is Spanish and Portuguese alike.
    expect(new Set(LOCALES.map((l) => STRINGS[l].language)).size).toBe(LOCALES.length - 1);
  });

  it("the AI tag is a short abbreviation in every language", () => {
    for (const lang of LOCALES) expect(STRINGS[lang].aiTag, lang).toMatch(/^\p{Lu}{2,3}$/u);
  });

  it("the loader's own texts exist for exactly the languages the widget ships", () => {
    expect(Object.keys(LAUNCHER_TEXTS).sort()).toEqual([...LOCALES].sort());
    for (const lang of LOCALES) expect(ships(lang)).toBe(true);
    for (const other of ["", "xx", "pt-BR", "constructor", "__proto__"]) expect(ships(other), other).toBe(false);
  });

  it("fail the build when a text is missing, or a language has no loader texts (a scratch copy with one deleted)", () => {
    const here = fileURLToPath(new URL("../src/i18n/", import.meta.url));
    const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
    const dir = mkdtempSync(join(tmpdir(), "ga-widget-lang-"));
    try {
      // The language files, the table and the loader's texts: no DOM, no other package.
      for (const f of readdirSync(here).filter((f) => f !== "load.ts" && f !== "versions.ts")) copyFileSync(join(here, f), join(dir, f));
      const options = { strict: true, noEmit: true, target: "es2022", lib: ["es2022"], module: "nodenext", moduleResolution: "nodenext", types: [] };
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: options, include: ["*.ts"] }));
      const check = () => spawnSync(process.execPath, [tsc, "-p", dir], { encoding: "utf8" });
      const clean = check();
      expect(clean.status, clean.stdout).toBe(0);

      const it = join(dir, "it.ts");
      const text = readFileSync(it, "utf8");
      writeFileSync(it, text.replace(/^ {2}language: .*\n/m, ""));
      expect(readFileSync(it, "utf8")).not.toContain("language:");
      const broken = check();
      expect(broken.status).not.toBe(0);
      expect(broken.stdout).toMatch(/language/);
      writeFileSync(it, text);

      const launcher = join(dir, "launcher.ts");
      writeFileSync(launcher, readFileSync(launcher, "utf8").replace(/^ {2}ja: .*\n/m, ""));
      const noLoaderText = check();
      expect(noLoaderText.status).not.toBe(0);
      expect(noLoaderText.stdout).toMatch(/ja/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("choice of language", () => {
  const choose = (locale: string | undefined, cfg: LanguageConfig | undefined, choice: string | null, page: string, browser: string[]) =>
    chooseLanguage(locale, cfg, choice, ships, page, browser);
  /** Main texts in Italian, an English version. */
  const versions: LanguageConfig = { defaultLocale: "it", mainLocale: "it", texts: { en: { greeting: "Hello" } } };

  it("without versions: data-locale, the widget's language, the page's, the browser's, then the main texts' language", () => {
    const one: LanguageConfig = { defaultLocale: "it", mainLocale: "it", texts: {} };
    expect(choose("fr-CA", one, null, "de", ["es"])).toBe("fr");
    expect(choose(undefined, one, null, "de", ["es"])).toBe("it");
    const auto: LanguageConfig = { defaultLocale: null, mainLocale: "pt", texts: {} };
    expect(choose(undefined, auto, null, "de-DE", ["es"])).toBe("de");
    expect(choose(undefined, auto, null, "", ["es-ES", "fr"])).toBe("es");
    // Only the browser's first language, as before; none the widget ships: the main texts' language, not English.
    expect(choose("ar", auto, null, "ko", ["ar", "fr"])).toBe("pt");
    // An older server (no mainLocale): English last, as before.
    expect(choose(undefined, { defaultLocale: null }, null, "ko", ["ar"])).toBe("en");
    expect(choose(undefined, undefined, null, "", ["ja-JP"])).toBe("ja");
    // A choice kept from when the widget had versions counts for nothing.
    expect(choose(undefined, one, "en", "de", ["es"])).toBe("it");
  });

  it("with versions: the visitor's choice, data-locale, the page, the browser's languages, then the main texts' language", () => {
    expect(choose("it", versions, "en", "it", ["it"])).toBe("en");
    expect(choose("en-GB", versions, null, "it", ["it"])).toBe("en");
    // The page now comes before the widget's own language.
    expect(choose(undefined, versions, null, "en", ["it"])).toBe("en");
    expect(choose(undefined, versions, null, "fr", ["de", "en-US"])).toBe("en");
    expect(choose("fr", versions, null, "de", ["es"])).toBe("it");
    expect(choose(undefined, versions, "EN", "it", [])).toBe("en");
  });

  it("a choice no longer offered is ignored", () => {
    expect(choose(undefined, versions, "fr", "it", ["en"])).toBe("it");
    expect(choose(undefined, versions, "fr", "de", ["en"])).toBe("en");
  });

  it("'auto' with versions: the main texts are the installation's language", () => {
    const auto: LanguageConfig = { defaultLocale: null, mainLocale: "en", texts: { it: { greeting: "Buongiorno" } } };
    expect(choose(undefined, auto, null, "it-IT", ["de"])).toBe("it");
    expect(choose(undefined, auto, null, "de", ["fr"])).toBe("en");
  });

  it("a language the widget has no interface for is not offered", () => {
    const cfg: LanguageConfig = { defaultLocale: "it", mainLocale: "it", texts: { ko: { greeting: "안녕하세요" }, en: { greeting: "Hello" } } };
    expect(offeredLanguages(cfg, ships)).toEqual(["it", "en"]);
    expect(choose("ko", cfg, "ko", "ko", ["ko", "en"])).toBe("en");
    // Only that one besides the main language: no choice, the order without versions.
    expect(offeredLanguages({ mainLocale: "it", texts: { ko: {} } }, ships)).toEqual(["it"]);
    expect(choose(undefined, { defaultLocale: "it", mainLocale: "it", texts: { ko: {} } }, "ko", "de", [])).toBe("it");
  });

  it("offers each language once, the main one first; none on older servers", () => {
    expect(offeredLanguages({ mainLocale: "it", texts: { en: {}, de: {}, it: {} } }, ships)).toEqual(["it", "en", "de"]);
    expect(offeredLanguages({ defaultLocale: "it" }, ships)).toEqual([]);
    expect(offeredLanguages({}, ships)).toEqual([]);
  });
});

describe("texts of a language", () => {
  const base = (): PublicWidgetConfig =>
    ({
      widgetId: "wgt_1",
      assistant: { name: "Assistente del Comune", greeting: "Buongiorno", suggestions: ["Orari dell'anagrafe"], placeholder: "Scrivi qui", disclaimer: "Risposte automatiche." },
      theme: {
        accentColor: "#0066cc",
        mode: "light",
        position: "bottom-right",
        radius: 16,
        subtitle: "Servizi online",
        intro: "Chiedi pure.",
        notice: "Uffici chiusi il 25",
        noticeUrl: "https://www.comune.example.com/avvisi",
        privacyUrl: "https://www.comune.example.com/privacy",
        launcherLabel: "Serve aiuto?",
        teaser: "Domande?",
        links: [
          { label: "Pagare online", url: "https://www.comune.example.com/paga", description: null },
          { label: "Prenotare", url: "https://www.comune.example.com/prenota", description: null },
        ],
      },
      defaultLocale: "it",
      mainLocale: "it",
      texts: {
        en: {
          name: "Town assistant",
          greeting: "Good morning",
          links: [{ label: "Pay online", url: "https://www.comune.example.com/en/pay", description: null }],
          handoffLabel: "Talk to the office",
          signInMessage: "Sign in to the portal first.",
          teaser: "Questions?",
        },
        de: { greeting: "Guten Tag", suggestions: ["Öffnungszeiten"] },
      },
      languages: { it: { name: "Italiano" }, en: { name: "English" }, de: { name: "Deutsch" } },
      features: { feedback: true, sources: true, history: true },
      signInMessage: "Accedi al portale.",
      signInUrl: "https://www.comune.example.com/login",
      handoff: { enabled: true, url: null, label: "Parla con l'ufficio" },
      protocolVersion: "1",
    }) as unknown as PublicWidgetConfig;

  it("the main language and a language without a version show the main texts", () => {
    const cfg = base();
    expect(localized(cfg, "it")).toBe(cfg);
    expect(localized(cfg, "fr")).toBe(cfg);
    expect(localized(cfg, "constructor")).toBe(cfg);
  });

  it("each field of the version, else the main field", () => {
    const en = localized(base(), "en");
    expect(en.assistant).toMatchObject({ name: "Town assistant", greeting: "Good morning", placeholder: "Scrivi qui", disclaimer: "Risposte automatiche." });
    expect(en.theme).toMatchObject({ subtitle: "Servizi online", intro: "Chiedi pure.", teaser: "Questions?", launcherLabel: "Serve aiuto?", accentColor: "#0066cc" });
    expect(en.handoff).toEqual({ enabled: true, url: null, label: "Talk to the office" });
    expect(en.signInMessage).toBe("Sign in to the portal first.");
    expect(en.signInUrl).toBe("https://www.comune.example.com/login");
    expect(localized(base(), "de").handoff!.label).toBe("Parla con l'ufficio");
    // The config itself is left as it is.
    const cfg = base();
    localized(cfg, "en");
    expect(cfg.assistant.greeting).toBe("Buongiorno");
    expect(cfg.theme.links).toHaveLength(2);
  });

  it("suggestions only from the version: none without its own list", () => {
    expect(localized(base(), "en").assistant.suggestions).toEqual([]);
    expect(localized(base(), "de").assistant.suggestions).toEqual(["Öffnungszeiten"]);
    expect(localized(base(), "it").assistant.suggestions).toEqual(["Orari dell'anagrafe"]);
  });

  it("links replaced as a whole", () => {
    expect(localized(base(), "en").theme.links).toEqual([{ label: "Pay online", url: "https://www.comune.example.com/en/pay", description: null }]);
    expect(localized(base(), "de").theme.links).toHaveLength(2);
  });
});

describe("language files", () => {
  afterEach(() => vi.unstubAllGlobals());
  const file = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

  it("are fetched once, for the language in use, from the folder next to the chat UI", async () => {
    const fetchMock = vi.fn(async () => file(STRINGS.de));
    vi.stubGlobal("fetch", fetchMock);
    const store = new StringsStore("https://assistant.example.com/widget/i18n/");
    expect(store.now("de")).toBeNull();
    const [a, b] = await Promise.all([store.get("de"), store.get("de")]);
    expect(a).toEqual(STRINGS.de);
    expect(b).toBe(a);
    expect(store.now("de")).toBe(a);
    await store.get("de");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toEqual(["https://assistant.example.com/widget/i18n/de.json", { credentials: "omit", signal: expect.any(AbortSignal) }]);
    // English is in the chat UI.
    expect(await store.get("en")).toBe(STRINGS.en);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a file that cannot be read gives null (English stands in), and a later call tries again", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("blocked by the page's Content-Security-Policy");
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new StringsStore("/widget/i18n/");
    expect(await store.get("fr")).toBeNull();
    expect(store.now("fr")).toBeNull();
    fetchMock.mockImplementationOnce(async () => file({ error: { code: "not_found" } }, 404));
    expect(await store.get("fr")).toBeNull();
    fetchMock.mockImplementationOnce(async () => file("<html>"));
    expect(await store.get("fr")).toBeNull();
    fetchMock.mockImplementationOnce(async () => file(STRINGS.fr));
    expect(await store.get("fr")).toEqual(STRINGS.fr);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("never holds the chat up: a stalled file gives null after the wait, its request is stopped, and a later call asks again", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | null | undefined;
      // As in browsers: a request stopped fails.
      const fetchMock = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_, fail) => {
            signal = init?.signal;
            signal?.addEventListener("abort", () => fail(new DOMException("stopped", "AbortError")));
          }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const store = new StringsStore("/widget/i18n/");
      const first = store.get("ja");
      await vi.advanceTimersByTimeAsync(LANGUAGE_FILE_WAIT_MS - 100);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(signal?.aborted).toBe(true);
      expect(await first).toBeNull();
      expect(store.now("ja")).toBeNull();
      fetchMock.mockImplementationOnce(async () => file(STRINGS.ja));
      expect(await store.get("ja")).toEqual(STRINGS.ja);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives null after the wait also when the request ignores being stopped (a fetch wrapped by the page)", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
      const store = new StringsStore("/widget/i18n/");
      const first = store.get("ja");
      await vi.advanceTimersByTimeAsync(LANGUAGE_FILE_WAIT_MS);
      expect(await first).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a file that comes in time is not stopped later: its timer is cleared", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | null | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          signal = init?.signal;
          return file(STRINGS.ja);
        }),
      );
      const store = new StringsStore("/widget/i18n/");
      expect(await store.get("ja")).toEqual(STRINGS.ja);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(signal?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the loader's copy is used as it is; a file from another version keeps English for what it lacks", () => {
    const store = new StringsStore("/widget/i18n/");
    store.put("it", false);
    expect(store.now("it")).toBeNull();
    const { language: _gone, ...older } = STRINGS.it;
    store.put("it", { ...older, send: 42, unknownKey: "x" });
    const t = store.now("it")!;
    expect(t.language).toBe(STRINGS.en.language);
    expect(t.send).toBe(STRINGS.en.send);
    expect(t.closeChat).toBe(STRINGS.it.closeChat);
    expect("unknownKey" in t).toBe(false);
    expect(stringsFrom({ error: { code: "not_found" } })).toBeNull();
    expect(stringsFrom(null)).toBeNull();
  });
});
