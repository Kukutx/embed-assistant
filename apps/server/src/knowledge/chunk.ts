export interface Chunk {
  heading: string | null;
  content: string;
}

/**
 * How documents are cut into passages and what each passage stores. Raise it with any change to either: it is part
 * of every document's hash and of what a sync's validators belong to (ingest.ts), so every document is chunked again
 * once, also those of sources that answer 304 Not Modified. 1: until 1.0.45 (not in the hash); 2: pre-release builds
 * of 1.0.46 only; 3: 1.0.46 (from 1.0.45 one rebuild either way; passages whose text is unchanged keep their vectors).
 */
export const CHUNKER_VERSION = 3;

/** The heading each page of a PDF is put under (extract.ts), so a passage's heading path says its page. */
export const pdfPageHeading = (n: number) => `Page ${n}`;
const PDF_PAGE = /^Page (\d+)$/u;

/** The page of a PDF a passage is on: the part of its heading path that pdfPageHeading wrote; null for none. */
export function pdfPageOf(heading: string | null | undefined): number | null {
  for (const part of heading?.split(" › ") ?? []) {
    const m = PDF_PAGE.exec(part.trim());
    if (m) return Number(m[1]);
  }
  return null;
}

const TARGET = 1100;
const MAX = 1600;
/** A piece shorter than this is not left as a passage of its own before a sentence that does not fit beside it. */
const SHORT = 200;

interface Heading {
  level: number;
  text: string;
  /** The lines between this heading and the next. */
  body: string[];
}

const hasText = (lines: string[]) => lines.some((l) => l.trim());
/** Text as compared with a heading: spacing collapsed, any case. */
const same = (a: string, b: string) => a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Split markdown-ish text into retrieval chunks of ~1k characters, never
 * across a heading, carrying the nearest heading path as context.
 */
export function chunkText(text: string, title: string): Chunk[] {
  const intro: string[] = [];
  const heads: Heading[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const h = /^(#{1,6})\s+(.*)$/.exec(line.trim());
    if (h) heads.push({ level: h[1]!.length, text: h[2]!.trim(), body: [] });
    else (heads.at(-1)?.body ?? intro).push(line);
  }
  const parent = outline(heads);
  const path = (i: number): string => (parent[i]! >= 0 ? `${path(parent[i]!)} › ${heads[i]!.text}` : heads[i]!.text);
  const sections = placeSections(heads, parent, intro, path, title);

  const chunks: Chunk[] = [];
  for (const s of sections) {
    const paragraphs = s.parts
      .join("\n\n")
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .flatMap((p) => (p.length > MAX ? splitLong(p) : [p]));
    let buf = "";
    for (const p of paragraphs) {
      if (buf && buf.length + p.length + 2 > TARGET) {
        chunks.push({ heading: s.heading ?? title, content: buf });
        buf = "";
      }
      buf = buf ? `${buf}\n\n${p}` : p;
    }
    if (buf) chunks.push({ heading: s.heading ?? title, content: buf });
  }
  return chunks;
}

/**
 * Each heading's parent (an index into `heads`, -1 for none). A heading's parent is the nearest one before it of a
 * shallower level, as in any outline, with one exception for headings a page component writes at its own fixed
 * levels inside a section (a timeline's h3 dates and h4 steps inside an h5 «Tempi e scadenze»).
 *
 * After a heading X of level L under a parent of level P, where L is already the level of the parent's sections (an
 * earlier heading of level L has the same parent), a heading of a level between P+1 and L (shallower than X, yet
 * deeper than any section of X's parent should start) is out of place. When a heading of level L comes back
 * before any of level P+1 or shallower, the out-of-place headings belonged to X's section, and the one that comes
 * back follows X under X's parent instead of standing below them. Without that return, or with a heading of level P+1
 * (an ordinary new section), the usual outline holds. When X has no text of its own (the out-of-place headings follow
 * it at once), they are its content and go under it; otherwise they keep their usual places, so a misreading never
 * makes one heading the parent of another, it can only leave one out of a path.
 */
function outline(heads: Heading[]): number[] {
  const parent = heads.map(() => -1);
  // Levels as compared: a run moved under its section is moved below that section's level.
  const level = heads.map((h) => h.level);
  // A heading without a parent stands under the document's shallowest level.
  const top = level.reduce((a, b) => Math.min(a, b), 7) - 1;
  /** A heading that ends a run of out-of-place headings, and the parent it goes back to. */
  const backTo = new Map<number, number>();
  /** How many children of each heading (-1: the top) have each level. */
  const levels = new Map<number, Map<number, number>>();
  let runEnd = -1;
  const stack: number[] = [];
  for (let i = 0; i < heads.length; i++) {
    const back = backTo.get(i);
    if (back !== undefined) {
      while (stack.length && stack.at(-1) !== back) stack.pop();
    } else {
      let x = -1;
      while (stack.length && level[stack.at(-1)!]! >= level[i]!) x = stack.pop()!;
      if (x >= 0 && i > runEnd) {
        const p = stack.at(-1) ?? -1;
        const under = p >= 0 ? level[p]! : top;
        const L = heads[x]!.level;
        // X's level counts as the sections' level only after an earlier sibling of that level: a first deeper heading
        // is often a box or subtitle before the real sections (a category page's h4 box before its h3 list).
        // x is p's latest child: an earlier one of level L makes two.
        const established = (levels.get(p)?.get(L) ?? 0) >= 2;
        if (established && under + 1 < heads[i]!.level && heads[i]!.level < L) {
          let j = i + 1;
          while (j < heads.length && heads[j]!.level !== L && heads[j]!.level > under + 1) j++;
          if (j < heads.length && heads[j]!.level === L) {
            backTo.set(j, p);
            runEnd = j - 1;
            if (x === i - 1 && !hasText(heads[x]!.body)) {
              const shallowest = level.slice(i, j).reduce((a, b) => Math.min(a, b));
              for (let k = i; k < j; k++) level[k] = heads[k]!.level + L + 1 - shallowest;
              stack.push(x);
            }
          }
        }
      }
    }
    parent[i] = stack.at(-1) ?? -1;
    const own = levels.get(parent[i]!) ?? new Map<number, number>();
    own.set(heads[i]!.level, (own.get(heads[i]!.level) ?? 0) + 1);
    levels.set(parent[i]!, own);
    stack.push(i);
  }
  return parent;
}

/**
 * The sections with text, in order, each with its heading path and its text. A heading with no text under it and no
 * heading below it (a card whose title is the content: a cost, a place, an address, a file, a step) is read as a line
 * of text of the section it sits in, as a paragraph there would be: «Costi › GRATUITO» is the costs section saying
 * «GRATUITO». So its words are kept under the heading they belong to. A line that repeats its section's heading (or,
 * at the top, the document's title) adds nothing and is left out, so no passage is its own heading alone.
 */
function placeSections(heads: Heading[], parent: number[], intro: string[], path: (i: number) => string, title: string): { heading: string | null; parts: string[] }[] {
  const lines = heads.map((): string[] => []);
  const introLines: string[] = [];
  const parentOf = new Set(parent);
  heads.forEach((h, i) => {
    if (hasText(h.body) || parentOf.has(i)) return;
    const p = parent[i]!;
    if (same(h.text, p >= 0 ? heads[p]!.text : title)) return;
    (p >= 0 ? lines[p]! : introLines).push(h.text);
  });
  return [{ heading: null as string | null, parts: [intro.join("\n"), ...introLines] }, ...heads.map((h, i) => ({ heading: path(i), parts: [h.body.join("\n"), ...lines[i]!] }))].filter(
    (s) => s.parts.some((x) => x.trim()),
  );
}

// Long paragraphs are read by scans over the text itself: a pattern that repeats a group runs out of stack on a
// sentence or an address of millions of characters, and a copy of the text, or a list of its sentences or words, grows
// with the count of pieces, so a paragraph of millions of tiny ones would fill the memory.

/** A space as `\s` reads it. */
const isSpace = (c: number) =>
  c === 0x20 || (c >= 0x09 && c <= 0x0d) || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
/** . ! ? */
const isMark = (c: number) => c === 0x2e || c === 0x21 || c === 0x3f;
/** 。！？ */
const isCjkMark = (c: number) => c === 0x3002 || c === 0xff01 || c === 0xff1f;
/** A character of a link's address: not past the end (NaN), not a parenthesis, not a space. */
const plain = (c: number) => c === c && c !== 0x28 && c !== 0x29 && !isSpace(c);

/**
 * The end of a Markdown link `[text](address)` that starts at `i`, as the page reader writes it (the address as in
 * withoutLinkTargets: no spaces, one level of parentheses), or -1.
 */
function linkEnd(p: string, i: number): number {
  let j = i + 1;
  for (let c = p.charCodeAt(j); j < p.length && c !== 0x5b && c !== 0x5d && c !== 0x0a; c = p.charCodeAt(++j));
  if (p.charCodeAt(j) !== 0x5d || p.charCodeAt(j + 1) !== 0x28) return -1;
  let k = j + 2;
  let parts = 0;
  for (;;) {
    if (plain(p.charCodeAt(k))) k++;
    else if (p.charCodeAt(k) === 0x28) {
      let m = k + 1;
      while (plain(p.charCodeAt(m))) m++;
      if (p.charCodeAt(m) !== 0x29) break;
      k = m + 1;
    } else break;
    parts++;
  }
  return parts && p.charCodeAt(k) === 0x29 ? k + 1 : -1;
}

/**
 * A paragraph longer than MAX in pieces of about TARGET: between sentences, else at spaces, so never inside a word, an
 * address or a link (a cut there would show half an address and give search its pieces). A link counts as one word:
 * one longer than TARGET is a piece of its own. Only a run without any space longer than TARGET (a long code, CJK text
 * without punctuation) is cut anywhere, as before.
 */
function splitLong(p: string): string[] {
  const n = p.length;
  const at = (i: number) => p.charCodeAt(i);
  /** The end of the link, or of the character U+E000 or U+E001 (an icon font's), at i, each one word; else -1. */
  const unitEnd = (i: number) => (at(i) === 0x5b ? linkEnd(p, i) : at(i) === 0xe000 || at(i) === 0xe001 ? i + 1 : -1);
  // A sentence ends at . ! ? followed by a space (not inside 1.250,00, art.5, an e-mail or an address), or at CJK
  // marks, never inside a link; at the end of the text it ends anyway.
  const ends = (i: number) => isCjkMark(at(i)) || (isMark(at(i)) && isSpace(at(i + 1)));
  /** The end of the sentence that starts at i, with the spaces after it. Marks with nothing before them are one too. */
  const sentenceEnd = (i: number) => {
    if (ends(i)) {
      while (i < n && (isMark(at(i)) || isCjkMark(at(i)))) i++;
    } else {
      while (i < n && !ends(i)) {
        const link = at(i) === 0x5b ? linkEnd(p, i) : -1;
        i = link > 0 ? link : i + 1;
      }
      if (isMark(at(i))) i++;
      else while (i < n && isCjkMark(at(i))) i++;
    }
    while (i < n && isSpace(at(i))) i++;
    return i;
  };
  const out: string[] = [];
  // The piece being filled, p.slice(from, to): it always grows by what follows it.
  let from = 0;
  let to = 0;
  const add = (start: number, end: number) => {
    if (from === to) from = start;
    to = end;
  };
  const flush = () => {
    const piece = p.slice(from, to).trim();
    if (piece) out.push(piece);
    from = to;
  };
  for (let start = 0, end = 0; start < n; start = end) {
    end = sentenceEnd(start);
    // A piece is closed before a sentence that would take it past TARGET, unless it is short: then it goes with the
    // sentence when both fit within MAX, or with the first words of a sentence longer than MAX, cut word by word.
    const short = to - from < SHORT && (end - start > MAX || to - from + end - start <= MAX);
    if (to > from && to - from + end - start > TARGET && !short) flush();
    if (end - start <= MAX) {
      add(start, end);
      continue;
    }
    // A sentence longer than MAX: word by word (a link is one word), cut at the spaces.
    for (let i = start, j = start; i < end; i = j) {
      const space = isSpace(at(i));
      const unit = space ? -1 : unitEnd(i);
      j = i + 1;
      if (space) while (j < end && isSpace(at(j))) j++;
      else if (unit > 0) j = unit;
      else while (j < end && !isSpace(at(j)) && unitEnd(j) < 0) j++;
      if (to > from && to - from + j - i > TARGET && !space) flush();
      if (unit < 0 && !space && j - i > TARGET) {
        flush();
        for (let k = i; k < j; k += TARGET) out.push(p.slice(k, Math.min(k + TARGET, j)));
      } else if (to > from || !space) add(i, j);
    }
  }
  flush();
  return out;
}
