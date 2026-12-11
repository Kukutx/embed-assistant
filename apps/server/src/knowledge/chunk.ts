export interface Chunk {
  heading: string | null;
  content: string;
}

/**
 * How documents are cut into passages and what each passage stores. Raise it with any change to either: it is part
 * of every document's hash and of what a sync's validators belong to (ingest.ts), so every document is chunked again
 * once, also those of sources that answer 304 Not Modified. 1: until 1.0.45 (not in the hash); 2: 1.0.46.
 */
export const CHUNKER_VERSION = 2;

const TARGET = 1100;
const MAX = 1600;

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

// Long paragraphs are read by scans, not by patterns that repeat a group: such a pattern runs out of stack on a sentence
// or an address of millions of characters, and the whole document then fails to be read.

/** A space as `\s` reads it. */
const isSpace = (c: number) =>
  c === 0x20 || (c >= 0x09 && c <= 0x0d) || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
/** . ! ? */
const isMark = (c: number) => c === 0x2e || c === 0x21 || c === 0x3f;
/** 。！？ */
const isCjkMark = (c: number) => c === 0x3002 || c === 0xff01 || c === 0xff1f;

/**
 * The end of a Markdown link `[text](address)` that starts at `i`, as the page reader writes it (the address as in
 * withoutLinkTargets: no spaces, one level of parentheses), or -1.
 */
function linkEnd(p: string, i: number): number {
  let j = i + 1;
  for (let c = p.charCodeAt(j); j < p.length && c !== 0x5b && c !== 0x5d && c !== 0x0a; c = p.charCodeAt(++j));
  if (p.charCodeAt(j) !== 0x5d || p.charCodeAt(j + 1) !== 0x28) return -1;
  // Not past the end (NaN), not a parenthesis, not a space.
  const plain = (c: number) => c === c && c !== 0x28 && c !== 0x29 && !isSpace(c);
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

/** Each link, and each character the stand-ins are made of, replaced by `stand`. */
function maskLinks(p: string, stand: (link: string) => string): string {
  const out: string[] = [];
  let last = 0;
  for (let i = 0; i < p.length; i++) {
    const c = p.charCodeAt(i);
    const end = c === 0x5b ? linkEnd(p, i) : c === 0xe000 || c === 0xe001 ? i + 1 : -1;
    if (end < 0) continue;
    out.push(p.slice(last, i), stand(p.slice(i, end)));
    last = end;
    i = end - 1;
  }
  out.push(p.slice(last));
  return out.join("");
}

/**
 * The sentences of a text, each with the spaces after it, together the whole text. A sentence ends at . ! ? followed
 * by a space or the end (not inside 1.250,00, art.5, an e-mail or an address), or at CJK marks; marks with nothing
 * before them are a piece of their own, so no text is lost.
 */
function sentences(s: string): string[] {
  const n = s.length;
  // At the end of the text a sentence ends anyway.
  const ends = (i: number) => {
    const c = s.charCodeAt(i);
    return isCjkMark(c) || (isMark(c) && isSpace(s.charCodeAt(i + 1)));
  };
  const out: string[] = [];
  for (let i = 0; i < n; ) {
    const start = i;
    if (ends(i)) {
      while (i < n && (isMark(s.charCodeAt(i)) || isCjkMark(s.charCodeAt(i)))) i++;
    } else {
      while (i < n && !ends(i)) i++;
      if (isMark(s.charCodeAt(i))) i++;
      else while (i < n && isCjkMark(s.charCodeAt(i))) i++;
    }
    while (i < n && isSpace(s.charCodeAt(i))) i++;
    out.push(s.slice(start, i));
  }
  return out;
}

/**
 * A paragraph longer than MAX in pieces of about TARGET: between sentences, else at spaces, so never inside a word, an
 * address or a link (a cut there would show half an address and give search its pieces). A link counts as one word:
 * one longer than TARGET is a piece of its own. Only a run without any space longer than TARGET (a long code, CJK text
 * without punctuation) is cut anywhere, as before.
 */
function splitLong(p: string): string[] {
  // Each link stands in as a token without spaces or sentence marks, put back at the end; so does each character the
  // stand-ins are made of that the text already holds (an icon font's), so it comes back as it was.
  const links: string[] = [];
  const masked = maskLinks(p, (m) => `\uE000${links.push(m) - 1}\uE001`);
  const restore = (s: string) => s.replace(/\uE000(\d+)\uE001/g, (m, i: string) => links[Number(i)] ?? m);
  const size = (s: string) => restore(s).length;
  const out: string[] = [];
  let buf = "";
  // size(buf), kept as buf grows: each piece added holds whole stand-ins, so the sizes add up.
  let bufSize = 0;
  const add = (s: string, n: number) => {
    buf += s;
    bufSize += n;
  };
  const flush = () => {
    if (buf.trim()) out.push(restore(buf.trim()));
    buf = "";
    bufSize = 0;
  };
  for (const s of sentences(masked)) {
    const sentence = size(s);
    if (buf && bufSize + sentence > TARGET) flush();
    if (sentence <= MAX) {
      add(s, sentence);
      continue;
    }
    // A sentence longer than MAX: word by word (a link is one word), cut at the spaces.
    for (const w of s.match(/\uE000\d+\uE001|\s+|[^\s\uE000]+/g) ?? []) {
      const word = size(w);
      if (buf && bufSize + word > TARGET && !/^\s+$/.test(w)) flush();
      if (!w.startsWith("\uE000") && w.trim() && w.length > TARGET) {
        flush();
        for (let i = 0; i < w.length; i += TARGET) out.push(w.slice(i, i + TARGET));
        continue;
      }
      if (buf || w.trim()) add(w, word);
    }
  }
  flush();
  return out;
}
