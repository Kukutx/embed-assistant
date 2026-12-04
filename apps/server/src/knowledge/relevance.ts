/**
 * How well a passage fits a question, for answers that only quote passages (no language model to
 * judge them). Language-neutral: words are compared as the keyword search compares them (CJK as
 * character pairs), also without accents and final vowels ("identita" finds "identità",
 * "certificato" finds "certificati", "scolastica" finds "scolastiche").
 */
import { queryTokens, searchTokens, termMatches } from "./tokenize.js";

/** What retrieval knows about a passage's fit to the question it was found for. */
export interface PassageMatch {
  /**
   * Of the question's words found in the passage, the share found in its title or section heading:
   * 1 when the passage is about them, 0 when they only appear in its text (a form listing "identity
   * card" among its documents). null when the passage shares no word with the question.
   */
  topic: number | null;
  /** Found by the vector search with a similarity floor (RETRIEVAL_MIN_SIMILARITY) set. */
  similar: boolean;
}

const strip = (w: string) => w.normalize("NFD").replace(/\p{M}+/gu, "").normalize("NFC");
/** Without final vowels (and an "h" before them), for words of five letters or more (Latin script): plural and gender endings. */
const fold = (w: string) => (w.length >= 5 && /^[a-z]+$/.test(w) ? w.replace(/h?[aeiouy]+$/, "") : w);

function words(text: string): { exact: Set<string>; folded: Set<string> } {
  const exact = new Set(searchTokens(text).map(strip));
  return { exact, folded: new Set([...exact].map(fold)) };
}

const found = (term: string, w: { exact: Set<string>; folded: Set<string> }) => {
  const t = strip(term);
  const f = fold(t);
  return termMatches(t, w.exact) || (f !== t && f.length >= 4 && w.folded.has(f));
};

/** How the passage matches the question (`query`: the text the keyword search used). */
export function passageMatch(query: string, p: { title: string; heading: string | null; content: string }, similar: boolean): PassageMatch {
  const terms = queryTokens(query);
  const head = words(`${p.title} ${p.heading ?? ""}`);
  const body = words(p.content);
  let inText = 0;
  let inHead = 0;
  for (const t of terms) {
    const h = found(t, head);
    if (h) inHead++;
    if (h || found(t, body)) inText++;
  }
  return { topic: inText ? inHead / inText : null, similar };
}

/**
 * The passages that may be quoted at this floor (0 to 1; 0 = all of them). When some passage shares
 * a word with the question, the words decide: a passage's topic share must reach the floor, with at
 * least one of the question's words in its title or heading. When none does (a question in another
 * language than the knowledge), the vector search decides: passages it found above its similarity
 * floor. A passage without match data (not from retrieval) is not judged here.
 */
export function quotablePassages<T extends { match?: PassageMatch | undefined }>(passages: T[], floor: number): T[] {
  if (floor <= 0) return passages;
  const byWords = passages.some((p) => p.match && p.match.topic !== null);
  return passages.filter((p) => quotable(p.match, floor, byWords));
}

/** One passage, as quotablePassages judges it (`byWords`: some passage found shares a word with the question). */
export function quotable(match: PassageMatch | undefined, floor: number, byWords: boolean): boolean {
  if (floor <= 0 || !match) return true;
  if (match.topic === null) return !byWords && match.similar;
  // The floor is above 0 here: at least one of the question's words is in the title or heading.
  return match.topic >= floor;
}
