import { createHmac } from "node:crypto";
import { ErrorCode } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";
import { ApiError } from "./errors.js";

/**
 * Fixed-window counters in Postgres: correct across any number of server
 * instances without adding Redis. One UPSERT per check.
 *
 * Keys hold IP addresses and visitor ids, so only an HMAC of them is stored
 * (keyed from SECRET_KEY), behind a readable prefix such as `run:ip`.
 */
export class RateLimiter {
  constructor(
    private readonly sql: Sql,
    private readonly keySecret: Buffer,
  ) {}

  /** The stored form of a key: its first two parts, then an HMAC of the whole key. */
  storedKey(key: string): string {
    const label = key.split(":").slice(0, 2).join(":");
    return `${label}:${createHmac("sha256", this.keySecret).update(key).digest("base64url").slice(0, 32)}`;
  }

  private windowOf(windowSeconds: number, now: number): Date {
    return new Date(Math.floor(now / (windowSeconds * 1000)) * windowSeconds * 1000);
  }

  private limited(windowStart: Date, windowSeconds: number, now: number, limit: number, message = "too many requests, slow down"): ApiError {
    const retryAfter = Math.ceil((windowStart.getTime() + windowSeconds * 1000 - now) / 1000);
    return new ApiError(ErrorCode.RateLimited, message, { limit, windowSeconds }, retryAfter);
  }

  async hit(key: string, limit: number, windowSeconds: number): Promise<void> {
    const now = Date.now();
    const windowStart = this.windowOf(windowSeconds, now);
    const rows = await this.sql<{ count: number }[]>`
      INSERT INTO rate_limits (key, window_start, count) VALUES (${this.storedKey(key)}, ${windowStart}, 1)
      ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1
      RETURNING count`;
    const count = rows[0]?.count ?? 1;
    if (count > limit) throw this.limited(windowStart, windowSeconds, now, limit);
  }

  /** Add `amount` (e.g. bytes) to a window's total unless that would pass `limit`; then 429. */
  async consume(key: string, amount: number, limit: number, windowSeconds: number, message?: string): Promise<void> {
    const now = Date.now();
    const windowStart = this.windowOf(windowSeconds, now);
    if (amount > limit) throw this.limited(windowStart, windowSeconds, now, limit, message);
    const rows = await this.sql<{ count: number }[]>`
      INSERT INTO rate_limits (key, window_start, count) VALUES (${this.storedKey(key)}, ${windowStart}, ${amount})
      ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + EXCLUDED.count
        WHERE rate_limits.count + EXCLUDED.count <= ${limit}
      RETURNING count`;
    if (!rows.length) throw this.limited(windowStart, windowSeconds, now, limit, message);
  }

  /** Delete expired windows; called periodically. */
  async sweep(): Promise<void> {
    await this.sql`DELETE FROM rate_limits WHERE window_start < now() - interval '2 days'`;
  }
}

/** Tokens used today (UTC) by a widget's runs. */
export async function tokensUsedToday(sql: Sql, tenantId: string, widgetId: string): Promise<number> {
  const rows = await sql<{ total: string | null }[]>`
    SELECT sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)) AS total
    FROM runs
    WHERE tenant_id = ${tenantId} AND widget_id = ${widgetId}
      AND created_at >= date_trunc('day', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc'`;
  return Number(rows[0]?.total ?? 0);
}

/**
 * The widget's daily token budget and what it used today, when it is used up (else null): its own budget, else the
 * tenant's, else `defaultBudget`; 0 or none = no limit. Reads only, so the public config can ask too.
 */
export async function budgetUsedUp(
  sql: Sql,
  defaultBudget: number | null | undefined,
  w: { tenantId: string; widgetId: string; budget: number | null },
): Promise<{ used: number; budget: number } | null> {
  let budget = w.budget;
  if (budget === null) {
    const t = await sql<{ daily_token_budget: number | null }[]>`SELECT daily_token_budget FROM tenants WHERE id = ${w.tenantId}`;
    budget = t[0]?.daily_token_budget ?? defaultBudget ?? null;
  }
  if (!budget) return null;
  const used = await tokensUsedToday(sql, w.tenantId, w.widgetId);
  return used < budget ? null : { used, budget };
}
