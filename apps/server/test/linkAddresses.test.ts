/**
 * Link addresses in passages (`[text](https://…)`, as the page reader writes links) are not words a passage is
 * found by: neither in its search text nor in the check that a keyword match covers the question.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { createSource, createTenant } from "../src/db/store.js";
import { upsertDocument } from "../src/knowledge/ingest.js";
import { retrieve } from "../src/knowledge/retrieve.js";
import { createLogger } from "../src/lib/log.js";

const DB = process.env.TEST_DATABASE_URL;
const log = createLogger("silent");

describe.skipIf(!DB)("link addresses in keyword search (postgres)", () => {
  let sql: Sql;

  beforeAll(async () => {
    sql = createSql(DB!, 3);
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql);
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("does not let a link's address make a weak keyword match cover the question", async () => {
    const tenantId = await createTenant(sql, "Comune");
    const src = await createSource(sql, tenantId, { name: "Pagine", type: "manual", url: null, access: ["public"], maxPages: 100 });
    const deps = { sql, log, embeddings: null };
    const target = { id: src.id, tenant_id: tenantId, access: ["public"] };
    // One word of the question in the text, the others only in a link's address.
    await upsertDocument(deps, target, {
      externalId: "avviso",
      title: "Avviso",
      url: null,
      content: "Il modulo si scarica [qui](https://www.comune.example.it/tributi/rimborso-imposte-modulo).",
    });
    await upsertDocument(deps, target, {
      externalId: "rimborsi",
      title: "Rimborso delle imposte",
      url: null,
      content: "L'ufficio Tributi rimborsa le imposte pagate in più: si chiede con il modulo di rimborso.",
    });
    const found = await retrieve(sql, { embeddings: null }, log, { tenantId, sourceIds: [src.id], access: ["public"], query: "rimborso imposte tributi modulo" });
    expect(found.map((p) => p.title)).toEqual(["Rimborso delle imposte"]);
  });
});
