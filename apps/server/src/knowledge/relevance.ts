/**
 * How well a passage fits a question, for answers that only quote passages (no language model to
 * judge them). Language-neutral: the question's words are those the keyword search uses, without
 * the stop words of stopwords.ts; they are compared as the search compares them, also without
 * accents and final vowels ("identita" finds "identità", "certificato" finds "certificati",
 * "scolastica" finds "scolastiche"). Chinese and Japanese count by character, matched in pairs.
 */
import { questionPart } from "./answerText.js";
import { queryParts, searchTokens, stripAccents, termMatches } from "./tokenize.js";

/** What retrieval knows about a passage's fit to the question it was found for. */
export interface PassageMatch {
  /**
   * How much of the question the passage covers, 0 to 1. Each of the question's words counts fully
   * when it is in the passage's title or section heading (for a verified answer: any of its question
   * lines), half when it is only in its text, nothing when the passage lacks it. 0 when none is in the
   * title or heading: a form that lists "identity card" among its documents is not about it. null
   * when the question has no word to judge by (only stop words).
   */
  topic: number | null;
  /** Cosine similarity (0-1) to the question, when the vector search found the passage; null otherwise. */
  similarity: number | null;
}

/** A word only in the text counts this much of one in the title or heading. */
const IN_TEXT = 0.5;
/** A Chinese or Japanese character counts this much of a word (a word is about two characters). */
const CJK_CHAR = 0.5;

/** Without final vowels (and an "h" before them), for words of five letters or more (Latin script): plural and gender endings. */
const fold = (w: string) => (w.length >= 5 && /^[a-z]+$/.test(w) ? w.replace(/h?[aeiouy]+$/, "") : w);

interface Words {
  exact: Set<string>;
  folded: Set<string>;
  chars: Set<string>;
}

function words(text: string): Words {
  const exact = new Set(searchTokens(text).map(stripAccents));
  return { exact, folded: new Set([...exact].map(fold)), chars: new Set(Array.from(stripAccents(text.normalize("NFKC").toLowerCase()))) };
}

const found = (term: string, w: Words) => {
  const t = stripAccents(term);
  const f = fold(t);
  return termMatches(t, w.exact) || (f !== t && f.length >= 4 && w.folded.has(f));
};

/** Where a part of the question is: 2 in the title or heading, 1 only in the text, 0 nowhere. */
type Place = 0 | 1 | 2;

/** The place of each character of a CJK piece: the best place of a character pair it belongs to (the character itself when the piece is one). */
function cjkPlaces(piece: string, head: Words, body: Words): Place[] {
  const chars = Array.from(stripAccents(piece));
  if (chars.length === 1) return [head.chars.has(chars[0]!) ? 2 : body.chars.has(chars[0]!) ? 1 : 0];
  const pair = (i: number): Place => {
    if (i < 0 || i + 1 >= chars.length) return 0;
    const p = chars[i]! + chars[i + 1]!;
    return head.exact.has(p) ? 2 : body.exact.has(p) ? 1 : 0;
  };
  return chars.map((_, i) => Math.max(pair(i - 1), pair(i)) as Place);
}

/**
 * How the passage matches the question (`query`: the text the keyword search used; `similarity`:
 * from the vector search, or null).
 */
export function passageMatch(
  query: string,
  p: { title: string; heading: string | null; content: string; verified?: boolean | undefined },
  similarity: number | null,
): PassageMatch {
  const q = queryParts(query);
  // A verified answer is about every way its question is asked, not only the first.
  const head = words(`${p.title} ${p.heading ?? ""} ${p.verified ? questionPart(p) : ""}`);
  const body = words(p.content);
  let total = 0;
  let inHead = 0;
  let inText = 0;
  const count = (weight: number, place: Place) => {
    total += weight;
    if (place === 2) inHead += weight;
    else if (place === 1) inText += weight;
  };
  for (const t of new Set(q.words)) count(1, found(t, head) ? 2 : found(t, body) ? 1 : 0);
  for (const piece of q.cjk) for (const place of cjkPlaces(piece, head, body)) count(CJK_CHAR, place);
  if (!total) return { topic: null, similarity };
  // Rounded, so a share such as 3/4 compares with the floor exactly.
  return { topic: inHead ? Math.round(((inHead + IN_TEXT * inText) / total) * 1e4) / 1e4 : 0, similarity };
}

/**
 * The passages that may be quoted at this floor (0 to 1; 0 = all of them): those whose topic share
 * reaches it, and those the vector search found at least `minSimilarity` similar (0 = none on that
 * alone), whatever their words: a question in another language than the knowledge shares none. A
 * passage without match data (not from retrieval) is not judged here.
 */
export function quotablePassages<T extends { match?: PassageMatch | undefined }>(passages: T[], floor: number, minSimilarity = 0): T[] {
  if (floor <= 0) return passages;
  return passages.filter((p) => quotable(p.match, floor, minSimilarity));
}

/** One passage, as quotablePassages judges it. */
export function quotable(match: PassageMatch | undefined, floor: number, minSimilarity = 0): boolean {
  if (floor <= 0 || !match) return true;
  if (minSimilarity > 0 && match.similarity !== null && match.similarity >= minSimilarity) return true;
  // Above 0 only with one of the question's words in the title or heading.
  return match.topic !== null && match.topic >= floor;
}
