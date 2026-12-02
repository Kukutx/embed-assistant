import { recordError, SpanKind, tracer } from "../lib/telemetry.js";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { ModelAliasInfo } from "@embed-assistant/protocol";
import type { Config } from "../config.js";
import { AnthropicChat } from "./anthropic.js";
import { ExtractiveChat } from "./extractive.js";
import { OpenAICompatibleChat, OpenAICompatibleEmbeddings } from "./openaiCompatible.js";
import { HttpReranker, type Reranker } from "./rerank.js";
import type { VectorSearchOptions } from "../knowledge/retrieve.js";
import type { ChatChunk, ChatModel, ChatRequest, EmbeddingModel } from "./types.js";
import { ModelError } from "./types.js";
import { DEFAULT_FIRST_TOKEN_TIMEOUT_MS } from "./deadline.js";

/**
 * models.json — the only place that names vendors. Assistants reference aliases.
 * `${ENV_VAR}` inside string values is substituted from the environment.
 */
const DeploymentSchema = z.discriminatedUnion("provider", [
  z.object({
    id: z.string(),
    provider: z.literal("anthropic"),
    model: z.string(),
    apiKey: z.string().optional(),
    baseUrl: z.string().optional(),
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
    serverFallback: z.boolean().optional(),
    /** Longest time one streamed answer may take, in ms (default ANTHROPIC_TIMEOUT_MS). */
    timeoutMs: z.number().int().min(1000).max(300_000).optional(),
    /** Longest wait for the first token, in ms (default MODEL_FIRST_TOKEN_TIMEOUT_MS). */
    firstTokenTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
    /** Calls in progress at most; more go to the next deployment of the alias. */
    maxConcurrent: z.number().int().min(1).max(10_000).optional(),
  }),
  z.object({
    id: z.string(),
    provider: z.literal("openai-compatible"),
    model: z.string(),
    baseUrl: z.string(),
    apiKey: z.string().optional(),
    requiresKey: z.boolean().default(true),
    /** The model accepts images. Without it, attached images are replaced by a short note. */
    vision: z.boolean().default(false),
    /** The model's context window in tokens, when it is small (a local model): long files are cut to fit. */
    contextTokens: z.number().int().min(1024).optional(),
    /** Longest time one streamed answer may take, in ms (default 120000). */
    timeoutMs: z.number().int().min(1000).max(300_000).optional(),
    /** Longest wait for the first token, in ms (default MODEL_FIRST_TOKEN_TIMEOUT_MS). */
    firstTokenTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
    /** Calls in progress at most; more go to the next deployment of the alias. */
    maxConcurrent: z.number().int().min(1).max(10_000).optional(),
  }),
  z.object({ id: z.string(), provider: z.literal("builtin-extractive") }),
]);

const ModelsFileSchema = z.object({
  deployments: z.array(DeploymentSchema).min(1),
  /** alias -> ordered deployment ids (first available wins; later ones are failover). */
  aliases: z.record(z.string(), z.array(z.string()).min(1)),
  embeddings: z
    .object({
      id: z.string().default("embeddings"),
      baseUrl: z.string(),
      model: z.string(),
      apiKey: z.string().optional(),
      /** Texts per request (default 64). */
      batchSize: z.number().int().min(1).max(2048).optional(),
    })
    .optional(),
  /** Optional reranker (`POST {baseUrl}/rerank`), applied to the fused search results. */
  rerank: z
    .object({ id: z.string().default("rerank"), baseUrl: z.string(), model: z.string(), apiKey: z.string().optional() })
    .optional(),
});
export type ModelsFile = z.infer<typeof ModelsFileSchema>;

const ENV_REF = /\$\{([A-Z0-9_]+)\}/g;

/** `${VAR}` replaced from the environment; `missing` gets each unset variable with the path that uses it. */
function substituteEnv(value: unknown, env: NodeJS.ProcessEnv, path: string, missing: { path: string; name: string }[], used: Set<string>): unknown {
  if (typeof value === "string") {
    let unset = false;
    const out = value.replace(ENV_REF, (_, name: string) => {
      used.add(name);
      const v = env[name];
      if (v === undefined || v.trim() === "") {
        missing.push({ path, name });
        unset = true;
      }
      return v?.trim() ? v : "";
    });
    // A key with any part unset is no key: the deployment is skipped.
    return unset && /(^|\.)apiKey$/.test(path) ? "" : out;
  }
  if (Array.isArray(value)) return value.map((v, i) => substituteEnv(v, env, `${path}[${i}]`, missing, used));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteEnv(v, env, path ? `${path}.${k}` : k, missing, used)]));
  }
  return value;
}

/** A zod issue path as written in the file: `deployments[1].baseUrl`. */
const issuePath = (path: PropertyKey[]) => path.reduce<string>((s, k) => (typeof k === "number" ? `${s}[${k}]` : s ? `${s}.${String(k)}` : String(k)), "");

const isHttpUrl = (s: string) => {
  try {
    return ["http:", "https:"].includes(new URL(s).protocol);
  } catch {
    return false;
  }
};

/**
 * Read and check a models.json file. Throws one error naming the file and every field at fault.
 * An unset `${VAR}` in an `apiKey` is a warning (the deployment is skipped without credentials);
 * anywhere else it is an error.
 */
export function readModelsFile(path: string, env: NodeJS.ProcessEnv = process.env): { file: ModelsFile; warnings: string[]; variables: Set<string> } {
  const where = `MODELS_CONFIG (${path})`;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`${where}: cannot read the file: ${(err as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ""));
  } catch (err) {
    throw new Error(`${where}: not valid JSON: ${(err as Error).message}`);
  }
  const missing: { path: string; name: string }[] = [];
  const variables = new Set<string>();
  const substituted = substituteEnv(raw, env, "", missing, variables);
  const problems: string[] = [];
  const warnings: string[] = [];
  for (const m of missing) {
    if (/(^|\.)apiKey$/.test(m.path)) warnings.push(`${where}: ${m.path} uses \${${m.name}}, which is not set: that model has no key and is skipped`);
    else problems.push(`${m.path} uses \${${m.name}}, which is not set`);
  }
  const parsed = ModelsFileSchema.safeParse(substituted);
  if (!parsed.success) {
    for (const i of parsed.error.issues) problems.push(`${issuePath(i.path) || "(file)"}: ${i.message}`);
  } else {
    const file = parsed.data;
    const ids = new Set<string>();
    file.deployments.forEach((d, i) => {
      if (ids.has(d.id)) problems.push(`deployments[${i}].id: "${d.id}" is used by another deployment`);
      ids.add(d.id);
      if ("baseUrl" in d && d.baseUrl && !isHttpUrl(d.baseUrl)) problems.push(`deployments[${i}].baseUrl: "${d.baseUrl}" is not an http(s) address`);
    });
    for (const [alias, list] of Object.entries(file.aliases)) {
      list.forEach((id, i) => {
        if (!ids.has(id)) problems.push(`aliases.${alias}[${i}]: no deployment has the id "${id}"`);
      });
    }
    for (const key of ["embeddings", "rerank"] as const) {
      const u = file[key]?.baseUrl;
      if (u !== undefined && !isHttpUrl(u)) problems.push(`${key}.baseUrl: "${u}" is not an http(s) address`);
    }
    if (!problems.length) return { file, warnings, variables };
  }
  throw new Error(`${where}:\n${problems.map((p) => `    ${p}`).join("\n")}`);
}

/** Defaults derived from env vars: every provider with credentials, then the offline fallback. */
export function defaultModelsFile(cfg: Config): ModelsFile {
  const deployments: ModelsFile["deployments"] = [];
  const standard: string[] = [];
  const fast: string[] = [];
  if (cfg.ANTHROPIC_API_KEY) {
    deployments.push(
      { id: "anthropic", provider: "anthropic", model: cfg.ANTHROPIC_MODEL, apiKey: cfg.ANTHROPIC_API_KEY, effort: cfg.ANTHROPIC_EFFORT, timeoutMs: cfg.ANTHROPIC_TIMEOUT_MS },
      { id: "anthropic-fast", provider: "anthropic", model: cfg.ANTHROPIC_FAST_MODEL, apiKey: cfg.ANTHROPIC_API_KEY, effort: cfg.ANTHROPIC_EFFORT, timeoutMs: cfg.ANTHROPIC_TIMEOUT_MS },
    );
    standard.push("anthropic");
    fast.push("anthropic-fast");
  }
  if (cfg.OPENAI_API_KEY) {
    deployments.push({
      id: "openai",
      provider: "openai-compatible",
      model: cfg.OPENAI_MODEL,
      baseUrl: cfg.OPENAI_BASE_URL,
      apiKey: cfg.OPENAI_API_KEY,
      requiresKey: true,
      vision: cfg.OPENAI_VISION,
      timeoutMs: cfg.OPENAI_TIMEOUT_MS,
    });
    standard.push("openai");
    fast.push("openai");
  }
  if (cfg.OLLAMA_BASE_URL) {
    deployments.push({
      id: "ollama",
      provider: "openai-compatible",
      model: cfg.OLLAMA_MODEL,
      baseUrl: `${cfg.OLLAMA_BASE_URL.replace(/\/$/, "")}/v1`,
      requiresKey: false,
      vision: cfg.OLLAMA_VISION,
      contextTokens: cfg.OLLAMA_CONTEXT_TOKENS,
      timeoutMs: cfg.OLLAMA_TIMEOUT_MS,
      // A CPU-only server queues parallel requests: the first token may take most of the answer's time.
      firstTokenTimeoutMs: cfg.MODEL_FIRST_TOKEN_TIMEOUT_MS ?? cfg.OLLAMA_TIMEOUT_MS,
    });
    standard.push("ollama");
    fast.push("ollama");
  }
  deployments.push({ id: "extractive", provider: "builtin-extractive" });
  standard.push("extractive");
  fast.push("extractive");
  const file: ModelsFile = { deployments, aliases: { standard, fast, private: cfg.OLLAMA_BASE_URL ? ["ollama"] : ["extractive"] } };
  if (cfg.EMBEDDINGS_BASE_URL && cfg.EMBEDDINGS_MODEL) {
    file.embeddings = {
      id: "embeddings",
      baseUrl: cfg.EMBEDDINGS_BASE_URL,
      model: cfg.EMBEDDINGS_MODEL,
      apiKey: cfg.EMBEDDINGS_API_KEY,
      ...(cfg.EMBEDDINGS_BATCH_SIZE ? { batchSize: cfg.EMBEDDINGS_BATCH_SIZE } : {}),
    };
  }
  if (cfg.RERANK_BASE_URL && cfg.RERANK_MODEL) {
    file.rerank = { id: "rerank", baseUrl: cfg.RERANK_BASE_URL, model: cfg.RERANK_MODEL, apiKey: cfg.RERANK_API_KEY };
  }
  return file;
}

export function loadModelsFile(cfg: Config, env: NodeJS.ProcessEnv = process.env): ModelsFile {
  const file = cfg.MODELS_CONFIG ? readModelsFile(cfg.MODELS_CONFIG, env).file : defaultModelsFile(cfg);
  return withTimeoutDefaults(file, cfg);
}

/** Time limits a deployment does not set come from the environment. */
export function withTimeoutDefaults(file: ModelsFile, cfg: Pick<Config, "MODEL_FIRST_TOKEN_TIMEOUT_MS" | "ANTHROPIC_TIMEOUT_MS">): ModelsFile {
  return {
    ...file,
    deployments: file.deployments.map((d) => {
      if (d.provider === "builtin-extractive") return d;
      const out = { ...d, firstTokenTimeoutMs: d.firstTokenTimeoutMs ?? cfg.MODEL_FIRST_TOKEN_TIMEOUT_MS ?? DEFAULT_FIRST_TOKEN_TIMEOUT_MS };
      return d.provider === "anthropic" ? { ...out, timeoutMs: d.timeoutMs ?? cfg.ANTHROPIC_TIMEOUT_MS } : out;
    }),
  };
}

export interface RoutedChunk {
  deploymentId: string;
  chunk: ChatChunk;
}

/** A deployment an admin connected in the console, for one tenant. */
export interface TenantDeployment {
  model: ChatModel;
  /** Aliases it serves, ahead of the server's own deployments for them. */
  aliases: string[];
}

/** Time limits of the short helper calls (ms). */
export interface HelperTimeouts {
  guardrailMs: number;
  rewriteMs: number;
  suggestionsMs: number;
  handoffSummaryMs: number;
}

export const DEFAULT_HELPER_TIMEOUTS: HelperTimeouts = { guardrailMs: 5000, rewriteMs: 4000, suggestionsMs: 6000, handoffSummaryMs: 8000 };

export interface RegistryOptions {
  onFailover?: (from: string, err: ModelError) => void;
  /** A deployment failed `failures` times in a row and is skipped for the cool-down. */
  onCircuitOpen?: (deployment: string, failures: number) => void;
  /** Failures in a row (before the first token) that pause a deployment, and for how long. 0 failures = never. */
  circuit?: { failures: number; cooldownMs: number };
  helperTimeouts?: Partial<HelperTimeouts>;
  /** Retrieval: vector hits less similar than this are dropped (0 = off). */
  minSimilarity?: number;
  /** Retrieval: HNSW search settings (defaults in knowledge/retrieve.ts). */
  vectorSearch?: VectorSearchOptions;
}

/** Consecutive failures of one deployment; while open it is skipped, then one call probes it. */
interface Circuit {
  failures: number;
  openUntil: number;
  /** Token of the call probing the deployment (0 = none). */
  probe: number;
}

/** Stands in when an alias has no extractive deployment of its own (extractive-only views). */
const FALLBACK_EXTRACTIVE = new ExtractiveChat("extractive");

/** An alias's entry, ignoring inherited names such as "constructor" (aliases are user input). */
const ownEntry = (rec: Record<string, string[]>, alias: string): string[] | undefined => (Object.hasOwn(rec, alias) ? rec[alias] : undefined);

export class ModelRegistry {
  private readonly deployments = new Map<string, ChatModel>();
  /** Console connections: tenant -> alias -> deployment ids, tried before the server's own. */
  private readonly tenantAliases = new Map<string, Record<string, string[]>>();
  private readonly tenantDeploymentIds = new Map<string, string[]>();
  /** Set on the view returned by forTenant(). */
  private readonly tenantId: string | null = null;
  /** Set on the view returned by extractiveOnly(). */
  private readonly builtinOnly: boolean = false;
  /** The registry itself (views share its state). */
  private readonly root: ModelRegistry;
  private readonly circuits = new Map<string, Circuit>();
  /** Last probe token given out. */
  private probes = 0;
  private readonly inFlight = new Map<string, number>();
  private readonly limits = new Map<string, number>();
  readonly embeddings: EmbeddingModel | null;
  readonly reranker: Reranker | null;
  readonly helperTimeouts: HelperTimeouts;
  readonly minSimilarity: number;
  readonly vectorSearch: VectorSearchOptions | undefined;

  constructor(
    private readonly file: ModelsFile,
    private readonly opts: RegistryOptions = {},
  ) {
    this.root = this;
    this.helperTimeouts = { ...DEFAULT_HELPER_TIMEOUTS, ...opts.helperTimeouts };
    this.minSimilarity = opts.minSimilarity ?? 0;
    this.vectorSearch = opts.vectorSearch;
    for (const d of file.deployments) {
      if (this.deployments.has(d.id)) throw new Error(`duplicate deployment id ${d.id}`);
      this.deployments.set(d.id, buildDeployment(d));
      if (d.provider !== "builtin-extractive" && d.maxConcurrent) this.limits.set(d.id, d.maxConcurrent);
    }
    for (const [alias, ids] of Object.entries(file.aliases)) {
      for (const id of ids) if (!this.deployments.has(id)) throw new Error(`alias ${alias} references unknown deployment ${id}`);
    }
    const e = file.embeddings;
    this.embeddings = e ? new OpenAICompatibleEmbeddings({ id: e.id, baseUrl: e.baseUrl, model: e.model, apiKey: e.apiKey, batchSize: e.batchSize }) : null;
    const r = file.rerank;
    this.reranker = r ? new HttpReranker({ id: r.id, baseUrl: r.baseUrl, model: r.model, apiKey: r.apiKey }) : null;
  }

  /** Register or replace a deployment programmatically (tests, plugins). */
  register(model: ChatModel, aliases: string[] = []): void {
    this.deployments.set(model.id, model);
    for (const a of aliases) this.file.aliases[a] = [model.id, ...(ownEntry(this.file.aliases, a) ?? []).filter((x) => x !== model.id)];
  }

  /**
   * The registry as one tenant sees it: the models its admins connected in the console come
   * first for the aliases they serve, then the server's own deployments as failover. Cheap;
   * shares all state with this registry.
   */
  forTenant(tenantId: string): ModelRegistry {
    return Object.create(this.root, { tenantId: { value: tenantId } }) as ModelRegistry;
  }

  /**
   * This view with only the built-in extractive mode for chat (no language model, no token cost).
   * Search models (embeddings, reranker) stay.
   */
  extractiveOnly(): ModelRegistry {
    return Object.create(this, { builtinOnly: { value: true } }) as ModelRegistry;
  }

  /** Replace one tenant's console connections (in the order to try them). */
  setTenantDeployments(tenantId: string, list: TenantDeployment[]): void {
    for (const id of this.tenantDeploymentIds.get(tenantId) ?? []) this.deployments.delete(id);
    const aliases: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
    for (const d of list) {
      if (this.file.deployments.some((x) => x.id === d.model.id)) throw new Error(`deployment id ${d.model.id} is taken`);
      this.deployments.set(d.model.id, d.model);
      for (const a of d.aliases) (aliases[a] ??= []).push(d.model.id);
    }
    if (list.length) {
      this.tenantAliases.set(tenantId, aliases);
      this.tenantDeploymentIds.set(tenantId, list.map((d) => d.model.id));
    } else {
      this.tenantAliases.delete(tenantId);
      this.tenantDeploymentIds.delete(tenantId);
    }
  }

  /** Tenants that currently have console connections. */
  tenantsWithDeployments(): string[] {
    return [...this.tenantDeploymentIds.keys()];
  }

  /** Deployment ids for the alias (the tenant's own first), or undefined when nobody defines it. */
  private ids(alias: string): string[] | undefined {
    const mine = this.tenantId ? this.tenantAliases.get(this.tenantId) : undefined;
    const own = mine ? ownEntry(mine, alias) : undefined;
    const base = ownEntry(this.file.aliases, alias);
    return own ? [...own, ...(base ?? [])] : base;
  }

  /** The deployments of these ids in order (only the built-in mode in an extractive-only view). */
  private models(ids: string[]): ChatModel[] {
    const all = ids.map((id) => this.deployments.get(id)).filter((d): d is ChatModel => d !== undefined);
    if (!this.builtinOnly) return all;
    const builtin = all.filter((d) => d.provider === "builtin");
    return builtin.length ? builtin : [FALLBACK_EXTRACTIVE];
  }

  /** Like ids(), falling back to the standard alias for an unknown one. */
  private resolve(alias: string): string[] {
    return this.ids(alias) ?? this.ids("standard") ?? [];
  }

  hasAlias(alias: string): boolean {
    return this.ids(alias) !== undefined;
  }

  describe(): ModelAliasInfo[] {
    const own = (this.tenantId && this.tenantAliases.get(this.tenantId)) || {};
    const ownIds = new Set(Object.values(own).flat());
    const names = [...new Set([...Object.keys(this.file.aliases), ...Object.keys(own)])];
    return names.map((alias) => ({
      alias,
      deployments: (this.ids(alias) ?? []).map((id) => {
        const d = this.deployments.get(id)!;
        return { id, provider: d.provider, model: d.model, available: d.available(), vision: d.vision === true, ...(ownIds.has(id) ? { connected: true } : {}) };
      }),
    }));
  }

  /** The deployment that would serve the alias first, or null. */
  firstAvailable(alias: string): ChatModel | null {
    return this.models(this.resolve(alias)).find((d) => d.available()) ?? null;
  }

  /** True when the alias is served by a real language model (not the offline quoting mode). */
  hasLanguageModel(alias: string): boolean {
    const d = this.firstAvailable(alias);
    return !!d && d.provider !== "builtin";
  }

  /** True when the deployment that would serve the alias first can see images. */
  supportsVision(alias: string): boolean {
    return this.firstAvailable(alias)?.vision === true;
  }

  /**
   * The smallest context window among the deployments that may serve the alias (the first
   * one, or a failover after it), when the operator set one: a request sized for it fits all.
   */
  contextTokens(alias: string): number | null {
    let min: number | null = null;
    for (const d of this.models(this.resolve(alias))) {
      if (!d.available() || d.provider === "builtin" || !d.contextTokens) continue;
      min = min === null ? d.contextTokens : Math.min(min, d.contextTokens);
    }
    return min;
  }

  /**
   * Small non-streaming helper for auxiliary tasks (query rewriting, suggestions,
   * summaries). Returns null when no language model serves the alias or the call fails.
   */
  async complete(
    alias: string,
    p: { system: string; prompt: string; maxOutputTokens?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<string | null> {
    if (!this.hasLanguageModel(alias)) return null;
    const signal = AbortSignal.any([AbortSignal.timeout(p.timeoutMs ?? DEFAULT_HELPER_TIMEOUTS.handoffSummaryMs), ...(p.signal ? [p.signal] : [])]);
    let text = "";
    try {
      for await (const { chunk } of this.stream(alias, {
        system: p.system,
        messages: [{ role: "user", content: p.prompt }],
        question: p.prompt,
        sources: [],
        maxOutputTokens: p.maxOutputTokens ?? 400,
        signal,
      }, { languageOnly: true })) {
        if (chunk.type === "text") text += chunk.text;
      }
      return text.trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * Whether a call may go to this deployment now (circuit closed or probing, and below its concurrency cap):
   * null if not, else the call's probe token (0 when it is not the probe).
   */
  private admit(id: string): number | null {
    const limit = this.limits.get(id);
    if (limit !== undefined && (this.inFlight.get(id) ?? 0) >= limit) return null;
    const c = this.circuits.get(id);
    const threshold = this.opts.circuit?.failures ?? 0;
    if (!c || !threshold || c.failures < threshold) return 0;
    if (c.probe || Date.now() < c.openUntil) return null;
    // Cool-down over: this call probes the deployment; the others keep skipping it.
    c.probe = ++this.probes;
    return c.probe;
  }

  /** Record how a call went; only the probing call itself ends the probe. */
  private settle(id: string, outcome: "ok" | "failed" | "unknown", probe: number): void {
    const threshold = this.opts.circuit?.failures ?? 0;
    if (!threshold) return;
    if (outcome === "ok") {
      this.circuits.delete(id);
      return;
    }
    const c = this.circuits.get(id);
    const wasProbe = probe !== 0 && c?.probe === probe;
    if (outcome === "unknown") {
      // The caller gave up (a helper's own time limit, a cancelled run): the next call may probe.
      if (c && wasProbe) c.probe = 0;
      return;
    }
    const next = c ?? { failures: 0, openUntil: 0, probe: 0 };
    if (wasProbe) next.probe = 0;
    next.failures++;
    if (next.failures >= threshold) {
      next.openUntil = Date.now() + (this.opts.circuit?.cooldownMs ?? 30_000);
      if (next.failures === threshold || wasProbe) this.opts.onCircuitOpen?.(id, next.failures);
    }
    this.circuits.set(id, next);
  }

  /**
   * Stream from the first available deployment of the alias. On a retryable
   * error BEFORE any text was produced, fail over to the next deployment.
   * After text has streamed we never splice another model's answer in.
   * Deployments that failed several times in a row, or are at their
   * concurrency cap, are skipped.
   */
  async *stream(alias: string, req: ChatRequest, opts: { languageOnly?: boolean } = {}): AsyncGenerator<RoutedChunk> {
    const ids = this.ids(alias) ?? this.ids("standard");
    if (!ids) throw new ModelError(`unknown model alias ${alias}`, false);
    const candidates = this.models(ids).filter((d) => d.available() && !(opts.languageOnly && d.provider === "builtin"));
    if (candidates.length === 0) throw new ModelError(`no available deployment for alias ${alias}`, false);
    const root = this.root;
    let lastErr: ModelError | null = null;
    let tried = 0;
    for (const d of candidates) {
      const probe = root.admit(d.id);
      if (probe === null) continue;
      tried++;
      root.inFlight.set(d.id, (root.inFlight.get(d.id) ?? 0) + 1);
      let emitted = false;
      /** How this call went for the circuit: decided once, at the first token or the failure. */
      let settled = false;
      const settle = (outcome: "ok" | "failed" | "unknown") => {
        if (settled) return;
        settled = true;
        root.settle(d.id, outcome, probe);
      };
      // GenAI semantic conventions; prompts and completions are never recorded.
      const span = tracer.startSpan(`chat ${d.model}`, {
        kind: SpanKind.CLIENT,
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": d.provider,
          "gen_ai.request.model": d.model,
          "gen_ai.request.max_tokens": req.maxOutputTokens,
          "embed_assistant.deployment": d.id,
          "embed_assistant.model_alias": alias,
          ...(req.tools?.length ? { "embed_assistant.tool_count": req.tools.length } : {}),
        },
      });
      let finish = "stop";
      try {
        for await (const chunk of d.stream(d.vision ? req : withoutImages(req))) {
          if (chunk.type === "text" || chunk.type === "tool_call") {
            emitted = true;
            settle("ok");
          }
          if (chunk.type === "tool_call") finish = "tool_calls";
          if (chunk.type === "refusal") finish = "content_filter";
          if (chunk.type === "usage") {
            span.setAttribute("gen_ai.usage.input_tokens", chunk.inputTokens);
            span.setAttribute("gen_ai.usage.output_tokens", chunk.outputTokens);
          }
          yield { deploymentId: d.id, chunk };
        }
        span.setAttribute("gen_ai.response.finish_reasons", [finish]);
        settle("ok");
        return;
      } catch (err) {
        recordError(span, err);
        if (req.signal.aborted) throw err;
        // An error the provider did not classify (a broken stream...) may still fail over before the first token.
        const me = err instanceof ModelError ? err : new ModelError((err as Error)?.message ?? String(err), !emitted);
        // A request the provider rejected (4xx) says nothing about the deployment's health.
        settle(me.retryable ? "failed" : "unknown");
        if (emitted || !me.retryable) throw me;
        lastErr = me;
        this.opts.onFailover?.(d.id, me);
      } finally {
        // Also runs when the consumer stops iterating early.
        settle("unknown");
        const n = (root.inFlight.get(d.id) ?? 1) - 1;
        if (n > 0) root.inFlight.set(d.id, n);
        else root.inFlight.delete(d.id);
        span.end();
      }
    }
    if (!tried) throw new ModelError(`every deployment of alias ${alias} is paused after repeated failures, or busy`, false);
    throw lastErr ?? new ModelError("all deployments failed", true);
  }
}

/** For models that cannot see images: drop them and say so, so the model does not pretend it saw them. */
export function withoutImages(req: ChatRequest): ChatRequest {
  if (!req.messages.some((m) => m.role === "user" && m.images?.length)) return req;
  return {
    ...req,
    messages: req.messages.map((m) => {
      if (m.role !== "user" || !m.images?.length) return m;
      const n = m.images.length;
      return { role: "user", content: `${m.content}\n\n[The user attached ${n === 1 ? "an image" : `${n} images`}, but you cannot see images. If it matters, ask them to describe it in words.]` };
    }),
  };
}

function buildDeployment(d: ModelsFile["deployments"][number]): ChatModel {
  switch (d.provider) {
    case "anthropic":
      return new AnthropicChat({
        id: d.id,
        model: d.model,
        apiKey: d.apiKey || undefined,
        baseUrl: d.baseUrl || undefined,
        effort: d.effort ?? "low",
        serverFallback: d.serverFallback ?? true,
        timeoutMs: d.timeoutMs,
        firstTokenTimeoutMs: d.firstTokenTimeoutMs,
      });
    case "openai-compatible":
      return new OpenAICompatibleChat({
        id: d.id,
        model: d.model,
        baseUrl: d.baseUrl,
        apiKey: d.apiKey || undefined,
        requiresKey: d.requiresKey,
        vision: d.vision,
        contextTokens: d.contextTokens,
        ...(d.timeoutMs ? { timeoutMs: d.timeoutMs } : {}),
        firstTokenTimeoutMs: d.firstTokenTimeoutMs,
      });
    case "builtin-extractive":
      return new ExtractiveChat(d.id);
  }
}
