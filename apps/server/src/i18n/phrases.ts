/**
 * Server texts with values of the moment (1.0.47), in each language's own grammar: when the team is back
 * (`when`, nextAvailable, handoffRecorded), until when it is there (availableUntil), the languages a widget answers in
 * (answersOnlyIn) and the language of an official text (officialIn). Dates and times as the language writes them.
 */
import type { Language } from "./languages/index.js";
import type { WhenTexts } from "./languages/types.js";
import { defaultLanguage, languageOf, messages } from "./messages.js";

/** Formatting locale where it is not the language's code: English with the day before the month and a 24-hour clock. */
const FORMAT_LOCALE: Partial<Record<Language, string>> = { en: "en-GB" };

const languageFor = (language: string | null | undefined): Language => languageOf(language) ?? defaultLanguage();
const localeFor = (language: Language) => FORMAT_LOCALE[language] ?? language;
const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (all, key: string) => values[key] ?? all);

/** A day in a time zone as YYYY-MM-DD. */
const dayIn = (at: Date, timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

export type WhenKind = keyof WhenTexts;

/** Which phrase a time takes, by the days to it in `timeZone`: later today, tomorrow, a week day in 2 to 6 days, else a date. */
export function whenKind(at: Date, now: Date, timeZone: string): WhenKind {
  const days = Math.round((Date.parse(dayIn(at, timeZone)) - Date.parse(dayIn(now, timeZone))) / 86_400_000);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  return days >= 2 && days <= 6 ? "weekday" : "date";
}

/** A time as the language writes it ("9:00"), and whether it is from 1:00 to 1:59 (said in the singular in some languages). */
function clock(language: Language, at: Date, timeZone: string): { time: string; one: boolean } {
  const f = new Intl.DateTimeFormat(localeFor(language), { hour: "numeric", minute: "2-digit", hourCycle: "h23", timeZone });
  const hour = Number(f.formatToParts(at).find((p) => p.type === "hour")?.value);
  return { time: f.format(at), one: hour === 1 };
}

/** The day and month ("14 dicembre"), with the language's form of the first day ("1er décembre"). */
function dateOf(language: Language, at: Date, timeZone: string): string {
  const first = messages(language).when.firstDay;
  return new Intl.DateTimeFormat(localeFor(language), { day: "numeric", month: "long", timeZone })
    .formatToParts(at)
    .map((p) => (p.type === "day" && first && Number(p.value) === 1 ? first : p.value))
    .join("");
}

/**
 * When the team is back (`at`, for nextAvailable) or replies start (`from`, for handoffRecorded), as a phrase of
 * the language: "domani alle 9:00", "a partire da lunedì 14 dicembre alle 9:00". `now` decides the kind (whenKind).
 */
export function whenText(language: string | null | undefined, at: Date, now: Date, timeZone: string, form: "at" | "from"): string {
  const l = languageFor(language);
  const w = messages(l).when;
  const { time, one } = clock(l, at, timeZone);
  const texts: WhenTexts = one ? { ...w[form], ...(form === "at" ? w.atOne : w.fromOne) } : w[form];
  const weekday = new Intl.DateTimeFormat(localeFor(l), { weekday: "long", timeZone }).format(at);
  return fill(texts[whenKind(at, now, timeZone)], { time, weekday, date: dateOf(l, at, timeZone) });
}

/** availableUntil with the closing time filled in. */
export function availableUntilText(language: string | null | undefined, closesAt: Date, timeZone: string): string {
  const l = languageFor(language);
  const m = messages(l);
  const { time, one } = clock(l, closesAt, timeZone);
  return fill(one && m.when.untilOne ? m.when.untilOne : m.availableUntil, { time });
}

/** A language's name in another language ("inglese" in Italian), else its code. */
export function languageNameIn(language: string | null | undefined, code: string): string {
  try {
    return new Intl.DisplayNames([localeFor(languageFor(language))], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** answersOnlyIn with the languages filled in: each as languageInList, joined as the language joins a list. */
export function answersOnlyInText(language: string | null | undefined, codes: readonly string[]): string {
  const l = languageFor(language);
  const m = messages(l);
  const items = codes.map((code) => fill(m.languageInList, { language: languageNameIn(l, code) }));
  return fill(m.answersOnlyIn, { languages: new Intl.ListFormat(localeFor(l), { type: "conjunction" }).format(items) });
}

/** officialIn with the language of the official text and the citation markers filled in. */
export function officialInText(language: string | null | undefined, code: string, refs: string): string {
  const l = languageFor(language);
  return fill(messages(l).officialIn, { language: languageNameIn(l, code), refs });
}
