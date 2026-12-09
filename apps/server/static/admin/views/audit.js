// ------------------------------------------------------------------ audit log
import { tx } from "../lib/i18n.js";
import { api, busy, errorNotice, fmtDate, h, headRow, modal } from "../lib/ui.js";

// Readable names of the audited actions. The server names them `resource.verb` after the admin route.
const RESOURCES = {
  actions: tx("Action"), answers: tx("Verified answer"), assistants: tx("Assistant"), conversations: tx("Conversation"),
  documents: tx("Document"), evals: tx("Test set"), "eval-cases": tx("Test question"), "eval-runs": tx("Test run"),
  insights: tx("Insights"), keys: tx("API key"), "mcp-servers": tx("MCP server"), memories: tx("Visitor memory"),
  "model-connections": tx("AI model"), "model-orders": tx("Model order"), playbooks: tx("Playbook"), settings: tx("Settings"), sources: tx("Knowledge source"),
  sso: tx("Single sign-on"), subjects: tx("Visitor data"), users: tx("Console user"), webhooks: tx("Webhook"), widgets: tx("Widget"),
};
const VERBS = {
  create: tx("create"), update: tx("update"), delete: tx("delete"), upsert: tx("save"), test: tx("test"), sync: tx("sync"),
  refresh: tx("refresh"), "rotate-secret": tx("rotate secret"), revoke: tx("revoke"), erase: tx("erase"), upload: tx("upload"),
  assign: tx("take over"), release: tx("hand back or resolve"), reply: tx("reply"), draft: tx("AI draft"), cancel: tx("cancel"),
  run: tx("run"), "restore-version": tx("restore version"), preview: tx("try"), export: tx("export"), "analyze-topics": tx("analyze topics"),
  sources: tx("add source"), "list-models": tx("list models"), import: tx("import"), pause: tx("pause"), resume: tx("resume"),
  "shorter-list-applied": tx("shorter list applied"), "shorter-list-not-applied": tx("shorter list not applied"),
  suggestions: tx("add suggested question"), "hide-suggestion": tx("hide or show a suggested question"),
};
// Routes whose generated name does not read well; the last four are older names of checks and imports
// (now "model-connections.list-models", "model-connections.test", "sources.test", "answers.import").
const NAMED = {
  "auth.login": tx("Console sign-in"),
  "auth.logout": tx("Console sign-out"),
  "auth.login-denied": tx("Console sign-in refused"),
  "auth.locked": tx("Console sign-in attempts held off"),
  "auth.password-set": tx("Password set with a link"),
  "auth.password-reset-requested": tx("New password requested by e-mail"),
  "users.password-link": tx("Set-password link created"),
  "users.unlocked": tx("Console sign-in attempts let through again"),
  "users.second-factor-reset": tx("Two-step verification reset"),
  "auth.second-factor-added": tx("Two-step verification added"),
  "auth.second-factor-removed": tx("Two-step verification removed"),
  "auth.second-factor-setup": tx("Two-step verification setup started"),
  "auth.second-factor-postponed": tx("Two-step verification postponed"),
  "auth.recovery-code-used": tx("Recovery code used"),
  "auth.recovery-codes-generated": tx("New recovery codes made"),
  "auth.password-changed": tx("Password changed"),
  "auth.sessions-ended": tx("Other sessions signed out"),
  "auth.step-up-denied": tx("Confirmation with password or code refused"),
  "auth.passkey-renamed": tx("Passkey renamed"),
  "auth.recovery-cli": tx("Recovery command run on the server"),
  "tenant.create": tx("Organization created"),
  "import.create": `${tx("Verified answer")}: ${tx("import")}`,
  "models.create": `${tx("AI model")}: ${tx("list models")}`,
  "test.create": `${tx("AI model")}: ${tx("test")}`,
  "test-api.create": `${tx("Knowledge source")}: ${tx("test")}`,
};
const actionLabel = (action) => {
  if (NAMED[action]) return NAMED[action];
  const [resource, verb] = action.split(".");
  return RESOURCES[resource] && VERBS[verb] ? `${RESOURCES[resource]}: ${VERBS[verb]}` : action;
};

/** The name of what was changed, when the entry has one (the API's, or the name sent with the change). */
const targetName = (e) => {
  const c = e.changes && typeof e.changes === "object" ? e.changes : {};
  const name = e.target.name ?? c.name ?? c.title ?? c.email ?? null;
  return typeof name === "string" && name.trim() ? name : null;
};
const actorName = (a) => a.name ?? (a.type === "system" ? tx("System") : (a.id ?? a.type));

export async function auditLog(main) {
  const table = h("tbody");
  const more = h("button", { class: "btn", type: "button", text: tx("Load more"), hidden: true });
  const status = h("div");
  const kind = h(
    "select",
    { style: "width:auto;max-width:260px" },
    h("option", { value: "", text: tx("Everything") }),
    Object.entries(RESOURCES)
      .sort(([, a], [, b]) => a.localeCompare(b))
      .map(([v, t]) => h("option", { value: v, text: t })),
  );
  const from = h("input", { type: "date", "aria-label": tx("From") });
  const to = h("input", { type: "date", "aria-label": tx("To") });
  const filter = h("input", { type: "search", placeholder: tx("Filter by the ID of what was changed"), "aria-label": tx("ID of what was changed"), style: "flex:1;min-width:220px;width:auto" });
  let cursor = null;
  let seq = 0;

  const query = () => {
    const p = new URLSearchParams({ limit: "100" });
    const q = filter.value.trim();
    // A dotted name ("keys.create") is an action; anything else is the ID of what was changed.
    if (q && !kind.value && /^[a-z][a-z-]*(\.[a-z-]+)?$/.test(q)) p.set("action", q);
    else if (q) p.set("targetId", q);
    if (kind.value) p.set("action", kind.value);
    // Whole days in this browser's time zone.
    if (from.value) p.set("from", new Date(`${from.value}T00:00:00`).toISOString());
    if (to.value) p.set("to", new Date(new Date(`${to.value}T00:00:00`).getTime() + 86_400_000).toISOString());
    return p;
  };

  const row = (e) =>
    h(
      "tr",
      {},
      h("td", { class: "small", text: fmtDate(e.at) }),
      h("td", {}, h("span", { class: "badge", text: actionLabel(e.action) }), e.status >= 400 ? h("span", { class: "badge warn", text: tx("not done") }) : null),
      h("td", { class: "small" }, targetName(e) ? h("div", { dir: "auto", text: targetName(e) }) : e.target.id ? h("div", { class: "mono muted", text: e.target.id }) : "—"),
      h("td", { class: "small", dir: "auto", text: actorName(e.actor) }),
      h(
        "td",
        { class: "row" },
        h("button", {
          class: "btn",
          type: "button",
          text: tx("Details"),
          onclick: () => details(e),
        }),
      ),
    );

  /** Loads the first page again (reset) or the next one; an answer to an older request is dropped. */
  const load = async (reset) => {
    const mine = ++seq;
    if (reset) cursor = null;
    const p = query();
    if (cursor && !reset) p.set("cursor", cursor);
    try {
      const page = await api("GET", `/audit-log?${p}`);
      if (mine !== seq) return;
      status.replaceChildren();
      if (reset) table.replaceChildren();
      table.append(...page.items.map(row));
      cursor = page.nextCursor;
      more.hidden = !cursor;
      if (!table.children.length) table.append(h("tr", {}, h("td", { colspan: 5, class: "muted", text: tx("No entries.") })));
    } catch (err) {
      if (mine === seq) status.replaceChildren(errorNotice(err));
    }
  };
  more.onclick = (e) => busy(e.currentTarget, () => load(false));
  let t = null;
  const later = () => {
    clearTimeout(t);
    t = setTimeout(() => void load(true), 300);
  };
  filter.oninput = later;
  for (const el of [kind, from, to]) el.onchange = () => load(true);

  main.append(
    h("p", { class: "muted", text: tx("Every change made in this console or through the admin API, and every export of conversations. Entries cannot be changed or deleted. To keep a copy in another system, add a webhook for the event “A change is recorded in the audit log”.") }),
    h(
      "div",
      { class: "row", style: "margin-bottom:12px;flex-wrap:wrap" },
      h("label", { class: "check" }, tx("What was changed"), kind),
      h("label", { class: "check" }, tx("From"), from),
      h("label", { class: "check" }, tx("To"), to),
      filter,
    ),
    status,
    h("div", { class: "card" }, h("table", {}, headRow(tx("When"), tx("Action"), tx("What"), tx("By"), ""), table), more),
  );
  await load(true);
}

/** One entry in words, with the full record (request body, address, IDs) folded away. */
function details(e) {
  const rows = [
    [tx("When"), fmtDate(e.at)],
    [tx("Action"), actionLabel(e.action)],
    [tx("What"), [targetName(e), e.target.id].filter(Boolean).join(" · ") || "—"],
    [tx("By"), actorName(e.actor)],
    [tx("IP address"), e.ip ?? "—"],
  ];
  modal(
    actionLabel(e.action),
    h(
      "div",
      {},
      h("table", {}, h("tbody", {}, rows.map(([k, v]) => h("tr", {}, h("th", { scope: "row", text: k }), h("td", { dir: "auto", text: v }))))),
      h(
        "details",
        { class: "fold box", style: "margin-top:12px" },
        h("summary", {}, h("strong", { text: tx("Technical details") })),
        h("pre", { class: "small mono", style: "white-space:pre-wrap", text: JSON.stringify(e, null, 2) }),
      ),
    ),
    { wide: true },
  );
}
