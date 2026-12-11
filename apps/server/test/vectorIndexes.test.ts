// Vector indexes of several dimensions on one table: built one at a time, and missing ones found.
import pino from "pino";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant } from "../src/db/store.js";
import { ensureVectorIndex, invalidVectorIndexes, repairVectorIndexes } from "../src/knowledge/ingest.js";

const DB = process.env.TEST_DATABASE_URL;
const VECTOR_INDEX_LOCK = 7243002;
let sql: Sql;
let tenant: string;
let other: string;
let source: string;
/** Reads of the dimensions of the passages, a scan of them (counted through `counted`). */
let scans = 0;
const counted = () =>
  new Proxy(sql, {
    apply(target, self, args: unknown[]) {
      if ((args[0] as { raw?: readonly string[] } | undefined)?.raw?.join("").includes("DISTINCT embedding_dim")) scans++;
      return Reflect.apply(target as unknown as (...a: unknown[]) => unknown, self, args);
    },
  });

type LogLine = { level: number; msg: string; [k: string]: unknown };
function recording() {
  const lines: LogLine[] = [];
  return { lines, log: pino({ level: "info" }, { write: (line: string) => void lines.push(JSON.parse(line) as LogLine) }) };
}
const indexOf = async (dim: number) =>
  (await sql<{ valid: boolean }[]>`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass(${`chunks_embedding_${dim}`})`)[0] ?? null;
/** An INVALID index under the name of a dimension's vector index, as an interrupted build leaves it. */
const invalidIndex = async (dim: number) => {
  await sql.unsafe(`CREATE UNIQUE INDEX CONCURRENTLY chunks_embedding_${dim} ON chunks ((1))`).catch(() => {});
  expect(await indexOf(dim)).toEqual({ valid: false });
};
/** Dimensions whose build holds its lock now (in this database). */
const building = async () =>
  (
    await sql<{ dim: number }[]>`
      SELECT objid::int AS dim FROM pg_locks
      WHERE locktype = 'advisory' AND granted AND classid = ${VECTOR_INDEX_LOCK}::int::oid AND objsubid = 2 AND objid <> 0
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      ORDER BY 1`
  ).map((r) => r.dim);
const until = async (what: string, ok: () => Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`not ${what} within ${ms / 1000} s`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

// Without a test database it is skipped: its setup drops the schema of the database it connects to.
describe.skipIf(!DB)("vector indexes of several dimensions (postgres)", () => {
  beforeAll(async () => {
    sql = createSql(DB!, 6);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    tenant = await createTenant(sql, "T");
    other = await createTenant(sql, "Other");
    const s = (source = (await createSource(sql, tenant, { name: "Docs", type: "manual", url: null, access: ["public"], maxPages: 100 })).id);
    // Enough passages of each of four dimensions that two builds overlap.
    await sql`INSERT INTO documents (id, tenant_id, source_id, external_id, title, url, content_hash)
      SELECT 'd'||g, ${tenant}, ${s}, 'd'||g, 'd'||g, NULL, 'h'||g FROM generate_series(1, 4000) g`;
    await sql`
      INSERT INTO chunks (id, tenant_id, source_id, document_id, ord, heading, content, search_text, access, embedding, embedding_model, embedding_dim)
      SELECT 'c'||g, ${tenant}, ${s}, 'd'||g, 0, NULL, repeat('x', 500), 'x', ARRAY['public'],
        ('[' || array_to_string(array(SELECT random() FROM generate_series(1, d.dim)), ',') || ']')::vector, 'fake', d.dim
      FROM generate_series(1, 4000) g, LATERAL (SELECT (ARRAY[4, 8, 12, 16])[g % 4 + 1] AS dim) d`;
  });
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("finds a dimension whose passages have no vector index at all, for the organizations whose passages have it", async () => {
    expect(await invalidVectorIndexes(sql)).toEqual([4, 8, 12, 16]);
    expect(await invalidVectorIndexes(counted(), { tenantId: tenant })).toEqual([4, 8, 12, 16]);
    expect(await invalidVectorIndexes(counted(), { tenantId: other })).toEqual([]);
    // The overview reads a tenant's dimensions from its passages once in a few minutes, not at every load.
    expect(await invalidVectorIndexes(counted(), { tenantId: tenant })).toEqual([4, 8, 12, 16]);
    expect(scans).toBe(2);
  });

  it("does not look for missing indexes where pgvector cannot build them (no HNSW before 0.5)", async () => {
    // pg_am as an older pgvector leaves it: a view of the same name ahead of pg_catalog on the search path.
    await sql.unsafe("CREATE SCHEMA old_pgvector; CREATE VIEW old_pgvector.pg_am AS SELECT * FROM pg_catalog.pg_am WHERE amname <> 'hnsw'");
    const old = postgres(DB!, { max: 2, onnotice: () => {}, connection: { search_path: "old_pgvector, pg_catalog, public" } }) as unknown as Sql;
    try {
      expect(await old<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_am WHERE amname = 'hnsw'`).toEqual([{ n: 0 }]);
      const { lines, log } = recording();
      expect(await invalidVectorIndexes(old)).toEqual([]);
      expect(await repairVectorIndexes(old, { log, wait: true })).toEqual([]);
      expect(lines).toEqual([]);
    } finally {
      await old.end({ timeout: 5 });
      await sql.unsafe("DROP SCHEMA old_pgvector CASCADE");
    }
  });

  it("sees an index built already without waiting for another dimension's build", async () => {
    // Built by another server, or before a restart (this process has not built it).
    await sql.unsafe("CREATE INDEX chunks_embedding_24 ON chunks USING hnsw ((embedding::vector(24)) vector_cosine_ops) WHERE embedding_dim = 24");
    const builder = await sql.reserve();
    try {
      await builder`SELECT pg_advisory_lock(${VECTOR_INDEX_LOCK}::int, 0)`;
      const done = await Promise.race([ensureVectorIndex(sql, 24, { wait: true }).then(() => "done"), new Promise((r) => setTimeout(r, 1_500, "waiting"))]);
      expect(done).toBe("done");
    } finally {
      await builder`SELECT pg_advisory_unlock(${VECTOR_INDEX_LOCK}::int, 0)`;
      builder.release();
    }
    await ensureVectorIndex(sql, 24, { wait: true });
    await sql.unsafe("DROP INDEX chunks_embedding_24");
  });

  it("builds two dimensions asked for at once one after the other: two builds on one table deadlock", { timeout: 60_000 }, async () => {
    const { lines, log } = recording();
    await Promise.all([ensureVectorIndex(sql, 4, { log, wait: true }), ensureVectorIndex(sql, 8, { log, wait: true })]);
    expect(lines.filter((l) => l.level >= 40)).toEqual([]);
    expect(await indexOf(4)).toEqual({ valid: true });
    expect(await indexOf(8)).toEqual({ valid: true });
    // Gone from the overview at once: only the dimensions were kept, not whether each has its index.
    const before = scans;
    expect(await invalidVectorIndexes(counted(), { tenantId: tenant })).toEqual([12, 16]);
    expect(scans).toBe(before);
  });

  it("repairs invalid indexes one dimension at a time, in the background", { timeout: 60_000 }, async () => {
    for (const d of [12, 16]) await invalidIndex(d);
    // A transaction holding chunks keeps the first build waiting, as a long build on a large table would.
    const holder = await sql.reserve();
    try {
      await holder`BEGIN`;
      await holder`LOCK TABLE chunks IN SHARE UPDATE EXCLUSIVE MODE`;
      expect(await repairVectorIndexes(sql, { log: pino({ level: "silent" }) })).toEqual([12, 16]);
      await until("building", async () => (await building()).length > 0);
      await new Promise((r) => setTimeout(r, 1_000));
      // The first one only: the next one waits its turn without taking a connection meanwhile.
      expect(await building()).toEqual([12]);
    } finally {
      await holder`ROLLBACK`;
      holder.release();
    }
    await until("repaired", async () => (await invalidVectorIndexes(sql)).length === 0 && (await building()).length === 0);
    expect(await indexOf(12)).toEqual({ valid: true });
    expect(await indexOf(16)).toEqual({ valid: true });
  });

  it("shows a dimension whose build failed before it created the index at the next load", { timeout: 60_000 }, async () => {
    expect(await invalidVectorIndexes(counted(), { tenantId: tenant })).toEqual([]);
    // A new model's first passage; its build gives up waiting for a lock (as a deadlock victim would) and leaves no index.
    await sql`INSERT INTO documents (id, tenant_id, source_id, external_id, title, url, content_hash) VALUES ('new20', ${tenant}, ${source}, 'new20', 'new20', NULL, 'h20')`;
    await sql`INSERT INTO chunks (id, tenant_id, source_id, document_id, ord, heading, content, search_text, access, embedding, embedding_model, embedding_dim)
      VALUES ('new20', ${tenant}, ${source}, 'new20', 0, NULL, 'x', 'x', ${["public"]}, ${`[${Array(20).fill(0.5).join(",")}]`}::vector, 'fake-20', 20)`;
    const impatient = postgres(DB!, { max: 1, onnotice: () => {}, connection: { lock_timeout: "300ms" } }) as unknown as Sql;
    const holder = await sql.reserve();
    const { lines, log } = recording();
    try {
      await holder`BEGIN`;
      await holder`LOCK TABLE chunks IN SHARE UPDATE EXCLUSIVE MODE`;
      await ensureVectorIndex(impatient, 20, { log, wait: true });
    } finally {
      await holder`ROLLBACK`;
      holder.release();
      await impatient.end({ timeout: 5 });
    }
    expect(lines).toEqual([expect.objectContaining({ level: 40, dim: 20, code: "55P03", msg: "creating the vector index failed; will try again" })]);
    expect(await indexOf(20)).toBeNull();
    expect(await invalidVectorIndexes(counted(), { tenantId: tenant })).toEqual([20]);
    await ensureVectorIndex(sql, 20, { wait: true });
    expect(await invalidVectorIndexes(counted(), { tenantId: tenant })).toEqual([]);
  });
});
