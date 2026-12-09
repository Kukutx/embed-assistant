// m-ai-a admin console: the shell (menu, header, account menu) and the router.
// Plain ES modules, no build step; talks only to /v1/admin/*. Pages live in views/, shared code in lib/.
import { allowed, finishSso, loginView, me, signedIn, signOut } from "./lib/auth.js";
import { setPasswordView } from "./lib/signin.js";
import { pageTitle } from "./lib/brand.js";
import { tx } from "./lib/i18n.js";
import { cancelRefresh, registerShell } from "./lib/nav.js";
import { GROUPS, VIEWS } from "./lib/pages.js";
import { KEY, app, brand, errorText, field, getKey, h, icon, inSavedForm, langSelect, markUnsaved, mayLeave, notice, roleName, skipLink, supportLine, themeSelect } from "./lib/ui.js";
import { stopWaiting, watchWaiting } from "./lib/waiting.js";

// ------------------------------------------------------------------ shell + router
let routeSeq = 0;
let shownView = null;

function groupOf(name) {
  return GROUPS().find(([, ids]) => ids.includes(name))?.[0] ?? null;
}

/**
 * Shows the view named in the URL. The page on screen stays until the new one has its content, so the
 * layout never collapses to an empty page while data loads; a slow new view shows its header and a
 * loading line after a moment. A refresh of the same view replaces it in place, keeping the scroll position.
 */
async function route() {
  cancelRefresh();
  // Signed out (a late refresh, say): the sign-in page stays as it is.
  if (!me) return;
  const seq = ++routeSeq;
  const name = (location.hash.replace(/^#\//, "") || "overview").split(/[/?]/)[0];
  const view = VIEWS[name] && allowed(VIEWS[name].perm) ? VIEWS[name] : Object.values(VIEWS).find((v) => allowed(v.perm));
  document.querySelectorAll(".nav [data-view]").forEach((b) => {
    b.setAttribute("aria-current", b.dataset.view === name ? "page" : "false");
    if (b.dataset.view === name) b.scrollIntoView?.({ block: "nearest" });
  });
  const main = document.querySelector("main:not(.login)");
  // Picking a page in the drawer closes it and moves focus to the page that opens.
  closeNav(main);
  if (!main || !view) return;
  pageTitle(view.title);
  const changed = shownView !== name;
  shownView = name;
  const group = groupOf(name);
  const content = h("div", { class: "content" });
  const page = h(
    "section",
    { class: "page pending", "aria-busy": "true", "aria-labelledby": "page-title", "data-route": location.hash },
    h("div", { class: "page-head" }, h("div", {}, group ? h("div", { class: "eyebrow", text: group }) : null, h("h1", { id: "page-title", text: view.title }))),
    content,
  );
  main.append(page);
  let shown = false;
  const show = () => {
    if (shown || seq !== routeSeq) return;
    shown = true;
    const old = [...main.children].filter((child) => child !== page);
    page.classList.remove("pending");
    // Only from a page of the very same route (the same conversation, say), and after the new page
    // is visible, so it can take the focus.
    const same = old.filter((child) => child.dataset.route === page.dataset.route);
    keepDrafts(same, page);
    keepFocus(same, page);
    for (const child of old) child.remove();
    if (changed) window.scrollTo(0, 0);
  };
  const loading = h("div", { class: "loading", role: "status" }, h("span", { class: "spinner" }), tx("Loading…"));
  const slow = changed
    ? setTimeout(() => {
        if (seq !== routeSeq) return;
        content.before(loading);
        show();
      }, 200)
    : null;
  try {
    await view.render(content);
  } catch (err) {
    if (err.status === 401 && !changed) {
      // The session ended during a refresh: keep the page on screen (and what was typed in it).
      clearTimeout(slow);
      page.remove();
      return;
    }
    content.replaceChildren(notice(errorText(err), true));
  }
  clearTimeout(slow);
  loading.remove();
  page.removeAttribute("aria-busy");
  if (seq === routeSeq) show();
  else if (!shown) page.remove();
}

// A refresh of the same page (a poll, a reload after an action) must not drop what someone typed or where they were.
// A control on the new page is the same one when it has the same kind, name and text, in the row of the same name
// (the n-th of its like, when there are several). A toggle names itself with data-focus-key, whatever it says now
// (Enable and Disable of one person).
const rowName = (x) => x.closest("tr")?.cells[0]?.textContent ?? "";
const identity = (x) =>
  [x.tagName, x.type, x.name, x.getAttribute("aria-label"), x.placeholder, x.dataset.focusKey ?? (x.matches("input, textarea, select") ? "" : x.textContent), rowName(x)].join("\n");
function counterpart(el, old, page) {
  const alike = (root) => [...root.querySelectorAll(el.tagName)].filter((x) => identity(x) === identity(el));
  return alike(page)[alike(old).indexOf(el)];
}
/** Moves the focus to `x`; false when it cannot take it (switched off, hidden, gone). */
const take = (x) => {
  x?.focus({ preventScroll: true });
  return Boolean(x) && document.activeElement === x;
};

// Text typed in a text area or text box (the search of Knowledge, which redraws itself while a source syncs) goes
// to the same field on the new page when that one is empty, with the focus and cursor if it had them. Not text that
// cannot be a draft: a read-only field, or a guarded form with nothing unsaved (saved, or as drawn), whose new page
// shows what the server has now (an invitation sent, the default look restored, single sign-on removed). A draft put
// back leaves its form unsaved, so leaving still asks and the next redraw keeps it too.
const TYPED = "textarea, input:not([type]), input[type=text], input[type=search], input[type=url], input[type=email], input[type=tel]";
const isDraft = (field) => field.value && !field.readOnly && !field.disabled && !inSavedForm(field);
function keepDrafts(oldPages, page) {
  for (const old of oldPages) {
    for (const field of old.querySelectorAll(TYPED)) {
      const next = isDraft(field) ? counterpart(field, old, page) : null;
      if (!next || next.value) continue;
      next.value = field.value;
      markUnsaved(next);
      if (document.activeElement !== field) continue;
      next.focus({ preventScroll: true });
      // An e-mail box has no cursor position.
      if (field.selectionStart !== null) next.setSelectionRange(field.selectionStart, field.selectionEnd);
    }
  }
}

// Nor the keyboard focus: a dialog that refreshes its page when it closes (Quick setup, Answers) gives it back to the
// button that opened it, which would then go with the old page. The same control on the new page takes it (a toggle:
// the one with its data-focus-key); when that one is gone or switched off (Sync while the sync runs, a row deleted),
// the nearest one of the same row, else the page's title.
const FOCUSABLE = "a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex='-1'])";
function keepFocus(oldPages, page) {
  const el = document.activeElement;
  const old = oldPages.find((p) => p !== el && p.contains(el));
  if (!old || take(counterpart(el, old, page))) return;
  const row = el.closest("tr");
  const rows = (root) => [...root.querySelectorAll("tr")].filter((r) => rowName(r) === rowName(el));
  const next = row && rows(page)[rows(old).indexOf(row)];
  if (next) {
    // In the same cell (other cells may gain or lose controls, such as a status's details): a control the cell did not
    // have, which took its place (Enable for Disable, while the button before it may have gone), then the same place,
    // one before, one after, two before…; then the rest of the row.
    const cell = el.closest("td, th");
    const before = [...cell.querySelectorAll(FOCUSABLE)];
    const known = new Set(before.map(identity));
    const at = before.indexOf(el);
    const nearest = [...(next.cells[cell.cellIndex]?.querySelectorAll(FOCUSABLE) ?? [])]
      .map((c, i) => [(known.has(identity(c)) ? 1e3 : 0) + Math.abs(i - at) * 2 - (i < at ? 1 : 0), c])
      .sort((a, b) => a[0] - b[0])
      .map(([, c]) => c);
    if (nearest.some(take) || [...next.querySelectorAll(FOCUSABLE)].some(take)) return;
  }
  const title = page.querySelector("#page-title");
  title.tabIndex = -1;
  take(title);
}

function render(error) {
  if (!getKey()) {
    stopWaiting();
    app.replaceChildren(loginView(error));
    return;
  }
  if (!me) {
    signedIn().catch((err) => {
      sessionStorage.removeItem(KEY);
      render(errorText(err));
    });
    return;
  }
  shownView = null;
  const item = (id) => h("button", { class: "nav-item", type: "button", "data-view": id, onclick: () => {
    // Picking the page already open fires no hashchange, so close the drawer here.
    if (location.hash === `#/${id}`) closeNav(document.querySelector("main"));
    else location.hash = `#/${id}`;
  } }, icon(id), h("span", { text: VIEWS[id].title }));
  const groups = GROUPS()
    .map(([label, ids]) => [label, ids.filter((id) => VIEWS[id] && allowed(VIEWS[id].perm))])
    .filter(([, ids]) => ids.length)
    .map(([label, ids]) => h("div", { class: "nav-group", role: "group", "aria-label": label ?? undefined }, label ? h("div", { class: "nav-label", "aria-hidden": "true", text: label }) : null, ids.map(item)));
  // A key shows its name, a key icon and "Admin key · Owner", so it does not read like a person.
  const isKey = me.type === "api_key";
  const who = isKey ? (me.name ?? "—") : (me.email ?? me.name ?? "—");
  const role = isKey ? `${tx("Admin key")} · ${roleName(me.role)}` : roleName(me.role);
  const openNav = () => {
    document.body.classList.add("nav-open");
    document.querySelector(".mobilebar .btn")?.setAttribute("aria-expanded", "true");
    document.querySelector(".nav [aria-current=page]")?.focus();
  };
  app.replaceChildren(
    skipLink("main"),
    h(
      "div",
      { class: "layout" },
      h(
        "aside",
        { class: "side", "aria-label": tx("Menu") },
        brand(tx("Admin console")),
        h("nav", { class: "nav" }, groups),
        h(
          "details",
          { class: "account" },
          h(
            "summary",
            { class: "who", title: isKey ? `${who} · ${role}` : who },
            isKey ? h("span", { class: "avatar" }, icon("key")) : h("span", { class: "avatar", text: who.trim().charAt(0) || "?" }),
            h("span", { class: "who-text" }, h("span", { class: "name", text: who }), h("span", { class: "role", text: role })),
            icon("chevron"),
          ),
          h(
            "div",
            { class: "account-menu" },
            field(tx("Language"), langSelect()),
            field(tx("Theme"), themeSelect()),
            me.type === "user"
              ? h("button", { class: "btn ghost", type: "button", onclick: () => (document.querySelector("details.account")?.removeAttribute("open"), (location.hash = "#/account")) }, icon("account"), tx("My account"))
              : null,
            h("a", { class: "btn ghost", href: "/openapi.json", target: "_blank", rel: "noopener" }, icon("external"), tx("API reference (OpenAPI)")),
            h("button", { class: "btn ghost", type: "button", onclick: signOut }, icon("signout"), tx("Sign out")),
            supportLine(),
            serverVersion(),
          ),
        ),
      ),
      h("div", { class: "backdrop", onclick: () => closeNav(document.querySelector(".mobilebar .btn")) }),
      h(
        "div",
        { style: "min-width:0" },
        h("div", { class: "mobilebar" }, h("button", { class: "btn ghost", type: "button", "aria-label": tx("Menu"), "aria-expanded": "false", onclick: openNav }, icon("menu")), brand()),
        h("main", { id: "main", tabindex: "-1" }),
      ),
    ),
  );
  watchWaiting();
  route();
}

let version = null;
/** The server version, for support requests; read once from the public readiness check. */
function serverVersion() {
  const line = h("div", { class: "small muted", style: "padding:0 8px" });
  version ??= fetch("/readyz")
    .then((r) => r.json())
    .then((j) => j.version ?? null)
    .catch(() => null);
  version.then((v) => v && line.replaceChildren(tx("Server version {0}", v)));
  return line;
}

// Closes the menu drawer if it is open and moves focus to `focusTo`, so keyboard users are not left
// inside a hidden drawer.
function closeNav(focusTo) {
  if (!document.body.classList.contains("nav-open")) return;
  document.body.classList.remove("nav-open");
  document.querySelector(".mobilebar .btn")?.setAttribute("aria-expanded", "false");
  focusTo?.focus({ preventScroll: true });
}

// Escape or a click elsewhere closes the menu drawer and the account menu.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  closeNav(document.querySelector(".mobilebar .btn"));
  document.querySelector("details.account[open]")?.removeAttribute("open");
});
document.addEventListener("click", (e) => {
  const open = document.querySelector("details.account[open]");
  if (open && !open.contains(e.target)) open.removeAttribute("open");
});
registerShell({ route, render });
// Leaving a page (the menu, Back) with unsaved changes asks first; staying puts the address back.
let leaving = null;
window.addEventListener("hashchange", async (e) => {
  // A set-password link opened in a tab that already shows the console (signed in or not).
  if (location.hash.startsWith("#/set-password?")) {
    if (await mayLeave()) void setPasswordView();
    else history.pushState(null, "", e.oldURL);
    return;
  }
  if (!getKey() || !me) return;
  // Another change (Back, Forward) while the question is open: that answer decides.
  if (leaving) return;
  leaving = mayLeave();
  const ok = await leaving.finally(() => (leaving = null));
  if (!ok) {
    history.pushState(null, "", e.oldURL);
    return;
  }
  // Dialogs kept open for the question belong to the page being left.
  for (const d of document.querySelectorAll("dialog[open]")) d.close();
  route();
});
if (location.hash.startsWith("#/login")) finishSso().then((error) => error !== undefined && render(error || undefined), (err) => render(errorText(err)));
// A set-password link opens its own page, signed in or not (it is for one person's account).
else if (location.hash.startsWith("#/set-password")) void setPasswordView();
else render();

