// Signing in with the console's own accounts: e-mail and password, forgot password, set-password links.
// Single sign-on and admin keys stay in auth.js; every way ends in the same session token in tab storage.
import { signInBrand, signedIn } from "./auth.js";
import { tx } from "./i18n.js";
import { render } from "./nav.js";
import { ApiError, KEY, announce, brand, busy, busySubmit, copyButton, errorNotice, field, fmtDate, h, langSelect, modal, notice, supportLine } from "./ui.js";

/** Where a set-password link's token is kept in this tab once it is out of the address bar. */
const LINK_KEY = "m-ai-a-set-password";
/** How this tab signed in ("password"), so that "Sign in again" offers the same way. */
export const WAY_KEY = "m-ai-a-sign-in-way";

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

/** Passkeys work only on https:// (or localhost) in a browser that has WebAuthn. */
export const passkeysAvailable = () => window.isSecureContext && typeof window.PublicKeyCredential === "function";

let webauthn = null;
/** The browser side of passkeys (@simplewebauthn/browser), loaded the first time it is needed. */
export function loadWebAuthn() {
  webauthn ??= new Promise((resolve, reject) => {
    const s = h("script", { src: "/admin/vendor/webauthn.js" });
    s.onload = () => (globalThis.SimpleWebAuthnBrowser ? resolve(globalThis.SimpleWebAuthnBrowser) : reject(new Error("passkeys unavailable")));
    s.onerror = () => {
      webauthn = null;
      reject(new Error("passkeys unavailable"));
    };
    document.head.append(s);
  });
  return webauthn;
}

/** A passkey prompt the person closed or that timed out, in words (null for other errors). */
export const passkeyCancelText = (err) =>
  err?.name === "NotAllowedError" || err?.name === "AbortError" ? tx("The passkey was not used. Try again, or use another way.") : err?.name === "InvalidStateError" ? tx("This passkey is already registered.") : null;

/** The sign-in failures this page explains itself; others go to errorNotice. */
export function signInErrorText(err) {
  switch (reason(err)) {
    case "sign_in_failed":
      return tx("E-mail or password is wrong, or there were too many attempts. Wait a few minutes and try again.");
    // Only after the right password (the server says so for no one else).
    case "account_disabled":
      return tx("Your access has been deactivated: ask an owner or administrator.");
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
    case "factor_added":
      return tx("This sign-in has ended: two-step verification was set up meanwhile (in another tab, say). Sign in again and use it.");
    case "code_wrong":
      return tx("The code is wrong. Check that your phone's time is correct.");
    case "code_used":
      return tx("This code was already used. Wait for the next code (at most 30 seconds).");
    case "too_many_codes":
      return tx("Too many wrong codes. For your safety, sign in again from the start.");
    case "held":
      return tx("Too many wrong codes. Wait {0} minutes and try again.", Math.max(1, Math.ceil((err.retryAfter ?? 60) / 60)));
    case "not_postponable":
      return tx("Two-step verification is required now: set it up.");
    case "secret_unreadable":
      return tx("Your authenticator app cannot be checked on this server. Use a recovery code, or ask an administrator to reset your two-step verification.");
    case "no_passkey":
      return tx("No passkey of this account works on this address of the console. Use a code.");
    case "passkey_invalid":
      return tx("The passkey could not be checked. Start adding it again.");
    case "passkey_exists":
      return tx("This passkey is already registered.");
    default:
      if (err instanceof ApiError && err.status === 429) return tx("Too many attempts from this network. Wait a few minutes and try again.");
      return null;
  }
}
/** A refused code's message. With one try left it says that first, on a line of its own: the next wrong code ends the sign-in. */
function lastTry(err, text) {
  const box = notice(text, true);
  if (err.details?.left === 1) box.prepend(h("strong", { style: "display:block;margin-bottom:4px", text: tx("Last try: if the next code is wrong too, you will have to start the sign-in again.") }));
  return box;
}
/** Refusals after which this sign-in cannot go on: only going back is left. */
const ENDED = new Set(["pending_expired", "too_many_codes", "factor_added"]);
const RULES = () => ({
  too_short: tx("Too short: use at least 15 characters."),
  too_long: tx("Too long: use at most 128 characters."),
  contains_email: tx("Do not use your e-mail address in the password."),
  contains_org: tx("Do not use the organization's name in the password."),
  common: tx("This password is too common: choose another one."),
});
const failure = (err) => {
  const text = passkeyCancelText(err) ?? signInErrorText(err);
  return text ? lastTry(err, text) : errorNotice(err);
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

/**
 * A sign-in step on its own card, with the language picker below. `title` is the step's heading and the
 * page's h1; without one (the sign-in page) the h1 is for screen readers only.
 */
export function signInCard(title, ...content) {
  const heading = h("h1", { class: title ? "step" : "visually-hidden", tabindex: "-1", text: title ?? tx("Sign in") });
  return h("main", { class: "login" }, h("div", { class: "card" }, brand(tx("Admin console")), heading, ...content), h("div", { class: "login-lang" }, supportLine(), langSelect()));
}

/** The e-mail typed for the sign-in under way: "Back to sign-in" puts it back (this tab's memory only). */
let typedEmail = "";
let prefillEmail = "";

/**
 * Where the steps after the password show, and what ends them. The page: each step on its own card, and
 * the console opens at the end. "Sign in again" passes its own (auth.js): the steps show in its dialog.
 */
const PAGE = {
  show(title, ...content) {
    const card = signInCard(title, ...content);
    document.getElementById("app").replaceChildren(card);
    // Screen readers and the keyboard start at the new step; a step with a field focuses it next.
    card.querySelector("h1").focus();
  },
  back() {
    prefillEmail = typedEmail;
    render();
  },
  async done() {
    history.replaceState(null, "", "/admin/#/");
    await signedIn();
    announce(tx("Signed in."));
  },
};

/** Goes on after a correct password: a session, or the next step (a second factor, or its setup). */
export async function continueSignIn(step, flow = PAGE) {
  if (step.next === "done") {
    sessionStorage.setItem(KEY, step.token);
    sessionStorage.setItem(WAY_KEY, "password");
    typedEmail = "";
    if (flow === PAGE) history.replaceState(null, "", "/admin/#/");
    const finish = async () => {
      const address = location.hash;
      await flow.done();
      if (step.recoveryCodesLeft === undefined) return;
      // Opening the console may have moved to its first page: a dialog opened before that move would close with it.
      if (location.hash !== address) await new Promise((resolve) => window.addEventListener("hashchange", resolve, { once: true }));
      recoveryCodeUsed(step.recoveryCodesLeft);
    };
    // Right after setting up a second factor: the recovery codes first, shown this once.
    if (step.recoveryCodes?.length) return flow.show(tx("Recovery codes"), recoveryCodesPanel(step.recoveryCodes, step.user?.email, finish, { heading: false }));
    return finish();
  }
  if (step.next === "second-factor") return secondFactorView(step, flow);
  return setupView(step, flow);
}

/** Once after signing in with a recovery code: how many are left, and where to make new ones. */
function recoveryCodeUsed(left) {
  const dlg = modal(
    tx("Recovery code used"),
    h(
      "div",
      {},
      h("p", { text: tx("You signed in with a recovery code, which no longer works now. Recovery codes left: {0}.", left) }),
      left < 3 ? notice(tx("Make new recovery codes in My account before they run out."), true) : null,
      h("div", { class: "row end" }, h("button", { class: "btn primary", type: "button", text: tx("My account"), onclick: () => (dlg.close(), (location.hash = "#/account")) })),
    ),
  );
  dlg.classList.add("narrow");
}

/** "Back to sign-in" on the page; the dialog of "Sign in again" names its own ("Back"). */
const backButton = (flow) => h("button", { class: "btn ghost block", type: "button", text: flow.backLabel ?? tx("Back to sign-in"), onclick: () => flow.back() });

/** The step cannot go on (it expired, or too many wrong codes): only "Back to sign-in" is left, with the focus. */
function endStep(card, back) {
  for (const b of card.querySelectorAll("button")) if (b !== back) b.hidden = true;
  for (const i of card.querySelectorAll("input")) i.disabled = true;
  back.classList.replace("ghost", "primary");
  back.focus();
}

/**
 * After a setup step failed: its message, and only "Back to sign-in" once the step has ended (it expired, or a factor
 * was set up meanwhile in another tab: the server says which).
 */
function setupFailed(err, msg, back) {
  msg.replaceChildren(failure(err));
  if (ENDED.has(reason(err))) endStep(back.parentNode, back);
}

/** A 6-digit code as typed (spaces allowed), or null with the reason shown in `msg`. */
function sixDigits(input, msg) {
  const code = input.value.replace(/\s/g, "");
  if (/^\d{6}$/.test(code)) return code;
  msg.replaceChildren(notice(tx("The code must have 6 digits."), true));
  input.setAttribute("aria-invalid", "true");
  input.select();
  input.focus();
  return null;
}

/** The code of a sign-in's second factor: the authenticator app, or a recovery code. */
function secondFactorView(step, flow) {
  const code = h("input", { name: "code", autocomplete: "one-time-code", inputmode: "numeric", maxlength: 7, required: true, spellcheck: "false" });
  const codeField = field(tx("Code from your authenticator app"), code);
  const recovery = h("input", { name: "recovery", autocomplete: "off", maxlength: 20, spellcheck: "false", autocapitalize: "characters" });
  const recoveryField = field(tx("Recovery code"), recovery, tx("One of the codes you saved when you set up two-step verification. Each works once."));
  for (const i of [code, recovery]) i.addEventListener("input", () => i.removeAttribute("aria-invalid"));
  let useRecovery = !step.methods.includes("totp");
  const toggle = h("button", { class: "btn ghost block", type: "button" });
  const showMode = () => {
    codeField.hidden = useRecovery;
    recoveryField.hidden = !useRecovery;
    code.required = !useRecovery;
    recovery.required = useRecovery;
    toggle.textContent = useRecovery ? tx("Use the authenticator app") : tx("Use a recovery code");
    toggle.hidden = !(step.methods.includes("totp") && step.methods.includes("recovery"));
  };
  toggle.onclick = () => {
    useRecovery = !useRecovery;
    // An error about the other kind of code no longer applies.
    msg.replaceChildren();
    showMode();
    (useRecovery ? recovery : code).focus();
  };
  showMode();
  const msg = h("div");
  const back = backButton(flow);
  const failed = (err) => {
    const r = reason(err);
    msg.replaceChildren(r === "code_wrong" && useRecovery ? lastTry(err, tx("This recovery code is wrong or was already used.")) : failure(err));
    if (ENDED.has(r)) return endStep(back.parentNode, back);
    const input = useRecovery ? recovery : code;
    input.select();
    input.focus();
  };
  const passkey =
    step.methods.includes("passkey") && passkeysAvailable()
      ? h("button", {
          class: "btn block",
          type: "button",
          text: tx("Use a passkey"),
          onclick: (e) =>
            busy(e.currentTarget, async () => {
              msg.replaceChildren();
              try {
                const { startAuthentication } = await loadWebAuthn();
                const optionsJSON = await authPost("/auth/passkey/options", { pending: step.pending });
                const response = await startAuthentication({ optionsJSON });
                await continueSignIn(await authPost("/auth/passkey", { pending: step.pending, response }), flow);
              } catch (err) {
                msg.replaceChildren(failure(err));
                if (ENDED.has(reason(err))) endStep(back.parentNode, back);
              }
            }),
        })
      : null;
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          msg.replaceChildren();
          // An authenticator code has 6 digits: say so here rather than send a shorter one.
          const value = useRecovery ? recovery.value.trim() : sixDigits(code, msg);
          if (!value) return;
          try {
            await continueSignIn(await authPost("/auth/second-factor", { pending: step.pending, code: value }), flow);
          } catch (err) {
            failed(err);
          }
        }),
    },
    codeField,
    recoveryField,
    msg,
    h("button", { class: "btn primary block", type: "submit", text: tx("Sign in") }),
    passkey,
    toggle,
  );
  flow.show(tx("Two-step verification"), form, back);
  // Without an authenticator app, a passkey is the first way offered.
  if (passkey && !step.methods.includes("totp")) {
    codeField.hidden = recoveryField.hidden = true;
    code.required = recovery.required = false;
    passkey.classList.add("primary");
    form.querySelector('[type="submit"]').hidden = true;
    toggle.onclick = () => {
      useRecovery = true;
      recoveryField.hidden = false;
      recovery.required = true;
      form.querySelector('[type="submit"]').hidden = false;
      toggle.hidden = true;
      recovery.focus();
    };
    toggle.textContent = tx("Use a recovery code");
    toggle.hidden = !step.methods.includes("recovery");
    passkey.focus();
    return;
  }
  (useRecovery ? recovery : code).focus();
}

/** Owners and admins without a second factor set one up before they get in (or later, within their 7 days). */
function setupView(step, flow) {
  const msg = h("div");
  const back = backButton(flow);
  const later = step.postponable
    ? h("button", {
        class: "btn ghost block",
        type: "button",
        text: tx("Later (required from {0})", fmtDate(step.dueAt)),
        onclick: (e) =>
          busy(e.currentTarget, async () => {
            try {
              await continueSignIn(await authPost("/auth/setup/postpone", { pending: step.pending }), flow);
            } catch (err) {
              setupFailed(err, msg, back);
            }
          }),
      })
    : null;
  flow.show(
    tx("Set up two-step verification"),
    // After an owner or admin reset it, say why it is asked again.
    step.afterReset ? h("p", { text: tx("Your two-step verification was reset: set it up again.") }) : null,
    h("p", { class: "muted", text: tx("Owners and admins must use two-step verification when they sign in with a password.") }),
    msg,
    h(
      "button",
      {
        class: "btn primary block",
        type: "button",
        text: tx("Authenticator app"),
        onclick: (e) =>
          busy(e.currentTarget, async () => {
            try {
              totpSetupView(step, await authPost("/auth/setup/totp", { pending: step.pending }), flow);
            } catch (err) {
              setupFailed(err, msg, back);
            }
          }),
      },
    ),
    h("p", { class: "small muted", text: tx("An app on your phone that shows a new 6-digit code every 30 seconds.") }),
    passkeysAvailable()
      ? [
          h("button", { class: "btn block", type: "button", text: tx("Passkey"), onclick: () => passkeySetupView(step, flow) }),
          h("p", { class: "small muted", text: tx("This device or a security key confirms it is you, with a fingerprint, face or PIN.") }),
        ]
      : null,
    later,
    back,
  );
}

/** "Edge on Windows" from a browser's user agent; null when the browser is not one it knows. */
function agentName(ua) {
  const browser = [
    [/Edg\//, "Edge"],
    [/OPR\/|Opera/, "Opera"],
    [/Firefox\//, "Firefox"],
    [/(Chrome|CriOS)\//, "Chrome"],
    [/Safari\//, "Safari"],
  ].find(([re]) => re.test(ua))?.[1];
  const system = [
    [/Android/, "Android"],
    [/iPhone|iPad|iOS/, "iOS"],
    [/Windows/, "Windows"],
    [/Mac OS X|Macintosh/, "macOS"],
    [/CrOS/, "ChromeOS"],
    [/Linux/, "Linux"],
  ].find(([re]) => re.test(ua))?.[1];
  if (!browser) return null;
  return system ? tx("{0} on {1}", browser, system) : browser;
}

/** "Chrome on Windows" from a browser's user agent; an unknown one is shortened. */
export function browserName(ua) {
  if (!ua) return "—";
  return agentName(ua) ?? (ua.length > 40 ? `${ua.slice(0, 40)}…` : ua);
}

/**
 * The name of a new passkey (this browser and system to start with), then the browser's prompt.
 * `ended(err, msg)` takes over when the step cannot go on any more (sign-in only).
 */
export function passkeyNameForm(onName, { ended } = {}) {
  const name = h("input", { name: "name", maxlength: 64, required: true, value: agentName(navigator.userAgent) ?? tx("Passkey"), autocomplete: "off" });
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          msg.replaceChildren();
          try {
            await onName(name.value.trim());
          } catch (err) {
            if (ended && ENDED.has(reason(err))) return ended(err, msg);
            msg.replaceChildren(failure(err));
          }
        }),
    },
    field(tx("Name of this passkey"), name, tx("So you can tell your passkeys apart, for example Work laptop.")),
    msg,
    h("button", { class: "btn primary block", type: "submit", text: tx("Create passkey") }),
  );
  return { form, focus: () => name.select() };
}

function passkeySetupView(step, flow) {
  const back = backButton(flow);
  const { form, focus } = passkeyNameForm(
    async (name) => {
      const { startRegistration } = await loadWebAuthn();
      const optionsJSON = await authPost("/auth/setup/passkey/options", { pending: step.pending });
      const response = await startRegistration({ optionsJSON });
      await continueSignIn(await authPost("/auth/setup/passkey", { pending: step.pending, response, name }), flow);
    },
    { ended: (err, msg) => setupFailed(err, msg, back) },
  );
  flow.show(tx("Passkey"), form, back);
  focus();
}

/**
 * The QR code and key of a new authenticator, and the code that confirms it. `ended(err, msg)` takes over
 * when the step cannot go on any more (sign-in only).
 */
export function totpSetupPanel(setup, onCode, { ended } = {}) {
  const code = h("input", { name: "code", autocomplete: "one-time-code", inputmode: "numeric", maxlength: 7, required: true, spellcheck: "false" });
  code.addEventListener("input", () => code.removeAttribute("aria-invalid"));
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          msg.replaceChildren();
          const value = sixDigits(code, msg);
          if (!value) return;
          try {
            await onCode(value);
          } catch (err) {
            if (ended && ENDED.has(reason(err))) {
              // The key of an ended setup is of no use any more: only the message stays.
              for (const el of panel.querySelectorAll(":scope > :not(form)")) el.hidden = true;
              return ended(err, msg);
            }
            msg.replaceChildren(failure(err));
            code.select();
            code.focus();
          }
        }),
    },
    field(tx("Enter the 6-digit code it shows"), code),
    msg,
    h("button", { class: "btn primary block", type: "submit", text: tx("Confirm") }),
  );
  const panel = h(
    "div",
    { class: "totp-setup" },
    h("p", { text: tx("Scan the QR code with your authenticator app, or type this key:") }),
    h("img", { class: "qr", src: setup.qrSvg, alt: tx("QR code for the authenticator app"), width: 200, height: 200 }),
    h("div", { class: "row" }, h("code", { class: "mono key", text: setup.secret }), copyButton(setup.secret.replace(/\s/g, ""))),
    form,
  );
  return { panel, focus: () => code.focus() };
}

function totpSetupView(step, setup, flow) {
  const back = backButton(flow);
  const { panel, focus } = totpSetupPanel(setup, async (code) => continueSignIn(await authPost("/auth/setup/totp/confirm", { pending: step.pending, code }), flow), {
    ended: (err, msg) => setupFailed(err, msg, back),
  });
  flow.show(tx("Authenticator app"), panel, back);
  focus();
}

/**
 * Recovery codes, shown once: copy, download or print them, and say they are saved before going on.
 * `heading: false` where the step's own heading already says "Recovery codes".
 */
export function recoveryCodesPanel(codes, email, onDone, { heading = true } = {}) {
  const text = [tx("Recovery codes for {0}", email ?? ""), ...codes, ""].join("\n");
  const saved = h("input", { type: "checkbox" });
  const go = h("button", { class: "btn primary block", type: "button", text: tx("Continue"), disabled: true, onclick: (e) => busy(e.currentTarget, onDone) });
  saved.onchange = () => (go.disabled = !saved.checked);
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const a = h("a", { href: url, download: "recovery-codes.txt" });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return h(
    "div",
    { class: "recovery-codes" },
    heading ? h("h2", { text: tx("Recovery codes") }) : null,
    h("p", { text: tx("Each code works once. Keep them somewhere safe: they are shown only now.") }),
    h("ol", { class: "mono codes" }, codes.map((c) => h("li", { text: c }))),
    h("div", { class: "row" }, copyButton(codes.join("\n")), h("button", { class: "btn", type: "button", text: tx("Download"), onclick: download }), h("button", { class: "btn", type: "button", text: tx("Print"), onclick: () => window.print() })),
    h("label", { class: "check" }, saved, tx("I have saved them")),
    go,
  );
}

/**
 * The e-mail and password form of the sign-in page. "Sign in again" passes the person's own e-mail and
 * organization (`account`, the e-mail then cannot change) and its `flow`.
 */
export function passwordForm({ forgotPassword, account = null, flow = PAGE }) {
  const email = h("input", { type: "email", name: "email", autocomplete: "username", required: true, maxlength: 320, spellcheck: "false", autocapitalize: "off", value: account?.email ?? prefillEmail, readonly: !!account });
  prefillEmail = "";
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
            typedEmail = email.value.trim();
            const org = account?.tenantId ?? (tenantField.hidden ? "" : tenant.value.trim());
            const step = await authPost("/auth/password", { email: typedEmail, password: password.value, ...(org ? { tenant: org } : {}) });
            password.value = "";
            await continueSignIn(step, flow);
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
  const back = h("button", {
    class: "btn ghost block",
    type: "button",
    text: tx("Back to sign-in"),
    onclick: () => {
      prefillEmail = email.value.trim();
      render();
    },
  });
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
  document.getElementById("app").replaceChildren(signInCard(tx("Forgot password?"), form, back));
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
  // The organization's name, logo and colours, as on the sign-in page (and on the steps that follow).
  signInBrand(tx("Set your password"));
  const token = sessionStorage.getItem(LINK_KEY);
  const app = document.getElementById("app");
  const toSignIn = h("button", { class: "btn ghost block", type: "button", text: tx("Go to the sign-in page"), onclick: () => leave() });
  const leave = () => {
    sessionStorage.removeItem(LINK_KEY);
    history.replaceState(null, "", "/admin/#/");
    render();
  };
  app.replaceChildren(signInCard(null, h("div", { class: "loading", role: "status" }, h("span", { class: "spinner" }), tx("Loading…"))));
  let info;
  try {
    if (!token) throw new ApiError(410, { error: { code: "not_found", details: { reason: "link_invalid" } } });
    info = await authPost("/auth/password-link/check", { token });
  } catch (err) {
    if (reason(err) === "link_invalid") sessionStorage.removeItem(LINK_KEY);
    app.replaceChildren(signInCard(tx("Set your password"), failure(err), toSignIn));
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
      info.purpose === "invite" ? tx("Welcome") : tx("Set a new password"),
      h("p", { class: "muted" }, h("strong", { dir: "auto", text: info.email }), h("br"), tx("Organization: {0}", info.organisation)),
      form,
      toSignIn,
    ),
  );
  password.focus();
}
