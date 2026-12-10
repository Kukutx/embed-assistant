import { toSearchText } from "./tokenize.js";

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

/**
 * What keyword search indexes for a chunk: the document's title, its heading path and its text, with each word of the
 * title once. A heading path often starts with the title (a page's h1, or the title itself for a chunk without a
 * heading), and title words counted twice made every section of a page match a question naming the page alike.
 */
export function chunkSearchText(title: string, heading: string | null, content: string): string {
  // Each part indexed as all search text is (toSearchText), so its rules hold here too.
  const words = (s: string) => toSearchText(s).split(" ").filter(Boolean);
  const head = words(heading ?? "");
  const inHead = new Set(head);
  return [...words(title).filter((t) => !inHead.has(t)), ...head, ...words(content)].join(" ");
}

interface Heading {
  level: number;
  text: string;
  /** The lines between this heading and the next. */
  body: string[];
}

const hasText = (lines: string[]) => lines.some((l) => l.trim());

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
 * After a heading X of level L under a parent of level P, a heading of a level between P+1 and L (shallower than X,
 * yet deeper than any section of X's parent should start) is out of place. When a heading of level L comes back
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
        if (under + 1 < heads[i]!.level && heads[i]!.level < L) {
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
    stack.push(i);
  }
  return parent;
}

/**
 * The sections with text, in order, each with its heading path and its text. A heading with no text under it and no
 * heading below it (a card whose title is the content: a cost, a place, an address, a file, a step) is read as a line
 * of text of the section it sits in, as a paragraph there would be: «Costi › GRATUITO» is the costs section saying
 * «GRATUITO». So its words are kept under the heading they belong to, and no passage is its own heading alone (the
 * document's title as its only heading, with nothing under it, makes no passage).
 */
function placeSections(heads: Heading[], parent: number[], intro: string[], path: (i: number) => string, title: string): { heading: string | null; parts: string[] }[] {
  const lines = heads.map((): string[] => []);
  const introLines: string[] = [];
  const parentOf = new Set(parent);
  heads.forEach((h, i) => {
    if (hasText(h.body) || parentOf.has(i)) return;
    const p = parent[i]!;
    if (p < 0 && h.text.toLowerCase() === title.trim().toLowerCase()) return;
    (p >= 0 ? lines[p]! : introLines).push(h.text);
  });
  return [{ heading: null as string | null, parts: [intro.join("\n"), ...introLines] }, ...heads.map((h, i) => ({ heading: path(i), parts: [h.body.join("\n"), ...lines[i]!] }))].filter(
    (s) => s.parts.some((x) => x.trim()),
  );
}

function splitLong(p: string): string[] {
  const sentences = p.match(/[^.!?。！？]+[.!?。！？]*\s*/g) ?? [p];
  const out: string[] = [];
  let buf = "";
  for (const s of sentences) {
    if (buf && buf.length + s.length > TARGET) {
      out.push(buf.trim());
      buf = "";
    }
    if (s.length > MAX) {
      for (let i = 0; i < s.length; i += TARGET) out.push(s.slice(i, i + TARGET).trim());
      continue;
    }
    buf += s;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}
