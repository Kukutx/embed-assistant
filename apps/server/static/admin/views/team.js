// ------------------------------------------------------------------ team and sign-in
import { me } from "../lib/auth.js";
import { tx } from "../lib/i18n.js";
import { api, confirmAction, copyButton, csv, errorText, field, fmtDate, h, notice, showError } from "../lib/ui.js";
import { route } from "../lib/nav.js";

const ROLES = [
  ["owner", tx("Owner: everything, including other owners")],
  ["admin", tx("Admin: everything except managing owners")],
  ["editor", tx("Editor: maintain knowledge")],
  ["analyst", tx("Analyst: conversations, exports and insights")],
  ["agent", tx("Agent: read and answer conversations")],
];
const roleSelect = (value, { owner = me?.role === "owner", exclude = [] } = {}) =>
  h("select", {}, ROLES.filter(([r]) => (owner || r !== "owner") && !exclude.includes(r)).map(([r, label]) => h("option", { value: r, text: label, selected: r === value })));

export async function team(main) {
  const [users, sso] = await Promise.all([api("GET", "/users"), api("GET", "/sso")]);
  const rows = h("tbody");
  for (const u of users) {
    const self = me.type === "user" && me.id === u.id;
    const locked = self || (u.role === "owner" && me.role !== "owner");
    const role = roleSelect(u.role);
    role.disabled = locked;
    role.onchange = async () => {
      try {
        await api("PATCH", `/users/${u.id}`, { role: role.value });
      } catch (err) {
        showError(errorText(err));
        route();
      }
    };
    rows.append(
      h(
        "tr",
        {},
        h("td", {}, h("strong", { text: u.name ?? u.email }), h("div", { class: "small muted", text: u.email }), self ? h("span", { class: "badge", text: tx("you") }) : null),
        h("td", {}, role),
        h("td", {}, u.disabled ? h("span", { class: "badge bad", text: tx("disabled") }) : u.lastLoginAt ? h("span", { class: "badge ok", text: tx("active") }) : h("span", { class: "badge warn", text: tx("invited") })),
        h("td", { class: "small", text: u.lastLoginAt ? fmtDate(u.lastLoginAt) : tx("never") }),
        h(
          "td",
          { class: "row" },
          locked
            ? null
            : [
                h("button", { class: "btn", text: u.disabled ? tx("Enable") : tx("Disable"), onclick: async () => { try { await api("PATCH", `/users/${u.id}`, { disabled: !u.disabled }); route(); } catch (err) { showError(errorText(err)); } } }),
                h("button", { class: "btn danger", text: tx("Remove"), onclick: async () => { if (!(await confirmAction(tx("Remove {0}?", u.email), tx("Remove")))) return; try { await api("DELETE", `/users/${u.id}`); route(); } catch (err) { showError(errorText(err)); } } }),
              ],
        ),
      ),
    );
  }
  if (!users.length) rows.append(h("tr", {}, h("td", { colspan: 5, class: "muted", text: tx("No console users yet. Invite people below; they sign in with single sign-on.") })));

  const email = h("input", { type: "email", required: true, placeholder: tx("name@company.com") });
  const name = h("input", { placeholder: tx("Optional") });
  const role = roleSelect("editor");
  const inviteMsg = h("div");

  const issuer = h("input", { value: sso.issuer, required: true, placeholder: "https://login.microsoftonline.com/<tenant-id>/v2.0" });
  const clientId = h("input", { value: sso.clientId, required: true });
  const clientSecret = h("input", { type: "password", autocomplete: "off", placeholder: sso.hasClientSecret ? tx("Stored. Leave empty to keep it.") : tx("Client secret") });
  const domains = h("input", { value: sso.allowedDomains.join(", "), placeholder: tx("company.com, subsidiary.com") });
  const auto = h("select", {}, h("option", { value: "", text: tx("Off: invited people only") }), ROLES.filter(([r]) => r !== "owner").map(([r, label]) => h("option", { value: r, text: tx("On, as {0}", label), selected: sso.autoProvisionRole === r })));
  const enabled = h("input", { type: "checkbox", checked: sso.updatedAt ? sso.enabled : true });
  const ssoMsg = h("div");

  main.append(
    h("div", { class: "card" }, h("h2", { text: tx("People") }), h("table", {}, h("thead", {}, h("tr", {}, [tx("Person"), tx("Role"), tx("Status"), tx("Last sign-in"), ""].map((x) => h("th", { text: x })))), rows)),
    h(
      "div",
      { class: "card" },
      h("h2", { text: tx("Invite") }),
      h(
        "form",
        {
          onsubmit: async (e) => {
            e.preventDefault();
            try {
              await api("POST", "/users", { email: email.value.trim(), name: name.value.trim() || null, role: role.value });
              route();
            } catch (err) {
              inviteMsg.replaceChildren(notice(errorText(err), true));
            }
          },
        },
        h("div", { class: "two" }, field(tx("E-mail"), email, tx("They sign in with single sign-on using this address.")), field(tx("Name"), name)),
        field(tx("Role"), role),
        inviteMsg,
        h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Invite") })),
      ),
    ),
    h(
      "div",
      { class: "card" },
      h("h2", { text: tx("Single sign-on (OpenID Connect)") }),
      h("p", { class: "muted small", text: tx("Works with Microsoft Entra ID, Google Workspace, Okta, Auth0, Keycloak, Authentik, Zitadel and any OpenID Connect provider. Create a web application there with this redirect URI:") }),
      h("div", { class: "row", style: "margin-bottom:12px" }, h("code", { text: sso.redirectUri }), copyButton(sso.redirectUri)),
      h(
        "form",
        {
          onsubmit: async (e) => {
            e.preventDefault();
            try {
              await api("PUT", "/sso", {
                enabled: enabled.checked,
                issuer: issuer.value.trim(),
                clientId: clientId.value.trim(),
                ...(clientSecret.value ? { clientSecret: clientSecret.value } : {}),
                allowedDomains: csv(domains.value),
                autoProvisionRole: auto.value || null,
              });
              ssoMsg.replaceChildren(notice(tx("Saved. Sign out and use “Sign in with single sign-on” to try it; your API key keeps working.")));
              clientSecret.value = "";
            } catch (err) {
              ssoMsg.replaceChildren(notice(errorText(err), true));
            }
          },
        },
        field(tx("Issuer URL"), issuer, tx("Its /.well-known/openid-configuration is checked when you save.")),
        h("div", { class: "two" }, field(tx("Client id"), clientId), field(tx("Client secret"), clientSecret)),
        field(tx("Allowed e-mail domains"), domains, tx("Comma separated. Empty allows any domain for invited people.")),
        field(tx("Create accounts on first sign-in"), auto, tx("Off is safest: only people you invite can sign in.")),
        h("label", { class: "check" }, enabled, tx("Single sign-on enabled")),
        ssoMsg,
        h(
          "div",
          { class: "row" },
          h("button", { class: "btn primary", type: "submit", text: tx("Save") }),
          sso.updatedAt
            ? h("button", { class: "btn danger", type: "button", text: tx("Remove single sign-on"), onclick: async () => { if (!(await confirmAction(tx("Remove single sign-on? Console users are signed out; API keys keep working."), tx("Remove single sign-on")))) return; await api("DELETE", "/sso"); route(); } })
            : null,
        ),
      ),
    ),
  );
}

