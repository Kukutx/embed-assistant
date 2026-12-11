/**
 * The language a widget answers in (1.0.47): the visitor's, as before, or only the languages of its list
 * (AnswerLanguages, `list` mode). Pure: callers read the policy from the widget row (null: no widget, e.g. the
 * console's preview and quality tests, which answer as before).
 */
import { type AnswerLanguages, baseLanguage } from "@m-ai-a/protocol";
import { isLanguage, type Language } from "./languages/index.js";
import { answerLanguage, defaultLanguage, languageEnglishName, statedLanguage, textLanguage, visitorLanguage } from "./messages.js";

/** Where a question arrives from: the page's locale, the session's, the widget's (each may be a locale tag or absent). */
export interface LanguagePlace {
  page?: string | null | undefined;
  session?: string | null | undefined;
  widget?: string | null | undefined;
}

/** The language chosen for an answer. */
export interface LanguageChoice {
  /** A language the server has texts in, for its own texts (failures, the handoff confirmation, notes). */
  language: Language;
  /** The answer's language: any language code. */
  code: string;
  /** Its English name, for instructions to a model. */
  name: string;
  /** For texts an admin wrote per language (see VisitorLanguage.found). */
  found: string | null;
  /** The hint for the model ("Answer in X"), or undefined for none: a wrong hint makes the model answer in the wrong language. */
  stated: string | undefined;
  /** List mode: the question is clearly in a language the widget does not answer in. */
  outside: boolean;
}

/** A language's English name: the server's own or its list's, else the runtime's, else the code. */
export function englishName(code: string): string {
  const known = languageEnglishName(code);
  if (known) return known;
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * The language of an answer, from the visitor's messages (newest first: `newestFirst[0]` is the question) and where
 * it arrives from.
 *
 * Visitor mode (no policy, or `visitor`): as before 1.0.47, with the locales in the order page, session, widget, as
 * given (pass what a caller passed before to keep its choice): `language` is answerLanguage of the question, `found`
 * visitorLanguage(newestFirst).found, `stated` statedLanguage of the question; `code` is the question's language when
 * it shows one, else `language`.
 *
 * List mode: the question's language is read from its own words, never from a locale (textLanguage without locales).
 * - A listed language: that one.
 * - Unsure (short or mixed): the page's language if listed, else the session's if listed, else the first listed.
 * - Clearly another language: the page's language if listed, else the first listed; `outside`.
 * `found` is the chosen language and `stated` its name, always (the model is always told). A language the server has
 * no texts in (e.g. `sl`) gets the server's texts in DEFAULT_LANGUAGE.
 */
export function chooseLanguage(policy: AnswerLanguages | null | undefined, newestFirst: readonly string[], where: LanguagePlace = {}): LanguageChoice {
  const question = newestFirst[0] ?? "";
  if (policy?.mode !== "list" || !policy.list.length) {
    const locales = [where.page, where.session, where.widget];
    const language = answerLanguage(question, ...locales);
    const code = textLanguage(question, ...locales) ?? language;
    return { language, code, name: englishName(code), found: visitorLanguage([...newestFirst], ...locales).found, stated: statedLanguage(question, ...locales), outside: false };
  }
  const list = policy.list;
  const listed = (locale: string | null | undefined): string | null => {
    const code = baseLanguage(locale);
    return code && list.includes(code) ? code : null;
  };
  const shown = textLanguage(question);
  const first = list[0]!;
  const code = shown && list.includes(shown) ? shown : shown ? (listed(where.page) ?? first) : (listed(where.page) ?? listed(where.session) ?? first);
  const name = englishName(code);
  return { language: isLanguage(code) ? code : defaultLanguage(), code, name, found: code, stated: name, outside: !!shown && !list.includes(shown) };
}

/** A widget's answer languages that cannot be saved, as a 400's detail (`details[]`). */
export interface AnswerLanguagesProblem {
  path: string;
  message: string;
  code: "custom";
  reason: "languages_default";
}

/**
 * Why a widget's answer languages cannot be saved with its language, or null. In list mode the widget's main language
 * (its `defaultLocale`'s language, else `fallback`, DEFAULT_LANGUAGE: as widgetLanguage) must be listed: its
 * interface and main texts are in it. An empty list and a language twice are refused by the schema.
 */
export function answerLanguagesProblem(widget: { answerLanguages: AnswerLanguages; defaultLocale: string | null }, fallback: string): AnswerLanguagesProblem | null {
  const a = widget.answerLanguages;
  if (a.mode !== "list") return null;
  const main = baseLanguage(widget.defaultLocale) ?? fallback;
  if (a.list.includes(main)) return null;
  return { path: "answerLanguages.list", message: `list the widget's main language (${main}), or change it`, code: "custom", reason: "languages_default" };
}
