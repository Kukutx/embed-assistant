/** Queries of one console report in flight at once: reports share the pool with visitors' answers. */
export const REPORT_QUERY_WIDTH = 2;

/**
 * Run tasks at most `width` at a time, in order, and return their results in the same order.
 * postgres.js queries start only when awaited, so pass them as `() => sql\`...\``.
 */
export async function fewAtATime<T extends (() => PromiseLike<unknown>)[]>(
  width: number,
  tasks: [...T],
): Promise<{ [K in keyof T]: T[K] extends () => PromiseLike<infer R> ? R : never }> {
  const out: unknown[] = new Array(tasks.length);
  let next = 0;
  const lane = async () => {
    while (next < tasks.length) {
      const i = next++;
      out[i] = await tasks[i]!();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(width, tasks.length)) }, lane));
  return out as never;
}
