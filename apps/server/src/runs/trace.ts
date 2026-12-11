/** Run traces: what happened while each answer of a conversation was produced (for the console's inspector). */
import type { GuardrailKind, RunTrace } from "@m-ai-a/protocol";
import type { Sql } from "../db/pool.js";
import { deploymentKind } from "../insights/capacity.js";
import { iso } from "../lib/time.js";
import type { ModelRegistry } from "../models/registry.js";
import { serviceName } from "../models/region.js";
import type { RunTimings } from "./timings.js";

/** A trace with its timings typed as the runner records them. */
export type RunTraceWithTimings = RunTrace & { timings: RunTimings | null };

type TraceModel = NonNullable<RunTrace["model"]>;

/** What names the traces' models: the tenant's view of the registry, and OUTBOUND_ALLOW_PRIVATE_NETWORKS. */
export interface TraceModels {
  models: ModelRegistry;
  allowPrivate: boolean;
}

interface RunRow {
  id: string;
  status: RunTrace["status"];
  user_message_id: string;
  assistant_message_id: string | null;
  model_alias: string;
  deployment_id: string | null;
  assistant_version: number;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  first_token_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  retrieval_query: string | null;
  guardrail: string | null;
  guardrail_detail: string | null;
  error_code: string | null;
  error_message: string | null;
  /** Set once the run's text deltas were deleted (see compactRunEvents). */
  delta_count?: number | null;
  timings?: RunTimings | null;
}

interface EventRow {
  run_id: string;
  seq: number;
  type: string;
  data: Record<string, unknown>;
  created_at: Date;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

const words = (s: string | null): string[] => s?.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
/** A name made only of words of the others ("Anthropic (Claude)" for claude-haiku-5-5 on Anthropic) says nothing more. */
const repeats = (name: string, ...others: (string | null)[]): boolean => {
  const said = new Set(others.flatMap(words));
  return words(name).every((w) => said.has(w));
};

/**
 * Deployments in words, by id, as they are now: the tenant's console connections (disabled ones too), then the server's
 * own deployments (never another tenant's connection); one neither knows is `other`, named by its id.
 */
export async function modelsInWords(sql: Sql, tenantId: string, ids: string[], d: TraceModels): Promise<Map<string, TraceModel>> {
  const out = new Map<string, TraceModel>();
  if (!ids.length) return out;
  // All of the tenant's connections, disabled ones too (an answer may come from one turned off since), to see which are alike.
  const rows = await sql<{ id: string; name: string; provider: string; base_url: string | null; model: string }[]>`
    SELECT id, name, provider, base_url, model FROM model_connections WHERE tenant_id = ${tenantId}`;
  const connections = new Map(rows.map((r) => [r.id, r]));
  // The same model on the same service, or on none known (two servers of the team's own look alike too).
  const sameAs = (r: { provider: string; base_url: string | null; model: string }) => `${serviceName({ provider: r.provider, baseUrl: r.base_url }) ?? ""}\n${r.model.toLowerCase()}`;
  const alike = new Map<string, number>();
  for (const r of rows) alike.set(sameAs(r), (alike.get(sameAs(r)) ?? 0) + 1);
  for (const id of ids) {
    const c = connections.get(id);
    const target = c ? { provider: c.provider, baseUrl: c.base_url, model: c.model } : d.models.serverDeployment(id);
    const kind = target ? deploymentKind(id, c, d.models, d.allowPrivate) : id === "extractive" ? "extractive" : "other";
    if (kind === "extractive") out.set(id, { name: "extractive", provider: null, connection: null, kind });
    else if (!target) out.set(id, { name: id, provider: null, connection: null, kind: "other" });
    else {
      const service = serviceName(target);
      const provider = service && service.toLowerCase() !== target.model.toLowerCase() ? service : null;
      // Its name, where it says more than the model and the service, or where another connection has both (two keys,
      // one the other's failover): there the names are what tells them apart.
      const connection = c && (alike.get(sameAs(c))! > 1 || !repeats(c.name, service, target.model)) ? c.name : null;
      out.set(id, { name: target.model, provider, connection, kind });
    }
  }
  return out;
}

/** Runs of a conversation, oldest first, each with its events folded into a trace; with `names`, its model in words. */
export async function conversationTraces(sql: Sql, tenantId: string, conversationId: string, names?: TraceModels, limit = 100): Promise<RunTraceWithTimings[]> {
  const runs = await sql<RunRow[]>`
    SELECT id, status, user_message_id, assistant_message_id, model_alias, deployment_id, assistant_version,
           created_at, started_at, finished_at, first_token_ms, input_tokens, output_tokens, retrieval_query,
           guardrail, guardrail_detail, error_code, error_message, delta_count, timings
    FROM runs WHERE tenant_id = ${tenantId} AND conversation_id = ${conversationId}
    ORDER BY created_at DESC LIMIT ${limit}`;
  if (!runs.length) return [];
  runs.reverse();
  const events = await sql<EventRow[]>`
    SELECT run_id, seq, type, CASE WHEN type = 'message.delta' THEN '{}'::jsonb ELSE data END AS data, created_at FROM run_events
    WHERE run_id = ANY(${runs.map((r) => r.id)}) ORDER BY run_id, seq`;
  const byRun = new Map<string, EventRow[]>();
  for (const e of events) {
    const list = byRun.get(e.run_id);
    if (list) list.push(e);
    else byRun.set(e.run_id, [e]);
  }
  const ids = [...new Set(runs.flatMap((r) => (r.deployment_id ? [r.deployment_id] : [])))];
  const models = names ? await modelsInWords(sql, tenantId, ids, names) : null;
  return runs.map((r) => toTrace(r, byRun.get(r.id) ?? [], models ? (r.deployment_id ? (models.get(r.deployment_id) ?? null) : null) : undefined));
}

/** `model`: the deployment in words (modelsInWords), or undefined to leave it out. */
export function toTrace(r: RunRow, events: EventRow[], model?: TraceModel | null): RunTraceWithTimings {
  const start = (r.started_at ?? r.created_at).getTime();
  const at = (d: Date) => Math.max(0, d.getTime() - start);
  let deltaCount = 0;
  let sources: RunTrace["sources"] = [];
  let handoff = false;
  /** The run offered the visitor a person (1.0.47): the card, not an answer. */
  let proposed = false;
  const timeline: RunTrace["timeline"] = [];
  const tools = new Map<string, RunTrace["tools"][number]>();
  for (const e of events) {
    if (e.type === "message.delta") {
      deltaCount++;
      continue;
    }
    timeline.push({ seq: e.seq, type: e.type, atMs: at(e.created_at) });
    const callId = str(e.data.callId);
    switch (e.type) {
      case "retrieval.completed":
        // Extra searches replace the set given to the model: keep the last one.
        if (Array.isArray(e.data.sources)) sources = e.data.sources as RunTrace["sources"];
        break;
      case "handoff.requested":
        handoff = true;
        break;
      case "handoff.proposed":
        proposed = true;
        break;
      case "tool.started":
      case "tool.input_required":
        if (callId) {
          tools.set(callId, {
            callId,
            name: str(e.data.name) ?? "",
            title: str(e.data.title),
            kind: e.type === "tool.started" ? "server" : e.data.kind === "client" ? "client" : "confirmation",
            startedMs: at(e.created_at),
            durationMs: null,
            isError: null,
          });
        }
        break;
      case "tool.completed": {
        const t = callId ? tools.get(callId) : undefined;
        if (t) {
          t.durationMs = Math.max(0, at(e.created_at) - t.startedMs);
          t.isError = e.data.isError === true;
        }
        break;
      }
    }
  }
  return {
    runId: r.id,
    status: r.status,
    questionMessageId: r.user_message_id,
    answerMessageId: r.assistant_message_id,
    modelAlias: r.model_alias,
    deploymentId: r.deployment_id,
    ...(model !== undefined ? { model } : {}),
    assistantVersion: r.assistant_version,
    createdAt: iso(r.created_at),
    durationMs: r.finished_at ? Math.max(0, r.finished_at.getTime() - start) : null,
    firstTokenMs: r.first_token_ms,
    usage: { inputTokens: r.input_tokens ?? 0, outputTokens: r.output_tokens ?? 0 },
    retrievalQuery: r.retrieval_query,
    sources,
    tools: [...tools.values()],
    handoff,
    ...(proposed ? { handoffProposed: true } : {}),
    guardrail: r.guardrail ? { kind: r.guardrail as GuardrailKind, detail: r.guardrail_detail } : null,
    error: r.error_code ? { code: r.error_code, message: r.error_message } : null,
    timeline,
    deltaCount: r.delta_count ?? deltaCount,
    timings: r.timings ?? null,
  };
}
