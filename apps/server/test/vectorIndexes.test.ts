// Vector indexes of several dimensions on one table: built one at a time, and missing ones found.
import pino from "pino";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant } from "../src/db/store.js";
import { ensureVectorIndex, invalidVectorIndexes, repairVectorIndexes } from "../src/knowledge/ingest.js";

const DB = process.env.TEST_DATABASE_URL;
const VECTOR_INDEX_LOCK = 7243002;
let sql: Sql;
let tenant: string;
let other: string;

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

beforeAll(async () => {
  sql = createSql(DB!, 6);
  await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  await migrate(sql);
  tenant = await createTenant(sql, "T");
  other = await createTenant(sql, "Other");
  const s = (await createSource(sql, tenant, { name: "Docs", type: "manual", url: null, access: ["public"], maxPages: 100 })).id;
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
  expect(await invalidVectorIndexes(sql, { tenantId: tenant })).toEqual([4, 8, 12, 16]);
  expect(await invalidVectorIndexes(sql, { tenantId: other })).toEqual([]);
});

it("builds two dimensions asked for at once one after the other: two builds on one table deadlock", { timeout: 60_000 }, async () => {
  const { lines, log } = recording();
  await Promise.all([ensureVectorIndex(sql, 4, { log, wait: true }), ensureVectorIndex(sql, 8, { log, wait: true })]);
  expect(lines.filter((l) => l.level >= 40)).toEqual([]);
  expect(await indexOf(4)).toEqual({ valid: true });
  expect(await indexOf(8)).toEqual({ valid: true });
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
