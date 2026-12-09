import type { Context, Hono } from "hono";
import { z } from "zod";
import { ErrorCode, MCP_APPROVE_MAX, McpServer, McpServerInput, McpServerPatch, McpToolApprovalInput, McpToolReview } from "@m-ai-a/protocol";
import { can, seesWholeAddress, WHOLE_ADDRESS_NOTE } from "../../auth/permissions.js";
import { ApiError, conflictBecause, forbidden, notFound } from "../../lib/errors.js";
import { approveMcpTools, toolStatuses } from "../../mcp/approval.js";
import { McpClient } from "../../mcp/client.js";
import { toolResultText } from "../../mcp/protocol.js";
import {
  createMcpServer,
  deleteMcpServer,
  getMcpServer,
  listMcpServers,
  refreshMcpServer,
  toMcpServer,
  updateMcpServer,
  describeError,
  mcpHeaders,
  mcpProblem,
  type McpDeps,
} from "../../mcp/servers.js";
import { actorName, param, route } from "../define.js";
import type { AppEnv, Services } from "../env.js";
import { maskSecrets } from "../../lib/secrets.js";

const tid = (c: Context<AppEnv>) => c.get("tenantId");

/** Who may approve tools: a person signed in to the console whose role may change the configuration (Owner, Admin). An API key reads only. */
function approveBlocked(c: Context<AppEnv>): McpToolReview["approveBlocked"] {
  const actor = c.get("actor");
  if (actor.type !== "user") return "person_only";
  return can(actor.role, "config:write") ? null : "permission";
}

const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === "23505";

const McpToolTest = z.object({ tool: z.string().min(1).max(128), arguments: z.record(z.string(), z.unknown()).default({}) });
const McpToolTestResult = z.object({
  isError: z.boolean(),
  output: z.string(),
  /** When the server could not be called (1.0.42); absent when the tool itself answered. */
  code: z.enum(["unreachable", "timeout", "http_error", "tls", "blocked_address", "bad_response", "secret_unreadable"]).optional(),
  /** The HTTP status, for `http_error`. */
  status: z.number().int().optional(),
  durationMs: z.number().int(),
});

export function adminMcpRoutes(app: Hono<AppEnv>, s: Services): void {
  const { sql } = s;
  const A = "Admin";
  const deps: McpDeps = { sql, key: s.secretsKey, allowPrivate: s.cfg.OUTBOUND_ALLOW_PRIVATE_NETWORKS, version: s.version, log: s.log };

  route(app, { method: "get", path: "/v1/admin/mcp-servers", tag: A, summary: "List remote MCP servers", description: WHOLE_ADDRESS_NOTE, auth: "admin", response: { status: 200, schema: z.array(McpServer) } },
    async (c) => c.json((await listMcpServers(sql, tid(c))).map((r) => toMcpServer(r, s.secretsKey, seesWholeAddress(c.get("actor").role)))));

  route(app, {
      method: "post", path: "/v1/admin/mcp-servers", tag: A, summary: "Connect a remote MCP server",
      description:
        "Its tools become available to assistants that list it in mcpServerIds, named `<name>__<tool>`. " +
        "Streamable HTTP, protocol 2026-07-28 with fallback to 2025-03-26..2025-11-25. The tool list is fetched now and refreshed every few hours.",
      auth: "admin", body: McpServerInput, response: { status: 201, schema: McpServer },
    },
    async (c, { body }) => {
      try {
        const row = await createMcpServer(sql, s.secretsKey, tid(c), body);
        return c.json(toMcpServer(await refreshMcpServer(deps, row), s.secretsKey), 201);
      } catch (err) {
        if (isUniqueViolation(err)) throw conflictBecause(`an MCP server named "${body.name}" already exists`, "name_taken");
        throw err;
      }
    });

  route(app, { method: "get", path: "/v1/admin/mcp-servers/{id}", tag: A, summary: "Get an MCP server", description: WHOLE_ADDRESS_NOTE, auth: "admin", response: { status: 200, schema: McpServer } },
    async (c) => {
      const row = await getMcpServer(sql, tid(c), param(c, "id"));
      if (!row) throw notFound("MCP server");
      return c.json(toMcpServer(row, s.secretsKey, seesWholeAddress(c.get("actor").role)));
    });

  route(app, {
      method: "patch", path: "/v1/admin/mcp-servers/{id}", tag: A, summary: "Update an MCP server",
      description: "Leave out `headers` to keep the saved ones; `{}` removes them. Saved headers are sent only to the origin they were saved for: a `url` on another origin without `headers` is a 400 with `details[].reason: \"secret_origin_changed\"` at `headers` (1.0.45).",
      auth: "admin", body: McpServerPatch, response: { status: 200, schema: McpServer },
    },
    async (c, { body }) => {
      try {
        const patch = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
        const row = await updateMcpServer(sql, s.secretsKey, tid(c), param(c, "id"), patch);
        if (!row) throw notFound("MCP server");
        const reconnect = body.url !== undefined || body.headers !== undefined;
        return c.json(toMcpServer(reconnect ? await refreshMcpServer(deps, row) : row, s.secretsKey));
      } catch (err) {
        if (isUniqueViolation(err)) throw conflictBecause("an MCP server with that name already exists", "name_taken");
        throw err;
      }
    });

  route(app, { method: "delete", path: "/v1/admin/mcp-servers/{id}", tag: A, summary: "Remove an MCP server", auth: "admin", response: { status: 204 } },
    async (c) => {
      if (!(await deleteMcpServer(sql, tid(c), param(c, "id"), actorName(c)))) throw notFound("MCP server");
      return c.body(null, 204);
    });

  route(app, { method: "post", path: "/v1/admin/mcp-servers/{id}/refresh", tag: A, summary: "Reconnect and reload the tool list", auth: "admin", response: { status: 200, schema: McpServer } },
    async (c) => {
      const row = await getMcpServer(sql, tid(c), param(c, "id"));
      if (!row) throw notFound("MCP server");
      return c.json(toMcpServer(await refreshMcpServer(deps, row), s.secretsKey));
    });

  const review = (c: Context<AppEnv>, row: Parameters<typeof toolStatuses>[0]): McpToolReview => {
    const blocked = approveBlocked(c);
    return { canApprove: blocked === null, approveBlocked: blocked, maxPerApproval: MCP_APPROVE_MAX, tools: toolStatuses(row) };
  };

  route(app, {
      method: "get", path: "/v1/admin/mcp-servers/{id}/tools", tag: A, summary: "The server's tools, as listed now and as approved",
      description:
        "A tool is offered to assistants only while it is approved as the server lists it now (`inUse`), and the model sees that definition (name, title, description, input schema). " +
        "`state`: `approved`; `new`, never approved (not offered); `changed`, listed now with another definition (not offered until a person approves the change); " +
        "`removed`, approved but no longer listed (not offered). `current.warnings` says what the refresh noticed (invisible characters removed, a repeated name, a schema that cannot be checked). " +
        "`canApprove` says whether the caller may approve: API keys read only (`approveBlocked: person_only`); `maxPerApproval` is the most tools one approval may name.",
      auth: "admin", response: { status: 200, schema: McpToolReview },
    },
    async (c) => {
      const row = await getMcpServer(sql, tid(c), param(c, "id"));
      if (!row) throw notFound("MCP server");
      return c.json(review(c, row));
    });

  route(app, {
      method: "post", path: "/v1/admin/mcp-servers/{id}/approve", tag: A, summary: "Approve tools as they are listed now",
      description:
        "Approves exactly the tools named, at the `digest` each had when shown (from `GET .../tools` or the server's `tools`), with `confirm`: " +
        "whether the visitor is asked before each call (default on; the server's read-only hint is not trusted, so a tool runs unasked only when a person sets it off here). " +
        "An approval never covers another tool, one the server adds later included. Approving an approved tool again changes its `confirm`. " +
        "Only a person signed in to the console as Owner or Admin may approve: an API key gets 403 with `reason: person_only`. " +
        "When a tool is no longer listed or changed since it was shown, 409 with `reason: changed` and `tools` (their names), and nothing is approved. " +
        "Audited with every tool named, its digest and `confirm`; `approvedBy` is the person's e-mail address (their user id when they have none).",
      auth: "admin", body: McpToolApprovalInput, response: { status: 200, schema: McpToolReview },
    },
    async (c, { body }) => {
      if (approveBlocked(c) === "person_only") {
        throw forbidden("only a person signed in to the console can approve tools, not an API key", { reason: "person_only" });
      }
      const actor = c.get("actor");
      const done = await approveMcpTools(sql, tid(c), param(c, "id"), body.tools, actor.email ?? actor.id);
      if (!done) throw notFound("MCP server");
      if ("changed" in done) throw conflictBecause("these tools changed since they were shown, or are no longer listed: nothing was approved", "changed", { tools: done.changed });
      // The audit keeps each tool as approved, `confirm` included when the request left it out, and all of them.
      c.set("auditChanges", { tools: body.tools });
      return c.json(review(c, done.row));
    });

  route(app, { method: "post", path: "/v1/admin/mcp-servers/{id}/test", tag: A, summary: "Call one of the server's tools", auth: "admin", body: McpToolTest, response: { status: 200, schema: McpToolTestResult } },
    async (c, { body }) => {
      const row = await getMcpServer(sql, tid(c), param(c, "id"));
      if (!row) throw notFound("MCP server");
      const started = Date.now();
      try {
        const client = new McpClient({ url: row.url, headers: mcpHeaders(deps, row), allowPrivate: deps.allowPrivate, clientVersion: s.version });
        const r = await client.callTool(body.tool, body.arguments, AbortSignal.timeout(30_000));
        return c.json({ isError: Boolean(r.isError), output: toolResultText(r), durationMs: Date.now() - started });
      } catch (err) {
        const p = mcpProblem(err, deps.allowPrivate);
        // Headers that cannot be read are logged once, not at every test.
        if (p.code !== "secret_unreadable") s.log.warn({ server: row.id, code: p.code, err: maskSecrets(describeError(err)).slice(0, 500) }, "MCP tool test failed");
        return c.json({ isError: true, output: p.message, code: p.code, ...(p.status ? { status: p.status } : {}), durationMs: Date.now() - started });
      }
    });
}
