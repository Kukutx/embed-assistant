/**
 * Work that runs after the answer has been sent (a lookup and an e-mail whose timing must not show in the
 * response). Errors are logged, never thrown. Tests wait for it with `backgroundIdle()`.
 */
import type { Logger } from "pino";

const running = new Set<Promise<void>>();

export function inBackground(log: Pick<Logger, "error">, what: string, fn: () => Promise<unknown>): void {
  const p: Promise<void> = new Promise<void>((resolve) => setImmediate(resolve))
    .then(fn)
    .then(
      () => undefined,
      (err: unknown) => log.error({ err, task: what }, "background task failed"),
    )
    .finally(() => running.delete(p));
  running.add(p);
}

/** Resolves once every background task started so far (and those they start) has ended. */
export async function backgroundIdle(): Promise<void> {
  while (running.size) await Promise.all([...running]);
}
