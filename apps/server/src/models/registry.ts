import { recordError, SpanKind, tracer } from "../lib/telemetry.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { OutputMarking, Region, type ModelAliasInfo, type ModelAliasProblem, type SearchModelInfo } from "@m-ai-a/protocol";
import type { Config } from "../config.js";
import { AnthropicChat } from "./anthropic.js";
import { ExtractiveChat } from "./extractive.js";
import { OpenAICompatibleChat, OpenAICompatibleEmbeddings } from "./openaiCompatible.js";
import { HttpReranker, type Reranker } from "./rerank.js";
import type { VectorSearchOptions } from "../knowledge/retrieve.js";
import type { ChatChunk, ChatModel, ChatRequest, EmbeddingModel } from "./types.js";
import { ModelError } from "./types.js";
import { DEFAULT_FIRST_TOKEN_TIMEOUT_MS, DEFAULT_STALL_TIMEOUT_MS } from "./deadline.js";
import { cappedFetch } from "./limits.js";
import { blockedBy } from "../knowledge/safeFetch.js";
import { atMost, dataLocation, privacyClass, worstClass, type Placed, type PrivacyClass } from "./location.js";
import { regionOf } from "./region.js";

/** The alias whose assistants keep their data on this network, or with services trusted for it. */
export const PRIVATE_ALIAS = "private";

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
    /** true: may get the data of `private` assistants even outside this network (trusted); false: counts as outside. Unset: by its address. */
    private: z.boolean().optional(),
    /** Longest time one streamed answer may take, in ms (default ANTHROPIC_TIMEOUT_MS). */
    timeoutMs: z.number().int().min(1000).max(300_000).optional(),
    /** Longest wait for the first token, in ms (default MODEL_FIRST_TOKEN_TIMEOUT_MS). */
    firstTokenTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
    /** Longest pause between two tokens, in ms (default MODEL_STALL_TIMEOUT_MS). */
    stallTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
    /** Calls in progress at most; more go to the next deployment of the alias. */
    maxConcurrent: z.number().int().min(1).max(10_000).optional(),
    /** How its answers are marked as AI-generated (OUTPUT_MARKINGS), as the operator knows it; unset = not stated. */
    outputMarking: OutputMarking.optional(),
    /** Where it processes the data (eu, non_eu, unknown), when the default for its address is wrong. */
    region: Region.optional(),
  }),
  z.object({
    id: z.string(),
    provider: z.literal("openai-compatible"),
    model: z.string(),
    baseUrl: z.string(),
    apiKey: z.string().optional(),
    requiresKey: z.boolean().default(true),
    /** true: may get the data of `private` assistants even outside this network (trusted); false: counts as outside. Unset: by its address. */
    private: z.boolean().optional(),
    /** The model accepts images. Without it, attached images are replaced by a short note. */
    vision: z.boolean().default(false),
    /** The model's context window in tokens, when it is small (a local model): long files are cut to fit. */
    contextTokens: z.number().int().min(1024).optional(),
    /** Longest time one streamed answer may take, in ms (default 120000). */
    timeoutMs: z.number().int().min(1000).max(300_000).optional(),
    /** Longest wait for the first token, in ms (default MODEL_FIRST_TOKEN_TIMEOUT_MS). */
    firstTokenTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
    /** Longest pause between two tokens, in ms (default MODEL_STALL_TIMEOUT_MS). */
    stallTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
    /** Calls in progress at most; more go to the next deployment of the alias. */
    maxConcurrent: z.number().int().min(1).max(10_000).optional(),
    /** How its answers are marked as AI-generated (OUTPUT_MARKINGS), as the operator knows it; unset = not stated. */
    outputMarking: OutputMarking.optional(),
    /** Where it processes the data (eu, non_eu, unknown), when the default for its address is wrong. */
    region: Region.optional(),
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
      /** Like a deployment's `private`: whether it may get the questions of `private` assistants. */
      private: z.boolean().optional(),
      /** Like a deployment's `region`. */
      region: Region.optional(),
    })
    .optional(),
  /** Optional reranker (`POST {baseUrl}/rerank`), applied to the fused search results. */
  rerank: z
    .object({ id: z.string().default("rerank"), baseUrl: z.string(), model: z.string(), apiKey: z.string().optional(), private: z.boolean().optional(), region: Region.optional() })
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
    for (const id of Object.hasOwn(file.aliases, PRIVATE_ALIAS) ? file.aliases[PRIVATE_ALIAS]! : []) {
      const d = file.deployments.find((x) => x.id === id);
      if (d && privacyClass(placed(d)) === "external") {
        warnings.push(`${where}: aliases.${PRIVATE_ALIAS} lists "${id}", which is outside this network and not marked "private": true: it is not used for that alias`);
      }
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
      { id: "anthropic", provider: "anthropic", model: cfg.ANTHROPIC_MODEL, apiKey: cfg.ANTHROPIC_API_KEY, effort: cfg.ANTHROPIC_EFFORT, timeoutMs: cfg.ANTHROPIC_TIMEOUT_MS, private: cfg.ANTHROPIC_PRIVATE, outputMarking: cfg.ANTHROPIC_OUTPUT_MARKING, region: cfg.ANTHROPIC_REGION },
      { id: "anthropic-fast", provider: "anthropic", model: cfg.ANTHROPIC_FAST_MODEL, apiKey: cfg.ANTHROPIC_API_KEY, effort: cfg.ANTHROPIC_EFFORT, timeoutMs: cfg.ANTHROPIC_TIMEOUT_MS, private: cfg.ANTHROPIC_PRIVATE, outputMarking: cfg.ANTHROPIC_OUTPUT_MARKING, region: cfg.ANTHROPIC_REGION },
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
      private: cfg.OPENAI_PRIVATE,
      outputMarking: cfg.OPENAI_OUTPUT_MARKING,
      region: cfg.OPENAI_REGION,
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
      private: cfg.OLLAMA_PRIVATE,
      outputMarking: cfg.OLLAMA_OUTPUT_MARKING,
      region: cfg.OLLAMA_REGION,
    });
    standard.push("ollama");
    fast.push("ollama");
  }
  deployments.push({ id: "extractive", provider: "builtin-extractive" });
  standard.push("extractive");
  fast.push("extractive");
  // private: only models on this network or trusted for it (*_PRIVATE=true), then quotes only (the
  // registry puts those on this network first).
  const privateIds = ["ollama", "openai", "anthropic"]
    .map((id) => deployments.find((d) => d.id === id))
    .filter((d): d is ModelsFile["deployments"][number] => d !== undefined && privacyClass(placed(d)) !== "external")
    .map((d) => d.id);
  const file: ModelsFile = { deployments, aliases: { standard, fast, [PRIVATE_ALIAS]: [...privateIds, "extractive"] } };
  if (cfg.EMBEDDINGS_BASE_URL && cfg.EMBEDDINGS_MODEL) {
    file.embeddings = {
      id: "embeddings",
      baseUrl: cfg.EMBEDDINGS_BASE_URL,
      model: cfg.EMBEDDINGS_MODEL,
      apiKey: cfg.EMBEDDINGS_API_KEY,
      ...(cfg.EMBEDDINGS_BATCH_SIZE ? { batchSize: cfg.EMBEDDINGS_BATCH_SIZE } : {}),
      private: cfg.EMBEDDINGS_PRIVATE,
      region: cfg.EMBEDDINGS_REGION,
    };
  }
  if (cfg.RERANK_BASE_URL && cfg.RERANK_MODEL) {
    file.rerank = { id: "rerank", baseUrl: cfg.RERANK_BASE_URL, model: cfg.RERANK_MODEL, apiKey: cfg.RERANK_API_KEY, private: cfg.RERANK_PRIVATE, region: cfg.RERANK_REGION };
  }
  return file;
}

/** A models.json entry as models/location.ts reads it. */
const placed = (d: { provider: string; baseUrl?: string | undefined; private?: boolean | undefined }): Placed => ({ provider: d.provider, baseUrl: d.baseUrl, privateOverride: d.private });

export function loadModelsFile(cfg: Config, env: NodeJS.ProcessEnv = process.env): ModelsFile {
  const file = cfg.MODELS_CONFIG ? readModelsFile(cfg.MODELS_CONFIG, env).file : defaultModelsFile(cfg);
  return withTimeoutDefaults(file, cfg);
}

/** Time limits a deployment does not set come from the environment. */
export function withTimeoutDefaults(
  file: ModelsFile,
  cfg: Pick<Config, "MODEL_FIRST_TOKEN_TIMEOUT_MS" | "ANTHROPIC_TIMEOUT_MS"> & Partial<Pick<Config, "MODEL_STALL_TIMEOUT_MS">>,
): ModelsFile {
  return {
    ...file,
    deployments: file.deployments.map((d) => {
      if (d.provider === "builtin-extractive") return d;
      const out = {
        ...d,
        firstTokenTimeoutMs: d.firstTokenTimeoutMs ?? cfg.MODEL_FIRST_TOKEN_TIMEOUT_MS ?? DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
        stallTimeoutMs: d.stallTimeoutMs ?? cfg.MODEL_STALL_TIMEOUT_MS ?? DEFAULT_STALL_TIMEOUT_MS,
      };
      return d.provider === "anthropic" ? { ...out, timeoutMs: d.timeoutMs ?? cfg.ANTHROPIC_TIMEOUT_MS } : out;
    }),
  };
}

export interface RoutedChunk {
  deploymentId: string;
  /** The deployment that streams it, as it was when called (a connection edited meanwhile keeps its id). */
  model: FirstModel;
  /** The deployment is the built-in extractive mode (no language model), also when it stands in for an alias without one of its own. */
  builtin: boolean;
  chunk: ChatChunk;
}

/** A deployment an admin connected in the console, for one tenant. */
export interface TenantDeployment {
  model: ChatModel;
  /** Aliases it serves, ahead of the server's own deployments for them. */
  aliases: string[];
  /** What its calls go to (address, model, key), as a fingerprint: a change forgets its failures. */
  target?: string;
}

/** An alias's deployments for one tenant, and what was left out. */
interface Chain {
  ids: string[];
  /** Server deployments the saved order leaves out. */
  unused: string[];
  /** Outside models `private` may not use. */
  dropped: string[];
  /** The saved order would leave no model able to answer: the usual chain is used. */
  orderIgnored: boolean;
}

/** A tenant's saved order for one alias (model_orders). */
export interface TenantOrder {
  /** Deployment ids to try first, in this order. */
  order: string[];
  /** Server deployments left out of the alias. */
  unused: string[];
}

/** Time limits of the short helper calls (ms). */
export interface HelperTimeouts {
  guardrailMs: number;
  rewriteMs: number;
  suggestionsMs: number;
  handoffSummaryMs: number;
}

export const DEFAULT_HELPER_TIMEOUTS: HelperTimeouts = { guardrailMs: 5000, rewriteMs: 4000, suggestionsMs: 6000, handoffSummaryMs: 8000 };

/** Tokens one model call used: on which deployment, for which tenant (null on the registry itself), and whether it was a helper call. */
export interface ModelUsage {
  deployment: string;
  tenantId: string | null;
  inputTokens: number;
  outputTokens: number;
  helper: boolean;
}

/** A helper call (complete()): one prompt, a short text back. */
export interface HelperCall {
  system: string;
  prompt: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** As ChatRequest.beforeFailover: what it throws, complete() throws too (instead of returning null). */
  beforeFailover?: () => Promise<void>;
}

/**
 * A helper call's text, or why there is none: no language model serves the alias, the call ran
 * out of time or failed (`status`: the provider's HTTP status, when it gave one), or the reply was empty.
 */
export type HelperResult = { text: string } | { text: null; reason: "no_model" | "timeout" | "failed" | "empty"; status?: number };

export interface RegistryOptions {
  /** `helper`: the call was a helper (complete()), not an answer. */
  onFailover?: (from: string, err: ModelError, helper: boolean) => void;
  /** Tokens a helper call (complete()) used on a deployment. */
  onHelperUsage?: (deployment: string, inputTokens: number, outputTokens: number) => void;
  /** A deployment failed `failures` times in a row and is skipped for the cool-down. */
  onCircuitOpen?: (deployment: string, failures: number) => void;
  /** Failures in a row (before the first token) that pause a deployment, and for how long. 0 failures = never. */
  circuit?: { failures: number; cooldownMs: number };
  helperTimeouts?: Partial<HelperTimeouts>;
  /** Retrieval: vector hits less similar than this are dropped (0 = off). */
  minSimilarity?: number;
  /** Answers that only quote passages: the default fit a passage needs to be quoted (0 = off; assistants may set their own). */
  quotesMinRelevance?: number;
  /** Answers that only quote passages: vector hits at least this similar are quoted whatever their words (0 = never on that alone). */
  quotesMinSimilarity?: number;
  /** Retrieval: HNSW search settings (defaults in knowledge/retrieve.ts). */
  vectorSearch?: VectorSearchOptions;
}

/** Consecutive failures of one deployment; while open it is skipped, then one call probes it. */
interface Circuit {
  failures: number;
  openUntil: number;
  /** Token of the call probing the deployment (0 = none). */
  probe: number;
  /**
   * The address guard refused its last call (a name that resolves to an address it may not call): what
   * would help, when one call may try it again, and whether that call is under way.
   */
  blocked?: { fix: "outbound" | "address"; until: number; checking?: boolean };
}

/** Stands in when an alias has no extractive deployment of its own (extractive-only views). */
const FALLBACK_EXTRACTIVE = new ExtractiveChat("extractive");

/** The model that answers an alias first (ModelRegistry.firstModel). */
export interface FirstModel {
  id: string;
  provider: string;
  model: string;
  /** Changes when another deployment comes first, or the same one calls another provider, address or model (a new key does not). */
  key: string;
}

/** What a deployment calls, as a short key: its id, provider, address and model (never its key). */
export const modelKey = (d: Pick<ChatModel, "id" | "provider" | "model" | "baseUrl">): string =>
  createHash("sha256").update(JSON.stringify([d.id, d.provider, d.baseUrl ?? null, d.model])).digest("base64url").slice(0, 22);

/** An alias's entry, ignoring inherited names such as "constructor" (aliases are user input). */
const ownEntry = (rec: Record<string, string[]>, alias: string): string[] | undefined => (Object.hasOwn(rec, alias) ? rec[alias] : undefined);

export class ModelRegistry {
  private readonly deployments = new Map<string, ChatModel>();
  /** Console connections: tenant -> alias -> deployment ids, tried before the server's own. */
  private readonly tenantAliases = new Map<string, Record<string, string[]>>();
  private readonly tenantDeploymentIds = new Map<string, string[]>();
  /** Saved orders: tenant -> alias -> order. */
  private readonly tenantOrders = new Map<string, Record<string, TenantOrder>>();
  /** Set on the view returned by forTenant(). */
  private readonly tenantId: string | null = null;
  /** Set on the view returned by extractiveOnly(). */
  private readonly builtinOnly: boolean = false;
  /** Set on the view returned by callsWithin(). */
  private readonly callLimit: PrivacyClass = "external";
  /** The registry itself (views share its state). */
  private readonly root: ModelRegistry;
  /** Told the tokens of every model call (setUsageListener). */
  private usageListener: ((u: ModelUsage) => void) | null = null;
  private readonly circuits = new Map<string, Circuit>();
  /** Console connections' targets (TenantDeployment.target), by deployment id. */
  private readonly targets = new Map<string, string>();
  /** How the server's own deployments mark their answers (models.json `outputMarking`), by id. */
  private readonly markings = new Map<string, string>();
  /** Last probe token given out. */
  private probes = 0;
  private readonly inFlight = new Map<string, number>();
  private readonly limits = new Map<string, number>();
  readonly embeddings: EmbeddingModel | null;
  readonly reranker: Reranker | null;
  readonly helperTimeouts: HelperTimeouts;
  readonly minSimilarity: number;
  readonly quotesMinRelevance: number;
  readonly quotesMinSimilarity: number;
  readonly vectorSearch: VectorSearchOptions | undefined;

  constructor(
    private readonly file: ModelsFile,
    private readonly opts: RegistryOptions = {},
  ) {
    this.root = this;
    this.helperTimeouts = { ...DEFAULT_HELPER_TIMEOUTS, ...opts.helperTimeouts };
    this.minSimilarity = opts.minSimilarity ?? 0;
    this.quotesMinRelevance = opts.quotesMinRelevance ?? 0;
    this.quotesMinSimilarity = opts.quotesMinSimilarity ?? 0;
    this.vectorSearch = opts.vectorSearch;
    for (const d of file.deployments) {
      if (this.deployments.has(d.id)) throw new Error(`duplicate deployment id ${d.id}`);
      this.deployments.set(d.id, buildDeployment(d));
      if (d.provider !== "builtin-extractive" && d.maxConcurrent) this.limits.set(d.id, d.maxConcurrent);
      if (d.provider !== "builtin-extractive" && d.outputMarking) this.markings.set(d.id, d.outputMarking);
    }
    for (const [alias, ids] of Object.entries(file.aliases)) {
      for (const id of ids) if (!this.deployments.has(id)) throw new Error(`alias ${alias} references unknown deployment ${id}`);
    }
    const e = file.embeddings;
    this.embeddings = e ? new OpenAICompatibleEmbeddings({ id: e.id, baseUrl: e.baseUrl, model: e.model, apiKey: e.apiKey, batchSize: e.batchSize, privateOverride: e.private, region: e.region }) : null;
    const r = file.rerank;
    this.reranker = r ? new HttpReranker({ id: r.id, baseUrl: r.baseUrl, model: r.model, apiKey: r.apiKey, privateOverride: r.private, region: r.region }) : null;
  }

  /** Who is told the tokens of every model call, answers and helper calls, on any view (the usage meter). */
  setUsageListener(listener: ((u: ModelUsage) => void) | null): void {
    this.root.usageListener = listener;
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

  /**
   * This view, with calls that reach only models no less private than `limit`, checked at each call:
   * an alias that falls back to `standard` meanwhile gets no further.
   */
  callsWithin(limit: PrivacyClass): ModelRegistry {
    return Object.create(this, { callLimit: { value: limit } }) as ModelRegistry;
  }

  /** Replace one tenant's console connections (in the order to try them). */
  setTenantDeployments(tenantId: string, list: TenantDeployment[]): void {
    // Checked before anything changes: a model left out of tenantDeploymentIds would pass for the server's own.
    const taken = list.find((d) => this.file.deployments.some((x) => x.id === d.model.id));
    if (taken) throw new Error(`deployment id ${taken.model.id} is taken`);
    for (const id of this.tenantDeploymentIds.get(tenantId) ?? []) this.deployments.delete(id);
    const aliases: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
    for (const d of list) {
      // A new address, model or key: its old failures (down, refused) no longer say anything.
      const before = this.targets.get(d.model.id);
      if (d.target !== undefined && before !== undefined && before !== d.target) this.circuits.delete(d.model.id);
      if (d.target !== undefined) this.targets.set(d.model.id, d.target);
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

  /** Replace one tenant's saved orders, by alias (empty = the usual order everywhere). */
  setTenantOrders(tenantId: string, orders: Record<string, TenantOrder>): void {
    const own = Object.assign(Object.create(null) as Record<string, TenantOrder>, orders);
    if (Object.keys(own).length) this.tenantOrders.set(tenantId, own);
    else this.tenantOrders.delete(tenantId);
  }

  /** Tenants that currently have saved orders. */
  tenantsWithOrders(): string[] {
    return [...this.tenantOrders.keys()];
  }

  /**
   * The alias's chain for this tenant, or undefined when nobody defines it. `private` keeps only
   * models on this network or trusted for it (the others are `dropped`). A saved order that would
   * leave no model able to answer now gives way to the usual chain (`orderIgnored`).
   */
  private chain(alias: string): Chain | undefined {
    const base = this.baseChain(alias);
    if (!base) return undefined;
    const saved = this.savedOrder(alias);
    if (!saved) return { ids: base.usual, unused: [], dropped: base.dropped, orderIgnored: false };
    const r = this.applyOrder(base.usual, saved);
    if (!this.keepsAnswering(base.usual, r.ids)) return { ids: base.usual, unused: [], dropped: base.dropped, orderIgnored: true };
    return { ...r, dropped: base.dropped, orderIgnored: false };
  }

  /**
   * The usual chain (no saved order). For `private`: the models it may not use left out, then those
   * on this network first, trusted outside ones after them (a failover), the quotes-only mode last,
   * each group in the usual order.
   */
  private baseChain(alias: string): { usual: string[]; dropped: string[] } | undefined {
    const all = this.usualIds(alias);
    if (!all) return undefined;
    if (alias !== PRIVATE_ALIAS) return { usual: all, dropped: [] };
    const dropped = all.filter((id) => this.classOf(id) === "external");
    const group = (id: string) => (this.deployments.get(id)?.provider === "builtin" ? 2 : this.classOf(id) === "network" ? 0 : 1);
    const kept = all.filter((id) => !dropped.includes(id));
    return { usual: [0, 1, 2].flatMap((g) => kept.filter((id) => group(id) === g)), dropped };
  }

  /** Deployment ids for the alias, or undefined when nobody defines it. */
  private ids(alias: string): string[] | undefined {
    return this.chain(alias)?.ids;
  }

  /** Deployment ids for the alias without a saved order: the tenant's own first, then the server's. */
  private usualIds(alias: string): string[] | undefined {
    const mine = this.tenantId ? this.tenantAliases.get(this.tenantId) : undefined;
    const own = mine ? ownEntry(mine, alias) : undefined;
    const base = ownEntry(this.file.aliases, alias);
    return own ? [...own, ...(base ?? [])] : base;
  }

  private savedOrder(alias: string): TenantOrder | undefined {
    const orders = this.tenantId ? this.tenantOrders.get(this.tenantId) : undefined;
    return orders ? orders[alias] : undefined;
  }

  /** Some deployment can answer now: a language model with what it needs (a key, an address this server may call). */
  private canAnswer(ids: string[]): boolean {
    return ids.some((id) => {
      const d = this.deployments.get(id);
      return !!d && d.provider !== "builtin" && d.available() && !this.cannotCall(d);
    });
  }

  /**
   * Whether `ids` still serve the alias: a model that can answer now, when the usual chain has one;
   * otherwise anything at all (the quotes-only mode counts only when the usual chain is quotes-only).
   */
  private keepsAnswering(usual: string[], ids: string[]): boolean {
    return this.canAnswer(usual) ? this.canAnswer(ids) : ids.length > 0 || usual.length === 0;
  }

  /**
   * The usual chain with a saved order applied: the saved ids first, the others in their usual
   * order, the quotes-only mode last. Left-out server deployments are dropped; unknown ids are ignored.
   */
  private applyOrder(usual: string[], saved: TenantOrder): { ids: string[]; unused: string[] } {
    const connected = new Set(this.tenantId ? (this.tenantDeploymentIds.get(this.tenantId) ?? []) : []);
    const builtin = (id: string) => this.deployments.get(id)?.provider === "builtin";
    const unused = usual.filter((id) => saved.unused.includes(id) && !builtin(id) && !connected.has(id));
    const models = usual.filter((id) => !builtin(id) && !unused.includes(id));
    const first = [...new Set(saved.order)].filter((id) => models.includes(id));
    return { ids: [...first, ...models.filter((id) => !first.includes(id)), ...usual.filter(builtin)], unused };
  }

  /**
   * Why a saved order cannot apply to the alias for this tenant, or null: the alias is unknown, or
   * no model able to answer now would be left (see keepsAnswering).
   */
  orderProblem(alias: string, saved: TenantOrder): "unknown_alias" | "no_model_left" | null {
    const base = this.baseChain(alias);
    if (!base) return "unknown_alias";
    return this.keepsAnswering(base.usual, this.applyOrder(base.usual, saved).ids) ? null : "no_model_left";
  }

  /** The deployments of these ids in order (only the built-in mode in an extractive-only view, unless `full`). */
  private models(ids: string[], full = false): ChatModel[] {
    const all = ids.map((id) => this.deployments.get(id)).filter((d): d is ChatModel => d !== undefined);
    if (!this.builtinOnly || full) return all;
    const builtin = all.filter((d) => d.provider === "builtin");
    return builtin.length ? builtin : [FALLBACK_EXTRACTIVE];
  }

  /**
   * The deployments that may serve the alias, in order. An unknown alias falls back to `standard`,
   * except `private`: without models of its own it can call, it is the quotes-only mode (fail closed).
   */
  private serve(alias: string, full = false): ChatModel[] {
    const own = this.ids(alias);
    // Another alias that nobody defines, or with nothing that can be called, answers with `standard`.
    if (alias !== PRIVATE_ALIAS) return this.models(own && !this.noneCallable(own) ? own : (this.ids("standard") ?? own ?? []), full);
    // Private: quotes only when none of its models can be called (never another alias's models).
    const list = this.models(own ?? [], full);
    return list.length && !this.noneCallable(own ?? []) ? list : [this.quotesOnly()];
  }

  /** The configured quotes-only deployment, or the built-in one. */
  private quotesOnly(): ChatModel {
    for (const d of this.deployments.values()) if (d.provider === "builtin") return d;
    return FALLBACK_EXTRACTIVE;
  }

  hasAlias(alias: string): boolean {
    return this.ids(alias) !== undefined;
  }

  /** How private a deployment is (models/location.ts); an unknown id counts as outside. */
  private classOf(id: string): PrivacyClass {
    const d = this.deployments.get(id);
    return d ? privacyClass(d) : "external";
  }

  /** The models a call on the alias may reach (those that can answer), also in an extractive-only view. */
  private reachable(alias: string): ChatModel[] {
    // Those refused by name that a call tries again (recheck) count too.
    const again = this.retriable(alias);
    return [...again, ...this.serve(alias, true).filter((d) => !again.includes(d))].filter((d) => d.available());
  }

  /**
   * Why no call reaches the deployment, or null: the address guard refuses its address, or refused
   * the addresses its name resolved to on its last call (until a call is not refused or its target changes).
   */
  private cannotCall(d: ChatModel | undefined): "outbound" | "address" | null {
    if (!d) return null;
    return d.refusedAddress ?? this.root.circuits.get(d.id)?.blocked?.fix ?? null;
  }

  /**
   * The alias's models the guard refused by name, while nothing else of the alias can be called: no
   * call would reach them otherwise, so calls try them again (recheck).
   */
  private retriable(alias: string): ChatModel[] {
    const own = this.ids(alias) ?? [];
    if (!this.noneCallable(own)) return [];
    return this.models(own, true).filter((d) => !d.refusedAddress && !!this.root.circuits.get(d.id)?.blocked);
  }

  /** One of them to try first: its cool-down over, and no other call trying it. */
  private recheck(alias: string): ChatModel | null {
    // An extractive-only view calls no language model.
    if (this.builtinOnly) return null;
    const ready = (d: ChatModel) => {
      const b = this.root.circuits.get(d.id)?.blocked;
      return !!b && !b.checking && Date.now() >= b.until;
    };
    return this.retriable(alias).find(ready) ?? null;
  }

  /** True when the ids hold deployments and none of them can be called (the quotes-only mode can). */
  private noneCallable(ids: string[]): boolean {
    const list = ids.map((id) => this.deployments.get(id)).filter((d): d is ChatModel => d !== undefined);
    return list.length > 0 && list.every((d) => this.cannotCall(d));
  }

  /** True while calls skip the deployment: it failed several times in a row (circuit open, or being probed). */
  private paused(id: string): boolean {
    const threshold = this.opts.circuit?.failures ?? 0;
    const c = this.root.circuits.get(id);
    return threshold > 0 && !!c && c.failures >= threshold && (c.probe !== 0 || Date.now() < c.openUntil);
  }

  /**
   * True from the failure that opens its circuit (the first one without a circuit) until a call to it
   * succeeds, the cool-down aside.
   */
  private down(id: string): boolean {
    const c = this.root.circuits.get(id);
    return !!c && c.failures >= Math.max(this.opts.circuit?.failures ?? 0, 1);
  }

  /** The language models of these ids that answer now: with what they need, and not down. */
  private answering(ids: string[]): ChatModel[] {
    return this.models(ids, true).filter((d) => d.provider !== "builtin" && d.available() && !this.cannotCall(d) && !this.down(d.id));
  }

  /**
   * How far the data of the alias's assistants may go. Only `private` keeps it in: as far as the model
   * that answers it first (on this network; a trusted outside one only when it comes first, as a
   * failover once no model on this network can answer). Other aliases promise nothing: external.
   */
  dataLimit(alias: string): PrivacyClass {
    if (alias !== PRIVATE_ALIAS) return "external";
    const first = this.reachable(alias).find((d) => !this.paused(d.id) && !this.cannotCall(d));
    return first ? privacyClass(first) : "network";
  }

  /**
   * True when a call on `alias` cannot reach a model less private than `limit` (paused models count: they
   * answer again after the cool-down). `private` holds only models allowed for private data: a call kept
   * within `limit` (callsWithin) uses those of them within it, so one that can answer is enough.
   */
  canCarry(alias: string, limit: PrivacyClass): boolean {
    const list = this.reachable(alias);
    if (alias === PRIVATE_ALIAS) return list.some((d) => d.provider !== "builtin" && !this.cannotCall(d) && atMost(privacyClass(d), limit));
    return atMost(worstClass(list.map((d) => privacyClass(d))), limit);
  }

  /** True when a helper call on `helper` may carry the data of `alias`'s assistants (models/location.ts). */
  atLeastAsPrivate(helper: string, alias: string): boolean {
    return helper === alias || this.canCarry(helper, this.dataLimit(alias));
  }

  /**
   * Search models for an assistant on this alias: for `private`, embeddings and rerankers less private
   * than its first model are left out (keyword search only, no reranking).
   */
  searchFor(alias: string): ModelRegistry {
    return this.searchWithin(this.dataLimit(alias));
  }

  /** Search models that may get what a model of class `limit` gets. */
  searchWithin(limit: PrivacyClass): ModelRegistry {
    const drop = (m: Placed | null) => m !== null && !atMost(privacyClass({ baseUrl: m.baseUrl, privateOverride: m.privateOverride }), limit);
    const props: PropertyDescriptorMap = {};
    if (drop(this.embeddings)) props.embeddings = { value: null };
    if (drop(this.reranker)) props.reranker = { value: null };
    return Object.keys(props).length ? (Object.create(this, props) as ModelRegistry) : this;
  }

  /** What the console should know about these aliases for this tenant. */
  aliasProblems(aliases: Iterable<string>): (ModelAliasProblem & { alias: string })[] {
    const out: (ModelAliasProblem & { alias: string })[] = [];
    for (const alias of new Set(aliases)) {
      const c = this.chain(alias);
      if (!c) {
        // `private` answers with quotes only; any other alias with the `standard` models.
        out.push({ alias, code: alias === PRIVATE_ALIAS ? "private_alias_missing" : "alias_missing" });
        continue;
      }
      // One this server may not call: that is the fix, whatever else it would need.
      const cut = [...c.ids, ...c.dropped].filter((id) => this.cannotCall(this.deployments.get(id)));
      for (const id of c.dropped) if (!cut.includes(id)) out.push({ alias, code: "private_model_dropped", deployment: id });
      for (const id of cut) out.push({ alias, code: "model_unreachable", deployment: id, fix: this.cannotCall(this.deployments.get(id))! });
      // Another alias with nothing that can be called: its assistants get `standard` (see serve).
      if (alias !== PRIVATE_ALIAS && alias !== "standard" && this.noneCallable(c.ids)) out.push({ alias, code: "alias_missing" });
      if (c.orderIgnored) out.push({ alias, code: "model_order_ignored" });
      if (alias !== PRIVATE_ALIAS) continue;
      const answering = this.answering(c.ids);
      // No model of its own can answer: quotes only.
      if (!this.canAnswer(c.ids)) out.push({ alias, code: "private_alias_missing" });
      // Only trusted outside models answer now (none on this network, or those down): the data leaves this network.
      else if (answering.length && !answering.some((d) => privacyClass(d) === "network")) out.push({ alias, code: "private_outside_only" });
      // A saved order puts a trusted outside model before those on this network.
      else if (answering.length && privacyClass(answering[0]!) !== "network") out.push({ alias, code: "private_outside_first" });
    }
    return out;
  }

  /** Every alias defined for this view: the server's and this tenant's connections'. */
  aliasNames(): string[] {
    const own = (this.tenantId && this.tenantAliases.get(this.tenantId)) || {};
    return [...new Set([...Object.keys(this.file.aliases), ...Object.keys(own)])];
  }

  /** `hostingCountry`: the vendor's (models on this network are where the installation runs), for each model's region. */
  describe(hostingCountry: string | null = null): ModelAliasInfo[] {
    const own = (this.tenantId && this.tenantAliases.get(this.tenantId)) || {};
    const ownIds = new Set(Object.values(own).flat());
    const names = this.aliasNames();
    const info = (id: string) => {
      const d = this.deployments.get(id)!;
      const cls = privacyClass(d);
      return {
        id,
        provider: d.provider,
        model: d.model,
        available: d.available(),
        vision: d.vision === true,
        ...(ownIds.has(id) ? { connected: true } : {}),
        location: dataLocation(d),
        ...(cls === "trusted" ? { trustedPrivate: true } : {}),
        region: regionOf(d, hostingCountry).region,
      };
    };
    const search = (m: (Placed & { id: string; model: string; region?: Region | undefined }) | null, limit: PrivacyClass): SearchModelInfo | null => {
      if (!m) return null;
      const p = { baseUrl: m.baseUrl, privateOverride: m.privateOverride };
      return {
        id: m.id,
        model: m.model,
        location: dataLocation(p),
        ...(privacyClass(p) === "trusted" ? { trustedPrivate: true } : {}),
        used: atMost(privacyClass(p), limit),
        region: regionOf({ baseUrl: m.baseUrl, model: m.model, region: m.region }, hostingCountry).region,
      };
    };
    return names.map((alias) => {
      const c = this.chain(alias) ?? { ids: [], unused: [], dropped: [], orderIgnored: false };
      const limit = this.dataLimit(alias);
      const problems = this.aliasProblems([alias]).map(({ alias: _, ...p }) => p);
      return {
        alias,
        deployments: c.ids.map(info),
        ...(this.savedOrder(alias) ? { unused: c.unused.map(info), ordered: true } : {}),
        ...(c.dropped.length ? { dropped: c.dropped.map(info) } : {}),
        ...(problems.length ? { problems } : {}),
        search: { embeddings: search(this.embeddings, limit), reranker: search(this.reranker, limit) },
        firstModelKey: this.firstModel(alias)?.key ?? null,
      };
    });
  }

  /**
   * This registry as configured, for what must not change with the state of the calls (the models a readiness
   * confirmation covered): no model counts as refused by the address guard after a call, or as paused after
   * failures, and the data limit of `private` is the widest that a pause may open (as far as the least private
   * of its models, which answers first once those before it are paused). Shares all state with this registry.
   */
  asConfigured(): ModelRegistry {
    const view: ModelRegistry = Object.create(this, {
      cannotCall: { value: (d: ChatModel | undefined) => d?.refusedAddress ?? null },
      paused: { value: () => false },
      dataLimit: {
        value: (alias: string): PrivacyClass => {
          if (alias !== PRIVATE_ALIAS) return "external";
          const list = view.reachable(alias).filter((d) => d.provider !== "builtin" && !view.cannotCall(d));
          return list.length ? worstClass(list.map((d) => privacyClass(d))) : "network";
        },
      },
    });
    return view;
  }

  /** A deployment by id (console connections included), for reports. */
  deployment(id: string): ChatModel | null {
    return this.deployments.get(id) ?? null;
  }

  /** A deployment of the server's own by id (its configuration, or registered in code); null for any tenant's console connection. */
  serverDeployment(id: string): ChatModel | null {
    for (const ids of this.root.tenantDeploymentIds.values()) if (ids.includes(id)) return null;
    return this.deployments.get(id) ?? null;
  }

  /** The deployment that would serve the alias first, or null. */
  firstAvailable(alias: string): ChatModel | null {
    return this.serve(alias).find((d) => d.available() && !this.cannotCall(d)) ?? null;
  }

  /**
   * The model that answers the alias first for this tenant, as the quality tests see it: the first deployment that
   * can be called (the quotes-only mode when no language model can), with the key quality-test runs record
   * (eval_runs.first_model) and the readiness check compares. Null when nothing answers.
   */
  firstModel(alias: string): FirstModel | null {
    const d = this.firstAvailable(alias);
    return d ? { id: d.id, provider: d.provider, model: d.model, key: modelKey(d) } : null;
  }

  /**
   * The language models that may write the alias's answers for this tenant, in the order they are tried
   * (failovers included, the quotes-only mode left out): those with what they need and an address this
   * server may call. `connected`: a console connection (its id is the connection's); otherwise one of the
   * server's own, with the `outputMarking` its configuration states (null = not stated). `key`: modelKey.
   */
  writers(alias: string): { id: string; model: string; connected: boolean; outputMarking: string | null; key: string }[] {
    const own = new Set(this.tenantId ? (this.tenantDeploymentIds.get(this.tenantId) ?? []) : []);
    return this.serve(alias, true)
      .filter((d) => d.provider !== "builtin" && d.available() && !this.cannotCall(d))
      .map((d) => ({ id: d.id, model: d.model, connected: own.has(d.id), outputMarking: own.has(d.id) ? null : (this.root.markings.get(d.id) ?? null), key: modelKey(d) }));
  }

  /** True when the alias is served by a real language model (not the offline quoting mode). */
  hasLanguageModel(alias: string): boolean {
    const d = this.firstAvailable(alias);
    return !!d && d.provider !== "builtin";
  }

  /**
   * True when a language model answers the alias now: one of the models that serve it has what it needs, may be
   * called, and is not down (failing until one of its calls succeeds). False when only quotes answer: none set up,
   * every one failing or refused, `private` without a model of its own, or an extractive-only view. Unlike
   * hasLanguageModel(), a model that keeps failing counts as not answering. Only models before the quoting mode in
   * the alias's list count: stream() never gets past it.
   */
  answersNow(alias: string): boolean {
    if (this.builtinOnly) return false;
    const serving = this.serve(alias, true);
    const quotes = serving.findIndex((d) => d.provider === "builtin");
    return (quotes < 0 ? serving : serving.slice(0, quotes)).some(
      (d) => d.provider !== "builtin" && d.available() && !this.cannotCall(d) && !this.down(d.id) && atMost(privacyClass(d), this.callLimit),
    );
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
    for (const d of this.serve(alias)) {
      if (!d.available() || d.provider === "builtin" || !d.contextTokens || this.cannotCall(d)) continue;
      min = min === null ? d.contextTokens : Math.min(min, d.contextTokens);
    }
    return min;
  }

  /**
   * Small non-streaming helper for auxiliary tasks (query rewriting, suggestions,
   * summaries). Returns null when no language model serves the alias or the call fails;
   * throws only what the caller's own beforeFailover throws.
   */
  async complete(alias: string, p: HelperCall): Promise<string | null> {
    return (await this.completeWithReason(alias, p)).text;
  }

  /** complete(), with the reason when there is no text (for callers that report it). */
  async completeWithReason(alias: string, p: HelperCall): Promise<HelperResult> {
    if (!this.hasLanguageModel(alias)) return { text: null, reason: "no_model" };
    const timeout = AbortSignal.timeout(p.timeoutMs ?? DEFAULT_HELPER_TIMEOUTS.handoffSummaryMs);
    const signal = AbortSignal.any([timeout, ...(p.signal ? [p.signal] : [])]);
    // The caller stopped the call before a failover: that, not a reason, is what it gets.
    const stopped: { err?: unknown } = {};
    const check = p.beforeFailover;
    const beforeFailover = check
      ? () =>
          check().catch((err: unknown) => {
            stopped.err = err;
            throw err;
          })
      : undefined;
    let text = "";
    try {
      for await (const { deploymentId, chunk } of this.stream(alias, {
        system: p.system,
        messages: [{ role: "user", content: p.prompt }],
        question: p.prompt,
        sources: [],
        maxOutputTokens: p.maxOutputTokens ?? 400,
        signal,
        ...(beforeFailover ? { beforeFailover } : {}),
        // A helper call that ends early still used tokens (the run's totals and budget count them).
        onPartialUsage: (u, dep) => this.opts.onHelperUsage?.(dep ?? "unknown", u.inputTokens, u.outputTokens),
      }, { languageOnly: true, helper: true })) {
        if (chunk.type === "text") text += chunk.text;
        else if (chunk.type === "usage") this.opts.onHelperUsage?.(deploymentId, chunk.inputTokens, chunk.outputTokens);
      }
      return text.trim() ? { text: text.trim() } : { text: null, reason: "empty" };
    } catch (err) {
      if ("err" in stopped) throw stopped.err;
      const status = err instanceof ModelError ? err.status : undefined;
      return { text: null, reason: timeout.aborted ? "timeout" : "failed", ...(status ? { status } : {}) };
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

  /** The address guard refused a call to it: tried again after the cool-down (see recheck). */
  private noteBlocked(id: string, fix: "outbound" | "address"): void {
    const c = this.circuits.get(id) ?? { failures: 0, openUntil: 0, probe: 0 };
    c.blocked = { fix, until: Date.now() + (this.opts.circuit?.cooldownMs ?? 30_000) };
    this.circuits.set(id, c);
  }

  /** Record how a call went; only the probing call itself ends the probe. */
  private settle(id: string, outcome: "ok" | "failed" | "unknown", probe: number): void {
    const threshold = this.opts.circuit?.failures ?? 0;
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
    // Without a circuit, failures are only counted (see down).
    if (threshold && next.failures >= threshold) {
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
   * concurrency cap, are skipped. Before a failover the caller's
   * req.beforeFailover is awaited; what it throws ends the call.
   */
  async *stream(alias: string, req: ChatRequest, opts: { languageOnly?: boolean; helper?: boolean } = {}): AsyncGenerator<RoutedChunk> {
    if (alias !== PRIVATE_ALIAS && !this.hasAlias(alias) && !this.hasAlias("standard")) throw new ModelError(`unknown model alias ${alias}`, false);
    // A model refused by name is tried again first, the usual ones after it; none beyond this view's limit.
    const again = this.recheck(alias);
    const candidates = [...(again ? [again] : []), ...this.serve(alias).filter((d) => d !== again)].filter(
      (d) => d.available() && !(opts.languageOnly && d.provider === "builtin") && atMost(privacyClass(d), this.callLimit),
    );
    if (candidates.length === 0) throw new ModelError(`no available deployment for alias ${alias}`, false);
    const root = this.root;
    let lastErr: ModelError | null = null;
    /** A deployment failed and the caller was not asked yet whether to go on (once per failure). */
    let failedOver = false;
    let tried = 0;
    for (const d of candidates) {
      if (failedOver) {
        failedOver = false;
        await req.beforeFailover?.();
      }
      const probe = root.admit(d.id);
      if (probe === null) continue;
      tried++;
      const recheck = d === again ? root.circuits.get(d.id)?.blocked : undefined;
      if (recheck) recheck.checking = true;
      root.inFlight.set(d.id, (root.inFlight.get(d.id) ?? 0) + 1);
      const model: FirstModel = { id: d.id, provider: d.provider, model: d.model, key: modelKey(d) };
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
          "m_ai_a.deployment": d.id,
          "m_ai_a.model_alias": alias,
          ...(req.tools?.length ? { "m_ai_a.tool_count": req.tools.length } : {}),
        },
      });
      let finish = "stop";
      try {
        const call = d.vision ? req : withoutImages(req);
        // A call that ends early still used tokens: told like a usage chunk, to the listener and the caller.
        const onPartialUsage = (u: { inputTokens: number; outputTokens: number }) => {
          this.root.usageListener?.({ deployment: d.id, tenantId: this.tenantId, inputTokens: u.inputTokens, outputTokens: u.outputTokens, helper: opts.helper === true });
          req.onPartialUsage?.(u, d.id);
        };
        for await (const chunk of d.stream({ ...call, onPartialUsage })) {
          if (chunk.type === "text" || chunk.type === "tool_call") {
            emitted = true;
            settle("ok");
          }
          if (chunk.type === "tool_call") finish = "tool_calls";
          if (chunk.type === "refusal") finish = "content_filter";
          if (chunk.type === "usage") {
            span.setAttribute("gen_ai.usage.input_tokens", chunk.inputTokens);
            span.setAttribute("gen_ai.usage.output_tokens", chunk.outputTokens);
            this.root.usageListener?.({ deployment: d.id, tenantId: this.tenantId, inputTokens: chunk.inputTokens, outputTokens: chunk.outputTokens, helper: opts.helper === true });
          }
          yield { deploymentId: d.id, model, builtin: d.provider === "builtin", chunk };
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
        // Refused by the guard: why. Otherwise the call got past it, so a refusal noted before is over.
        const refusal = blockedBy(err);
        if (refusal) root.noteBlocked(d.id, refusal.always ? "address" : "outbound");
        else delete root.circuits.get(d.id)?.blocked;
        if (emitted || !me.retryable) throw me;
        lastErr = me;
        failedOver = true;
        this.opts.onFailover?.(d.id, me, opts.helper === true);
      } finally {
        // Also runs when the consumer stops iterating early.
        settle("unknown");
        if (recheck) recheck.checking = false;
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
        stallTimeoutMs: d.stallTimeoutMs,
        privateOverride: d.private,
        // Answers read within the limits, as for console connections.
        fetch: cappedFetch(),
        region: d.region,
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
        stallTimeoutMs: d.stallTimeoutMs,
        privateOverride: d.private,
        fetch: cappedFetch(),
        region: d.region,
      });
    case "builtin-extractive":
      return new ExtractiveChat(d.id);
  }
}
