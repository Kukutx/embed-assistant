import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ATTACHMENT_FILE_MAX_BYTES, ATTACHMENT_MAX_BYTES, ErrorCode, STORABLE_TEXT_HINT, type ErrorBody } from "@m-ai-a/protocol";
import { auditTrail } from "../lib/audit.js";
import { ApiError } from "../lib/errors.js";
import { UnreadableSecretError } from "../lib/storedSecrets.js";
import type { AppEnv, Services } from "./env.js";
import { adminAuth, publicCors, requestContext, sessionAuth, WidgetCache } from "./middleware.js";
import { adminRoutes } from "./routes/admin.js";
import { authRoutes } from "./routes/auth.js";
import { accountRoutes } from "./routes/accounts.js";
import { signInRoutes } from "./routes/signIn.js";
import { secondFactorRoutes } from "./routes/secondFactor.js";
import { inboxRoutes } from "./routes/inbox.js";
import { readinessRoutes } from "./routes/readiness.js";
import { evalRoutes } from "./routes/evals.js";
import { platformAuth, platformRoutes } from "./routes/platform.js";
import { adminAgentRoutes } from "./routes/adminAgent.js";
import { mcpRoutes } from "../mcp/server.js";
import { adminMcpRoutes } from "./routes/adminMcp.js";
import { adminModelRoutes } from "./routes/adminModels.js";
import { chatRoutes } from "./routes/chat.js";
import { memoryRoutes } from "./routes/memory.js";
import { helpRoutes } from "./routes/help.js";
import { searchRoutes } from "./routes/search.js";
import { playbookRoutes } from "./routes/playbooks.js";
import { opsRoutes } from "./routes/ops.js";
import { publicRoutes } from "./routes/public.js";
import { serveDir } from "./static.js";
import { demoSitesPayload } from "../templates/gallery.js";

const here = dirname(fileURLToPath(import.meta.url));

/** Every API route group, in one place: the server and the OpenAPI command (cli/openapi.ts) both use it. */
export function registerRoutes(app: Hono<AppEnv>, s: Services, widgets: WidgetCache): void {
  opsRoutes(app, s);
  publicRoutes(app, s, widgets);
  chatRoutes(app, s, widgets);
  memoryRoutes(app, s);
  searchRoutes(app, s);
  helpRoutes(app, s);
  adminRoutes(app, s, widgets);
  adminAgentRoutes(app, s);
  adminMcpRoutes(app, s);
  adminModelRoutes(app, s);
  authRoutes(app, s);
  signInRoutes(app, s);
  secondFactorRoutes(app, s);
  accountRoutes(app, s);
  inboxRoutes(app, s);
  evalRoutes(app, s);
  readinessRoutes(app, s);
  playbookRoutes(app, s);
  platformRoutes(app, s);
  mcpRoutes(app, s);
}
/** apps/server/{src,dist}/http -> repository root */
const repoRoot = join(here, "..", "..", "..", "..");

export function resolveWidgetDir(configured: string | undefined): string {
  return configured ?? join(repoRoot, "packages", "widget", "dist");
}
export const CONSOLE_DIR = join(here, "..", "..", "static");

/**
 * The demo page's rule. It is served on the console's origin, whose tabs hold console sign-ins: scripts and requests
 * only from this server (the page's own script and the widget's), images also from https sites (a widget's own icon),
 * styles inline as well (the page's own, and the widget's in browsers without constructed stylesheets), and no page
 * may frame it.
 */
export const DEMO_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const tooLarge = (c: Context) => {
  const body: ErrorBody = { error: { code: ErrorCode.BadRequest, message: "request body too large" } };
  return c.json(body, 413);
};
const publicBodyLimit = bodyLimit({ maxSize: 64 * 1024, onError: tooLarge });

/**
 * A Postgres error about text it cannot store: a NUL character (22021, 22P05 in JSON) or an
 * unpaired surrogate in JSON (22P02 about Unicode).
 */
export function unstorableTextError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown; detail?: unknown } | null;
  if (!e || typeof e.code !== "string") return false;
  if (e.code === "22021" || e.code === "22P05") return true;
  return e.code === "22P02" && /unicode|surrogate/i.test(`${String(e.message ?? "")} ${String(e.detail ?? "")}`);
}

/**
 * A transaction the database ended so that another could go on (a deadlock, or a serialization failure): nothing of
 * it was kept. The step is started again (a passkey step has used its challenge before its transaction: it needs new
 * options).
 */
export function retryableDbError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "40P01" || code === "40001";
}

/** @simplewebauthn/browser's UMD bundle (global SimpleWebAuthnBrowser); null when the package is missing. */
function webAuthnBundle(): string | null {
  try {
    // Its `exports` hide package.json: the package folder is two levels above the entry file.
    const entry = createRequire(import.meta.url).resolve("@simplewebauthn/browser");
    return readFileSync(join(dirname(dirname(entry)), "dist", "bundle", "index.umd.min.js"), "utf8");
  } catch {
    return null;
  }
}

export function createApp(s: Services): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const widgets = new WidgetCache(s.sql);

  app.use("*", requestContext(s));
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
  });

  app.onError((err, c) => {
    const requestId = c.get("requestId");
    if (err instanceof ApiError) {
      if (err.retryAfterSeconds) c.header("Retry-After", String(err.retryAfterSeconds));
      const body: ErrorBody = { error: { code: err.code, message: err.message, requestId, ...(err.details !== undefined ? { details: err.details } : {}) } };
      return c.json(body, err.status as 400);
    }
    if (err instanceof UnreadableSecretError) {
      // A stored secret saved under another SECRET_KEY (logged once where it was read): the admin enters it again.
      const body: ErrorBody = { error: { code: ErrorCode.BadRequest, message: err.message, requestId, details: { reason: err.code } } };
      return c.json(body, 400);
    }
    if (retryableDbError(err)) {
      s.log.warn({ requestId, path: c.req.path, code: (err as { code?: string }).code }, "a database transaction was ended to let another go on; the client may try again");
      c.header("Retry-After", "1");
      const body: ErrorBody = { error: { code: ErrorCode.Busy, message: "the server was busy with a change at the same moment, and this change was not made: start this step again", requestId, details: { reason: "retry" } } };
      return c.json(body, 503);
    }
    if (unstorableTextError(err)) {
      // A safety net: request text is checked before it reaches the database.
      s.log.warn({ requestId, path: c.req.path, code: (err as { code?: string }).code }, "text the database cannot store was refused");
      const body: ErrorBody = { error: { code: ErrorCode.BadRequest, message: `text ${STORABLE_TEXT_HINT}`, requestId, details: [{ path: "", message: STORABLE_TEXT_HINT, code: "custom", reason: "text_unstorable" }] } };
      return c.json(body, 400);
    }
    s.log.error({ err, requestId, path: c.req.path }, "unhandled error");
    const body: ErrorBody = { error: { code: ErrorCode.Internal, message: "internal error", requestId } };
    return c.json(body, 500);
  });
  app.notFound((c) => {
    const body: ErrorBody = { error: { code: ErrorCode.NotFound, message: "route not found", requestId: c.get("requestId") } };
    return c.json(body, 404);
  });

  // Public widget API: CORS for any origin, allowlist enforced per widget in the handlers.
  // Note: in Hono "/x/*" also matches "/x", so each prefix is listed once.
  for (const p of ["/v1/widgets/*", "/v1/sessions", "/v1/conversations/*", "/v1/runs/*", "/v1/messages/*", "/v1/memories/*", "/v1/search", "/v1/help/*"]) {
    app.use(p, publicCors());
  }
  // Bound request bodies before anything parses them.
  // File uploads get a larger limit; everything else in the admin API stays small.
  const adminLimit = bodyLimit({ maxSize: 4 * 1024 * 1024, onError: tooLarge });
  const uploadLimit = bodyLimit({ maxSize: 100 * 1024 * 1024, onError: tooLarge });
  app.use("/v1/admin/*", (c, next) => (/^\/v1\/admin\/sources\/[^/]+\/files$/.test(c.req.path) ? uploadLimit(c, next) : adminLimit(c, next)));
  app.use("/mcp", bodyLimit({ maxSize: 256 * 1024, onError: tooLarge }));
  app.use("/auth/*", bodyLimit({ maxSize: 16 * 1024, onError: tooLarge }));
  // Visitor uploads (images and files) are the only large public bodies.
  const attachmentMax = Math.max(ATTACHMENT_MAX_BYTES, ATTACHMENT_FILE_MAX_BYTES);
  const attachmentLimit = bodyLimit({
    maxSize: attachmentMax + 1024,
    onError: (c) => c.json({ error: { code: ErrorCode.FileTooLarge, message: "file too large", details: { limit: attachmentMax } } } satisfies ErrorBody, 413),
  });
  app.use("/v1/*", async (c, next) => {
    if (c.req.path.startsWith("/v1/admin/") || c.req.path.startsWith("/v1/platform/")) return next();
    if (c.req.method === "POST" && /^\/v1\/conversations\/[^/]+\/attachments$/.test(c.req.path)) return attachmentLimit(c, next);
    return publicBodyLimit(c, next);
  });
  const chatAuth = sessionAuth(s, widgets);
  for (const p of ["/v1/conversations/*", "/v1/runs/*", "/v1/messages/*", "/v1/memories/*", "/v1/search", "/v1/help/*"]) {
    app.use(p, async (c, next) => (c.req.method === "OPTIONS" ? next() : chatAuth(c, next)));
  }
  app.use("/v1/platform/*", bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }));
  app.use("/v1/platform/*", platformAuth(s));
  app.use("/v1/admin/*", adminAuth(s));
  app.use("/v1/admin/*", auditTrail(s));

  registerRoutes(app, s, widgets);

  if (s.cfg.SERVE_WIDGET) {
    const widgetDir = resolveWidgetDir(s.cfg.WIDGET_DIST_DIR);
    if (!existsSync(widgetDir)) s.log.warn({ widgetDir }, "widget bundle not found; run `pnpm build` (serving /widget disabled)");
    const serveWidget = serveDir({
      root: widgetDir,
      cors: true,
      // Content-hashed bundles are immutable; the loader and unhashed aliases revalidate quickly.
      cacheControl: (rel) => (/\.[0-9a-f]{8,}\.js$/.test(rel) ? "public, max-age=31536000, immutable" : "public, max-age=300"),
    });
    // Type declarations under their name before 1.0.45 too, until 1.0.48.
    const widgetFile = (rel: string) => (rel === "embed-assistant.d.ts" ? "m-ai-a.d.ts" : rel); // alias until 1.0.48
    app.get("/widget/*", async (c) => (await serveWidget(c, widgetFile(c.req.path.slice("/widget/".length)))) ?? c.notFound());
  }

  if (s.cfg.SERVE_CONSOLE) {
    const serveConsole = serveDir({
      root: CONSOLE_DIR,
      cacheControl: () => "no-cache",
      headers: {
        "content-security-policy":
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'",
      },
    });
    const serveDemo = serveDir({ root: CONSOLE_DIR, cacheControl: () => "no-cache", headers: { "content-security-policy": DEMO_CSP } });
    // The browser side of passkeys, from its package (the console has no build step), loaded only when used.
    const webauthn = webAuthnBundle();
    app.get("/admin/vendor/webauthn.js", (c) => {
      if (!webauthn) return c.notFound();
      return c.body(webauthn, 200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" });
    });
    app.get("/", (c) => c.redirect("/admin/"));
    app.get("/admin", (c) => c.redirect("/admin/"));
    app.get("/admin/*", async (c) => (await serveConsole(c, `admin/${c.req.path.slice("/admin/".length) || "index.html"}`)) ?? c.notFound());
    // The demo page embeds the widget like a third-party site would, on the console's origin: its own rule (DEMO_CSP).
    app.get("/demo", async (c) => (await serveDemo(c, "demo.html")) ?? c.notFound());
    app.get("/demo/demo.js", async (c) => (await serveDemo(c, "demo.js")) ?? c.notFound());
    const sites = demoSitesPayload();
    app.get("/demo/sites.json", (c) => {
      c.header("cache-control", "no-cache");
      return c.json(sites);
    });
  }

  return app;
}
