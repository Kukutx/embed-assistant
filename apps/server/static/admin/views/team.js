// ------------------------------------------------------------------ team and sign-in
import { isOwner, me } from "../lib/auth.js";
import { tx } from "../lib/i18n.js";
import { address, announce, api, busySubmit, confirmAction, copyButton, csv, errorNotice, field, fmtDate, guardUnsaved, h, headRow, modal, notice, ownerNote, readOnly, roleName, safely, showError } from "../lib/ui.js";
import { route } from "../lib/nav.js";

const ROLES = [
  ["owner", tx("Owner: everything, including other owners")],
  ["admin", tx("Admin: everything except owner-only actions")],
  ["editor", tx("Editor: maintain knowledge")],
  ["analyst", tx("Analyst: conversations, exports and insights")],
  ["agent", tx("Agent: read and answer conversations")],
  ["viewer", tx("Viewer: statistics only, no conversations")],
];
const roleSelect = (value, { owner = me?.role === "owner", exclude = [] } = {}) =>
  h("select", { name: "role" }, ROLES.filter(([r]) => (owner || r !== "owner") && !exclude.includes(r)).map(([r, label]) => h("option", { value: r, text: label, selected: r === value })));

/** A person's second factor for password sign-ins: which, due by a date, or none. */
function secondFactorCell(u) {
  const names = { totp: tx("authenticator app"), passkey: tx("passkey") };
  if (u.secondFactors?.length) return u.secondFactors.map((f) => names[f] ?? f).join(", ");
  if (!u.password) return "—";
  if (u.secondFactorDueAt) return tx("due by {0}", fmtDate(u.secondFactorDueAt));
  return u.role === "owner" || u.role === "admin" ? tx("required at next sign-in") : tx("none");
}

/** How a person signs in: single sign-on, a password, both, or not yet. */
const signInWay = (u) =>
  u.sso && u.password ? tx("Single sign-on and password") : u.sso ? tx("Single sign-on") : u.password ? tx("Password") : tx("Invitation pending");

/**
 * A set-password link for `u`: e-mailed when the server can send e-mail, otherwise (or when sending
 * failed) shown once here to copy and hand over. A new link ends the person's older ones.
 */
async function passwordLink(u, mail) {
  const who = u.name ?? u.email;
  const purpose = u.password ? "reset" : "invite";
  const r = await api("POST", `/users/${u.id}/password-link`, { purpose, send: mail });
  if (r.sent) {
    announce(tx("Link sent to {0}.", u.email));
    return;
  }
  const dlg = modal(
    tx("Set-password link"),
    h(
      "div",
      {},
      notice(mail ? tx("The e-mail could not be sent: copy the link and give it to the person yourself.") : tx("E-mail is not set up on this server: copy the link and give it to the person yourself.")),
      h("p", { class: "small", text: tx("For {0}. It works once, until {1}. A new link ends this one.", who, fmtDate(r.expiresAt)) }),
      h("div", { class: "row" }, h("code", { class: "mono", style: "overflow-wrap:anywhere", text: r.url }), copyButton(r.url)),
      h("div", { class: "row end" }, h("button", { class: "btn", type: "button", text: tx("Close"), onclick: () => dlg.close() })),
    ),
  );
  dlg.classList.add("narrow");
}

export async function team(main) {
  const [users, sso, methods, settings] = await Promise.all([
    api("GET", "/users"),
    api("GET", "/sso"),
    fetch("/auth/methods").then((r) => (r.ok ? r.json() : null)).catch(() => null),
    api("GET", "/settings").catch(() => null),
  ]);
  // Mail set up on the server: links are e-mailed; otherwise they are copied and handed over.
  const mail = methods?.password?.forgotPassword === true;
  // Whether this organization allows passwords (a server before 1.0.44 has none to offer).
  const passwords = settings?.localPasswords === true;
  const rows = h("tbody");
  for (const u of users) {
    const self = me.type === "user" && me.id === u.id;
    const locked = self || (u.role === "owner" && me.role !== "owner");
    const who = u.name ?? u.email;
    const role = roleSelect(u.role);
    role.setAttribute("aria-label", tx("Role of {0}", who));
    role.disabled = locked;
    role.onchange = async () => {
      // Signs the person out of the console too: ask first, and put the menu back if not.
      if (!(await confirmAction(tx("Change the role of {0} to {1}? They will have to sign in again.", who, roleName(role.value)), tx("Change role"), { danger: false }))) {
        role.value = u.role;
        return;
      }
      role.disabled = true;
      try {
        await api("PATCH", `/users/${u.id}`, { role: role.value });
        u.role = role.value;
        announce(tx("Role changed."));
      } catch (err) {
        showError(err);
        route();
      } finally {
        role.disabled = locked;
      }
    };
    rows.append(
      h(
        "tr",
        {},
        h("td", { "data-label": tx("Person") }, h("strong", { dir: "auto", text: who }), h("div", { class: "small muted" }, address(u.email)), self ? h("span", { class: "badge", text: tx("you") }) : null),
        h("td", { "data-label": tx("Role") }, role),
        h(
          "td",
          { "data-label": tx("Status") },
          u.disabled ? h("span", { class: "badge bad", text: tx("disabled") }) : u.lastLoginAt ? h("span", { class: "badge ok", text: tx("active") }) : h("span", { class: "badge warn", text: tx("invited") }),
          u.signInHeld ? h("span", { class: "badge warn", title: tx("Several sign-ins failed, so attempts have to wait. Unlock lets them through again."), text: tx("sign-in held") }) : null,
        ),
        h("td", { class: "small", "data-label": tx("Sign-in"), text: signInWay(u) }),
        h("td", { class: "small", "data-label": tx("Second factor"), text: secondFactorCell(u) }),
        h("td", { class: "small", "data-label": tx("Last sign-in"), text: u.lastLoginAt ? fmtDate(u.lastLoginAt) : tx("never") }),
        h(
          "td",
          { class: "row" },
          locked
            ? null
            : [
                passwords && !u.disabled
                  ? h("button", { class: "btn", type: "button", text: mail ? tx("Send set-password link") : tx("Copy link"), onclick: safely(() => passwordLink(u, mail)) })
                  : null,
                u.secondFactors?.length
                  ? h("button", {
                      class: "btn",
                      type: "button",
                      text: tx("Reset second factor"),
                      onclick: safely(async () => {
                        const text = tx("Reset the second factor of {0}? Their authenticator app, passkeys and recovery codes are removed and they are signed out. They set one up again at their next sign-in.", who);
                        if (!(await confirmAction(text, tx("Reset second factor")))) return;
                        await api("DELETE", `/users/${u.id}/second-factors`);
                        announce(tx("Second factor of {0} reset.", who));
                        route();
                      }),
                    })
                  : null,
                u.signInHeld
                  ? h("button", {
                      class: "btn",
                      type: "button",
                      text: tx("Unlock"),
                      onclick: safely(async () => {
                        await api("POST", `/users/${u.id}/unlock`);
                        announce(tx("Sign-in attempts of {0} are let through again.", who));
                        route();
                      }),
                    })
                  : null,
                h("button", {
                  class: "btn",
                  type: "button",
                  text: u.disabled ? tx("Enable") : tx("Disable"),
                  onclick: safely(async () => {
                    await api("PATCH", `/users/${u.id}`, { disabled: !u.disabled });
                    route();
                  }),
                }),
                h("button", {
                  class: "btn danger",
                  type: "button",
                  text: tx("Remove"),
                  onclick: safely(async () => {
                    if (!(await confirmAction(tx("Remove {0}?", u.email), tx("Remove")))) return;
                    await api("DELETE", `/users/${u.id}`);
                    route();
                  }),
                }),
              ],
        ),
      ),
    );
  }
  if (!users.length) rows.append(h("tr", {}, h("td", { colspan: 7, class: "muted", text: tx("No console users yet. Invite people below.") })));

  main.append(
    h("div", { class: "card" }, h("h2", { text: tx("People") }), h("table", { class: "stacked" }, headRow(tx("Person"), tx("Role"), tx("Status"), tx("Sign-in"), tx("Second factor"), tx("Last sign-in"), ""), rows)),
    h("div", { class: "card" }, h("h2", { text: tx("Invite") }), inviteForm({ mail, passwords, sso: sso.enabled })),
    ssoCard(sso),
  );
}

function inviteForm({ mail, passwords, sso }) {
  const email = h("input", { name: "email", type: "email", required: true, maxlength: 320, placeholder: tx("name@company.com") });
  const name = h("input", { name: "name", maxlength: 100, placeholder: tx("Optional") });
  const role = roleSelect("editor");
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          try {
            const u = await api("POST", "/users", { email: email.value.trim(), name: name.value.trim() || null, role: role.value });
            saved();
            route();
            // Where passwords are allowed, the invited person gets a link to set one.
            if (passwords) await passwordLink(u, mail).catch(showError);
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    h(
      "div",
      { class: "two" },
      field(
        tx("E-mail"),
        email,
        passwords && sso
          ? tx("They sign in with single sign-on using this address, or with a password they set through a link.")
          : passwords
            ? mail
              ? tx("They get an e-mail with a link to set their password.")
              : tx("You get a link to give them, to set their password.")
            : tx("They sign in with single sign-on using this address."),
      ),
      field(tx("Name"), name),
    ),
    field(tx("Role"), role, tx("Reserved to owners: managing owners and full-access API keys, single sign-on, the retention period, deleting an assistant or a widget (with their conversations).")),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Invite") })),
  );
  const saved = guardUnsaved(form);
  return form;
}

function ssoCard(sso) {
  // A wrong setting locks everyone out of signing in with it, and whoever controls the provider can
  // sign in as any invited person: only an Owner changes anything here. Other roles see it read-only.
  const owner = isOwner();
  const issuer = h("input", { name: "issuer", value: sso.issuer, required: true, maxlength: 2048, placeholder: "https://login.microsoftonline.com/<tenant-id>/v2.0" });
  const clientId = h("input", { name: "clientId", value: sso.clientId, required: true });
  const clientSecret = h("input", { name: "clientSecret", type: "password", autocomplete: "off", placeholder: sso.hasClientSecret ? (owner ? tx("Stored. Leave empty to keep it.") : tx("Stored")) : owner ? tx("Client secret") : "" });
  // Saved with another server key (SECRET_KEY): it counts as missing until it is entered again.
  const unreadable = sso.clientSecretUnreadable ? h("span", { class: "bad", text: owner ? tx("Client secret not readable: enter it again.") : tx("Client secret not readable: an Owner must enter it again.") }) : null;
  const domains = h("input", { name: "allowedDomains", value: sso.allowedDomains.join(", "), placeholder: tx("company.com, subsidiary.com") });
  const auto = h("select", { name: "autoProvisionRole" }, h("option", { value: "", text: tx("Off: invited people only") }), ROLES.filter(([r]) => r !== "owner").map(([r, label]) => h("option", { value: r, text: tx("On, as {0}", label), selected: sso.autoProvisionRole === r })));
  const enabled = h("input", { type: "checkbox", checked: sso.updatedAt ? sso.enabled : true });
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          try {
            await api("PUT", "/sso", {
              enabled: enabled.checked,
              issuer: issuer.value.trim(),
              clientId: clientId.value.trim(),
              ...(clientSecret.value ? { clientSecret: clientSecret.value } : {}),
              allowedDomains: csv(domains.value),
              autoProvisionRole: auto.value || null,
            });
            saved();
            msg.replaceChildren(notice(tx("Saved. Sign out and use “Sign in with single sign-on” to try it; your API key keeps working.")));
            if (clientSecret.value) unreadable?.closest(".hint")?.remove();
            clientSecret.value = "";
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    field(tx("Issuer URL"), issuer, owner ? tx("Its /.well-known/openid-configuration is checked when you save.") : null),
    h("div", { class: "two" }, field(tx("Client id"), clientId), field(tx("Client secret"), clientSecret, unreadable)),
    field(tx("Allowed e-mail domains"), domains, tx("Comma separated. Empty allows any domain for invited people.")),
    field(tx("Create accounts on first sign-in"), auto, tx("Off is safest: only people you invite can sign in.")),
    h("label", { class: "check" }, enabled, tx("Single sign-on enabled")),
    msg,
    owner
      ? h(
          "div",
          { class: "row" },
          h("button", { class: "btn primary", type: "submit", text: tx("Save") }),
          sso.updatedAt
            ? h("button", {
                class: "btn danger",
                type: "button",
                text: tx("Remove single sign-on"),
                onclick: safely(async () => {
                  if (!(await confirmAction(tx("Remove single sign-on? Console users are signed out; API keys keep working."), tx("Remove single sign-on")))) return;
                  await api("DELETE", "/sso");
                  saved();
                  route();
                }),
              })
            : null,
        )
      : ownerNote(tx("Only an Owner can change single sign-on: a wrong setting can lock everyone out of signing in with it.")),
  );
  const saved = owner ? guardUnsaved(form) : () => {};
  if (!owner) readOnly(form);
  return h(
    "div",
    { class: "card" },
    h("h2", { text: tx("Single sign-on (OpenID Connect)") }),
    h("p", { text: tx("Without single sign-on there are no personal accounts: everyone signs in with a shared admin key, which has full rights, and changes cannot be traced to a person.") }),
    h("p", { class: "muted small", text: tx("Works with Microsoft Entra ID, Google Workspace, Okta, Auth0, Keycloak, Authentik, Zitadel and any OpenID Connect provider. Create a web application there with this redirect URI:") }),
    h("div", { class: "row", style: "margin-bottom:12px" }, h("code", { text: sso.redirectUri }), copyButton(sso.redirectUri)),
    // Nothing to keep yet: without a provider the rest of the form is for an Owner.
    sso.updatedAt || owner ? form : ownerNote(tx("Only an Owner can set up single sign-on.")),
  );
}
