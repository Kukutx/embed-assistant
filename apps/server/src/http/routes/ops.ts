import type { Hono } from "hono";
import { z } from "zod";
import { metrics } from "../../lib/metrics.js";
import { safeEqual, sha256 } from "../../lib/crypto.js";
import { unauthorized } from "../../lib/errors.js";
import { openApiDocument, route } from "../define.js";
import type { AppEnv, Services } from "../env.js";
import { bearer } from "../middleware.js";

const Health = z.object({ status: z.enum(["ok", "unavailable"]), version: z.string() });

export function opsRoutes(app: Hono<AppEnv>, s: Services): void {
  route(app, { method: "get", path: "/healthz", tag: "Ops", summary: "Liveness", auth: "none", response: { status: 200, schema: Health } },
    (c) => c.json({ status: "ok" as const, version: s.version }));

  route(app, { method: "get", path: "/readyz", tag: "Ops", summary: "Readiness (database reachable, not shutting down)", auth: "none", response: { status: 200, schema: Health } },
    async (c) => {
      // While shutting down, load balancers should stop sending new questions here.
      if (!s.executor.accepting) return c.json({ status: "unavailable" as const, version: s.version }, 503);
      try {
        await s.sql`SELECT 1`;
        return c.json({ status: "ok" as const, version: s.version });
      } catch {
        return c.json({ status: "unavailable" as const, version: s.version }, 503);
      }
    });

  route(app, { method: "get", path: "/metrics", tag: "Ops", summary: "Prometheus metrics", auth: "none", response: { status: 200, description: "Prometheus text format", contentType: "text/plain" } },
    async (c) => {
      if (s.cfg.METRICS_TOKEN) {
        const token = bearer(c) ?? "";
        if (!safeEqual(sha256(token), sha256(s.cfg.METRICS_TOKEN))) throw unauthorized();
      }
      const extra =
        `# HELP ga_active_runs Runs executing or waiting in this process\n# TYPE ga_active_runs gauge\nga_active_runs ${s.executor.activeCount}\n` +
        `# HELP ga_queued_runs Runs waiting for a free slot (MAX_CONCURRENT_RUNS)\n# TYPE ga_queued_runs gauge\nga_queued_runs ${s.executor.queuedCount}\n`;
      const body = metrics.render() + "\n" + extra;
      // Dashboards and alerts made before 1.0.45 read the ea_ names: every metric is also served under its old name (alias until 1.0.48).
      return c.text(body + "\n" + body.replace(/^(# (?:HELP|TYPE) )?ga_/gm, "$1ea_"), 200, { "content-type": "text/plain; version=0.0.4" }); // alias until 1.0.48
    });

  app.get("/openapi.json", (c) => {
    c.header("Access-Control-Allow-Origin", "*");
    return c.json(openApiDocument(s.cfg.PUBLIC_BASE_URL, s.version));
  });
}
