/**
 * Checks of what an assistant and a widget refer to, read with the handle they are given: in a transaction, they see
 * the rows it wrote before them (the import of a configuration creates the sources an assistant lists, then the
 * assistant, in one transaction).
 */
import type { Sql } from "../db/pool.js";
import { getAssistant } from "../db/store.js";
import { badRequest } from "../lib/errors.js";
import type { ModelRegistry } from "../models/registry.js";
import { templateById } from "../templates/assistants.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

/** What an assistant's input refers to. */
export interface AssistantRefs {
  modelAlias?: string;
  sourceIds?: string[];
  actionIds?: string[];
  mcpServerIds?: string[];
  playbookIds?: string[];
  templateId?: string | null;
  suggestionSources?: { feedSourceId: string | null };
}

/** Refuses (400) a template, feed, playbook, MCP server, action, model alias or knowledge source the tenant does not have. */
export async function validateAssistantRefs(sql: Tx, models: ModelRegistry, tenantId: string, input: AssistantRefs): Promise<void> {
  if (input.templateId && !templateById(input.templateId)) throw badRequest(`unknown template "${input.templateId}"`, { templateId: input.templateId });
  const feedId = input.suggestionSources?.feedSourceId;
  if (feedId) {
    const [feed] = await sql<{ type: string }[]>`SELECT type FROM knowledge_sources WHERE tenant_id = ${tenantId} AND id = ${feedId}`;
    // On the field, so the console marks it (a feed deleted while the form was open): pick another or None.
    if (!feed) throw badRequest("unknown suggestions source", [{ path: "suggestionSources.feedSourceId", message: "no such suggestions source", code: "custom", reason: "unknown_feed", missing: [feedId] }]);
    if (feed.type !== "suggestions") throw badRequest("suggestionSources.feedSourceId must be a source of type suggestions", { reason: "not_a_feed" });
  }
  if (input.playbookIds?.length) {
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM playbooks WHERE tenant_id = ${tenantId} AND id = ANY(${input.playbookIds})`;
    const found = new Set(rows.map((r) => r.id));
    const missing = input.playbookIds.filter((id) => !found.has(id));
    if (missing.length) throw badRequest("unknown playbooks", { missing });
  }
  if (input.mcpServerIds?.length) {
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM mcp_servers WHERE tenant_id = ${tenantId} AND id = ANY(${input.mcpServerIds})`;
    const found = new Set(rows.map((r) => r.id));
    const missing = input.mcpServerIds.filter((id) => !found.has(id));
    if (missing.length) throw badRequest("unknown MCP servers", { missing });
  }
  if (input.actionIds?.length) {
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM actions WHERE tenant_id = ${tenantId} AND id = ANY(${input.actionIds})`;
    const found = new Set(rows.map((r) => r.id));
    const missing = input.actionIds.filter((id) => !found.has(id));
    if (missing.length) throw badRequest("unknown actions", { missing });
  }
  const tenantModels = models.forTenant(tenantId);
  if (input.modelAlias !== undefined && !tenantModels.hasAlias(input.modelAlias)) {
    throw badRequest(`unknown model alias "${input.modelAlias}"`, { aliases: tenantModels.describe().map((m) => m.alias) });
  }
  if (input.sourceIds?.length) {
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM knowledge_sources WHERE tenant_id = ${tenantId} AND id = ANY(${input.sourceIds})`;
    const found = new Set(rows.map((r) => r.id));
    const missing = input.sourceIds.filter((id) => !found.has(id));
    if (missing.length) throw badRequest("unknown knowledge sources", { missing });
    await refuseFeedsAsKnowledge(sql, tenantId, input.sourceIds);
  }
}

/** A suggestions source holds no knowledge: an assistant shows it through suggestionSources.feedSourceId. */
export async function refuseFeedsAsKnowledge(sql: Tx, tenantId: string, ids: string[]): Promise<void> {
  const feeds = await sql<{ id: string }[]>`SELECT id FROM knowledge_sources WHERE tenant_id = ${tenantId} AND id = ANY(${ids}) AND type = 'suggestions'`;
  if (feeds.length) throw badRequest("suggestions sources are not searched: link one through suggestionSources.feedSourceId", { reason: "feed_as_knowledge", feeds: feeds.map((f) => f.id) });
}

/** Refuses (400) a widget's assistant the tenant does not have. */
export async function assertWidgetAssistant(sql: Tx, tenantId: string, assistantId: string): Promise<void> {
  if (!(await getAssistant(sql, tenantId, assistantId))) throw badRequest("unknown assistantId");
}
