/**
 * `suggestions` sources (1.0.43): a JSON list of suggested questions (a portal's most searched pages, say), read
 * with the reader of `api` sources: paging, headers, the address guard, conditional requests. Items are cleaned and
 * kept as suggestion items, never as documents: they answer nothing and no search finds them.
 */
import type { SuggestionFeedSettings } from "@embed-assistant/protocol";
import { parse } from "node-html-parser";
import type { Sql } from "../db/pool.js";
import { defaultLanguage } from "../i18n/messages.js";
import { readApiPages, ReadLimitReached, valueAt, type ApiPageRecord, type ApiReadOptions } from "../knowledge/connectors/jsonApi.js";
import { sha256Hex } from "../lib/crypto.js";
import { newId } from "../lib/ids.js";
import { redactPii } from "../lib/pii.js";
import { requestSuggestionCheck } from "./queue.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

/** Items read from a feed at most: only the top of a ranked list is needed. */
export const FEED_MAX_ITEMS = 100;
/** Days an item stays after the last read that had it: a feed that fails keeps its items this long. */
export const FEED_KEEP_DAYS = 7;
/** How often a feed is read when its creation does not say (`syncIntervalHours` omitted). */
export const FEED_SYNC_HOURS = 24;
/** The longest a feed may wait between reads: read again a day before its items stop showing (null, by hand, is allowed). */
export const FEED_MAX_SYNC_HOURS = FEED_KEEP_DAYS * 24 - 24;
/** Items a test of the settings shows. */
export const FEED_PREVIEW_ITEMS = 10;
/** Length of a suggested question, as for typed ones. */
const MIN_CHARS = 3;
const MAX_CHARS = 120;

/** Why an item is not used. */
export type FeedSkip = "no_text" | "too_short" | "too_long" | "personal_data" | "duplicate";

/** One item as read, used or not. */
export interface ReadItem {
  externalId: string;
  language: string;
  text: string;
  rank: number;
  targetUrl: string | null;
  skipped: FeedSkip | null;
}

/** A field as one line of plain text: tags removed, entities decoded, spaces collapsed. */
export function plainText(v: unknown): string {
  const raw = typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
  return parse(raw).text.replace(/\s+/g, " ").trim();
}

/** A language code from the feed (`it`, `pt-BR`, `EN`): its base, lowercase; null when it is none. */
function languageCode(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const base = v.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return /^[a-z]{2,3}$/.test(base) ? base : null;
}

function webUrl(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  try {
    const u = new URL(v.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function number(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * The items of a read by rank (the list's order among equal ranks), each with why it is skipped: no text, shorter
 * than 3 or longer than 120 characters, personal data (masking would change it), or an item already listed. Blocked
 * terms belong to each assistant: its check finds nothing for them, so they never show.
 */
export function feedItems(raw: unknown[], cfg: Pick<SuggestionFeedSettings, "fields" | "language">): ReadItem[] {
  const fallback = cfg.language ?? defaultLanguage();
  const at = (item: unknown, path: string) => (path ? valueAt(item, path) : undefined);
  const items = raw.map((item, i) => {
    const text = plainText(at(item, cfg.fields.text));
    const language = languageCode(at(item, cfg.fields.language)) ?? fallback;
    const own = at(item, cfg.fields.id);
    const externalId =
      typeof own === "string" && own.trim() ? own.trim().slice(0, 300) : typeof own === "number" ? String(own) : `text:${sha256Hex(`${language}\n${text}`).slice(0, 32)}`;
    return { i, externalId, language, text, rank: number(at(item, cfg.fields.rank)) ?? i + 1, targetUrl: webUrl(at(item, cfg.fields.url)) };
  });
  items.sort((a, b) => a.rank - b.rank || a.i - b.i);
  const seen = new Set<string>();
  return items.map(({ i: _i, ...x }): ReadItem => {
    const skipped: FeedSkip | null = !x.text
      ? "no_text"
      : x.text.length < MIN_CHARS
        ? "too_short"
        : x.text.length > MAX_CHARS
          ? "too_long"
          : redactPii(x.text) !== x.text
            ? "personal_data"
            : seen.has(x.externalId)
              ? "duplicate"
              : null;
    if (!skipped) seen.add(x.externalId);
    return { ...x, skipped };
  });
}

/** What a read brought: the items (none when every request answered 304), and the requests, for validators next time. */
export interface FeedRead {
  raw: unknown[];
  unchanged: boolean;
  pages: ApiPageRecord[];
}

/**
 * The first `maxItems` items (100 at most), page by page; the pages after them are not asked for. A page that
 * cannot be read throws (ApiPageError, ApiThrottled). With `known`, a read where every request answered 304 is
 * `unchanged`; when only some did, the feed is read again in full. A read its caller ends after some pages
 * (`onRequest`: a test's limit of requests) keeps the items of those pages.
 */
export async function readFeed(
  url: string,
  cfg: Pick<SuggestionFeedSettings, "itemsPath" | "pagination">,
  o: Omit<ApiReadOptions, "maxItems"> & { maxItems?: number },
): Promise<FeedRead> {
  const max = Math.min(o.maxItems ?? FEED_MAX_ITEMS, FEED_MAX_ITEMS);
  const once = async (known: ApiPageRecord[] | undefined) => {
    const raw: unknown[] = [];
    const pages: ApiPageRecord[] = [];
    let cached = 0;
    let taken = 0;
    try {
      for await (const page of readApiPages(url, cfg, { ...o, maxItems: max, known })) {
        pages.push(page.record);
        if (page.notModified) cached++;
        raw.push(...page.items);
        taken += page.take;
        if (taken >= max || page.take < page.total) break;
      }
    } catch (err) {
      if (!(err instanceof ReadLimitReached) || !pages.length) throw err;
    }
    return { raw, pages, cached };
  };
  const first = await once(o.known);
  if (first.pages.length && first.cached === first.pages.length) return { raw: [], unchanged: true, pages: first.pages };
  const read = first.cached ? await once(undefined) : first;
  return { raw: read.raw.slice(0, max), unchanged: false, pages: read.pages };
}

/** suggestion_items rows `i` that can show: not hidden, read within FEED_KEEP_DAYS. */
export const shownItem = (sql: Tx) => sql`NOT i.hidden AND i.seen_at > now() - make_interval(days => ${FEED_KEEP_DAYS})`;

/** The feed's items changed: the assistants that show it check their suggestions again. */
export async function feedChanged(sql: Tx, tenantId: string, sourceId: string): Promise<void> {
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM assistants WHERE tenant_id = ${tenantId} AND suggestion_sources->>'feedSourceId' = ${sourceId} ORDER BY id`;
  for (const r of rows) await requestSuggestionCheck(sql, tenantId, r.id);
}

/**
 * Stores a read's items: each written (or brought up to date), the others dropped unless a person hid them, so Hide
 * survives an item leaving the list and coming back. The rank stored is each item's place in `items`, as feedItems
 * sorts them: items of equal rank keep the list's order wherever items go by rank (loadItemsOf, shownPrint). Returns
 * whether what can show changed, and what shows now.
 */
export async function storeFeedItems(tx: Tx, tenantId: string, sourceId: string, items: ReadItem[]): Promise<{ changed: boolean; print: string }> {
  const before = await shownPrint(tx, tenantId, sourceId);
  for (const [n, it] of items.entries()) {
    await tx`
      INSERT INTO suggestion_items (id, tenant_id, origin, source_id, external_id, language, text, rank, target_url, seen_at)
      VALUES (${newId("sgi")}, ${tenantId}, 'feed', ${sourceId}, ${it.externalId}, ${it.language}, ${it.text}, ${n + 1}, ${it.targetUrl}, now())
      ON CONFLICT (source_id, external_id) DO UPDATE SET
        language = EXCLUDED.language, text = EXCLUDED.text, rank = EXCLUDED.rank, target_url = EXCLUDED.target_url, seen_at = now()`;
  }
  await tx`
    DELETE FROM suggestion_items
    WHERE tenant_id = ${tenantId} AND source_id = ${sourceId} AND NOT hidden AND NOT (external_id = ANY(${items.map((i) => i.externalId)}))`;
  const after = await shownPrint(tx, tenantId, sourceId);
  return { changed: after !== before, print: after };
}

/**
 * Every request answered 304: the items of the last read are current again, hidden ones too (so they stay in the
 * console, to show again). A read writes all its items in one transaction, at one time: the latest one.
 */
export async function touchFeedItems(tx: Tx, tenantId: string, sourceId: string): Promise<void> {
  await tx`
    UPDATE suggestion_items SET seen_at = now()
    WHERE tenant_id = ${tenantId} AND source_id = ${sourceId}
      AND seen_at = (SELECT max(seen_at) FROM suggestion_items WHERE tenant_id = ${tenantId} AND source_id = ${sourceId})`;
}

/** Items not read again within FEED_KEEP_DAYS go, so a feed gone for good stops showing; hidden ones stay hidden. */
export async function dropStaleItems(tx: Tx, tenantId: string, sourceId: string): Promise<boolean> {
  const gone = await tx`
    DELETE FROM suggestion_items
    WHERE tenant_id = ${tenantId} AND source_id = ${sourceId} AND NOT hidden AND seen_at <= now() - make_interval(days => ${FEED_KEEP_DAYS}) RETURNING id`;
  return gone.length > 0;
}

/**
 * The feed's items that can show, in one value. In the order the checks take them (loadItemsOf): a reorder that
 * brings an item into the first ones of its language changes it too.
 */
export async function shownPrint(sql: Tx, tenantId: string, sourceId: string): Promise<string> {
  const [r] = await sql<{ h: string | null }[]>`
    SELECT md5(string_agg(i.language || ':' || i.text || ':' || coalesce(i.target_url, ''), E'\\n' ORDER BY i.language, i.rank, i.id)) AS h
    FROM suggestion_items i WHERE i.tenant_id = ${tenantId} AND i.source_id = ${sourceId} AND ${shownItem(sql)}`;
  return r?.h ?? "";
}

/** A read's skipped items, for the source's status: "3 item(s) skipped: 2 too_long, 1 personal_data". */
export function skippedNote(items: ReadItem[]): string | null {
  const counts = new Map<FeedSkip, number>();
  for (const it of items) if (it.skipped) counts.set(it.skipped, (counts.get(it.skipped) ?? 0) + 1);
  const n = [...counts.values()].reduce((a, b) => a + b, 0);
  return n ? `${n} item(s) skipped: ${[...counts].map(([k, v]) => `${v} ${k}`).join(", ")}` : null;
}
