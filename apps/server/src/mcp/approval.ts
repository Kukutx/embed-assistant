/**
 * Tools of remote MCP servers stay as a person approved them (1.0.45).
 *
 * Each tool the server lists has a digest of its definition (name, title, description, input schema,
 * annotations). A person approves exact tool names at the digests they were shown; the approval keeps
 * the definition, and that is what the model sees. A tool the server adds, or changes after its approval,
 * is off until a person approves it as listed now. The server's hints, such as `readOnlyHint`, are kept and
 * shown, never trusted: each approved tool has its own "ask the visitor" setting.
 */
import { createHash } from "node:crypto";
import type { McpApprovedTool, McpRemoteTool, McpToolAnnotations, McpToolStatus } from "@m-ai-a/protocol";
import type { Sql } from "../db/pool.js";
import { inTransaction } from "../db/store.js";
import { iso } from "../lib/time.js";
import type { McpServerRow } from "./servers.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

/**
 * An approval as stored in `mcp_servers.approved_tools` (`approvedAt` as written, normalized when shown). Migration 055
 * leaves out the digest of one it cleaned: approvalsOf works it out again.
 */
export type StoredApproval = Omit<McpApprovedTool, "digest"> & { digest?: string | null };

const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;

/** At most `max` UTF-16 code units, never ending in half of a pair (Postgres refuses a lone surrogate). */
export function cut(s: string, max: number): string {
  const out = s.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out;
}

/**
 * Characters a person does not see: format characters (Unicode category Cf: zero-width characters, direction marks,
 * the tag block U+E0000–E007F…) and the other default-ignorable code points of the Unicode standard, which are drawn
 * as nothing (variation selectors U+FE00–FE0F and U+E0100–E01EF, the combining grapheme joiner, Hangul fillers…).
 * They can carry text a person reviewing a tool does not see. Marks that show, such as accents, are kept. Migration
 * 055 does the same to stored tools (047 removed Cf).
 */
const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * Line and paragraph separators (U+2028, U+2029): a line break to the model, nothing where the console shows text on
 * one line, and two of them can tell bits apart. They become plain line feeds.
 */
const SEPARATORS = /[\u2028\u2029]/g;

const shown = (s: string) => s.replace(HIDDEN, "").replace(SEPARATORS, "\n");

/** The value with invisible characters removed, and separators made line feeds, in every string and object key. */
export function withoutHidden<T>(v: T): T {
  if (typeof v === "string") return shown(v) as T;
  if (Array.isArray(v)) return v.map(withoutHidden) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [shown(k), withoutHidden(x)])) as T;
  return v;
}

/** The hints of MCP's ToolAnnotations that are kept; other keys are dropped. */
export function toolAnnotations(raw: unknown): McpToolAnnotations {
  const a = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: McpToolAnnotations = {};
  if (typeof a.title === "string") out.title = cut(a.title, 100);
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

/** A cached tool's hints: those kept since 1.0.45, or for a list cached before, its read-only hint. */
const annotationsOf = (t: McpRemoteTool): McpToolAnnotations => t.annotations ?? (t.readOnly ? { readOnlyHint: true } : {});

/** The digest of a cached tool (worked out for a list cached before 1.0.45). */
export const digestOf = (t: McpRemoteTool): string => t.digest ?? toolDigest({ ...t, annotations: annotationsOf(t) });

/** JSON of the texts, to tell whether removing invisible characters changed any. */
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * A cached tool as a refresh keeps it now. A list an older release cached (also during an upgrade, from a server
 * still on that release) may hold invisible characters: they are removed and the tool marked `hidden_characters`.
 * The digest is that of the texts kept, worked out again when they changed here or in migration 055 (which leaves it
 * out). A list cached before 1.0.45 has neither hints nor a digest, and keeps it so.
 */
export function keptTool(t: McpRemoteTool): McpRemoteTool {
  const texts = { name: t.name, title: t.title ?? null, description: t.description, inputSchema: t.inputSchema, ...(t.annotations ? { annotations: t.annotations } : {}) };
  const kept = withoutHidden(texts);
  const changed = !same(kept, texts);
  if (!changed && (t.digest !== undefined || !t.annotations)) return t;
  const warnings = changed && !t.warnings?.includes("hidden_characters") ? [...(t.warnings ?? []), "hidden_characters" as const] : t.warnings;
  return {
    ...t,
    ...kept,
    ...(kept.annotations ? { digest: toolDigest({ ...kept, annotations: kept.annotations }) } : {}),
    ...(warnings ? { warnings } : {}),
  };
}

/**
 * An approval as the model may read it: without invisible characters (one made by an older release may hold some).
 * Its digest is then that of the definition kept; null (recorded at the upgrade to 1.0.45) stays null.
 */
function keptApproval(a: StoredApproval): StoredApproval {
  const texts = { name: a.name, title: a.title ?? null, description: a.description, inputSchema: a.inputSchema, annotations: a.annotations ?? {} };
  const kept = withoutHidden(texts);
  if (same(kept, texts) && a.digest !== undefined) return a;
  return { ...a, ...kept, digest: a.digest === null ? null : toolDigest(kept) };
}

export const approvalsOf = (row: Pick<McpServerRow, "approved_tools">): StoredApproval[] => (row.approved_tools ?? []).map(keptApproval);

/**
 * The tools the server lists (keptTool), the first of each name only and none without a name. A refresh keeps only
 * the first already; a list an older release cached (after a rollback) may still repeat a name.
 */
export function listedTools(row: Pick<McpServerRow, "tools">): McpRemoteTool[] {
  const seen = new Set<string>();
  return row.tools.map(keptTool).filter((t) => t.name && !seen.has(t.name) && seen.add(t.name));
}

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

/**
 * Every tool of the server, as listed now and as approved: listed ones in the server's order, then removed ones.
 * A tool is in use only while it is approved as listed now (not changed), allowed, and the server enabled: the model
 * is offered exactly these (approvedInUse).
 */
export function toolStatuses(row: McpServerRow): McpToolStatus[] {
  const approved = new Map(approvalsOf(row).map((a) => [a.name, a]));
  const allowed = allowedBy(row);
  const listed = listedTools(row);
  const names = new Set(listed.map((t) => t.name));
  const out: McpToolStatus[] = listed.map((t) => {
    const a = approved.get(t.name) ?? null;
    const changes = a ? changesOf(t, a) : [];
    const state = !a ? "new" : changes.length ? "changed" : "approved";
    const inUse = state === "approved" && allowed(t.name) && row.enabled;
    return {
      name: t.name,
      state,
      current: shownTool(t, state, inUse ? row.confirm && a!.confirm : undefined),
      approved: a ? shownApproval(a) : null,
      changes,
      allowed: allowed(t.name),
      inUse,
    };
  });
  for (const a of approved.values()) {
    if (!names.has(a.name)) out.push({ name: a.name, state: "removed", current: null, approved: shownApproval(a), changes: [], allowed: allowed(a.name), inUse: false });
  }
  return out;
}

/** A cached tool as answers show it: with its hints, digest, approval, whether a call asks (in use only) and warnings. */
export const shownTool = (t: McpRemoteTool, approval: McpRemoteTool["approval"], confirm?: boolean): McpRemoteTool => ({
  name: t.name,
  title: t.title ?? null,
  description: t.description,
  inputSchema: t.inputSchema,
  readOnly: t.readOnly,
  annotations: annotationsOf(t),
  digest: digestOf(t),
  ...(approval ? { approval } : {}),
  ...(confirm !== undefined ? { confirm } : {}),
  ...(t.warnings?.length ? { warnings: t.warnings } : {}),
});

/** Allowed tools listed now that wait for a person: new, or changed since approved. */
export const pendingCount = (statuses: McpToolStatus[]): number => statuses.filter((s) => (s.state === "new" || s.state === "changed") && s.allowed).length;

/** The server's tools as listed now, each with its approval, and how many wait for a person (McpServer fields). */
export function toolsShown(row: McpServerRow): { tools: McpRemoteTool[]; pendingTools: number } {
  const statuses = toolStatuses(row);
  return { tools: statuses.flatMap((s) => (s.current ? [s.current] : [])), pendingTools: pendingCount(statuses) };
}

/**
 * The tools the model may use, each with its approved definition: those in use (toolStatuses), so the console and
 * the model never disagree. A tool the server changed is off until a person approves the change.
 */
export const approvedInUse = (row: McpServerRow): McpApprovedTool[] => toolStatuses(row).flatMap((s) => (s.inUse && s.approved ? [s.approved] : []));

export type ApprovalResult = { row: McpServerRow } | { changed: string[] } | null;

/**
 * Approves exactly these tools at the digests the person was shown, with their "ask the visitor" setting. When one
 * is no longer listed or its digest differs (changed since it was shown), nothing is recorded and their names come
 * back. null when the server does not exist. The row is locked so that a refresh or another approval waits.
 * `by` names the person in a way that does not change with their display name (e-mail, else user id).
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
    const listed = new Map(listedTools(row).map((t) => [t.name, t]));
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
        // A list cached before 1.0.45 has no stored digest: compared as an approval recorded at the upgrade.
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
