import { createHmac } from "node:crypto";
import type { Action, ActionInput } from "@m-ai-a/protocol";
import type { Sql } from "../db/pool.js";
import { detachFromAssistants, inTransaction } from "../db/store.js";
import { encrypt } from "../lib/crypto.js";
import { newId } from "../lib/ids.js";
import { iso } from "../lib/time.js";
import { safeFetch } from "../knowledge/safeFetch.js";
import { shownAddress } from "../lib/addresses.js";
import { badRequest } from "../lib/errors.js";
import { isUnreadable, readSecret, SECRET_ORIGIN_CHANGED, SECRET_UNREADABLE, secretMoves, secretOriginChanged } from "../lib/storedSecrets.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

export interface ActionRow {
  id: string;
  tenant_id: string;
  name: string;
  title: string;
  description: string;
  parameters: Record<string, unknown>;
  method: Action["method"];
  url: string;
  headers: string | null;
  header_names: string[];
  confirm: boolean;
  require_user: boolean;
  timeout_ms: number;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

/** `key` reads the stored headers, to say when they cannot be read; without `whole`, only the address's origin (roles without config:write). */
export const toAction = (r: ActionRow, key: Buffer, whole = true): Action => ({
  id: r.id,
  name: r.name,
  title: r.title,
  description: r.description,
  parameters: r.parameters,
  method: r.method,
  url: shownAddress(r.url, whole),
  headerNames: r.header_names,
  headersUnreadable: isUnreadable(key, r.headers),
  confirm: r.confirm,
  requireUser: r.require_user,
  timeoutMs: r.timeout_ms,
  enabled: r.enabled,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

export async function listActions(sql: Tx, tenantId: string, ids?: string[]): Promise<ActionRow[]> {
  return sql<ActionRow[]>`
    SELECT * FROM actions WHERE tenant_id = ${tenantId}
    ${ids ? sql`AND id = ANY(${ids})` : sql``}
    ORDER BY created_at`;
}

export async function getAction(sql: Tx, tenantId: string, id: string): Promise<ActionRow | null> {
  const rows = await sql<ActionRow[]>`SELECT * FROM actions WHERE tenant_id = ${tenantId} AND id = ${id}`;
  return rows[0] ?? null;
}

/** Stable `details[].reason` of an address whose site comes from the arguments, and `code` of a call refused for it (1.0.45). */
export const PLACEHOLDER_IN_HOST = "placeholder_in_host";

/** Where an address goes: scheme, user part, host and port, as a URL parser reads them; null if it cannot be read. */
function siteOf(url: string): string | null {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.username}:${u.password}@${u.host}`;
  } catch {
    return null;
  }
}

/** Whether the arguments move the address, as a call fills them: filled with two different values, the sites differ. */
function argumentsMoveSite(url: string): boolean {
  const names = [...url.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!);
  if (!names.length) return false;
  const site = (v: string) => siteOf(buildActionRequest("POST", url, Object.fromEntries(names.map((n) => [n, v]))).url);
  const one = site("1");
  return one === null || one !== site("2");
}

/**
 * Whether the text of an address has a `{` before its path: in the scheme, or in the site, which runs from after
 * `scheme:` and any slashes or backslashes to the next `/`, `\`, `?` or `#`. This also finds a placeholder that the
 * URL parser hides once filled (behind a percent-encoded character the host drops, such as `%EF%B8%8{x}`).
 * Tabs and line breaks are left out first, as the URL parser does, so `https:/<tab>/{x}` is read as `https://{x}`.
 */
const placeholderBeforePath = (url: string): boolean =>
  /^[^:/?#\\]*:?[/\\]*[^/\\?#]*/.exec(url.replace(/[\t\n\r]/g, ""))![0].includes("{");

/**
 * Whether an address takes its scheme, host, port or user part from a `{placeholder}`: the model fills it, so a visitor
 * who steers the model would choose where the action calls. Placeholders in the path and query are fine. Decided as
 * text and as the call reads it (`https:///{host}` too).
 */
export const placeholderInHost = (url: string): boolean => placeholderBeforePath(url) || argumentsMoveSite(url);

/** Refuses such an address (400 `placeholder_in_host` at `url`). */
function assertOwnHost(url: string): void {
  if (!placeholderInHost(url)) return;
  const message = "the address takes its site from the arguments, so the model would choose where the action calls: write the site in the address (placeholders may stay in the path and query)";
  throw badRequest(message, [{ path: "url", message, code: "custom", reason: PLACEHOLDER_IN_HOST }]);
}

export async function createAction(sql: Tx, key: Buffer, tenantId: string, a: ActionInput): Promise<ActionRow> {
  const names = Object.keys(a.headers);
  assertOwnHost(a.url);
  const rows = await sql<ActionRow[]>`
    INSERT INTO actions (id, tenant_id, name, title, description, parameters, method, url, headers, header_names,
                         confirm, require_user, timeout_ms, enabled)
    VALUES (${newId("act")}, ${tenantId}, ${a.name}, ${a.title}, ${a.description}, ${sql.json(a.parameters as never)},
            ${a.method}, ${a.url}, ${names.length ? encrypt(key, JSON.stringify(a.headers)) : null}, ${names},
            ${a.confirm}, ${a.requireUser}, ${a.timeoutMs}, ${a.enabled})
    RETURNING *`;
  return rows[0]!;
}

export async function updateAction(sql: Tx, key: Buffer, tenantId: string, id: string, p: Partial<ActionInput>): Promise<ActionRow | null> {
  // Read and write under a row lock, in one transaction (the caller's, or a new one): a save that began meanwhile waits,
  // then reads this one's values instead of writing back what it read before. NO KEY UPDATE, not FOR UPDATE: the id
  // never changes, and a row that refers to this one (a foreign key takes FOR KEY SHARE) need not wait.
  return inTransaction(sql, async (tx) => {
    const [c] = await tx<ActionRow[]>`SELECT * FROM actions WHERE tenant_id = ${tenantId} AND id = ${id} FOR NO KEY UPDATE`;
    if (!c) return null;
    // A new address only: an action saved so before can still be renamed or turned off (it is not called meanwhile).
    if (p.url !== undefined) assertOwnHost(p.url);
    // Saved headers (credentials) go only to the origin they were saved for: another one needs them again.
    if (p.url !== undefined && p.headers === undefined && c.headers && secretMoves(c.url, p.url)) throw secretOriginChanged("headers", "headers", c.url);
    const headers = p.headers !== undefined ? (Object.keys(p.headers).length ? encrypt(key, JSON.stringify(p.headers)) : null) : c.headers;
    const headerNames = p.headers !== undefined ? Object.keys(p.headers) : c.header_names;
    const rows = await tx<ActionRow[]>`
      UPDATE actions SET
        name = ${p.name ?? c.name}, title = ${p.title ?? c.title}, description = ${p.description ?? c.description},
        parameters = ${tx.json((p.parameters ?? c.parameters) as never)}, method = ${p.method ?? c.method}, url = ${p.url ?? c.url},
        headers = ${headers}, header_names = ${headerNames}, confirm = ${p.confirm ?? c.confirm},
        require_user = ${p.requireUser ?? c.require_user}, timeout_ms = ${p.timeoutMs ?? c.timeout_ms},
        enabled = ${p.enabled ?? c.enabled}, updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${id}
      RETURNING *`;
    return rows[0] ?? null;
  });
}

/** Deletes it and takes it off the assistants that use it (a new version of each, by `by`). */
export async function deleteAction(sql: Tx, tenantId: string, id: string, by: string | null = null): Promise<boolean> {
  return inTransaction(sql, async (tx) => {
    const [gone] = await tx<{ name: string }[]>`DELETE FROM actions WHERE tenant_id = ${tenantId} AND id = ${id} RETURNING name`;
    if (gone) await detachFromAssistants(tx, tenantId, "action_ids", id, { by, note: `Removed with the deleted action "${gone.name}"` });
    return !!gone;
  });
}

export interface ActionCaller {
  subjectId: string;
  subjectKind: "anonymous" | "user";
  name?: string | null | undefined;
  email?: string | null | undefined;
  groups?: string[] | undefined;
  conversationId?: string | undefined;
}

export interface ActionOutcome {
  status: number;
  isError: boolean;
  output: string;
  durationMs: number;
  /**
   * Not called: its saved headers, or the widget's identity secret that signs it, cannot be read; or (1.0.45) its
   * address takes its site from the arguments (saved before that was refused), or the call would take its saved headers
   * to another site.
   */
  code?: typeof SECRET_UNREADABLE | typeof PLACEHOLDER_IN_HOST | typeof SECRET_ORIGIN_CHANGED;
}

const MAX_OUTPUT = 16_000;

/** Build the outgoing request: `{name}` path placeholders, then query (GET/DELETE) or JSON body. */
export function buildActionRequest(method: string, template: string, args: Record<string, unknown>): { url: string; body: string | undefined } {
  const rest: Record<string, unknown> = { ...args };
  const url = template.replace(/\{([A-Za-z0-9_]+)\}/g, (_, name: string) => {
    const v = rest[name];
    delete rest[name];
    return encodeURIComponent(v === undefined || v === null ? "" : String(v));
  });
  if (method === "GET" || method === "DELETE") {
    const u = new URL(url);
    for (const [k, v] of Object.entries(rest)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) v.forEach((x) => u.searchParams.append(k, typeof x === "object" ? JSON.stringify(x) : String(x)));
      else u.searchParams.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    }
    return { url: u.toString(), body: undefined };
  }
  return { url, body: JSON.stringify(rest) };
}

/**
 * Call an action endpoint. Every request is signed so the receiver can verify it
 * came from this assistant: `GA-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<METHOD>.<url>.<GA-User-Id>.<body>")>`,
 * where the secret is the widget's identity secret (the host backend already has it). The user id
 * part is empty when no user is forwarded, so a captured request cannot be replayed as another user.
 */
export async function callAction(
  a: ActionRow,
  args: Record<string, unknown>,
  o: {
    key: Buffer;
    signingSecret: string | null;
    /** The widget's identity secret is stored but cannot be read: nothing is sent unsigned. */
    signingUnreadable?: boolean;
    caller: ActionCaller;
    allowPrivate: boolean;
    log?: { warn: (obj: object, msg: string) => void };
  },
): Promise<ActionOutcome> {
  const started = Date.now();
  // Saved before 1.0.45 with the site in the arguments: the model would choose where it calls.
  const placeholderRefused: ActionOutcome = { status: 0, isError: true, output: "Not called: the action's address takes its site from the arguments. An administrator must write the site in the address.", durationMs: 0, code: PLACEHOLDER_IN_HOST };
  if (argumentsMoveSite(a.url)) return placeholderRefused;
  // A secret saved under another SECRET_KEY (logged once where it was read): not called without it.
  const notCalled = (output: string): ActionOutcome => ({ status: 0, isError: true, output, durationMs: 0, code: SECRET_UNREADABLE });
  if (o.signingUnreadable) return notCalled("The widget's identity secret cannot be read (it was saved under another SECRET_KEY): an administrator must rotate it.");
  const sealed = a.headers ? readSecret(o.key, a.headers, { kind: "action", id: a.id, tenantId: a.tenant_id }, o.log) : null;
  if (a.headers && sealed === null) return notCalled("The action's saved headers cannot be read (they were saved under another SECRET_KEY): an administrator must enter them again.");
  const { url, body } = buildActionRequest(a.method, a.url, args);
  // Saved headers go only to the site of the saved address, whatever the arguments (a second guard to the one above).
  if (sealed && secretMoves(a.url, url)) {
    return { status: 0, isError: true, output: "Not called: the arguments put the address on another site than the action's own, where its saved headers are not sent.", durationMs: 0, code: SECRET_ORIGIN_CHANGED };
  }
  // A placeholder the parser hides in the site, after the guard above, which says more for an action with headers.
  if (placeholderBeforePath(a.url)) return placeholderRefused;
  const headers: Record<string, string> = sealed ? (JSON.parse(sealed) as Record<string, string>) : {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (o.caller.conversationId) headers["ga-conversation-id"] = o.caller.conversationId;
  if (a.require_user && o.caller.subjectKind === "user") {
    headers["ga-user-id"] = o.caller.subjectId;
    if (o.caller.email) headers["ga-user-email"] = o.caller.email;
    if (o.caller.name) headers["ga-user-name"] = encodeURIComponent(o.caller.name);
    if (o.caller.groups?.length) headers["ga-user-groups"] = o.caller.groups.join(",");
  }
  if (o.signingSecret) {
    const t = Math.floor(Date.now() / 1000);
    const mac = createHmac("sha256", o.signingSecret).update(`${t}.${a.method}.${url}.${headers["ga-user-id"] ?? ""}.${body ?? ""}`).digest("hex");
    headers["ga-signature"] = `t=${t},v1=${mac}`;
  }
  // Sites built before 1.0.45 read these headers as ea-...: sent under both names (alias until 1.0.48).
  for (const k of ["conversation-id", "user-id", "user-email", "user-name", "user-groups", "signature"]) {
    if (headers[`ga-${k}`] !== undefined) headers[`ea-${k}`] = headers[`ga-${k}`]!; // alias until 1.0.48
  }
  try {
    const res = await safeFetch(url, {
      allowPrivate: o.allowPrivate,
      method: a.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      timeoutMs: a.timeout_ms,
      maxBytes: 1024 * 1024,
      accept: "application/json, text/plain;q=0.9, */*;q=0.5",
      userAgent: "m-ai-a-action/1.0",
    });
    const isError = res.status >= 400;
    let output = res.body.trim();
    if (/json/i.test(res.contentType)) {
      try {
        output = JSON.stringify(JSON.parse(output));
      } catch {
        /* keep raw */
      }
    }
    if (output.length > MAX_OUTPUT) output = `${output.slice(0, MAX_OUTPUT)}… (truncated)`;
    return { status: res.status, isError, output: isError ? `HTTP ${res.status}: ${output.slice(0, 2000)}` : output, durationMs: Date.now() - started };
  } catch (err) {
    return { status: 0, isError: true, output: `request failed: ${(err as Error).message}`, durationMs: Date.now() - started };
  }
}
