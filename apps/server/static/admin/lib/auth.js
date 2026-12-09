// Who is signed in, what they may open, and the sign-in page (password, single sign-on or admin key).
import { cachedBrand, currentBrand, pageTitle } from "./brand.js";
import { readSignInBrand, tx } from "./i18n.js";
import { cancelRefresh, render, route } from "./nav.js";
import { VIEWS } from "./pages.js";
import { WAY_KEY, passwordForm, signInCard } from "./signin.js";
import { KEY, announce, api, busySubmit, errorNotice, field, getKey, h, hasUnsaved, mayLeave, modal, notice, onSessionEnd, quietAnnouncements, setBrand } from "./ui.js";

export let me = null;
export const allowed = (perm) => !perm || (me?.permissions ?? []).includes(perm);
/** Owner-only actions (retention, deleting assistants and widgets, admin keys); admin keys count as owners. */
export const isOwner = () => me?.role === "owner";

export async function signedIn() {
  me = await api("GET", "/me");
  setBrand(me.brand, "console");
  const first = Object.entries(VIEWS).find(([, v]) => allowed(v.perm));
  const current = location.hash.replace(/^#\//, "").split(/[/?]/)[0];
  if (!VIEWS[current] || !allowed(VIEWS[current].perm)) location.hash = `#/${first ? first[0] : "overview"}`;
  render();
}

/** Back from the identity provider: #/login?code=… or #/login?error=…; resolves to an error text, or undefined once signed in. */
export async function finishSso() {
  const params = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const code = params.get("code");
  history.replaceState(null, "", "/admin/#/");
  if (!code) return params.get("error") ?? "";
  const res = await fetch("/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
  const data = await res.json().catch(() => null);
  if (!res.ok) return data?.error?.message ?? tx("Sign-in failed");
  sessionStorage.setItem(KEY, data.token);
  sessionStorage.removeItem(WAY_KEY);
  await signedIn();
  return undefined;
}

const WRONG_KEY = () => tx("This key is wrong or has been revoked. Check it, or ask your administrator for a new one.");

/** The admin key field and its checks, shared by the sign-in page and "Sign in again". */
function keyForm({ submitLabel, onKey, submitClass = "btn" }) {
  const input = h("input", { type: "password", name: "adminKey", placeholder: "ga_admin_…", autocomplete: "off", "aria-label": tx("Admin key") });
  const msg = h("div");
  const fail = (content) => {
    msg.replaceChildren(content);
    input.setAttribute("aria-invalid", "true");
    input.focus();
    input.select();
  };
  input.addEventListener("input", () => input.removeAttribute("aria-invalid"));
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          const key = input.value.trim();
          // Nothing to send: say so here, without asking the server.
          if (!key) return fail(notice(tx("Enter the admin key."), true));
          msg.replaceChildren();
          sessionStorage.setItem(KEY, key);
          try {
            await onKey();
            // Signed in with a key now: "Sign in again" offers the key first.
            sessionStorage.removeItem(WAY_KEY);
          } catch (err) {
            sessionStorage.removeItem(KEY);
            fail(err.status === 401 ? notice(WRONG_KEY(), true) : errorNotice(err));
          }
        }),
    },
    field(tx("Admin key"), input, tx("Your administrator gives you the key. It is kept only in this browser tab.")),
    msg,
    h("button", { class: submitClass, type: "submit", text: submitLabel }),
  );
  return { form, input, hint: form.querySelector(".hint") };
}

/** "Other ways to sign in": a fold that starts closed. */
const otherWays = (...content) => h("details", { class: "fold other-ways" }, h("summary", { text: tx("Other ways to sign in") }), ...content);

/** The first empty field of a form on screen (the e-mail, or the password once the e-mail is there). */
const firstEmpty = (el) => [...el.querySelectorAll("input")].find((i) => !i.value && !i.readOnly && (i.checkVisibility?.() ?? i.offsetParent !== null)) ?? el.querySelector("input");

/**
 * The sign-in page: e-mail and password first where the organization allows them, single sign-on below,
 * the admin key folded under "Other ways to sign in" (it is for automation and emergencies). With no
 * other way set up, the key form is the page. On a new installation (no account has a password yet and
 * there is no single sign-on) the key comes first and the password form is folded.
 */
export function loginView(error) {
  signInBrand();
  // After Sign out, "Signed in." must not stay in the status line of the sign-in page.
  quietAnnouncements();
  const msg = h("div", {}, error ? notice(error, true) : null);
  const methods = h("div");
  const others = h("div");
  const { form, input, hint } = keyForm({ submitLabel: tx("Sign in with key"), submitClass: "btn block", onKey: () => (msg.replaceChildren(), signedIn()) });
  const load = (again = false) => {
    methods.replaceChildren(h("div", { class: "loading", role: "status" }, h("span", { class: "spinner" }), tx("Loading…")));
    others.replaceChildren();
    // Only a failed request says "could not be loaded": a mistake in showing the answer is not hidden behind it.
    const show = (o) => {
      const parts = [];
      if (o.password?.enabled) parts.push(passwordForm({ forgotPassword: o.password.forgotPassword }));
      if (o.sso?.enabled) parts.push(ssoForm(o.sso, { primary: !parts.length }));
      const ways = parts.flatMap((p, i) => (i ? [h("p", { class: "or", text: tx("or") }), p] : [p]));
      if (o.keyFirst || !parts.length) {
        form.querySelector('[type="submit"]').classList.add("primary");
        // The notice says where the key is; "your administrator gives it to you" would not be true here.
        if (hint) hint.hidden = !!o.keyFirst;
        methods.replaceChildren(...(o.keyFirst ? [notice(tx("No account has a password yet: sign in with the admin key. The installation guide says where to find it."))] : []), form);
        if (parts.length) others.replaceChildren(otherWays(...ways));
        input.focus();
        return;
      }
      methods.replaceChildren(...ways);
      others.replaceChildren(otherWays(form));
      firstEmpty(methods)?.focus();
    };
    fetch("/auth/methods")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(show, () => {
        // The page cannot tell which ways this server offers: say so, and keep the key where it usually is.
        const retry = h("button", { class: "btn primary block", type: "button", text: tx("Try again"), onclick: () => load(true) });
        methods.replaceChildren(notice(tx("The ways to sign in could not be loaded. Check the connection and try again."), true), retry);
        others.replaceChildren(otherWays(form));
        if (again) retry.focus();
      });
  };
  load();
  return signInCard(null, msg, methods, others);
}

/** Single sign-on: one button, and the organization id when several organizations use it. */
function ssoForm(o, { primary }) {
  const tenant = h("input", { placeholder: "ten_…", "aria-label": tx("Organization id") });
  return h(
    "form",
    {
      onsubmit: (e) => {
        e.preventDefault();
        location.href = `/auth/oidc/start${o.tenantRequired ? `?tenant=${encodeURIComponent(tenant.value.trim())}` : ""}`;
      },
    },
    o.tenantRequired ? field(tx("Organization id"), tenant, tx("Ask your administrator.")) : null,
    h("button", { class: `btn${primary ? " primary" : ""} block`, type: "submit", text: tx("Sign in with single sign-on") }),
  );
}

/**
 * The brand of the pages shown before signing in (the sign-in page, a set-password link and the steps after it):
 * the last one shown here, then the server's (it may have changed). `title` names the page in the tab.
 */
export function signInBrand(title = tx("Sign in")) {
  setBrand(cachedBrand("signin") ?? currentBrand(), "signin");
  pageTitle(title);
  readSignInBrand()
    .then((b) => {
      // Signed in meanwhile: the organization's own brand applies.
      if (b && !getKey()) setBrand(b, "signin");
    })
    .catch(() => {});
}

/** Leaves the console for the sign-in page: dialogs close, the key is forgotten. */
function toSignInPage(error) {
  // A refresh still waiting (a source that syncs, say) would draw a page over the sign-in card.
  cancelRefresh();
  sessionStorage.removeItem(KEY);
  sessionStorage.removeItem(WAY_KEY);
  me = null;
  for (const d of document.querySelectorAll("dialog[open]")) d.close();
  render(error);
}

export async function signOut() {
  if (!(await mayLeave())) return;
  const key = getKey();
  if (key?.startsWith("ga_cs_") || key?.startsWith("ea_cs_")) await api("POST", "/logout").catch(() => {}); // alias until 1.0.48
  toSignInPage();
}

// ------------------------------------------------------------------ session ended
// When the server refuses the key of a signed-in session (it expired or was revoked), the page and
// any open form stay as they are and a dialog asks to sign in again (the password, or a key): after that, Save works.
let asking = false;
onSessionEnd((key) => {
  // Not signed in yet: this is the sign-in itself, which shows its own message.
  if (!me) return false;
  // A late answer to a request sent with an older key (before "Sign in again"): the session in use is fine.
  if (key !== getKey()) return true;
  sessionStorage.removeItem(KEY);
  if (!asking) signInAgain();
  return true;
});

function signInAgain() {
  asking = true;
  const before = me;
  // Signed in with a password: the same person signs in again here, with the second factor if they have one.
  const withPassword = before.type === "user" && !!before.email && sessionStorage.getItem(WAY_KEY) === "password";
  const done = async () => {
    const next = await api("GET", "/me");
    // Another organization: what is on screen belongs to the previous one, so start afresh.
    if (next.tenantId && before.tenantId && next.tenantId !== before.tenantId) {
      for (const d of document.querySelectorAll("dialog[open]")) d.close();
      return signedIn();
    }
    me = next;
    setBrand(next.brand, "console");
    dlg.close();
    // The messages that asked to sign in again are answered now: they go, and so do error dialogs that only said that.
    for (const el of document.querySelectorAll("[data-session-ended]")) {
      const shown = el.closest("dialog.shown-error");
      if (shown) shown.close();
      else el.remove();
    }
    const open = document.querySelector("dialog[open]");
    // Nothing typed is waiting: show the page again with fresh data.
    if (!open && !hasUnsaved()) route();
    announce(open || hasUnsaved() ? tx("Signed in again. You can save now.") : tx("Signed in again."));
  };
  const body = h("div");
  // The steps after the password (a second factor, its setup) show in this dialog, not on the page.
  const flow = {
    show(title, ...content) {
      body.replaceChildren(h("h3", { tabindex: "-1", text: title }), ...content);
      body.firstChild.focus();
    },
    back: () => start(),
    backLabel: tx("Back"),
    done,
  };
  const start = () => {
    const { form, input } = keyForm({ submitLabel: tx("Sign in"), submitClass: withPassword ? "btn block" : "btn", onKey: done });
    const password = withPassword ? passwordForm({ forgotPassword: false, account: before, flow }) : null;
    body.replaceChildren(
      notice(withPassword ? tx("Your session ended. Sign in again to go on: what you typed is kept.") : tx("Your session ended or the key was revoked. Sign in again to go on: what you typed is kept."), true),
      password ?? form,
      // Spread, not null: replaceChildren() would print null as text.
      ...(password ? [otherWays(form)] : []),
      h("p", { class: "small muted", style: "margin-top:14px", text: tx("To sign in with single sign-on or as someone else, go to the sign-in page. Changes not saved yet are lost.") }),
      h("button", { class: "btn ghost", type: "button", text: tx("Go to the sign-in page"), onclick: () => toSignInPage(tx("Your session ended or the key was revoked: sign in again.")) }),
    );
    (password ? password.querySelector('input[autocomplete="current-password"]') : input).focus();
  };
  const dlg = modal(tx("Sign in again"), body);
  dlg.classList.add("narrow", "sign-in-again");
  dlg.addEventListener("close", () => (asking = false));
  start();
}
