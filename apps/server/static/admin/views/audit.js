// ------------------------------------------------------------------ audit log
import { tx } from "../lib/i18n.js";
import { api, errorText, fmtDate, h, modal, notice } from "../lib/ui.js";

// Readable names of the audited actions. The server names them `resource.verb` after the admin route.
const RESOURCES = {
  actions: tx("Action"), answers: tx("Verified answer"), assistants: tx("Assistant"), conversations: tx("Conversation"),
  documents: tx("Document"), evals: tx("Test series"), "eval-cases": tx("Test case"), "eval-runs": tx("Test run"),
  insights: tx("Insights"), keys: tx("API key"), "mcp-servers": tx("MCP server"), memories: tx("Visitor memory"),
  "model-connections": tx("AI model"), playbooks: tx("Playbook"), settings: tx("Settings"), sources: tx("Knowledge source"),
  sso: tx("Single sign-on"), subjects: tx("Visitor data"), users: tx("Console user"), webhooks: tx("Webhook"), widgets: tx("Widget"),
};
const VERBS = {
  create: tx("create"), update: tx("update"), delete: tx("delete"), upsert: tx("save"), test: tx("test"), sync: tx("sync"),
  refresh: tx("refresh"), "rotate-secret": tx("rotate secret"), revoke: tx("revoke"), erase: tx("erase"), upload: tx("upload"),
  assign: tx("take over"), release: tx("hand back or resolve"), reply: tx("reply"), draft: tx("AI draft"), cancel: tx("cancel"),
  run: tx("run"), "restore-version": tx("restore version"), preview: tx("try"), export: tx("export"), "analyze-topics": tx("analyse topics"),
  sources: tx("add source"),
};
// Routes whose generated name does not read well.
const NAMED = {
  "auth.login": tx("Console sign-in"),
  "auth.logout": tx("Console sign-out"),
  "auth.login-denied": tx("Console sign-in refused"),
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

export async function auditLog(main) {
  const table = h("tbody");
  const more = h("button", { class: "btn", text: tx("Load more"), hidden: true });
  const filter = h("input", { placeholder: tx("Filter: action (widgets, keys.create) or target id"), style: "min-width:320px" });
  let cursor = null;
  const load = async (reset) => {
    if (reset) {
      cursor = null;
      table.replaceChildren();
    }
    const q = filter.value.trim();
    const by = !q ? "" : /^[a-z][a-z-]*(\.[a-z-]+)?$/.test(q) ? `&action=${encodeURIComponent(q)}` : `&targetId=${encodeURIComponent(q)}`;
    const page = await api("GET", `/audit-log?limit=100${by}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    for (const e of page.items) {
      table.append(
        h(
          "tr",
          {},
          h("td", { class: "small", text: fmtDate(e.at) }),
          h("td", {}, h("span", { class: "badge", text: actionLabel(e.action) }), h("div", { class: "small mono muted", text: e.action })),
          h("td", { class: "small mono", text: e.target.id ?? "—" }),
          h("td", { class: "small", text: e.actor.name ?? e.actor.id ?? e.actor.type }),
          h("td", { class: "small mono muted", text: e.ip ?? "" }),
          h(
            "td",
            {},
            h("button", {
              class: "btn",
              text: tx("Details"),
              onclick: () => modal(actionLabel(e.action), h("pre", { class: "small mono", style: "white-space:pre-wrap", text: JSON.stringify(e, null, 2) }), { wide: true }),
            }),
          ),
        ),
      );
    }
    cursor = page.nextCursor;
    more.hidden = !cursor;
    if (!table.children.length) table.append(h("tr", {}, h("td", { colspan: 6, class: "muted", text: tx("No entries.") })));
  };
  more.onclick = () => load(false);
  let t = null;
  filter.oninput = () => {
    clearTimeout(t);
    t = setTimeout(() => void load(true).catch((err) => main.prepend(notice(errorText(err), true))), 300);
  };
  main.append(
    h("p", { class: "muted", text: tx("Every change made through the admin API, and every conversation export. Entries cannot be edited or deleted; stream them to your SIEM with the audit.recorded webhook.") }),
    h("div", { class: "row", style: "margin-bottom:12px" }, filter),
    h("div", { class: "card" }, h("table", {}, h("thead", {}, h("tr", {}, [tx("When"), tx("Action"), tx("Target"), tx("By"), tx("IP"), ""].map((x) => h("th", { text: x })))), table), more),
  );
  await load(true);
}

