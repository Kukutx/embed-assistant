/**
 * Visitor texts per language in the public widget config (1.0.43): which language the main texts are in, and the
 * versions of each other language the widget can offer, the assistant's and the widget's merged. publicTexts is pure,
 * so the rules are tested on their own; publicTextsOf reads them from the rows.
 */
import { type AssistantTextVersion, baseLanguage, inLanguage, type PublicTextVersion, type WidgetTextVersion } from "@embed-assistant/protocol";
import { assistantTextsOf, mainLanguageOf, widgetTextsOf, type AssistantRow, type WidgetRow } from "../db/store.js";
import { isLanguage, LANGUAGE_FILES, type Language } from "./languages/index.js";
import { defaultLanguage } from "./messages.js";

/** The assistant's visitor texts the widget shows, as the single fields of the public config. */
export interface MainAssistantTexts {
  name: string;
  greeting: string;
  suggestions: string[];
  placeholder: string | null;
  disclaimer: string | null;
  /** The handoff button (`handoff.label`); null = the widget's own. */
  handoffLabel: string | null;
}

export interface TextsInput {
  assistant: { main: MainAssistantTexts; texts: Readonly<Record<string, AssistantTextVersion>>; mainLanguage: string | null };
  widget: { defaultLocale: string | null; texts: Readonly<Record<string, WidgetTextVersion>> };
  /** DEFAULT_LANGUAGE. */
  defaultLanguage: Language;
}

export interface PublicTexts {
  /** The language of the main texts: the widget's, else the installation's default. */
  mainLocale: string;
  /** The assistant's texts in that language. */
  assistant: MainAssistantTexts;
  /** Each other language the widget can offer, with only the fields that have a version. */
  texts: Record<string, PublicTextVersion>;
  /** `mainLocale` and each key of `texts`: its own name, and the start screen's note while answers are only quotes. */
  languages: Record<string, { name: string; quotesNotice: string }>;
}

/** Fields of an assistant version the widget shows (the others the server picks itself). */
export const ASSISTANT_FIELDS = ["name", "greeting", "placeholder", "disclaimer", "suggestions", "handoffLabel"] as const;

/** A field holds something: a list some items, a text some characters. */
export const holds = (x: unknown): boolean => (Array.isArray(x) ? x.length > 0 : x !== undefined && x !== null && x !== "");

/** Only the fields that hold something; `suggestions` only when the list has some. */
function present(v: Partial<Record<string, unknown>>): PublicTextVersion {
  return Object.fromEntries(Object.entries(v).filter(([, x]) => holds(x))) as PublicTextVersion;
}

const pick = <T extends object, K extends keyof T>(o: T | null | undefined, keys: readonly K[]): Partial<Pick<T, K>> =>
  Object.fromEntries(keys.filter((k) => o && o[k] !== undefined).map((k) => [k, o![k]])) as Partial<Pick<T, K>>;

/** The language of a widget's main texts: its own (`pt-BR` reads `pt`), else the installation's default. */
export const widgetLanguage = (defaultLocale: string | null | undefined, fallback: string = defaultLanguage()): string => baseLanguage(defaultLocale) ?? fallback;

/** A, the language of an assistant's main texts in a widget: its `mainLanguage`, else the widget's (W). */
export const mainTextsLanguage = (mainLanguage: string | null, defaultLocale: string | null | undefined, fallback: string = defaultLanguage()): string =>
  mainLanguage ?? widgetLanguage(defaultLocale, fallback);

/** A language whose version the widget offers: one it has an interface for, other than its main language W. */
export const offersLanguage = (L: string, W: string): boolean => L !== W && isLanguage(L);

/** A language's own name: from its file, else the runtime's (a widget language the server has no file for). */
export function languageOwnName(code: string): string {
  if (isLanguage(code)) return LANGUAGE_FILES[code].name;
  try {
    const name = new Intl.DisplayNames([code], { type: "language" }).of(code);
    return name ? name.charAt(0).toLocaleUpperCase(code) + name.slice(1) : code;
  } catch {
    return code;
  }
}

/**
 * The texts of the public config. W, the main language, is the widget's (`pt-BR` reads `pt`), else the default;
 * A, the language of the assistant's main texts, is its `mainLanguage`, else W.
 * - The single fields hold W: the assistant's main texts when A = W, else its version W field by field over them;
 *   suggestions only from that version (a list in another language would bring answers in it).
 * - `texts[L]` for another language L the widget ships: the assistant's main texts when L = A, else its version L,
 *   with the widget's version L on top. A widget version keyed by W is left out (its main texts are W), and so is
 *   a language whose merged version shows nothing (offering it would only switch the interface).
 */
export function publicTexts(p: TextsInput): PublicTexts {
  const W = widgetLanguage(p.widget.defaultLocale, p.defaultLanguage);
  const A = mainTextsLanguage(p.assistant.mainLanguage, p.widget.defaultLocale, p.defaultLanguage);
  const main = p.assistant.main;
  let assistant = main;
  if (A !== W) {
    const v = inLanguage(p.assistant.texts, W) ?? {};
    assistant = {
      name: v.name ?? main.name,
      greeting: v.greeting ?? main.greeting,
      placeholder: v.placeholder ?? main.placeholder,
      disclaimer: v.disclaimer ?? main.disclaimer,
      suggestions: v.suggestions ?? [],
      handoffLabel: v.handoffLabel ?? main.handoffLabel,
    };
  }
  const candidates = new Set([...Object.keys(p.assistant.texts), ...Object.keys(p.widget.texts), ...(A !== W ? [A] : [])]);
  const texts: Record<string, PublicTextVersion> = {};
  for (const L of [...candidates].sort()) {
    // Only languages the widget has an interface for: it could not offer the others.
    if (!offersLanguage(L, W)) continue;
    const own = L === A ? main : pick(p.assistant.texts[L], ASSISTANT_FIELDS);
    const merged = present({ ...own, ...(p.widget.texts[L] ?? {}) });
    if (Object.keys(merged).length) texts[L] = merged;
  }
  const languages = Object.fromEntries([W, ...Object.keys(texts)].map((l) => [l, { name: languageOwnName(l), quotesNotice: LANGUAGE_FILES[isLanguage(l) ? l : p.defaultLanguage].messages.quotesModeNotice }]));
  return { mainLocale: W, assistant, texts, languages };
}

/** The texts of the public config of a widget and its assistant, as saved (the public config, the readiness check). */
export function publicTextsOf(a: AssistantRow, w: Pick<WidgetRow, "id" | "default_locale" | "texts">): PublicTexts {
  return publicTexts({
    assistant: {
      main: { name: a.name, greeting: a.greeting, suggestions: a.suggestions, placeholder: a.placeholder, disclaimer: a.disclaimer, handoffLabel: a.handoff.label },
      texts: assistantTextsOf(a),
      mainLanguage: mainLanguageOf(a),
    },
    widget: { defaultLocale: w.default_locale, texts: widgetTextsOf(w) },
    defaultLanguage: defaultLanguage(),
  });
}
