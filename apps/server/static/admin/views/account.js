// ------------------------------------------------------------------ my account
// The signed-in person's own sign-in: password, second factor, recovery codes and sessions.
import { me } from "../lib/auth.js";
import { tx } from "../lib/i18n.js";
import { route } from "../lib/nav.js";
import { recoveryCodesPanel, signInErrorText, totpSetupPanel } from "../lib/signin.js";
import { ApiError, announce, api, busySubmit, errorNotice, field, fmtDate, h, headRow, modal, notice, safely } from "../lib/ui.js";

/** An error in words: the sign-in reasons first, then the console's usual texts. */
const errorBox = (err, form) => {
  const text = err instanceof ApiError ? (err.details?.reason === "step_up" ? tx("The current password or code is wrong.") : signInErrorText(err)) : null;
  return text ? notice(text, true) : errorNotice(err, form);
};

const passwordInput = (autocomplete, name) => h("input", { type: "password", name, autocomplete, required: true, maxlength: 1024, spellcheck: "false", autocapitalize: "off" });

export async function account(main) {
  if (me?.type !== "user") {
    main.append(h("div", { class: "card" }, notice(tx("You are signed in with an admin key: it has no account of its own."))));
    return;
  }
  const sec = await api("GET", "/me/security");
  if (sec.password && sec.localPasswords) {
    main.append(passwordCard(), factorCard(sec));
  } else {
    main.append(h("div", { class: "card" }, h("h2", { text: tx("Password and second factor") }), h("p", { text: tx("Your organization's sign-in service handles your password and second factor.") })));
  }
  main.append(sessionsCard(sec));
}

/**
 * Asks for the current password, or a code from the authenticator app, before a change to the second
 * factor; then runs `action` with it. The dialog shows what the server answers.
 */
function withStepUp(sec, title, action) {
  const current = passwordInput("current-password", "current");
  const code = h("input", { name: "code", autocomplete: "one-time-code", inputmode: "numeric", maxlength: 7, spellcheck: "false" });
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          msg.replaceChildren();
          // Nothing to check: say so here, without spending one of the person's tries.
          if (!current.value && !code.value.trim()) return msg.replaceChildren(notice(tx("Enter your current password, or a code from your authenticator app."), true));
          const proof = current.value ? { current: current.value } : { code: code.value.trim() };
          try {
            await action(proof, dlg);
          } catch (err) {
            msg.replaceChildren(errorBox(err, form));
          }
        }),
    },
    field(tx("Current password"), current),
    sec.totp ? field(tx("Or a code from your authenticator app"), code) : null,
    msg,
    h("div", { class: "row end" }, h("button", { class: "btn primary", type: "submit", text: tx("Continue") })),
  );
  current.required = !sec.totp;
  const dlg = modal(title, form);
  dlg.classList.add("narrow");
  current.focus();
  return dlg;
}

function passwordCard() {
  const current = passwordInput("current-password", "current");
  const next = passwordInput("new-password", "password");
  const again = passwordInput("new-password", "again");
  const msg = h("div");
  const box = h("input", { type: "checkbox", onchange: () => [current, next, again].forEach((i) => (i.type = box.checked ? "text" : "password")) });
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          msg.replaceChildren();
          if (next.value !== again.value) return msg.replaceChildren(notice(tx("The two passwords are not the same."), true));
          try {
            await api("PUT", "/me/password", { current: current.value, password: next.value });
            form.reset();
            msg.replaceChildren(notice(tx("Password changed. Your other sessions were signed out.")));
            announce(tx("Password changed."));
          } catch (err) {
            msg.replaceChildren(errorBox(err, form));
          }
        }),
    },
    field(tx("Current password"), current),
    h("div", { class: "two" }, field(tx("New password"), next, tx("15 to 128 characters. A sentence you remember works well.")), field(tx("Repeat the password"), again)),
    h("label", { class: "check" }, box, tx("Show password")),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Change password") })),
  );
  return h("div", { class: "card" }, h("h2", { text: tx("Password") }), form);
}

function factorCard(sec) {
  const missing = sec.secondFactorRequired && !sec.secondFactors.length;
  const showCodes = (codes, dlg) => {
    const body = dlg.querySelector(".dlg-body");
    body.replaceChildren(recoveryCodesPanel(codes, me.email, () => (dlg.close(), route())));
  };
  const setUp = () =>
    withStepUp(sec, sec.totp ? tx("Replace the authenticator app") : tx("Set up an authenticator app"), async (proof, dlg) => {
      const setup = await api("POST", "/me/totp", proof);
      const { panel, focus } = totpSetupPanel(setup, async (code) => {
        const r = await api("POST", "/me/totp/confirm", { code });
        announce(tx("Authenticator app set up. Your other sessions were signed out."));
        if (r.recoveryCodes?.length) return showCodes(r.recoveryCodes, dlg);
        dlg.close();
        route();
      });
      dlg.querySelector(".dlg-body").replaceChildren(panel);
      focus();
    });
  const remove = () =>
    withStepUp(sec, tx("Remove the authenticator app"), async (proof, dlg) => {
      await api("DELETE", "/me/totp", proof);
      dlg.close();
      announce(tx("Authenticator app removed."));
      route();
    });
  const newCodes = () =>
    withStepUp(sec, tx("Make new recovery codes"), async (proof, dlg) => {
      const r = await api("POST", "/me/recovery-codes", proof);
      showCodes(r.codes, dlg);
    });
  return h(
    "div",
    { class: "card" },
    h("h2", { text: tx("Second factor") }),
    missing
      ? notice(
          sec.secondFactorDueAt ? tx("Owners and admins must use a second factor when they sign in with a password. Set one up by {0}.", fmtDate(sec.secondFactorDueAt)) : tx("Owners and admins must use a second factor when they sign in with a password."),
          true,
        )
      : null,
    h(
      "div",
      { class: "row", style: "justify-content:space-between" },
      h("div", {}, h("strong", { text: tx("Authenticator app") }), h("div", { class: "small muted", text: sec.totp ? tx("On since {0}", fmtDate(sec.totp.confirmedAt)) : tx("Not set up") })),
      h(
        "div",
        { class: "row" },
        h("button", { class: `btn${sec.totp ? "" : " primary"}`, type: "button", text: sec.totp ? tx("Replace") : tx("Set up"), onclick: setUp }),
        // Owners and admins keep their last second factor: no Remove for it.
        sec.totp && !(sec.secondFactorRequired && sec.secondFactors.length === 1) ? h("button", { class: "btn danger", type: "button", text: tx("Remove"), onclick: remove }) : null,
      ),
    ),
    sec.secondFactors.length
      ? h(
          "div",
          { class: "row", style: "justify-content:space-between;margin-top:16px" },
          h("div", {}, h("strong", { text: tx("Recovery codes") }), h("div", { class: "small muted", text: tx("{0} recovery codes left", sec.recoveryCodesLeft) })),
          h("button", { class: "btn", type: "button", text: tx("Make new recovery codes"), onclick: newCodes }),
        )
      : null,
  );
}

function sessionsCard(sec) {
  const how = (s) => (s.method === "sso" ? tx("Single sign-on") : s.factor === "totp" ? tx("Password and authenticator app") : s.factor === "passkey" ? tx("Password and passkey") : s.factor === "recovery" ? tx("Password and recovery code") : tx("Password"));
  const rows = sec.sessions.map((s) =>
    h(
      "tr",
      {},
      h("td", { "data-label": tx("Signed in with") }, how(s), s.current ? h("span", { class: "badge ok", text: tx("this session") }) : null),
      h("td", { class: "small", "data-label": tx("Started"), text: fmtDate(s.createdAt) }),
      h("td", { class: "small", "data-label": tx("Last seen"), text: fmtDate(s.lastSeenAt) }),
      h("td", { class: "small", "data-label": tx("Address"), text: s.ip ?? "—" }),
      h("td", { class: "small", "data-label": tx("Browser"), style: "overflow-wrap:anywhere", text: s.userAgent ?? "—" }),
    ),
  );
  const others = sec.sessions.filter((s) => !s.current).length;
  return h(
    "div",
    { class: "card" },
    h("h2", { text: tx("Sessions") }),
    h("table", { class: "stacked" }, headRow(tx("Signed in with"), tx("Started"), tx("Last seen"), tx("Address"), tx("Browser")), h("tbody", {}, rows)),
    others
      ? h(
          "div",
          { class: "row", style: "margin-top:12px" },
          h("button", {
            class: "btn",
            type: "button",
            text: tx("Sign out other sessions"),
            onclick: safely(async () => {
              const r = await api("DELETE", "/me/sessions");
              announce(tx("{0} other sessions signed out.", r.ended));
              route();
            }),
          }),
        )
      : null,
  );
}
