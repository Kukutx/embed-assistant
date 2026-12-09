/**
 * Small, safe Markdown renderer that builds DOM nodes directly (never innerHTML),
 * so model output cannot inject markup or scripts. Supports what assistants
 * actually produce: paragraphs, headings, lists, quotes, fenced code, tables,
 * emphasis, inline code, links, and citation markers like [1].
 * Tolerates incomplete input while an answer is still streaming.
 */

export interface RenderOptions {
  /** Build the element for a citation marker [n]; return null to render it as text. */
  citation?: (n: number) => Node | null;
  /** Finish a link (target, icons...). Default: opens in a new tab. */
  link?: (a: HTMLAnchorElement) => void;
  /** Accessible names of the scrollable table and code regions. */
  labels?: { table?: string; code?: string };
  /** Heading level of the answer's top heading (default 3: under the panel's h2). */
  headingLevel?: number;
}

const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

export function safeUrl(raw: string): string | null {
  try {
    const u = new URL(raw, "https://invalid.example/");
    if (!SAFE_PROTOCOLS.has(u.protocol) || u.hostname === "invalid.example") return null;
    return u.href;
  } catch {
    return null;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

// Code spans are cut out first (see protectCode), so this pattern never sees backticks as syntax.
// Links and images: the address may hold one level of parentheses ("…/Foo_(bar)").
const INLINE =
  /\*\*([\s\S]+?)\*\*|\*([^*\s](?:[\s\S]*?[^*\s])?)\*|(!?)\[([^\]\n]*)\]\(((?:[^()\s\uE000]|\([^()\s\uE000]*\))+)(?:\s+"[^"]*")?\)|\[(\d{1,2})\]|(https?:\/\/[^\s<>()\uE000]*[^\s<>().,;:!?'"*\uE000])/g;
/** One link with text, maybe bold, maybe followed by its citations and a period. */
const LINK_ONLY = String.raw`(?<b>\*\*)?\[[^\]\n]+\]\((?:[^()\s]|\([^()\s]*\))+(?:\s+"[^"]*")?\)\k<b>(?:\s*\[\d{1,2}\])*\.?`;
/** A whole paragraph that is one link: the answer's action. */
const ACTION_LINK = new RegExp(`^${LINK_ONLY}$`);
/** A paragraph that ends with a colon, then one link ("Book here: [Book](…) [1]"). */
const AFTER_COLON = new RegExp(String.raw`[:\uff1a](?:\*\*)?\s*(${LINK_ONLY})$`);
/** A link or a bare address. */
const HAS_LINK = /\]\(|https?:\/\//;
/** A bare web address, as INLINE finds it. */
const BARE_URL = /https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"*]/g;
/** Another citation marker right after one, maybe after a comma (not a link's text). Sticky: read from where the last one ended. */
const NEXT_CITE = /([,;\s]*)\[(\d{1,2})\](?!\()/y;
/** Punctuation kept on the line of the markers before it. Sticky. */
const CITE_TAIL = /[.,;:!?)\]\xbb\u201d\u2019\u3001\u3002\uff01\uff09\uff0c\uff1a\uff1b\uff1f]+/y;
/** Most characters of the word before a marker kept on its line (a whole long word could overflow a phone screen). */
const CITE_WORD = 12;
/** Markers kept together at most: the ones after them start a group of their own. */
const CITE_MOST = 4;
/** Scripts written without spaces, which break between any two characters: two of them are enough. */
const NO_SPACES = /[\u3040-\u9fff\uac00-\ud7af\uff00-\uffef]/;
/** What the end of a word kept with its marker is made of: letters, accents, digits, punctuation (no symbol, no emoji). */
const WORD = /[\p{L}\p{M}\p{N}\p{P}]/u;
/** Never cut before these: they join the character before (accents, vowel signs, Hangul vowels and finals, sound marks). */
const JOINS_BEFORE = /[\p{M}\u0e33\u0eb3\u1160-\u11ff\ud7b0-\ud7ff\uff9e\uff9f]/u;
/** Nor after these: they join the character after (joiners, Indic viramas, Hangul initials, signs before a number). */
const JOINS_AFTER = /[\u200c\u200d\u094d\u09cd\u0acd\u0b4d\u0c4d\u0d4d\u1100-\u115f\ua960-\ua97f\u0600-\u0605\u06dd\u070f\u0890\u0891\u08e2\u0d4e]/;
/** Placeholder of a code span:  index . */
const CODE_MARK = /\uE000(\d+)\uE001/g;

/**
 * Replaces code spans with placeholders in one linear pass. A regex for code spans takes
 * cubic time on long runs of backticks, and the answer is rendered again on every delta.
 */
function protectCode(text: string, codes: string[]): string {
  const runs: { at: number; len: number }[] = [];
  for (let i = text.indexOf("`"); i >= 0; i = text.indexOf("`", i)) {
    let j = i;
    while (text[j] === "`") j++;
    runs.push({ at: i, len: j - i });
    i = j;
  }
  if (!runs.length) return text;
  // next[k]: the next run with the same length as run k.
  const next = new Array<number>(runs.length).fill(-1);
  const seen = new Map<number, number>();
  for (let k = runs.length - 1; k >= 0; k--) {
    next[k] = seen.get(runs[k]!.len) ?? -1;
    seen.set(runs[k]!.len, k);
  }
  let out = "";
  let last = 0;
  for (let k = 0; k < runs.length; k++) {
    const close = next[k]!;
    if (close < 0) continue;
    const open = runs[k]!;
    const end = runs[close]!;
    const code = text.slice(open.at + open.len, end.at);
    out += `${text.slice(last, open.at)}\uE000${codes.length}\uE001`;
    codes.push(code.replace(/^ ([\s\S]*) $/, "$1"));
    last = end.at + end.len;
    k = close;
  }
  return out + text.slice(last);
}

/** Text with code placeholders turned back into <code> elements. */
function appendText(text: string, parent: Node, codes: string[]): void {
  let last = 0;
  for (const m of text.matchAll(CODE_MARK)) {
    if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    const code = el("code");
    code.textContent = codes[Number(m[1])] ?? "";
    parent.appendChild(code);
    last = m.index + m[0].length;
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

const COMMON_TLDS = /\.(it|eu|com|org|net|gov|edu|info|io|uk|de|fr|es|ch)$/i;

/** The host a link's visible text names ("www.example.org/pagamenti" → example.org), or null. */
function claimedHost(label: string): string | null {
  const text = label.replace(/[*_`]/g, "").trim();
  if (/^[^\s@/]+@[^\s@/]+\.[a-z]{2,}$/i.test(text)) return `mailto:${text.toLowerCase()}`;
  const m = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:[/?#]\S*)?$/i.exec(text);
  if (!m) return null;
  const host = m[1]!.toLowerCase();
  // A bare "name.ext" is a domain only with a scheme, "www." or a common top-level domain ("modulo.pdf" is not).
  return /^(https?:\/\/|www\.)/i.test(text) || COMMON_TLDS.test(host) ? host.replace(/^www\./, "") : null;
}

/** Percent-decoded text; null when an escape is malformed. */
function decoded(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/** False when the text looks like an address (a URL, a domain, an e-mail) other than the real one. */
function honestLabel(label: string, href: string): boolean {
  const claimed = claimedHost(label);
  if (!claimed) return true;
  const u = new URL(href);
  if (claimed.startsWith("mailto:")) return u.protocol === "mailto:" && decoded(u.pathname)?.toLowerCase() === claimed.slice(7);
  if (u.protocol === "mailto:") return false;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  return host === claimed || host.endsWith(`.${claimed}`);
}

/** Longest path a link's text shows in full; a longer one keeps only its last part. */
const SHORT_PATH = 48;

/**
 * A readable address for a link's text: host and path, without scheme, "www.", query or fragment
 * ("https://www.example.org/prenota?id=4" → "example.org/prenota"). The link keeps the full address.
 */
export function shortUrl(href: string): string {
  const u = new URL(href);
  if (u.protocol === "mailto:") return href.slice(7).split("?")[0]!;
  const host = u.host.replace(/^www\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  const path = parts.join("/");
  if (!path) return host;
  if (path.length <= SHORT_PATH) return `${host}/${path}`;
  const last = parts.at(-1)!;
  return `${host}/…/${last.length > SHORT_PATH ? `${last.slice(0, SHORT_PATH - 1)}…` : last}`;
}

function finishLink(a: HTMLAnchorElement, opts: RenderOptions): void {
  if (opts.link) return opts.link(a);
  a.target = "_blank";
  a.rel = "noopener noreferrer nofollow";
}

export function renderInline(text: string, parent: Node, opts: RenderOptions): void {
  const codes: string[] = [];
  inline(protectCode(text.replace(/[\uE000\uE001]/g, ""), codes), parent, opts, codes);
}

function inline(text: string, parent: Node, opts: RenderOptions, codes: string[]): void {
  let last = 0;
  const re = new RegExp(INLINE.source, "g");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) appendText(text.slice(last, m.index), parent, codes);
    last = m.index + m[0].length;
    if (m[1] !== undefined) {
      const b = el("strong");
      inline(m[1], b, opts, codes);
      parent.appendChild(b);
    } else if (m[2] !== undefined) {
      const i = el("em");
      inline(m[2], i, opts, codes);
      parent.appendChild(i);
    } else if (m[4] !== undefined && m[5] !== undefined) {
      // An image is never loaded (tracking, unknown hosts): it becomes a link named by its text.
      const href = safeUrl(m[5]);
      const text = m[4].trim();
      if (href) {
        const a = el("a");
        a.href = href;
        const label = text.replace(CODE_MARK, (_, n: string) => codes[Number(n)] ?? "");
        // Text that names another address (or no text) shows the real one instead.
        if (label && honestLabel(label, href)) inline(text, a, opts, codes);
        else a.textContent = shortUrl(href);
        finishLink(a, opts);
        parent.appendChild(a);
      } else {
        // An address that is not allowed (data:, javascript:…): its text only.
        inline(text, parent, opts, codes);
      }
    } else if (m[6] !== undefined) {
      const node = opts.citation?.(Number(m[6]));
      if (node) {
        const s = citeGroup(parent.lastChild, node);
        // The markers right after it, then the punctuation after them ("17 [1][2]." never leaves "." alone).
        for (let r, n = 1; n < CITE_MOST && ((NEXT_CITE.lastIndex = last), (r = NEXT_CITE.exec(text))); n++) {
          const more = opts.citation!(Number(r[2]));
          if (!more) break;
          s.append(r[1]!, more);
          last = r.index + r[0].length;
        }
        CITE_TAIL.lastIndex = last;
        const tail = CITE_TAIL.exec(text)?.[0] ?? "";
        s.append(tail);
        parent.appendChild(s);
        re.lastIndex = last += tail.length;
      } else parent.appendChild(document.createTextNode(m[0]));
    } else if (m[7] !== undefined) {
      const href = safeUrl(m[7]);
      if (href) {
        const a = el("a");
        a.href = href;
        // A bare address shows its readable part, not its parameters.
        a.textContent = shortUrl(href);
        finishLink(a, opts);
        parent.appendChild(a);
      } else parent.appendChild(document.createTextNode(m[7]));
    }
  }
  if (last < text.length) appendText(text.slice(last), parent, codes);
}

/**
 * One line for a citation marker and the end of the word before it, when that is plain text (not code or a link),
 * so a number never starts a line. Reads only a few characters back: rendering stays linear on every delta.
 */
function citeGroup(prev: ChildNode | null, node: Node): HTMLSpanElement {
  const s = el("span");
  s.style.whiteSpace = "nowrap";
  if (prev instanceof Text) {
    const d = prev.data;
    let i = d.length;
    while (i && /\s/.test(d[i - 1]!)) i--;
    let j = i;
    const most = NO_SPACES.test(d[i - 1] ?? "") ? 2 : CITE_WORD;
    while (j && i - j < most && WORD.test(d[j - 1]!)) j--;
    // Only where one character ends and the next begins: a letter with its accent, or an emoji, stays whole.
    while (j < i && (JOINS_BEFORE.test(d[j]!) || JOINS_AFTER.test(d[j - 1] ?? ""))) j++;
    if (j < i) s.append(prev.splitText(j));
  }
  s.append(node);
  return s;
}

const isFence = (l: string) => /^\s*(```|~~~)/.test(l);
const isHeading = (l: string) => /^\s{0,3}#{1,6}\s+/.test(l);
const isBullet = (l: string) => /^\s*[-*+]\s+/.test(l);
const isOrdered = (l: string) => /^\s*\d{1,3}[.)]\s+/.test(l);
const isQuote = (l: string) => /^\s*>/.test(l);
const isRule = (l: string) => /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(l);
const isTableSep = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
const splitRow = (l: string) =>
  l
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
const headingMarks = (l: string) => /^\s*(#+)/.exec(l)![1]!.length;

/** A focusable, named region that can scroll sideways (tables, code). */
function region<T extends HTMLElement>(e: T, label: string): T {
  e.tabIndex = 0;
  e.setAttribute("role", "region");
  e.setAttribute("aria-label", label);
  return e;
}

export function renderMarkdown(src: string, opts: RenderOptions = {}): DocumentFragment {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  // The answer's biggest heading gets `headingLevel`, the others follow, so levels never skip.
  let top = 6;
  let fenced = false;
  for (const l of lines) {
    if (isFence(l)) fenced = !fenced;
    else if (!fenced && isHeading(l)) top = Math.min(top, headingMarks(l));
  }
  const base = Math.min(6, Math.max(1, opts.headingLevel ?? 3));
  return blocks(lines, opts, (n) => Math.min(6, base + n - top));
}

/** `inList`: inside a list item, where a link never shows as a button. */
function blocks(lines: string[], opts: RenderOptions, level: (marks: number) => number, inList = false): DocumentFragment {
  const frag = document.createDocumentFragment();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (isFence(line)) {
      const fence = line.trim().slice(0, 3);
      const lang = line.trim().slice(3).trim().split(/\s/)[0] ?? "";
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence)) body.push(lines[i++]!);
      i++; // closing fence (or end of streaming input)
      const pre = region(el("pre"), opts.labels?.code ?? "Code");
      const code = el("code");
      if (lang) code.dataset.lang = lang.replace(/[^\w+-]/g, "");
      code.textContent = body.join("\n");
      pre.appendChild(code);
      frag.appendChild(pre);
      continue;
    }
    if (isHeading(line)) {
      const h = el(`h${level(headingMarks(line))}` as "h3");
      renderInline(line.replace(/^\s*#+\s+/, "").replace(/\s+#+\s*$/, ""), h, opts);
      frag.appendChild(h);
      i++;
      continue;
    }
    if (isRule(line)) {
      frag.appendChild(el("hr"));
      i++;
      continue;
    }
    if (isQuote(line)) {
      const body: string[] = [];
      while (i < lines.length && isQuote(lines[i]!)) body.push(lines[i++]!.replace(/^\s*>\s?/, ""));
      const q = el("blockquote");
      q.appendChild(blocks(body, opts, level, inList));
      frag.appendChild(q);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]!)) {
      const table = el("table");
      const head = el("thead");
      const tr = el("tr");
      for (const cell of splitRow(line)) {
        const th = el("th");
        th.scope = "col";
        renderInline(cell, th, opts);
        tr.appendChild(th);
      }
      head.appendChild(tr);
      table.appendChild(head);
      const tbody = el("tbody");
      i += 2;
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) {
        const row = el("tr");
        for (const cell of splitRow(lines[i]!)) {
          const td = el("td");
          renderInline(cell, td, opts);
          row.appendChild(td);
        }
        tbody.appendChild(row);
        i++;
      }
      table.appendChild(tbody);
      const wrap = region(el("div", "ga-table"), opts.labels?.table ?? "Table");
      wrap.appendChild(table);
      frag.appendChild(wrap);
      continue;
    }
    if (isBullet(line) || isOrdered(line)) {
      const ordered = isOrdered(line);
      const list = el(ordered ? "ol" : "ul");
      if (ordered) {
        const start = Number(/^\s*(\d+)/.exec(line)![1]);
        if (start !== 1) (list as HTMLOListElement).start = start;
      }
      const baseIndent = /^\s*/.exec(line)![0].length;
      let item: HTMLLIElement | null = null;
      let itemLines: string[] = [];
      const flushItem = () => {
        if (!item) return;
        const content = itemLines.join("\n");
        // Tight items render inline; items with nested blocks render as blocks.
        if (/\n\s*([-*+]|\d{1,3}[.)])\s+|\n\s*```/.test(content)) item.appendChild(blocks(content.split("\n"), opts, level, true));
        else renderInline(content.replace(/\n\s*/g, " "), item, opts);
        list.appendChild(item);
      };
      while (i < lines.length) {
        const l = lines[i]!;
        const indent = /^\s*/.exec(l)![0].length;
        const sameLevel = indent <= baseIndent + 1 && (ordered ? isOrdered(l) : isBullet(l));
        if (sameLevel) {
          flushItem();
          item = el("li");
          itemLines = [l.replace(/^\s*([-*+]|\d{1,3}[.)])\s+/, "")];
          i++;
        } else if (l.trim() && (indent > baseIndent || !(isHeading(l) || isFence(l) || isQuote(l) || isBullet(l) || isOrdered(l))) && indent >= baseIndent + 2) {
          itemLines.push(l.slice(Math.min(indent, baseIndent + 2)));
          i++;
        } else if (!l.trim() && i + 1 < lines.length && /^\s+/.test(lines[i + 1]!) && lines[i + 1]!.trim()) {
          itemLines.push("");
          i++;
        } else break;
      }
      flushItem();
      frag.appendChild(list);
      continue;
    }
    // Paragraph: consecutive lines until a blank line or another block starts.
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !isFence(lines[i]!) &&
      !isHeading(lines[i]!) &&
      !isQuote(lines[i]!) &&
      !isBullet(lines[i]!) &&
      !isOrdered(lines[i]!) &&
      !(para.length === 0 ? false : isRule(lines[i]!))
    ) {
      para.push(lines[i++]!);
    }
    if (para.length === 0) {
      // Safety valve: a line no block rule consumed.
      para.push(lines[i++]!);
    }
    const text = para.map((l) => l.trim()).join("\n");
    // One link after a closing colon is the action too: the text, then the link on a line of its own.
    const m = inList ? null : AFTER_COLON.exec(text);
    if (m && !m[1]!.includes("\n") && !HAS_LINK.test(text.slice(0, m.index))) {
      frag.append(paragraph(text.slice(0, -m[1]!.length).trimEnd(), opts, false), paragraph(m[1]!, opts, true));
    } else frag.appendChild(paragraph(text, opts, !inList));
  }
  return frag;
}

function paragraph(text: string, opts: RenderOptions, action: boolean): HTMLParagraphElement {
  const p = el("p");
  text.split("\n").forEach((l, idx) => {
    if (idx > 0) p.appendChild(el("br"));
    renderInline(l, p, opts);
  });
  // A paragraph that is only a link with text (an action: book, apply, pay) shows it as a button.
  if (action && !text.includes("\n") && ACTION_LINK.test(text)) {
    const first = p.firstChild;
    const a = first?.nodeName === "A" ? first : first?.nodeName === "STRONG" && first.firstChild?.nodeName === "A" ? first.firstChild : null;
    if (a) {
      (a as HTMLAnchorElement).classList.add("ga-link-action");
      // Its source numbers stay beside it.
      p.className = "ga-action";
    }
  }
  return p;
}

/**
 * Plain text of an answer, for screen readers and copy: no citation markers, links reduced to
 * their text (`urls`: "text (address)"), no code, emphasis or heading marks.
 */
export function plainText(md: string, { urls = false }: { urls?: boolean } = {}): string {
  return md
    .replace(/\s?\[(\d{1,2})\](?!\()/g, "")
    .replace(/!?\[([^\]\n]*)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g, (_, text: string, url: string) =>
      urls && safeUrl(url) && text.trim() !== url ? `${text.trim() ? `${text} ` : ""}(${url.replace(/^mailto:/, "")})` : text,
    )
    // Without `urls`, a bare address reads as it shows, without its parameters.
    .replace(BARE_URL, (u) => {
      const href = urls ? null : safeUrl(u);
      return href ? shortUrl(href) : u;
    })
    .replace(/^\s*(```|~~~).*$/gm, "")
    .replace(/`+/g, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, "")
    .replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])[*_](?=[^\s*_])([^*_\n]*?[^\s*_])[*_](?![\w*])/g, "$1$2")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Display numbers for citation markers: 1, 2, 3... in order of first appearance, so an answer
 * that cites passages 4 and 6 shows [1] and [2]. Numbers stay stable while an answer streams.
 * With `known`, markers for other numbers are left out of the numbering.
 */
export function citationNumbers(md: string, known?: Set<number>): Map<number, number> {
  const out = new Map<number, number>();
  for (const m of md.matchAll(/\[(\d{1,2})\](?!\()/g)) {
    const n = Number(m[1]);
    if (!out.has(n) && (!known || known.has(n))) out.set(n, out.size + 1);
  }
  return out;
}
