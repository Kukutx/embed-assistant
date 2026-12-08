/**
 * Functions that also run in a transaction they are given (plan row 51, before the import of a configuration): each
 * writes with the caller's handle, so its writes roll back with the caller's transaction, and its rules still hold
 * inside it. Needs TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
 */
import { randomBytes } from "node:crypto";
import { ApiSourceConfig, KnowledgeSourceInput, KnowledgeSourcePatch } from "@embed-assistant/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant, getSource, updateSource, type SourceRow } from "../src/db/store.js";
import { storedSettings } from "../src/knowledge/connectors/jsonApi.js";
import { upsertDocument } from "../src/knowledge/ingest.js";
import { createSourceChecked, updateSourceChecked } from "../src/knowledge/sources.js";
import { createLogger } from "../src/lib/log.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger(process.env.TEST_LOG ?? "silent");
const KEY = randomBytes(32);
const apiInput = { itemsPath: "data", fields: { id: "id", title: "name", body: "text" }, pagination: { type: "page" as const, size: 2 } };
const api = ApiSourceConfig.parse(apiInput);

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

  describe("the rules of creating and changing a source", () => {
    const admin = () => ({ tenantId, role: "admin" as const, secretsKey: KEY });
    const editor = () => ({ ...admin(), role: "editor" as const });
    const named = (tx: Sql | import("postgres").TransactionSql<{}>, name: string) => tx<SourceRow[]>`SELECT * FROM knowledge_sources WHERE tenant_id = ${tenantId} AND name = ${name}`;
    const withHeaders = { ...apiInput, headers: { Authorization: "Bearer marker-key" } };

    it("creates in the caller's transaction, under the API's rules, and rolls back with it", async () => {
      const inside = await rolledBack(async (tx) => {
        const feed = await createSourceChecked(tx, admin(), KnowledgeSourceInput.parse({ name: "Più cercati", type: "suggestions", url: "https://www.example.org/feed" }));
        const api = await createSourceChecked(tx, admin(), KnowledgeSourceInput.parse({ name: "Servizi", type: "api", url: "https://api.example/items", config: withHeaders }));
        // Refused inside as through the API: a role without config:write and a source that keeps request headers; a feed read too seldom.
        const editorApi = await createSourceChecked(tx, editor(), KnowledgeSourceInput.parse({ name: "Altro", type: "api", url: "https://api.example/x", config: apiInput })).catch((e: unknown) => e);
        const seldom = await createSourceChecked(tx, admin(), KnowledgeSourceInput.parse({ name: "Rara", type: "suggestions", url: "https://www.example.org/f2", syncIntervalHours: 720 })).catch((e: unknown) => e);
        return { feed: (await named(tx, "Più cercati"))[0], api: (await named(tx, "Servizi"))[0], ids: [feed.id, api.id], editorApi, seldom };
      });
      // A feed read every day by default, its settings without header values; an api source's headers sealed, their names kept.
      expect(inside.feed).toMatchObject({ type: "suggestions", sync_interval_hours: 24, secret_headers_enc: null });
      expect(inside.feed!.config).toMatchObject({ itemsPath: expect.any(String), headerNames: [] });
      expect(inside.api!.config).toMatchObject({ itemsPath: "data", headerNames: ["Authorization"] });
      expect(JSON.stringify(inside.api!.config)).not.toContain("marker-key");
      expect(inside.api!.secret_headers_enc).toBeTruthy();
      expect(inside.api!.secret_headers_enc).not.toContain("marker-key");
      expect(inside.editorApi).toMatchObject({ code: "forbidden" });
      expect(inside.seldom).toMatchObject({ code: "bad_request", details: { reason: "feed_interval_too_long" } });
      // Rolled back with the caller's transaction.
      expect(await sql`SELECT id FROM knowledge_sources WHERE id = ANY(${inside.ids})`).toEqual([]);
    });

    it("changes in the caller's transaction, under the API's rules, and rolls back with it", async () => {
      const api = await createSourceChecked(sql, admin(), KnowledgeSourceInput.parse({ name: "Catalogo", type: "api", url: "https://api.example/catalog", config: withHeaders }));
      const feed = await createSourceChecked(sql, admin(), KnowledgeSourceInput.parse({ name: "Ricerche", type: "suggestions", url: "https://www.example.org/feed" }));
      const inside = await rolledBack(async (tx) => {
        // New settings without headers: the stored headers and their names stay.
        const kept = await updateSourceChecked(tx, admin(), api.id, KnowledgeSourcePatch.parse({ name: "Catalogo nuovo", config: { ...apiInput, itemsPath: "items" } }));
        const editorApi = await updateSourceChecked(tx, editor(), api.id, KnowledgeSourcePatch.parse({ name: "Mio" })).catch((e: unknown) => e);
        const seldom = await updateSourceChecked(tx, admin(), feed.id, KnowledgeSourcePatch.parse({ syncIntervalHours: 720 })).catch((e: unknown) => e);
        const none = await updateSourceChecked(tx, admin(), "src_missing", KnowledgeSourcePatch.parse({ name: "X" }));
        return { kept, editorApi, seldom, none, top: await writtenByTop(tx, "knowledge_sources", api.id) };
      });
      expect(inside.kept!.before.name).toBe("Catalogo");
      expect(inside.kept!.source).toMatchObject({ name: "Catalogo nuovo", secret_headers_enc: api.secret_headers_enc });
      expect(inside.kept!.source.config).toMatchObject({ itemsPath: "items", headerNames: ["Authorization"] });
      expect(inside.top).toBe(true);
      expect(inside.editorApi).toMatchObject({ code: "forbidden" });
      expect(inside.seldom).toMatchObject({ code: "bad_request", details: { reason: "feed_interval_too_long" } });
      expect(inside.none).toBeNull();
      expect(await getSource(sql, tenantId, api.id)).toMatchObject({ name: "Catalogo", config: { itemsPath: "data" } });
    });
  });
});
