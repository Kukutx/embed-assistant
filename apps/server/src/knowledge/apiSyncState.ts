/**
 * What a crawled source remembers between syncs (knowledge_sources.sync_state): written by the sync
 * (ingest.ts), and partly shown with the source (store.ts). List sources (`api`, `sitemap` for a sitemap.xml
 * or llms.txt) keep the measure of their list and a list a sync refused; every crawled source keeps why its last
 * sync read it only in part.
 */
import type { ShorterList, SourceSyncNote } from "@m-ai-a/protocol";
import type { SourceRow } from "../db/store.js";
import { sha256Hex } from "../lib/crypto.js";
import type { ApiPageRecord } from "./connectors/jsonApi.js";

/**
 * A list a sync refused (less than half of what it was measured against, see listBaseline, or empty): what the
 * source shows, the settings it was read with, and a digest of the ids of the documents accepting it removes
 * (never shown: an accepted sync removes exactly those, or nothing).
 */
export type RefusedList = Omit<ShorterList, "id" | "listedBy"> & { scope: string; digest: string };

export interface ApiSyncState {
  /** api sources: validators of the last complete, clean read, when the API sent some: hash of the settings, limits and readers it used. */
  key?: string;
  pages?: ApiPageRecord[];
  /** Digest of the documents that read left (external id and content hash). */
  documents?: string;
  /** Items read by the last sync that removed what was gone, and the settings it read with. */
  goodItems?: number;
  scope?: string;
  /** The list the last sync refused. */
  refused?: RefusedList;
  /**
   * Why the last sync read the source only in part (it removed nothing, but for pages read in part from a list), under
   * the settings it read with (apiScopeKey).
   */
  partial?: { scope: string; notes: SourceSyncNote[] };
}

/** Sources that read a list (an API's items, a sitemap's or llms.txt's pages): the shorter-list guard protects them. */
export const isListSource = (type: string): boolean => type === "api" || type === "sitemap";

/** An llms.txt index, read as a markdown list of links (a `sitemap` source at such an address). */
export const isLlmsTxt = (url: string): boolean => /\/llms(-full)?\.txt$/i.test(new URL(url).pathname);

/** What lists a list source's items: an API, a sitemap or an llms.txt index (null for other sources). */
export function listedBy(source: Pick<SourceRow, "type" | "url">): ShorterList["listedBy"] | null {
  if (source.type === "api") return "api";
  if (source.type === "sitemap") return isLlmsTxt(source.url!) ? "llms_txt" : "sitemap";
  return null;
}

/** The item count of the last good sync is compared only while the address, settings and item limit stay the same. */
export function apiScopeKey(source: Pick<SourceRow, "url" | "config" | "max_pages">): string {
  return sha256Hex(JSON.stringify([source.url, source.config, source.max_pages]));
}

const isCount = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;

/** What a list is measured against (see listBaseline). */
export interface ListBaseline {
  count: number;
  /** `count` is the documents the source holds, not the items of its last good sync. */
  held: boolean;
}

/**
 * What a list read now is measured against (the shorter-list guard): the larger of the items of the last sync that
 * removed what was gone, under the same address, settings and item limit, and `held`, the documents the source holds
 * once the read stored what it listed. Documents stored by syncs that removed nothing (a page or too many items
 * failed, a list refused) are so never removed by a list under half of them without a refusal, nor after a change of
 * the settings. Safe to compare: a sync that removes leaves no more documents than items listed, which become the
 * measure. Counted after the read, the same list refused again is measured the same (its id stays). Null for a source
 * with neither: any list is taken, an empty one fails the sync.
 */
export function listBaseline(state: ApiSyncState | null | undefined, scope: string, held: number): ListBaseline | null {
  const measure = state?.goodItems !== undefined && state.scope === scope ? state.goodItems : undefined;
  if (measure === undefined) return held > 0 ? { count: held, held: true } : null;
  return held > measure ? { count: held, held: true } : { count: measure, held: false };
}

/**
 * The list the last sync refused, while the source is read with the settings that read it; null otherwise. Only a
 * refusal whose acceptance a sync applies (its counts and the digest of what it removes: see acceptanceOf) is shown
 * and accepted: one stored without them (by an unreleased build) is none, and the next sync refuses the list again.
 */
export function refusedState(source: Pick<SourceRow, "type" | "url" | "config" | "max_pages" | "sync_state">): RefusedList | null {
  if (!isListSource(source.type)) return null;
  const refused = (source.sync_state as ApiSyncState | null | undefined)?.refused;
  if (!refused || refused.scope !== apiScopeKey(source)) return null;
  if (typeof refused.digest !== "string" || ![refused.items, refused.lastComplete, refused.toRemove].every(isCount) || typeof refused.held !== "boolean" || !Array.isArray(refused.titles)) return null;
  return refused;
}

/**
 * The id of a refused list (`shorterList.id`), which an acceptance names: it changes with anything accepting the
 * list would do (the source it removes from, the documents it removes, the counts shown and what they count, the
 * settings it was read with), and stays the same when a later sync refuses the same list again.
 */
export function shorterListId(sourceId: string, refused: RefusedList): string {
  return sha256Hex(JSON.stringify([sourceId, refused.scope, refused.digest, refused.items, refused.lastComplete, refused.held, refused.toRemove])).slice(0, 32);
}

/**
 * Why the last sync read the source only in part (pages left unread, or read only in part), while the source is read
 * with the settings that read it and no other sync is queued or under way (those decide again); none otherwise.
 */
export function syncNotes(source: Pick<SourceRow, "status" | "url" | "config" | "max_pages" | "sync_state">): SourceSyncNote[] {
  const partial = (source.sync_state as ApiSyncState | null | undefined)?.partial;
  if (source.status !== "succeeded" || !partial || partial.scope !== apiScopeKey(source) || !Array.isArray(partial.notes)) return [];
  return partial.notes.filter((n) => {
    if (n.code === "sitemap_unread" || n.code === "start_unread") return typeof n.params?.url === "string";
    if (n.code === "pages_unread" || n.code === "pages_cut" || n.code === "gone_removed") return isCount(n.params?.count);
    return (n.code === "page_limit" || n.code === "sitemap_files") && isCount(n.params?.limit);
  });
}

/** What the source shows of the list the last sync refused (see refusedState). */
export function refusedList(source: Pick<SourceRow, "id" | "type" | "url" | "config" | "max_pages" | "sync_state">): ShorterList | null {
  const refused = refusedState(source);
  return (
    refused && {
      id: shorterListId(source.id, refused),
      items: refused.items,
      lastComplete: refused.lastComplete,
      held: refused.held,
      toRemove: refused.toRemove,
      titles: refused.titles,
      listedBy: listedBy(source)!,
    }
  );
}
