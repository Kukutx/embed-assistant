/**
 * Turn files and fetched resources into markdown-ish text for chunking.
 * Supported: HTML, Markdown, plain text (and CSV/JSON as text), PDF, DOCX.
 * Parsers load lazily so the server starts fast and only pays for what it uses.
 */
import { toStorableText } from "@m-ai-a/protocol";
import { pdfPageHeading } from "./chunk.js";
import { bomEncoding, decodeText } from "./decode.js";
import { cutHtml, extractPage, NO_BASE_URL, normalizeDate } from "./html.js";
import { KNOWLEDGE_LIMITS, type ParseLimits, ParseError, parseInWorker } from "./parse.js";

export interface ExtractedDocument {
  title: string;
  text: string;
  /** Canonical URL declared by an HTML page. */
  canonical?: string | null;
  /** HTML only: links to follow when crawling a website (empty when the page says nofollow). */
  links?: string[];
  /** HTML only: the page asks not to be indexed, or not to follow its links. */
  noindex?: boolean;
  nofollow?: boolean;
  /** Dates the document declares (HTML metadata, Markdown front matter), ISO 8601. */
  published?: string | null;
  modified?: string | null;
  /** Only the beginning was read: a PDF had more pages than the limit, an HTML page or a Word file more than HTML_LIMITS. */
  truncated?: boolean;
}

export type DocumentKind = "html" | "markdown" | "text" | "pdf" | "docx";

/** Not a kind of file that can be read (an image, an archive...): skipped, never a failure. */
export class UnsupportedDocumentError extends Error {}

/** A supported file with no text in it (a scanned PDF, an empty document). */
export class DocumentWithoutTextError extends UnsupportedDocumentError {}

/**
 * A supported file (PDF, Word) that could not be read this time: damaged, too long, too
 * slow. A failure, so a crawl keeps the copy it stored before instead of pruning it.
 */
export class DocumentReadError extends Error {
  constructor(
    message: string,
    /** The server was busy, not the file at fault: the same file may read fine later. */
    readonly retryable = false,
  ) {
    super(message);
  }
}

/** The upload code of a document error: an unsupported type, or a file that cannot be read. */
export function documentProblem(err: unknown): "file_type" | "file_unreadable" | null {
  if (err instanceof DocumentWithoutTextError || err instanceof DocumentReadError) return "file_unreadable";
  return err instanceof UnsupportedDocumentError ? "file_type" : null;
}

/** Decide how to read a resource from its content type, file name and first bytes. */
export function detectKind(contentType: string, name: string, bytes: Buffer): DocumentKind | null {
  const ct = contentType.toLowerCase().split(";")[0]!.trim();
  const ext = /\.([a-z0-9]+)$/i.exec(name.split(/[?#]/)[0] ?? "")?.[1]?.toLowerCase() ?? "";
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-" || ct === "application/pdf" || ext === "pdf") return "pdf";
  if (ct === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || ext === "docx") {
    return bytes.subarray(0, 2).toString("latin1") === "PK" ? "docx" : null;
  }
  if (ct === "text/html" || ct === "application/xhtml+xml" || ext === "html" || ext === "htm") return "html";
  if (ct === "text/markdown" || ct === "text/x-markdown" || ["md", "markdown", "mdx"].includes(ext)) return "markdown";
  if (ct.startsWith("text/") || ["txt", "csv", "tsv", "json", "yaml", "yml", "rst", "adoc"].includes(ext) || ct === "application/json") {
    return /^\s*<(!doctype html|html)[\s>]/i.test(bytes.subarray(0, 512).toString("utf8")) ? "html" : "text";
  }
  // UTF-16 text (some spreadsheet and Windows exports) starts with a byte order mark.
  if (bomEncoding(bytes)?.startsWith("utf-16")) return /^\s*</.test(decodeText(bytes.subarray(0, 4096))) ? "html" : "text";
  // Unknown types: accept only if it decodes as text.
  const sample = bytes.subarray(0, 4096).toString("utf8");
  if (!sample.includes("�") && !/[\x00-\x08\x0E-\x1F]/.test(sample)) return /^\s*</.test(sample) ? "html" : "text";
  return null;
}

/** Title from the first markdown heading, else from the name. */
function titleOf(text: string, name: string): string {
  const h = /^\s*#\s+(.+)$/m.exec(text);
  if (h) return h[1]!.trim().slice(0, 500);
  const base = decodeURIComponent(name.split(/[?#]/)[0]!.split("/").filter(Boolean).pop() ?? name);
  return base.replace(/\.[a-z0-9]+$/i, "").replace(/[-_]+/g, " ").trim().slice(0, 500) || "Untitled";
}

/** Strip YAML front matter, keeping its title and dates if any. */
function frontMatter(md: string): { title: string | null; body: string; published: string | null; modified: string | null } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(md);
  if (!m) return { title: null, body: md, published: null, modified: null };
  const field = (names: string) => {
    const f = new RegExp(`^(?:${names}):\\s*["']?(.+?)["']?\\s*$`, "m").exec(m[1]!);
    return f ? f[1]!.trim() : null;
  };
  const date = (names: string) => {
    const v = field(names);
    return v ? normalizeDate(v) : null;
  };
  return { title: field("title"), body: md.slice(m[0].length), published: date("date|published|pubDate"), modified: date("updated|lastmod|modified|last_modified") };
}

/** The document's text and title without what no database stores (NUL, unpaired surrogates). */
export async function extractDocument(
  bytes: Buffer,
  o: { contentType: string; name: string; baseUrl?: string; limits?: ParseLimits; signal?: AbortSignal },
): Promise<ExtractedDocument> {
  const doc = await extractAny(bytes, o);
  return { ...doc, title: toStorableText(doc.title), text: toStorableText(doc.text) };
}

async function extractAny(
  bytes: Buffer,
  o: { contentType: string; name: string; baseUrl?: string; limits?: ParseLimits; signal?: AbortSignal },
): Promise<ExtractedDocument> {
  const kind = detectKind(o.contentType, o.name, bytes);
  if (!kind) throw new UnsupportedDocumentError(`unsupported file type (${o.contentType || o.name})`);
  switch (kind) {
    case "html": {
      // A larger page would take more memory than the server has: its beginning is read.
      const { html, cut } = cutHtml(decodeText(bytes, { contentType: o.contentType, html: true }));
      const page = extractPage(html, o.baseUrl ?? NO_BASE_URL);
      return {
        title: page.title === (o.baseUrl ?? NO_BASE_URL) ? titleOf(page.text, o.name) : page.title,
        text: page.text,
        canonical: o.baseUrl ? page.canonical : null,
        links: page.nofollow ? [] : page.links,
        noindex: page.noindex,
        nofollow: page.nofollow,
        published: page.published,
        modified: page.modified,
        ...(cut ? { truncated: true } : {}),
      };
    }
    case "markdown": {
      const { title, body, published, modified } = frontMatter(decodeText(bytes, { contentType: o.contentType }).replace(/^\uFEFF/, ""));
      return { title: title ?? titleOf(body, o.name), text: body.trim(), published, modified };
    }
    case "text": {
      const text = decodeText(bytes, { contentType: o.contentType }).replace(/^\uFEFF/, "").trim();
      return { title: titleOf(text, o.name), text };
    }
    case "pdf":
      return extractPdf(bytes, o.name, o.limits ?? KNOWLEDGE_LIMITS, o.signal);
    case "docx":
      return extractDocx(bytes, o.name, o.limits ?? KNOWLEDGE_LIMITS, o.signal);
  }
}

/** A file the parser could not read, as the reason people see. */
async function parsed<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof ParseError) throw new DocumentReadError(err.message, !err.badFile);
    throw err;
  }
}

async function extractPdf(bytes: Buffer, name: string, limits: ParseLimits, signal?: AbortSignal): Promise<ExtractedDocument> {
  const r = await parsed(parseInWorker("pdf", bytes, limits, signal));
  if (r.kind !== "pdf") throw new Error("unexpected parse result");
  const pages = r.pages.map((t) => t.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim());
  if (r.totalPages > pages.length && !limits.partial) {
    // Knowledge stored in part would look complete and replace a complete earlier copy.
    throw new DocumentReadError(`the PDF has ${r.totalPages} pages, more than the ${limits.maxPages} that can be read: split it into smaller files`);
  }
  if (!pages.some(Boolean)) throw new DocumentWithoutTextError("the PDF has no extractable text (scanned images need OCR first)");
  const title = r.title?.trim() ? r.title.trim().slice(0, 500) : titleOf("", name);
  // Page markers become headings, so citations can point people to the right page.
  const numbered = pages.map((p, i) => ({ p, n: i + 1 })).filter((x) => x.p);
  const body = r.totalPages > 1 ? numbered.map((x) => `## ${pdfPageHeading(x.n)}\n\n${x.p}`).join("\n\n") : numbered[0]!.p;
  return { title, text: body, ...(r.totalPages > pages.length ? { truncated: true } : {}) };
}

async function extractDocx(bytes: Buffer, name: string, limits: ParseLimits, signal?: AbortSignal): Promise<ExtractedDocument> {
  const r = await parsed(parseInWorker("docx", bytes, limits, signal));
  if (r.kind !== "docx") throw new Error("unexpected parse result");
  // Read as a page is (HTML_LIMITS): the worker's heap bounds the conversion, not the reading of what it gives.
  const { html, cut } = cutHtml(`<main>${r.html}</main>`);
  const page = extractPage(html, NO_BASE_URL);
  if (!page.text.trim()) throw new DocumentWithoutTextError("the document has no text");
  return { title: titleOf(page.text, name), text: page.text, ...(cut ? { truncated: true } : {}) };
}

/**
 * Links listed in an llms.txt file (https://llmstxt.org): markdown links,
 * resolved against the file's URL, in order, without duplicates.
 */
export function parseLlmsTxt(md: string, baseUrl: string): string[] {
  const out: string[] = [];
  for (const m of md.matchAll(/\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    try {
      const u = new URL(m[1]!, baseUrl);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      u.hash = "";
      const s = u.toString();
      if (!out.includes(s)) out.push(s);
    } catch {
      /* skip */
    }
  }
  return out;
}
