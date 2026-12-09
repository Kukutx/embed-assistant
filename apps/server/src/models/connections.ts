/**
 * AI models connected in the admin console. Each tenant can add its own cloud keys or local
 * model servers (Ollama, vLLM, LM Studio…); they serve model aliases for that tenant ahead of
 * the server's own deployments. Keys are encrypted at rest and never returned.
 *
 * Every replica loads the connections into its ModelRegistry at start, after each change it
 * makes, and every SYNC_MS (so changes made on another replica arrive within that time).
 */
import { createHash } from "node:crypto";
import type { DataLocation, ModelConnection, ModelConnectionInput, ModelConnectionPatch, ModelConnectionProbe, Region } from "@m-ai-a/protocol";
import type { Logger } from "pino";
import type { Sql } from "../db/pool.js";
import { guardedFetch, refusedBeforeLookup } from "../knowledge/safeFetch.js";
import { encrypt } from "../lib/crypto.js";
import { newId } from "../lib/ids.js";
import { iso } from "../lib/time.js";
import { AnthropicChat } from "./anthropic.js";
import { OpenAICompatibleChat } from "./openaiCompatible.js";
import type { ModelRegistry, TenantDeployment, TenantOrder } from "./registry.js";
import { ModelError, type ChatModel } from "./types.js";
import { modelProblem, type ModelProblemCode } from "./problems.js";
import { ApiError } from "../lib/errors.js";
import { ErrorCode } from "@m-ai-a/protocol";
import { maskSecrets } from "../lib/secrets.js";
import { ANTHROPIC_API_URL, dataLocation } from "./location.js";
import { regionOf, storedRegion } from "./region.js";
import { isUnreadable, readSecret, SECRET_UNREADABLE, secretMoves, secretOriginChanged } from "../lib/storedSecrets.js";
import { PRIVATE_ALIAS } from "./registry.js";
import { availabilityOf, dayOf } from "./expiry.js";
import { cappedFetch, errorText, readText } from "./limits.js";
import { shownAddress } from "../lib/addresses.js";

export const SYNC_MS = 15_000;

export interface ModelConnectionRow {
  id: string;
  tenant_id: string;
  name: string;
  provider: "anthropic" | "openai-compatible";
  base_url: string | null;
  model: string;
  api_key_enc: string | null;
  api_key_hint: string | null;
  aliases: string[];
  vision: boolean;
  context_tokens: number | null;
  enabled: boolean;
  /** 032: trusted with private data although outside this network. */
  trusted_private: boolean;
  input_price_per_mtok: number | null;
  output_price_per_mtok: number | null;
  /** 037: last day of use, or null. */
  available_until?: Date | string | null;
  /** 037: how its output is marked as AI-generated, or null. */
  output_marking?: string | null;
  /** 048: where it processes the data as an admin set it ('eu', 'non_eu', 'unknown'), or null for the default. */
  region?: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ConnectionDeps {
  sql: Sql;
  key: Buffer;
  /** OUTBOUND_ALLOW_PRIVATE_NETWORKS: whether console-entered addresses may be on a private network. */
  allowPrivate: boolean;
  /** MODEL_FIRST_TOKEN_TIMEOUT_MS for the models built here. */
  firstTokenTimeoutMs?: number;
  /** MODEL_STALL_TIMEOUT_MS for the models built here. */
  stallTimeoutMs?: number;
}

/**
 * Where a console connection sends the data. Without OUTBOUND_ALLOW_PRIVATE_NETWORKS this server
 * reaches only public addresses, so every connection is outside, whatever its address says.
 */
export function connectionLocation(t: { provider: string; baseUrl: string | null }, allowPrivate: boolean): DataLocation {
  return dataLocation({ ...t, outside: !allowPrivate });
}

/**
 * `key` reads the stored key, to say when it cannot be read; `warnDays`: MODEL_EXPIRY_WARNING_DAYS; `timeZone`: the viewer's,
 * in which the days to `availableUntil` are counted; `hostingCountry`: the vendor's (models on this network are there);
 * without `whole`, only the base URL's origin (roles without config:write).
 */
export const toModelConnection = (r: ModelConnectionRow, allowPrivate: boolean, key: Buffer, warnDays = 60, timeZone = "UTC", hostingCountry: string | null = null, whole = true): ModelConnection => ({
  id: r.id,
  name: r.name,
  provider: r.provider,
  baseUrl: r.base_url === null ? null : shownAddress(r.base_url, whole),
  model: r.model,
  hasApiKey: r.api_key_enc !== null,
  apiKeyHint: r.api_key_hint,
  apiKeyUnreadable: isUnreadable(key, r.api_key_enc),
  aliases: r.aliases,
  vision: r.vision,
  contextTokens: r.context_tokens,
  enabled: r.enabled,
  trustedPrivate: r.trusted_private,
  location: connectionLocation({ provider: r.provider, baseUrl: r.base_url }, allowPrivate),
  inputPricePerMillion: r.input_price_per_mtok,
  outputPricePerMillion: r.output_price_per_mtok,
  availableUntil: dayOf(r.available_until),
  ...availabilityOf(dayOf(r.available_until), warnDays, new Date(), timeZone),
  outputMarking: r.output_marking ?? null,
  ...regionOf({ provider: r.provider, baseUrl: r.base_url, model: r.model, region: storedRegion(r.region) }, hostingCountry),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const hint = (key: string) => (key.length >= 12 ? key.slice(-4) : null);

export async function listConnections(sql: Sql, tenantId: string): Promise<ModelConnectionRow[]> {
  return sql<ModelConnectionRow[]>`SELECT * FROM model_connections WHERE tenant_id = ${tenantId} ORDER BY created_at, id`;
}

export async function getConnection(sql: Sql, tenantId: string, id: string): Promise<ModelConnectionRow | null> {
  const [row] = await sql<ModelConnectionRow[]>`SELECT * FROM model_connections WHERE tenant_id = ${tenantId} AND id = ${id}`;
  return row ?? null;
}

export async function createConnection(d: ConnectionDeps, tenantId: string, input: ModelConnectionInput): Promise<ModelConnectionRow> {
  const [row] = await d.sql<ModelConnectionRow[]>`
    INSERT INTO model_connections (id, tenant_id, name, provider, base_url, model, api_key_enc, api_key_hint, aliases, vision, context_tokens, enabled,
      trusted_private, input_price_per_mtok, output_price_per_mtok, available_until, output_marking, region)
    VALUES (${newId("mdl")}, ${tenantId}, ${input.name}, ${input.provider}, ${input.baseUrl}, ${input.model},
      ${input.apiKey ? encrypt(d.key, input.apiKey) : null}, ${input.apiKey ? hint(input.apiKey) : null},
      ${[...new Set(input.aliases)]}, ${input.vision}, ${input.contextTokens}, ${input.enabled},
      ${input.trustedPrivate ?? false}, ${input.inputPricePerMillion ?? null}, ${input.outputPricePerMillion ?? null},
      ${input.availableUntil ?? null}, ${input.outputMarking ?? null}, ${input.region ?? null})
    RETURNING *`;
  return row!;
}

/** The address a connection's calls go to: its own, or the provider's public API. */
const addressOf = (t: { provider: string; baseUrl: string | null }) => t.baseUrl ?? (t.provider === "anthropic" ? ANTHROPIC_API_URL : null);

/**
 * A saved key is sent only to the provider and origin it was saved for: a probe or a change that points it elsewhere
 * without a new key is refused (400 `secret_origin_changed` at `apiKey`).
 */
function assertKeyStays(saved: Pick<ModelConnectionRow, "provider" | "base_url">, next: { provider: string; baseUrl: string | null }): void {
  const from = { provider: saved.provider, baseUrl: saved.base_url };
  if (next.provider !== from.provider || secretMoves(addressOf(from), addressOf(next))) throw secretOriginChanged("apiKey", "API key", addressOf(from), from.provider);
}

export async function updateConnection(d: ConnectionDeps, tenantId: string, id: string, patch: ModelConnectionPatch): Promise<ModelConnectionRow | null> {
  const set: Record<string, unknown> = {};
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.provider !== undefined) set.provider = patch.provider;
  if (patch.baseUrl !== undefined) set.base_url = patch.baseUrl;
  if (patch.model !== undefined) set.model = patch.model;
  if (patch.apiKey !== undefined) {
    set.api_key_enc = patch.apiKey === null ? null : encrypt(d.key, patch.apiKey);
    set.api_key_hint = patch.apiKey === null ? null : hint(patch.apiKey);
  }
  if (patch.aliases !== undefined) set.aliases = [...new Set(patch.aliases)];
  if (patch.vision !== undefined) set.vision = patch.vision;
  if (patch.contextTokens !== undefined) set.context_tokens = patch.contextTokens;
  if (patch.enabled !== undefined) set.enabled = patch.enabled;
  if (patch.trustedPrivate !== undefined) set.trusted_private = patch.trustedPrivate;
  if (patch.inputPricePerMillion !== undefined) set.input_price_per_mtok = patch.inputPricePerMillion;
  if (patch.outputPricePerMillion !== undefined) set.output_price_per_mtok = patch.outputPricePerMillion;
  if (patch.availableUntil !== undefined) set.available_until = patch.availableUntil;
  if (patch.outputMarking !== undefined) set.output_marking = patch.outputMarking;
  // The key check reads the row it writes, under a lock: a save that moved the key meanwhile is seen.
  return d.sql.begin(async (tx) => {
    const [c] = await tx<ModelConnectionRow[]>`SELECT * FROM model_connections WHERE tenant_id = ${tenantId} AND id = ${id} FOR NO KEY UPDATE`;
    if (!c) return null;
    if (patch.apiKey === undefined && c.api_key_enc) {
      assertKeyStays(c, { provider: patch.provider ?? c.provider, baseUrl: patch.baseUrl !== undefined ? patch.baseUrl : c.base_url });
    }
    // A region set by hand is for one address and model: another one goes back to its default, unless the same request
    // sets another region (the console sends every field, the region it showed included).
    const moved = [
      patch.baseUrl !== undefined ? tx`base_url IS DISTINCT FROM ${patch.baseUrl}::text` : null,
      patch.model !== undefined ? tx`model IS DISTINCT FROM ${patch.model}::text` : null,
    ].filter((x) => x !== null);
    const region = patch.region === undefined ? tx`region` : tx`${patch.region}::text`;
    if (patch.region !== undefined && !moved.length) set.region = patch.region;
    const regionSet = moved.length ? tx`, region = CASE WHEN (${moved.reduce((a, b) => tx`${a} OR ${b}`)}) AND region IS NOT DISTINCT FROM ${region} THEN NULL ELSE ${region} END` : tx``;
    if (!Object.keys(set).length) return c;
    const [row] = await tx<ModelConnectionRow[]>`
      UPDATE model_connections SET ${tx(set)}${regionSet}, updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${id} RETURNING *`;
    return row ?? null;
  });
}

export async function deleteConnection(sql: Sql, tenantId: string, id: string): Promise<boolean> {
  const rows = await sql`DELETE FROM model_connections WHERE tenant_id = ${tenantId} AND id = ${id} RETURNING id`;
  return rows.length > 0;
}

/** What a connection needs to make calls. */
export interface ConnectionTarget {
  id: string;
  provider: "anthropic" | "openai-compatible";
  baseUrl: string | null;
  model: string;
  apiKey: string | null;
  vision?: boolean;
  contextTokens?: number | null;
  /** Trusted with private data although outside this network. */
  trustedPrivate?: boolean;
  /** Where it processes the data as an admin set it; null or unset: the default for its address. */
  region?: Region | null;
}

/** A problem with the details themselves, found before any call. */
export function targetProblem(t: Pick<ConnectionTarget, "provider" | "baseUrl" | "apiKey">): string | null {
  if (t.provider === "openai-compatible" && !t.baseUrl) return "an OpenAI-compatible model needs the server's base URL (for example https://api.openai.com/v1 or http://localhost:11434/v1)";
  if (t.provider === "anthropic" && !t.apiKey) return "a Claude model needs an Anthropic API key";
  return null;
}

/** A probe's details; `keyUnreadable` when the saved key it would use cannot be read. */
export type ProbeTarget = ConnectionTarget & { keyUnreadable?: boolean };

const KEY_UNREADABLE = "The saved API key cannot be read (it was saved under another SECRET_KEY): enter it again.";

/** A model outside this network may serve `private` only when trusted with private data. */
export function privateProblem(t: { provider: string; baseUrl: string | null; aliases: string[]; trustedPrivate: boolean }, allowPrivate: boolean): boolean {
  return t.aliases.includes(PRIVATE_ALIAS) && !t.trustedPrivate && connectionLocation(t, allowPrivate) === "external";
}

/** Whether the address guard refuses this address before any lookup (guardedFetch): never, or only while private addresses may not be called. */
function refusedTarget(baseUrl: string | null, allowPrivate: boolean): "outbound" | "address" | undefined {
  // No address of its own: the provider's public API.
  if (!baseUrl) return undefined;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (refusedBeforeLookup(url, true)) return "address";
  return !allowPrivate && refusedBeforeLookup(url, false) ? "outbound" : undefined;
}

export function buildChatModel(t: ConnectionTarget, allowPrivate: boolean, firstTokenTimeoutMs?: number, stallTimeoutMs?: number): ChatModel {
  // Answers capped while read (a line of a stream, or the whole of any other answer).
  const fetch = cappedFetch(guardedFetch(allowPrivate));
  // Where it is: by its address, or outside while private addresses may not be called (connectionLocation).
  // Only an admin's explicit trust lets one outside serve private.
  const privateOverride = t.trustedPrivate ? true : undefined;
  const outside = allowPrivate ? undefined : true;
  const refusedAddress = refusedTarget(t.baseUrl, allowPrivate);
  if (t.provider === "anthropic") {
    return new AnthropicChat({ id: t.id, model: t.model, apiKey: t.apiKey ?? undefined, baseUrl: t.baseUrl ?? undefined, fetch, firstTokenTimeoutMs, stallTimeoutMs, privateOverride, outside, refusedAddress, region: t.region ?? undefined });
  }
  return new OpenAICompatibleChat({
    id: t.id,
    model: t.model,
    baseUrl: t.baseUrl ?? "",
    apiKey: t.apiKey ?? undefined,
    requiresKey: false,
    vision: t.vision ?? false,
    contextTokens: t.contextTokens ?? undefined,
    firstTokenTimeoutMs,
    stallTimeoutMs,
    fetch,
    privateOverride,
    outside,
    refusedAddress,
    region: t.region ?? undefined,
  });
}

/** What the server answered, for the logs (shortened). */
const logDetail = (err: unknown) => maskSecrets(err instanceof ModelError && err.detail ? err.detail : err instanceof Error ? err.message : String(err)).slice(0, 500);

/** Send a one-line prompt and report the reply, the time taken and any error (a stable code and a message for people). */
export async function testConnection(
  t: ProbeTarget,
  allowPrivate: boolean,
  log?: Pick<Logger, "warn">,
): Promise<{ ok: boolean; reply: string; error: string | null; code: ModelProblemCode | typeof SECRET_UNREADABLE | null; status: number | null; durationMs: number }> {
  const started = Date.now();
  if (t.keyUnreadable) return { ok: false, reply: "", error: KEY_UNREADABLE, code: SECRET_UNREADABLE, status: null, durationMs: 0 };
  const problem = targetProblem(t);
  if (problem) return { ok: false, reply: "", error: problem, code: t.provider === "anthropic" ? "auth_failed" : "unreachable", status: null, durationMs: 0 };
  const model = buildChatModel(t, allowPrivate);
  let reply = "";
  try {
    for await (const chunk of model.stream({
      system: "You are checking that a connection works.",
      messages: [{ role: "user", content: "Reply with the single word: OK" }],
      question: "Reply with the single word: OK",
      sources: [],
      // Reasoning models spend part of the budget before they answer.
      maxOutputTokens: 256,
      signal: AbortSignal.timeout(60_000),
    })) {
      if (chunk.type === "text") reply += chunk.text;
      if (reply.length > 200) break;
    }
    return { ok: true, reply: reply.trim().slice(0, 200), error: null, code: null, status: null, durationMs: Date.now() - started };
  } catch (err) {
    const p = modelProblem(err, allowPrivate);
    log?.warn({ provider: t.provider, code: p.code, status: p.status, err: logDetail(err) }, "model connection test failed");
    return { ok: false, reply: "", error: p.message, code: p.code, status: p.status, durationMs: Date.now() - started };
  }
}

/** A failed model-list call as a 400 with a stable `details.reason` (and `details.status`). */
export function connectionError(err: unknown, allowPrivate: boolean, log?: Pick<Logger, "warn">): ApiError {
  // Found before any call (a saved key that cannot be read): already in words.
  if (err instanceof ApiError) return err;
  const p = modelProblem(err, allowPrivate);
  log?.warn({ code: p.code, status: p.status, err: logDetail(err) }, "model list failed");
  return new ApiError(ErrorCode.BadRequest, p.message, { reason: p.code, ...(p.status ? { status: p.status } : {}) });
}

/** Model names the server offers (`GET /models`), for picking one; sorted. */
export async function listProviderModels(t: Omit<ProbeTarget, "id" | "model">, allowPrivate: boolean): Promise<string[]> {
  if (t.keyUnreadable) throw new ApiError(ErrorCode.BadRequest, KEY_UNREADABLE, { reason: SECRET_UNREADABLE });
  const problem = targetProblem(t);
  if (problem) throw new Error(problem);
  const base = (t.baseUrl ?? (t.provider === "anthropic" ? ANTHROPIC_API_URL : "")).replace(/\/$/, "");
  const url = t.provider === "anthropic" ? `${base}/v1/models?limit=1000` : `${base}/models`;
  const headers: Record<string, string> =
    t.provider === "anthropic"
      ? { "x-api-key": t.apiKey ?? "", "anthropic-version": "2023-06-01" }
      : t.apiKey
        ? { authorization: `Bearer ${t.apiKey}` }
        : {};
  const res = await guardedFetch(allowPrivate)(url, { headers, signal: AbortSignal.timeout(20_000) });
  const text = res.ok ? await readText(res) : await errorText(res);
  if (!res.ok) throw new ModelError(`${url} answered ${res.status}`, false, res.status, text.slice(0, 300));
  let body: { data?: { id?: unknown }[]; models?: { name?: unknown; model?: unknown }[] };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new ModelError("the answer is not JSON", false, undefined, text.slice(0, 300));
  }
  // OpenAI and Anthropic: { data: [{ id }] }; Ollama's native /api/tags: { models: [{ name }] }.
  const names = [...(body.data ?? []).map((m) => m.id), ...(body.models ?? []).map((m) => m.name ?? m.model)];
  return [...new Set(names.filter((n): n is string => typeof n === "string" && n.length > 0))].sort();
}

/**
 * The connection's details for a probe: the typed key, or the saved one when the key was left out, and then only
 * for the provider and origin it was saved for (400 `secret_origin_changed` otherwise).
 */
export async function probeTarget(d: ConnectionDeps, tenantId: string, p: ModelConnectionProbe, log?: Pick<Logger, "warn">): Promise<ProbeTarget> {
  let apiKey = p.apiKey ?? null;
  let keyUnreadable = false;
  if (p.apiKey === undefined && p.connectionId) {
    const row = await getConnection(d.sql, tenantId, p.connectionId);
    if (row?.api_key_enc) {
      assertKeyStays(row, p);
      apiKey = readSecret(d.key, row.api_key_enc, { kind: "model_connection", id: row.id, tenantId, name: row.name }, log);
      keyUnreadable = apiKey === null;
    }
  }
  return { id: "test", provider: p.provider, baseUrl: p.baseUrl, model: p.model ?? "", apiKey, ...(keyUnreadable ? { keyUnreadable } : {}) };
}

/** Keeps every tenant's connections loaded in the registry. */
export class ConnectionSync {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  /** id -> updated_at of the deployments built last time, to rebuild only what changed. */
  private built = new Map<string, { stamp: number; model: ChatModel; target: string }>();

  constructor(
    private readonly d: ConnectionDeps,
    private readonly models: ModelRegistry,
    private readonly log: Logger,
  ) {}

  start(): void {
    this.timer ??= setInterval(() => void this.refresh().catch((err) => this.log.warn({ err }, "model connections sync failed")), SYNC_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Load every enabled connection now. Concurrent calls share one load that starts after the latest change. */
  async refresh(): Promise<void> {
    const previous = this.running;
    const next = (async () => {
      await previous?.catch(() => {});
      await this.load();
    })();
    this.running = next;
    try {
      await next;
    } finally {
      if (this.running === next) this.running = null;
    }
  }

  private async load(): Promise<void> {
    const rows = await this.d.sql<ModelConnectionRow[]>`SELECT * FROM model_connections WHERE enabled ORDER BY tenant_id, created_at, id`;
    const byTenant = new Map<string, TenantDeployment[]>();
    const built = new Map<string, { stamp: number; model: ChatModel; target: string }>();
    for (const r of rows) {
      const stamp = r.updated_at.getTime();
      let entry = this.built.get(r.id);
      if (!entry || entry.stamp !== stamp) {
        const apiKey = r.api_key_enc ? readSecret(this.d.key, r.api_key_enc, { kind: "model_connection", id: r.id, tenantId: r.tenant_id, name: r.name }, this.log) : null;
        // A key that cannot be read (logged once): the model is left out until it is entered again.
        if (r.api_key_enc && apiKey === null) continue;
        if (r.provider === "anthropic" && !apiKey) continue;
        entry = {
          stamp,
          // What its calls go to: a change forgets its failures (ModelRegistry.setTenantDeployments).
          target: createHash("sha256").update(JSON.stringify([r.provider, r.base_url, r.model, apiKey])).digest("base64url"),
          model: buildChatModel(
            { id: r.id, provider: r.provider, baseUrl: r.base_url, model: r.model, apiKey, vision: r.vision, contextTokens: r.context_tokens, trustedPrivate: r.trusted_private, region: storedRegion(r.region) },
            this.d.allowPrivate,
            this.d.firstTokenTimeoutMs,
            this.d.stallTimeoutMs,
          ),
        };
      }
      built.set(r.id, entry);
      const list = byTenant.get(r.tenant_id) ?? [];
      list.push({ model: entry.model, aliases: r.aliases, target: entry.target });
      byTenant.set(r.tenant_id, list);
    }
    for (const t of this.models.tenantsWithDeployments()) if (!byTenant.has(t)) this.models.setTenantDeployments(t, []);
    for (const [t, list] of byTenant) this.models.setTenantDeployments(t, list);
    this.built = built;
    await this.loadOrders();
  }

  /** Saved model orders (model_orders), applied after the connections they may name. */
  private async loadOrders(): Promise<void> {
    const rows = await this.d.sql<{ tenant_id: string; alias: string; deployment_ids: string[]; unused_ids: string[] }[]>`
      SELECT tenant_id, alias, deployment_ids, unused_ids FROM model_orders ORDER BY tenant_id, alias`;
    const byTenant = new Map<string, Record<string, TenantOrder>>();
    for (const r of rows) {
      const orders = byTenant.get(r.tenant_id) ?? {};
      orders[r.alias] = { order: r.deployment_ids, unused: r.unused_ids };
      byTenant.set(r.tenant_id, orders);
    }
    for (const t of this.models.tenantsWithOrders()) if (!byTenant.has(t)) this.models.setTenantOrders(t, {});
    for (const [t, orders] of byTenant) this.models.setTenantOrders(t, orders);
  }
}
