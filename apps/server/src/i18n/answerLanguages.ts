/**
 * The language a widget answers in (1.0.47): the visitor's, as before, or only the languages of its list
 * (AnswerLanguages, `list` mode). Pure: callers read the policy from the widget row (null: no widget, e.g. the
 * console's preview and quality tests, which answer as before).
 */
import { type AnswerLanguages, baseLanguage } from "@m-ai-a/protocol";
import { isLanguage, type Language } from "./languages/index.js";
import { answerLanguage, defaultLanguage, languageEnglishName, possibleLanguages, statedLanguage, textLanguage, visitorLanguage } from "./messages.js";

/** Where a question arrives from: the page's locale, the session's, the widget's (each may be a locale tag or absent). */
export interface LanguagePlace {
  page?: string | null | undefined;
  session?: string | null | undefined;
  widget?: string | null | undefined;
}

/** The language chosen for an answer. */
export interface LanguageChoice {
  /** A language the server has texts in, for its own texts in the answer (failures, notes). */
  language: Language;
  /**
   * The same for texts outside an answer, about the conversation (the handoff confirmation, a draft for the team):
   * in visitor mode the newest message that shows a language decides, as visitorLanguage(...).language; in list
   * mode, `language`.
   */
  conversation: Language;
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
 * given (pass what a caller passed before to keep its choice): `language` is answerLanguage of the question,
 * `conversation` visitorLanguage(newestFirst).language, `found` visitorLanguage(newestFirst).found, `stated`
 * statedLanguage of the question; `code` is the question's language when it shows one, else `language`.
 *
 * List mode: languages are read from the messages' own words, never from a locale (textLanguage without locales).
 * - The question in a listed language: that one.
 * - Clearly in another language: the page's language if listed, else the first listed; `outside`.
 * - Unsure (short or mixed): the newest earlier message in a listed language, else a listed language the question
 *   could be in (the page's or the session's first, else in the list's order), else the page's language if listed,
 *   else the session's, else the first listed (the widget's main language).
 * `found` is the chosen language and `stated` its name, always (the model is always told). A language the server has
 * no texts in (e.g. `sl`) gets the server's texts in DEFAULT_LANGUAGE.
 */
export function chooseLanguage(policy: AnswerLanguages | null | undefined, newestFirst: readonly string[], where: LanguagePlace = {}): LanguageChoice {
  const question = newestFirst[0] ?? "";
  if (policy?.mode !== "list" || !policy.list.length) {
    const locales = [where.page, where.session, where.widget];
    const language = answerLanguage(question, ...locales);
    const code = textLanguage(question, ...locales) ?? language;
    const visitor = visitorLanguage([...newestFirst], ...locales);
    return { language, conversation: visitor.language, code, name: englishName(code), found: visitor.found, stated: statedLanguage(question, ...locales), outside: false };
  }
  const list = policy.list;
  const isListed = (code: string | null): code is string => code !== null && list.includes(code);
  const listed = (locale: string | null | undefined): string | null => {
    const code = baseLanguage(locale);
    return isListed(code) ? code : null;
  };
  const shown = textLanguage(question);
  const first = list[0]!;
  let code: string;
  if (isListed(shown)) code = shown;
  else if (shown) code = listed(where.page) ?? first;
  else {
    const earlier = newestFirst.slice(1).map((text) => textLanguage(text)).find(isListed);
    const could = possibleLanguages(question).filter((l) => list.includes(l));
    const near = [listed(where.page), listed(where.session)].find((l) => l !== null && could.includes(l));
    code = earlier ?? near ?? list.find((l) => could.includes(l)) ?? listed(where.page) ?? listed(where.session) ?? first;
  }
  const name = englishName(code);
  const language = isLanguage(code) ? code : defaultLanguage();
  return { language, conversation: language, code, name, found: code, stated: name, outside: !!shown && !list.includes(shown) };
}

/** A widget's answer languages that cannot be saved, as a 400's detail (`details[]`). */
export interface AnswerLanguagesProblem {
  path: string;
  message: string;
  code: "custom";
  reason: "languages_default";
}

/**
 * Why a widget's answer languages cannot be saved with its language, or null. In list mode the first language must
 * be the widget's main language (its `defaultLocale`'s language, else `fallback`, DEFAULT_LANGUAGE: as
 * widgetLanguage): its interface and main texts are in it, and answers are in it when neither the messages nor the
 * page or session point to a listed language (see chooseLanguage). An empty list and a language twice are refused by
 * the schema.
 */
export function answerLanguagesProblem(widget: { answerLanguages: AnswerLanguages; defaultLocale: string | null }, fallback: string): AnswerLanguagesProblem | null {
  const a = widget.answerLanguages;
  if (a.mode !== "list") return null;
  const main = baseLanguage(widget.defaultLocale) ?? fallback;
  if (a.list[0] === main) return null;
  return { path: "answerLanguages.list", message: `start the list with the widget's main language (${main}), or change it`, code: "custom", reason: "languages_default" };
}
