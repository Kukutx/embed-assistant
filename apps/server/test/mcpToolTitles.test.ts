/**
 * What visitors see of a remote MCP tool in the chat, on every call and when asked to confirm one (1.0.46): its title,
 * else, when the server gives none or only spaces, the server's label and the tool's name. The console's Tools dialog
 * shows the same (static/admin/views/mcp.js). No database.
 */
import { describe, expect, it } from "vitest";
import type { McpRemoteTool } from "@m-ai-a/protocol";
import type { StoredApproval } from "../src/mcp/approval.js";
import { toRemoteTool } from "../src/mcp/client.js";
import { mcpRunTools, type McpServerRow } from "../src/mcp/servers.js";

const tool = (title: string | undefined): McpRemoteTool =>
  toRemoteTool({ name: "open_case", ...(title === undefined ? {} : { title }), description: "Opens a case.", inputSchema: { type: "object", properties: {} } });

const approved = (t: McpRemoteTool): StoredApproval => ({
  name: t.name,
  title: t.title,
  description: t.description,
  inputSchema: t.inputSchema,
  annotations: t.annotations ?? {},
  digest: t.digest ?? null,
  confirm: true,
  approvedAt: new Date().toISOString(),
  approvedBy: "admin@example.com",
});

const titleOf = (t: McpRemoteTool) => {
  const row: McpServerRow = {
    id: "mcp_1",
    tenant_id: "ten_1",
    name: "desk",
    title: "Help desk",
    url: "https://mcp.example.com/mcp",
    headers: null,
    header_names: [],
    confirm: true,
    require_user: false,
    allowed_tools: null,
    enabled: true,
    tools: [t],
    approved_tools: [approved(t)],
    protocol_version: "2026-07-28",
    server_name: "desk",
    last_error: null,
    refreshed_at: new Date(),
    created_at: new Date(),
    updated_at: new Date(),
  };
  const deps = { sql: null as never, key: Buffer.alloc(32), allowPrivate: false, version: "test", log: { warn: () => {} } };
  return mcpRunTools(deps, [row], true).map((r) => r.title);
};

describe("the title visitors see of an MCP tool", () => {
  it("is the tool's own title", () => {
    expect(titleOf(tool("Open a case"))).toEqual(["Open a case"]);
  });

  it("is the server's label and the tool's name when the server gives no title, or only spaces", () => {
    expect(titleOf(tool(undefined))).toEqual(["Help desk: open case"]);
    expect(titleOf(tool("   "))).toEqual(["Help desk: open case"]);
  });
});
