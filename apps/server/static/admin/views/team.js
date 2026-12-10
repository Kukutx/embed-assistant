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
const roleSelect = (value, { owner = me?.role === "owner", exclude = [], short = false } = {}) =>
  h(
    "select",
    { name: "role" },
    ROLES.filter(([r]) => (owner || r !== "owner" || r === value) && !exclude.includes(r)).map(([r, label]) =>
      h("option", { value: r, text: short ? roleName(r) : label, title: label, selected: r === value }),
    ),
  );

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
  const copy = copyButton(r.url);
  const dlg = modal(
    tx("Set-password link"),
    h(
      "div",
      {},
      notice(mail ? tx("The e-mail could not be sent: copy the link and give it to the person yourself.") : tx("E-mail is not set up on this server: copy the link and give it to the person yourself.")),
      h("p", { class: "small", text: tx("For {0}. It works once, until {1}. A new link ends this one.", who, fmtDate(r.expiresAt)) }),
      h("div", { class: "row" }, h("code", { class: "mono", style: "overflow-wrap:anywhere", text: r.url }), copy),
    ),
  );
  dlg.classList.add("narrow");
  copy.focus();
}

/** After a row action the page shows again: the focus goes back to that person's row. */
async function backToRow(id) {
  await route();
  document.querySelector(`section.page:not(.pending) tr[data-user="${id}"]`)?.focus();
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
    // A link or a second-factor reset for an owner or admin is for owners (it could take that account over).
    const signInReset = isOwner() || (u.role !== "owner" && u.role !== "admin");
    const who = u.name ?? u.email;
    // Short names in the table: the descriptions are in the invite form below.
    const role = roleSelect(u.role, { short: true });
    role.setAttribute("aria-label", tx("Role of {0}", who));
    role.title = ROLES.find(([r]) => r === u.role)?.[1] ?? "";
    // As wide as its longest name: the table does not squeeze it.
    role.style.width = "auto";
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
        { "data-user": u.id, tabindex: "-1" },
        h("td", { "data-label": tx("Person") }, h("strong", { dir: "auto", text: who }), h("div", { class: "small muted" }, address(u.email)), self ? h("span", { class: "badge", text: tx("you") }) : null),
        h("td", { "data-label": tx("Role") }, role),
        h(
          "td",
          { "data-label": tx("Status") },
          u.disabled ? h("span", { class: "badge bad", text: tx("disabled") }) : u.lastLoginAt ? h("span", { class: "badge ok", text: tx("active") }) : h("span", { class: "badge warn", text: tx("invited") }),
          u.signInHeld ? [h("span", { class: "badge warn", text: tx("sign-in held") }), h("div", { class: "small muted", text: tx("Unlock lets them try again at once.") })] : null,
        ),
        h(
          "td",
          { class: "small", "data-label": tx("Sign-in") },
          signInWay(u),
          // Who sends this person's link, when it is not whoever is looking.
          passwords && !u.password && !u.sso && !u.disabled && !signInReset ? h("div", { class: "muted", text: tx("An Owner sends the set-password link.") }) : null,
        ),
        h("td", { class: "small", "data-label": tx("Two-step verification"), text: secondFactorCell(u) }),
        h("td", { class: "small", "data-label": tx("Last sign-in"), text: u.lastLoginAt ? fmtDate(u.lastLoginAt) : tx("never") }),
        h(
          "td",
          { class: "row" },
          locked
            ? null
            : [
                passwords && !u.disabled && signInReset
                  ? h("button", { class: "btn", type: "button", text: mail ? tx("Send set-password link") : u.password ? tx("New password") : tx("Copy link"), onclick: safely(() => passwordLink(u, mail)) })
                  : null,
                u.secondFactors?.length && signInReset
                  ? h("button", {
                      class: "btn",
                      type: "button",
                      text: tx("Reset verification"),
                      onclick: safely(async () => {
                        const text = tx("Reset the two-step verification of {0}? Their authenticator app, passkeys and recovery codes are removed and they are signed out. They set it up again at their next sign-in.", who);
                        if (!(await confirmAction(text, tx("Reset two-step verification")))) return;
                        await api("DELETE", `/users/${u.id}/second-factors`);
                        announce(tx("Two-step verification of {0} reset.", who));
                        await backToRow(u.id);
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
                        await backToRow(u.id);
                      }),
                    })
                  : null,
                h("button", {
                  class: "btn",
                  type: "button",
                  "data-focus-key": "disabled",
                  text: u.disabled ? tx("Enable") : tx("Disable"),
                  onclick: safely(async () => {
                    // Nothing tells the person (no e-mail): the one who disables them does.
                    const ask = `${tx("Disable {0}? They are signed out and cannot sign in until someone enables them again.", who)} ${tx("They get no notice: tell them yourself.")}`;
                    if (!u.disabled && !(await confirmAction(ask, tx("Disable")))) return;
                    await api("PATCH", `/users/${u.id}`, { disabled: !u.disabled });
                    await backToRow(u.id);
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
    h("div", { class: "card" }, h("h2", { text: tx("People") }), h("table", { class: "stacked" }, headRow(tx("Person"), tx("Role"), tx("Status"), tx("Sign-in"), tx("Two-step verification"), tx("Last sign-in"), ""), rows)),
    h("div", { class: "card" }, h("h2", { text: tx("Invite") }), inviteForm({ mail, passwords, sso: sso.enabled, firstOwner: isOwner() && !users.some((u) => u.role === "owner") })),
    ssoCard(sso, { passwords }),
  );
  // A server before 1.0.44 has no switch; without single sign-on there is nothing to switch.
  if (settings?.localPasswords !== undefined && (sso.updatedAt || !passwords)) main.append(passwordsCard(sso, { on: passwords, users }));
}

/**
 * Whether this organization allows passwords next to single sign-on (owners only). Off needs single sign-on
 * enabled with an owner who has signed in with it; turning them on again lists the people who still have a
 * password from before, and clears those passwords unless they are kept.
 */
function passwordsCard(sso, { on, users }) {
  const owner = isOwner();
  const allow = h("input", { type: "checkbox", checked: on, "aria-describedby": "passwords-hint" });
  const keep = h("input", { type: "checkbox", "aria-describedby": "keep-passwords-hint" });
  const old = users.filter((u) => u.password);
  const why = on && !sso.enabled ? tx("To turn passwords off, enable single sign-on first.") : on && sso.ownerLinked === false ? tx("To turn passwords off, an Owner must first sign in with single sign-on.") : null;
  if (why) allow.disabled = true;
  const keepPart = h(
    "div",
    { hidden: true },
    old.length
      ? [
          h("p", { class: "small", text: tx("These people still have a password from before:") }),
          h("ul", { class: "small" }, old.map((u) => h("li", { dir: "auto", text: u.name ? `${u.name} (${u.email})` : u.email }))),
          h("label", { class: "check" }, keep, tx("Keep their passwords")),
          h("p", { id: "keep-passwords-hint", class: "muted small check-hint", text: tx("Otherwise their passwords are cleared and they need a new set-password link.") }),
        ]
      : null,
  );
  const state = h("p", {
    id: "passwords-hint",
    class: "muted small check-hint",
    text: [
      on
        ? tx("People can also sign in with a password of the console's own; Owners and Admins also use two-step verification.")
        : tx("Passwords are off because this organization uses single sign-on: everyone signs in with it."),
      why,
    ]
      .filter(Boolean)
      .join(" "),
  });
  allow.onchange = () => {
    keepPart.hidden = !(allow.checked && !on && old.length);
    // What is said about passwords being off no longer holds once the box is ticked.
    state.hidden = !on && allow.checked;
  };
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          try {
            if (allow.checked === on) return;
            if (!allow.checked && !(await confirmAction(tx("Turn passwords off? People signed in with a password are signed out, and set-password links stop working."), tx("Turn off")))) return;
            await api("PATCH", "/settings", allow.checked ? { localPasswords: true, keepPasswords: keep.checked } : { localPasswords: false });
            saved();
            announce(allow.checked ? tx("Passwords are allowed.") : tx("Passwords are off."));
            route();
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    h("div", {}, h("label", { class: "check" }, allow, tx("Allow passwords in this organization")), state),
    keepPart,
    msg,
    // Nothing to save while the switch cannot change: the line above says why.
    owner ? (why ? null : h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Save") }))) : ownerNote(tx("Only an Owner can turn passwords on or off.")),
  );
  const saved = owner ? guardUnsaved(form) : () => {};
  if (!owner) readOnly(form);
  return h("div", { class: "card" }, h("h2", { text: tx("Passwords") }), form);
}

/** What the invite card says once the page shows again after an invitation (an Admin who invited an Admin). */
let invited = null;

function inviteForm({ mail, passwords, sso, firstOwner }) {
  const email = h("input", { name: "email", type: "email", required: true, maxlength: 320, placeholder: tx("name@company.com") });
  const name = h("input", { name: "name", maxlength: 100, placeholder: tx("Optional") });
  // No Owner account yet (a new organization): the first person invited is usually its Owner.
  const role = roleSelect(firstOwner ? "owner" : "editor");
  const msg = h("div", {}, invited ? notice(invited) : null);
  invited = null;
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          try {
            const u = await api("POST", "/users", { email: email.value.trim(), name: name.value.trim() || null, role: role.value });
            saved();
            // Where passwords are allowed, the invited person gets a link to set one (for an Owner or Admin, from an Owner).
            const fromOwner = passwords && !isOwner() && (u.role === "owner" || u.role === "admin");
            if (fromOwner) invited = tx("The set-password link will be sent to {0} by an Owner.", u.email);
            route();
            if (passwords && !fromOwner) await passwordLink(u, mail).catch(showError);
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

function ssoCard(sso, { passwords }) {
  // A wrong setting locks everyone out of signing in with it, and whoever controls the provider can
  // sign in as any invited person: only an Owner changes anything here. Other roles see it read-only.
  const owner = isOwner();
  // With passwords off it is the only way people sign in: it stays on, with the same provider.
  const kept = sso.updatedAt && !passwords;
  const issuer = h("input", { name: "issuer", value: sso.issuer, required: true, maxlength: 2048, placeholder: "https://login.microsoftonline.com/<tenant-id>/v2.0" });
  const clientId = h("input", { name: "clientId", value: sso.clientId, required: true });
  const clientSecret = h("input", { name: "clientSecret", type: "password", autocomplete: "off", placeholder: sso.hasClientSecret ? (owner ? tx("Stored. Leave empty to keep it.") : tx("Stored")) : owner ? tx("Client secret") : "" });
  // Saved with another server key (SECRET_KEY): it counts as missing until it is entered again.
  const unreadable = sso.clientSecretUnreadable ? h("span", { class: "bad", text: owner ? tx("Client secret not readable: enter it again.") : tx("Client secret not readable: an Owner must enter it again.") }) : null;
  const domains = h("input", { name: "allowedDomains", value: sso.allowedDomains.join(", "), placeholder: tx("company.com, subsidiary.com") });
  const auto = h("select", { name: "autoProvisionRole" }, h("option", { value: "", text: tx("Off: invited people only") }), ROLES.filter(([r]) => r !== "owner").map(([r, label]) => h("option", { value: r, text: tx("On, as {0}", label), selected: sso.autoProvisionRole === r })));
  const enabled = h("input", { type: "checkbox", checked: sso.updatedAt ? sso.enabled : true });
  if (kept) {
    issuer.readOnly = true;
    enabled.disabled = true;
    enabled.setAttribute("aria-describedby", "sso-kept-hint");
  }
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
            // With passwords off, signing out before trying it could leave only admin keys.
            msg.replaceChildren(
              notice(
                kept
                  ? tx("Saved. Try it in a private window before you sign out: passwords are off, so single sign-on is the way in.")
                  : tx("Saved. Sign out and use “Sign in with single sign-on” to try it; your API key keeps working."),
              ),
            );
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
    h(
      "div",
      {},
      h("label", { class: "check" }, enabled, tx("Single sign-on enabled")),
      kept ? h("p", { id: "sso-kept-hint", class: "muted small check-hint", text: tx("Passwords are off, so the provider cannot be changed, switched off or removed: turn passwords on first.") }) : null,
    ),
    msg,
    owner
      ? h(
          "div",
          { class: "row" },
          h("button", { class: "btn primary", type: "submit", text: tx("Save") }),
          sso.updatedAt && !kept
            ? h("button", {
                class: "btn danger",
                type: "button",
                text: tx("Remove single sign-on"),
                onclick: safely(async () => {
                  if (!(await confirmAction(tx("Remove single sign-on? People who signed in with it are signed out; passwords and API keys keep working."), tx("Remove single sign-on")))) return;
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
    h("p", { text: tx("People sign in with their work account at your identity provider. Ask its administrators to require multi-factor authentication there: the console does not ask for two-step verification after single sign-on.") }),
    h("p", { class: "muted small", text: tx("Works with Microsoft Entra ID, Google Workspace, Okta, Auth0, Keycloak, Authentik, Zitadel and any OpenID Connect provider. Create a web application there with this redirect URI:") }),
    h("div", { class: "row", style: "margin-bottom:12px" }, h("code", { text: sso.redirectUri }), copyButton(sso.redirectUri)),
    // Nothing to keep yet: without a provider the rest of the form is for an Owner.
    sso.updatedAt || owner ? form : ownerNote(tx("Only an Owner can set up single sign-on.")),
  );
}
