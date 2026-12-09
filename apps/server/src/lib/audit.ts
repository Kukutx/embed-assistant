/**
 * Audit log: an append-only record of every successful change made through
 * the admin API, plus sensitive reads (conversation exports).
 *
 * Entries are written by one middleware, so new admin routes are covered
 * without extra code. The request body is stored as the "changes", with
 * secret values redacted and long text shortened, unless the route sets its
 * own (`auditChanges`, stored as given). Entries can be listed via
 * `GET /v1/admin/audit-log` and streamed to a SIEM with the `audit.recorded`
 * webhook event. There is no API to edit or delete them; the retention job
 * removes entries older than AUDIT_RETENTION_DAYS.
 */
import type { MiddlewareHandler } from "hono";
import type { AuditEvent } from "@m-ai-a/protocol";
import type { Sql } from "../db/pool.js";
import type { AppEnv, Services } from "../http/env.js";
import { emitWebhook } from "../webhooks/webhooks.js";
import { newId } from "./ids.js";
import { activeTraceIds } from "./telemetry.js";

type Tx = Sql | import("postgres").TransactionSql<{}>;

const VERBS: Record<string, string> = { POST: "create", PUT: "upsert", PATCH: "update", DELETE: "delete", GET: "read" };

/**
 * Names for routes whose generic name would be unclear. Keys are `METHOD route` below /v1/admin;
 * values are a name, or [name, path parameter that identifies the target].
 */
const NAMED: Record<string, string | [string, string]> = {
  "POST /sources/:id/files": "documents.upload",
  "DELETE /subjects/:subjectId": "subjects.erase",
  "DELETE /keys/:id": "keys.revoke",
  "GET /conversations/export": "conversations.export",
  "POST /logout": "auth.logout",
  "POST /evals/:id/runs": "evals.run",
  "POST /insights/topics": "insights.analyze-topics",
  "POST /evals/:id/cases": "eval-cases.create",
  "PATCH /evals/:id/cases/:caseId": "eval-cases.update",
  "DELETE /evals/:id/cases/:caseId": "eval-cases.delete",
  "POST /assistants/:id/versions/:version/restore": ["assistants.restore-version", "id"],
  "DELETE /subjects/:subjectId/memories": ["memories.erase", "subjectId"],
  "POST /assistants/preview": "assistants.preview",
  // Checks and imports under a collection, not new resources (else "test.create", "import.create").
  "POST /model-connections/test": "model-connections.test",
  "POST /model-connections/models": "model-connections.list-models",
  "POST /sources/test-api": "sources.test",
  "POST /sources/test-feed": "sources.test",
  "PATCH /assistants/:id/suggestions/:itemId": ["assistants.hide-suggestion", "id"],
  "POST /sources/:id/answers/import": ["answers.import", "id"],
  // A person confirms a readiness item of the widget, or withdraws it (the check is in the body).
  "POST /widgets/:id/readiness/confirm": ["readiness.confirm", "id"],
  "POST /widgets/:id/readiness/withdraw": ["readiness.withdraw", "id"],
  // Console accounts: the target is the person.
  "POST /users/:id/unlock": ["users.unlocked", "id"],
  "DELETE /users/:id/second-factors": ["users.second-factor-reset", "id"],
  "PUT /me/password": "auth.password-changed",
  "POST /me/totp": "auth.second-factor-setup",
  "POST /me/totp/confirm": "auth.second-factor-added",
  "DELETE /me/totp": "auth.second-factor-removed",
  "POST /me/recovery-codes": "auth.recovery-codes-generated",
  "DELETE /me/sessions": "auth.sessions-ended",
  "POST /me/passkeys/options": "auth.second-factor-setup",
  "POST /me/passkeys": "auth.second-factor-added",
  "PATCH /me/passkeys/:id": "auth.passkey-renamed",
  "DELETE /me/passkeys/:id": "auth.second-factor-removed",
};

/**
 * Requests that change nothing but are recorded because they run a model: who ran them and when is
 * kept, not the request body, which holds questions the route itself never stores.
 */
const BODY_NOT_RECORDED = new Set([
  "POST /assistants/preview",
  // A person's own sign-in: passwords and codes.
  "PUT /me/password",
  "POST /me/totp",
  "POST /me/totp/confirm",
  "DELETE /me/totp",
  "POST /me/recovery-codes",
  "POST /me/passkeys/options",
  "POST /me/passkeys",
  "DELETE /me/passkeys/:id",
]);

/** Sensitive reads that are audited like changes. */
const AUDITED_READS = new Set(["GET /conversations/export"]);

export interface AuditAction {
  action: string;
  targetType: string;
  /** Name of the path parameter that identifies the target, if any. */
  targetParam: string | null;
}

/**
 * Derive a stable dotted action name from a route:
 * `PATCH /v1/admin/widgets/:id` -> `widgets.update`,
 * `POST /v1/admin/widgets/:id/rotate-secret` -> `widgets.rotate-secret`,
 * `PUT /v1/admin/sources/:id/documents` -> `documents.upsert`.
 */
export function auditAction(method: string, routePath: string): AuditAction | null {
  if (!routePath.startsWith("/v1/admin/")) return null;
  const rel = routePath.slice("/v1/admin".length);
  const key = `${method} ${rel}`;
  if (method === "GET" && !AUDITED_READS.has(key)) return null;
  const segs = rel.split("/").filter(Boolean);
  const params = segs.filter((x) => x.startsWith(":"));
  const lastParam = params.length ? params[params.length - 1]!.slice(1) : null;
  const named = NAMED[key];
  if (named) {
    const [action, target] = typeof named === "string" ? [named, lastParam] : named;
    return { action, targetType: action.split(".")[0]!, targetParam: target };
  }
  const last = segs[segs.length - 1]!;
  const prev = segs[segs.length - 2];
  // An operation on one resource: POST /things/:id/<operation>.
  if (method === "POST" && !last.startsWith(":") && prev?.startsWith(":")) {
    const resource = segs[segs.length - 3]!;
    return { action: `${resource}.${last}`, targetType: resource, targetParam: lastParam };
  }
  const resource = [...segs].reverse().find((x) => !x.startsWith(":"))!;
  const verb = VERBS[method] ?? method.toLowerCase();
  // Only a trailing parameter names the target; `PUT /sources/:id/documents` targets a new document.
  return { action: `${resource}.${verb}`, targetType: resource, targetParam: last.startsWith(":") ? last.slice(1) : null };
}

/**
 * Names of fields that hold a secret. A token only as the name's last word (`token`, `userToken`, `api_token`,
 * `X-Auth-Token`): `inputTokens`, `firstTokenMs` or `dailyTokenBudget` count or limit tokens and stay readable.
 * `current` is the password sent to change it.
 */
const SECRET_KEY = /secret|token$|password|passwd|authorization|api[-_]?key|credential|cookie|private[-_]?key|^current$/i;
const MAX_STRING = 500;
const MAX_ITEMS = 50;
const MAX_JSON = 16 * 1024;

/**
 * An address in a text: a scheme and `//`, up to a space, a quote or an angle bracket. The scheme has at most 32
 * characters, so the search stays linear on any text; it may start inside a word (`1https://`, a longer run of
 * letters before `https://`), and the address is redacted all the same.
 */
const ADDRESS = /[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"'<>]+/gi;
/** A value that is one address as a whole (a `url` field): read to its end, quotes and angle brackets included. */
const WHOLE_ADDRESS = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
/** A placeholder of a template (`{{field}}` in API sources, `{name}` in actions), not a value. */
const PLACEHOLDER = /^(?:\{\{[^{}]*\}\}|\{\w+\})$/;
const PLACEHOLDERS = /\{\{[^{}]*\}\}|\{\w+\}/g;
const REDACTED = "[redacted]";
/** How many addresses inside addresses are followed; an address nested deeper keeps only its scheme. */
const MAX_NESTING = 4;

/** The address as the URL parser reads it, placeholders aside; null when it refuses it. */
function parseAddress(address: string): URL | null {
  try {
    return new URL(address.replace(PLACEHOLDERS, "x"));
  } catch {
    return null;
  }
}

/** One address without its user-info, query values and fragment (see redactAddresses). */
function redactAddress(address: string, nesting: number): string {
  const scheme = address.slice(0, address.indexOf("://") + 3);
  const hidden = `${scheme}${REDACTED}`;
  if (!parseAddress(address)) return hidden;
  const hash = address.indexOf("#");
  const beforeHash = hash < 0 ? address : address.slice(0, hash);
  const fragment = hash < 0 ? "" : address.slice(hash + 1) ? `#${REDACTED}` : "#";
  const q = beforeHash.indexOf("?");
  const base = q < 0 ? beforeHash : beforeHash.slice(0, q);
  // Special schemes skip every slash and backslash after "://" (`https:///user:pass@host`): the authority starts
  // after them and ends at the next one.
  const rest = base.slice(scheme.length);
  const start = rest.length - rest.replace(/^[/\\]+/, "").length;
  const after = rest.slice(start);
  const end = after.search(/[/\\]/);
  const authority = end < 0 ? after : after.slice(0, end);
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  const query =
    q < 0
      ? ""
      : `?${beforeHash
          .slice(q + 1)
          .split("&")
          .map((p) => {
            const eq = p.indexOf("=");
            // A name that holds an address (`?https://user:pass@host/x?y=1` behind a proxy) goes as a whole.
            if (eq < 0 || p.slice(0, eq).includes("://")) return p && !PLACEHOLDER.test(p) ? REDACTED : p;
            const v = p.slice(eq + 1);
            return v && !PLACEHOLDER.test(v) ? `${p.slice(0, eq)}=${REDACTED}` : p;
          })
          .join("&")}`;
  // An address inside the host part or the path (a scheme pasted twice, a list of addresses, a proxy's target)
  // loses its user-info too.
  const tail = `${host}${end < 0 ? "" : after.slice(end)}`;
  if (tail.includes("://") && nesting >= MAX_NESTING) return hidden;
  const safeTail = tail.includes("://") ? redactNested(tail, nesting + 1) : tail;
  const safe = `${scheme}${rest.slice(0, start)}${safeTail}${query}${fragment}`;
  // A scheme the parser reads otherwise (a backslash inside the user-info of `postgres://`): keep only the scheme.
  const check = parseAddress(safe);
  return check && !check.username && !check.password ? safe : hidden;
}

/**
 * The addresses in a text without the credentials they may carry: the user-info part (`user:password@`) goes, and
 * so does the value of every query parameter (a parameter without `=` as a whole) and the fragment. Every value,
 * not only those whose names look secret: keys travel under any name (`key`, `k`, `sig`, `code`, `X-Amz-Signature`),
 * and who changed which address needs only the names. A template's placeholders stay. An address the URL parser
 * refuses, placeholders aside, keeps only its scheme: where its parts end is unsure. A value that is one address is
 * read to its end; in a longer text an address ends at a space, a quote or an angle bracket. Addresses inside an
 * address's host part or path are redacted the same way; a parameter name holding one goes whole. Secrets in the
 * path (some webhook URLs) are not recognised.
 */
export function redactAddresses(text: string): string {
  return redactNested(text, 0);
}

function redactNested(text: string, nesting: number): string {
  if (!text.includes("://")) return text;
  if (WHOLE_ADDRESS.test(text)) return redactAddress(text, nesting);
  return text.replace(ADDRESS, (address) => redactAddress(address, nesting));
}

/**
 * The first MAX_STRING characters of a longer value, so redaction never reads more. Never half a character: a
 * lone surrogate makes the whole entry unstorable (jsonb refuses it), and the change would go unrecorded. An
 * address cut inside its authority goes from its `://` on: the first characters of a credential (`https://user:12`)
 * would read as a host.
 */
function cutBeforeRedacting(text: string): string {
  let cut = text.slice(0, MAX_STRING);
  const lastUnit = cut.charCodeAt(cut.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) cut = cut.slice(0, -1);
  const last = cut.lastIndexOf("://");
  return last >= 0 && /^[/\\]*[^/\\?#\s]*$/.test(cut.slice(last + 3)) ? cut.slice(0, last) : cut;
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * Text Postgres can store: an unpaired surrogate or a NUL becomes U+FFFD. jsonb refuses both, and routes without a
 * body schema do not refuse them, so an entry holding one would not be written.
 */
function storable(text: string): string {
  return text.replace(LONE_SURROGATE, "\ufffd").replaceAll("\u0000", "\ufffd");
}

/** Copy of a request body that is safe to keep: secrets redacted, also inside addresses, long values shortened. */
export function redactForAudit(value: unknown, depth = 0, parentKey = ""): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string") {
    if (value.length <= MAX_STRING) return storable(redactAddresses(value));
    return storable(`${redactAddresses(cutBeforeRedacting(value))}… (${value.length} chars)`);
  }
  if (typeof value !== "object") return value;
  if (depth >= 6) return "[…]";
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((v) => redactForAudit(v, depth + 1, parentKey));
    return value.length > MAX_ITEMS ? [...items, `… (${value.length} items)`] : items;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    // Header maps (actions, MCP servers) carry credentials under arbitrary names.
    // A yes or no is never a secret (`localPasswords`, `keepPasswords`).
    const hidden = (SECRET_KEY.test(k) || /^headers$/i.test(parentKey)) && typeof v !== "boolean";
    out[storable(k)] = hidden && v !== null && v !== "" ? "[redacted]" : redactForAudit(v, depth + 1, k);
  }
  return out;
}

export interface AuditRow {
  id: string;
  tenant_id: string;
  at: Date;
  actor_type: string;
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  method: string;
  route: string;
  target_type: string;
  target_id: string | null;
  status: number;
  ip: string | null;
  user_agent: string | null;
  request_id: string | null;
  trace_id: string | null;
  changes: unknown;
}

export const toAuditEvent = (r: AuditRow): AuditEvent => ({
  id: r.id,
  at: r.at.toISOString(),
  actor: { type: r.actor_type as "api_key" | "user" | "system", id: r.actor_id, name: r.actor_name },
  action: r.action,
  method: r.method,
  route: r.route,
  target: { type: r.target_type, id: r.target_id },
  status: r.status,
  ip: r.ip,
  userAgent: r.user_agent,
  requestId: r.request_id,
  traceId: r.trace_id,
  changes: r.changes ?? null,
});

export type AuditInput = Omit<AuditRow, "id" | "at">;

export async function recordAudit(sql: Tx, e: AuditInput): Promise<AuditRow> {
  const row = await insertAudit(sql, e);
  await emitWebhook(sql, e.tenant_id, "audit.recorded", toAuditEvent(row));
  return row;
}

async function insertAudit(sql: Tx, e: AuditInput): Promise<AuditRow> {
  const [row] = await sql<AuditRow[]>`
    INSERT INTO audit_log (id, tenant_id, actor_type, actor_id, actor_name, action, method, route, target_type, target_id,
                           status, ip, user_agent, request_id, trace_id, changes)
    VALUES (${newId("aud")}, ${e.tenant_id}, ${e.actor_type}, ${e.actor_id}, ${e.actor_name}, ${e.action}, ${e.method}, ${e.route},
            ${e.target_type}, ${e.target_id}, ${e.status}, ${e.ip}, ${e.user_agent}, ${e.request_id}, ${e.trace_id},
            ${e.changes === null || e.changes === undefined ? null : sql.json(e.changes as never)})
    RETURNING *`;
  return row!;
}

export interface AuditQuery {
  limit: number;
  cursor?: string | undefined;
  action?: string | undefined;
  targetId?: string | undefined;
  actorId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

/** Newest first. `action` matches exactly or by prefix (`widgets.` or `widgets`). */
export async function listAudit(sql: Sql, tenantId: string, q: AuditQuery): Promise<{ items: AuditRow[]; nextCursor: string | null }> {
  const action = q.action ? (q.action.endsWith(".") ? q.action : q.action.includes(".") ? q.action : `${q.action}.`) : null;
  const rows = await sql<AuditRow[]>`
    SELECT * FROM audit_log
    WHERE tenant_id = ${tenantId}
      ${q.cursor ? sql`AND id < ${q.cursor}` : sql``}
      ${action ? (action.endsWith(".") ? sql`AND action LIKE ${`${action.replace(/[%_\\]/g, "\\$&")}%`}` : sql`AND action = ${action}`) : sql``}
      ${q.targetId ? sql`AND target_id = ${q.targetId}` : sql``}
      ${q.actorId ? sql`AND actor_id = ${q.actorId}` : sql``}
      ${q.from ? sql`AND at >= ${q.from}::timestamptz` : sql``}
      ${q.to ? sql`AND at < ${q.to}::timestamptz` : sql``}
    ORDER BY id DESC
    LIMIT ${q.limit + 1}`;
  const more = rows.length > q.limit;
  const items = more ? rows.slice(0, q.limit) : rows;
  return { items, nextCursor: more ? items[items.length - 1]!.id : null };
}

export async function purgeAudit(sql: Sql, days: number): Promise<number> {
  if (days <= 0) return 0;
  const rows = await sql`DELETE FROM audit_log WHERE at < now() - make_interval(days => ${days}) RETURNING 1`;
  return rows.length;
}

/** Id of a resource created by a request, read from its JSON response. */
async function createdId(res: Response): Promise<string | null> {
  if (res.status !== 201 || !res.headers.get("content-type")?.includes("application/json")) return null;
  try {
    const j = (await res.clone().json()) as Record<string, { id?: unknown } | unknown>;
    for (const v of [j, j.widget, j.apiKey, j.webhook, j.action, j.source]) {
      const id = (v as { id?: unknown } | undefined)?.id;
      if (typeof id === "string") return id;
    }
  } catch {
    /* not JSON */
  }
  return null;
}

/** Records successful admin changes. Mount after admin authentication. */
export function auditTrail(s: Services): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    const status = c.res.status;
    if (status < 200 || status >= 300) return;
    const a = auditAction(c.req.method, c.req.routePath);
    const actor = c.get("actor");
    if (!a || !actor) return;
    try {
      let changes: unknown = c.get("auditChanges") ?? null;
      const type = c.req.header("content-type") ?? "";
      if (changes === null && type.includes("application/json") && !BODY_NOT_RECORDED.has(`${c.req.method} ${c.req.routePath.slice("/v1/admin".length)}`)) {
        // The route already parsed the body; Hono caches it, so this does not read the stream again.
        changes = redactForAudit(await c.req.json().catch(() => null));
        if (JSON.stringify(changes ?? null).length > MAX_JSON) changes = { truncated: true };
      }
      const targetId = (a.targetParam ? c.req.param(a.targetParam) : null) ?? (await createdId(c.res));
      const ids = activeTraceIds();
      const entry: AuditInput = {
        tenant_id: actor.tenantId,
        actor_type: actor.type,
        actor_id: actor.id,
        actor_name: actor.type === "user" ? (actor.email ?? actor.name) : actor.name,
        action: a.action,
        method: c.req.method,
        route: c.req.routePath.replace(/:(\w+)/g, "{$1}"),
        target_type: a.targetType,
        target_id: targetId ?? null,
        status,
        ip: c.get("clientAddress") ?? null,
        user_agent: c.req.header("user-agent")?.slice(0, 300) ?? null,
        request_id: c.get("requestId") ?? null,
        trace_id: "trace_id" in ids ? ids.trace_id : null,
        changes,
      };
      let row: AuditRow;
      try {
        row = await insertAudit(s.sql, entry);
      } catch (err) {
        // Postgres refused the body (a data error): the entry is written without it, so the change is still recorded.
        // Only the insert is retried; a failure after it would write the entry twice.
        if (changes === null || !String((err as { code?: unknown }).code ?? "").startsWith("22")) throw err;
        s.log.error({ err, requestId: c.get("requestId") }, "audit log: request body not storable, recorded without it");
        row = await insertAudit(s.sql, { ...entry, changes: { unrecordable: true } });
      }
      await emitWebhook(s.sql, row.tenant_id, "audit.recorded", toAuditEvent(row));
    } catch (err) {
      // The change itself is already committed; never turn it into an error response.
      s.log.error({ err, requestId: c.get("requestId") }, "audit log write failed");
    }
  };
}
