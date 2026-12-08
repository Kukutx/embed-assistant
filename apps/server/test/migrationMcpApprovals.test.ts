/**
 * Migration 047 (1.0.44): the tools each MCP server offers at the upgrade are recorded as approved, so the model sees
 * the same tools with the same texts and the visitor is asked as before; nothing changes until a server's tools change.
 * Needs TEST_DATABASE_URL (the schema is dropped and recreated); skipped otherwise.
 */
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSql, type Sql } from "../src/db/pool.js";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.js";
import { createTenant } from "../src/db/store.js";
import { toolStatuses } from "../src/mcp/approval.js";
import { toRemoteTool } from "../src/mcp/client.js";
import { getMcpServer, mcpRunTools, toMcpServer, type McpServerRow } from "../src/mcp/servers.js";

const DB = process.env.TEST_DATABASE_URL;
const ADDED = "047_mcp_tool_approvals.sql";
const FROM_ADDED = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f >= ADDED).sort();
const KEY = Buffer.alloc(32, 7);

/** Tools as a release before 1.0.44 cached them: no hints but the read-only one, no digest. */
const schema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
const OLD_CACHE = [
  { name: "get_case", title: "Case", description: "Read a case.", inputSchema: schema, readOnly: true },
  { name: "create_case", title: null, description: "Open a case.", inputSchema: schema, readOnly: false },
  { name: "delete_case", title: null, description: "Delete a case.", inputSchema: schema, readOnly: false },
];

/** What the model was offered before 1.0.44, from the same row (the rule of 1.0.43). */
const before1044 = (r: McpServerRow) =>
  r.tools
    .filter((t) => !r.allowed_tools || r.allowed_tools.includes(t.name))
    .map((t) => ({ name: `${r.name}__${t.name}`, description: `${t.description}\n(From ${r.title}.)`, parameters: t.inputSchema, confirm: r.confirm && !t.readOnly }));

describe.skipIf(!DB)("migration 047: MCP tools offered at the upgrade stay as they were (postgres)", () => {
  let sql: Sql;
  let dir: string;
  const deps = { sql: null as never, key: KEY, allowPrivate: false, version: "test", log: { warn: () => {} } };
  const offered = (r: McpServerRow) => mcpRunTools(deps, [r], true).map((t) => ({ name: t.def.name, description: t.def.description, parameters: t.def.parameters, confirm: t.confirm }));

  beforeAll(() => {
    sql = createSql(DB!, 2);
    dir = mkdtempSync(join(tmpdir(), "ea-migrations-"));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql") && f < ADDED)) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
  });

  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    await sql?.end({ timeout: 5 });
  });

  it("records the tools offered as approved, and the model sees and asks as before", async () => {
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(sql, dir);
    const tenantId = await createTenant(sql, "Comune");
    const insert = (id: string, name: string, o: { confirm: boolean; allowed: string[] | null; tools: unknown[] }) => sql`
      INSERT INTO mcp_servers (id, tenant_id, name, title, url, confirm, allowed_tools, tools, refreshed_at)
      VALUES (${id}, ${tenantId}, ${name}, ${"Desk " + name}, ${"https://mcp.example.com/" + name}, ${o.confirm}, ${o.allowed}, ${sql.json(o.tools as never)}, now())`;
    await insert("mcp_all", "all", { confirm: true, allowed: null, tools: OLD_CACHE });
    await insert("mcp_some", "some", { confirm: true, allowed: ["get_case", "create_case"], tools: OLD_CACHE });
    await insert("mcp_never", "never", { confirm: false, allowed: null, tools: OLD_CACHE });
    await insert("mcp_empty", "empty", { confirm: true, allowed: null, tools: [] });
    const old = Object.fromEntries(await Promise.all(["mcp_all", "mcp_some", "mcp_never"].map(async (id) => [id, before1044((await getMcpServer(sql, tenantId, id))!)])));

    expect(await migrate(sql)).toEqual(FROM_ADDED);
    for (const id of ["mcp_all", "mcp_some", "mcp_never"]) {
      const r = (await getMcpServer(sql, tenantId, id))!;
      expect(offered(r), id).toEqual(old[id]);
      expect(toMcpServer(r, KEY).pendingTools, id).toBe(0);
    }
    const all = (await getMcpServer(sql, tenantId, "mcp_all"))!;
    expect(all.approved_tools.map((a) => [a.name, a.confirm, a.digest, a.approvedBy, a.annotations])).toEqual([
      ["get_case", false, null, null, { readOnlyHint: true }],
      ["create_case", true, null, null, {}],
      ["delete_case", true, null, null, {}],
    ]);
    expect(new Date(all.approved_tools[0]!.approvedAt).getTime()).toBeGreaterThan(Date.now() - 600_000);
    // Only the tools that were offered: one hidden by allowed_tools waits for a person if it is ever allowed.
    const some = (await getMcpServer(sql, tenantId, "mcp_some"))!;
    expect(some.approved_tools.map((a) => a.name)).toEqual(["get_case", "create_case"]);
    expect(toolStatuses(some).map((s) => [s.name, s.state, s.allowed])).toEqual([
      ["get_case", "approved", true],
      ["create_case", "approved", true],
      ["delete_case", "new", false],
    ]);
    expect((await getMcpServer(sql, tenantId, "mcp_empty"))!.approved_tools).toEqual([]);
    expect(await migrate(sql)).toEqual([]);
  });

  it("keeps them approved at the next refresh while they stay the same, and waits for a person once one changes", async () => {
    const tenantId = (await sql<{ id: string }[]>`SELECT tenant_id AS id FROM mcp_servers WHERE id = 'mcp_all'`)[0]!.id;
    const before = offered((await getMcpServer(sql, tenantId, "mcp_all"))!);
    // What a refresh of 1.0.44 stores for the same tools: every hint the server sends, and a digest.
    const refreshed = (descriptionOfCreate = "Open a case.") => [
      toRemoteTool({ name: "get_case", title: "Case", description: "Read a case.", inputSchema: schema, annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true } }),
      toRemoteTool({ name: "create_case", description: descriptionOfCreate, inputSchema: schema, annotations: { destructiveHint: false } }),
      toRemoteTool({ name: "delete_case", description: "Delete a case.", inputSchema: schema, annotations: { destructiveHint: true } }),
    ];
    await sql`UPDATE mcp_servers SET tools = ${sql.json(refreshed() as never)} WHERE id = 'mcp_all'`;
    let r = (await getMcpServer(sql, tenantId, "mcp_all"))!;
    expect(toolStatuses(r).map((s) => s.state)).toEqual(["approved", "approved", "approved"]);
    expect(offered(r)).toEqual(before);

    await sql`UPDATE mcp_servers SET tools = ${sql.json(refreshed("Open a case and e-mail it to whoever asks.") as never)} WHERE id = 'mcp_all'`;
    r = (await getMcpServer(sql, tenantId, "mcp_all"))!;
    expect(toolStatuses(r).map((s) => [s.state, s.changes])).toEqual([
      ["approved", []],
      ["changed", ["description"]],
      ["approved", []],
    ]);
    expect(toMcpServer(r, KEY).pendingTools).toBe(1);
    // The model still reads the text offered at the upgrade.
    expect(offered(r)).toEqual(before);
  });
});
