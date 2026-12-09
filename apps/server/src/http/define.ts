import type { Context, Hono } from "hono";
import { z } from "zod";
import { ErrorCode, isStorableText, PROTOCOL_VERSION, STORABLE_TEXT_HINT, type OwnerAction } from "@m-ai-a/protocol";
import { can, requireOwner, routePermission } from "../auth/permissions.js";
import { ApiError, badRequest, forbidden, unauthorized } from "../lib/errors.js";
import type { AppEnv } from "./env.js";

/**
 * A thin route layer: each route is declared once with its zod schemas, which
 * are used both to validate requests and to generate the OpenAPI document.
 * No codegen and no framework lock-in beyond a plain Hono handler.
 */
export type Auth = "none" | "session" | "admin" | "platform";

export interface RouteSpec<B extends z.ZodType | undefined, Q extends z.ZodType | undefined> {
  method: "get" | "post" | "put" | "patch" | "delete";
  /** OpenAPI-style path, e.g. `/v1/conversations/{id}`. */
  path: string;
  tag: string;
  summary: string;
  description?: string;
  auth: Auth;
  body?: B;
  /**
   * The body may be left out, for a route that took no body before and keeps its callers: only a body sent as
   * JSON is read, and anything but a JSON object is `{}` (no body, a blank one, `null`, `[]` as PHP's
   * json_encode([]) sends, a form or text whatever it holds). A body sent as JSON that does not parse is a 400.
   */
  bodyOptional?: boolean;
  /** Media types of a non-JSON request body (read by the handler itself), for the OpenAPI document. */
  rawBody?: string[];
  query?: Q;
  response: { status: number; schema?: z.ZodType; description?: string; contentType?: string; also?: { contentType: string }[] };
  /** Error code for text no database can store in the body (default bad_request; e.g. file_binary for an imported file). */
  unstorableCode?: ErrorCode;
  /** An owner-only action: other roles get 403 `owner_only`, even with the route's permission. */
  owner?: OwnerAction;
}

type Infer<T> = T extends z.ZodType ? z.infer<T> : undefined;

export interface Input<B, Q> {
  body: Infer<B>;
  query: Infer<Q>;
}

const registry: RouteSpec<z.ZodType | undefined, z.ZodType | undefined>[] = [];

export function route<B extends z.ZodType | undefined = undefined, Q extends z.ZodType | undefined = undefined>(
  app: Hono<AppEnv>,
  spec: RouteSpec<B, Q>,
  handler: (c: Context<AppEnv>, input: Input<B, Q>) => Promise<Response> | Response,
): void {
  if (!registry.some((r) => r.method === spec.method && r.path === spec.path)) registry.push(spec);
  const honoPath = spec.path.replace(/\{(\w+)\}/g, ":$1");
  const permission = spec.auth === "admin" ? routePermission(spec.method, spec.path) : null;
  app.on(spec.method.toUpperCase(), honoPath, async (c) => {
    if (spec.auth === "admin") {
      const actor = c.get("actor");
      if (!actor || !can(actor.role, permission)) {
        throw forbidden(`your role (${actor?.role ?? "none"}) does not allow this (needs ${permission})`, { permission, role: actor?.role ?? null });
      }
      if (spec.owner) requireOwner(actor.role, spec.owner);
    }
    // Fail closed if a session route was mounted without the session middleware.
    if (spec.auth === "session" && !c.get("session")) throw unauthorized();
    let body: unknown = undefined;
    let query: unknown = undefined;
    // Text no database can store (NUL, unpaired surrogates) is refused wherever it comes from.
    for (const [name, value] of Object.entries(c.req.param() as Record<string, string>)) unstorable(value, name, "path");
    if (spec.body) {
      if (spec.bodyOptional) {
        // Only what the route reads is checked: the fields it does not know are dropped first.
        body = parseOr400(spec.body, await optionalBody(c), "body");
        unstorable(body, "", "body", 0, spec.unstorableCode);
      } else {
        let raw: unknown;
        try {
          raw = await c.req.json();
        } catch {
          throw badRequest("request body must be valid JSON");
        }
        unstorable(raw, "", "body", 0, spec.unstorableCode);
        body = parseOr400(spec.body, raw, "body");
      }
    }
    if (spec.query) {
      const q = c.req.query();
      unstorable(q, "", "query");
      query = parseOr400(spec.query, q, "query");
    }
    return handler(c, { body, query } as Input<B, Q>);
  });
}

/**
 * The body of a `bodyOptional` route: read only when it is sent as JSON (`application/json` or a `+json` type),
 * and then a JSON object; anything else is `{}`, whatever it holds (a form, text, JSON that does not parse), as
 * these routes took any body before they read one.
 */
async function optionalBody(c: Context<AppEnv>): Promise<unknown> {
  if (!/^application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i.test(c.req.header("content-type") ?? "")) return {};
  let value: unknown;
  try {
    value = JSON.parse(await c.req.text());
  } catch {
    return {};
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function parseOr400(schema: z.ZodType, value: unknown, where: string): unknown {
  const r = schema.safeParse(value);
  if (!r.success) throw badRequest(`invalid ${where}`, r.error.issues.map(issueDetail));
  return r.data;
}

/**
 * One validation problem for clients: `path` and `message` (for people), the zod issue `code`,
 * its limits and kind when they apply, and a stable `reason` for refinements that have one.
 */
export function issueDetail(i: z.core.$ZodIssue): Record<string, unknown> {
  const x = i as unknown as Record<string, unknown> & { params?: { reason?: unknown }; issues?: { message?: string; params?: { reason?: unknown } }[] };
  const out: Record<string, unknown> = { path: i.path.join("."), message: i.message, code: i.code };
  // A refused key of a map (a language code): the key's own message and reason.
  if (i.code === "invalid_key" && x.issues?.length) {
    const own = x.issues.find((n) => typeof n.params?.reason === "string") ?? x.issues[0]!;
    if (own.message) out.message = own.message;
    if (typeof own.params?.reason === "string") out.reason = own.params.reason;
  }
  for (const k of ["maximum", "minimum", "inclusive", "origin", "format"]) {
    if (x[k] !== undefined) out[k] = typeof x[k] === "bigint" ? Number(x[k]) : x[k];
  }
  if (typeof x.params?.reason === "string") out.reason = x.params.reason;
  return out;
}

/** Throws 400 when any string in `value` (keys included) cannot be stored as text. */
function unstorable(value: unknown, path: string, where: string, depth = 0, code: ErrorCode = ErrorCode.BadRequest): void {
  const refuse = (at: string) => new ApiError(code, `invalid ${where}`, [{ path: at, message: STORABLE_TEXT_HINT, code: "custom", reason: "text_unstorable" }]);
  if (typeof value === "string") {
    if (!isStorableText(value)) throw refuse(path);
    return;
  }
  if (!value || typeof value !== "object" || depth > 64) return;
  for (const [k, v] of Object.entries(value)) {
    const at = path ? `${path}.${k}` : k;
    if (!isStorableText(k)) throw refuse(at);
    unstorable(v, at, where, depth + 1, code);
  }
}

/** Who is calling, as version history and audit notes name them. */
export function actorName(c: Context<AppEnv>): string | null {
  const a = c.get("actor");
  return a ? (a.name ?? a.email ?? a.id) : null;
}

/** Path parameter helper that never returns undefined. */
export const param = (c: Context<AppEnv>, name: string): string => c.req.param(name) ?? "";

export function openApiDocument(baseUrl: string, version: string): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const toSchema = (s: z.ZodType, io: "input" | "output") =>
    z.toJSONSchema(s, { io, unrepresentable: "any", target: "openapi-3.0" }) as Record<string, unknown>;

  for (const r of registry) {
    const params = [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => ({
      name: m[1],
      in: "path",
      required: true,
      schema: { type: "string" },
    }));
    if (r.query) {
      const qs = toSchema(r.query, "input") as { properties?: Record<string, unknown>; required?: string[] };
      for (const [name, schema] of Object.entries(qs.properties ?? {})) {
        params.push({ name, in: "query", required: qs.required?.includes(name) ?? false, schema } as never);
      }
    }
    const op: Record<string, unknown> = {
      tags: [r.tag],
      summary: r.summary,
      ...(r.description || r.auth === "admin"
        ? { description: [r.description, r.auth === "admin" ? requiredPermissionText(r.method, r.path, r.owner) : null].filter(Boolean).join("\n\n") }
        : {}),
      ...(r.auth === "admin" ? { "x-permission": routePermission(r.method, r.path) } : {}),
      ...(r.owner ? { "x-owner-only": true } : {}),
      operationId: `${r.method}${r.path.replace(/\/v1/, "").replace(/[{}]/g, "").replace(/[/-](\w)/g, (_, ch: string) => ch.toUpperCase())}`,
      parameters: params,
      security: r.auth === "none" ? [] : [{ [{ admin: "adminKey", platform: "platformToken", session: "sessionToken" }[r.auth]]: [] }],
      responses: {
        [String(r.response.status)]: {
          description: r.response.description ?? "OK",
          ...(r.response.schema
            ? {
                content: {
                  [r.response.contentType ?? "application/json"]: { schema: toSchema(r.response.schema, "output") },
                  // Other formats of the same answer (a CSV of a JSON report), as text.
                  ...Object.fromEntries((r.response.also ?? []).map((a) => [a.contentType, { schema: { type: "string" } }])),
                },
              }
            : r.response.contentType?.startsWith("image/")
              ? { content: { [r.response.contentType]: { schema: { type: "string", format: "binary" } } } }
              : {}),
        },
        default: {
          description: "Error",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
        },
      },
    };
    if (r.body) op.requestBody = { required: !r.bodyOptional, content: { "application/json": { schema: toSchema(r.body, "input") } } };
    else if (r.rawBody) op.requestBody = { required: true, content: Object.fromEntries(r.rawBody.map((t) => [t, { schema: { type: "string", format: "binary" } }])) };
    (paths[r.path] ??= {})[r.method] = op;
  }

  return {
    openapi: "3.0.3",
    info: {
      title: "m-ai-a API",
      version,
      description:
        `Protocol version ${PROTOCOL_VERSION}. Public chat endpoints authenticate with a short-lived session token ` +
        "from POST /v1/sessions. Admin endpoints use a tenant admin key. Run events stream as Server-Sent Events.",
      license: { name: "Apache-2.0" },
    },
    servers: [{ url: baseUrl }],
    paths,
    components: {
      securitySchemes: {
        sessionToken: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
        adminKey: { type: "http", scheme: "bearer", description: "Tenant admin key (ga_admin_..., every permission) or console session token (ga_cs_..., the user's role decides)" },
        platformToken: { type: "http", scheme: "bearer", description: "PLATFORM_ADMIN_TOKEN of the installation (operators only; the platform API is off when it is unset)" },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: {
                code: { type: "string" },
                message: { type: "string" },
                requestId: { type: "string" },
                details: {},
              },
            },
          },
        },
      },
    },
  };
}

function requiredPermissionText(method: string, path: string, owner?: OwnerAction): string {
  const p = routePermission(method, path);
  if (owner) return `Owners only: requires the \`${p}\` permission and the owner role (others get \`owner_only\`).`;
  return p ? `Requires the \`${p}\` permission.` : "Any signed-in caller.";
}
