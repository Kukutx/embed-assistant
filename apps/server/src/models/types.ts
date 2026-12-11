import type { AddressForm, Region } from "@m-ai-a/protocol";
import { maskSecrets } from "../lib/secrets.js";

/** Plain text turn (stored conversation history). */
export interface TextTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResult {
  callId: string;
  name: string;
  content: string;
  isError?: boolean;
}

/** A tool the model may call (JSON Schema input). */
export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** An image the user attached (only on the current question). */
export interface ImageInput {
  mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  /** Base64, no data: prefix. */
  data: string;
}

/**
 * One turn of the provider-neutral transcript. Assistant turns produced in this
 * run may carry the provider's raw content (`raw`), which the same provider
 * replays verbatim (e.g. reasoning blocks that must accompany tool calls).
 */
export type ChatTurn =
  | { role: "user"; content: string; images?: ImageInput[] }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[]; raw?: { provider: string; content: unknown } }
  | { role: "tool"; results: ToolResult[] };

/** A retrieved passage, numbered as the model should cite it ([1], [2], ...). */
export interface SourcePassage {
  index: number;
  /** The chunk it comes from, when it comes from the index (a follow-up search leaves it out). */
  chunkId?: string | undefined;
  documentId: string;
  title: string;
  url: string | null;
  heading: string | null;
  content: string;
  /** Dates the document declares about itself (ISO 8601), when known. */
  published?: string | null | undefined;
  modified?: string | null | undefined;
  /** A verified answer the team wrote (from an `answers` source). */
  verified?: boolean | undefined;
  /** Cosine similarity (0-1) to the question, when the vector search found the passage. */
  similarity?: number | undefined;
  /**
   * Passages of other pages with (almost) the same text that retrieval left out for this one, best
   * first: an answer that only quotes passages quotes one in its place, under its number, when that
   * one fits the question and this one does not.
   */
  copies?: SourcePassage[] | undefined;
}

export interface ChatRequest {
  /** Stable instructions (cacheable). */
  system: string;
  /** Conversation so far, ending with the user's question (sources already inlined by the prompt builder). */
  messages: ChatTurn[];
  /** The raw question and sources, for providers that do not call an LLM (extractive). */
  question: string;
  sources: SourcePassage[];
  maxOutputTokens: number;
  signal: AbortSignal;
  /** Tools the model may call. Providers without tool support ignore them. */
  tools?: ToolDef[];
  /** Language of the answer (en, it, zh...), for text a provider writes itself (extractive). */
  language?: string;
  /** The assistant's form of address (1.0.47), for that text; absent = `default`. */
  address?: AddressForm;
  /** Answers that only quote passages (extractive) quote none whose fit is below this (0 to 1; 0 = off). */
  quotesFloor?: number;
  /** ...except passages the vector search found at least this similar to the question (0 = none on that alone). */
  quotesMinSimilarity?: number;
  /** The text the keyword search used for `sources` (`question` when unset): what quotes are judged against. */
  quotesQuery?: string;
  /**
   * Awaited before the call goes on to another deployment after one failed (a failover). What it throws ends the call
   * instead, so a caller can stop there (e.g. a run whose widget was paused meanwhile starts no other model).
   */
  beforeFailover?: () => Promise<void>;
  /**
   * Called once when a call the provider took ends without its usage chunk (stopped, failed, cut off, or the caller
   * stopped reading): the tokens used so far, estimated where the provider did not say. Never with a usage chunk too.
   * The router adds the deployment.
   */
  onPartialUsage?: (usage: { inputTokens: number; outputTokens: number }, deploymentId?: string) => void;
}

export type ChatChunk =
  | { type: "text"; text: string }
  | { type: "usage"; inputTokens: number; outputTokens: number }
  | { type: "refusal" }
  | { type: "tool_call"; call: ToolCall }
  /** Provider-specific assistant content to replay on the next step of a tool loop. */
  | { type: "raw"; provider: string; content: unknown }
  /** The passages the answer cites, under the numbers it gives them (answers that only quote passages may quote a copy in a passage's place). */
  | { type: "sources"; sources: SourcePassage[] };

export interface ChatModel {
  /** Deployment id, unique in the registry. */
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  /** Accepts images in user turns. The router strips them (with a note) for models that do not. */
  readonly vision?: boolean;
  /** Context window in tokens, when known to be small; long inputs (files) are cut to fit it. */
  readonly contextTokens?: number | undefined;
  /** API address, when not the provider's default (reports tell local servers from cloud ones). */
  readonly baseUrl?: string | undefined;
  /** The operator's say on data privacy: true = may get a private assistant's data, false = counts as outside (models/location.ts). */
  readonly privateOverride?: boolean | undefined;
  /** Counts as outside whatever its address (models/location.ts). */
  readonly outside?: boolean | undefined;
  /**
   * The address guard refuses its address, so no call reaches it: `outbound` while private addresses
   * may not be called, `address` always (a cloud metadata service).
   */
  readonly refusedAddress?: "outbound" | "address" | undefined;
  /** Where it processes the data as the operator set it (models/region.ts); unset: the default for its address. */
  readonly region?: Region | undefined;
  /** False when credentials are missing; the router skips it. */
  available(): boolean;
  stream(req: ChatRequest): AsyncIterable<ChatChunk>;
}

export interface EmbeddingModel {
  readonly id: string;
  readonly model: string;
  /** API address (where the texts go). */
  readonly baseUrl?: string | undefined;
  /** The operator's say on data privacy: true = may get a private assistant's data, false = counts as outside (models/location.ts). */
  readonly privateOverride?: boolean | undefined;
  /** Where it processes the texts as the operator set it (models/region.ts); unset: the default for its address. */
  readonly region?: Region | undefined;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

/** Provider failure. `retryable` errors may fail over to the next deployment if no text was emitted yet. */
export class ModelError extends Error {
  /** What the model server answered (shortened, key-like strings hidden): for server logs only, never sent or stored. */
  readonly detail?: string;

  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
    detail?: string,
  ) {
    super(message);
    this.name = "ModelError";
    if (detail !== undefined) this.detail = maskSecrets(detail);
  }
}

export const isRetryableStatus = (status: number): boolean => status === 408 || status === 409 || status === 429 || status >= 500;

/**
 * Whether another deployment may answer after this error: temporary failures, and problems of this
 * deployment's account or server (bad or revoked key, no credit, model not loaded) rather than of the request.
 */
export function failsOver(status: number, message = ""): boolean {
  if (isRetryableStatus(status) || [401, 402, 403, 404].includes(status)) return true;
  return status === 400 && /credit balance|billing|quota|insufficient (funds|credit)|no models? (is |are )?loaded|model .{0,80}not (found|loaded)|model_not_found/i.test(message);
}
