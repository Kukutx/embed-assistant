// Who is signed in, what they may open, and the sign-in page (password, single sign-on or admin key).
import { cachedBrand, currentBrand, pageTitle } from "./brand.js";
import { tx } from "./i18n.js";
import { render, route } from "./nav.js";
import { VIEWS } from "./pages.js";
import { passwordForm } from "./signin.js";
import { KEY, announce, api, brand, busySubmit, errorNotice, field, getKey, h, hasUnsaved, langSelect, mayLeave, modal, notice, onSessionEnd, setBrand, supportLine } from "./ui.js";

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
  await signedIn();
  return undefined;
}

const WRONG_KEY = () => tx("This key is wrong or has been revoked. Check it, or ask your administrator for a new one.");

/** The admin key field and its checks, shared by the sign-in page and "Sign in again". */
function keyForm({ submitLabel, onKey, submitClass = "btn" }) {
  const input = h("input", { type: "password", placeholder: "ea_admin_…", autocomplete: "off", "aria-label": tx("Admin key") });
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
  return { form, input };
}

/**
 * The sign-in page: e-mail and password first where the organization allows them, single sign-on below,
 * the admin key folded under "Other ways to sign in" (it is for automation and emergencies). With no
 * other way set up, the key form is the page.
 */
export function loginView(error) {
  signInBrand();
  const msg = h("div", {}, error ? notice(error, true) : null);
  const methods = h("div");
  const keys = h("div", { class: "loading", role: "status" }, h("span", { class: "spinner" }), tx("Loading…"));
  const { form } = keyForm({ submitLabel: tx("Sign in with key"), submitClass: "btn block", onKey: () => (msg.replaceChildren(), signedIn()) });
  fetch("/auth/methods")
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((o) => {
      const parts = [];
      if (o.password?.enabled) parts.push(passwordForm({ forgotPassword: o.password.forgotPassword }));
      if (o.sso?.enabled) parts.push(ssoForm(o.sso, { primary: !parts.length }));
      methods.replaceChildren(...parts.flatMap((p, i) => (i ? [h("p", { class: "or", text: tx("or") }), p] : [p])));
      keys.replaceWith(parts.length ? h("details", { class: "fold other-ways" }, h("summary", { text: tx("Other ways to sign in") }), form) : form);
      methods.querySelector("input")?.focus();
    })
    .catch(() => keys.replaceWith(form));
  return h(
    "div",
    { class: "login" },
    h("div", { class: "card" }, brand(tx("Admin console")), msg, methods, keys),
    h("div", { class: "login-lang" }, supportLine(), langSelect()),
  );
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

/** The sign-in page's brand: the last one shown here, then the server's (it may have changed). */
function signInBrand() {
  setBrand(cachedBrand("signin") ?? currentBrand(), "signin");
  pageTitle(tx("Sign in"));
  fetch("/auth/brand", { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : null))
    .then((b) => {
      // Signed in meanwhile: the organization's own brand applies.
      if (b && !getKey()) setBrand(b, "signin");
    })
    .catch(() => {});
}

/** Leaves the console for the sign-in page: dialogs close, the key is forgotten. */
function toSignInPage(error) {
  sessionStorage.removeItem(KEY);
  me = null;
  for (const d of document.querySelectorAll("dialog[open]")) d.close();
  render(error);
}

export async function signOut() {
  if (!(await mayLeave())) return;
  const key = getKey();
  if (key?.startsWith("ea_cs_")) await api("POST", "/logout").catch(() => {});
  toSignInPage();
}

// ------------------------------------------------------------------ session ended
// When the server refuses the key of a signed-in session (it expired or was revoked), the page and
// any open form stay as they are and a dialog asks for a key: after signing in again, Save works.
let asking = false;
onSessionEnd(() => {
  // Not signed in yet: this is the sign-in itself, which shows its own message.
  if (!me) return false;
  sessionStorage.removeItem(KEY);
  if (!asking) signInAgain();
  return true;
});

function signInAgain() {
  asking = true;
  const before = me;
  const { form, input } = keyForm({
    submitLabel: tx("Sign in"),
    onKey: async () => {
      const next = await api("GET", "/me");
      // Another organization: what is on screen belongs to the previous one, so start afresh.
      if (next.tenantId && before.tenantId && next.tenantId !== before.tenantId) {
        for (const d of document.querySelectorAll("dialog[open]")) d.close();
        return signedIn();
      }
      me = next;
      setBrand(next.brand, "console");
      dlg.close();
      const open = document.querySelector("dialog[open]");
      // Nothing typed is waiting: show the page again with fresh data.
      if (!open && !hasUnsaved()) route();
      announce(open || hasUnsaved() ? tx("Signed in again. You can save now.") : tx("Signed in again."));
    },
  });
  const dlg = modal(
    tx("Sign in again"),
    h(
      "div",
      {},
      notice(tx("Your session ended or the key was revoked. Sign in again to go on: what you typed is kept."), true),
      form,
      h("p", { class: "small muted", style: "margin-top:14px", text: tx("To sign in with single sign-on, a password or as someone else, go to the sign-in page. Changes not saved yet are lost.") }),
      h("button", { class: "btn ghost", type: "button", text: tx("Go to the sign-in page"), onclick: () => toSignInPage(tx("Your session ended or the key was revoked: sign in again.")) }),
    ),
  );
  dlg.classList.add("narrow");
  dlg.addEventListener("close", () => (asking = false));
  input.focus();
}
