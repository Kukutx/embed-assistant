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
export type RefusedList = Omit<ShorterList, "id"> & { scope: string; digest: string };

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

const isCount = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;

/**
 * The list the last sync refused, while the source is read with the settings that read it; null otherwise. Only a
 * refusal whose acceptance a sync applies (its counts and the digest of what it removes: see acceptanceOf) is shown
 * and accepted: one stored without them (by an unreleased build) is none, and the next sync refuses the list again.
 */
export function refusedState(source: Pick<SourceRow, "type" | "url" | "config" | "max_pages" | "sync_state">): RefusedList | null {
  if (source.type !== "api") return null;
  const refused = (source.sync_state as ApiSyncState | null | undefined)?.refused;
  if (!refused || refused.scope !== apiScopeKey(source)) return null;
  if (typeof refused.digest !== "string" || ![refused.items, refused.lastComplete, refused.toRemove].every(isCount) || !Array.isArray(refused.titles)) return null;
  return refused;
}

/**
 * The id of a refused list (`shorterList.id`), which an acceptance names: it changes with anything accepting the
 * list would do (the source it removes from, the documents it removes, the counts shown, the settings it was read
 * with), and stays the same when a later sync refuses the same list again.
 */
export function shorterListId(sourceId: string, refused: RefusedList): string {
  return sha256Hex(JSON.stringify([sourceId, refused.scope, refused.digest, refused.items, refused.lastComplete, refused.toRemove])).slice(0, 32);
}

/** What the source shows of the list the last sync refused (see refusedState). */
export function refusedList(source: Pick<SourceRow, "id" | "type" | "url" | "config" | "max_pages" | "sync_state">): ShorterList | null {
  const refused = refusedState(source);
  return refused && { id: shorterListId(source.id, refused), items: refused.items, lastComplete: refused.lastComplete, toRemove: refused.toRemove, titles: refused.titles };
}
