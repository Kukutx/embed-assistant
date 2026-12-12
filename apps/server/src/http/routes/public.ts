import type { Hono } from "hono";
import {
  ACCESS_PUBLIC,
  ACCESS_USERS,
  BRAND_ICON_FALLBACK,
  CreateSessionRequest,
  ErrorCode,
  PROTOCOL_VERSION,
  PublicWidgetConfig,
  Session,
} from "@m-ai-a/protocol";
import { UserTokenError, verifyUserToken } from "../../auth/userToken.js";
import { answerLanguagesOf, getAssistant, handoffOf, pauseOf, styleOf, widgetLocaleOf, type WidgetRow } from "../../db/store.js";
import { messages } from "../../i18n/messages.js";
import { publicTextsOf } from "../../i18n/versions.js";
import { cachedLogo, logoHeaders, widgetLogoUrl } from "../../lib/brand.js";
import { launcherLookOf } from "../../lib/launcherLook.js";
import { privacyAckOf } from "../../lib/privacyAck.js";
import { ApiError, notFound, signInRequired } from "../../lib/errors.js";
import { metrics } from "../../lib/metrics.js";
import { anonymousWithoutOrigin } from "../../config.js";
import { randomToken } from "../../lib/ids.js";
import { budgetUsedUp } from "../../lib/rateLimit.js";
import { readSecret, SECRET_UNREADABLE } from "../../lib/storedSecrets.js";
import { chosenLists, loadChecks, loadItems } from "../../suggestions/lists.js";
import { param, route } from "../define.js";
import type { AppEnv, Services } from "../env.js";
import { assertOrigin, matchesEtag, type WidgetCache } from "../middleware.js";

const USER_SESSION_MAX_SECONDS = 3600;
/** How long the public config reuses a widget's budget check: enough for a notice, and one query a widget at most. */
export const BUDGET_CHECK_MS = 30_000;

/** The acknowledgement as the public config sends it: the address per language travels in `texts[L].privacyUrl`. */
const publicAck = (a: ReturnType<typeof privacyAckOf>): PublicWidgetConfig["privacyAck"] =>
  a && { version: a.version, url: a.url, texts: a.texts, reaskDays: a.reaskDays };

export function publicRoutes(app: Hono<AppEnv>, s: Services, widgets: WidgetCache): void {
  /** Whether each widget's daily token budget was used up, as last checked (per process). */
  const budgetChecks = new Map<string, { at: number; usedUp: boolean }>();
  async function budgetGone(widget: WidgetRow): Promise<boolean> {
    const now = Date.now();
    const seen = budgetChecks.get(widget.id);
    if (seen && now - seen.at < BUDGET_CHECK_MS) return seen.usedUp;
    const usedUp = (await budgetUsedUp(s.sql, s.cfg.DEFAULT_DAILY_TOKEN_BUDGET, { tenantId: widget.tenant_id, widgetId: widget.id, budget: widget.daily_token_budget })) !== null;
    if (budgetChecks.size >= 10_000) for (const [id, c] of budgetChecks) if (now - c.at >= BUDGET_CHECK_MS) budgetChecks.delete(id);
    budgetChecks.set(widget.id, { at: now, usedUp });
    return usedUp;
  }

  /** The saved theme for visitors: `brand` becomes the address of the organization's logo, or the fallback icon without one. */
  async function publicTheme(widget: WidgetRow): Promise<PublicWidgetConfig["theme"]> {
    const t = widget.theme;
    if (t.icon !== "brand") return { ...t, icon: t.icon };
    const logo = await cachedLogo(s.sql, widget.tenant_id);
    return { ...t, icon: BRAND_ICON_FALLBACK, iconUrl: logo ? widgetLogoUrl(s.cfg.PUBLIC_BASE_URL, widget.id, logo) : null };
  }

  route(
    app,
    {
      method: "get",
      path: "/v1/widgets/{widgetId}/config",
      tag: "Widget",
      summary: "Public widget configuration",
      description: "Everything the widget needs to render before the first message. Cacheable for a minute (so a pause or a resume reaches pages loaded afterwards within a minute; questions are refused at once).",
      auth: "none",
      response: { status: 200, schema: PublicWidgetConfig },
    },
    async (c) => {
      const widget = await widgets.get(param(c, "widgetId"));
      if (!widget) throw notFound("widget");
      assertOrigin(c, widget);
      const assistant = await getAssistant(s.sql, widget.tenant_id, widget.assistant_id);
      if (!assistant) throw notFound("widget");
      const models = s.models.forTenant(widget.tenant_id);
      // The main texts in the widget's language, and the versions of the other languages it can offer.
      const local = publicTextsOf(assistant, widget);
      const pause = pauseOf(widget);
      // No language model answers now (none, all failing, or the budget used up): answers are only quotes.
      const quotes = !models.answersNow(assistant.model_alias) || (await budgetGone(widget));
      // The suggested questions for that mode, by what the last check of the sources found.
      const items = await loadItems(s.sql, assistant);
      const anyListed = items.length > 0 || local.assistant.suggestions.length > 0 || Object.values(local.texts).some((v) => v.suggestions?.length);
      const checks = anyListed ? await loadChecks(s.sql, assistant.tenant_id, assistant.id) : { get: () => undefined };
      const lists = chosenLists(local.mainLocale, local.assistant.suggestions, local.texts, checks, quotes ? "quotes" : "model", items);
      const address = styleOf(assistant).address;
      const answerLanguages = answerLanguagesOf(widget);
      // The button settings of 1.0.47 that change something, and the loader's one flag to fetch their file. A rotating
      // hint has questions to show when a visitor may ask (not signed-in only) and a language lists one now (the lists
      // hold only those of the answer mode).
      const asks = widget.access !== "signed-in" && [lists.main, ...Object.values(lists.texts)].some((v) => !!v.suggestions?.some((q) => q.trim()));
      const look = launcherLookOf(await publicTheme(widget), lists.texts, asks, pause?.mode ?? null);
      // With handoff on (1.0.47): asking first, the limit on a wait and what follows it, and the card's texts per language.
      const handoff = handoffOf(assistant.handoff);
      const languages = handoff.enabled
        ? Object.fromEntries(Object.entries(local.languages).map(([l, v]) => [l, { ...v, handoff: messages(l).handoffCard }]))
        : local.languages;
      const body: PublicWidgetConfig = {
        widgetId: widget.id,
        assistant: {
          name: local.assistant.name,
          greeting: local.assistant.greeting,
          suggestions: lists.main.suggestions,
          suggestionsQuotesReady: lists.main.suggestionsQuotesReady,
          placeholder: local.assistant.placeholder,
          disclaimer: local.assistant.disclaimer,
          ...(address && address !== "default" ? { address } : {}),
        },
        theme: look.theme,
        ...(look.look ? { launcherLook: true as const } : {}),
        defaultLocale: widgetLocaleOf(widget),
        mainLocale: local.mainLocale,
        texts: lists.texts,
        languages,
        ...(answerLanguages.mode === "list" ? { answerLanguages: answerLanguages.list } : {}),
        ...(quotes ? { answerMode: "quotes" as const } : {}),
        features: {
          ...widget.features,
          voice: widget.features.voice ?? false,
          attachments: widget.features.attachments === true && models.supportsVision(assistant.model_alias),
          files: widget.features.attachments === true && models.hasLanguageModel(assistant.model_alias),
          helpCenter: widget.features.helpCenter === true,
        },
        access: widget.access,
        signInUrl: widget.sign_in_url,
        signInMessage: widget.sign_in_message || null,
        memory: assistant.memory && models.hasLanguageModel(assistant.model_alias),
        handoff: {
          enabled: handoff.enabled,
          url: handoff.url,
          label: local.assistant.handoffLabel,
          ...(handoff.enabled
            ? { confirm: handoff.confirm!, waitMinutes: handoff.waitMinutes!, afterWait: handoff.afterWait!, phone: handoff.phone ?? null, email: handoff.email ?? null }
            : {}),
        },
        privacyAck: publicAck(privacyAckOf(widget)),
        // What visitors see while paused; never when or by whom.
        paused: pause && { mode: pause.mode },
        protocolVersion: PROTOCOL_VERSION,
      };
      c.header("Cache-Control", "public, max-age=60");
      return c.json(body);
    },
  );

  route(
    app,
    {
      method: "get",
      path: "/v1/widgets/{widgetId}/logo",
      tag: "Widget",
      summary: "Organization logo of a widget",
      description:
        "The organization's logo (console look) for the widget's button and header, only while the widget is set to show it " +
        "(theme `icon: brand`; the public config links it as `theme.iconUrl`). 404 otherwise. Cacheable for 5 minutes; answers If-None-Match with 304.",
      auth: "none",
      response: { status: 200, description: "The logo (PNG, JPEG or WebP)", contentType: "image/*" },
    },
    async (c) => {
      const widget = await widgets.get(param(c, "widgetId"));
      if (!widget) throw notFound("widget");
      assertOrigin(c, widget);
      // Only for widgets that show it: the endpoint must not serve images for anything else.
      const logo = widget.theme.icon === "brand" ? await cachedLogo(s.sql, widget.tenant_id) : null;
      if (!logo) throw notFound("logo");
      // Loadable from the sites that embed the widget.
      const headers = logoHeaders(logo, true);
      // c.body keeps the CORS headers set before the handler.
      if (matchesEtag(c.req.header("if-none-match"), headers.etag!)) return c.body(null, 304, headers);
      return c.body(new Uint8Array(logo.bytes), 200, { ...headers, "content-length": String(logo.bytes.byteLength) });
    },
  );

  route(
    app,
    {
      method: "post",
      path: "/v1/sessions",
      tag: "Widget",
      summary: "Start a chat session",
      description:
        "Exchanges an optional host-signed user token (HS256 JWT signed with the widget identity secret) for a " +
        "short-lived session token. Without a user token the visitor is anonymous and can only read `public` knowledge; " +
        "a widget for signed-in users only (`access: signed-in`) refuses that with 403 `sign_in_required`.",
      auth: "none",
      body: CreateSessionRequest,
      response: { status: 201, schema: Session },
    },
    async (c, { body }) => {
      await s.limiter.hit(`sess:ip:${c.get("clientIp")}`, s.cfg.RATE_LIMIT_SESSIONS_PER_HOUR_IP, 3600);
      const widget = await widgets.get(body.widgetId);
      if (!widget) throw notFound("widget");
      assertOrigin(c, widget);
      if (!body.userToken && widget.access === "signed-in") throw signInRequired();
      // Each anonymous session is a new visitor with its own limits: scripts must not mint them freely.
      if (!body.userToken && !c.req.header("origin") && !anonymousWithoutOrigin(s.cfg)) {
        metrics.rejected.inc({ reason: "anonymous_without_origin" });
        throw new ApiError(ErrorCode.OriginNotAllowed, "anonymous sessions are only started from a web page (Origin header); sign the user in with a user token instead");
      }

      let subjectId: string;
      let subjectKind: "anonymous" | "user";
      let subjectName: string | null = null;
      let subjectEmail: string | null = null;
      let access: string[];
      let maxExp: number | undefined;
      if (body.userToken) {
        // A widget for signed-in users only: the visitor must sign in again; otherwise a plain 401. Both say why.
        const refused = (reason: string, message: string) =>
          widget.access === "signed-in"
            ? new ApiError(ErrorCode.SignInRequired, `sign in again: ${message}`, { reason })
            : new ApiError(ErrorCode.Unauthorized, message, { reason });
        // A secret saved under another SECRET_KEY verifies no token: every token is refused, as without one.
        const secret = readSecret(s.secretsKey, widget.identity_secret, { kind: "widget", id: widget.id, tenantId: widget.tenant_id }, s.log);
        if (secret === null) {
          throw refused(SECRET_UNREADABLE, "the widget's identity secret cannot be read on the server (it was saved under another SECRET_KEY): an administrator must rotate it");
        }
        const claims = await verifyUserToken(body.userToken, secret).catch((err: unknown) => {
          if (!(err instanceof UserTokenError)) throw err;
          throw refused(err.reason, err.message);
        });
        subjectId = `user:${claims.sub}`;
        subjectKind = "user";
        subjectName = claims.name ?? null;
        subjectEmail = claims.email ?? null;
        access = [...new Set([ACCESS_PUBLIC, ACCESS_USERS, ...(claims.groups ?? [])])];
        // Group changes on the host side take effect within an hour at most.
        maxExp = Math.floor(Date.now() / 1000) + USER_SESSION_MAX_SECONDS;
      } else {
        subjectId = `anon:${body.anonymousId ?? randomToken(18)}`;
        subjectKind = "anonymous";
        access = [ACCESS_PUBLIC];
      }

      const { token, expiresAt } = await s.sessions.sign(
        {
          tenantId: widget.tenant_id,
          widgetId: widget.id,
          assistantId: widget.assistant_id,
          subjectId,
          subjectKind,
          subjectName,
          subjectEmail,
          access,
          locale: body.locale ?? null,
        },
        maxExp,
      );
      const res: Session = {
        token,
        expiresAt: expiresAt.toISOString(),
        subject: { id: subjectId, kind: subjectKind, name: subjectName },
      };
      c.header("Cache-Control", "no-store");
      return c.json(res, 201);
    },
  );
}
