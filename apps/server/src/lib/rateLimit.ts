import { createHmac } from "node:crypto";
import type { TransactionSql } from "postgres";
import { ErrorCode } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";
import { ApiError } from "./errors.js";

/**
 * Counters in Postgres: correct across any number of server instances without
 * adding Redis. One statement per check, and one more to refuse.
 *
 * Rates (`hit`) slide: a request counts against the last `windowSeconds`, as
 * this window's count plus the previous window's weighted by the share of it
 * still inside that span (the sliding-window counter Cloudflare and others
 * use). So a burst at :59 and one at :01 count together, and a client that was
 * refused gets room back gradually instead of at the next clock hour. A refused
 * request is not counted. Totals (`consume`, e.g. bytes per UTC day) count per
 * calendar window.
 *
 * Keys hold IP addresses and visitor ids, so only an HMAC of them is stored
 * (keyed from SECRET_KEY), behind a readable prefix such as `run:ip`.
 */
export class RateLimiter {
  constructor(
    private readonly sql: Sql,
    private readonly keySecret: Buffer,
    /** The clock, in milliseconds (tests move it). */
    private readonly clock: () => number = Date.now,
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

  /**
   * Count one request unless the last `windowSeconds` already hold `limit`; then 429 with the
   * seconds until there is room again. Given a transaction (`tx`), the request counts only if it
   * commits: the caller can refuse it later for another reason without using up the allowance.
   */
  async hit(key: string, limit: number, windowSeconds: number, tx: Sql | TransactionSql<{}> = this.sql): Promise<void> {
    const now = this.clock();
    const span = windowSeconds * 1000;
    const start = this.windowOf(windowSeconds, now);
    const previous = new Date(start.getTime() - span);
    // The share of the previous window still inside the last `windowSeconds`.
    const weight = 1 - (now - start.getTime()) / span;
    const stored = this.storedKey(key);
    const counted = await tx<{ count: number }[]>`
      WITH p AS (SELECT coalesce((SELECT count FROM rate_limits WHERE key = ${stored} AND window_start = ${previous}), 0) * ${weight}::float8 AS n)
      INSERT INTO rate_limits (key, window_start, count)
      SELECT ${stored}, ${start}, 1 FROM p WHERE p.n + 1 <= ${limit}
      ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1
        WHERE (SELECT n FROM p) + rate_limits.count + 1 <= ${limit}
      RETURNING count`;
    if (counted.length) return;
    // Refused. The counts as they are now, for Retry-After: the statement above may have waited for
    // another request's count to commit, and its own reading of them was taken before.
    const rows = await tx<{ window_start: Date; count: number }[]>`
      SELECT window_start, count FROM rate_limits WHERE key = ${stored} AND window_start IN (${previous}, ${start})`;
    const countOf = (at: Date) => rows.find((r) => r.window_start.getTime() === at.getTime())?.count ?? 0;
    const retryAfter = this.slideAfter(countOf(previous), countOf(start), limit, start.getTime(), span, now);
    throw new ApiError(ErrorCode.RateLimited, "too many requests, slow down", { limit, windowSeconds }, retryAfter);
  }

  /**
   * Seconds until one more request fits, if none comes meanwhile: while this window's count leaves
   * room, until enough of the previous window has slid out; else into the next window, until
   * enough of this one has.
   */
  private slideAfter(previous: number, current: number, limit: number, start: number, span: number, now: number): number {
    const room = limit - 1 - current;
    const at =
      room >= 0
        ? previous > room
          ? start + span * (1 - room / previous)
          : now // not reached (a refusal leaves no room, and counts only grow); a fallback that also avoids dividing by 0
        : start + span + span * (1 - (limit - 1) / current);
    return Math.max(1, Math.ceil((Math.round(at) - now) / 1000));
  }

  /** Add `amount` (e.g. bytes) to a calendar window's total unless that would pass `limit`; then 429. */
  async consume(key: string, amount: number, limit: number, windowSeconds: number, message?: string): Promise<void> {
    const now = this.clock();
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
