import type { Context, MiddlewareHandler } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { ErrorCode } from "@m-ai-a/protocol";
import { hashAdminKey, hasKeyPrefix, ADMIN_KEY_PREFIX } from "../auth/adminKey.js";
import { CONSOLE_SESSION_PREFIX, findSessionUser } from "../auth/console.js";
import { isOriginAllowed } from "../auth/origin.js";
import { findAdminKey, getWidgetById, type WidgetRow } from "../db/store.js";
import { ApiError, badRequest, forbidden, signInRequired, unauthorized } from "../lib/errors.js";
import { ulid } from "../lib/ids.js";
import { metrics } from "../lib/metrics.js";
import type { Sql } from "../db/pool.js";
import { isIP } from "node:net";
import { isPrivateAddress } from "../knowledge/safeFetch.js";

const isLoopback = (ip: string) => /^(127\.|::1$)/.test(ip);
import type { AppEnv, Services } from "./env.js";
import { recordError, SpanKind, SpanStatusCode, tracer, withIncomingContext } from "../lib/telemetry.js";

export function bearer(c: Context): string | null {
  const h = c.req.header("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m?.[1]?.trim() || null;
}

/** Health checks and scrapes come from the orchestrator's own address, not from visitors. */
const PROBE_PATHS = new Set(["/healthz", "/readyz", "/metrics"]);
/** How often the TRUST_PROXY warning repeats while requests keep coming from private addresses. */
export const PRIVATE_PEER_WARN_MS = 10 * 60_000;

/** Request id, client ip, access log, metrics. */
export function requestContext(s: Services): MiddlewareHandler<AppEnv> {
  let warnedAt = -Infinity;
  return async (c, next) => {
    const incoming = c.req.header("x-request-id");
    const requestId = incoming && /^[\w.-]{1,64}$/.test(incoming) ? incoming : ulid();
    c.set("requestId", requestId);
    const address = clientAddress(clientIp(c, s.cfg.TRUST_PROXY ? s.cfg.TRUST_PROXY_HOPS : 0));
    c.set("clientAddress", address);
    // Per-IP limits use the address's group: one IPv6 subscriber holds a whole /64.
    c.set("clientIp", ipLimitKey(address));
    if (!s.cfg.TRUST_PROXY && s.cfg.NODE_ENV === "production" && !PROBE_PATHS.has(c.req.path) && isIP(address) && (isPrivateAddress(address) || isLoopback(address))) {
      // Behind a proxy without TRUST_PROXY, every visitor shares the proxy's address, so the
      // per-IP limits apply to the whole site at once.
      metrics.privatePeer.inc();
      const now = Date.now();
      if (now - warnedAt >= PRIVATE_PEER_WARN_MS) {
        warnedAt = now;
        s.log.warn(
          { ip: address },
          "requests come from a private or loopback address and TRUST_PROXY is off: if a reverse proxy or load balancer is in front, set TRUST_PROXY=true (and TRUST_PROXY_HOPS), or every visitor shares that address and the per-IP limits apply to the whole site. Ignore this only if visitors reach the server directly on a private network",
        );
      }
    }
    const started = performance.now();
    const headers = { traceparent: c.req.header("traceparent"), tracestate: c.req.header("tracestate") };
    await withIncomingContext(headers, () =>
      tracer.startActiveSpan(
        `${c.req.method}`,
        { kind: SpanKind.SERVER, attributes: { "http.request.method": c.req.method, "url.path": c.req.path, "m_ai_a.request_id": requestId } },
        async (span) => {
          try {
            await next();
          } catch (err) {
            recordError(span, err);
            throw err;
          } finally {
            const route = c.req.routePath || "unmatched";
            span.updateName(`${c.req.method} ${route}`);
            span.setAttribute("http.route", route);
            span.setAttribute("http.response.status_code", c.res.status);
            if (c.res.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
            const tenant = c.get("tenantId");
            if (tenant) span.setAttribute("m_ai_a.tenant_id", tenant);
            span.end();
          }
        },
      ),
    );
    c.header("x-request-id", requestId);
    const ms = Math.round(performance.now() - started);
    const routePath = c.req.routePath || "unmatched";
    metrics.http.inc({ method: c.req.method, route: routePath, status: String(c.res.status) });
    if (routePath !== "/healthz" && routePath !== "/metrics") {
      s.log.info({ requestId, method: c.req.method, route: routePath, status: c.res.status, ms }, "request");
    }
  };
}

/**
 * The client address from X-Forwarded-For behind `hops` trusted proxies. Each proxy appends the
 * address it received from, so only the rightmost entries are trustworthy: the leftmost ones are
 * whatever the client chose to send.
 */
export function forwardedClientIp(xff: string | undefined, hops: number): string | undefined {
  const list = (xff ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!list.length || hops < 1) return undefined;
  return list[Math.max(0, list.length - hops)];
}

/** The eight 16-bit groups of a valid IPv6 address (an embedded IPv4 tail included). */
export function ipv6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const v4 = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(2).map(Number) as [number, number, number, number];
    s = `${v4[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (x: string | undefined) => (x ? x.split(":").map((h) => parseInt(h, 16)) : []);
  const head = parse(halves[0]);
  const tail = parse(halves[1]);
  const groups = halves.length === 2 ? [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail] : head;
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/**
 * The client address as logged: brackets, a port and an IPv6 zone removed, and an IPv4-mapped
 * IPv6 address (`::ffff:192.0.2.1`, from a dual-stack socket) as the IPv4 address it is.
 */
export function clientAddress(raw: string): string {
  let ip = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
  if (bracketed) ip = bracketed[1]!;
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.slice(0, ip.lastIndexOf(":"));
  ip = ip.replace(/%.*$/, "");
  if (isIP(ip) !== 6) return isIP(ip) === 4 ? ip : raw;
  const g = ipv6Groups(ip);
  if (g && g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255].join(".");
  return ip.toLowerCase();
}

/**
 * The key per-IP limits count under: an IPv4 address as is, an IPv6 address by its /64 (one
 * subscriber gets a whole /64 and could otherwise use a fresh address per request).
 */
export function ipLimitKey(address: string): string {
  if (isIP(address) !== 6) return address;
  const g = ipv6Groups(address);
  return g ? `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64` : address;
}

function clientIp(c: Context, trustedHops: number): string {
  const forwarded = forwardedClientIp(c.req.header("x-forwarded-for"), trustedHops);
  if (forwarded) return forwarded;
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * CORS for the public API. Any origin may *ask* (preflight); each handler then
 * enforces the widget's allowlist. Tokens travel in headers, never cookies,
 * so reflecting the origin does not expose ambient credentials.
 */
export function publicCors(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const origin = c.req.header("origin");
    if (c.req.method === "OPTIONS") {
      c.header("Vary", "Origin");
      if (origin) c.header("Access-Control-Allow-Origin", origin);
      c.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      c.header("Access-Control-Allow-Headers", "authorization, content-type, last-event-id, x-request-id");
      c.header("Access-Control-Max-Age", "600");
      return c.body(null, 204);
    }
    await next();
    // On the final response, whatever the handler returned (a raw Response too) or an error.
    try {
      corsHeaders(c.res.headers, origin);
    } catch {
      // Headers of a response that cannot change: copy it.
      c.res = new Response(c.res.body, c.res);
      corsHeaders(c.res.headers, origin);
    }
  };
}

/** CORS headers for an origin; `Vary: Origin` always, since answers (and caches of them) depend on it. */
function corsHeaders(h: Headers, origin: string | undefined): void {
  const vary = h.get("vary");
  if (!vary) h.set("vary", "Origin");
  else if (!/(^|,)\s*(origin|\*)\s*(,|$)/i.test(vary)) h.set("vary", `${vary}, Origin`);
  if (!origin) return;
  h.set("access-control-allow-origin", origin);
  // date: the server's clock, so a widget on another site measures waits by it (1.0.47), not by the device's.
  h.set("access-control-expose-headers", "x-request-id, retry-after, date");
}

/** Whether an If-None-Match header names this validator (a list, weak or not, or *). */
export const matchesEtag = (header: string | undefined, etag: string): boolean => {
  if (!header) return false;
  const bare = (v: string) => v.trim().replace(/^W\//, "");
  return header.trim() === "*" || header.split(",").some((v) => bare(v) === bare(etag));
};

/** Widgets are read on every chat request; a short cache keeps that off the database. */
export class WidgetCache {
  private readonly entries = new Map<string, { row: WidgetRow | null; at: number }>();
  /** Counts invalidations: a read that began before one is not kept (it may predate a pause). Edits are rare. */
  private generation = 0;
  constructor(
    private readonly sql: Sql,
    private readonly ttlMs = 5000,
  ) {}

  async get(id: string): Promise<WidgetRow | null> {
    const hit = this.entries.get(id);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.row;
    const generation = this.generation;
    const row = await getWidgetById(this.sql, id);
    if (this.entries.size > 10_000) this.entries.clear();
    if (generation === this.generation) this.entries.set(id, { row, at: Date.now() });
    return row;
  }

  invalidate(id: string): void {
    this.entries.delete(id);
    this.generation++;
  }
}

export function assertOrigin(c: Context, widget: WidgetRow): void {
  if (!isOriginAllowed(c.req.header("origin"), widget.allowed_origins)) {
    throw new ApiError(ErrorCode.OriginNotAllowed, "this website is not allowed to use this assistant");
  }
}

/** Chat endpoints: verify the session token, re-check the widget still exists, the origin and who may use it. */
export function sessionAuth(s: Services, widgets: WidgetCache): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const token = bearer(c);
    if (!token) throw unauthorized("missing session token");
    const claims = await s.sessions.verify(token);
    const widget = await widgets.get(claims.widgetId);
    if (!widget || widget.tenant_id !== claims.tenantId) throw unauthorized("session is no longer valid");
    assertOrigin(c, widget);
    // Also ends anonymous sessions started before the widget was limited to signed-in users.
    if (widget.access === "signed-in" && claims.subjectKind === "anonymous") throw signInRequired();
    c.set("session", claims);
    c.set("widget", widget);
    await next();
  };
}

export function adminAuth(s: Services): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const token = bearer(c);
    if (token && hasKeyPrefix(token, CONSOLE_SESSION_PREFIX)) {
      const user = await findSessionUser(s.sql, token);
      if (!user) throw unauthorized("your console session has expired; sign in again");
      c.set("tenantId", user.tenant_id);
      c.set("actor", { type: "user", id: user.id, name: user.name, email: user.email, role: user.role, tenantId: user.tenant_id });
      c.set("consoleToken", token);
      return next();
    }
    if (!token) {
      // "Bearer" with nothing after it: a sign-in form sent an empty key.
      if (/^bearer\s*$/i.test(c.req.header("authorization")?.trim() ?? "")) throw badRequest("the key is empty");
      throw unauthorized("missing admin key");
    }
    // Wrong, revoked or not a key at all: one generic answer, so it says nothing about which.
    const row = hasKeyPrefix(token, ADMIN_KEY_PREFIX) ? await findAdminKey(s.sql, hashAdminKey(token)) : null;
    if (!row) throw new ApiError(ErrorCode.InvalidKey, "this key is not valid: check it, or ask for a new one");
    if (row.tenant_status === "suspended") throw forbidden("this workspace is suspended");
    if (!row.scopes.includes("admin")) throw forbidden("this key has no admin scope");
    c.set("tenantId", row.tenant_id);
    c.set("apiKey", row);
    // Admin keys are for automation and break-glass access: they hold every permission.
    c.set("actor", { type: "api_key", id: row.id, name: row.name, email: null, role: "owner", tenantId: row.tenant_id });
    await next();
  };
}
