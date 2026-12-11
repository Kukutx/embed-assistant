/**
 * Migration 057 (1.0.47, the wait limit) while another connection keeps a table busy: it waits at most its lock
 * timeout, then the start fails with nothing changed and a start again applies it; existing rows get no value and no
 * wait. Needs TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
 */
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.js";
import { DatabaseStartupError, prepareDatabase } from "../src/db/startup.js";

const DB = process.env.TEST_DATABASE_URL;
const ADDED = "057_handoff_waits.sql";

describe.skipIf(!DB)("migration 057 and long transactions (postgres)", () => {
  let sql: Sql;
  let holder: Sql;
  let reader: Sql;
  let dir: string;

  beforeAll(async () => {
    sql = createSql(DB!, 2);
    holder = createSql(DB!, 1);
    reader = createSql(DB!, 1);
    dir = mkdtempSync(join(tmpdir(), "m-ai-a-057-"));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f < ADDED)) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql, dir);
    await sql`INSERT INTO tenants (id, name) VALUES ('ten_1', 'T')`;
  });

  afterAll(async () => {
    await reader?.end({ timeout: 5 });
    await holder?.end({ timeout: 5 });
    await sql?.end({ timeout: 5 });
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const added = async () =>
    (await sql<{ name: string }[]>`
      SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '-') AS name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND (column_name IN ('handoff_expired_at', 'handoff_cancelled_at', 'handoff_wait_ended_at', 'handoff_proposal', 'proposal_only')
        OR table_name = 'handoff_waits')
      ORDER BY 1`).map((r) => r.name);

  it("gives up after its lock timeout with nothing changed, without blocking reads of other tables meanwhile; a new start applies it", async () => {
    // A long transaction that has read conversations, as a request of a running server may have.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const isStarted = new Promise<void>((r) => (started = r));
    const busy = holder.begin(async (t) => {
      await t`SELECT count(*) FROM conversations`;
      started();
      await released;
    });
    await isStarted;

    const t0 = Date.now();
    const warnings: string[] = [];
    const start = prepareDatabase(sql, DB!, (w) => warnings.push(w)).then(
      () => null,
      (e: unknown) => e,
    );
    // While the migration waits for conversations, the other tables are read as usual.
    await new Promise((r) => setTimeout(r, 500));
    const r0 = Date.now();
    await reader`SELECT id FROM tenants`;
    await reader`SELECT id FROM messages LIMIT 1`;
    await reader`SELECT id FROM runs LIMIT 1`;
    expect(Date.now() - r0).toBeLessThan(1000);

    const failed = await start;
    const waited = Date.now() - t0;
    expect(failed).toBeInstanceOf(DatabaseStartupError);
    expect((failed as DatabaseStartupError).message).toMatch(/^A database migration waited too long for a table .*nothing was changed/);
    expect((failed as DatabaseStartupError).detail).toContain("[SQLSTATE 55P03]");
    expect(waited).toBeGreaterThanOrEqual(4500);
    expect(waited).toBeLessThan(15_000);
    expect(await added()).toEqual([]);
    expect(await sql`SELECT 1 FROM schema_migrations WHERE version = ${ADDED}`).toHaveLength(0);

    release();
    await busy;
    expect(await prepareDatabase(sql, DB!, (w) => warnings.push(w))).toEqual(readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f >= ADDED).sort());
    // No default anywhere: nothing rewritten; existing rows read as none (no wait, no offer, ended by the team).
    expect(await added()).toEqual([
      "conversations.handoff_cancelled_at timestamp with time zone YES -",
      "conversations.handoff_expired_at timestamp with time zone YES -",
      "conversations.handoff_wait_ended_at timestamp with time zone YES -",
      "handoff_waits.conversation_id text NO -",
      "handoff_waits.expires_at timestamp with time zone NO -",
      "handoff_waits.requested_at timestamp with time zone NO -",
      "handoff_waits.tenant_id text NO -",
      "messages.handoff_proposal jsonb YES -",
      "runs.proposal_only boolean YES -",
    ]);
    expect(await sql`SELECT 1 FROM handoff_waits`).toHaveLength(0);
    expect(warnings).toEqual([]);
  }, 60_000);

  it("leaves the transaction's lock timeout as the server sets it, for the migrations after it", async () => {
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    const [shown] = await sql<{ lock_timeout: string }[]>`SHOW lock_timeout`;
    const before = shown!.lock_timeout;
    const after = await sql.begin(async (tx) => {
      await tx.unsafe("CREATE TABLE conversations (id text PRIMARY KEY); CREATE TABLE messages (id text PRIMARY KEY); CREATE TABLE runs (id text PRIMARY KEY);");
      await tx.unsafe(readFileSync(join(MIGRATIONS_DIR, ADDED), "utf8"));
      const [row] = await tx<{ lock_timeout: string }[]>`SHOW lock_timeout`;
      return row!.lock_timeout;
    });
    expect(after).toBe(before);
  });
});
