/**
 * What an `api` source remembers between syncs (knowledge_sources.sync_state): written by the sync
 * (ingest.ts), and partly shown with the source (store.ts).
 */
import type { ShorterList } from "@embed-assistant/protocol";
import type { SourceRow } from "../db/store.js";
import { sha256Hex } from "../lib/crypto.js";
import type { ApiPageRecord } from "./connectors/jsonApi.js";

/**
 * A list a sync refused (less than half of goodItems, or empty): what the source shows, the settings it was
 * read with, and a digest of the ids of the documents accepting it removes (never shown: an accepted sync
 * removes exactly those, or nothing).
 */
export type RefusedList = ShorterList & { scope: string; digest: string };

export interface ApiSyncState {
  /** Validators of the last complete, clean read, when the API sent some: hash of the settings, limits and readers it used. */
  key?: string;
  pages?: ApiPageRecord[];
  /** Digest of the documents that read left (external id and content hash). */
  documents?: string;
  /** Items read by the last sync that removed what was gone, and the settings it read with. */
  goodItems?: number;
  scope?: string;
  /** The list the last sync refused. */
  refused?: RefusedList;
}

/** The item count of the last good sync is compared only while the address, settings and item limit stay the same. */
export function apiScopeKey(source: Pick<SourceRow, "url" | "config" | "max_pages">): string {
  return sha256Hex(JSON.stringify([source.url, source.config, source.max_pages]));
}

/** The list the last sync refused, while the source is read with the settings that read it; null otherwise. */
export function refusedState(source: Pick<SourceRow, "type" | "url" | "config" | "max_pages" | "sync_state">): RefusedList | null {
  if (source.type !== "api") return null;
  const refused = (source.sync_state as ApiSyncState | null | undefined)?.refused;
  if (!refused || refused.scope !== apiScopeKey(source) || typeof refused.digest !== "string") return null;
  return refused;
}

/** What the source shows of the list the last sync refused (see refusedState). */
export function refusedList(source: Pick<SourceRow, "type" | "url" | "config" | "max_pages" | "sync_state">): ShorterList | null {
  const refused = refusedState(source);
  return refused && { items: refused.items, lastComplete: refused.lastComplete, toRemove: refused.toRemove, titles: refused.titles };
}
