/**
 * `api` sources: read a JSON REST API page by page and turn each item into a document.
 * Generic: where the items are, which fields make the document and how pages follow
 * each other all come from the source's settings (ApiSourceConfig).
 */
import type { ApiDateOrder, ApiSourceConfig, ApiSourceSettings } from "@m-ai-a/protocol";
import { parse } from "node-html-parser";
import { encrypt, sha256Hex } from "../../lib/crypto.js";
import { openSecret, type SecretOwner } from "../../lib/storedSecrets.js";
import { DocumentReadError, extractDocument } from "../extract.js";
import { HTML_LIMITS_TEXT, normalizeDate } from "../html.js";
import { conditionalHeaders, safeFetch } from "../safeFetch.js";
import { outboundProblem } from "../../lib/outbound.js";
import type { DocumentPayload } from "../ingest.js";

/** What reading an API needs from its settings. */
export type ApiReadConfig = Pick<ApiSourceSettings, "itemsPath" | "fields" | "bodyFormat" | "template" | "urlTemplate" | "pagination" | "dateOrder">;
/** What reading its pages needs: where the items are and how pages follow (also feeds of suggested questions). */
export type ApiPagesConfig = Pick<ApiReadConfig, "itemsPath" | "pagination">;

const ACCEPT = "application/json,text/json;q=0.9,*/*;q=0.5";
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
/** Requests per sync at most, whatever the pagination says. */
const MAX_REQUESTS = 500;
/** Response bytes one sync may hold in memory at most. */
const MAX_SYNC_BYTES = 100 * 1024 * 1024;
const PREVIEW_CHARS = 1500;
/** Items of the first page a preview reads to check the body fields. */
const PREVIEW_SAMPLE = 50;

/** Stable codes of a page that could not be read (shown by the API settings test). */
export type ApiProblemCode = "http_error" | "not_json" | "unreachable" | "timeout" | "blocked_address" | "items_not_found";

/** A page of the API could not be read (HTTP error, not JSON, no list where the items should be). */
export class ApiPageError extends Error {
  constructor(
    message: string,
    readonly reason?: ApiProblemCode,
    /** The HTTP status, for `http_error`. */
    readonly status?: number,
  ) {
    super(message);
  }
}

/** The read stopped at the item limit with more items listed after it. */
export class ApiItemLimit extends ApiPageError {}

// ---------------------------------------------------------------------------
// Settings and headers
// ---------------------------------------------------------------------------

/** Headers encrypted for storage; null when there are none. */
export function sealHeaders(key: Buffer, headers: Record<string, string>): string | null {
  return Object.keys(headers).length ? encrypt(key, JSON.stringify(headers)) : null;
}

/** The stored headers; UnreadableSecretError when they were saved under another SECRET_KEY (logged once with `log`). */
export function openHeaders(key: Buffer | undefined, sealed: string | null, owner: SecretOwner, log?: { warn: (obj: object, msg: string) => void }): Record<string, string> {
  if (!sealed) return {};
  if (!key) throw new Error("the API headers are encrypted and no secret key is configured");
  return JSON.parse(openSecret(key, sealed, owner, log, "the saved API headers cannot be read (they were saved under another SECRET_KEY): enter them again")) as Record<string, string>;
}

/** The settings as stored and returned: header values left out, their names kept. */
export function storedSettings(cfg: ApiSourceConfig, headerNames: string[]): ApiSourceSettings {
  return {
    method: "GET",
    itemsPath: cfg.itemsPath,
    fields: cfg.fields,
    bodyFormat: cfg.bodyFormat,
    ...(cfg.template?.trim() ? { template: cfg.template } : {}),
    ...(cfg.urlTemplate?.trim() ? { urlTemplate: cfg.urlTemplate.trim() } : {}),
    pagination: cfg.pagination,
    ...(cfg.dateOrder ? { dateOrder: cfg.dateOrder } : {}),
    headerNames,
  };
}

// ---------------------------------------------------------------------------
// Reading values
// ---------------------------------------------------------------------------

/** The value at a dotted path (`author.name`, `tags.0`); "" is the value itself. */
export function valueAt(value: unknown, path: string): unknown {
  if (!path) return value;
  let cur = value;
  for (const key of path.split(".")) {
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(key)) return undefined;
      cur = cur[Number(key)];
    } else if (cur && typeof cur === "object" && Object.hasOwn(cur, key)) {
      cur = (cur as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }
  return cur;
}

/** A JSON value as text: lists one per paragraph (short values on one line), objects as `key: value` lines. */
function asText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    const parts = v.map(asText).filter((s) => s.trim());
    return v.every((x) => typeof x !== "object" || x === null) && parts.every((s) => s.length <= 80) ? parts.join(", ") : parts.join("\n\n");
  }
  if (typeof v === "object") {
    return Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x === null || typeof x !== "object")
      .map(([k, x]) => [k, asText(x).trim()])
      .filter(([, x]) => x)
      .map(([k, x]) => `${k}: ${x}`)
      .join("\n");
  }
  return "";
}

/** Named and numeric HTML entities (&agrave;, &#232;, &rsquo;…) as characters. */
export function decodeEntities(s: string): string {
  return s.replace(/&(?:#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});/gi, (m) => parse(m).text);
}

const HTML_TAG = /<\/?(?:p|br|div|span|a|ul|ol|li|h[1-6]|strong|em|b|i|u|table|thead|tbody|tr|td|th|img|blockquote|pre|code|hr|section|article)\b[^>]*>/i;

/** HTML found in a plain text field (APIs often return some): its text, as the crawler reads pages. */
async function htmlToText(html: string, name: string): Promise<string> {
  const doc = await extractDocument(Buffer.from(`<!doctype html><html><body><main>${html}</main></body></html>`), { contentType: "text/html", name });
  // Stored in part, the item would look complete and replace a complete earlier copy: it fails, and keeps that copy.
  if (doc.truncated) throw new DocumentReadError(`the item's HTML is too large to read whole (${HTML_LIMITS_TEXT})`);
  return doc.text;
}

/** A field as document text, in the source's body format (HTML is kept as is: read later as a whole). */
async function fieldText(v: unknown, format: ApiReadConfig["bodyFormat"], name: string): Promise<string> {
  const raw = asText(v);
  if (format === "html") return raw;
  if (format === "text" && HTML_TAG.test(raw)) return htmlToText(raw, name);
  return decodeEntities(raw).replace(/ /g, " ");
}

const oneLine = (s: string) => decodeEntities(s.replace(/<[^<>]*>/g, " ")).replace(/\s+/g, " ").trim();

/**
 * `{{dotted.path}}` placeholders replaced with the item's values; `{{dotted.path|url}}` reads the value as a link
 * (see `linkText`). An unknown option gives an empty value, like a missing field. No other logic.
 */
async function fillTemplate(template: string, item: unknown, value: (v: unknown, asLink: boolean) => string | Promise<string>): Promise<string> {
  const parts: (string | Promise<string>)[] = [];
  let last = 0;
  for (const m of template.matchAll(/\{\{\s*([^{}\s|]*)\s*(?:\|\s*([^{}\s]*)\s*)?\}\}/g)) {
    const option = m[2];
    parts.push(template.slice(last, m.index), option === undefined || option === "url" ? value(valueAt(item, m[1]!), option === "url") : "");
    last = m.index! + m[0].length;
  }
  parts.push(template.slice(last));
  return (await Promise.all(parts)).join("");
}

/**
 * A field read as a link: tags, spaces and entities removed (some CMSs wrap a value in list markup, e.g.
 * `?id=<ul><li>41</li></ul>&amp;x=1`), then resolved against the API. Only http and https; anything else is empty.
 */
function linkText(v: unknown, apiUrl: string): string {
  const raw = decodeEntities(asText(v).replace(/<[^<>]*>/g, "")).replace(/\s+/g, "");
  return raw ? (httpUrl(raw, apiUrl) ?? "") : "";
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A date in numbers: year first (`2026-01-15`, `2026/1/15`) or last (`15/01/2026`, `01.15.2026`). */
const NUMERIC_DATE = /(?<![\p{L}\p{N}/.-])(?:(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})|(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}))(?!\p{N}|[/.-]\p{N})/gu;
/** A 24-hour time right after a date (`- 11:40`); not read when a time zone or am/pm follows. */
const TIME_AFTER = /^\s*(?:[,@T\u2013\u2014-]\s*)?([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?![\d:]|\s*(?:[ap]\.?\s?m\b|[+-]\d|z\b|utc|gmt))/iu;

/**
 * A date the item declares: ISO 8601, a Unix time in seconds or milliseconds, or the one date in a text
 * (`Thu, 01/15/2026 - 11:40`), with a time right after it if any. With the year last, `order` says whether
 * the day or the month comes first. Without it, a value that is only the date is read day first (as before
 * `order` existed), and a date inside other text only when it reads one way only (01/15/2026, not 01/08/2026).
 * No date, more than one, or unsure: null.
 */
export function itemDate(v: unknown, order?: ApiDateOrder): string | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    const d = new Date(v < 1e11 ? v * 1000 : v);
    return Number.isNaN(d.getTime()) ? null : normalizeDate(d.toISOString().replace(/\.\d+Z$/, "Z"));
  }
  if (typeof v !== "string") return null;
  const s = v.trim();
  const iso = normalizeDate(s);
  if (iso) return iso;
  // HTML: the one `<time datetime>` (machine-readable) first, else the text.
  const attrs = [...s.matchAll(/<time\b[^<>]*\sdatetime\s*=\s*["']([^"']+)["']/gi)];
  const exact = attrs.length === 1 ? normalizeDate(attrs[0]![1]!) : null;
  if (exact) return exact;
  const text = s.replace(/<[^<>]*>/g, " ");
  const found = [...text.matchAll(NUMERIC_DATE)];
  if (found.length !== 1) return null;
  const m = found[0]!;
  const ymd = (y: string, mo: string, d: string) => normalizeDate(`${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`);
  let day: string | null;
  if (m[1]) day = ymd(m[1], m[2]!, m[3]!);
  else {
    const dmy = ymd(m[6]!, m[5]!, m[4]!);
    const mdy = ymd(m[6]!, m[4]!, m[5]!);
    const whole = m[0].length === text.trim().length;
    day = order === "mdy" ? mdy : order === "dmy" || whole ? dmy : dmy && mdy && dmy !== mdy ? null : (dmy ?? mdy);
  }
  const t = day && TIME_AFTER.exec(text.slice(m.index! + m[0].length));
  return (t && normalizeDate(`${day}T${t[1]!.padStart(2, "0")}:${t[2]}:${t[3] ?? "00"}`)) || day;
}

function httpUrl(raw: string, base: string): string | null {
  try {
    const u = new URL(raw, base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Items to documents
// ---------------------------------------------------------------------------

export interface RenderedItem {
  /** From the id field, or a hash of title and date when there is none. */
  externalId: string;
  /** The external id came from the item's own id field. */
  ownId: boolean;
  /** null when the item yields no text. */
  doc: DocumentPayload | null;
  /** Every body field is empty: no text to store (the API may have renamed the field). */
  noBody: boolean;
}

/** The body fields, for messages: `the body field "text"`. */
export function bodyFieldsLabel(cfg: Pick<ApiReadConfig, "fields">): string {
  const paths = Array.isArray(cfg.fields.body) ? cfg.fields.body : [cfg.fields.body];
  return `the body field${paths.length === 1 ? "" : "s"} ${paths.map((p) => `"${p}"`).join(", ")}`;
}

/** Most items have no text: the sync stops before writing anything. */
export class ApiNoText extends Error {}

/** Whether `noBody` of `total` items is most of them. */
const mostWithoutText = (noBody: number, total: number) => noBody > 0 && noBody * 2 > total;

const noTextMessage = (noBody: number, total: number, cfg: Pick<ApiReadConfig, "fields">) =>
  `${noBody} of ${total} items have no text in ${bodyFieldsLabel(cfg)}: the API may have renamed it; check config.fields.body (nothing was changed)`;

/** An id stored as it is; any other id is stored as its hash. */
const PLAIN_ID = /^(?!sha256:)[^\s\p{Cc}](?:[^\p{Cc}]{0,510}[^\s\p{Cc}])?$/u;

/** The key of an item: its id field (kept exact), else a hash of its title and date. */
export function itemKey(item: unknown, cfg: ApiReadConfig): { externalId: string; ownId: boolean } {
  const id = cfg.fields.id ? asText(valueAt(item, cfg.fields.id)) : "";
  if (id.trim()) return { externalId: PLAIN_ID.test(id) ? id : `sha256:${sha256Hex(id)}`, ownId: true };
  const title = oneLine(asText(valueAt(item, cfg.fields.title)));
  const date = cfg.fields.published ? asText(valueAt(item, cfg.fields.published)).trim() : "";
  return { externalId: `item-${sha256Hex(`${title}\n${date}`).slice(0, 32)}`, ownId: false };
}

/** One item as a document. `apiUrl` resolves relative item URLs. */
export async function renderItem(item: unknown, cfg: ApiReadConfig, apiUrl: string): Promise<RenderedItem> {
  const { externalId, ownId } = itemKey(item, cfg);
  const f = cfg.fields;
  const fmt = cfg.bodyFormat;
  let title = oneLine(asText(valueAt(item, f.title))).slice(0, 500);
  const label = title || externalId;

  // The body fields decide whether the item has text, with a template too: a title alone is not a document.
  const paths = Array.isArray(f.body) ? f.body : [f.body];
  const parts = (await Promise.all(paths.map((p) => fieldText(valueAt(item, p), fmt, label)))).filter((s) => s.trim());
  let body = parts.join(fmt === "html" ? "\n" : "\n\n");
  if (fmt === "html" && body.trim()) body = await htmlToText(body, label);
  if (!body.trim()) return { externalId, ownId, doc: null, noBody: true };

  let content: string;
  if (cfg.template?.trim()) {
    // A link goes in as text: escaped in HTML, so the page reader gives it back unchanged.
    content = await fillTemplate(cfg.template, item, (v, asLink) => (asLink ? (fmt === "html" ? escapeHtml(linkText(v, apiUrl)) : linkText(v, apiUrl)) : fieldText(v, fmt, label)));
    if (fmt === "html") content = await htmlToText(content, label);
  } else {
    content = title ? `# ${title}\n\n${body}` : body;
  }
  content = content.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!title) title = content.replace(/^#+\s*/, "").split("\n")[0]!.slice(0, 120).trim();
  if (!content || !title) return { externalId, ownId, doc: null, noBody: false };

  let url: string | null = null;
  const ownUrl = f.url ? oneLine(asText(valueAt(item, f.url))) : "";
  if (ownUrl) url = httpUrl(ownUrl, apiUrl);
  if (!url && cfg.urlTemplate?.trim()) {
    url = httpUrl(await fillTemplate(cfg.urlTemplate.trim(), item, (v, asLink) => (asLink ? linkText(v, apiUrl) : encodeURIComponent(oneLine(asText(v))))), apiUrl);
  }
  return {
    externalId,
    ownId,
    noBody: false,
    doc: {
      externalId,
      title,
      url,
      content,
      published: f.published ? itemDate(valueAt(item, f.published), cfg.dateOrder) : null,
      modified: f.modified ? itemDate(valueAt(item, f.modified), cfg.dateOrder) : null,
    },
  };
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

/** Deeper JSON is refused before parsing (it would overflow the stack later). */
const MAX_JSON_DEPTH = 64;
/** A page answered 429 or 503 is tried again this many times, waiting at most this long each time. */
const MAX_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 60_000;
/** Version of the item reader: bump it when a change alters the documents items yield, or which pages a read reaches (validators are then ignored once). */
export const API_READER_VERSION = 4;

/** The API kept answering 429 or 503: the sync fails and stored documents stay as they are. */
export class ApiThrottled extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** A failed page as ApiPageError (ApiThrottled stays itself), with the reason kept and `why` as its text. */
function pageError(err: unknown, why: (message: string) => string, allowPrivate: boolean): Error {
  if (err instanceof ApiThrottled) return new ApiThrottled(why(err.message), err.status);
  if (err instanceof ApiPageError) return new ApiPageError(why(err.message), err.reason, err.status);
  // The request itself failed: say why in plain words (the network error's text says little).
  const p = outboundProblem(err, allowPrivate, "INGEST_ALLOW_PRIVATE_NETWORKS");
  const reason = p.code === "timeout" || p.code === "blocked_address" ? p.code : p.code === "bad_response" ? undefined : "unreachable";
  return new ApiPageError(why(reason ? p.message : (err as Error).message), reason);
}

/** Whether JSON text nests objects and arrays deeper than `max` (strings are skipped). */
export function jsonTooDeep(text: string, max = MAX_JSON_DEPTH): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (inString) {
      if (ch === 92) i++; // backslash: skip the escaped character
      else if (ch === 34) inString = false;
    } else if (ch === 34) inString = true;
    else if (ch === 123 || ch === 91) {
      if (++depth > max) return true;
    } else if (ch === 125 || ch === 93) depth--;
  }
  return false;
}

/** A Retry-After header (seconds or an HTTP date) in milliseconds, or null. */
export function retryAfterMs(value: string | undefined, now = Date.now()): number | null {
  const v = value?.trim();
  if (!v) return null;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** One request of a complete read, remembered to ask the API next time whether its answer changed. */
export interface ApiPageRecord {
  url: string;
  etag?: string | undefined;
  lastModified?: string | undefined;
  /** Items the page had, and a hash of them: a 304 stands for the same page. */
  total: number;
  fingerprint: string;
  /** The request that followed it (null: the read stopped there). */
  next: string | null;
}

export interface ApiReadOptions {
  allowPrivate: boolean;
  /** Sent only to the API's own origin (not to a next-page URL elsewhere). */
  headers: Record<string, string>;
  /** Items to read at most (the source's maxPages). */
  maxItems: number;
  /** Called before each request: throws to stop (a lost sync lease). */
  check?: () => void;
  /** Pause between requests (ms), to go easy on the API. */
  pageDelayMs?: number | undefined;
  /** The requests of the last complete read: their validators are sent (If-None-Match, If-Modified-Since). */
  known?: ApiPageRecord[] | undefined;
  /** Waits (tests replace it). */
  sleep?: (ms: number) => Promise<void>;
  /** Response bytes one read may hold (tests lower it). */
  maxBytes?: number | undefined;
  /** How many times a page answered 429 or 503 is tried again (default MAX_RETRIES). */
  retries?: number | undefined;
  /** Ends the read, the request under way included (a deadline). */
  signal?: AbortSignal | undefined;
  /** Called before every request, redirects and retries included; throws ReadLimitReached to end the read. */
  onRequest?: (() => void) | undefined;
}

/** A read its caller ended (`onRequest`): passed on as it is, never taken for a page that failed. */
export class ReadLimitReached extends Error {}

/** Requests a test of the settings sends at most, redirects included (POST /sources/test-api and /sources/test-feed). */
export const TEST_MAX_REQUESTS = 10;

/**
 * The limits of a test of the settings, which a person waits for: no retries (a 429 or 503 is the answer),
 * TEST_MAX_REQUESTS requests in all, and `timeoutMs` for the whole test, the request under way included.
 */
export function testLimits(timeoutMs: number): Required<Pick<ApiReadOptions, "retries" | "signal" | "onRequest">> {
  let sent = 0;
  return {
    retries: 0,
    signal: AbortSignal.timeout(timeoutMs),
    onRequest: () => {
      if (++sent > TEST_MAX_REQUESTS) throw new ReadLimitReached(`the test stopped after ${TEST_MAX_REQUESTS} requests, the most a test sends`);
    },
  };
}

export interface ApiPage {
  /** The page's items, cut to what is left of maxItems (empty when not modified). */
  items: unknown[];
  /** Items the page had in all. */
  total: number;
  /** How many of them count towards maxItems. */
  take: number;
  /** 304 Not Modified: the page is the one in `record`. */
  notModified: boolean;
  record: ApiPageRecord;
  /** Size of the response body. */
  bytes: number;
}

const scalar = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Fetched =
  | { notModified: true; headers: Record<string, string> }
  | { notModified: false; data: unknown; items: unknown[]; headers: Record<string, string>; url: string; bytes: number };

/** Plain http is accepted with headers only for the local machine. */
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** Configured headers (often credentials) are never sent in clear text over the network. */
function checkTransport(apiUrl: string, headers: Record<string, string>): void {
  const u = new URL(apiUrl);
  if (Object.keys(headers).length && u.protocol === "http:" && !LOOPBACK.test(u.hostname)) {
    throw new ApiPageError("the API headers are only sent over https: use an https:// address, or remove the headers");
  }
}

/** The cursor or next-page URL a response points to (only for cursor and nextUrl pagination). */
function linkedNext(p: ApiReadConfig["pagination"], data: unknown, pageUrl: string, apiUrl: string): string | null {
  if (p.type === "cursor") {
    const cursor = scalar(valueAt(data, p.cursorPath ?? ""));
    if (!cursor) return null;
    const c = new URL(apiUrl);
    c.searchParams.set(p.param ?? "cursor", cursor);
    return c.toString();
  }
  if (p.type === "nextUrl") {
    const link = scalar(valueAt(data, p.nextPath ?? ""));
    return link ? httpUrl(link, pageUrl) : null;
  }
  return null;
}

/**
 * One request. 429 and 503 are retried after Retry-After (or a short backoff), a few times (`retries`) and
 * never for longer than a minute at once; then ApiThrottled. A 304 counts only for the URL asked.
 */
async function fetchPage(url: string, cfg: ApiPagesConfig, o: ApiReadOptions, origin: string, known: ApiPageRecord | undefined): Promise<Fetched> {
  const sleep = o.sleep ?? pause;
  let validators = known;
  for (let attempt = 0; ; attempt++) {
    const sameOrigin = new URL(url).origin === origin;
    const res = await safeFetch(url, {
      allowPrivate: o.allowPrivate,
      maxBytes: MAX_RESPONSE_BYTES,
      accept: ACCEPT,
      headers: { ...(sameOrigin ? o.headers : {}), ...conditionalHeaders(validators ? { etag: validators.etag, last_modified: validators.lastModified } : null) },
      ...(o.signal ? { signal: o.signal } : {}),
      ...(o.onRequest ? { onRequest: o.onRequest } : {}),
    });
    if (res.status === 429 || res.status === 503) {
      const wait = retryAfterMs(res.headers["retry-after"]) ?? 1000 * 2 ** attempt;
      if (attempt >= (o.retries ?? MAX_RETRIES) || wait > MAX_RETRY_WAIT_MS) {
        throw new ApiThrottled(`HTTP ${res.status} (the API asks to slow down${wait > MAX_RETRY_WAIT_MS ? ` for ${Math.ceil(wait / 1000)} s` : ""})`, res.status);
      }
      o.check?.();
      await sleep(wait);
      continue;
    }
    if (res.status === 304) {
      // Validators vouch only for the page they came from, not for one after a redirect.
      if (validators && res.url === url) return { notModified: true, headers: res.headers };
      if (!validators) throw new ApiPageError("HTTP 304 to a request without validators");
      validators = undefined;
      continue;
    }
    if (res.status >= 400) throw new ApiPageError(`HTTP ${res.status}`, "http_error", res.status);
    const body = res.body.replace(/^﻿/, "");
    if (jsonTooDeep(body)) throw new ApiPageError(`the response is nested more than ${MAX_JSON_DEPTH} levels deep`);
    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch {
      throw new ApiPageError("the response is not JSON", "not_json");
    }
    const items = valueAt(data, cfg.itemsPath);
    if (!Array.isArray(items)) {
      throw new ApiPageError(cfg.itemsPath ? `no list of items at "${cfg.itemsPath}"` : "the response is not a list: set where the items are (items path)", "items_not_found");
    }
    return { notModified: false, data, items, headers: res.headers, url: res.url, bytes: res.bytes.length };
  }
}

const budgetMessage = (max: number) => `the responses read exceed ${Math.round(max / (1024 * 1024)) || "<1"} MB, the limit per sync`;
// Messages of reads that stopped with items or pages left (read as "could not read …").
const itemLimitMessage = (max: number) => `the items after the first ${max} (the API has more than the item limit: raise "Max items" in the source's settings)`;
const limitCheckMessage = (n: number, max: number, why: string) => `page ${n}, needed to tell whether more items follow the first ${max} (the item limit): ${why}`;
const emptyRunMessage = (n: number) => `the pages after page ${n} (pages ${n - 1} and ${n} are empty but point to a next page)`;

const validatorsOf = (headers: Record<string, string>, before?: ApiPageRecord) => {
  const etag = headers["etag"] || before?.etag;
  const lastModified = headers["last-modified"] || before?.lastModified;
  return { ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) };
};

/**
 * The API's pages, in order. The first page that cannot be read throws ApiPageError (ApiThrottled
 * when the API keeps asking to slow down). Stops at an empty or short page (page and offset), when
 * there is no next cursor or URL or it repeats, and when a page comes back the same as the one
 * before (an API that ignores the page parameter). A cursor or next URL is followed past an empty
 * page. With `known`, a page that did not change comes back as notModified, and the read goes on
 * the way it went last time. Throws ApiPageError when the read is incomplete: maxItems, the request
 * limit or the byte budget reached with items or pages left, or a second empty page in a row that
 * still points to a new next page. At maxItems, the next pages are asked for only to tell the end
 * of the list from more; when one cannot be read (throttling included), the read is incomplete.
 */
export async function* readApiPages(apiUrl: string, cfg: ApiPagesConfig, o: ApiReadOptions): AsyncGenerator<ApiPage> {
  checkTransport(apiUrl, o.headers);
  const p = cfg.pagination;
  const origin = new URL(apiUrl).origin;
  const known = new Map((o.known ?? []).map((r) => [r.url, r]));
  const sleep = o.sleep ?? pause;
  const maxBytes = o.maxBytes ?? MAX_SYNC_BYTES;
  let next: string | null = apiUrl;
  let pageNo = 1;
  let offset = 0;
  let count = 0;
  let bytes = 0;
  let previous = "";
  const requested = new Set<string>();
  /** The request for a page link, with the pagination parameters. */
  const requestUrl = (link: string) => {
    const u = new URL(link);
    if (p.type === "page") u.searchParams.set(p.param ?? "page", String(pageNo));
    if (p.type === "offset") u.searchParams.set(p.param ?? "offset", String(offset));
    if (p.type !== "none" && p.type !== "nextUrl" && p.size && p.sizeParam) u.searchParams.set(p.sizeParam, String(p.size));
    return u.toString();
  };
  for (let n = 1; next; n++) {
    o.check?.();
    const url = requestUrl(next);
    if (requested.has(url)) break;
    // At the limit, pages are asked for only to see whether more items follow; when that fails, it stays unknown.
    const atLimit = count >= o.maxItems;
    const stop = (why: string) => new ApiPageError(atLimit ? limitCheckMessage(n, o.maxItems, why) : `page ${n}: ${why}`);
    // Pages are left: stopping here is not the end of the list.
    if (n > MAX_REQUESTS) throw stop(`the limit of ${MAX_REQUESTS} requests per sync was reached`);
    if (bytes > maxBytes) throw stop(budgetMessage(maxBytes));
    requested.add(url);
    if (n > 1 && o.pageDelayMs) await sleep(o.pageDelayMs);

    const before = known.get(url);
    let page: Fetched;
    try {
      page = await fetchPage(url, cfg, o, origin, before);
    } catch (err) {
      if (err instanceof ReadLimitReached) throw err;
      // There even throttling keeps the items read: only whether more follow is unknown.
      if (atLimit) throw stop(pageError(err, (m) => m, o.allowPrivate).message);
      throw pageError(err, (m) => (n === 1 ? m : `page ${n}: ${m}`), o.allowPrivate);
    }
    const total = page.notModified ? before!.total : page.items.length;
    const fingerprint = page.notModified ? before!.fingerprint : sha256Hex(JSON.stringify(page.items));

    let following: string | null = null;
    const more = total > 0 && !(p.size && total < p.size);
    switch (p.type) {
      case "none":
        break;
      case "page":
        pageNo++;
        following = more ? apiUrl : null;
        break;
      case "offset":
        offset += total;
        following = more ? apiUrl : null;
        break;
      case "cursor":
      case "nextUrl":
        // Followed past an empty page too: some APIs filter items after paging them.
        following = page.notModified ? before!.next : linkedNext(p, page.data, page.url, apiUrl);
        break;
    }
    if (n > 1 && fingerprint === previous) {
      // Empty again but pointing somewhere new: more may follow, so the read is incomplete.
      if (!total && following && !requested.has(requestUrl(following))) throw new ApiPageError(emptyRunMessage(n));
      // The same page again (an API that ignores the page parameter): the end of the list.
      break;
    }
    previous = fingerprint;
    const take = Math.min(total, o.maxItems - count);
    count += take;
    const size = page.notModified ? 0 : page.bytes;
    bytes += size;
    // Validators vouch only for the URL that sent them, not for the request before a redirect.
    const validators = page.notModified ? validatorsOf(page.headers, before) : page.url === url ? validatorsOf(page.headers) : {};
    yield {
      items: page.notModified ? [] : page.items.slice(0, take),
      total,
      take,
      notModified: page.notModified,
      record: { url, ...validators, total, fingerprint, next: following },
      bytes: size,
    };
    // Items past the limit (on this page, or on the one asked for after it): the list goes on.
    if (take < total) throw new ApiItemLimit(itemLimitMessage(o.maxItems));
    next = following;
  }
}

// ---------------------------------------------------------------------------
// Sync and preview
// ---------------------------------------------------------------------------

export interface ApiSyncResult {
  /** Items read from the API. */
  items: number;
  /** Different items among them: an item listed twice (pages that shifted while reading) counts once. */
  distinct: number;
  /** Items that yielded no text although their body fields have some (skipped). */
  empty: number;
  /** External ids of items that could not be turned into a document this time (keep their old copy). */
  failed: string[];
  /** External ids of items whose body fields are all empty (keep their old copy). */
  noBody: string[];
  /** A page after the first could not be read, or a limit stopped the read: the documents of the pages not read are unknown. */
  pageError: string | null;
  /** The read stopped at the item limit with more items listed (pageError says so). */
  itemLimit: boolean;
  /** Every request answered 304 Not Modified: nothing was read or stored. */
  unchanged: boolean;
  /** The requests of a complete read, to send their validators next time; null after a partial one. */
  pages: ApiPageRecord[] | null;
}

/** Every page, or those read before a later page failed. The first failure, and throttling, throw. */
async function readAll(apiUrl: string, cfg: ApiReadConfig, o: ApiReadOptions): Promise<{ pages: ApiPage[]; pageError: string | null; itemLimit: boolean }> {
  const pages: ApiPage[] = [];
  try {
    for await (const page of readApiPages(apiUrl, cfg, o)) pages.push(page);
  } catch (err) {
    if (err instanceof ApiThrottled || !(err instanceof ApiPageError) || pages.length === 0) throw err;
    return { pages, pageError: err.message, itemLimit: err instanceof ApiItemLimit };
  }
  return { pages, pageError: null, itemLimit: false };
}

/**
 * The pages that answered 304 read again without validators, so every item is known. Null when
 * one of them changed in the meantime, items or next-page pointer (then the whole API is read again).
 */
async function fillUnchanged(
  apiUrl: string,
  cfg: ApiReadConfig,
  o: ApiReadOptions,
  pages: ApiPage[],
): Promise<{ pages: ApiPage[]; pageError: string | null } | null> {
  const origin = new URL(apiUrl).origin;
  const sleep = o.sleep ?? pause;
  const maxBytes = o.maxBytes ?? MAX_SYNC_BYTES;
  const p = cfg.pagination;
  let bytes = pages.reduce((sum, x) => sum + x.bytes, 0);
  const out: ApiPage[] = [];
  for (const [i, page] of pages.entries()) {
    if (!page.notModified) {
      out.push(page);
      continue;
    }
    // Like a later page failing: keep what was read, prune nothing.
    const partial = (why: string) => ({ pages: [...out, ...pages.slice(i + 1).filter((x) => !x.notModified)], pageError: `page ${i + 1}: ${why}` });
    if (bytes > maxBytes) return partial(budgetMessage(maxBytes));
    o.check?.();
    if (o.pageDelayMs) await sleep(o.pageDelayMs);
    let fresh: Fetched;
    try {
      fresh = await fetchPage(page.record.url, cfg, o, origin, undefined);
    } catch (err) {
      if (err instanceof ApiThrottled) throw new ApiThrottled(`page ${i + 1}: ${err.message}`, err.status);
      return partial((err as Error).message);
    }
    if (fresh.notModified || sha256Hex(JSON.stringify(fresh.items)) !== page.record.fingerprint) return null;
    // An empty page's next link counts too: the read follows it.
    if ((p.type === "cursor" || p.type === "nextUrl") && linkedNext(p, fresh.data, fresh.url, apiUrl) !== page.record.next) return null;
    bytes += fresh.bytes;
    const { url, total, fingerprint, next } = page.record;
    const validators = fresh.url === url ? validatorsOf(fresh.headers, page.record) : {};
    out.push({ ...page, items: fresh.items.slice(0, page.take), notModified: false, record: { url, ...validators, total, fingerprint, next }, bytes: fresh.bytes });
  }
  return { pages: out, pageError: null };
}

/**
 * Read every page and hand each document to `store` (which writes it, behind the sync lease).
 * Nothing is stored until the read ends. A failure on the first page, or an API that keeps
 * answering 429/503, throws: nothing changes. A later page failing, or a limit stopping the read
 * with items left, is reported in `pageError`: the items read are stored and the caller prunes
 * nothing. With `known` validators, a read where every request answers 304 is `unchanged`; when
 * only some changed, or the read stopped early, the others are read again in full so the caller
 * still sees every item read (and may prune after a complete read).
 */
export async function syncApi(
  apiUrl: string,
  cfg: ApiReadConfig,
  o: ApiReadOptions & { store: (doc: DocumentPayload) => Promise<void>; warn?: (msg: string, err: unknown) => void },
): Promise<ApiSyncResult> {
  let read = await readAll(apiUrl, cfg, o);
  if (read.pageError === null && read.pages.length && read.pages.every((p) => p.notModified)) {
    return { items: 0, distinct: 0, empty: 0, failed: [], noBody: [], pageError: null, itemLimit: false, unchanged: true, pages: read.pages.map((p) => p.record) };
  }
  if (read.pages.some((p) => p.notModified)) {
    // Pages that answered 304 are read again in full, also after a partial read (without them it could
    // hold no items and fail every sync). When one changed meanwhile, the API is read again without validators.
    const filled = await fillUnchanged(apiUrl, cfg, o, read.pages);
    if (filled) read = { pages: filled.pages, pageError: filled.pageError ?? read.pageError, itemLimit: read.itemLimit };
    else {
      read.pages = []; // free the first read before the second one
      read = await readAll(apiUrl, cfg, { ...o, known: undefined });
    }
  }
  const out: ApiSyncResult = { items: 0, distinct: 0, empty: 0, failed: [], noBody: [], pageError: read.pageError, itemLimit: read.itemLimit, unchanged: false, pages: read.pageError === null ? read.pages.map((p) => p.record) : null };
  const used = new Set<string>();
  const ready: DocumentPayload[] = [];
  for (const page of read.pages) {
    for (const item of page.items) {
      out.items++;
      let rendered: RenderedItem;
      try {
        rendered = await renderItem(item, cfg, apiUrl);
      } catch (err) {
        o.warn?.("api item could not be read", err);
        out.failed.push(itemKey(item, cfg).externalId);
        continue;
      }
      let externalId = rendered.externalId;
      if (used.has(externalId)) {
        // The same item twice (pages that shifted while reading): once is enough.
        if (rendered.ownId) continue;
        // Items without an id that share title and date: told apart by their order.
        for (let i = 2; used.has(externalId); i++) externalId = `${rendered.externalId}#${i}`;
      }
      used.add(externalId);
      if (rendered.noBody) out.noBody.push(externalId);
      else if (!rendered.doc) out.empty++;
      else ready.push({ ...rendered.doc, externalId });
    }
  }
  out.distinct = new Set([...used, ...out.failed]).size;
  // Most items without text look like a renamed body field, not items that lost theirs.
  if (mostWithoutText(out.noBody.length, used.size)) throw new ApiNoText(noTextMessage(out.noBody.length, used.size, cfg));
  for (const doc of ready) await o.store(doc);
  return out;
}

/** The first documents the settings yield, without storing anything. */
export async function previewApi(
  apiUrl: string,
  cfg: ApiReadConfig,
  o: Omit<ApiReadOptions, "maxItems">,
  max = 3,
): Promise<{ itemCount: number; documents: (DocumentPayload & { published: string | null; modified: string | null })[] }> {
  for await (const page of readApiPages(apiUrl, cfg, { ...o, maxItems: 5000 })) {
    const documents = [];
    // A sample of the page shows whether the body fields still hold the text.
    const sample = page.items.slice(0, Math.max(max, PREVIEW_SAMPLE));
    let noBody = 0;
    for (const item of sample) {
      const { doc, noBody: none } = await renderItem(item, cfg, apiUrl);
      if (none) noBody++;
      if (!doc || documents.length >= max) continue;
      const content = doc.content.length > PREVIEW_CHARS ? `${doc.content.slice(0, PREVIEW_CHARS)}…` : doc.content;
      documents.push({ ...doc, content, published: doc.published ?? null, modified: doc.modified ?? null });
    }
    if (mostWithoutText(noBody, sample.length)) throw new ApiNoText(noTextMessage(noBody, sample.length, cfg));
    return { itemCount: page.total, documents };
  }
  return { itemCount: 0, documents: [] };
}
