/**
 * Which suggested questions visitors see (1.0.43, plan row 44): one language's list from the questions typed in the
 * console, the items of a feed and the verified answers visitors use most, by what the sources can answer now. Pure.
 */
import { createHash } from "node:crypto";

/** Suggested questions shown at most (the config's limit). */
export const MAX_SUGGESTIONS = 6;

/** Where a suggestion comes from: typed by the team, copied from visitors' top questions, a feed, a verified answer. */
export type SuggestionOrigin = "typed" | "top-question" | "feed" | "answers";

export interface Candidate {
  text: string;
  origin: SuggestionOrigin;
  /** Hidden by a person (feed and verified-answer items). */
  hidden?: boolean;
}

/** What the check found for a text: the sources answer it now, and also with the keyword search alone. */
export interface Checked {
  answered: boolean;
  quotesReady: boolean;
}

/** How answers are written now: by a language model, or only as quotes of the sources. */
export type AnswerMode = "model" | "quotes";

/** A text compared with others without case, spaces or accents (on Latin letters: Japanese voicing marks stay). */
export const suggestionKey = (text: string): string =>
  text.normalize("NFKD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC").toLowerCase().replace(/\s+/g, "");

/** The key a check and an origin are stored under: the text as shown, trimmed. */
export const textHash = (text: string): string => createHash("sha256").update(text.trim()).digest("hex").slice(0, 32);

/**
 * One language's list: typed questions in their order, then feed items by rank, then verified answers by visitors,
 * without duplicates or hidden items, up to `max`. While a language model answers, typed questions always show and
 * the others only when the sources answer them; while answers are only quotes, each shows only when ready for quotes.
 * A text not checked yet counts as not ready (fail closed).
 */
export function chooseSuggestions<C extends Candidate>(
  lists: { typed: readonly C[]; feed?: readonly C[]; answers?: readonly C[] },
  check: (text: string) => Checked | undefined,
  mode: AnswerMode,
  max = MAX_SUGGESTIONS,
): { item: C; quotesReady: boolean }[] {
  const out: { item: C; quotesReady: boolean }[] = [];
  const seen = new Set<string>();
  for (const c of [...lists.typed, ...(lists.feed ?? []), ...(lists.answers ?? [])]) {
    if (out.length >= max) break;
    const key = suggestionKey(c.text);
    if (!key || seen.has(key) || c.hidden) continue;
    const r = check(c.text);
    const ready = r?.quotesReady === true;
    const typed = c.origin === "typed" || c.origin === "top-question";
    const shown = mode === "quotes" ? ready : typed || r?.answered === true;
    if (!shown) continue;
    seen.add(key);
    out.push({ item: c, quotesReady: ready });
  }
  return out;
}
