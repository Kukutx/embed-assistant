/**
 * Tokens of model calls made outside the runs that answer visitors (topic reports, reply drafts, quality tests,
 * previews, the MCP ask tool, a handoff summary without a run), added up per UTC hour, organisation and model in
 * model_usage, so the usage export counts every call. Runs keep their own tokens (runs/timings.ts).
 */
import type { Sql } from "../db/pool.js";
import type { Logger } from "../lib/log.js";
import type { ModelUsage } from "../models/registry.js";
import { inRun } from "../runs/timings.js";

export function usageMeter(sql: Sql, log: Pick<Logger, "warn">): (u: ModelUsage) => void {
  return (u) => {
    if (inRun() || !u.tenantId || u.inputTokens + u.outputTokens <= 0) return;
    // Not awaited: the call that used the tokens does not wait for the count.
    sql`
      INSERT INTO model_usage (tenant_id, hour, deployment_id, input_tokens, output_tokens)
      VALUES (${u.tenantId}, date_trunc('hour', now(), 'UTC'), ${u.deployment}, ${u.inputTokens}, ${u.outputTokens})
      ON CONFLICT (tenant_id, hour, deployment_id) DO UPDATE
        SET input_tokens = model_usage.input_tokens + EXCLUDED.input_tokens, output_tokens = model_usage.output_tokens + EXCLUDED.output_tokens`.catch(
      (err: unknown) => log.warn({ err, deployment: u.deployment }, "model usage outside a run not recorded"),
    );
  };
}
