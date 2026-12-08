/**
 * Functions that also run in a transaction they are given (plan row 51, before the import of a configuration): each
 * writes with the caller's handle, so its writes roll back with the caller's transaction, and its rules still hold
 * inside it. Needs TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
 */
import { ApiSourceConfig } from "@embed-assistant/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant, getSource, updateSource } from "../src/db/store.js";
import { storedSettings } from "../src/knowledge/connectors/jsonApi.js";
import { upsertDocument } from "../src/knowledge/ingest.js";
import { createLogger } from "../src/lib/log.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger(process.env.TEST_LOG ?? "silent");
const api = ApiSourceConfig.parse({ itemsPath: "data", fields: { id: "id", title: "name", body: "text" }, pagination: { type: "page", size: 2 } });

class Rollback extends Error {}

describe.skipIf(!DB)("functions that run in the caller's transaction (postgres)", () => {
  let sql: Sql;
  let tenantId: string;
  const deps = () => ({ sql, log, embeddings: null, allowPrivate: true });

  /**
   * Whether the row was last written by the transaction itself, not by a savepoint inside it: an import that changes
   * hundreds of objects would otherwise open a subtransaction for each (Postgres keeps 64 per session in memory).
   */
  const writtenByTop = async (tx: import("postgres").TransactionSql<{}>, table: string, id: string) =>
    (await tx<{ same: boolean }[]>`SELECT xmin = pg_current_xact_id()::xid AS same FROM ${tx(table)} WHERE id = ${id}`)[0]?.same;

  /** Runs `fn` in a transaction that is then rolled back, and returns what it returned. */
  async function rolledBack<T>(fn: (tx: import("postgres").TransactionSql<{}>) => Promise<T>): Promise<T> {
    let out!: T;
    await sql
      .begin(async (tx) => {
        out = await fn(tx);
        throw new Rollback();
      })
      .catch((err: unknown) => {
        if (!(err instanceof Rollback)) throw err;
      });
    return out;
  }

  beforeAll(async () => {
    sql = createSql(DB!, 6);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
    tenantId = await createTenant(sql, "Comune");
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  describe("updateSource", () => {
    it("writes with the caller's transaction, under its rules, and rolls back with it", async () => {
      const src = await createSource(sql, tenantId, {
        name: "Servizi", type: "api", url: "https://api.example/items", access: ["public"], maxPages: 10,
        config: storedSettings(api, ["Authorization"]), secretHeadersEnc: "sealed",
      });
      await upsertDocument(deps(), src, { externalId: "a", title: "Orari", url: null, content: "Lo sportello apre alle nove." });
      const inside = await rolledBack(async (tx) => {
        const row = await updateSource(tx, tenantId, src.id, { name: "Moved", url: "https://other.example/items", access: ["staff"] });
        const chunks = await tx<{ access: string[] }[]>`SELECT DISTINCT access FROM chunks WHERE source_id = ${src.id}`;
        return { row, chunks, top: await writtenByTop(tx, "knowledge_sources", src.id) };
      });
      expect(inside.top, "written in the caller's transaction itself").toBe(true);
      // Its rules inside: another origin drops the stored headers, a new access tags the stored passages again.
      expect(inside.row).toMatchObject({ name: "Moved", url: "https://other.example/items", access: ["staff"], secret_headers_enc: null });
      expect((inside.row!.config as { headerNames: string[] }).headerNames).toEqual([]);
      expect(inside.chunks).toEqual([{ access: ["staff"] }]);
      // Nothing of it outlives the caller's rollback.
      expect(await getSource(sql, tenantId, src.id)).toMatchObject({ name: "Servizi", url: "https://api.example/items", access: ["public"], secret_headers_enc: "sealed" });
      expect(await sql`SELECT DISTINCT access FROM chunks WHERE source_id = ${src.id}`).toEqual([{ access: ["public"] }]);
    });
  });
});
