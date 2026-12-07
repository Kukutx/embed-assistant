/**
 * What `seed` creates, from its options and environment: the default assistant's texts, its language and the
 * demo widget's allowed websites. The texts come from the language's file (i18n/languages), in `--lang` or else
 * DEFAULT_LANGUAGE; each can be replaced with an option or an environment variable, so the first assistant fits
 * any organization and language.
 */
import { parseArgs } from "node:util";
import { isLanguage, LANGUAGE_FILES, LANGUAGES, type Language } from "../i18n/languages/index.js";

export const SEED_DEFAULTS = {
  ...LANGUAGE_FILES.en.seed,
  /** Development servers the demo widget also allows, only when PUBLIC_BASE_URL is this computer. */
  devOrigins: ["http://localhost:3000", "http://localhost:5173", "http://localhost:8080"],
};

/** The texts of the default assistant, each settable as `--option` or environment variable. */
export const SEED_TEXT_OPTIONS = {
  "assistant-name": { env: "SEED_ASSISTANT_NAME", key: "assistantName" },
  greeting: { env: "SEED_GREETING", key: "greeting" },
  suggestions: { env: "SEED_SUGGESTIONS", key: "suggestions" },
  disclaimer: { env: "SEED_DISCLAIMER", key: "disclaimer" },
} as const;

/** Separates suggestions in --suggestions and SEED_SUGGESTIONS. */
export const SUGGESTION_SEPARATOR = "|";

export interface SeedTexts {
  assistantName: string;
  greeting: string;
  suggestions: string[];
  /** null: no disclaimer. */
  disclaimer: string | null;
}

export interface SeedOptions {
  newAdminKey: boolean;
  demoGallery: boolean;
  /** The language of the texts and of the demo widget: `--lang`, else DEFAULT_LANGUAGE. */
  language: Language;
  texts: SeedTexts;
  /** True when an option or SEED_* variable gave one of the texts. */
  textsGiven: boolean;
}

export class SeedUsageError extends Error {}

/**
 * Reads the command line (options win), then the SEED_* environment variables, then the texts of the language
 * (`--lang`, else `defaultLanguage`: DEFAULT_LANGUAGE). Not LANG, which the operating system sets.
 */
export function readSeedOptions(argv: readonly string[], env: Record<string, string | undefined> = {}, defaultLanguage: Language = "en"): SeedOptions {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        "new-admin-key": { type: "boolean" },
        "demo-gallery": { type: "boolean" },
        lang: { type: "string" },
        ...Object.fromEntries(Object.keys(SEED_TEXT_OPTIONS).map((name) => [name, { type: "string" as const }])),
      },
    }));
  } catch (err) {
    throw new SeedUsageError((err as Error).message);
  }
  const lang = typeof values.lang === "string" ? values.lang.trim().toLowerCase() : undefined;
  if (lang !== undefined && !isLanguage(lang)) throw new SeedUsageError(`--lang must be one of ${LANGUAGES.join(", ")}`);
  const language: Language = lang ?? defaultLanguage;
  const defaults = LANGUAGE_FILES[language].seed;
  const given = (name: keyof typeof SEED_TEXT_OPTIONS): string | undefined => {
    const v = values[name];
    return typeof v === "string" ? v : env[SEED_TEXT_OPTIONS[name].env];
  };
  const name = given("assistant-name")?.trim();
  const suggestions = given("suggestions");
  const disclaimer = given("disclaimer");
  return {
    newAdminKey: values["new-admin-key"] === true,
    textsGiven: (Object.keys(SEED_TEXT_OPTIONS) as (keyof typeof SEED_TEXT_OPTIONS)[]).some((n) => given(n) !== undefined),
    demoGallery: values["demo-gallery"] === true,
    language,
    texts: {
      assistantName: name || defaults.assistantName,
      greeting: given("greeting") ?? defaults.greeting,
      suggestions:
        suggestions === undefined
          ? [...defaults.suggestions]
          : suggestions
              .split(SUGGESTION_SEPARATOR)
              .map((s) => s.trim())
              .filter(Boolean),
      // An empty one means none.
      disclaimer: disclaimer === undefined ? defaults.disclaimer : disclaimer.trim() || null,
    },
  };
}

/** True for an address on this computer: localhost, *.localhost, 127.x.x.x or ::1. */
export function isLocalAddress(url: string): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(host) || host === "::1";
}

/**
 * The demo widget's allowed websites: the server's own public origin, so its demo page works, plus
 * the local development servers only when the server itself runs on this computer.
 */
export function demoOrigins(publicBaseUrl: string, devOrigins: readonly string[] = SEED_DEFAULTS.devOrigins): string[] {
  const own = new URL(publicBaseUrl).origin;
  return [...new Set([own, ...(isLocalAddress(publicBaseUrl) ? devOrigins : [])])];
}
