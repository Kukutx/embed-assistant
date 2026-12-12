/**
 * Migration 057 (1.0.47, the wait limit) while another connection keeps a table busy: it waits at most its lock
 * timeout, then the start fails with nothing changed and a start again applies it; existing rows get no value and no
 * wait. It leaves messages and runs as they are, so a server of the previous version keeps its prepared statements on
 * them during a rolling update. Needs TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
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
      WHERE table_schema = 'public' AND (column_name IN ('handoff_expired_at', 'handoff_cancelled_at', 'handoff_wait_ended_at', 'handoff_asked_at')
        OR table_name IN ('handoff_waits', 'handoff_proposals'))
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
      "conversations.handoff_asked_at timestamp with time zone YES -",
      "conversations.handoff_cancelled_at timestamp with time zone YES -",
      "conversations.handoff_expired_at timestamp with time zone YES -",
      "conversations.handoff_wait_ended_at timestamp with time zone YES -",
      "handoff_proposals.conversation_id text NO -",
      "handoff_proposals.message_id text NO -",
      "handoff_proposals.offer_only boolean NO -",
      "handoff_proposals.reason text YES -",
      "handoff_proposals.tenant_id text NO -",
      "handoff_waits.conversation_id text NO -",
      "handoff_waits.expires_at timestamp with time zone NO -",
      "handoff_waits.requested_at timestamp with time zone NO -",
      "handoff_waits.tenant_id text NO -",
    ]);
    expect(await sql`SELECT 1 FROM handoff_waits`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM handoff_proposals`).toHaveLength(0);
    // The sweep reads waits by their limit; deleting a conversation finds its offers by an index, as its messages.
    expect((await sql<{ i: string }[]>`SELECT indexname AS i FROM pg_indexes WHERE tablename IN ('handoff_waits', 'handoff_proposals') ORDER BY 1`).map((r) => r.i)).toEqual([
      "handoff_proposals_conversation",
      "handoff_proposals_pkey",
      "handoff_waits_due",
      "handoff_waits_pkey",
    ]);
    expect(warnings).toEqual([]);
  }, 60_000);

  it("leaves the transaction's lock timeout as the server sets it, for the migrations after it", async () => {
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    const [shown] = await sql<{ lock_timeout: string }[]>`SHOW lock_timeout`;
    const before = shown!.lock_timeout;
    const after = await sql.begin(async (tx) => {
      await tx.unsafe("CREATE TABLE conversations (id text PRIMARY KEY);");
      await tx.unsafe(readFileSync(join(MIGRATIONS_DIR, ADDED), "utf8"));
      const [row] = await tx<{ lock_timeout: string }[]>`SHOW lock_timeout`;
      return row!.lock_timeout;
    });
    expect(after).toBe(before);
  });

  it("keeps the statements a server of the previous version prepared on messages and runs working across it", async () => {
    // As 1.0.46 asks a question: the question and its run, each written with RETURNING * inside one transaction, where
    // the driver cannot prepare a statement again. A changed row type would fail it once on each connection.
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql, dir);
    await sql`INSERT INTO tenants (id, name) VALUES ('ten_1', 'T')`;
    await sql`INSERT INTO assistants (id, tenant_id, name, greeting) VALUES ('ast_1', 'ten_1', 'A', 'Ciao')`;
    await sql`INSERT INTO widgets (id, tenant_id, assistant_id, name, identity_secret, features, theme) VALUES ('wgt_1', 'ten_1', 'ast_1', 'W', 'x', '{}', '{}')`;
    await sql`INSERT INTO conversations (id, tenant_id, assistant_id, widget_id, subject_id, subject_kind) VALUES ('cnv_1', 'ten_1', 'ast_1', 'wgt_1', 'anon:x', 'anonymous')`;
    // One connection, so its statements stay prepared, as on a running server.
    const old = createSql(DB!, 1);
    try {
      const ask = (n: number) =>
        old.begin(async (tx) => {
          const [m] = await tx<{ id: string }[]>`
            INSERT INTO messages (id, tenant_id, conversation_id, role, content, status) VALUES (${`msg_${n}`}, 'ten_1', 'cnv_1', 'user', 'Ciao', 'complete')
            RETURNING *`;
          const [r] = await tx<{ id: string }[]>`
            INSERT INTO runs (id, tenant_id, conversation_id, widget_id, user_message_id, status, model_alias, assistant_version)
            VALUES (${`run_${n}`}, 'ten_1', 'cnv_1', 'wgt_1', ${m!.id}, 'queued', 'standard', 1) RETURNING *`;
          return [m!.id, r!.id];
        });
      // A take-over as 1.0.46 writes it: conversations do change (as with 056 in the same release).
      const takeOver = () => old.begin((tx) => tx`UPDATE conversations SET mode = 'human' WHERE id = 'cnv_1' RETURNING *`);
      expect(await ask(1)).toEqual(["msg_1", "run_1"]);
      await takeOver();
      await migrate(sql);
      expect(await ask(2)).toEqual(["msg_2", "run_2"]);
      // The check would see the failure: the statement on conversations fails once, then works.
      await expect(takeOver()).rejects.toThrow(/cached plan must not change result type/);
      await takeOver();
    } finally {
      await old.end({ timeout: 5 });
    }
  });
});
