import { parse, type HTMLElement, type Node, NodeType } from "node-html-parser";
import { withoutLinkTargets } from "./tokenize.js";

export interface ExtractedPage {
  title: string;
  text: string;
  canonical: string | null;
  links: string[];
  /** `<meta name="robots">` asks crawlers not to index the page / not to follow its links. */
  noindex: boolean;
  nofollow: boolean;
  /** Publication / last-update dates the page declares in its metadata (ISO 8601), if any. */
  published: string | null;
  modified: string | null;
}

/** The base address of HTML that has none (a Word file, an API field, an uploaded page): its relative links lead nowhere. */
export const NO_BASE_URL = "https://invalid.local/";

/**
 * Chrome and controls, not content: by tag, and by the ARIA roles that mean the same (a feedback block written as
 * `<div role="form">`, a `<div role="navigation">`). ARIA menus and toolbars hold commands (share, print, options).
 */
const DROP = [
  "script,style,noscript,svg,canvas,iframe,form,nav,footer,header,aside,template,[aria-hidden=true],[hidden]",
  ...["form", "navigation", "search", "complementary", "banner", "contentinfo", "menu", "menubar", "toolbar"].map((r) => `[role=${r}]`),
].join(",");

const TEXT_ELEMENTS = { blockTextElements: { script: false, style: false, noscript: false, pre: true } };
/**
 * As a browser builds the page: an end tag also closes the elements left open inside it, and an element
 * still open at the end of the page stays. By default the parser skips an end tag that does not match the
 * innermost open element and at the end unwraps every element still open, so one `<div>` left unclosed
 * inside `<main>` made the page lose its `<main>` and `<body>`.
 * (node-html-parser 9.0.7 then read the same end tag again: when the element left innermost had the same name,
 * it closed that one too and stopped; otherwise it closed everything up to the next ancestor of that name and
 * read the tag again. patches/node-html-parser@9.0.7.patch fixes it.)
 */
const BROWSER_LIKE = { ...TEXT_ELEMENTS, closeAllByClosing: true, parseNoneClosedTags: true };

/** Readable text (markdown-ish, keeps headings, lists and the address of links) from an HTML page. */
export function extractPage(html: string, baseUrl: string): ExtractedPage {
  // Tag names match in any case, as in a browser (`</p>` closes `<P>`). That makes parsing several times slower,
  // so only on a page that writes some in capitals.
  const options = /<\/?[A-Z]/.test(html) ? { ...BROWSER_LIKE, lowerCaseTagName: true } : BROWSER_LIKE;
  try {
    return readPage(parse(html, options), html, baseUrl);
  } catch (err) {
    // Thousands of elements each left open (a legacy page's <font> on every line) nest that deep in a browser-like
    // tree, deeper than the reader's walk can go: such a page is read as the parser lays it out by default.
    if (!(err instanceof RangeError)) throw err;
    return readPage(parse(html, TEXT_ELEMENTS), html, baseUrl);
  }
}

function readPage(root: HTMLElement, html: string, baseUrl: string): ExtractedPage {
  // The parser decodes character references in attribute values and in `text`.
  const meta = (sel: string) => root.querySelector(sel)?.getAttribute("content")?.trim() ?? "";
  const h1 = root.querySelector("h1")?.text.replace(/\s+/g, " ").trim() ?? "";
  const title =
    meta("meta[property='og:title']") ||
    pageTitle(root.querySelector("title")?.text.replace(/\s+/g, " ").trim() ?? "", h1, meta("meta[property='og:site_name']") || meta("meta[name='application-name']")) ||
    h1 ||
    baseUrl;
  const canonicalHref = root.querySelector("link[rel='canonical']")?.getAttribute("href");
  const robots = root
    .querySelectorAll("meta[name]")
    .filter((m) => /^(robots|m-ai-a|embed-assistant)$/i.test(m.getAttribute("name") ?? "")) // alias until 1.0.48
    .map((m) => (m.getAttribute("content") ?? "").toLowerCase())
    .join(",");
  const links = root
    .querySelectorAll("a[href]")
    .filter((a) => !/\bnofollow\b/i.test(a.getAttribute("rel") ?? ""))
    .map((a) => resolve(a.getAttribute("href")!, baseUrl))
    .filter((u): u is string => u !== null);

  const dates = pageDates(html, meta);
  const ctx = linkContext(root, baseUrl);
  const main = contentRoot(root, html);
  removeAll(main.querySelectorAll(DROP));
  dropPageIndexes(main, baseUrl);
  const out: string[] = [];
  walk(main, out, ctx);
  // A run of spaces is matched from its start only: tried from each of its spaces, a long run took quadratic time.
  const text = out
    .join("")
    .replace(/(?<![ \t])[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return {
    title: title.slice(0, 500),
    text,
    canonical: canonicalHref ? resolve(canonicalHref, baseUrl) : null,
    links,
    noindex: /\b(noindex|none)\b/.test(robots),
    nofollow: /\b(nofollow|none)\b/.test(robots),
    ...dates,
  };
}

const PUBLISHED_META = [
  "meta[property='article:published_time']",
  "meta[name='article:published_time']",
  "meta[itemprop='datePublished']",
  "meta[name='dcterms.date']",
  "meta[name='dcterms.created']",
  "meta[name='DC.date']",
  "meta[name='dc.date']",
  "meta[name='date']",
  "meta[name='publish_date']",
];
const MODIFIED_META = [
  "meta[property='article:modified_time']",
  "meta[name='article:modified_time']",
  "meta[property='og:updated_time']",
  "meta[itemprop='dateModified']",
  "meta[name='dcterms.modified']",
  "meta[name='last-modified']",
];

/**
 * Dates the page declares about itself: Open Graph / Dublin Core / schema.org
 * meta tags and JSON-LD. Dates in the body text stay in the text; these tell
 * the model when the page was written, so it can judge whether it is current.
 */
function pageDates(html: string, meta: (sel: string) => string): { published: string | null; modified: string | null } {
  let published = firstDate(PUBLISHED_META.map(meta));
  let modified = firstDate(MODIFIED_META.map(meta));
  if (!published || !modified) {
    // Script bodies are not kept by the parser, so JSON-LD is read from the raw HTML.
    for (const body of jsonLdBlocks(html)) {
      const found = jsonLdDates(body);
      if (!found.published && !found.modified) continue;
      // The first block that describes the page wins; later blocks are other entities.
      published ??= found.published;
      modified ??= found.modified;
      break;
    }
  }
  return { published, modified: modified && modified !== published ? modified : null };
}

/**
 * The bodies of `<script … type="application/ld+json" …>` blocks in order, tags in any case: what the tag holds up
 * to its first `>`, then up to the first `</script>`. A scan, linear in the page: a pattern that backtracks took
 * quadratic time on scripts left unclosed or tags without an end.
 */
function* jsonLdBlocks(html: string): Generator<string> {
  const open = /<script\b/gi;
  const type = /type\s*=\s*["']?application\/ld\+json/gi;
  const close = /<\/script>/gi;
  // The end of the tag and the next `type=` from it on, kept while the next tags start before them.
  let end = -1;
  let typeAt = -1;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const from = open.lastIndex;
    if (end < from) end = html.indexOf(">", from);
    // Without an end here, no later tag has one either.
    if (end === -1) return;
    if (typeAt < from) {
      type.lastIndex = from;
      typeAt = type.exec(html)?.index ?? Infinity;
    }
    if (typeAt >= end) continue;
    close.lastIndex = end + 1;
    const found = close.exec(html);
    // Nor has a later block a `</script>`.
    if (!found) return;
    yield html.slice(end + 1, found.index);
    open.lastIndex = close.lastIndex;
  }
}

/** schema.org types that describe a page's own content (not the site, publisher or author). */
const PAGE_TYPES = /^(Article|NewsArticle|BlogPosting|Report|ScholarlyArticle|TechArticle|LiveBlogPosting|SocialMediaPosting|WebPage|AboutPage|FAQPage|QAPage|ItemPage|CollectionPage|ContactPage|Event|Product|Recipe|HowTo|Course|JobPosting|Dataset|CreativeWork|Question)$/;

/**
 * Dates of the entity that describes the page itself. Both dates come from that one
 * entity, so a site-wide WebSite or Organization date never lends freshness to an old article.
 */
function jsonLdDates(json: string): { published: string | null; modified: string | null } {
  const none = { published: null, modified: null };
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return none;
  }
  const entities: Record<string, unknown>[] = [];
  const collect = (v: unknown, depth: number) => {
    if (depth > 4 || !v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach((x) => collect(x, depth + 1));
    const o = v as Record<string, unknown>;
    entities.push(o);
    if (o["@graph"]) collect(o["@graph"], depth + 1);
  };
  collect(data, 0);
  // "Article", "schema:Article" and "https://schema.org/Article" are the same type.
  const types = (o: Record<string, unknown>) =>
    [o["@type"]]
      .flat()
      .filter((t): t is string => typeof t === "string")
      .map((t) => t.replace(/^(?:https?:\/\/schema\.org\/|schema:)/i, ""));
  // Prefer a content type (an Article over its WebPage, both over untyped objects); typed others
  // such as WebSite or Organization never describe the page.
  const rank = (o: Record<string, unknown>) => {
    const t = types(o);
    if (t.some((x) => PAGE_TYPES.test(x) && !/Page$/.test(x))) return 0;
    if (t.some((x) => PAGE_TYPES.test(x))) return 1;
    return t.length === 0 ? 2 : 3;
  };
  const dates = (o: Record<string, unknown>) => ({
    published: typeof o.datePublished === "string" ? normalizeDate(o.datePublished) : null,
    modified: typeof o.dateModified === "string" ? normalizeDate(o.dateModified) : null,
  });
  const page = entities
    .map((o) => ({ rank: rank(o), ...dates(o) }))
    .filter((c) => c.rank < 3 && (c.published || c.modified))
    .sort((a, b) => a.rank - b.rank)[0];
  return page ? { published: page.published, modified: page.modified } : none;
}

const firstDate = (values: string[]): string | null => {
  for (const v of values) {
    const d = normalizeDate(v);
    if (d) return d;
  }
  return null;
};

/** An ISO 8601 date or date-time (as declared, keeping its offset), or null if it does not parse. */
export function normalizeDate(raw: string): string | null {
  const v = raw.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/.exec(v);
  if (!m) return null;
  const [, y, mo, d, hh, mm, ss, tz] = m;
  const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (date.getUTCMonth() !== Number(mo) - 1 || Number(y) < 1990 || Number(y) > 2200) return null;
  if (!hh) return `${y}-${mo}-${d}`;
  if (Number(hh) > 23 || Number(mm) > 59 || Number(ss ?? 0) > 59) return null;
  if (tz && tz !== "Z") {
    const o = /^[+-](\d{2}):?(\d{2})$/.exec(tz)!;
    if (Number(o[1]) > 14 || Number(o[2]) > 59) return null;
  }
  const offset = tz ? (tz === "Z" ? "Z" : tz.replace(/^([+-]\d{2})(\d{2})$/, "$1:$2")) : "";
  return `${y}-${mo}-${d}T${hh}:${mm}:${ss ?? "00"}${offset}`;
}

const TITLE_SEPARATOR = /\s+[|\u2013\u2014\u00b7:•»-]{1,2}\s+/g;

/**
 * The page's own name from its `<title>`, without the site name that most sites add
 * ("Shipping times | Example Store" becomes "Shipping times"): the part that matches the
 * page's h1, else the title without a leading or trailing site name.
 */
export function pageTitle(title: string, h1: string, siteName: string): string {
  const seps = [...title.matchAll(TITLE_SEPARATOR)];
  if (!seps.length) return title;
  const same = (a: string, b: string) => a.trim().localeCompare(b.trim(), undefined, { sensitivity: "base" }) === 0;
  const bounds = [0, ...seps.flatMap((m) => [m.index!, m.index! + m[0].length]), title.length];
  const parts: string[] = [];
  for (let i = 0; i < bounds.length; i += 2) parts.push(title.slice(bounds[i], bounds[i + 1]));
  if (h1) {
    const match = parts.find((x) => same(x, h1));
    if (match) return match.trim();
  }
  if (siteName) {
    const first = seps[0]!;
    const last = seps.at(-1)!;
    if (same(parts.at(-1)!, siteName)) return title.slice(0, last.index).trim();
    if (same(parts[0]!, siteName)) return title.slice(first.index! + first[0].length).trim();
  }
  return title;
}

/**
 * A lone `<article>` with less than this share of the page's readable text is one card or one block, not the
 * content. Measured on 31 public pages of 18 sites (portals, ministries, news, docs, wikis): the content area of
 * a page holds 60 to 100% of its text, the first `<article>` of the portal pages whose `<main>` was lost 6 to 8%.
 */
const ARTICLE_SHARE_MIN = 0.25;

/**
 * The element that holds the page's content: its main landmark (`<main>`, `role="main"`), which the page itself
 * declares; else its `<article>` when it has only one (of several, the first is one card or one section) and that
 * holds a fair share of the page's text; else the body.
 */
function contentRoot(root: HTMLElement, html: string): HTMLElement {
  const body = root.querySelector("body") ?? root;
  const landmark = root.querySelector("main") ?? root.querySelector("[role=main]");
  if (landmark) return closedEarly(landmark, html) ? body : landmark;
  const articles = root.querySelectorAll("article");
  if (articles.length !== 1) return body;
  const skip = new Set(root.querySelectorAll(DROP));
  return readableLength(articles[0]!, skip) < ARTICLE_SHARE_MIN * readableLength(body, skip) ? body : articles[0]!;
}

/**
 * Whether the end tag of an element around `<main>` (a stray `</div>`) closed it before its own `</main>`, as a
 * browser does too: what follows is then outside `<main>`, though the page shows it as content, so the body is read.
 */
function closedEarly(landmark: HTMLElement, html: string): boolean {
  if (landmark.tagName !== "MAIN") return false;
  const end = /<\/main[\s>]/gi;
  end.lastIndex = landmark.range[0];
  const found = end.exec(html);
  return found !== null && found.index >= landmark.range[1];
}

/** Characters of text (without spaces) outside the elements in `skip`. */
function readableLength(node: Node, skip: Set<HTMLElement>): number {
  if (node.nodeType === NodeType.TEXT_NODE) return node.rawText.replace(/\s+/g, "").length;
  if (node.nodeType !== NodeType.ELEMENT_NODE || skip.has(node as HTMLElement)) return 0;
  let n = 0;
  for (const child of node.childNodes) n += readableLength(child, skip);
  return n;
}

interface LinkContext {
  /** What relative links resolve against (the page, or its `<base href>`); null when the HTML has no address. */
  base: URL | null;
  /** The page itself: links to it are in-page anchors. */
  page: URL | null;
  /** Inside a link: a link in it is not a link of its own. */
  inLink: boolean;
}

function linkContext(root: HTMLElement, baseUrl: string): LinkContext {
  const url = (s: string | undefined, against?: URL | null) => {
    try {
      return s ? (against ? new URL(s, against) : new URL(s)) : null;
    } catch {
      return null;
    }
  };
  const page = baseUrl === NO_BASE_URL ? null : url(baseUrl);
  return { base: url(root.querySelector("base[href]")?.getAttribute("href")?.trim(), page) ?? page, page, inLink: false };
}

/** A link's target, kept in the text: a web page or file (http, https), an e-mail address, a phone number. */
type LinkTarget = { kind: "web" | "mail"; href: string; shown: string } | { kind: "tel"; number: string };

/** Longer addresses (tracking or session data) are left out. */
const LINK_MAX = 2000;

function linkTarget(a: HTMLElement, ctx: LinkContext): LinkTarget | null {
  // The parser decodes entities in attribute values.
  const href = (a.getAttribute("href") ?? "").trim();
  if (!href || /^#(?![/!])/.test(href) || href.length > LINK_MAX) return null;
  let u: URL;
  try {
    u = ctx.base ? new URL(href, ctx.base) : new URL(href);
  } catch {
    // A relative address without a page to resolve it against.
    return null;
  }
  if (u.protocol === "http:" || u.protocol === "https:") {
    // An address with a user name or password is not given out.
    if (u.username || u.password) return null;
    const p = ctx.page;
    // The page itself or one of its sections; `#/…` and `#!…` are routes of a single-page app.
    if (p && u.origin === p.origin && u.pathname === p.pathname && u.search === p.search && !/^#[/!]/.test(u.hash)) return null;
    // The host stays as it is (an IPv6 address has brackets); the rest is made safe for Markdown.
    return { kind: "web", href: u.origin + markdownSafe(u.href.slice(u.origin.length)), shown: u.href };
  }
  if (u.protocol === "mailto:") {
    // Every recipient a plain address, or no link: without one it is a share button ("send this page by e-mail").
    // The query (subject, body) is left out.
    const recipients = (safeDecode(u.pathname) ?? "").split(",").map((r) => r.trim());
    if (!recipients.every((r) => MAIL_ADDRESS.test(r))) return null;
    const address = recipients.join(",");
    return { kind: "mail", href: `mailto:${markdownSafe(address)}`, shown: address };
  }
  if (u.protocol === "tel:") {
    const number = (safeDecode(u.pathname) ?? "").replace(/\s+/g, " ").trim();
    if (!/^\+?[\d ().\-/]+$/.test(number) || (number.match(/\d/g)?.length ?? 0) < 3) return null;
    return { kind: "tel", number };
  }
  return null;
}

/** One e-mail address, with nothing that could end a link, start markup or hide text. */
const MAIL_ADDRESS = /^[^\s\p{Cc}@()[\]<>|`"',;:\\]+@[^\s\p{Cc}@()[\]<>|`"',;:\\]+\.[^\s\p{Cc}@()[\]<>|`"',;:\\.]+$/u;

/** Characters that would end a Markdown link or a table cell early, or hide in it, percent-encoded. */
const markdownSafe = (s: string) => s.replace(/[()[\]<>|`\s\p{Cc}]/gu, (c) => encodeURIComponent(c).replace(/[()]/g, (p) => `%${p.charCodeAt(0).toString(16).toUpperCase()}`));

function safeDecode(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/**
 * A link in the text: `[text](address)`, as answers write links and the widget shows them; a phone number
 * after its text, since the widget does not open `tel:` links. Text that already is the address stays as it is.
 */
function asLink(text: string, target: LinkTarget): string {
  if (target.kind === "tel") {
    const digits = (s: string) => s.replace(/\D/g, "");
    const own = digits(text);
    return own.length >= 3 && digits(target.number).endsWith(own) ? text : `${text} (${target.number})`;
  }
  const bare = (s: string) => s.toLowerCase().replace(/^(?:https?:\/\/|mailto:)?(?:www\.)?/, "").replace(/\/$/, "");
  if (bare(text) === bare(target.shown) || /[[\]]/.test(text)) return text;
  return `[${text}](${target.href})`;
}

const BLOCK_INSIDE = "p,div,section,article,ul,ol,li,table,tr,blockquote,dl,dt,dd,figure,main,pre,h1,h2,h3,h4,h5,h6";
/** Text of a block link (a card) that names it when it has no heading. */
const LINK_LABEL_MAX = 100;

/** Appends the node's text to `out`; returns how many headings it holds. */
function walk(node: Node, out: string[], ctx: LinkContext): number {
  if (node.nodeType === NodeType.TEXT_NODE) {
    out.push(node.text.replace(/\s+/g, " "));
    return 0;
  }
  if (node.nodeType !== NodeType.ELEMENT_NODE) return 0;
  const el = node as HTMLElement;
  const tag = el.tagName?.toLowerCase() ?? "";
  const h = /^h([1-6])$/.exec(tag);
  if (h) {
    const text = plain(el.text);
    // An empty heading is not a heading (a "#####" line would stay in the text).
    if (!text) return 0;
    out.push(`\n\n${"#".repeat(Number(h[1]))} ${text}\n\n`);
    // The address of a link in the heading (a card's page, a file) goes on a line of its own under it.
    if (!ctx.inLink) {
      const lines = el.querySelectorAll("a").flatMap((a) => {
        const target = linkTarget(a, ctx);
        const label = plain(a.text);
        const line = target && label ? asLink(label, target) : "";
        return line && line !== label ? [line] : [];
      });
      if (lines.length) out.push(`${lines.join("\n\n")}\n\n`);
    }
    return 1;
  }
  if (tag === "pre") {
    out.push(`\n\n${el.text.replace(/\u00a0/g, " ")}\n\n`);
    return 0;
  }
  if (tag === "br") {
    out.push("\n");
    return 0;
  }
  const target = tag === "a" && !ctx.inLink ? linkTarget(el, ctx) : null;
  if (target && !el.querySelector(BLOCK_INSIDE)) {
    const inner: string[] = [];
    for (const child of el.childNodes) walk(child, inner, { ...ctx, inLink: true });
    const raw = inner.join("");
    const text = raw.replace(/\s+/g, " ").trim();
    // Spaces at its edges stay outside the brackets.
    out.push(text ? `${/^\s/.test(raw) ? " " : ""}${asLink(text, target)}${/\s$/.test(raw) ? " " : ""}` : /\s/.test(raw) ? " " : "");
    return 0;
  }
  if (tag === "li") out.push("\n- ");
  const block = /^(p|div|section|article|ul|ol|table|tr|blockquote|dl|dt|dd|figure|main)$/.test(tag);
  if (block) out.push("\n\n");
  if (tag === "td" || tag === "th") out.push(" | ");
  const inner: string[] = [];
  let headings = 0;
  const within = target ? { ...ctx, inLink: true } : ctx;
  for (const child of el.childNodes) headings += walk(child, inner, within);
  out.push(headings === 1 ? kickerAfterHeading(inner.join("")) : inner.join(""));
  if (block) out.push("\n\n");
  if (target) {
    // A link around blocks (a card): its address after them, named by its heading or its short text.
    const label = plain(el.querySelector("h1,h2,h3,h4,h5,h6")?.text ?? "") || plain(el.text);
    const line = label && label.length <= LINK_LABEL_MAX ? asLink(label, target) : "";
    if (line && line !== label) out.push(`\n\n${line}\n\n`);
  }
  return headings;
}

/** Fewer links to the page's sections than this are a short list, not an index of the page. */
const PAGE_INDEX_MIN = 3;

/**
 * An in-page index (a list of links, most of them to sections of the same page, as on Designers
 * Italia service pages, which add a few actions at the end, or a wiki's contents box) repeats the
 * section titles. Left in, it outranks the sections it points to, and its own heading becomes the
 * parent of every later section. It is dropped with its heading: an element just before it that
 * holds only a heading, or the element around it when nothing but a heading is left there. A list
 * with text besides its links, or with links mostly to other pages, stays, and so do tabs (their
 * labels are the panes' only titles). A bare heading right before the list stays too: without
 * fixed words it cannot be told from the section heading the list belongs to. Some templates write
 * the index as paragraphs, one link each: a run of them is dropped the same way, and the
 * paragraphs after it that link elsewhere (booking, a report form) stay.
 */
function dropPageIndexes(main: HTMLElement, baseUrl: string): void {
  const lists = new PageTree(main, baseUrl);
  for (const node of lists.nodes.slice(1)) {
    const el = node as HTMLElement;
    if (node.nodeType === NodeType.ELEMENT_NODE && /^[UO]L$/.test(el.tagName) && isPageIndex(lists, el)) lists.drop([el]);
  }
  const paragraphs = lists.apply() ? new PageTree(main, baseUrl) : lists;
  for (const run of sectionLinkRuns(paragraphs, baseUrl)) paragraphs.drop(run);
  paragraphs.apply();
}

/**
 * Runs of sibling paragraphs that each hold one link to a section of this page and nothing else, where most links,
 * at least PAGE_INDEX_MIN, lead to a section whose heading repeats their words (as the list rule goes by most
 * links). A list of questions linked to their answers, footnotes, or anchors with no section hold words found
 * nowhere else: none of their links has such a section, and they stay.
 */
function sectionLinkRuns(tree: PageTree, baseUrl: string): HTMLElement[][] {
  const targets = new Map<string, HTMLElement>();
  const elements = tree.nodes.filter((n): n is HTMLElement => n.nodeType === NodeType.ELEMENT_NODE);
  for (const el of elements.slice(1)) {
    const key = el.getAttribute("id") ?? (el.tagName === "A" ? el.getAttribute("name") : undefined);
    if (key !== undefined && !targets.has(key)) targets.set(key, el);
  }
  const isItem = (el: HTMLElement) => {
    if (el.tagName !== "P") return false;
    const { links, textOutsideLinks } = tree.facts(el);
    if (links !== 1 || textOutsideLinks) return false;
    const a = tree.firstLink(el)!;
    return !togglesPane(a) && samePageSection(a.getAttribute("href"), baseUrl);
  };
  // The words of each heading, read once however many links lead to it.
  const headingWords = new Map<HTMLElement | null, Set<string>>();
  const namesItsSection = (el: HTMLElement) => {
    const a = tree.firstLink(el)!;
    const target = targets.get(safeDecode(new URL(a.getAttribute("href")!, baseUrl).hash.slice(1)) ?? "");
    if (!target) return false;
    const heading = sectionHeading(tree, target);
    let there = headingWords.get(heading);
    if (!there) headingWords.set(heading, (there = new Set(heading ? words(heading.text) : [])));
    return repeats(a.text, there);
  };
  const runs: HTMLElement[][] = [];
  for (const parent of elements) {
    let run: HTMLElement[] = [];
    const children = parent.childNodes;
    for (let i = 0; i <= children.length; i++) {
      const child = children[i];
      if (child && child.nodeType !== NodeType.ELEMENT_NODE) {
        if (!child.rawText.trim()) continue;
      } else if (child && isItem(child as HTMLElement)) {
        run.push(child as HTMLElement);
        continue;
      }
      // A shorter run cannot hold enough links that name their section.
      if (run.length >= PAGE_INDEX_MIN) {
        const named = run.filter(namesItsSection).length;
        if (named >= PAGE_INDEX_MIN && named * 2 > run.length) runs.push(run);
      }
      run = [];
    }
  }
  return runs;
}

const HEADING = /^H[1-6]$/;

/** The heading of the section an anchor points to: the anchor itself, a heading in it, or the heading right after it. */
function sectionHeading(tree: PageTree, target: HTMLElement): HTMLElement | null {
  if (HEADING.test(target.tagName)) return target;
  const inside = tree.firstHeading(target);
  if (inside) return inside;
  // An empty anchor element placed just before its heading.
  if (tree.hasText(target)) return null;
  const next = tree.nextElement(target);
  return next && HEADING.test(next.tagName) ? next : null;
}

/** Words of three letters or more, case and accents aside. */
const words = (s: string) => (stripAccents(s.toLowerCase()).match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 3);

/** Every word of `label` is a word of the heading (`there`). */
function repeats(label: string, there: Set<string>): boolean {
  const own = words(label);
  return own.length > 0 && own.every((w) => there.has(w));
}

const stripAccents = (s: string) => s.normalize("NFD").replace(/\p{M}+/gu, "");

function isPageIndex(tree: PageTree, list: HTMLElement): boolean {
  if (list.getAttribute("role") === "tablist") return false;
  const { links, sections, toggles, textOutsideLinks } = tree.facts(list);
  return !toggles && sections >= PAGE_INDEX_MIN && sections * 2 > links && !textOutsideLinks;
}

/** A tab or a collapsible's button (Bootstrap and the like), not a link to a section. */
const togglesPane = (a: HTMLElement) => a.getAttribute("role") === "tab" || a.hasAttribute("data-toggle") || a.hasAttribute("data-bs-toggle");

/** `#id`, or this page's own address with `#id`; not a route of a single-page app (`#/…`, `#!…`). */
function samePageSection(href: string | undefined, baseUrl: string): boolean {
  if (!href?.includes("#")) return false;
  try {
    const u = new URL(href, baseUrl);
    const page = new URL(baseUrl);
    return /^#[^/!]/.test(u.hash) && u.origin === page.origin && u.pathname === page.pathname && u.search === page.search;
  } catch {
    return false;
  }
}

/** An element's text (`.text`, already decoded) on one line. */
const plain = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * The nodes under the content root in document order, with what the index rules ask of each element's subtree (its
 * links, its text outside them, its first heading), counted in one pass: asking each list, paragraph or anchor again
 * (`querySelectorAll`, `.text`) took quadratic time on a page with many of them, or nested ones. Text is taken node by
 * node, as the reader writes it. Removals are kept aside, each in logarithmic time, and made at the end.
 */
class PageTree {
  readonly nodes: Node[] = [];
  private readonly position = new Map<Node, number>();
  /** Parent, last node of the subtree, and the element siblings, by position. */
  private readonly up: Int32Array;
  private readonly last: Int32Array;
  private readonly prevElement: Int32Array;
  private readonly nextElementAt: Int32Array;
  private readonly links: Int32Array;
  private readonly sections: Int32Array;
  private readonly toggles: Uint8Array;
  private readonly outsideLinks: Uint8Array;
  /** A text node with more than spaces; a heading h2 to h6 (what `onlyHeading` counts). */
  private readonly solid: Uint8Array;
  private readonly subheading: Uint8Array;
  /** The first link, and the first heading, at or after each position. */
  private readonly nextLink: Int32Array;
  private readonly nextHeading: Int32Array;
  /** Text nodes with more than spaces before each position. */
  private readonly solidBefore: Int32Array;
  private removals: Removals | null = null;

  constructor(readonly main: HTMLElement, baseUrl: string) {
    const up: number[] = [];
    const stack: [Node, number][] = [[main, -1]];
    while (stack.length) {
      const [node, parent] = stack.pop()!;
      this.position.set(node, this.nodes.length);
      up.push(parent);
      const at = this.nodes.push(node) - 1;
      const children = node.nodeType === NodeType.ELEMENT_NODE ? node.childNodes : [];
      for (let i = children.length - 1; i >= 0; i--) stack.push([children[i]!, at]);
    }
    const n = this.nodes.length;
    this.up = Int32Array.from(up);
    this.last = Int32Array.from({ length: n }, (_, i) => i);
    this.prevElement = new Int32Array(n).fill(-1);
    this.nextElementAt = new Int32Array(n).fill(-1);
    this.links = new Int32Array(n);
    this.sections = new Int32Array(n);
    this.toggles = new Uint8Array(n);
    this.outsideLinks = new Uint8Array(n);
    this.solid = new Uint8Array(n);
    this.subheading = new Uint8Array(n);
    this.nextLink = new Int32Array(n + 1).fill(-1);
    this.nextHeading = new Int32Array(n + 1).fill(-1);
    this.solidBefore = new Int32Array(n + 1);
    // Children follow their parent, in their order: the last element seen under a parent is the previous sibling.
    const lastChild = new Int32Array(n).fill(-1);
    for (let i = 1; i < n; i++) {
      const node = this.nodes[i]!;
      if (node.nodeType === NodeType.TEXT_NODE) this.solid[i] = /\S/.test(node.text) ? 1 : 0;
      if (node.nodeType !== NodeType.ELEMENT_NODE) continue;
      this.subheading[i] = /^H[2-6]$/.test((node as HTMLElement).tagName) ? 1 : 0;
      const p = this.up[i]!;
      const prev = lastChild[p]!;
      this.prevElement[i] = prev;
      if (prev !== -1) this.nextElementAt[prev] = i;
      lastChild[p] = i;
    }
    for (let i = n - 1; i >= 0; i--) {
      const node = this.nodes[i]!;
      const el = node.nodeType === NodeType.ELEMENT_NODE ? (node as HTMLElement) : null;
      const isLink = el?.tagName === "A";
      this.nextLink[i] = isLink ? i : this.nextLink[i + 1]!;
      this.nextHeading[i] = el && HEADING.test(el.tagName) ? i : this.nextHeading[i + 1]!;
      if (i === 0) break;
      const p = this.up[i]!;
      if (this.last[i]! > this.last[p]!) this.last[p] = this.last[i]!;
      if (!el) {
        if (this.solid[i]) this.outsideLinks[p] = 1;
        continue;
      }
      this.links[p] = this.links[p]! + this.links[i]! + (isLink ? 1 : 0);
      this.sections[p] = this.sections[p]! + this.sections[i]! + (isLink && samePageSection(el.getAttribute("href"), baseUrl) ? 1 : 0);
      if (this.toggles[i] || (isLink && togglesPane(el))) this.toggles[p] = 1;
      if (!isLink && this.outsideLinks[i]) this.outsideLinks[p] = 1;
    }
    for (let i = 0; i < n; i++) this.solidBefore[i + 1] = this.solidBefore[i]! + this.solid[i]!;
  }

  private at(node: Node): number {
    return this.position.get(node)!;
  }

  /** Links in the element (`querySelectorAll("a")`), those to a section of this page, any that opens a pane, and text outside links. */
  facts(el: HTMLElement): { links: number; sections: number; toggles: boolean; textOutsideLinks: boolean } {
    const i = this.at(el);
    return { links: this.links[i]!, sections: this.sections[i]!, toggles: !!this.toggles[i], textOutsideLinks: !!this.outsideLinks[i] };
  }

  private firstFrom(next: Int32Array, el: HTMLElement): HTMLElement | null {
    const i = this.at(el);
    const found = next[i + 1]!;
    return found !== -1 && found <= this.last[i]! ? (this.nodes[found] as HTMLElement) : null;
  }

  /** The first link in the element (`querySelector("a")`). */
  firstLink(el: HTMLElement): HTMLElement | null {
    return this.firstFrom(this.nextLink, el);
  }

  /** The first heading in the element (`querySelector("h1,…,h6")`). */
  firstHeading(el: HTMLElement): HTMLElement | null {
    return this.firstFrom(this.nextHeading, el);
  }

  /** The element holds more than spaces. */
  hasText(el: HTMLElement): boolean {
    const i = this.at(el);
    return this.solidBefore[this.last[i]! + 1]! > this.solidBefore[i]!;
  }

  nextElement(el: HTMLElement): HTMLElement | null {
    const next = this.nextElementAt[this.at(el)]!;
    return next === -1 ? null : (this.nodes[next] as HTMLElement);
  }

  /**
   * Drops the items (one list, or a run of paragraphs, all siblings) and their heading, as `remove()` would one by one:
   * the element just before them when it holds only a heading, else their parent when only a heading is left in it.
   */
  drop(items: HTMLElement[]): void {
    const r = (this.removals ??= new Removals(this.nodes.length, this.solid, this.subheading));
    const first = this.at(items[0]!);
    // Inside what an earlier drop took out: whatever happens there is never read.
    if (r.gone(first)) return;
    const before = r.previousElement(first, this.prevElement);
    const holder = this.up[first]!;
    for (const el of items) this.remove(this.at(el));
    if (before !== -1 && this.onlyHeading(before)) this.remove(before);
    else if (this.onlyHeading(holder)) this.remove(holder);
  }

  private remove(at: number): void {
    const r = this.removals!;
    if (r.removed[at]) return;
    r.removed[at] = 1;
    r.order.push(this.nodes[at] as HTMLElement);
    // The content root is still what is read when it leaves its parent.
    if (at !== 0) r.clear(at, this.last[at]!);
  }

  /** The element's whole text is one heading inside it, below the page's title (h2 to h6). */
  private onlyHeading(at: number): boolean {
    const r = this.removals!;
    const end = this.last[at]!;
    if (r.subheadings.sum(at + 1, end) !== 1) return false;
    const heading = r.subheadings.find(r.subheadings.prefix(at) + 1);
    return r.text.sum(at, end) === r.text.sum(heading, this.last[heading]!);
  }

  /** Makes the drops; whether there were any. */
  apply(): boolean {
    const order = this.removals?.order ?? [];
    removeAll(order);
    return order.length > 0;
  }
}

/** Removals from a PageTree: what is left of each subtree, counted by position. */
class Removals {
  readonly removed: Uint8Array;
  readonly order: HTMLElement[] = [];
  readonly text: Fenwick;
  readonly subheadings: Fenwick;
  /** The next position still in the tree, at or after each one (a removed subtree points past itself). */
  private readonly live: Int32Array;
  /** For a removed element, an earlier sibling to look at instead (-2: its previous sibling). */
  private readonly skip: Int32Array;

  constructor(n: number, solid: Uint8Array, subheading: Uint8Array) {
    this.removed = new Uint8Array(n);
    this.text = new Fenwick(solid);
    this.subheadings = new Fenwick(subheading);
    this.live = Int32Array.from({ length: n + 1 }, (_, i) => i);
    this.skip = new Int32Array(n).fill(-2);
  }

  private nextLive(i: number): number {
    let j = i;
    while (this.live[j] !== j) j = this.live[j]!;
    for (let k = i; this.live[k] !== k; ) {
      const next = this.live[k]!;
      this.live[k] = j;
      k = next;
    }
    return j;
  }

  gone(at: number): boolean {
    return this.nextLive(at) !== at;
  }

  /** Takes positions `from`..`to` out of the counts, each position once. */
  clear(from: number, to: number): void {
    for (let i = this.nextLive(from); i <= to; i = this.nextLive(i + 1)) {
      this.text.zero(i);
      this.subheadings.zero(i);
      this.live[i] = i + 1;
    }
  }

  /** `previousElementSibling` after the removals so far. */
  previousElement(at: number, prevElement: Int32Array): number {
    let j = prevElement[at]!;
    const path: number[] = [];
    while (j !== -1 && this.removed[j]) {
      path.push(j);
      j = this.skip[j] === -2 ? prevElement[j]! : this.skip[j]!;
    }
    for (const k of path) this.skip[k] = j;
    return j;
  }
}

/** Counts by position (0 or 1 each) with prefix sums, updates and search in logarithmic time. */
class Fenwick {
  private readonly tree: Int32Array;
  private readonly values: Uint8Array;

  constructor(values: Uint8Array) {
    this.values = values.slice();
    this.tree = new Int32Array(values.length + 1);
    for (let i = 1; i <= values.length; i++) {
      this.tree[i] = this.tree[i]! + this.values[i - 1]!;
      const j = i + (i & -i);
      if (j <= values.length) this.tree[j] = this.tree[j]! + this.tree[i]!;
    }
  }

  zero(i: number): void {
    if (!this.values[i]) return;
    this.values[i] = 0;
    for (let j = i + 1; j < this.tree.length; j += j & -j) this.tree[j] = this.tree[j]! - 1;
  }

  /** Sum of positions 0..i. */
  prefix(i: number): number {
    let s = 0;
    for (let j = i + 1; j > 0; j -= j & -j) s += this.tree[j]!;
    return s;
  }

  sum(from: number, to: number): number {
    return this.prefix(to) - this.prefix(from - 1);
  }

  /** The position where the prefix sum reaches k. */
  find(k: number): number {
    let pos = 0;
    let left = k;
    for (let step = 1 << Math.floor(Math.log2(this.tree.length)); step > 0; step >>= 1) {
      if (pos + step < this.tree.length && this.tree[pos + step]! < left) {
        pos += step;
        left -= this.tree[pos]!;
      }
    }
    return pos;
  }
}

/** Removes the elements, each parent's children filtered once (`remove()` filters them for every element). */
function removeAll(elements: HTMLElement[]): void {
  if (!elements.length) return;
  const gone = new Set<Node>(elements);
  const parents = new Set<HTMLElement>();
  for (const el of elements) if (el.parentNode) parents.add(el.parentNode);
  for (const p of parents) p.childNodes = p.childNodes.filter((c) => !gone.has(c));
  for (const el of elements) el.parentNode = null;
}

/** A label above a card's heading ("Release notes 20/11/2026") is a few words, not a sentence. */
const KICKER_MAX = 80;

/**
 * Cards on listing pages often put a category or date above their heading. Left in place, that
 * label ends the previous card's section and the card loses it, so the chunker gives one card's
 * date to its neighbour. For an element with a single heading, a short label before the heading
 * moves to just after it. A link's address does not count in its length.
 */
export function kickerAfterHeading(text: string): string {
  const m = /\n#{1,6} [^\n]*\n/.exec(text);
  if (!m || m.index === 0) return text;
  const before = text.slice(0, m.index);
  const label = before.trim();
  const shown = withoutLinkTargets(label);
  if (!label || shown.length > KICKER_MAX || /[.!?。！？]\s/.test(`${shown} `) || label.includes("\n#")) return text;
  return `${m[0]}\n${label}\n\n${text.slice(m.index + m[0].length)}`;
}

function resolve(href: string, base: string): string | null {
  try {
    const u = new URL(href, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** XML text: its five named references and numeric ones, each ended by ";" (an address's "&sect=2" is text). */
function decodeXml(s: string): string {
  return s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (m, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name) return XML_ENTITIES[name.toLowerCase()] ?? m;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
  });
}

/** <loc> entries from a sitemap or sitemap index. */
export function parseSitemap(xml: string): { urls: string[]; sitemaps: string[] } {
  const isIndex = /<sitemapindex[\s>]/i.test(xml);
  // A CDATA section is read the same way: generators escape "&" in it too, as 1.0.45 read them.
  const locs = sitemapLocs(xml).map((raw) => decodeXml(raw).trim());
  return isIndex ? { urls: [], sitemaps: locs } : { urls: locs, sitemaps: [] };
}

/**
 * What each `<loc>` holds, tags in any case: text up to the `</loc>` with no tag in between, or a CDATA section
 * that ends where only spaces are left before `</loc>`. A scan, linear in the file: a pattern that backtracks
 * would take minutes on a malformed file.
 */
function sitemapLocs(xml: string): string[] {
  const open = /<loc>/gi;
  const space = /\s*/y;
  const cdata = /<!\[CDATA\[/iy;
  const close = /\s*<\/loc>/iy;
  const closesAt = (i: number) => {
    close.lastIndex = i;
    return close.test(xml) ? close.lastIndex : -1;
  };
  const locs: string[] = [];
  // From here on no CDATA section has an end before </loc>: found once, not searched again.
  let noCdataEnd = Infinity;
  for (let m = open.exec(xml); m; m = open.exec(xml)) {
    const start = open.lastIndex;
    space.lastIndex = start;
    space.test(xml);
    cdata.lastIndex = space.lastIndex;
    if (cdata.test(xml)) {
      const from = cdata.lastIndex;
      if (from >= noCdataEnd) continue;
      let e = xml.indexOf("]]>", from);
      let after = -1;
      while (e !== -1 && (after = closesAt(e + 3)) === -1) e = xml.indexOf("]]>", e + 1);
      if (e === -1) {
        noCdataEnd = from;
        continue;
      }
      locs.push(xml.slice(from, e));
      open.lastIndex = after;
      continue;
    }
    const tag = xml.indexOf("<", start);
    const after = tag === -1 ? -1 : closesAt(tag);
    if (after === -1) continue;
    locs.push(xml.slice(start, tag));
    open.lastIndex = after;
  }
  return locs;
}
