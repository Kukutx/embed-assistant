import { allowed } from "../lib/auth.js";
import { LANG, tx } from "../lib/i18n.js";
import { api, h, hashParam, present } from "../lib/ui.js";
import { quickStart } from "./quickstart.js";

export async function overview(main) {
  const days = [7, 30, 90].includes(Number(hashParam("days"))) ? Number(hashParam("days")) : 7;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const [ov, usage, models] = await Promise.all([
    api("GET", `/overview?days=${days}&tz=${encodeURIComponent(tz)}`),
    api("GET", `/usage?days=${days}`),
    api("GET", "/models"),
  ]);
  const setup = allowed("config:read") ? await setupCard(models).catch(() => null) : null;
  const { current: cur, previous: prev } = ov;
  const rate = (n, d) => (d ? n / d : null);
  const pct = (r) => (r === null ? "—" : `${Math.round(r * 100)}%`);
  /** Change against the previous period: relative for counts, in points for rates. `better` is +1, -1 or 0 (neutral). */
  const delta = (now, before, { points = false, better = 0 } = {}) => {
    if (now === null || before === null) return h("div", { class: "delta muted", text: tx("no data for the previous {0} days", days) });
    let d;
    let label;
    if (points) {
      d = Math.round((now - before) * 100);
      label = tx("{0} pts", `${d > 0 ? "+" : d < 0 ? "−" : "±"}${Math.abs(d)}`);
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
      h("div", { class: "row", style: "margin-bottom:12px" }, ...[7, 30, 90].map((d) => h("button", { class: `btn${d === days ? " primary" : ""}`, text: tx("{0} days", d), onclick: () => (location.hash = `#/overview?days=${d}`) }))),
      setup,
      h(
        "div",
        { class: "grid" },
        kpi(tx("Conversations"), cur.conversations.toLocaleString(LANG), tx("{0} questions", cur.questions.toLocaleString(LANG)), delta(cur.conversations, prev.conversations), can("conversations:read") ? "#/conversations" : null),
        kpi(
          tx("Resolved by the assistant"),
          pct(rate(cur.resolved, cur.engaged)),
          tx("{0} of {1} conversations with an answer", cur.resolved, cur.engaged),
          delta(rate(cur.resolved, cur.engaged), rate(prev.resolved, prev.engaged), { points: true, better: 1 }),
          `#/insights?days=${days}`,
        ),
        kpi(
          tx("Handed to a person"),
          cur.handoffs.toLocaleString(LANG),
          tx("{0} of conversations", pct(rate(cur.handoffs, cur.conversations))),
          delta(rate(cur.handoffs, cur.conversations), rate(prev.handoffs, prev.conversations), { points: true, better: -1 }),
          can("conversations:read") ? "#/inbox" : null,
        ),
        kpi(
          tx("Questions without an answer"),
          pct(rate(cur.unanswered, cur.questions)),
          tx("{0} of {1} questions found no knowledge", cur.unanswered, cur.questions),
          delta(rate(cur.unanswered, cur.questions), rate(prev.unanswered, prev.questions), { points: true, better: -1 }),
          `#/insights?days=${days}`,
        ),
        kpi(tx("Helpful ratings"), pct(sat(cur)), `${cur.feedbackUp} 👍 · ${cur.feedbackDown} 👎`, delta(sat(cur), sat(prev), { points: true, better: 1 }), `#/insights?days=${days}`),
      ),
      h("div", { class: "split" }, dailyChart(ov.daily), attentionCard(ov.attention, days)),
      usageDetails(usage, models, days),
    ),
  );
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

function attentionCard(a, days) {
  const item = (n, text, href, detail) => h("li", {}, h("span", { class: "badge warn", text: String(n) }), " ", href ? h("a", { href, text }) : h("span", { text }), detail ? h("div", { class: "small muted clamp", text: detail }) : null);
  const rows = [
    a.waitingHandoffs && allowed("conversations:read") ? item(a.waitingHandoffs, tx("visitors waiting for a person"), "#/inbox") : null,
    a.knowledgeGaps ? item(a.knowledgeGaps, tx("questions found no knowledge: write the answers"), `#/insights?days=${days}`) : null,
    a.downvoted ? item(a.downvoted, tx("answers rated not helpful: correct them"), `#/insights?days=${days}`) : null,
    a.failedAnswers ? item(a.failedAnswers, tx("answers failed with an error"), allowed("conversations:read") ? "#/conversations" : null) : null,
    ...a.failedSources.map((x) => item("!", tx("Knowledge sync failed: {0}", x.name), "#/knowledge", x.error)),
    ...a.failedMcpServers.map((x) => item("!", tx("MCP server not reachable: {0}", x.name), "#/mcp", x.error)),
  ].filter(Boolean);
  return h(
    "div",
    { class: "card" },
    h("h2", { text: tx("Needs attention") }),
    rows.length ? h("ul", { class: "attention" }, rows) : h("p", { class: "muted" }, h("span", { class: "badge ok", text: tx("all good") }), " ", tx("Nothing needs a person right now.")),
  );
}

/** Technical numbers, folded away: tokens, speed and which models answer. */
function usageDetails(usage, models, days) {
  const stat = (k, v) => h("div", { class: "card stat" }, h("div", { class: "v", text: String(v) }), h("div", { class: "k", text: k }));
  return h(
    "details",
    { class: "card fold" },
    h("summary", {}, h("h2", { text: tx("Usage and performance") })),
    h("p", { class: "muted small", text: tx("Last {0} days", days) }),
    h(
      "div",
      { class: "grid" },
      stat(tx("Answers"), usage.runs),
      stat(tx("Failed"), usage.failedRuns),
      stat(tx("Tokens in / out"), `${usage.inputTokens.toLocaleString(LANG)} / ${usage.outputTokens.toLocaleString(LANG)}`),
      stat(tx("Time to first token (p50)"), usage.p50FirstTokenMs ? `${Math.round(usage.p50FirstTokenMs)} ms` : "—"),
      stat(tx("Time to first token (p95)"), usage.p95FirstTokenMs ? `${Math.round(usage.p95FirstTokenMs)} ms` : "—"),
    ),
    h("h2", { text: tx("Model aliases") }),
    h("p", { class: "muted small", text: tx("Assistants pick an alias. Deployments are tried in order; unavailable ones (no credentials) are skipped.") }),
    h(
      "table",
      {},
      h("thead", {}, h("tr", {}, h("th", { text: tx("Alias") }), h("th", { text: tx("Deployments (in failover order)") }))),
      h(
        "tbody",
        {},
        models.map((m) =>
          h(
            "tr",
            {},
            h("td", {}, h("code", { text: m.alias })),
            h("td", {}, m.deployments.map((d) => h("span", { class: `badge ${d.available ? "ok" : ""}`, title: d.available ? tx("available") : tx("not configured"), text: `${d.id} · ${d.model}${d.vision ? tx(" · sees images") : ""}` }), " ")),
          ),
        ),
      ),
    ),
  );
}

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
    assistantsList.length && liveWidget
      ? null
      : h(
          "div",
          { class: "row", style: "margin:4px 0 12px" },
          h("button", { class: "btn primary", type: "button", onclick: () => quickStart(), text: tx("Quick setup") }),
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

