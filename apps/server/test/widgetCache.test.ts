/** The per-process widget cache: a read that began before an invalidation (a pause, an edit) is not kept. */
import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ reads: [] as { id: string; done: (row: unknown) => void }[] }));
vi.mock("../src/db/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/db/store.js")>()),
  getWidgetById: (_sql: unknown, id: string) => new Promise((done) => db.reads.push({ id, done })),
}));

import type { Sql } from "../src/db/pool.js";
import type { WidgetRow } from "../src/db/store.js";
import { WidgetCache } from "../src/http/middleware.js";

const row = (paused: boolean) => ({ id: "wgt_1", paused_at: paused ? new Date() : null }) as unknown as WidgetRow;

describe("WidgetCache", () => {
  it("keeps a read for its time to live", async () => {
    db.reads.length = 0;
    const cache = new WidgetCache({} as Sql, 60_000);
    const first = cache.get("wgt_1");
    db.reads[0]!.done(row(false));
    expect((await first)?.paused_at).toBeNull();
    expect((await cache.get("wgt_1"))?.paused_at).toBeNull();
    expect(db.reads).toHaveLength(1);
  });

  it("does not keep a read still pending when the widget was invalidated: the next request reads it again", async () => {
    db.reads.length = 0;
    const cache = new WidgetCache({} as Sql, 60_000);
    // Read before the pause was saved, answered after it was.
    const before = cache.get("wgt_1");
    cache.invalidate("wgt_1");
    db.reads[0]!.done(row(false));
    expect((await before)?.paused_at).toBeNull();
    const after = cache.get("wgt_1");
    expect(db.reads).toHaveLength(2);
    db.reads[1]!.done(row(true));
    expect((await after)?.paused_at).toBeInstanceOf(Date);
    // That one is kept.
    expect((await cache.get("wgt_1"))?.paused_at).toBeInstanceOf(Date);
    expect(db.reads).toHaveLength(2);
  });
});
