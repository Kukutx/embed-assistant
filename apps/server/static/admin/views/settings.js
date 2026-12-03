// ------------------------------------------------------------------ settings
import { tx } from "../lib/i18n.js";
import { api, confirmAction, csv, errorText, field, fmtDate, h, notice, showError } from "../lib/ui.js";
import { route } from "../lib/nav.js";
import { secretBox } from "./widgets.js";

export async function settings(main) {
  const [st, keys] = await Promise.all([api("GET", "/settings"), api("GET", "/keys")]);
  const retention = h("input", { type: "number", min: 1, max: 3650, value: st.retentionDays ?? "", placeholder: tx("Keep forever") });
  // Shown while nothing is ever deleted: personal data should not be kept longer than needed.
  const retentionWarning = h("p", { id: "retention-warning", class: "notice warn small", style: "margin:0", text: tx("Conversations are never deleted. Personal data should not be kept longer than needed (GDPR): set a retention period.") });
  const checkRetention = () => {
    const forever = !(Number(retention.value) > 0);
    retentionWarning.hidden = !forever;
    if (forever) retention.setAttribute("aria-describedby", retentionWarning.id);
    else retention.removeAttribute("aria-describedby");
  };
  retention.addEventListener("input", checkRetention);
  checkRetention();
  const budget = h("input", { type: "number", min: 1, value: st.dailyTokenBudget ?? "", placeholder: tx("Server default") });
  const digest = h("input", { type: "checkbox", checked: !!st.weeklyDigest });
  const msg = h("div");
  const keyRows = h("tbody");
  for (const k of keys) {
    keyRows.append(
      h(
        "tr",
        {},
        h("td", {}, h("strong", { text: k.name }), h("div", { class: "small mono muted", text: `${k.prefix}…` })),
        h("td", {}, k.scopes.map((x) => h("span", { class: "badge", text: x })), k.scopes.includes("mcp") ? h("div", { class: "small muted", text: tx("access: {0}", k.access.join(", ")) }) : null),
        h("td", { class: "small", text: k.lastUsedAt ? fmtDate(k.lastUsedAt) : tx("never") }),
        h("td", {}, h("button", { class: "btn danger", text: tx("Revoke"), onclick: async () => { if (!(await confirmAction(tx("Revoke \"{0}\"?", k.name), tx("Revoke")))) return; try { await api("DELETE", `/keys/${k.id}`); route(); } catch (err) { showError(errorText(err)); } } })),
      ),
    );
  }
  const newName = h("input", { placeholder: tx("Key name"), required: true });
  const newScope = h("select", {}, h("option", { value: "admin", text: tx("admin: full admin API") }), h("option", { value: "mcp", text: tx("mcp: MCP endpoint only (read knowledge, ask)") }));
  const newAccess = h("input", { value: "public", placeholder: tx("e.g. public, users, staff") });
  const keyMsg = h("div");
  main.append(
    h(
      "div",
      { class: "card" },
      h("h2", { text: tx("Data and usage") }),
      h(
        "form",
        {
          onsubmit: async (e) => {
            e.preventDefault();
            try {
              await api("PATCH", "/settings", { retentionDays: retention.value ? Number(retention.value) : null, dailyTokenBudget: budget.value ? Number(budget.value) : null, weeklyDigest: digest.checked });
              msg.replaceChildren(notice(tx("Saved.")));
            } catch (err) {
              msg.replaceChildren(notice(errorText(err), true));
            }
          },
        },
        h("div", { class: "two" }, field(tx("Delete conversations after (days)"), retention, tx("90–180 days is recommended. Empty keeps them forever. Deletion is permanent.")), field(tx("Daily model-token budget"), budget, tx("Shared by widgets without their own budget."))),
        retentionWarning,
        h("label", { class: "check" }, digest, tx("Weekly insights digest")),
        h("p", { class: "muted small", text: tx("Every 7 days, analyse the week's questions into topics with suggested articles (Insights) and send them to webhooks subscribed to insights.digest, e.g. to post in your team chat.") }),
        msg,
        h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Save") })),
      ),
    ),
    h(
      "div",
      { class: "card" },
      h("h2", { text: tx("API keys") }),
      h("table", {}, h("thead", {}, h("tr", {}, [tx("Name"), tx("Scope"), tx("Last used"), ""].map((t) => h("th", { text: t })))), keyRows),
      h(
        "form",
        {
          style: "margin-top:12px",
          onsubmit: async (e) => {
            e.preventDefault();
            try {
              const r = await api("POST", "/keys", { name: newName.value.trim(), scopes: [newScope.value], access: csv(newAccess.value) });
              keyMsg.replaceChildren(h("p", { text: tx("Key created. It is shown only once:") }), secretBox(r.key), h("button", { class: "btn", type: "button", text: tx("Done"), onclick: () => route() }));
            } catch (err) {
              keyMsg.replaceChildren(notice(errorText(err), true));
            }
          },
        },
        h("div", { class: "two" }, field(tx("Name"), newName), field(tx("Scope"), newScope)),
        field(tx("Knowledge access (mcp keys)"), newAccess, tx("Comma-separated access tags the key may read.")),
        keyMsg,
        h("div", { class: "row" }, h("button", { class: "btn", type: "submit", text: tx("Create key") })),
      ),
    ),
    h(
      "div",
      { class: "card" },
      h("h2", { text: tx("Erase a visitor's data") }),
      (() => {
        const subject = h("input", { placeholder: tx("user:123 or anon:…") });
        const out = h("div");
        return h(
          "form",
          {
            onsubmit: async (e) => {
              e.preventDefault();
              // Erase exactly the visitor named in the question, even if the field changes meanwhile.
              const who = subject.value.trim();
              if (!who || !(await confirmAction(tx("Delete every conversation of {0}?", who), tx("Delete")))) return;
              const r = await api("DELETE", `/subjects/${encodeURIComponent(who)}`);
              out.replaceChildren(notice(tx("Deleted {0} conversation(s).", r.deletedConversations)));
            },
          },
          field(tx("Subject id"), subject, tx("Shown in Conversations. Signed-in users are user:<sub> from your token.")),
          out,
          h("div", { class: "row" }, h("button", { class: "btn danger", type: "submit", text: tx("Erase") })),
        );
      })(),
    ),
  );
}

