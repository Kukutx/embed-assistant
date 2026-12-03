/**
 * AI models connected in the admin console. Each tenant can add its own cloud keys or local
 * model servers (Ollama, vLLM, LM Studio…); they serve model aliases for that tenant ahead of
 * the server's own deployments. Keys are encrypted at rest and never returned.
 *
 * Every replica loads the connections into its ModelRegistry at start, after each change it
 * makes, and every SYNC_MS (so changes made on another replica arrive within that time).
 */
import type { ModelConnection, ModelConnectionInput, ModelConnectionPatch, ModelConnectionProbe } from "@embed-assistant/protocol";
import type { Logger } from "pino";
import type { Sql } from "../db/pool.js";
import { FetchBlockedError, guardedFetch } from "../knowledge/safeFetch.js";
import { decrypt, encrypt } from "../lib/crypto.js";
import { newId } from "../lib/ids.js";
import { iso } from "../lib/time.js";
import { AnthropicChat } from "./anthropic.js";
import { OpenAICompatibleChat } from "./openaiCompatible.js";
import type { ModelRegistry, TenantDeployment } from "./registry.js";
import type { ChatModel } from "./types.js";

export const SYNC_MS = 15_000;
const ANTHROPIC_URL = "https://api.anthropic.com";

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
}

export const toModelConnection = (r: ModelConnectionRow): ModelConnection => ({
  id: r.id,
  name: r.name,
  provider: r.provider,
  baseUrl: r.base_url,
  model: r.model,
  hasApiKey: r.api_key_enc !== null,
  apiKeyHint: r.api_key_hint,
  aliases: r.aliases,
  vision: r.vision,
  contextTokens: r.context_tokens,
  enabled: r.enabled,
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
    INSERT INTO model_connections (id, tenant_id, name, provider, base_url, model, api_key_enc, api_key_hint, aliases, vision, context_tokens, enabled)
    VALUES (${newId("mdl")}, ${tenantId}, ${input.name}, ${input.provider}, ${input.baseUrl}, ${input.model},
      ${input.apiKey ? encrypt(d.key, input.apiKey) : null}, ${input.apiKey ? hint(input.apiKey) : null},
      ${[...new Set(input.aliases)]}, ${input.vision}, ${input.contextTokens}, ${input.enabled})
    RETURNING *`;
  return row!;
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
  if (!Object.keys(set).length) return getConnection(d.sql, tenantId, id);
  const [row] = await d.sql<ModelConnectionRow[]>`
    UPDATE model_connections SET ${d.sql(set)}, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${id} RETURNING *`;
  return row ?? null;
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
}

/** A problem with the details themselves, found before any call. */
export function targetProblem(t: Pick<ConnectionTarget, "provider" | "baseUrl" | "apiKey">): string | null {
  if (t.provider === "openai-compatible" && !t.baseUrl) return "an OpenAI-compatible model needs the server's base URL (for example https://api.openai.com/v1 or http://localhost:11434/v1)";
  if (t.provider === "anthropic" && !t.apiKey) return "a Claude model needs an Anthropic API key";
  return null;
}

export function buildChatModel(t: ConnectionTarget, allowPrivate: boolean, firstTokenTimeoutMs?: number): ChatModel {
  const fetch = guardedFetch(allowPrivate);
  if (t.provider === "anthropic") {
    return new AnthropicChat({ id: t.id, model: t.model, apiKey: t.apiKey ?? undefined, baseUrl: t.baseUrl ?? undefined, fetch, firstTokenTimeoutMs });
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
    fetch,
  });
}

/** Explain a failed call in words an admin can act on. */
export function describeConnectionError(err: unknown, allowPrivate: boolean): string {
  const blocked = (e: unknown): boolean => e instanceof FetchBlockedError || (e instanceof Error && (blocked(e.cause) || /blocked address/.test(e.message)));
  if (blocked(err) && !allowPrivate) {
    return "This address is on a private network, which the server does not call by default. To use a model server on your own network, set OUTBOUND_ALLOW_PRIVATE_NETWORKS=true on the server, or configure it with OLLAMA_BASE_URL or models.json.";
  }
  const msg = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : "";
  return `${msg}${cause && !msg.includes(cause.slice(2)) ? cause : ""}`.slice(0, 500);
}

/** Send a one-line prompt and report the reply, the time taken and any error. */
export async function testConnection(t: ConnectionTarget, allowPrivate: boolean): Promise<{ ok: boolean; reply: string; error: string | null; durationMs: number }> {
  const started = Date.now();
  const problem = targetProblem(t);
  if (problem) return { ok: false, reply: "", error: problem, durationMs: 0 };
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
    return { ok: true, reply: reply.trim().slice(0, 200), error: null, durationMs: Date.now() - started };
  } catch (err) {
    return { ok: false, reply: "", error: describeConnectionError(err, allowPrivate), durationMs: Date.now() - started };
  }
}

/** Model names the server offers (`GET /models`), for picking one; sorted. */
export async function listProviderModels(t: Omit<ConnectionTarget, "id" | "model">, allowPrivate: boolean): Promise<string[]> {
  const problem = targetProblem(t);
  if (problem) throw new Error(problem);
  const base = (t.baseUrl ?? (t.provider === "anthropic" ? ANTHROPIC_URL : "")).replace(/\/$/, "");
  const url = t.provider === "anthropic" ? `${base}/v1/models?limit=1000` : `${base}/models`;
  const headers: Record<string, string> =
    t.provider === "anthropic"
      ? { "x-api-key": t.apiKey ?? "", "anthropic-version": "2023-06-01" }
      : t.apiKey
        ? { authorization: `Bearer ${t.apiKey}` }
        : {};
  const res = await guardedFetch(allowPrivate)(url, { headers, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${url} answered ${res.status}: ${text.slice(0, 200)}`);
  let body: { data?: { id?: unknown }[]; models?: { name?: unknown; model?: unknown }[] };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new Error(`${url} did not answer with JSON; check the base URL`);
  }
  // OpenAI and Anthropic: { data: [{ id }] }; Ollama's native /api/tags: { models: [{ name }] }.
  const names = [...(body.data ?? []).map((m) => m.id), ...(body.models ?? []).map((m) => m.name ?? m.model)];
  return [...new Set(names.filter((n): n is string => typeof n === "string" && n.length > 0))].sort();
}

/** The connection's details for a probe: the typed key, or the saved one when the key was left out. */
export async function probeTarget(d: ConnectionDeps, tenantId: string, p: ModelConnectionProbe): Promise<Omit<ConnectionTarget, "model"> & { model: string }> {
  let apiKey = p.apiKey ?? null;
  if (p.apiKey === undefined && p.connectionId) {
    const row = await getConnection(d.sql, tenantId, p.connectionId);
    if (row?.api_key_enc) apiKey = decrypt(d.key, row.api_key_enc);
  }
  return { id: "test", provider: p.provider, baseUrl: p.baseUrl, model: p.model ?? "", apiKey };
}

/** Keeps every tenant's connections loaded in the registry. */
export class ConnectionSync {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  /** id -> updated_at of the deployments built last time, to rebuild only what changed. */
  private built = new Map<string, { stamp: number; model: ChatModel }>();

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
    const built = new Map<string, { stamp: number; model: ChatModel }>();
    for (const r of rows) {
      const stamp = r.updated_at.getTime();
      let entry = this.built.get(r.id);
      if (!entry || entry.stamp !== stamp) {
        let apiKey: string | null = null;
        try {
          apiKey = r.api_key_enc ? decrypt(this.d.key, r.api_key_enc) : null;
        } catch (err) {
          this.log.warn({ err, connection: r.id }, "model connection key cannot be decrypted; skipped");
          continue;
        }
        if (r.provider === "anthropic" && !apiKey) continue;
        entry = {
          stamp,
          model: buildChatModel(
            { id: r.id, provider: r.provider, baseUrl: r.base_url, model: r.model, apiKey, vision: r.vision, contextTokens: r.context_tokens },
            this.d.allowPrivate,
            this.d.firstTokenTimeoutMs,
          ),
        };
      }
      built.set(r.id, entry);
      const list = byTenant.get(r.tenant_id) ?? [];
      list.push({ model: entry.model, aliases: r.aliases });
      byTenant.set(r.tenant_id, list);
    }
    for (const t of this.models.tenantsWithDeployments()) if (!byTenant.has(t)) this.models.setTenantDeployments(t, []);
    for (const [t, list] of byTenant) this.models.setTenantDeployments(t, list);
    this.built = built;
  }
}
