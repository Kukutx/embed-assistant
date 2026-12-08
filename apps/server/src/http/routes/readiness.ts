import type { Context, Hono } from "hono";
import { ReadinessConfirmation, ReadinessConfirmInput, ReadinessList, ReadinessQuery, ReadinessWithdrawInput, WidgetReadiness, WidgetReadinessQuery } from "@embed-assistant/protocol";
import { badRequest, conflictBecause, notFound } from "../../lib/errors.js";
import { getWidget } from "../../db/store.js";
import { confirmItem, confirmProblem, readinessItem, widgetReadiness, withdrawItem, type ReadinessDeps } from "../../readiness/readiness.js";
import { actorName, param, route } from "../define.js";
import type { AppEnv, Services } from "../env.js";

const tid = (c: Context<AppEnv>) => c.get("tenantId");

/** The readiness check of each widget, and the items a person confirms by hand. */
export function readinessRoutes(app: Hono<AppEnv>, s: Services): void {
  const { sql } = s;
  const A = "Admin";
  const deps = (timeZone?: string): ReadinessDeps => ({
    sql,
    models: s.models,
    defaultRetentionDays: s.cfg.DEFAULT_RETENTION_DAYS,
    secretsKey: s.secretsKey,
    publicBaseUrl: s.cfg.PUBLIC_BASE_URL,
    warnDays: s.cfg.MODEL_EXPIRY_WARNING_DAYS,
    evalPassPercent: s.cfg.READINESS_EVAL_PASS_PERCENT,
    timeZone,
  });
  const describeChecks =
    "Each item has a stable `id`, a `severity` (`blocking` or `advice`), a `state` (`ok`, `todo`, `confirmed`), a `reason` code with `params`, " +
    "and `fix` (the console page and item where it is fixed). Manual items are never decided by the server: they stay `todo` until an admin confirms them. " +
    "A confirmation holds while what it covered stays the same; after a change it comes back with `outdated: true` and the item is `todo` again. " +
    "`tz`: the viewer's time zone (IANA), in which the days to a model's end date are counted; absent or unknown: UTC. " +
    "The checks and their reasons are listed in docs/operations.md (Readiness check). It is advice: nothing stops a widget that is not ready.";

  route(app, {
      method: "get", path: "/v1/admin/readiness", tag: A, summary: "Readiness of every widget (or of one assistant's widgets)",
      description: describeChecks, auth: "admin", query: ReadinessQuery, response: { status: 200, schema: ReadinessList },
    },
    async (c, { query }) => c.json({ items: await widgetReadiness(deps(query.tz), tid(c), query.assistantId ? { assistantId: query.assistantId } : {}) }));

  route(app, {
      method: "get", path: "/v1/admin/widgets/{id}/readiness", tag: A, summary: "Readiness of a widget",
      description: describeChecks, auth: "admin", query: WidgetReadinessQuery, response: { status: 200, schema: WidgetReadiness },
    },
    async (c, { query }) => {
      const [r] = await widgetReadiness(deps(query.tz), tid(c), { widgetId: param(c, "id") });
      if (!r) throw notFound("widget");
      return c.json(r);
    });

  const changed = (check: string, state: string) => conflictBecause(`readiness item "${check}" changed since it was shown: read it again`, "changed", { state });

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
        "Records who confirmed it and when, with an optional note, for what the item covers (such as the notice's text): when that changes, the item is open again. " +
        "Send the item's `fingerprint` and `revision` as they were shown: when the item changed since (another text saved meanwhile), 409 with `reason: changed` and nothing is recorded, " +
        "so a confirmation never covers what the person did not see; the same when another confirmation or a withdrawal was recorded meanwhile (also one confirmed and withdrawn again): what is there is kept. " +
        "Confirming an outdated confirmation again replaces it. " +
        "A computed item answers 400 with `reason: not_confirmable`, an unknown one `unknown_check`; an item that is not open now (done, already confirmed, " +
        "or not on this widget's list) 409 with `reason: not_open` and `state` (`ok`, `confirmed` or `not_applicable`).",
      auth: "admin", body: ReadinessConfirmInput, response: { status: 200, schema: ReadinessConfirmation },
    },
    async (c, { body }) => {
      await checkTarget(c, body.check);
      const notOpen = (x: Awaited<ReturnType<typeof readinessItem>>) =>
        conflictBecause(`readiness item "${body.check}" is not open for this widget`, "not_open", { state: x?.item.state ?? "not_applicable" });
      const now = await readinessItem(deps(), tid(c), param(c, "id"), body.check);
      if (!now || now.item.state !== "todo" || !now.fingerprint) throw notOpen(now);
      // Changed, confirmed or withdrawn since it was shown: the person confirms what they read, never what was saved meanwhile.
      if (body.fingerprint !== now.fingerprint || body.revision !== now.item.revision) throw changed(body.check, now.item.state);
      const saved = await confirmItem(sql, tid(c), param(c, "id"), body.check, actorName(c), body.note, now.fingerprint, body.revision, now.recipients);
      if (saved) return c.json(saved);
      // A confirmation or a withdrawal was recorded, or the widget deleted, since it was read: kept as it is.
      const after = await readinessItem(deps(), tid(c), param(c, "id"), body.check);
      throw !after || after.item.state !== "todo" ? notOpen(after) : changed(body.check, after.item.state);
    });

  route(app, {
      method: "post", path: "/v1/admin/widgets/{id}/readiness/withdraw", tag: A, summary: "Withdraw a confirmation",
      description:
        "The item is open again. Send the item's `revision` as it was shown: when another confirmation was recorded since, 409 with `reason: changed` and `state`, " +
        "and that one is kept. 404 when the item is not confirmed (never, or withdrawn already).",
      auth: "admin", body: ReadinessWithdrawInput, response: { status: 204 },
    },
    async (c, { body }) => {
      await checkTarget(c, body.check);
      const done = await withdrawItem(sql, tid(c), param(c, "id"), body.check, body.revision);
      if (done === "none") throw notFound("confirmation");
      if (done === "changed") throw changed(body.check, (await readinessItem(deps(), tid(c), param(c, "id"), body.check))?.item.state ?? "not_applicable");
      return c.body(null, 204);
    });
}
