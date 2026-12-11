/**
 * The languages the server has texts for: one file each (see types.ts). The same codes as the widget's
 * interface languages (packages/widget/src/i18n/index.ts), checked by a test.
 */
import de from "./de.js";
import en from "./en.js";
import es from "./es.js";
import fr from "./fr.js";
import it from "./it.js";
import ja from "./ja.js";
import pt from "./pt.js";
import type { LanguageAddress, ServerLanguage } from "./types.js";
import zh from "./zh.js";

export type { AddressForm, FailureCode, LanguageAddress, Messages, ServerLanguage } from "./types.js";

/** Every language file, by code. */
export const LANGUAGE_FILES = { en, it, zh, es, fr, de, ja, pt } as const satisfies Record<string, ServerLanguage>;

export type Language = keyof typeof LANGUAGE_FILES;
export const LANGUAGES = Object.keys(LANGUAGE_FILES) as Language[];

/** True for a code the server has a language file for. */
export const isLanguage = (code: string | null | undefined): code is Language => !!code && Object.hasOwn(LANGUAGE_FILES, code);

/** For each form of address, the languages with texts of their own in it (see LanguageAddress), in LANGUAGES order. */
export function addressLanguages(): { formal: Language[]; informal: Language[] } {
  const has = (l: Language, form: "formal" | "informal") => Object.keys((LANGUAGE_FILES[l].address as LanguageAddress)[form] ?? {}).length > 0;
  return { formal: LANGUAGES.filter((l) => has(l, "formal")), informal: LANGUAGES.filter((l) => has(l, "informal")) };
}
