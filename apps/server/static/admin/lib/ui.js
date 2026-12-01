// Shared building blocks: DOM helper, API client, dialogs, form fields, icons, theme and language pickers.
import { LANG, LANGS, setLang, tx } from "./i18n.js";
import { render } from "./nav.js";

export const KEY = "embed-assistant-admin-key";
export const app = document.getElementById("app");

// ------------------------------------------------------------------ helpers
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else if (k === "checked") el.checked = !!v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}
/** The children that are really there: leaves out null, undefined and false (append() would print them as text). */
export const present = (...kids) => kids.flat().filter((c) => c !== null && c !== undefined && c !== false);
/** A query parameter of the current view (`#/view?name=value`). */
export const hashParam = (name) => new URLSearchParams(location.hash.split("?")[1] ?? "").get(name);
export const fmtDate = (s) => (s ? new Date(s).toLocaleString(LANG) : "—");
export const getKey = () => sessionStorage.getItem(KEY);

class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message ?? `HTTP ${status}`);
    this.status = status;
    this.details = body?.error?.details;
  }
}

export async function api(method, path, body) {
  const form = body instanceof FormData;
  const res = await fetch(`/v1/admin${path}`, {
    method,
    headers: { authorization: `Bearer ${getKey()}`, ...(body !== undefined && !form ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
  });
  if (res.status === 401) {
    sessionStorage.removeItem(KEY);
    render();
    throw new ApiError(401, { error: { message: tx("Signed out") } });
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

export function errorText(err) {
  const d = err.details;
  if (Array.isArray(d)) return `${err.message}: ${d.map((x) => `${x.path || "body"} ${x.message}`).join("; ")}`;
  if (d && typeof d === "object") return `${err.message}: ${JSON.stringify(d)}`;
  return err.message;
}

export function notice(text, error = false) {
  return h("div", { class: `notice${error ? " error" : ""}`, role: error ? "alert" : "status", text });
}

export function modal(title, content, { wide = false } = {}) {
  const dlg = h("dialog", { "aria-label": title }, h("div", { class: "top" }, h("h2", { text: title }), h("button", { class: "btn", type: "button", onclick: () => dlg.close(), text: tx("Close") })), content);
  if (wide) dlg.style.width = "min(900px, calc(100vw - 32px))";
  dlg.addEventListener("close", () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  return dlg;
}

/** Ids that tie a dialog to its message (aria-describedby). */
let dialogMessages = 0;

/**
 * Asks before an action that cannot be undone, in the console's own dialog (the browser's confirm()
 * blocks the page and cannot be styled or translated). Resolves true only when the action button
 * is pressed; Cancel, Escape, Close and leaving the page resolve false. Cancel has the focus, so Enter does not act.
 */
export function confirmAction(message, actionLabel, { danger = true } = {}) {
  return new Promise((resolve) => {
    let ok = false;
    const cancel = h("button", { class: "btn", type: "button", text: tx("Cancel"), onclick: () => dlg.close() });
    const act = h("button", { class: `btn ${danger ? "danger-solid" : "primary"}`, type: "button", text: actionLabel, onclick: () => { ok = true; dlg.close(); } });
    const id = `dlg-msg-${++dialogMessages}`;
    const dlg = modal(tx("Please confirm"), h("div", { class: "confirm" }, h("p", { id, text: message }), h("div", { class: "row end" }, cancel, act)));
    // Screen readers read the message with the dialog's name when focus lands on Cancel.
    dlg.setAttribute("aria-describedby", id);
    dlg.classList.add("narrow");
    // Consent belongs to the page it was asked on: leaving that page (Back, a link) cancels.
    const leave = () => dlg.close();
    window.addEventListener("hashchange", leave);
    dlg.addEventListener("close", () => {
      window.removeEventListener("hashchange", leave);
      resolve(ok);
    });
    cancel.focus();
  });
}

/** Shows an error that has no form to appear in (a failed row action, a failed download). */
export function showError(text) {
  const id = `dlg-msg-${++dialogMessages}`;
  const dlg = modal(tx("Something went wrong"), h("div", {}, h("p", { id, class: "notice error pre", text }), h("div", { class: "row end" }, h("button", { class: "btn", type: "button", text: tx("Close"), onclick: () => dlg.close() }))));
  dlg.setAttribute("aria-describedby", id);
  dlg.classList.add("narrow");
}

export function field(label, input, hint) {
  return h("label", {}, label, input, hint ? h("span", { class: "hint", text: hint }) : null);
}
export const lines = (v) => v.split("\n").map((s) => s.trim()).filter(Boolean);
export const csv = (v) => v.split(",").map((s) => s.trim()).filter(Boolean);

export function copyButton(text) {
  const b = h("button", { class: "btn", type: "button", text: tx("Copy") });
  b.onclick = async () => {
    await navigator.clipboard.writeText(text);
    b.textContent = tx("Copied");
    setTimeout(() => (b.textContent = tx("Copy")), 1200);
  };
  return b;
}

// Line icons (24×24, drawn with the current text color).
const ICONS = {
  overview: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  inbox: "M3 13h5l1.5 3h5l1.5-3h5M5.5 5h13L21 13v6H3v-6z",
  conversations: "M4 5h16v11H9.5L5 20v-4H4z",
  insights: "M5 20V11M12 20V4M19 20v-6",
  assistants: "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z",
  knowledge: "M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5zM5 19.5A1.5 1.5 0 0 0 6.5 21H19v-3",
  actions: "M13 2L4.5 13.5H11L10 22l8.5-11.5H12z",
  playbooks: "M10 6h10M10 12h10M10 18h10M3.5 6l1.5 1.5L7.5 5M3.5 12l1.5 1.5 2.5-2.5M3.5 18l1.5 1.5 2.5-2.5",
  models: "M7 7h10v10H7zM10 10h4v4h-4zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4",
  mcp: "M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4",
  widgets: "M3 5h18v14H3zM3 9h18M10 13l-2 2 2 2M14 13l2 2-2 2",
  evals: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8.5 12.5l2.5 2.5 4.5-5",
  webhooks: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
  team: "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2.5 21a6.5 6.5 0 0 1 13 0M16 3.3a4 4 0 0 1 0 7.4M18 14.2a6.5 6.5 0 0 1 3.5 6.8",
  audit: "M3 12a9 9 0 1 0 2.6-6.4L3 8M3 3v5h5M12 7.5V12l3 2",
  settings: "M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4",
  menu: "M4 6h16M4 12h16M4 18h16",
  close: "M6 6l12 12M18 6L6 18",
  external: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
  signout: "M15 4h4v16h-4M10 8l-4 4 4 4M6 12h11",
  logo: "M5 5h14v10H10l-5 4z",
  chevron: "M7 14l5-5 5 5",
};
export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", ICONS[name] ?? "");
  svg.append(path);
  return svg;
}
export function brand(subtitle) {
  return h("div", { class: "brand" }, h("span", { class: "mark" }, icon("logo")), h("span", {}, "embed-assistant", subtitle ? h("small", { text: subtitle }) : null));
}

// Light, dark, or the system's choice; theme.js applies the saved one before the page paints.
const THEME_KEY = "embed-assistant-admin-theme";
export const THEMES = () => ({ auto: tx("Follow the system"), light: tx("Light"), dark: tx("Dark") });
export function themeSelect() {
  let saved = "auto";
  try { saved = localStorage.getItem(THEME_KEY) || "auto"; } catch {}
  return h(
    "select",
    {
      "aria-label": tx("Theme"),
      onchange: (e) => {
        const v = e.target.value;
        try { v === "auto" ? localStorage.removeItem(THEME_KEY) : localStorage.setItem(THEME_KEY, v); } catch {}
        if (v === "auto") delete document.documentElement.dataset.theme;
        else document.documentElement.dataset.theme = v;
      },
    },
    Object.entries(THEMES()).map(([v, name]) => h("option", { value: v, text: name, selected: v === saved })),
  );
}

export function langSelect() {
  return h("select", { "aria-label": tx("Language"), onchange: (e) => setLang(e.target.value) },
    Object.entries(LANGS).map(([v, name]) => h("option", { value: v, text: name, selected: v === LANG })));
}
