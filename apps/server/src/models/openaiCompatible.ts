import type { Region } from "@m-ai-a/protocol";
import type { ChatChunk, ChatModel, ChatRequest, ChatTurn, EmbeddingModel } from "./types.js";
import { ModelError, failsOver, isRetryableStatus } from "./types.js";
import { readSseData } from "./sse.js";
import { errorText, readText, ResponseTooLarge, responseLimits } from "./limits.js";
import { callDeadline, DEFAULT_FIRST_TOKEN_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, streamError, type CallDeadline } from "./deadline.js";
import { injectTraceHeaders } from "../lib/telemetry.js";
import { estimateInputTokens, estimateTokens } from "./usageEstimate.js";

export interface OpenAICompatibleOptions {
  id: string;
  baseUrl: string;
  model: string;
  apiKey?: string | undefined;
  /** Some servers (e.g. Ollama) need no key; mark them always available. */
  requiresKey: boolean;
  /** The model accepts images (`image_url` content parts). */
  vision?: boolean;
  contextTokens?: number | undefined;
  /** Longest time one streamed answer may take (ms). */
  timeoutMs?: number;
  /** Longest wait for the first token (ms). */
  firstTokenTimeoutMs?: number | undefined;
  /** Longest pause between two tokens once the answer started (ms). */
  stallTimeoutMs?: number | undefined;
  /** Replaces the global fetch (address checks for servers an admin entered in the console). */
  fetch?: typeof fetch;
  /** true = may get a private assistant's data, false = counts as outside (models/location.ts). */
  privateOverride?: boolean | undefined;
  /** Counts as outside whatever its address (models/location.ts). */
  outside?: boolean | undefined;
  /** The address guard refuses its address (ChatModel.refusedAddress). */
  refusedAddress?: "outbound" | "address" | undefined;
  /** Where it processes the data as the operator set it (ChatModel.region). */
  region?: Region | undefined;
}

/**
 * Chat Completions protocol: covers OpenAI and every compatible server
 * (Ollama, vLLM, LM Studio, Mistral, DeepSeek, gateways such as LiteLLM).
 */
export class OpenAICompatibleChat implements ChatModel {
  readonly provider = "openai-compatible";
  readonly id: string;
  readonly model: string;
  readonly vision: boolean;
  readonly contextTokens: number | undefined;
  readonly baseUrl: string;
  readonly privateOverride: boolean | undefined;
  readonly outside: boolean | undefined;
  readonly refusedAddress: "outbound" | "address" | undefined;
  readonly region: Region | undefined;
  constructor(private readonly o: OpenAICompatibleOptions) {
    this.id = o.id;
    this.model = o.model;
    this.vision = o.vision ?? false;
    this.contextTokens = o.contextTokens;
    this.baseUrl = o.baseUrl;
    this.privateOverride = o.privateOverride;
    this.outside = o.outside;
    this.refusedAddress = o.refusedAddress;
    this.region = o.region;
  }

  available(): boolean {
    return !this.o.requiresKey || Boolean(this.o.apiKey);
  }

  async *stream(req: ChatRequest): AsyncIterable<ChatChunk> {
    const deadline = callDeadline(req.signal, this.o.timeoutMs ?? DEFAULT_TIMEOUT_MS, this.o.firstTokenTimeoutMs ?? DEFAULT_FIRST_TOKEN_TIMEOUT_MS, this.o.stallTimeoutMs);
    try {
      yield* this.read(req, deadline);
    } finally {
      deadline.done();
    }
  }

  private async *read(req: ChatRequest, deadline: CallDeadline): AsyncIterable<ChatChunk> {
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(`${this.o.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        signal: deadline.signal,
        headers: {
          "content-type": "application/json",
          ...injectTraceHeaders({}),
          ...(this.o.apiKey ? { authorization: `Bearer ${this.o.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.o.model,
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: req.maxOutputTokens,
          messages: [{ role: "system", content: req.system }, ...toOpenAIMessages(req.messages)],
          ...(req.tools?.length
            ? { tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })) }
            : {}),
        }),
      });
    } catch (err) {
      if (req.signal.aborted) throw err;
      const expired = deadline.expired(false);
      if (expired) throw expired;
      // "fetch failed" alone says nothing: add the cause (refused, DNS, blocked address…).
      const cause = (err as Error).cause instanceof Error ? `: ${((err as Error).cause as Error).message}` : "";
      throw Object.assign(new ModelError(`connection failed: ${(err as Error).message}${cause}`, true), { cause: err });
    }
    if (!res.ok || !res.body) {
      const text = await errorText(res);
      throw new ModelError(`upstream ${res.status}`, failsOver(res.status, text), res.status, text.slice(0, 300));
    }
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let emitted = false;
    // A stream that stops without [DONE] or a finish reason was cut off (e.g. the model server crashed).
    let finished = false;
    /** Characters the model wrote (text, reasoning, tool arguments), to estimate output an early end leaves unreported. */
    let wrote = 0;
    let reported = false;
    let complete = false;
    // The server took the call: from here its prompt is billed, also when the answer ends early.
    try {
      try {
        for await (const data of readSseData(res.body)) {
          if (data === "[DONE]") {
            finished = true;
            break;
          }
          let parsed: {
            choices?: {
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                reasoning?: string | null;
                tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
              };
              finish_reason?: string | null;
            }[];
            usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
            error?: { message?: string } | string;
          };
          try {
            parsed = JSON.parse(data);
          } catch {
            continue;
          }
          if (parsed.error) {
            const message = typeof parsed.error === "string" ? parsed.error : parsed.error.message;
            throw new ModelError("stream error", !emitted, undefined, String(message ?? "unknown").slice(0, 300));
          }
          const choice = parsed.choices?.[0];
          if (choice?.finish_reason) finished = true;
          const d = choice?.delta;
          // Reasoning and tool calls count as the model answering, not only text.
          if (d?.content || d?.reasoning_content || d?.reasoning || d?.tool_calls?.length) deadline.started();
          wrote += (d?.content?.length ?? 0) + (d?.reasoning_content?.length ?? 0) + (d?.reasoning?.length ?? 0);
          for (const tc of d?.tool_calls ?? []) wrote += tc.function?.arguments?.length ?? 0;
          const delta = d?.content;
          if (delta) {
            emitted = true;
            yield { type: "text", text: delta };
          }
          for (const tc of d?.tool_calls ?? []) {
            const i = tc.index ?? 0;
            const cur = calls.get(i) ?? { id: "", name: "", args: "" };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            if (tc.function?.arguments) cur.args += tc.function.arguments;
            // Arguments sent in many small pieces: as long as a line at most (MODEL_STREAM_LINE_MAX_BYTES).
            if (cur.name.length + cur.args.length > responseLimits().lineBytes) throw new ResponseTooLarge("tool", responseLimits().lineBytes);
            calls.set(i, cur);
          }
          if (choice?.finish_reason === "content_filter") yield { type: "refusal" };
          if (parsed.usage) {
            reported = true;
            yield {
              type: "usage",
              inputTokens: parsed.usage.prompt_tokens ?? 0,
              outputTokens: parsed.usage.completion_tokens ?? 0,
            };
          }
        }
        if (!finished) throw new ModelError("stream ended before the answer was finished", !emitted);
        // Read in full: no stall while the caller handles the tool calls below.
        deadline.done();
      } catch (err) {
        if (req.signal.aborted) throw err;
        throw streamError(err, emitted, deadline);
      }
      for (const [i, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
        if (!c.name) continue;
        let input: Record<string, unknown> = {};
        try {
          const v = c.args.trim() ? (JSON.parse(c.args) as unknown) : {};
          if (v && typeof v === "object" && !Array.isArray(v)) input = v as Record<string, unknown>;
        } catch {
          input = { __invalid_json: c.args.slice(0, 2000) };
        }
        yield { type: "tool_call", call: { id: c.id || `call_${i}`, name: c.name, input } };
      }
      complete = true;
    } finally {
      // Ended early without the usage chunk (stopped, failed, cut off, or the caller stopped reading): an estimate.
      if (!reported && !complete) req.onPartialUsage?.({ inputTokens: estimateInputTokens(req), outputTokens: estimateTokens(wrote) });
    }
  }
}

/** Provider-neutral transcript -> Chat Completions messages. */
export function toOpenAIMessages(turns: ChatTurn[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const t of turns) {
    if (t.role === "user") {
      out.push({
        role: "user",
        content: t.images?.length
          ? [{ type: "text", text: t.content }, ...t.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mediaType};base64,${i.data}` } }))]
          : t.content,
      });
    } else if (t.role === "assistant") {
      out.push({
        role: "assistant",
        content: t.content || (t.toolCalls?.length ? null : ""),
        ...(t.toolCalls?.length
          ? { tool_calls: t.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.input) } })) }
          : {}),
      });
    } else {
      for (const r of t.results) out.push({ role: "tool", tool_call_id: r.callId, content: r.isError ? `Error: ${r.content}` : r.content || "(empty)" });
    }
  }
  return out;
}

/**
 * Bytes an embeddings answer may take per text of the batch: a vector of 8,192 dimensions with every number written
 * in full (`-0.0012345678901234567,`, about 25 bytes) takes about 200 KiB, one of 4,096 in indented JSON about 130 KiB.
 */
export const EMBEDDING_BYTES_PER_TEXT = 256 * 1024;

/** The most any embeddings answer is read, whatever the batch (MODEL_RESPONSE_MAX_BYTES goes no higher either). */
export const EMBEDDINGS_ANSWER_MAX_BYTES = 256 * 1024 * 1024;

/**
 * The most an embeddings answer for `texts` texts is read: room for each vector, never less than MODEL_RESPONSE_MAX_BYTES
 * and never more than EMBEDDINGS_ANSWER_MAX_BYTES.
 */
export const embeddingsAnswerBytes = (texts: number): number =>
  Math.min(EMBEDDINGS_ANSWER_MAX_BYTES, Math.max(responseLimits().bodyBytes, texts * EMBEDDING_BYTES_PER_TEXT));

/** A start-up warning when batches of `batch` texts may need more than EMBEDDINGS_ANSWER_MAX_BYTES; null when they fit. */
export function embeddingsBatchWarning(batch: number | undefined, setting: string): string | null {
  if (!batch || batch * EMBEDDING_BYTES_PER_TEXT <= EMBEDDINGS_ANSWER_MAX_BYTES) return null;
  const most = EMBEDDINGS_ANSWER_MAX_BYTES / EMBEDDING_BYTES_PER_TEXT;
  return `${setting} is ${batch}: an embeddings answer is read up to 256 MiB, room for ${most} large vectors; with more texts per request, an answer of long vectors fails as too large. Set ${most} or less if it does`;
}

export class OpenAICompatibleEmbeddings implements EmbeddingModel {
  readonly id: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly privateOverride: boolean | undefined;
  readonly region: Region | undefined;
  constructor(private readonly o: Omit<OpenAICompatibleOptions, "requiresKey" | "vision"> & { batchSize?: number | undefined }) {
    this.id = o.id;
    this.model = o.model;
    this.baseUrl = o.baseUrl;
    this.privateOverride = o.privateOverride;
    this.region = o.region;
  }

  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) return [];
    const out: number[][] = [];
    const size = this.o.batchSize ?? 64;
    for (let i = 0; i < texts.length; i += size) {
      const batch = texts.slice(i, i + size);
      const res = await fetch(`${this.o.baseUrl.replace(/\/$/, "")}/embeddings`, {
        method: "POST",
        signal: signal ?? AbortSignal.timeout(this.o.timeoutMs ?? 60_000),
        headers: {
          "content-type": "application/json",
          ...injectTraceHeaders({}),
          ...(this.o.apiKey ? { authorization: `Bearer ${this.o.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: this.o.model, input: batch }),
      });
      if (!res.ok) {
        const text = await errorText(res);
        throw new ModelError(`embeddings ${res.status}: ${text.slice(0, 300)}`, isRetryableStatus(res.status), res.status);
      }
      const json = JSON.parse(await readText(res, embeddingsAnswerBytes(batch.length))) as { data: { index: number; embedding: number[] }[] };
      const sorted = [...json.data].sort((a, b) => a.index - b.index);
      for (const d of sorted) out.push(d.embedding);
    }
    return out;
  }
}
