/** Assistant version history: every saved configuration, with what changed and who changed it. */
import { AssistantConfig, type AssistantVersion, type HandoffConfig } from "@m-ai-a/protocol";
import type { Sql } from "../db/pool.js";
import { handoffOf, styleOf, type AssistantRow } from "../db/store.js";
import { iso } from "../lib/time.js";

interface VersionRow {
  version: number;
  config: Record<string, unknown>;
  created_by: string | null;
  note: string | null;
  created_at: Date;
}

const stable = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));

/** A saved config with today's defaults for fields that did not exist when it was saved. */
function normalized(c: Record<string, unknown>): Record<string, unknown> {
  const r = AssistantConfig.safeParse(withDefaults(c));
  return r.success ? r.data : c;
}

/** Parts of a grouped field listed on their own ("style.quotesMinRelevance"): they are not what the group is named for. */
const OWN_PARTS: Record<string, string[]> = { style: ["quotesMinRelevance", "address"] };

/**
 * Top-level fields whose values differ, and the parts of OWN_PARTS that differ, as "field.part"
 * (fields added by later releases do not count as changes).
 */
export function changedFields(before: Record<string, unknown> | null, after: Record<string, unknown>): string[] {
  if (!before) return [];
  const was = normalized(before);
  const now = normalized(after);
  const keys = [...new Set([...Object.keys(was), ...Object.keys(now)])];
  const out: string[] = [];
  for (const k of keys) {
    const own = OWN_PARTS[k] ?? [];
    const part = (v: unknown, p: string) => (v && typeof v === "object" ? (v as Record<string, unknown>)[p] : undefined);
    const rest = (v: unknown) => (v && typeof v === "object" && own.length ? Object.fromEntries(Object.entries(v).filter(([p]) => !own.includes(p))) : v);
    if (stable(rest(was[k])) !== stable(rest(now[k]))) out.push(k);
    for (const p of own) if (stable(part(was[k], p)) !== stable(part(now[k], p))) out.push(`${k}.${p}`);
  }
  return out.sort();
}

export async function listVersions(sql: Sql, tenantId: string, assistantId: string, limit = 100): Promise<AssistantVersion[]> {
  // One extra (older) row so the oldest listed version also reports its changes.
  const rows = await sql<VersionRow[]>`
    SELECT version, config, created_by, note, created_at FROM assistant_versions
    WHERE tenant_id = ${tenantId} AND assistant_id = ${assistantId} ORDER BY version DESC LIMIT ${limit + 1}`;
  return rows.slice(0, limit).map((r, i) => ({
    version: r.version,
    createdAt: iso(r.created_at),
    createdBy: r.created_by,
    note: r.note,
    changes: changedFields(rows[i + 1]?.config ?? null, r.config),
  }));
}

export async function getVersion(sql: Sql, tenantId: string, assistantId: string, version: number) {
  const [r] = await sql<VersionRow[]>`
    SELECT version, config, created_by, note, created_at FROM assistant_versions
    WHERE tenant_id = ${tenantId} AND assistant_id = ${assistantId} AND version = ${version}`;
  if (!r) return null;
  const [prev] = await sql<{ config: Record<string, unknown> }[]>`
    SELECT config FROM assistant_versions WHERE assistant_id = ${assistantId} AND version < ${version} ORDER BY version DESC LIMIT 1`;
  // Versions saved by older releases lack newer fields: fill them with defaults.
  const config = AssistantConfig.parse(withDefaults(r.config));
  return {
    version: r.version,
    createdAt: iso(r.created_at),
    createdBy: r.created_by,
    note: r.note,
    changes: changedFields(prev?.config ?? null, r.config),
    config,
  };
}

function withDefaults(c: Record<string, unknown>): Record<string, unknown> {
  const h = c.handoff as Record<string, unknown> | undefined;
  return {
    guardrails: {},
    memory: false,
    playbookIds: [],
    // Versions saved before 1.0.43: no texts per language, main texts in the widget's language.
    texts: {},
    mainLanguage: null,
    // Before 1.0.43: typed suggestions only.
    suggestionSources: { feedSourceId: null, verifiedAnswers: false },
    ...c,
    // Read like the live assistant: a time zone no longer accepted becomes null, the rest of the style applies.
    style: styleOf({ style: (c.style ?? null) as AssistantRow["style"] }),
    ...(h && typeof h === "object" ? { handoff: handoffOf(h as unknown as HandoffConfig) } : {}),
  };
}

/** An assistant row as it was at a saved version (for evaluating that version). */
export function rowAtVersion(current: AssistantRow, config: AssistantConfig, version: number): AssistantRow {
  return {
    ...current,
    name: config.name,
    instructions: config.instructions,
    model_alias: config.modelAlias,
    greeting: config.greeting,
    suggestions: config.suggestions,
    placeholder: config.placeholder,
    disclaimer: config.disclaimer,
    source_ids: config.sourceIds,
    grounded_only: config.groundedOnly,
    action_ids: config.actionIds,
    mcp_server_ids: config.mcpServerIds,
    handoff: config.handoff,
    follow_ups: config.followUps,
    query_rewrite: config.queryRewrite,
    agentic_search: config.agenticSearch,
    client_tools: config.clientTools,
    redact_pii: config.redactPii,
    guardrails: config.guardrails,
    memory: config.memory,
    playbook_ids: config.playbookIds,
    style: config.style,
    texts: config.texts,
    main_language: config.mainLanguage,
    suggestion_sources: config.suggestionSources,
    version,
  };
}
