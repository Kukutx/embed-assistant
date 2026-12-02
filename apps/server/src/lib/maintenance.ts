import type { Sql } from "../db/pool.js";

/**
 * Run a periodic task on one instance at a time. The instance that takes the task's advisory
 * lock runs it; the others skip this round. The lock is held by its own transaction while the
 * task runs on the pool, so batched work still commits as it goes, and it is released when the
 * task ends or the process dies (it also works behind PgBouncer in transaction mode).
 * Returns the task's result, or null when another instance is running it.
 */
export async function withMaintenanceLock<T>(sql: Sql, task: string, fn: () => Promise<T>): Promise<T | null> {
  const result = await sql.begin(async (tx) => {
    const [lock] = await tx<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${`embed-assistant:${task}`}, 0)) AS ok`;
    if (!lock?.ok) return { ran: false as const };
    return { ran: true as const, value: await fn() };
  });
  return result.ran ? (result.value as T) : null;
}
