/**
 * Migration 044 (1.0.43): a database that ran 043 as first written, without `knowledge_sources.failing_since`, gets the
 * column and its sources' status can be set again; one whose 043 added the column already (a build of this version)
 * runs 044 without changing anything. Needs TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
 */
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.js";
import { createSource, createTenant, getSource, setSourceStatus } from "../src/db/store.js";

const DB = process.env.TEST_DATABASE_URL;
const ADDED = "044_source_failing_since.sql";
const SUGGESTIONS = "043_suggestion_sources.sql";

describe.skipIf(!DB)("migration 044: when a source's reads started failing, on databases that ran 043 (postgres)", () => {
  let sql: Sql;
  const dirs: string[] = [];
  /** A folder with the migrations before 044; `extra` is added to 043, as a build that added the column there did. */
  const before044 = (extra = "") => {
    const dir = mkdtempSync(join(tmpdir(), "ea-migrations-"));
    dirs.push(dir);
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f < ADDED)) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    if (extra) writeFileSync(join(dir, SUGGESTIONS), `${readFileSync(join(MIGRATIONS_DIR, SUGGESTIONS), "utf8")}\n${extra}`);
    return dir;
  };
  const fresh = () => sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  const hasColumn = async () => (await sql`SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'knowledge_sources' AND column_name = 'failing_since'`).length === 1;
  const feed = async (tenantId: string) => (await createSource(sql, tenantId, { name: "Feed", type: "suggestions", url: "https://www.example.org/feed", access: ["public"], maxPages: 100, syncIntervalHours: 24 })).id;
  const since = async (tenantId: string, id: string) => (await getSource(sql, tenantId, id))!.failing_since;

  beforeAll(() => {
    sql = createSql(DB!, 2);
  });

  afterAll(async () => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    await sql?.end({ timeout: 5 });
  });

  it("adds the column where 043 did not: a source failing then counts from its last attempt, and its status is set again", async () => {
    await fresh();
    await migrate(sql, before044());
    expect(await hasColumn()).toBe(false);
    const tenantId = await createTenant(sql, "Comune");
    const failing = await feed(tenantId);
    const fine = await feed(tenantId);
    await sql`UPDATE knowledge_sources SET status = 'failed', last_error = 'HTTP 500', updated_at = now() - interval '3 hours' WHERE id = ${failing}`;
    await sql`UPDATE knowledge_sources SET status = 'succeeded', last_ingested_at = now() WHERE id = ${fine}`;

    // Later migrations (049 and on) apply too; 044 is the one this test is about.
    expect((await migrate(sql)).filter((f) => f <= ADDED)).toEqual([ADDED]);
    expect(await hasColumn()).toBe(true);
    const [row] = await sql<{ failing_since: Date; updated_at: Date }[]>`SELECT failing_since, updated_at FROM knowledge_sources WHERE id = ${failing}`;
    expect(row!.failing_since).toEqual(row!.updated_at);
    expect(await since(tenantId, fine)).toBeNull();
    // What a sync writes: a retry keeps when the failures started, a good read clears it.
    await setSourceStatus(sql, tenantId, failing, "running");
    await setSourceStatus(sql, tenantId, failing, "failed", "HTTP 500");
    expect(await since(tenantId, failing)).toEqual(row!.failing_since);
    await setSourceStatus(sql, tenantId, failing, "succeeded");
    expect(await since(tenantId, failing)).toBeNull();
    await setSourceStatus(sql, tenantId, fine, "failed", "HTTP 500");
    expect(await since(tenantId, fine)).not.toBeNull();
  });

  it("changes nothing where 043 added the column already", async () => {
    await fresh();
    await migrate(sql, before044(readFileSync(join(MIGRATIONS_DIR, ADDED), "utf8")));
    expect(await hasColumn()).toBe(true);
    const tenantId = await createTenant(sql, "Comune");
    const failing = await feed(tenantId);
    // Failing for 30 hours, last tried now.
    await setSourceStatus(sql, tenantId, failing, "failed", "HTTP 500");
    await sql`UPDATE knowledge_sources SET failing_since = now() - interval '30 hours' WHERE id = ${failing}`;
    const before = await since(tenantId, failing);

    // Later migrations (049 and on) apply too; 044 is the one this test is about.
    expect((await migrate(sql)).filter((f) => f <= ADDED)).toEqual([ADDED]);
    expect(await since(tenantId, failing)).toEqual(before);
    expect(await migrate(sql)).toEqual([]);
  });
});
