/**
 * Language-neutral tokenisation for Postgres 'simple' full-text search.
 * Latin/Cyrillic/... text splits on non-letters; CJK runs (which have no
 * spaces) become overlapping bigrams, the standard trick for CJK search
 * without a segmentation dictionary.
 */
import { CJK_STOP, SEARCH_CJK_STOP, SEARCH_STOP_WORDS, STOP_WORDS } from "./stopwords.js";

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;
/** Hiragana and katakana: a run with them is Japanese. */
const KANA = /[\u3040-\u30ff]/u;
const WORD = /[\p{L}\p{N}]+/gu;

/** Without accents, as visitors often type ("perche" for "perché"). */
export const stripAccents = (w: string): string => w.normalize("NFD").replace(/\p{M}+/gu, "").normalize("NFC");

// Applied to QUERIES only (documents keep every token): see stopwords.ts.
const SEARCH_STOP = new Set([...SEARCH_STOP_WORDS, ...SEARCH_CJK_STOP]);
const TOPIC_STOP = new Set(Object.values(STOP_WORDS).flatMap((list) => list.flatMap((w) => [w, stripAccents(w)])));
/** Per CJK language: stop sequences, longest first, and single stop characters. */
const CJK_CUT = Object.fromEntries(
  Object.entries(CJK_STOP).map(([lang, s]) => [lang, { sequences: s.sequences.map((x) => Array.from(x)).sort((a, b) => b.length - a.length), characters: new Set(s.characters) }]),
) as Record<keyof typeof CJK_STOP, { sequences: string[][]; characters: Set<string> }>;

/** A run of CJK characters without its stop sequences and characters: the pieces left, in order. */
export function cjkSegments(run: string): string[] {
  const stop = KANA.test(run) ? CJK_CUT.ja : CJK_CUT.zh;
  const chars = Array.from(run);
  const out: string[] = [];
  let piece = "";
  for (let i = 0; i < chars.length; ) {
    const seq = stop.sequences.find((s) => s.every((c, j) => chars[i + j] === c));
    const len = seq ? seq.length : stop.characters.has(chars[i]!) ? 1 : 0;
    if (len) {
      if (piece) out.push(piece);
      piece = "";
      i += len;
    } else {
      piece += chars[i++];
    }
  }
  if (piece) out.push(piece);
  return out;
}

/** Character pairs of a CJK run (the run itself when it is one character). */
export function cjkPairs(run: string): string[] {
  const chars = Array.from(run);
  if (chars.length === 1) return [chars[0]!];
  const out: string[] = [];
  for (let i = 0; i < chars.length - 1; i++) out.push(chars[i]! + chars[i + 1]!);
  return out;
}

/** Words and CJK runs of a text, in order, lowercased (NFKC). */
function* pieces(text: string): Generator<{ cjk: boolean; text: string }> {
  for (const match of text.normalize("NFKC").toLowerCase().matchAll(WORD)) {
    let run = "";
    let kind = false;
    for (const ch of match[0]) {
      const cjk = CJK.test(ch);
      if (run && cjk !== kind) {
        yield { cjk: kind, text: run };
        run = "";
      }
      kind = cjk;
      run += ch;
    }
    if (run) yield { cjk: kind, text: run };
  }
}

/**
 * Text as its words are read: a Markdown link's web address (`[text](https://…)`, as the page reader writes
 * links) is left out, since a page's links would add the site's name, "https", "www" and path words to every
 * passage that has one; an e-mail address (`[text](mailto:…)`) stays as words, since people search for it.
 */
export const wordsText = (text: string): string =>
  text.replace(/\]\(https?:\/\/(?:[^()\s]|\([^()\s]*\))+\)/gi, "] ").replace(/\]\(mailto:((?:[^()\s]|\([^()\s]*\))+)\)/gi, "] $1 ");

/** The words of a text (see wordsText), CJK runs as character pairs. Every rule that compares words uses these. */
export function searchTokens(text: string): string[] {
  const out: string[] = [];
  for (const p of pieces(wordsText(text))) {
    if (p.cjk) out.push(...cjkPairs(p.text));
    else out.push(p.text);
  }
  return out;
}

/** Text without the addresses of its Markdown links (`[text](https://…)` becomes `[text]`), for its visible length. */
export const withoutLinkTargets = (text: string): string => text.replace(/\]\((?:[^()\s]|\([^()\s]*\))+\)/g, "]");

/** The words a passage is found by. */
export function toSearchText(text: string): string {
  return searchTokens(text).join(" ");
}

const SUFFIXES = ["ations", "ation", "ments", "ment", "ings", "ing", "ions", "ion", "ies", "ed", "es", "ly", "s"];

/**
 * Crude, language-agnostic word-form folding for queries: strip one common
 * suffix so "embedding" also finds "embed" and "embedded". Matching then uses
 * prefix search, which works for many inflected languages without dictionaries.
 */
export function stem(token: string): string {
  if (CJK.test(token) || token.length < 5 || /\d/.test(token)) return token;
  for (const suf of SUFFIXES) {
    if (token.endsWith(suf) && token.length - suf.length >= 4) return token.slice(0, -suf.length);
  }
  return token;
}

/** Whether a query term should match by prefix (non-CJK words of 3+ chars). */
export const isPrefixTerm = (t: string): boolean => !CJK.test(t) && t.length >= 3;

/** The content of a question: folded words without stop words, and CJK pieces without stop characters (each as it was written). */
export interface QueryParts {
  words: string[];
  cjk: string[];
}

/** What a question is about, for judging how well a passage fits it (the stop lists of every language, see stopwords.ts). */
export function queryParts(question: string): QueryParts {
  const words: string[] = [];
  const cjk: string[] = [];
  for (const p of pieces(question)) {
    if (p.cjk) cjk.push(...cjkSegments(p.text));
    else if (!TOPIC_STOP.has(p.text) && !TOPIC_STOP.has(stripAccents(p.text)) && (p.text.length >= 2 || /\d/.test(p.text))) words.push(stem(p.text));
  }
  return { words, cjk };
}

/** Distinct, meaningful, folded query terms for the keyword search (max 32). */
export function queryTokens(question: string): string[] {
  const seen = new Set<string>();
  for (const t of searchTokens(question)) {
    if (SEARCH_STOP.has(t)) continue;
    if (t.length < 2 && !CJK.test(t) && !/\d/.test(t)) continue;
    seen.add(stem(t));
    if (seen.size >= 32) break;
  }
  return [...seen];
}

/**
 * True when any document token matches the query term: exact for CJK; for words, by prefix
 * ("embed" finds "embedding") or, for terms of 4+ letters, as the end of a compound
 * ("site" finds "website", "zahlung" finds "rechnungszahlung").
 */
export function termMatches(term: string, docTokens: Set<string>): boolean {
  if (docTokens.has(term)) return true;
  if (!isPrefixTerm(term)) return false;
  const tail = term.length >= 4;
  for (const d of docTokens) if (d.startsWith(term) || (tail && d.endsWith(term))) return true;
  return false;
}

/** OR query for to_tsquery('simple', ...). Terms contain only letters/digits, so this is injection-safe. */
export function toTsQuery(tokens: string[]): string | null {
  const safe = tokens.filter((t) => /^[\p{L}\p{N}]+$/u.test(t));
  return safe.length ? safe.map((t) => (isPrefixTerm(t) ? `${t}:*` : t)).join(" | ") : null;
}
