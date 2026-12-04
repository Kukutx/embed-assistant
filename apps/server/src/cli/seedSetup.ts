/**
 * What `seed` creates, from its options and environment: the default assistant's texts and the demo
 * widget's allowed websites. Every default is in SEED_DEFAULTS; each text can be replaced with an
 * option or an environment variable, so the first assistant fits any organization and language.
 */
import { parseArgs } from "node:util";

export const SEED_DEFAULTS = {
  assistantName: "Assistant",
  greeting: "Hi! Ask me anything about this product.",
  suggestions: ["How do I embed the assistant?", "How do signed-in users work?", "Which AI models are supported?"],
  disclaimer: "AI answers can be wrong. Check important information.",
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
  texts: SeedTexts;
  /** True when an option or SEED_* variable gave one of the texts. */
  textsGiven: boolean;
}

export class SeedUsageError extends Error {}

/** Reads the command line (options win), then the SEED_* environment variables, then SEED_DEFAULTS. */
export function readSeedOptions(argv: readonly string[], env: Record<string, string | undefined> = {}): SeedOptions {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        "new-admin-key": { type: "boolean" },
        "demo-gallery": { type: "boolean" },
        ...Object.fromEntries(Object.keys(SEED_TEXT_OPTIONS).map((name) => [name, { type: "string" as const }])),
      },
    }));
  } catch (err) {
    throw new SeedUsageError((err as Error).message);
  }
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
    texts: {
      assistantName: name || SEED_DEFAULTS.assistantName,
      greeting: given("greeting") ?? SEED_DEFAULTS.greeting,
      suggestions:
        suggestions === undefined
          ? [...SEED_DEFAULTS.suggestions]
          : suggestions
              .split(SUGGESTION_SEPARATOR)
              .map((s) => s.trim())
              .filter(Boolean),
      // An empty one means none.
      disclaimer: disclaimer === undefined ? SEED_DEFAULTS.disclaimer : disclaimer.trim() || null,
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
