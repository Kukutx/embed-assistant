import type { Context, Hono } from "hono";
import { ReadinessConfirmation, ReadinessConfirmInput, ReadinessList, ReadinessQuery, ReadinessWithdrawInput, WidgetReadiness } from "@embed-assistant/protocol";
import { badRequest, notFound } from "../../lib/errors.js";
import { getWidget } from "../../db/store.js";
import { confirmItem, confirmProblem, widgetReadiness, withdrawItem, type ReadinessDeps } from "../../readiness/readiness.js";
import { actorName, param, route } from "../define.js";
import type { AppEnv, Services } from "../env.js";

const tid = (c: Context<AppEnv>) => c.get("tenantId");

/** The readiness check of each widget, and the items a person confirms by hand. */
export function readinessRoutes(app: Hono<AppEnv>, s: Services): void {
  const { sql } = s;
  const A = "Admin";
  const deps = (): ReadinessDeps => ({
    sql,
    models: s.models,
    defaultRetentionDays: s.cfg.DEFAULT_RETENTION_DAYS,
    warnDays: s.cfg.MODEL_EXPIRY_WARNING_DAYS,
    evalPassPercent: s.cfg.READINESS_EVAL_PASS_PERCENT,
  });
  const describeChecks =
    "Each item has a stable `id`, a `severity` (`blocking` or `advice`), a `state` (`ok`, `todo`, `confirmed`), a `reason` code with `params`, " +
    "and `fix` (the console page and item where it is fixed). Manual items are never decided by the server: they stay `todo` until an admin confirms them. " +
    "The checks and their reasons are listed in docs/operations.md (Readiness check). It is advice: nothing stops a widget that is not ready.";

  route(app, {
      method: "get", path: "/v1/admin/readiness", tag: A, summary: "Readiness of every widget (or of one assistant's widgets)",
      description: describeChecks, auth: "admin", query: ReadinessQuery, response: { status: 200, schema: ReadinessList },
    },
    async (c, { query }) => c.json({ items: await widgetReadiness(deps(), tid(c), query.assistantId ? { assistantId: query.assistantId } : {}) }));

  route(app, {
      method: "get", path: "/v1/admin/widgets/{id}/readiness", tag: A, summary: "Readiness of a widget",
      description: describeChecks, auth: "admin", response: { status: 200, schema: WidgetReadiness },
    },
    async (c) => {
      const [r] = await widgetReadiness(deps(), tid(c), { widgetId: param(c, "id") });
      if (!r) throw notFound("widget");
      return c.json(r);
    });

  /** 404 without the widget; 400 with `reason: unknown_check | not_confirmable` for a check no person confirms. */
  async function checkTarget(c: Context<AppEnv>, checkId: string): Promise<void> {
    if (!(await getWidget(sql, tid(c), param(c, "id")))) throw notFound("widget");
    const problem = confirmProblem(checkId);
    if (problem) throw badRequest(problem === "unknown_check" ? `unknown readiness check "${checkId}"` : `readiness check "${checkId}" is computed and cannot be confirmed by hand`, { reason: problem });
  }

  route(app, {
      method: "post", path: "/v1/admin/widgets/{id}/readiness/confirm", tag: A, summary: "Confirm a readiness item by hand",
      description:
        "For manual items (decided by a person, such as the data-protection officer's review) and open items an admin accepts as intended (such as answers with quotes only). " +
        "Records who confirmed it and when, with an optional note; confirming again replaces it. A computed item answers 400 with `reason: not_confirmable`, an unknown one `unknown_check`.",
      auth: "admin", body: ReadinessConfirmInput, response: { status: 200, schema: ReadinessConfirmation },
    },
    async (c, { body }) => {
      await checkTarget(c, body.check);
      return c.json(await confirmItem(sql, tid(c), param(c, "id"), body.check, actorName(c), body.note));
    });

  route(app, {
      method: "post", path: "/v1/admin/widgets/{id}/readiness/withdraw", tag: A, summary: "Withdraw a confirmation",
      description: "The item is open again. 404 when it was not confirmed.", auth: "admin", body: ReadinessWithdrawInput, response: { status: 204 },
    },
    async (c, { body }) => {
      await checkTarget(c, body.check);
      if (!(await withdrawItem(sql, tid(c), param(c, "id"), body.check))) throw notFound("confirmation");
      return c.body(null, 204);
    });
}
