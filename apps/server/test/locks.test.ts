/**
 * Locking against Postgres: maintenance tasks with a pool of one connection, a source change
 * racing a secret rotation, and document writes that use the source's current access tags.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant, updateSource } from "../src/db/store.js";
import { upsertDocument } from "../src/knowledge/ingest.js";
import { createLogger } from "../src/lib/log.js";
import { scheduleDigests } from "../src/insights/topics.js";
import { withMaintenanceLock } from "../src/lib/maintenance.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger(process.env.TEST_LOG ?? "silent");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, sleep(ms).then(() => "timed out" as const)]);

describe.skipIf(!DB)("locks (postgres)", () => {
  let sql: Sql;
  let tenantId: string;

  beforeAll(async () => {
    sql = createSql(DB!, 5);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    tenantId = await createTenant(sql, "Comune");
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("runs a maintenance task that queries the pool when the pool has one connection", async () => {
    const one = createSql(DB!, 1);
    try {
      const task = async () => (await one<{ n: number }[]>`SELECT 1 AS n`)[0]!.n;
      expect(await within(withMaintenanceLock(one, "pool-of-one", task), 5000)).toBe(1);
      // Still one instance at a time.
      const slow = async () => {
        await sleep(300);
        return task();
      };
      const both = await within(Promise.all([withMaintenanceLock(one, "pool-of-one", slow), withMaintenanceLock(one, "pool-of-one", slow)]), 5000);
      expect(both).not.toBe("timed out");
      expect((both as (number | null)[]).filter((x) => x === null)).toHaveLength(1);
    } finally {
      await one.end({ timeout: 1 });
    }
  });

  it("leaves a periodic task to an instance before 1.0.45 that holds its old lock (alias until 1.0.48)", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let taken!: () => void;
    const ready = new Promise<void>((r) => (taken = r));
    const old = sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended('embed-assistant:old-lock', 0)), pg_advisory_xact_lock(hashtextextended('embed-assistant:digests', 0))`; // alias until 1.0.48
      taken();
      await held;
    });
    await ready;
    try {
      expect(await withMaintenanceLock(sql, "old-lock", async () => 1)).toBeNull();
      expect(await scheduleDigests(sql)).toBe(0);
    } finally {
      release();
      await old;
    }
    expect(await withMaintenanceLock(sql, "old-lock", async () => 1)).toBe(1);
  });

  it("keeps headers re-encrypted by a rotation that ran during a source change", async () => {
    const src = await createSource(sql, tenantId, { name: "API", type: "api", url: "https://api.example/items", access: ["public"], maxPages: 10, secretHeadersEnc: "old" });
    // The rotation holds the row (as ops/rotateSecrets.ts does) while the change starts.
    const rotation = sql.begin(async (tx) => {
      await tx`SELECT id FROM knowledge_sources WHERE id = ${src.id} FOR UPDATE`;
      await tx`UPDATE knowledge_sources SET secret_headers_enc = 'new' WHERE id = ${src.id}`;
      await sleep(400);
    });
    await sleep(100);
    const [, updated] = await Promise.all([rotation, updateSource(sql, tenantId, src.id, { name: "API renamed" })]);
    expect(updated?.name).toBe("API renamed");
    const [row] = await sql<{ secret_headers_enc: string }[]>`SELECT secret_headers_enc FROM knowledge_sources WHERE id = ${src.id}`;
    expect(row!.secret_headers_enc).toBe("new");
  });

  it("writes chunks with the source's current access, not the caller's copy", async () => {
    const src = await createSource(sql, tenantId, { name: "Interno", type: "manual", url: null, access: ["staff"], maxPages: 10 });
    // A sync that read the source before its access changed from public to staff.
    const stale = { id: src.id, tenant_id: tenantId, access: ["public"] };
    await upsertDocument({ sql, log, embeddings: null, allowPrivate: true }, stale, { externalId: "a", title: "Turni", url: null, content: "I turni del personale di febbraio." });
    const rows = await sql<{ access: string[] }[]>`SELECT access FROM chunks WHERE source_id = ${src.id}`;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.access).toEqual(["staff"]);
  });
});
