/**
 * The interface languages the widget ships: one file each, and one line in this table. A new language is a file
 * `<code>.ts` (`satisfies Strings`) plus its entry here; the loader's own texts (launcher.ts) are typed by these
 * codes, so the build names a language missing there. The build writes each language but English to
 * `dist/i18n/<code>.json`, fetched only for the language in use; English is in the chat UI. No DOM: Node can import it.
 */
import de from "./de.js";
import en from "./en.js";
import es from "./es.js";
import fr from "./fr.js";
import it from "./it.js";
import ja from "./ja.js";
import pt from "./pt.js";
import type { Strings } from "./types.js";
import zh from "./zh.js";

export type { Strings } from "./types.js";

/** Every interface language, by code (lowercase, no region). */
export const STRINGS = { en, it, zh, es, fr, de, ja, pt } satisfies Record<string, Strings>;

export type Locale = keyof typeof STRINGS;
/** The codes of the languages the widget ships. */
export const LOCALES = Object.keys(STRINGS) as Locale[];
