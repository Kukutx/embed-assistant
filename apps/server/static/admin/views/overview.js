import { allowed } from "../lib/auth.js";
import { LANG, plural, tx } from "../lib/i18n.js";
import { api, busy, downloadFile, errorNotice, fmtBytes, fmtDuration, fmtNumber, h, hashParam, headRow, opener, present, showError, technicalDetails, viewerZone } from "../lib/ui.js";
import { csvSeparator } from "./answers.js";
import { fmtDay, pauseText, sentences } from "../lib/readiness.js";
import { aliasName } from "./models.js";
import { quickStart } from "./quickstart.js";
import { listWords, partialRead } from "./knowledge.js";

export async function overview(main) {
  const days = [7, 30, 90].includes(Number(hashParam("days"))) ? Number(hashParam("days")) : 7;
  // The browser's IANA zone; the server refuses UTC offsets ("+02:00"), so anything else counts as UTC.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // The zone the page counts days in (the last one loaded): the export uses it too.
  let shownZone = "UTC";
  const load = (tz) => {
    shownZone = tz;
    return Promise.all([
      api("GET", `/overview?days=${days}&tz=${encodeURIComponent(tz)}`),
      api("GET", `/usage?days=${days}`),
      api("GET", "/models"),
      // Older servers have no capacity report (404): the page works without it. Other errors are shown.
      api("GET", `/capacity?days=${days}&tz=${encodeURIComponent(tz)}`).catch((err) => (err.status === 404 ? null : { error: err })),
    ]);
  };
  // A zone the server does not know (an alias, a newer one): days in UTC, as before.
  const unknownZone = (err) => err?.status === 400 && (err.details ?? []).some((d) => d.reason === "time_zone");
  const [ov, usage, models, cap] = zone && /^[A-Za-z]/.test(zone) && zone !== "UTC"
    ? await load(zone).catch((err) => (unknownZone(err) ? load("UTC") : Promise.reject(err)))
    : await load("UTC");
  const exportFrom = { from: ov.current.from, tz: shownZone };
  const setup = allowed("config:read") ? await setupCard(models).catch(() => null) : null;
  // Widgets with a blocking readiness item open, and MCP servers in use with new or changed tools that wait for a person
  // (none listed when they cannot be read), asked for together.
  const [notReady, toApprove] = allowed("config:read")
    ? await Promise.all([
        api("GET", `/readiness?tz=${encodeURIComponent(viewerZone())}`).then((r) => r.items.filter((w) => !w.ready), () => []),
        api("GET", "/mcp-servers").then((list) => list.filter((x) => x.enabled && x.pendingTools > 0), () => []),
      ])
    : [[], []];
  const { current: cur, previous: prev } = ov;
  const rate = (n, d) => (d ? n / d : null);
  const pct = (r) => (r === null ? "—" : new Intl.NumberFormat(LANG, { style: "percent", maximumFractionDigits: 0 }).format(r));
  /** Change against the previous period: relative for counts, in points for rates. `better` is +1, -1 or 0 (neutral). */
  const delta = (now, before, { points = false, better = 0 } = {}) => {
    if (now === null || before === null) return h("div", { class: "delta muted", text: tx("no data for the previous {0} days", days) });
    let d;
    let label;
    if (points) {
      d = Math.round((now - before) * 100);
      const sign = `${d > 0 ? "+" : d < 0 ? "−" : "±"}${Math.abs(d)}`;
      label = plural(Math.abs(d), tx("{0} pt", sign), tx("{0} pts", sign));
    } else if (before === 0) {
      if (now === 0) return h("div", { class: "delta muted", text: tx("same as the previous {0} days", days) });
      return h("div", { class: "delta muted", text: tx("none in the previous {0} days", days) });
    } else {
      d = Math.round(((now - before) / before) * 100);
      label = `${d > 0 ? "+" : d < 0 ? "−" : "±"}${Math.abs(d)}%`;
    }
    const tone = !d || !better ? "" : d * better > 0 ? " up" : " down";
    return h("div", { class: `delta${tone}` }, h("span", { class: "arrow", "aria-hidden": "true", text: d > 0 ? "▲" : d < 0 ? "▼" : "●" }), " ", tx("{0} vs previous {1} days", label, days));
  };
  const kpi = (title, value, detail, change, href) =>
    h(
      href ? "a" : "div",
      { class: "card stat kpi", href },
      h("div", { class: "k", text: title }),
      h("div", { class: "v", text: String(value) }),
      detail ? h("div", { class: "small muted", text: detail }) : null,
      change,
    );
  const sat = (p) => rate(p.feedbackUp, p.feedbackUp + p.feedbackDown);
  const can = (perm) => allowed(perm);
  main.append(
    ...present(
      h(
        "div",
        { class: "row", style: "margin-bottom:12px" },
        ...[7, 30, 90].map((d) => h("button", { class: `btn${d === days ? " primary" : ""}`, text: tx("{0} days", d), onclick: () => (location.hash = `#/overview?days=${d}`) })),
        exportButton(tx("Download the figures of these {0} days as a spreadsheet (CSV), one row per day: conversations, questions, tokens and estimated cost.", days), () => ({ ...exportFrom, bucket: "day", by: "organisation" })),
      ),
      setup,
      h(
        "div",
        { class: "grid" },
        kpi(tx("Conversations"), fmtNumber(cur.conversations), plural(cur.questions, tx("{0} question", fmtNumber(cur.questions)), tx("{0} questions", fmtNumber(cur.questions))), delta(cur.conversations, prev.conversations), can("conversations:read") ? "#/conversations" : null),
        kpi(
          tx("Resolved by the assistant"),
          pct(rate(cur.resolved, cur.engaged)),
          tx("{0} of {1} conversations with an answer", fmtNumber(cur.resolved), fmtNumber(cur.engaged)),
          delta(rate(cur.resolved, cur.engaged), rate(prev.resolved, prev.engaged), { points: true, better: 1 }),
          `#/insights?days=${days}`,
        ),
        kpi(
          tx("Handed to a person"),
          fmtNumber(cur.handoffs),
          tx("{0} of conversations", pct(rate(cur.handoffs, cur.conversations))),
          delta(rate(cur.handoffs, cur.conversations), rate(prev.handoffs, prev.conversations), { points: true, better: -1 }),
          can("conversations:read") ? "#/inbox" : null,
        ),
        kpi(
          tx("Questions without an answer"),
          pct(rate(cur.unanswered, cur.questions)),
          tx("{0} of {1} questions found no knowledge", fmtNumber(cur.unanswered), fmtNumber(cur.questions)),
          delta(rate(cur.unanswered, cur.questions), rate(prev.unanswered, prev.questions), { points: true, better: -1 }),
          `#/insights?days=${days}`,
        ),
        kpi(tx("Helpful ratings"), pct(sat(cur)), `${fmtNumber(cur.feedbackUp)} 👍 · ${fmtNumber(cur.feedbackDown)} 👎`, delta(sat(cur), sat(prev), { points: true, better: 1 }), `#/insights?days=${days}`),
      ),
      h("div", { class: "split" }, dailyChart(ov.daily), attentionCard(ov.attention, days, notReady, toApprove)),
      cap?.error ? healthError(cap.error) : cap ? healthSection(cap, days) : null,
      usageDetails(usage, models, days, exportFrom),
    ),
  );
}

/** The usage export (GET /usage/export) as a CSV download, in the separator spreadsheets expect in the console's language. */
function exportButton(title, query) {
  return h("button", {
    class: "btn",
    type: "button",
    text: tx("Export"),
    title,
    onclick: (e) =>
      busy(e.currentTarget, () => {
        const q = new URLSearchParams({ format: "csv", ...(csvSeparator() === ";" ? { separator: "semicolon" } : {}), ...query() });
        return downloadFile(`/usage/export?${q}`, "usage.csv").catch(showError);
      }),
  });
}

/** Conversations per day; hover or focus a day for its resolved and handed-off counts. */
function dailyChart(daily) {
  const NS = "http://www.w3.org/2000/svg";
  const s = (tag, attrs = {}) => {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  };
  const max = Math.max(1, ...daily.map((d) => d.conversations));
  const W = 600;
  const H = 140;
  const top = 4;
  const slot = W / daily.length;
  const bar = Math.max(2, Math.min(28, slot - 4));
  const day = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString(LANG, { day: "numeric", month: "short" });
  const tip = h("div", { class: "chart-tip", hidden: true });
  const wrap = h("div", { class: "chart-wrap" });
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", class: "chart", role: "group", "aria-label": tx("Conversations per day") });
  svg.append(s("line", { x1: 0, x2: W, y1: H - 0.5, y2: H - 0.5, class: "axis", "vector-effect": "non-scaling-stroke" }));
  daily.forEach((d, i) => {
    const x = i * slot + (slot - bar) / 2;
    const hgt = (d.conversations / max) * (H - top);
    const lines = [[tx("Conversations"), d.conversations], [tx("Resolved by the assistant"), d.resolved], [tx("Handed to a person"), d.handoffs]];
    const g = s("g", { class: "col", tabindex: 0, role: "img", "aria-label": `${day(d.date)}: ${lines.map(([k, v]) => `${k} ${v}`).join(", ")}` });
    g.append(s("rect", { x: i * slot, y: 0, width: slot, height: H, class: "hit" }));
    if (d.conversations) g.append(s("path", { d: roundedTop(x, H, bar, hgt, Math.min(4, bar / 2, hgt)), class: "bar" }));
    const show = () => {
      tip.replaceChildren(h("strong", { text: day(d.date) }), ...lines.map(([k, v]) => h("div", {}, `${k}: `, h("b", { text: String(v) }))));
      tip.hidden = false;
      const room = wrap.clientWidth;
      const center = ((i + 0.5) / daily.length) * room;
      tip.style.left = `${Math.max(0, Math.min(room - tip.offsetWidth, center - tip.offsetWidth / 2))}px`;
    };
    g.addEventListener("mouseenter", show);
    g.addEventListener("focus", show);
    g.addEventListener("mouseleave", () => (tip.hidden = true));
    g.addEventListener("blur", () => (tip.hidden = true));
    svg.append(g);
  });
  wrap.append(h("div", { class: "chart-max", text: String(max) }), svg, tip, h("div", { class: "chart-ticks" }, h("span", { text: day(daily[0].date) }), h("span", { text: day(daily.at(-1).date) })));
  const total = daily.reduce((n, d) => n + d.conversations, 0);
  return h("div", { class: "card" }, h("h2", { text: tx("Conversations per day") }), total ? wrap : h("p", { class: "muted", text: tx("No conversations in this period yet.") }));
}

/** A bar from the baseline up, rounded only at its data end. */
function roundedTop(x, base, w, hgt, r) {
  const y = base - hgt;
  return `M${x},${base}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${base}Z`;
}

function attentionCard(a, days, notReady = [], toApprove = []) {
  const item = (n, text, href, detail) => h("li", {}, h("span", { class: "badge warn", text: String(n) }), " ", href ? h("a", { href, text }) : h("span", { text }), detail ? h("div", { class: "small muted clamp", text: detail }) : null);
  const rows = [
    a.waitingHandoffs && allowed("conversations:read") ? item(a.waitingHandoffs, tx("visitors waiting for a person"), "#/inbox") : null,
    // The questions and answers themselves are in Insights only for roles that read conversations: others get the count.
    a.knowledgeGaps
      ? allowed("conversations:read")
        ? item(a.knowledgeGaps, tx("questions found no knowledge: write the answers"), `#/insights?days=${days}`)
        : item(a.knowledgeGaps, tx("questions found no knowledge"))
      : null,
    a.downvoted
      ? allowed("conversations:read")
        ? item(a.downvoted, tx("answers rated not helpful: correct them"), `#/insights?days=${days}`)
        : item(a.downvoted, tx("answers rated not helpful"))
      : null,
    a.failedAnswers ? item(a.failedAnswers, tx("answers failed with an error"), allowed("conversations:read") ? "#/conversations" : null) : null,
    ...a.failedSources.map((x) => item("!", tx("Knowledge sync failed: {0}", x.name), "#/knowledge", x.error)),
    ...a.failedMcpServers.map((x) => item("!", tx("MCP server not reachable: {0}", x.name), "#/mcp", x.error)),
    // New or changed tools are off until an Owner or Admin approves them as listed now.
    ...toApprove.map((x) =>
      item(
        x.pendingTools,
        plural(x.pendingTools, tx("tool to approve on the MCP server {0}", x.title), tx("tools to approve on the MCP server {0}", x.title)),
        `#/mcp?tools=${encodeURIComponent(x.id)}`,
        plural(x.pendingTools, tx("The assistant does not use it until an Owner or Admin approves it."), tx("The assistant does not use them until an Owner or Admin approves them.")),
      ),
    ),
    // A model that retires or a key that expires: connect the next one before the day.
    ...(a.expiringModels ?? []).map((x) =>
      item(
        "!",
        x.availability === "expired" ? tx("AI model past its end date: {0} ({1})", x.name, fmtDay(x.availableUntil)) : tx("AI model available until {1}: {0}", x.name, fmtDay(x.availableUntil)),
        "#/models",
        tx("Connect the next model before that date, then run the quality tests."),
      ),
    ),
    // Paused widgets answer nobody until someone resumes them.
    ...(a.pausedWidgets ?? []).map((x) => item("!", tx("Widget paused: {0}", x.name), `#/widgets?open=${encodeURIComponent(x.id)}`, pauseText({ at: x.pausedAt, by: x.pausedBy, mode: x.mode }))),
    ...notReady.map((w) => item(w.open.blocking, tx("readiness items to complete for the widget {0}", w.widgetName), `#/widgets?readiness=${encodeURIComponent(w.widgetId)}`)),
  ].filter(Boolean);
  return h(
    "div",
    { class: "card" },
    h("h2", { text: tx("Needs attention") }),
    rows.length ? h("ul", { class: "attention" }, rows) : h("p", { class: "muted" }, h("span", { class: "badge ok", text: tx("all good") }), " ", tx("Nothing needs a person right now.")),
  );
}

// ------------------------------------------------------------------ health and forecast
// Plain-language alerts from the server (stable codes), then a few figures: who answered,
// backups, speed, daily budgets, storage and, when models have prices, an estimated cost.

const num = fmtNumber;
const seconds = fmtDuration;
const bytes = fmtBytes;
const share = (part, whole) => (whole ? new Intl.NumberFormat(LANG, { style: "percent", maximumFractionDigits: 0 }).format(part / whole) : "—");
/** A time later today. */
const clock = (iso) => new Date(iso).toLocaleTimeString(LANG, { hour: "2-digit", minute: "2-digit" });
/** A time of day, with the day when it is not today. */
function when(iso) {
  const d = new Date(iso);
  const today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString(LANG, today ? { hour: "2-digit", minute: "2-digit" } : { weekday: "long", hour: "2-digit", minute: "2-digit" });
}
const money = (x) => Number(x).toLocaleString(LANG, { minimumFractionDigits: 2, maximumFractionDigits: x && Math.abs(x) < 0.01 ? 4 : 2 });

const KIND = { cloud: () => tx("Cloud model"), local: () => tx("Local model"), extractive: () => tx("Quotes only"), other: () => tx("No longer configured") };
const CAUSE = {
  key: () => tx("its API key was refused"),
  credit: () => tx("the account has no credit left"),
  rate_limit: () => tx("too many requests, or the quota is used up"),
  not_found: () => tx("the model was not found on the server"),
  timeout: () => tx("it did not answer in time"),
  server: () => tx("the provider's server returned errors"),
  other: () => tx("it could not be reached"),
};

/**
 * Stored secrets that cannot be read (saved with another SECRET_KEY), by what holds them: the alert's
 * title with their names, what to do (without its final stop), and the page where it is done (its view and permission).
 */
const UNREADABLE = {
  model_connection: (names) => [tx("AI models whose saved key cannot be read (they do not answer): {0}", names), tx("Open AI models and enter each key again"), ["models", tx("AI models"), "config:read"]],
  widget: (names) => [
    tx("Widgets whose identity secret cannot be read (signed-in users are refused, actions are not called): {0}", names),
    tx("Rotate the identity secret of each in Widgets and give the new one to your site"),
    ["widgets", tx("Widgets"), "config:read"],
  ],
  action: (names) => [tx("Actions whose saved headers cannot be read (their calls fail): {0}", names), tx("Open Actions and enter the headers of each again"), ["actions", tx("Actions"), "config:read"]],
  mcp_server: (names) => [tx("MCP servers whose saved headers cannot be read (their tools fail): {0}", names), tx("Open MCP servers and enter the headers of each again"), ["mcp", tx("MCP servers"), "config:read"]],
  source: (names) => [
    tx("Knowledge sources whose saved headers cannot be read (they are not updated): {0}", names),
    tx("Open Knowledge and enter the headers of each again"),
    ["knowledge", tx("Knowledge"), "config:read"],
  ],
  webhook: (names) => [
    tx("Webhooks whose signing secret cannot be read (nothing is delivered): {0}", names),
    tx("Rotate the signing secret of each in Webhooks and give the new one to the receiving side"),
    ["webhooks", tx("Webhooks"), "config:read"],
  ],
  sso: () => [tx("The client secret of single sign-on cannot be read (nobody can sign in with it)"), tx("Enter the client secret again in Team and sign-in"), ["team", tx("Team and sign-in"), "security:manage"]],
  console_user: (names) => [
    tx("People whose authenticator app cannot be checked (they sign in with a recovery code): {0}", names),
    tx("Reset the two-step verification of each in Team and sign-in"),
    ["team", tx("Team and sign-in"), "security:manage"],
  ],
};

/** What an alert says: what happened, what it means, what to do, and where to do it. */
function alertText(a, days) {
  const p = a.params;
  switch (a.code) {
    case "model_fallbacks":
      return {
        title: tx("{0}% of answers needed a backup ({1} of {2})", p.percent, num(p.count), num(p.total)),
        meaning: p.deployment
          ? tx("The model \"{0}\" often failed ({1}), so another model or the quotes-only mode answered. The main model may have a problem with its key or its credit.", p.deployment, (CAUSE[p.cause] ?? CAUSE.other)())
          : tx("The main model often failed, so another model or the quotes-only mode answered. It may have a problem with its key or its credit."),
        action: tx("Open AI models and use Test on that model; check the key and the remaining credit with the provider."),
        link: allowed("config:read") ? ["#/models", tx("AI models")] : null,
      };
    case "search_keyword_only":
      return {
        title: p.lastAt
          ? plural(p.failures, tx("Search by meaning failed once in the last hour, at {0}", clock(p.lastAt)), tx("Search by meaning failed {0} times in the last hour, the last at {1}", num(p.failures), clock(p.lastAt)))
          : plural(p.failures, tx("Search by meaning failed once in the last hour"), tx("Search by meaning failed {0} times in the last hour", num(p.failures))),
        meaning: tx("Answers found passages in your knowledge by key words only, so they may be less precise."),
        // The search (embeddings) model is set in the server's configuration, not on a console page: no link.
        action: a.target?.name
          ? tx("Ask whoever manages the server to check the search model \"{0}\" in the server's configuration: it may be stopped or unreachable.", a.target.name)
          : tx("Ask whoever manages the server to check the search model (embeddings) in the server's configuration: it may be stopped or unreachable."),
        link: null,
      };
    case "vector_index_invalid":
      return {
        title: tx("Search by meaning runs without its index"),
        meaning: tx("An earlier build of the index failed, so searching your knowledge is slower, more so as it grows."),
        technical: p.indexes || null,
        // Built again when the server starts; the server's log says why a build failed.
        action: tx("Ask whoever manages the server to restart it, which builds the index again; if this comes back, the server's log says why the build failed."),
        link: null,
      };
    case "failed_answers":
      return {
        title: tx("{0}% of answers failed ({1} of {2})", p.percent, num(p.count), num(p.total)),
        meaning:
          p.previousPercent === null
            ? tx("Visitors got an error message instead of an answer.")
            : tx("Visitors got an error message instead of an answer. In the previous {0} days: {1}%.", days, p.previousPercent),
        action: tx("Look at the failed answers in Conversations; if the share keeps growing, tell whoever runs the server."),
        link: allowed("conversations:read") ? ["#/conversations", tx("Conversations")] : null,
      };
    case "slow_first_token":
      return {
        title: tx("Answers are slow to start: the slowest ones wait {0} for the first words", seconds(p.p95Ms)),
        meaning: tx("This alert starts above {0}. Visitors may think the chat is stuck.", seconds(p.thresholdMs)),
        action: tx("The usual cause is a busy or small model: choose a faster model, or ask whoever runs the server to add capacity."),
        link: allowed("config:read") ? ["#/models", tx("AI models")] : null,
      };
    case "budget_used_up":
      return {
        title: tx("\"{0}\" used up today's token budget", p.widget),
        meaning: tx("Until {0} its answers are quotes from your knowledge, not written answers.", when(p.resetsAt)),
        action: tx("If this happens often, raise the widget's daily token budget."),
        link: allowed("config:read") ? ["#/widgets", tx("Widgets")] : null,
      };
    case "budget_runs_out_today":
      return {
        title: tx("At this pace, \"{0}\" runs out of today's token budget at about {1}", p.widget, clock(p.runsOutAt)),
        meaning: tx("{0} of {1} tokens used so far today. From then until {2}, answers are quotes only.", num(p.used), num(p.budget), when(p.resetsAt)),
        action: tx("Raise the daily budget, or let your colleagues know that for the rest of the day answers will be quotes only."),
        link: allowed("config:read") ? ["#/widgets", tx("Widgets")] : null,
      };
    case "budget_average_high":
      return {
        title: tx("\"{0}\" uses on average {1}% of its daily token budget", p.widget, p.percent),
        meaning: tx("Average of the last 7 days: {0} tokens a day out of {1}. On a busier day the budget may run out.", num(p.average), num(p.budget)),
        action: tx("Consider raising the daily budget."),
        link: allowed("config:read") ? ["#/widgets", tx("Widgets")] : null,
      };
    case "budget_trend":
      return {
        title:
          p.days === 1
            ? tx("\"{0}\" uses more tokens every day: at this pace the daily budget is reached from tomorrow", p.widget)
            : tx("\"{0}\" uses more tokens every day: at this pace the daily budget is reached in about {1} days", p.widget, p.days),
        meaning: tx("Average of the last 7 days: {0} tokens a day out of {1}.", num(p.average), num(p.budget)),
        action: tx("Plan a higher budget before then, or look at why questions are growing."),
        link: allowed("config:read") ? ["#/widgets", tx("Widgets")] : null,
      };
    case "storage_high":
      return {
        title: p.percent >= 100 ? tx("Attachment storage is full: visitors cannot attach files") : tx("Attachment storage is {0}% full", p.percent),
        meaning: tx("{0} used out of {1}.", bytes(p.used), bytes(p.cap)),
        action: tx("Ask whoever manages the server to raise the storage limit for attachments, or keep conversations for a shorter time in Settings."),
        link: null,
      };
    case "private_alias_missing":
      return {
        title: tx("Assistants on the alias \"{0}\" have no model that keeps the data in-house", p.alias),
        meaning: tx("They answer with quotes from your knowledge only, so nothing leaves your network."),
        action: tx("Connect a model on your network for this alias, or ask whoever manages the server to configure one."),
        link: allowed("config:read") ? ["#/models", tx("AI models")] : null,
      };
    case "alias_missing":
      return {
        title: tx("No model serves the alias \"{0}\": its assistants use the standard models", p.alias),
        meaning: p.count > 5 ? tx("Used by {0} and {1} more.", p.assistants, num(p.count - 5)) : tx("Used by {0}.", p.assistants),
        action: tx("Connect a model for this alias, or give these assistants another alias. Only the private alias keeps the data on your network."),
        link: allowed("config:read") ? ["#/models", tx("AI models")] : null,
      };
    case "private_outside_only":
      return {
        title: tx("No model on your network is left to answer the alias \"{0}\"", p.alias),
        meaning: tx("Its questions go to the outside services trusted with private data."),
        action: tx("Connect a model on your network for this alias, or check its order in AI models."),
        link: allowed("config:read") ? ["#/models", tx("AI models")] : null,
      };
    case "private_outside_first":
      return {
        title: tx("A model outside your network answers the alias \"{0}\" first", p.alias),
        meaning: tx("By the saved order, its questions go first to an outside service trusted with private data."),
        action: tx("In AI models put a model on your network first, unless your data-protection officer wants the trusted service to answer first."),
        link: allowed("config:read") ? ["#/models", tx("AI models")] : null,
      };
    case "model_unreachable":
      return {
        title: tx("The model \"{0}\" cannot be called from this server", p.deployment ?? a.target?.name ?? ""),
        meaning: tx("This server refuses its address, so it never answers, whatever alias it serves."),
        action:
          p.fix === "address"
            ? tx("This server never calls this address (for example a cloud metadata service): give the model another address in AI models.")
            : tx("This server does not call addresses on your network: ask whoever manages the server to set OUTBOUND_ALLOW_PRIVATE_NETWORKS=true."),
        link: allowed("config:read") ? ["#/models", tx("AI models")] : null,
      };
    case "private_model_dropped":
      return {
        title: tx("The model \"{0}\" is not used for the alias \"{1}\"", p.deployment ?? a.target?.name ?? "", p.alias),
        meaning: tx("It is outside your network and not marked as trusted with private data, so it never gets the questions of this alias."),
        action:
          p.source === "server"
            ? tx("It is set in the server's configuration: ask whoever manages the server to take it off this alias or, if your data-protection officer accepted this provider, to mark it as trusted with private data.")
            : tx("Remove the alias from this model or, if your data-protection officer accepted this provider, mark it as trusted with private data."),
        link: allowed("config:read") ? ["#/models", tx("AI models")] : null,
      };
    case "model_order_ignored":
      return {
        title: tx("The saved order of the alias \"{0}\" is not used", p.alias),
        meaning: tx("It leaves no model that can answer now (one may have lost its key), so the usual order answers."),
        action: tx("Open AI models and check the order of this alias."),
        link: allowed("config:read") ? ["#/models", tx("AI models")] : null,
      };
    case "origin_public_suffix":
      return {
        title: tx("\"{0}\" allows {1}, which lets no site in", p.widget, p.entry),
        meaning: tx("A * on a shared ending such as .co.uk or .github.io would cover anyone's site, so it is ignored."),
        action: tx("Replace it with your own domain, such as https://*.example.co.uk."),
        link: allowed("config:read") ? ["#/widgets", tx("Widgets")] : null,
      };
    case "secret_unreadable": {
      const names = p.count > 5 ? tx("{0} and {1} more", p.names, num(p.count - 5)) : p.names;
      const [title, action, [view, page, perm]] = UNREADABLE[p.kind]?.(names) ?? [tx("Saved keys or secrets cannot be read: {0}", names), tx("Enter them again where they are set"), []];
      return {
        title,
        meaning: tx("Saved with another server key (SECRET_KEY), for example in a restored backup."),
        action: tx("{0}, or have whoever manages the server add the previous key as SECRET_KEY_PREVIOUS.", action),
        link: view && allowed(perm) ? [`#/${view}`, page] : null,
      };
    }
    case "source_sync_failed":
      return {
        title: tx("The knowledge source \"{0}\" could not be updated", p.source),
        // documents: what the source still holds (servers before 1.0.44 leave it out).
        meaning: p.documents === 0 ? tx("No page has been read: the assistant has no content from this source.") : tx("Answers use the last copy that was read."),
        technical: p.error ?? null,
        action: tx("Open Knowledge and sync it again; if it fails again, check that the site or API is reachable."),
        link: ["#/knowledge", tx("Knowledge")],
      };
    case "source_list_refused": {
      // The words of the source's own list (its shorterList), which is accepted in Knowledge.
      const list = { ...p, held: p.measure === "held" };
      return {
        title: tx("The knowledge source \"{0}\" lists much less than before", p.source),
        meaning: listWords(list).lists(list),
        action: tx("Accept the shorter list only if the source really lists less now, for example after pages were taken down on purpose; otherwise there is nothing to do."),
        link: ["#/knowledge", tx("Knowledge")],
      };
    }
    case "source_sync_partial": {
      const r = partialRead(p.reason, p.type, p, !!p.goneRemoved);
      // The pages found gone that the read removed come first, as under the source's status.
      const gone = p.goneRemoved ? partialRead("gone_removed", p.type, { count: p.goneRemoved }).said : "";
      return {
        title: tx("The knowledge source \"{0}\" was read only in part", p.source),
        meaning: sentences(gone, r?.said ?? ""),
        action: r?.todo ?? tx("Open Knowledge and check the source."),
        link: ["#/knowledge", tx("Knowledge")],
      };
    }
    default:
      return { title: a.code, meaning: "", action: "", link: null };
  }
}

function alertList(alerts, days) {
  if (!alerts.length) return h("p", { class: "muted" }, h("span", { class: "badge ok", text: tx("all good") }), " ", tx("Models, budgets and storage are within their limits."));
  return h(
    "ul",
    { class: "health" },
    alerts.map((a) => {
      const t = alertText(a, days);
      return h(
        "li",
        { class: a.severity },
        h("div", {}, h("span", { class: `badge ${a.severity === "critical" ? "bad" : "warn"}`, text: a.severity === "critical" ? tx("urgent") : tx("to watch") }), " ", h("strong", { text: t.title })),
        t.meaning ? h("p", { class: "small", text: t.meaning }) : null,
        t.technical ? technicalDetails(t.technical) : null,
        h("p", { class: "small muted" }, h("span", { text: tx("What to do: {0}", t.action) }), t.link ? [" ", h("a", { href: t.link[0], text: t.link[1] })] : null),
      );
    }),
  );
}

/** The health section when the capacity report failed: the error, readable, in its place. */
function healthError(err) {
  return h(
    "section",
    { class: "card", "aria-labelledby": "health-title" },
    h("h2", { id: "health-title", text: tx("Health and forecast") }),
    h("p", { text: tx("The health report could not be loaded.") }),
    errorNotice(err),
  );
}

function healthSection(cap, days) {
  const cur = cap.current;
  const stat = (k, v, ...detail) => h("div", { class: "card stat kpi" }, h("div", { class: "k", text: k }), h("div", { class: "v", text: String(v) }), ...detail.filter(Boolean).map((d) => h("div", { class: "small muted", text: d })));
  const kinds = cur.byKind;
  const answered = kinds.cloud + kinds.local + kinds.extractive + kinds.other;
  const who = h(
    "div",
    { class: "card stat kpi" },
    h("div", { class: "k", text: tx("Who answered") }),
    answered
      ? h(
          "ul",
          { class: "kinds" },
          Object.keys(KIND)
            .filter((k) => kinds[k])
            .map((k) => h("li", {}, h("span", { text: KIND[k]() }), h("b", { text: share(kinds[k], answered) }))),
        )
      : h("div", { class: "v", text: "—" }),
  );
  const byBudget = cap.budgets.filter((b) => b.budget);
  const top = byBudget[0];
  const budgetCard = top
    ? stat(
        tx("Daily token budget"),
        share(top.usedToday, top.budget),
        tx("\"{0}\": {1} of {2} tokens today", top.widgetName, num(top.usedToday), num(top.budget)),
        top.usedUp ? tx("Used up: quotes only until {0}", when(top.resetsAt)) : top.runsOutAt ? tx("Runs out at about {0}", clock(top.runsOutAt)) : tx("Lasts the day at this pace"),
        tx("Last 7 days: {0} of the budget on average", share(top.averageDaily, top.budget)),
      )
    : stat(tx("Daily token budget"), "—", tx("No daily limit."));
  const st = cap.storage;
  const storageCard = stat(
    tx("Attachments stored"),
    st.attachmentCap ? share(st.attachmentBytes, st.attachmentCap) : bytes(st.attachmentBytes),
    st.attachmentCap ? tx("{0} of {1}", bytes(st.attachmentBytes), bytes(st.attachmentCap)) : tx("No storage limit."),
    tx("Sources: {0} · documents: {1} · passages: {2}", num(st.sources), num(st.documents), num(st.chunks)),
  );
  const costCard = cap.cost
    ? stat(
        tx("Estimated cost"),
        money(cap.cost.period),
        tx("About {0} a day · about {1} in the next 30 days", money(cap.cost.dailyAverage), money(cap.cost.next30Days)),
        cap.cost.partial ? tx("Some answers came from models without a price: the real cost is higher.") : tx("In the currency of the prices you entered."),
      )
    : null;
  return h(
    "section",
    { class: "card", "aria-labelledby": "health-title" },
    h("h2", { id: "health-title", text: tx("Health and forecast") }),
    h("p", { class: "muted small", text: tx("Last {0} days", days) }),
    alertList(cap.alerts, days),
    h(
      "div",
      { class: "grid" },
      stat(tx("Answers"), num(cur.answers), tx("Failed: {0} ({1})", num(cur.failed), share(cur.failed, cur.answers)), tx("Previous {0} days: {1}", days, num(cap.previous.answers))),
      who,
      stat(
        tx("Answered by a backup"),
        num(cur.failovers),
        tx("answers where a model failed and the next one took over"),
        cur.extractiveNoModel ? tx("Quotes only because no model could answer: {0}", num(cur.extractiveNoModel)) : null,
        cur.extractiveBudget ? tx("Quotes only because the budget was used up: {0}", num(cur.extractiveBudget)) : null,
        cur.helperFailovers ? tx("Background tasks moved to a backup model: {0} (answers not affected)", num(cur.helperFailovers)) : null,
      ),
      stat(
        tx("Time to the first words"),
        cur.p50FirstTokenMs === null ? "—" : seconds(cur.p50FirstTokenMs),
        tx("typical wait"),
        cur.p95FirstTokenMs === null ? null : tx("{0} for the slowest 5%", seconds(cur.p95FirstTokenMs)),
      ),
      budgetCard,
      storageCard,
      costCard,
    ),
    healthDetails(cap),
  );
}

/** Per model and per widget, folded away. */
function healthDetails(cap) {
  const withCost = cap.cost !== null;
  const models = cap.deployments.length
    ? h(
        "table",
        {},
        h(
          "thead",
          {},
          h("tr", {}, [tx("Model"), tx("Kind"), tx("Answers"), tx("Failed over"), tx("First words (slowest 5%)"), withCost ? tx("Estimated cost") : null].filter(Boolean).map((t) => h("th", { scope: "col", text: t }))),
        ),
        h(
          "tbody",
          {},
          cap.deployments.map((d) =>
            h(
              "tr",
              {},
              h("td", {}, h("strong", { text: d.kind === "extractive" ? tx("Quotes only") : d.name }), d.model && d.kind !== "extractive" ? h("div", { class: "small muted mono", text: d.model }) : null),
              h("td", {}, h("span", { class: "badge", text: KIND[d.kind]() })),
              h("td", { text: num(d.answers) }),
              h("td", {}, num(d.failedOver), d.helperFailedOver ? h("div", { class: "small muted", text: tx("background tasks: {0}", num(d.helperFailedOver)) }) : null),
              h("td", { text: d.p95FirstTokenMs === null ? "—" : seconds(d.p95FirstTokenMs) }),
              withCost ? h("td", { text: d.cost === null ? "—" : money(d.cost) }) : null,
            ),
          ),
        ),
      )
    : null;
  const limited = cap.budgets.filter((b) => b.budget);
  const budgets = limited.length
    ? h(
        "table",
        {},
        h("thead", {}, h("tr", {}, [tx("Widget"), tx("Used today"), tx("At this pace"), tx("Last 7 days, on average")].map((t) => h("th", { scope: "col", text: t })))),
        h(
          "tbody",
          {},
          limited.map((b) =>
            h(
              "tr",
              {},
              h("td", {}, h("strong", { text: b.widgetName })),
              h("td", { text: tx("{0} of {1} ({2})", num(b.usedToday), num(b.budget), share(b.usedToday, b.budget)) }),
              h("td", { text: b.usedUp ? tx("Used up until {0}", when(b.resetsAt)) : b.runsOutAt ? tx("Runs out at about {0}", clock(b.runsOutAt)) : tx("Lasts the day") }),
              h("td", { text: `${num(b.averageDaily)} (${share(b.averageDaily, b.budget)})` }),
            ),
          ),
        ),
      )
    : null;
  if (!models && !budgets) return null;
  return h(
    "details",
    { class: "fold box health-details" },
    h("summary", {}, h("h2", { text: tx("By model and by widget") })),
    models ? h("h3", { text: tx("By model") }) : null,
    models,
    budgets ? h("h3", { text: tx("Daily token budget by widget") }) : null,
    budgets ? h("p", { class: "muted small", text: tx("Budgets count tokens per day from midnight UTC; next reset: {0}.", when(limited[0].resetsAt)) }) : null,
    budgets,
  );
}

/** Technical numbers, folded away: tokens, speed and which models answer, and the usage export with its choices. */
function usageDetails(usage, models, days, exportFrom) {
  const stat = (k, v) => h("div", { class: "card stat" }, h("div", { class: "v", text: String(v) }), h("div", { class: "k", text: k }));
  const bucket = h(
    "select",
    { name: "bucket", "aria-label": tx("One row per") },
    [["hour", tx("One row per hour")], ["day", tx("One row per day")], ["month", tx("One row per month")]].map(([v, t]) => h("option", { value: v, text: t, selected: v === "day" })),
  );
  const by = h(
    "select",
    { name: "by", "aria-label": tx("Split by") },
    [["organisation", tx("For the whole organization")], ["assistant", tx("Per assistant")], ["widget", tx("Per widget")], ["connection", tx("Per AI model")]].map(([v, t]) => h("option", { value: v, text: t })),
  );
  return h(
    "details",
    { class: "card fold" },
    h("summary", {}, h("h2", { text: tx("Usage and performance") })),
    h("p", { class: "muted small", text: tx("Last {0} days", days) }),
    h(
      "div",
      { class: "row toolbar" },
      bucket,
      by,
      exportButton(tx("Download the figures of these {0} days as a spreadsheet (CSV): conversations, questions, tokens and estimated cost.", days), () => ({ ...exportFrom, bucket: bucket.value, by: by.value })),
    ),
    h(
      "div",
      { class: "grid" },
      // From the usage ledger: answers of deleted conversations count too (the health report counts those stored).
      stat(tx("Answers (deleted ones too)"), fmtNumber(usage.runs)),
      stat(tx("Failed"), fmtNumber(usage.failedRuns)),
      stat(tx("Tokens in / out"), `${fmtNumber(usage.inputTokens)} / ${fmtNumber(usage.outputTokens)}`),
      stat(tx("First words (typical wait)"), usage.p50FirstTokenMs ? fmtDuration(usage.p50FirstTokenMs) : "—"),
      stat(tx("First words (slowest 5%)"), usage.p95FirstTokenMs ? fmtDuration(usage.p95FirstTokenMs) : "—"),
    ),
    h("h2", { text: tx("Model aliases") }),
    h("p", { class: "muted small", text: tx("Assistants pick an alias. Its models are tried in order; unavailable ones (no credentials) are skipped.") }),
    h(
      "table",
      {},
      headRow(tx("Alias"), tx("Models (in the order they take over)")),
      h(
        "tbody",
        {},
        models.map((m) =>
          h(
            "tr",
            {},
            h("td", {}, aliasName(m.alias)),
            h("td", {}, m.deployments.flatMap((d) => [h("span", { class: `badge ${d.available ? "ok" : ""}`, title: d.available ? tx("available") : tx("not configured"), text: `${deploymentName(d)}${d.vision ? tx(" · sees images") : ""}` }), " "])),
          ),
        ),
      ),
    ),
  );
}

/** A model of an alias in words: the quotes-only mode by its meaning, one connected here by its model, others by name and model. */
const deploymentName = (d) => (d.model === "extractive" ? tx("Quotes only") : d.connected || d.id === d.model ? d.model : `${d.id} · ${d.model}`);

/** Getting started: what is still missing before visitors get good answers. Hidden once everything is done. */
async function setupCard(models) {
  const [sources, assistantsList, widgetsList, usage30] = await Promise.all([api("GET", "/sources"), api("GET", "/assistants"), api("GET", "/widgets"), api("GET", "/usage?days=30")]);
  const realModel = models.some((m) => m.deployments.some((d) => d.available && d.model !== "extractive"));
  const docs = sources.reduce((n, x) => n + (x.documentCount ?? 0), 0);
  const local = (o) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(o) || o === "*";
  const liveWidget = widgetsList.some((w) => (w.allowedOrigins ?? []).some((o) => !local(o)));
  const steps = [
    [realModel, tx("Connect an AI model"), tx("Add a cloud API key (Claude, OpenAI…) or your own model server (Ollama, vLLM…). Until then answers are quotes from your knowledge, not written answers."), "models"],
    [docs > 0, tx("Add your knowledge"), tx("A website (start page), a sitemap, files or documents pushed through the API."), "knowledge"],
    [assistantsList.length > 0, tx("Set up an assistant"), tx("Greeting, suggested questions, tone and where to hand off when it cannot help."), "assistants"],
    [liveWidget, tx("Allow your website"), tx("Add your site's address (for example https://www.example.com) to a widget's allowed websites, then paste its embed code."), "widgets"],
    [usage30.runs > 0, tx("Get the first questions"), tx("Open your site and ask something, or use Try on the widget."), "widgets"],
  ];
  if (steps.every(([done]) => done)) return null;
  return h(
    "div",
    { class: "card" },
    h("h2", { text: tx("Getting started · {0} of {1} done", steps.filter(([d]) => d).length, steps.length) }),
    (assistantsList.length && liveWidget) || !allowed("config:write")
      ? null
      : h(
          "div",
          { class: "row", style: "margin:4px 0 12px" },
          // One Quick setup at a time, also on a double click during a slow read (see opener).
          h("button", { class: "btn primary", type: "button", onclick: opener((e, signal) => quickStart(signal)), text: tx("Quick setup") }),
          h("span", { class: "muted small", text: tx("Template, website and embed code in one step.") }),
        ),
    h(
      "ol",
      { class: "steps" },
      steps.map(([done, title, hint, view]) =>
        h(
          "li",
          { class: done ? "done" : "" },
          h("span", { class: `badge ${done ? "ok" : "warn"}`, text: done ? tx("done") : tx("to do") }),
          " ",
          view && !done ? h("a", { href: `#/${view}`, text: title }) : h("strong", { text: title }),
          done ? null : h("div", { class: "muted small", text: hint }),
        ),
      ),
    ),
  );
}

