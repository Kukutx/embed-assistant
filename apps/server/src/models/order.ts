// Saved model orders: per tenant and alias, which deployments to try first and which to leave out.
import type { ModelOrder, ModelOrderInput } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";
import { iso } from "../lib/time.js";

interface ModelOrderRow {
  alias: string;
  deployment_ids: string[];
  unused_ids: string[];
  updated_at: Date;
}

const toModelOrder = (r: ModelOrderRow): ModelOrder => ({ alias: r.alias, order: r.deployment_ids, unused: r.unused_ids, updatedAt: iso(r.updated_at) });

export async function listModelOrders(sql: Sql, tenantId: string): Promise<ModelOrder[]> {
  const rows = await sql<ModelOrderRow[]>`
    SELECT alias, deployment_ids, unused_ids, updated_at FROM model_orders WHERE tenant_id = ${tenantId} ORDER BY alias`;
  return rows.map(toModelOrder);
}

export async function saveModelOrder(sql: Sql, tenantId: string, alias: string, input: ModelOrderInput): Promise<ModelOrder> {
  const order = [...new Set(input.order)];
  const unused = [...new Set(input.unused)];
  const [row] = await sql<ModelOrderRow[]>`
    INSERT INTO model_orders (tenant_id, alias, deployment_ids, unused_ids)
    VALUES (${tenantId}, ${alias}, ${order}, ${unused})
    ON CONFLICT (tenant_id, alias) DO UPDATE SET deployment_ids = EXCLUDED.deployment_ids, unused_ids = EXCLUDED.unused_ids, updated_at = now()
    RETURNING alias, deployment_ids, unused_ids, updated_at`;
  return toModelOrder(row!);
}

/** False when the alias had no saved order. */
export async function deleteModelOrder(sql: Sql, tenantId: string, alias: string): Promise<boolean> {
  const rows = await sql`DELETE FROM model_orders WHERE tenant_id = ${tenantId} AND alias = ${alias} RETURNING alias`;
  return rows.length > 0;
}
