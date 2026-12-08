/**
 * Tools of remote MCP servers stay as a person approved them (1.0.44).
 *
 * Each tool the server lists has a digest of its definition (name, title, description, input schema,
 * annotations). A person approves exact tool names at the digests they were shown; the approval keeps
 * the definition, and that is what the model sees. A tool the server adds is off until approved; a tool
 * it changes keeps its approved definition until the change is approved. The server's hints, such as
 * `readOnlyHint`, are kept and shown, never trusted: each approved tool has its own "ask the visitor" setting.
 */
import { createHash } from "node:crypto";
import type { McpApprovedTool, McpRemoteTool, McpToolAnnotations, McpToolStatus } from "@embed-assistant/protocol";
import type { Sql } from "../db/pool.js";
import { inTransaction } from "../db/store.js";
import { iso } from "../lib/time.js";
import type { McpServerRow } from "./servers.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

/** An approval as stored in `mcp_servers.approved_tools` (`approvedAt` as written, normalized when shown). */
export type StoredApproval = McpApprovedTool;

const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;

/** The hints of MCP's ToolAnnotations that are kept; other keys are dropped. */
export function toolAnnotations(raw: unknown): McpToolAnnotations {
  const a = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: McpToolAnnotations = {};
  if (typeof a.title === "string") out.title = a.title.slice(0, 100);
  for (const k of HINTS) if (typeof a[k] === "boolean") out[k] = a[k];
  return out;
}

/** JSON with the keys of every object sorted and no spaces (RFC 8785 for the values tool definitions hold). */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x === undefined ? null : x)).join(",")}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

export interface ToolDefinition {
  name: string;
  title: string | null;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

/** `sha256:<hex>` of the canonical JSON of name, title, description, inputSchema and annotations (docs/mcp.md). */
export const toolDigest = (t: ToolDefinition): string =>
  `sha256:${createHash("sha256")
    .update(canonicalJson({ name: t.name, title: t.title ?? null, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations }), "utf8")
    .digest("hex")}`;

/** A cached tool's hints: those kept since 1.0.44, or for a list cached before, its read-only hint. */
const annotationsOf = (t: McpRemoteTool): McpToolAnnotations => t.annotations ?? (t.readOnly ? { readOnlyHint: true } : {});

/** The digest of a cached tool (worked out for a list cached before 1.0.44). */
export const digestOf = (t: McpRemoteTool): string => t.digest ?? toolDigest({ ...t, annotations: annotationsOf(t) });

export const approvalsOf = (row: Pick<McpServerRow, "approved_tools">): StoredApproval[] => row.approved_tools ?? [];

type Change = McpToolStatus["changes"][number];

/**
 * What differs between a tool as listed now and as approved; [] when it is the same. An approval recorded at
 * the upgrade, or a list cached before it, kept only the read-only hint of the annotations: then only that is compared.
 */
export function changesOf(t: McpRemoteTool, a: StoredApproval): Change[] {
  const full = a.digest !== null && t.digest !== undefined;
  if (full && a.digest === t.digest) return [];
  const out: Change[] = [];
  if ((t.title ?? null) !== (a.title ?? null)) out.push("title");
  if (t.description !== a.description) out.push("description");
  if (canonicalJson(t.inputSchema) !== canonicalJson(a.inputSchema)) out.push("inputSchema");
  const hints = full
    ? canonicalJson(annotationsOf(t)) !== canonicalJson(a.annotations ?? {})
    : (annotationsOf(t).readOnlyHint === true) !== (a.annotations?.readOnlyHint === true);
  if (hints) out.push("annotations");
  return out;
}

const shownApproval = (a: StoredApproval): McpApprovedTool => ({
  name: a.name,
  title: a.title ?? null,
  description: a.description,
  inputSchema: a.inputSchema,
  annotations: a.annotations ?? {},
  digest: a.digest ?? null,
  confirm: a.confirm,
  approvedAt: iso(a.approvedAt),
  approvedBy: a.approvedBy ?? null,
});

const allowedBy = (row: Pick<McpServerRow, "allowed_tools">) => {
  const list = row.allowed_tools ? new Set(row.allowed_tools) : null;
  return (name: string) => !list || list.has(name);
};

/** Every tool of the server, as listed now and as approved: listed ones in the server's order, then removed ones. */
export function toolStatuses(row: McpServerRow): McpToolStatus[] {
  const approved = new Map(approvalsOf(row).map((a) => [a.name, a]));
  const allowed = allowedBy(row);
  const listed = new Set(row.tools.map((t) => t.name));
  const out: McpToolStatus[] = row.tools.map((t) => {
    const a = approved.get(t.name) ?? null;
    const changes = a ? changesOf(t, a) : [];
    const state = !a ? "new" : changes.length ? "changed" : "approved";
    return {
      name: t.name,
      state,
      current: shownTool(t, state),
      approved: a ? shownApproval(a) : null,
      changes,
      allowed: allowed(t.name),
      inUse: Boolean(a) && allowed(t.name) && row.enabled,
    };
  });
  for (const a of approved.values()) {
    if (!listed.has(a.name)) out.push({ name: a.name, state: "removed", current: null, approved: shownApproval(a), changes: [], allowed: allowed(a.name), inUse: false });
  }
  return out;
}

/** A cached tool as answers show it: with its hints, digest and approval. */
export const shownTool = (t: McpRemoteTool, approval: McpRemoteTool["approval"]): McpRemoteTool => ({
  name: t.name,
  title: t.title ?? null,
  description: t.description,
  inputSchema: t.inputSchema,
  readOnly: t.readOnly,
  annotations: annotationsOf(t),
  digest: digestOf(t),
  ...(approval ? { approval } : {}),
});

/** Allowed tools listed now that wait for a person: new, or changed since approved. */
export const pendingCount = (statuses: McpToolStatus[]): number => statuses.filter((s) => (s.state === "new" || s.state === "changed") && s.allowed).length;

/** The server's tools as listed now, each with its approval, and how many wait for a person (McpServer fields). */
export function toolsShown(row: McpServerRow): { tools: McpRemoteTool[]; pendingTools: number } {
  const statuses = toolStatuses(row);
  return { tools: statuses.flatMap((s) => (s.current ? [s.current] : [])), pendingTools: pendingCount(statuses) };
}

/**
 * The tools the model may use, each with its approved definition: approved, still listed by the server, and allowed.
 * A tool the server changed keeps the definition a person approved.
 */
export function approvedInUse(row: McpServerRow): StoredApproval[] {
  const approved = new Map(approvalsOf(row).map((a) => [a.name, a]));
  const allowed = allowedBy(row);
  return row.tools.flatMap((t) => {
    const a = approved.get(t.name);
    return a && allowed(t.name) ? [a] : [];
  });
}

export type ApprovalResult = { row: McpServerRow } | { changed: string[] } | null;

/**
 * Approves exactly these tools at the digests the person was shown, with their "ask the visitor" setting. When one
 * is no longer listed or its digest differs (changed since it was shown), nothing is recorded and their names come
 * back. null when the server does not exist. The row is locked so that a refresh or another approval waits.
 */
export async function approveMcpTools(
  sql: Tx,
  tenantId: string,
  id: string,
  items: { name: string; digest: string; confirm: boolean }[],
  by: string | null,
): Promise<ApprovalResult> {
  return inTransaction(sql, async (tx) => {
    const [row] = await tx<McpServerRow[]>`SELECT * FROM mcp_servers WHERE tenant_id = ${tenantId} AND id = ${id} FOR NO KEY UPDATE`;
    if (!row) return null;
    const listed = new Map(row.tools.map((t) => [t.name, t]));
    const changed = items.filter((i) => {
      const t = listed.get(i.name);
      return !t || digestOf(t) !== i.digest;
    });
    if (changed.length) return { changed: changed.map((i) => i.name) };
    const at = new Date().toISOString();
    const next = new Map(approvalsOf(row).map((a) => [a.name, a]));
    for (const i of items) {
      const t = listed.get(i.name)!;
      next.set(i.name, {
        name: t.name,
        title: t.title ?? null,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: annotationsOf(t),
        // A list cached before 1.0.44 has no stored digest: compared as an approval recorded at the upgrade.
        digest: t.digest ?? null,
        confirm: i.confirm,
        approvedAt: at,
        approvedBy: by,
      });
    }
    const [saved] = await tx<McpServerRow[]>`
      UPDATE mcp_servers SET approved_tools = ${tx.json([...next.values()] as never)}
      WHERE tenant_id = ${tenantId} AND id = ${id} RETURNING *`;
    return { row: saved! };
  });
}
