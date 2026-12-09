import postgres from "postgres";
import type { Sql } from "../db/pool.js";

/** The lock names of instances before 1.0.45, taken as well during a rolling update. */
const OLD_LOCK_PREFIX = "embed-assistant:"; // alias until 1.0.48

/**
 * Run a periodic task on one instance at a time. The instance that takes the task's advisory
 * lock runs it; the others skip this round. The lock is held by a transaction on a connection of
 * its own, outside the pool, while the task runs on the pool: batched work still commits as it
 * goes, a pool of one connection keeps working, and the lock is released when the task ends or the
 * process dies.
 * Returns the task's result, or null when another instance is running it.
 */
export async function withMaintenanceLock<T>(sql: Sql, task: string, fn: () => Promise<T>): Promise<T | null> {
  const lock = lockConnection(sql);
  try {
    const result = await lock.begin(async (tx) => {
      // Instances before 1.0.45 lock the old name: both are taken during a rolling update (until 1.0.48).
      const [row] = await tx<{ ok: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${`m-ai-a:${task}`}, 0))
          AND pg_try_advisory_xact_lock(hashtextextended(${OLD_LOCK_PREFIX + task}, 0)) AS ok`;
      if (!row?.ok) return { ran: false as const };
      return { ran: true as const, value: await fn() };
    });
    return result.ran ? (result.value as T) : null;
  } finally {
    await lock.end({ timeout: 5 }).catch(() => {});
  }
}

/** One connection with the pool's settings, closed after the task (the driver opens its LISTEN connection the same way). */
function lockConnection(sql: Sql): Sql {
  const options = { ...sql.options, max: 1, scheduler: false, idle_timeout: null, max_lifetime: null, fetch_types: false, no_subscribe: true };
  return postgres(options as unknown as postgres.Options<{}>);
}
