// Who is signed in, what they may open, and the sign-in page (admin key or single sign-on).
import { tx } from "./i18n.js";
import { render } from "./nav.js";
import { VIEWS } from "./pages.js";
import { KEY, api, brand, errorText, field, getKey, h, langSelect, notice } from "./ui.js";

export let me = null;
export const allowed = (perm) => !perm || (me?.permissions ?? []).includes(perm);

export async function signedIn() {
  me = await api("GET", "/me");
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

export function loginView(error) {
  const input = h("input", { type: "password", placeholder: "ea_admin_…", autocomplete: "off", "aria-label": tx("Admin key") });
  const msg = h("div", {}, error ? notice(error, true) : null);
  const sso = h("div");
  fetch("/auth/sso")
    .then((r) => r.json())
    .then((o) => {
      if (!o.enabled) return;
      const tenant = h("input", { placeholder: "ten_…", "aria-label": tx("Organization id") });
      sso.replaceChildren(
        h(
          "form",
          {
            onsubmit: (e) => {
              e.preventDefault();
              location.href = `/auth/oidc/start${o.tenantRequired ? `?tenant=${encodeURIComponent(tenant.value.trim())}` : ""}`;
            },
          },
          o.tenantRequired ? field(tx("Organization id"), tenant, tx("Ask your administrator.")) : null,
          h("button", { class: "btn primary", type: "submit", text: tx("Sign in with single sign-on") }),
        ),
        h("p", { class: "muted small", style: "text-align:center;margin:14px 0 4px", text: tx("or with an admin API key") }),
      );
    })
    .catch(() => {});
  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        sessionStorage.setItem(KEY, input.value.trim());
        try {
          await signedIn();
        } catch (err) {
          // A refused key has already redrawn the sign-in page (see api()), so show the error on the new one.
          sessionStorage.removeItem(KEY);
          render(err.status === 401 ? tx("Sign-in failed") : errorText(err));
        }
      },
    },
    field(tx("Admin key"), input, tx("Printed by `pnpm seed`. Kept only in this browser tab.")),
    h("button", { class: "btn", type: "submit", text: tx("Sign in with key") }),
  );
  return h("div", { class: "login" }, h("div", { class: "card" }, brand(tx("Admin console")), msg, sso, form), h("div", { class: "login-lang" }, langSelect()));
}

export async function signOut() {
  const key = getKey();
  if (key?.startsWith("ea_cs_")) await api("POST", "/logout").catch(() => {});
  sessionStorage.removeItem(KEY);
  me = null;
  render();
}
