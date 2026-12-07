// Signing in with the console's own accounts: e-mail and password, forgot password, set-password links.
// Single sign-on and admin keys stay in auth.js; every way ends in the same session token in tab storage.
import { signedIn } from "./auth.js";
import { tx } from "./i18n.js";
import { render } from "./nav.js";
import { ApiError, KEY, announce, brand, busySubmit, errorNotice, field, h, langSelect, notice, supportLine } from "./ui.js";

/** Where a set-password link's token is kept in this tab once it is out of the address bar. */
const LINK_KEY = "embed-assistant-set-password";

/** POST to a sign-in route: JSON in and out; a refusal throws ApiError (status, code, details). */
export async function authPost(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => {
    throw new ApiError(0, { error: { code: "unreachable", message: "network error" } });
  });
  const data = res.status === 202 || res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new ApiError(res.status, data), { retryAfter: Number(res.headers.get("retry-after")) || null });
  return data;
}

const reason = (err) => (err instanceof ApiError ? err.details?.reason : null);

/** The sign-in failures this page explains itself; others go to errorNotice. */
export function signInErrorText(err) {
  switch (reason(err)) {
    case "sign_in_failed":
      return tx("E-mail or password is wrong, or there were too many attempts. Wait a few minutes and try again.");
    case "tenant_required":
      return tx("This e-mail and password work in more than one organization: enter the organization id.");
    case "link_invalid":
      return tx("This link has expired, was used or was replaced. Ask whoever invited you for a new one.");
    case "passwords_off":
      return tx("Your organization does not allow passwords: sign in with single sign-on, or ask an owner.");
    case "password_rule":
      return RULES()[err.details.rule] ?? tx("This password cannot be used: choose another one.");
    case "pending_expired":
      return tx("This sign-in has expired. Start again.");
    default:
      if (err instanceof ApiError && err.status === 429) return tx("Too many attempts from this network. Wait a few minutes and try again.");
      return null;
  }
}
const RULES = () => ({
  too_short: tx("Too short: use at least 15 characters."),
  too_long: tx("Too long: use at most 128 characters."),
  contains_email: tx("Do not use your e-mail address in the password."),
  contains_org: tx("Do not use the organization's name in the password."),
  common: tx("This password is too common: choose another one."),
});
const failure = (err) => {
  const text = signInErrorText(err);
  return text ? notice(text, true) : errorNotice(err);
};

/** "Show password" for the password fields of one form. */
function showPasswords(...inputs) {
  const box = h("input", {
    type: "checkbox",
    onchange: () => inputs.forEach((i) => (i.type = box.checked ? "text" : "password")),
  });
  return h("label", { class: "check" }, box, tx("Show password"));
}

const passwordInput = (autocomplete, name = "password") => h("input", { type: "password", name, autocomplete, required: true, maxlength: 1024, spellcheck: "false", autocapitalize: "off" });

/** A sign-in step on its own card (forgot password, set a password), with the language picker below. */
export function signInCard(...content) {
  return h("div", { class: "login" }, h("div", { class: "card" }, brand(tx("Admin console")), ...content), h("div", { class: "login-lang" }, supportLine(), langSelect()));
}

/** Goes on after a correct password: a session, or the next step (a second factor, or its setup). */
export async function continueSignIn(step) {
  if (step.next === "done") {
    sessionStorage.setItem(KEY, step.token);
    history.replaceState(null, "", "/admin/#/");
    await signedIn();
    announce(tx("Signed in."));
    return;
  }
  // The second factor and its setup come with the next part of this work.
  throw new ApiError(400, { error: { code: "bad_request", message: tx("Owners and admins must use a second factor when they sign in with a password."), details: { reason: "second_factor_required" } } });
}

/** The e-mail and password form of the sign-in page. */
export function passwordForm({ forgotPassword }) {
  const email = h("input", { type: "email", name: "email", autocomplete: "username", required: true, maxlength: 320, spellcheck: "false", autocapitalize: "off" });
  const password = passwordInput("current-password");
  const tenant = h("input", { name: "tenant", placeholder: "ten_…", maxlength: 100, autocomplete: "off" });
  const tenantField = field(tx("Organization id"), tenant, tx("Ask your administrator."));
  tenantField.hidden = true;
  const msg = h("div");
  const form = h(
    "form",
    {
      class: "signin-form",
      onsubmit: (e) =>
        busySubmit(e, async () => {
          msg.replaceChildren();
          try {
            const step = await authPost("/auth/password", { email: email.value.trim(), password: password.value, ...(tenantField.hidden || !tenant.value.trim() ? {} : { tenant: tenant.value.trim() }) });
            password.value = "";
            await continueSignIn(step);
          } catch (err) {
            if (reason(err) === "tenant_required") {
              tenantField.hidden = false;
              tenant.focus();
            } else if (reason(err) === "sign_in_failed") {
              password.select();
              password.focus();
            }
            msg.replaceChildren(failure(err));
          }
        }),
    },
    field(tx("E-mail"), email),
    field(tx("Password"), password),
    showPasswords(password),
    tenantField,
    msg,
    h("button", { class: "btn primary block", type: "submit", text: tx("Sign in") }),
    forgotPassword ? h("button", { class: "btn ghost block", type: "button", text: tx("Forgot password?"), onclick: () => forgotView(email.value.trim()) }) : null,
  );
  return form;
}

/** Forgot password: always the same answer, whether the address has an account or not. */
function forgotView(prefill) {
  const email = h("input", { type: "email", name: "email", autocomplete: "username", required: true, maxlength: 320, value: prefill });
  const msg = h("div");
  const back = h("button", { class: "btn ghost block", type: "button", text: tx("Back to sign-in"), onclick: () => render() });
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          try {
            await authPost("/auth/forgot-password", { email: email.value.trim() });
            form.replaceWith(notice(tx("If an account with a password uses this address, we sent it a link. It works for 30 minutes.")));
          } catch (err) {
            msg.replaceChildren(failure(err));
          }
        }),
    },
    field(tx("E-mail"), email, tx("We send a link to set a new password to this address.")),
    msg,
    h("button", { class: "btn primary block", type: "submit", text: tx("Send link") }),
  );
  document.getElementById("app").replaceChildren(signInCard(h("h2", { text: tx("Forgot password?") }), form, back));
  email.focus();
}

/**
 * The page of a set-password link (`#/set-password?token=…`). The token leaves the address bar at once
 * (history, screenshots, a shared screen); this tab keeps it until the password is set.
 */
export async function setPasswordView() {
  const fromUrl = new URLSearchParams(location.hash.split("?")[1] ?? "").get("token");
  if (fromUrl) sessionStorage.setItem(LINK_KEY, fromUrl);
  history.replaceState(null, "", "/admin/#/set-password");
  const token = sessionStorage.getItem(LINK_KEY);
  const app = document.getElementById("app");
  const toSignIn = h("button", { class: "btn ghost block", type: "button", text: tx("Go to the sign-in page"), onclick: () => leave() });
  const leave = () => {
    sessionStorage.removeItem(LINK_KEY);
    history.replaceState(null, "", "/admin/#/");
    render();
  };
  app.replaceChildren(signInCard(h("div", { class: "loading", role: "status" }, h("span", { class: "spinner" }), tx("Loading…"))));
  let info;
  try {
    if (!token) throw new ApiError(410, { error: { code: "not_found", details: { reason: "link_invalid" } } });
    info = await authPost("/auth/password-link/check", { token });
  } catch (err) {
    if (reason(err) === "link_invalid") sessionStorage.removeItem(LINK_KEY);
    app.replaceChildren(signInCard(h("h2", { text: tx("Set your password") }), failure(err), toSignIn));
    return;
  }
  const password = passwordInput("new-password");
  const again = passwordInput("new-password", "again");
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          msg.replaceChildren();
          if (password.value !== again.value) {
            msg.replaceChildren(notice(tx("The two passwords are not the same."), true));
            again.focus();
            return;
          }
          try {
            const step = await authPost("/auth/password-link", { token, password: password.value });
            sessionStorage.removeItem(LINK_KEY);
            password.value = again.value = "";
            await continueSignIn(step);
          } catch (err) {
            if (reason(err) === "link_invalid") sessionStorage.removeItem(LINK_KEY);
            msg.replaceChildren(failure(err));
            if (reason(err) === "password_rule") password.focus();
          }
        }),
    },
    // The browser's password manager saves the new password under this e-mail.
    h("input", { type: "email", autocomplete: "username", value: info.email, hidden: true, readonly: true, tabindex: "-1", "aria-hidden": "true" }),
    field(tx("Set your password"), password, tx("15 to 128 characters. A sentence you remember works well.")),
    field(tx("Repeat the password"), again),
    showPasswords(password, again),
    msg,
    h("button", { class: "btn primary block", type: "submit", text: tx("Save password") }),
  );
  app.replaceChildren(
    signInCard(
      h("h2", { text: info.purpose === "invite" ? tx("Welcome") : tx("Set a new password") }),
      h("p", { class: "muted" }, h("strong", { dir: "auto", text: info.email }), h("br"), tx("Organization: {0}", info.organisation)),
      form,
      toSignIn,
    ),
  );
  password.focus();
}
