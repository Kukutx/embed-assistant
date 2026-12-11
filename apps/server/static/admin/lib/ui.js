// Shared building blocks: DOM helper, numbers, API client and its errors, dialogs, unsaved-changes guard,
// form fields, icons, theme and language pickers.
import { LANG, LANGS, setLang, tx } from "./i18n.js";
import { contactHref, currentBrand, PRODUCT_NAME, useBrand } from "./brand.js";

export const KEY = "m-ai-a-admin-key";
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
/** The page open now (`#/view/…?…`), as the shell names it. */
export const currentPage = () => (location.hash.replace(/^#\//, "") || "overview").split(/[/?]/)[0];
/** A date and time to the minute (seconds only add noise in lists and messages). */
export const fmtDate = (s) => (s ? new Date(s).toLocaleString(LANG, { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
/** The browser's IANA time zone for the server's day counts (`tz`); UTC when it has none or gives an offset. */
export const viewerZone = () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return zone && /^[A-Za-z]/.test(zone) ? zone : "UTC";
};
export const getKey = () => sessionStorage.getItem(KEY);

/** The server's markers for masked personal data, by type, in the console's language. */
const MASKED = () => ({
  email: tx("[e-mail hidden]"),
  "tax id": tx("[tax ID hidden]"),
  iban: tx("[IBAN hidden]"),
  vat: tx("[VAT number hidden]"),
  card: tx("[card number hidden]"),
  phone: tx("[phone number hidden]"),
});
/** A stored text with its masked-data markers ("[email]", "[tax id]"…) in words. */
export function maskedText(text) {
  const words = MASKED();
  return String(text ?? "").replace(/\[(email|tax id|iban|vat|card|phone)\]/g, (_, kind) => words[kind]);
}

// ------------------------------------------------------------------ numbers
/** A number in the console's language (1,234 / 1.234). */
export const fmtNumber = (n) => Number(n ?? 0).toLocaleString(LANG);
const unit = (u, n, digits = 1) => new Intl.NumberFormat(LANG, { style: "unit", unit: u, unitDisplay: "short", maximumFractionDigits: digits }).format(n);
/** A duration: milliseconds under a second, seconds above, with the unit in the console's language. */
export const fmtDuration = (ms) => (Math.abs(ms) < 1000 ? unit("millisecond", Math.round(ms), 0) : unit("second", ms / 1000));
/** Time that has passed, rounded down: "12 min", "3 h 5 min", "2 days" (at least 1 minute). */
export function fmtElapsed(ms) {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return unit("minute", minutes, 0);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return [unit("hour", hours, 0), minutes % 60 ? unit("minute", minutes % 60, 0) : ""].filter(Boolean).join(" ");
  return unit("day", Math.floor(hours / 24), 0);
}
/** A size in bytes, in the largest unit that keeps it at 1 or more (B, kB, MB…). */
export function fmtBytes(n) {
  const units = ["kilobyte", "megabyte", "gigabyte", "terabyte"];
  let v = Number(n) || 0;
  if (v < 1024) return `${fmtNumber(v)} B`;
  let i = -1;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return unit(units[i], v);
}

/** The largest daily token budget the server can store (a 32-bit integer). */
export const MAX_TOKEN_BUDGET = 2147483647;

/** An access tag in words: public and users have a meaning of their own; other tags are the organization's groups. */
export const accessLabel = (tag) => ({ public: tx("public (everyone)"), users: tx("users (anyone signed in)") })[tag] ?? tag;
/**
 * A text with addresses (web addresses, sites, e-mails) in a table, with a break point after each run of their punctuation
 * (`://` as one, `/`, `.`, `?`, `&`, `=`, `-`, `,`), which only a narrow card uses (admin.css .addr).
 */
export const address = (text) =>
  h("span", { class: "addr" }, String(text).split(/(?<=[/.?&=,-])(?=[^\s/.?&=,:-])/).flatMap((part, i) => (i ? [h("wbr"), part] : [part])));

// ------------------------------------------------------------------ screen readers
const HIDDEN_STYLE = "position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap";
/** Text only screen readers read, such as the name of a column of buttons. */
export const srOnly = (text) => h("span", { style: HIDDEN_STYLE, text });
/** A table's header row; an empty label is the column of a row's buttons, named for screen readers. */
export const headRow = (...labels) =>
  h("thead", {}, h("tr", {}, labels.flat().map((t) => (t ? h("th", { scope: "col", text: t }) : h("th", { scope: "col" }, srOnly(tx("Row actions")))))));

let live = null;
let liveTimer;
/**
 * Says a short text to screen readers without moving the focus ("Saved", "3 results"). The region
 * sits in the open dialog when there is one: a modal dialog hides the page behind it from them.
 */
export function announce(text) {
  const host = [...document.querySelectorAll("dialog[open]")].at(-1) ?? document.body;
  live ??= h("div", { role: "status", "aria-live": "polite", "aria-atomic": "true", style: HIDDEN_STYLE });
  if (live.parentNode !== host) host.append(live);
  // Emptied first, so the same text said twice is read twice.
  live.textContent = "";
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => (live.textContent = text), 100);
}

/** Empties the status line (and drops a message still on its way): a new screen does not keep the last one's. */
export function quietAnnouncements() {
  clearTimeout(liveTimer);
  if (live) live.textContent = "";
}

/**
 * A link, shown only when it has the keyboard focus, that jumps over the menu to the element with this id. Its address
 * names that element, so assistive technology treats it as a skip link (axe `region`); the hash router never sees it.
 */
export function skipLink(id) {
  const shown = "position:fixed;top:8px;left:8px;z-index:1000;padding:8px 14px;background:var(--panel);color:var(--fg);border:2px solid var(--accent-ink);border-radius:8px";
  return h("a", {
    href: `#${id}`,
    style: HIDDEN_STYLE,
    text: tx("Skip to main content"),
    onfocus: (e) => (e.target.style.cssText = shown),
    onblur: (e) => (e.target.style.cssText = HIDDEN_STYLE),
    onclick: (e) => {
      e.preventDefault();
      document.getElementById(id)?.focus();
    },
  });
}

// ------------------------------------------------------------------ API
export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message ?? `HTTP ${status}`);
    this.status = status;
    this.code = body?.error?.code;
    this.details = body?.error?.details;
    this.requestId = body?.error?.requestId;
  }
}

let sessionEnded = () => false;
/**
 * What happens when the server no longer accepts the key of a signed-in session (401); auth.js sets
 * it. It returns true when it took over: the page stays as it is, so nothing typed is lost.
 */
export const onSessionEnd = (handler) => (sessionEnded = handler);

export async function api(method, path, body) {
  const form = body instanceof FormData;
  const key = getKey();
  const res = await fetch(`/v1/admin${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body !== undefined && !form ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
  }).catch(() => {
    // No answer at all: the network or the server is down.
    throw new ApiError(0, { error: { code: "unreachable", message: "network error" } });
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401 && sessionEnded(key)) throw new ApiError(401, { error: { code: "session_ended", message: data?.error?.message ?? "session ended" } });
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

/** Downloads a file the API makes (an export) under the server's file name; errors are thrown as by api(). */
export async function downloadFile(path, fallbackName) {
  const key = getKey();
  const res = await fetch(`/v1/admin${path}`, { headers: { authorization: `Bearer ${key}` } }).catch(() => {
    throw new ApiError(0, { error: { code: "unreachable", message: "network error" } });
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    if (res.status === 401 && sessionEnded(key)) throw new ApiError(401, { error: { code: "session_ended", message: data?.error?.message ?? "session ended" } });
    throw new ApiError(res.status, data);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = h("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ------------------------------------------------------------------ errors
export const roleName = (role) => ({ owner: tx("Owner"), admin: tx("Admin"), editor: tx("Editor"), analyst: tx("Analyst"), agent: tx("Agent"), viewer: tx("Viewer") })[role] ?? role;

/** Plain texts for the API's error codes (stable), in the console's language. */
const ERROR_TEXTS = () => ({
  bad_request: tx("Some values are not valid."),
  unauthorized: tx("Your session ended or the key was revoked: sign in again."),
  session_ended: tx("Your session ended or the key was revoked: sign in again, then try again."),
  invalid_key: tx("This key is wrong or has been revoked. Check it, or ask your administrator for a new one."),
  forbidden: tx("Your role does not allow this. Ask an administrator."),
  not_found: tx("Not found: it may have been deleted in the meantime. Reload the page."),
  conflict: tx("This clashes with something that already exists or is in progress."),
  rate_limited: tx("Too many requests. Wait a moment and try again."),
  busy: tx("The server is busy. Try again in a moment."),
  budget_exceeded: tx("The daily token budget is used up."),
  model_unavailable: tx("No AI model can answer right now. Try again in a moment, or check AI models."),
  internal_error: tx("Something went wrong on the server. Try again; if it keeps happening, tell whoever runs the server."),
  unreachable: tx("The server cannot be reached. Check the connection and try again."),
  timeout: tx("The server did not answer in time. Try again."),
  file_empty: tx("The file is empty."),
  file_unreadable: tx("The file could not be read: it may be damaged or protected by a password, or have no text in it."),
  file_type: tx("This kind of file is not accepted, or its content does not match its name."),
  file_too_large: tx("The file is too large."),
  storage_full: tx("The storage for files is full. Ask whoever manages the server to raise the limit."),
  files_unavailable: tx("Files cannot be added here."),
});
/** Why something clashed (409 `details.reason`). */
const CONFLICTS = () => ({
  user_exists: tx("A person with this e-mail address is already in the team."),
  last_owner: tx("The team needs at least one Owner who is not disabled: make someone else an Owner first."),
  no_password: tx("This person has no password yet: send them an invitation link."),
  has_password: tx("This person already has a password: send them a link to set a new one."),
  passwords_off: tx("This organization does not allow passwords: people sign in with single sign-on."),
  user_disabled: tx("This person is disabled: enable them first."),
  password_changed: tx("Your password was changed meanwhile (in another tab, or with a link): sign in again with the new one."),
  no_session: tx("Your session has ended: sign in again, then add the passkey."),
  email_shared: tx("This e-mail also signs in to another organization on this server: its held attempts end on their own."),
  sso_required: tx("Set up and enable single sign-on first: otherwise people could sign in only with admin keys."),
  sso_owner_required: tx("An Owner must sign in with single sign-on first: otherwise no Owner could sign in."),
  last_sso_owner: tx("While passwords are off, at least one Owner must be able to sign in with single sign-on: turn passwords on first."),
  name_taken: tx("This name is already in use: choose another one."),
  already_handled: tx("Someone else has already handled this. Reload the page to see the current state."),
  not_open: tx("This item is not open any more: it changed meanwhile. Close this window to see the list as it is now."),
  changed: tx("This item changed while you were reading it. Close this window to see the list as it is now."),
  already_running: tx("This is already running or waiting to run. Try again once it has finished."),
});
/** Actions only an Owner may take (403 `owner_only`, by `details.action`); without one, the admin keys of 1.0.42. */
const OWNER_ONLY = () => ({
  "settings.retention": tx("Only an Owner can change how long conversations are kept."),
  "assistants.delete": tx("Only an Owner can delete an assistant."),
  "widgets.delete": tx("Only an Owner can delete a widget."),
  "keys.admin": tx("Only an Owner can manage keys with full admin access."),
  "sso.issuer": tx("Only an Owner can change or remove the single sign-on provider."),
  "sso.disable": tx("Only an Owner can switch single sign-on off."),
  "sso.settings": tx("Only an Owner can change single sign-on."),
  "settings.local-passwords": tx("Only an Owner can turn passwords on or off."),
  "users.sign-in-reset": tx("Only an Owner can send a set-password link to an Owner or Admin, or reset their two-step verification."),
});
/** What the console calls a value, by its API path, when the form does not say it. */
const FIELD_LABELS = () => ({
  name: tx("Name"),
  title: tx("Label"),
  description: tx("Description"),
  url: tx("URL"),
  email: tx("E-mail"),
  greeting: tx("Greeting"),
  suggestions: tx("Suggested questions"),
  allowedOrigins: tx("Allowed websites"),
  dailyTokenBudget: tx("Daily token budget"),
  retentionDays: tx("Delete conversations after (days)"),
  supportContact: tx("Support contact"),
  "brand.supportContact": tx("Support contact"),
  "style.timeZone": tx("Time zone"),
  inputPricePerMillion: tx("Price per million input tokens"),
  outputPricePerMillion: tx("Price per million output tokens"),
  contextTokens: tx("Context window (tokens)"),
  model: tx("Model"),
  aliases: tx("Answers for these aliases"),
  question: tx("Question"),
  signInUrl: tx("Sign-in page address"),
  signInMessage: tx("Message for visitors who are not signed in"),
  "theme.links": tx("Links on the start screen"),
  apiKey: tx("API key"),
  headers: tx("Headers (JSON, stored encrypted)"),
  "config.headers": tx("Headers (JSON, stored encrypted)"),
  "feed.headers": tx("Headers (JSON, stored encrypted)"),
  clientSecret: tx("Client secret"),
});
/** Refinements with a stable reason (`details[].reason`). */
const REASONS = {
  origin_format: (f) => tx("{0}: write each website as an address such as https://www.example.com.", f),
  origin_wildcard: (f) => tx("{0}: an address with * must look like https://*.example.com.", f),
  origin_public_suffix: (f) => tx("{0}: * cannot cover a shared ending such as .co.uk or .github.io, where anyone can have a site: use your own domain, such as https://*.example.co.uk.", f),
  private_external: () => tx("A model outside your network can answer the private alias only when it is marked as trusted with private data."),
  no_model_left: () => tx("At least one model that can answer now must stay in this alias."),
  time_zone: (f) => tx("{0}: not a known time zone (for example Europe/Rome).", f),
  contact_scheme: (f) => tx("{0}: a link must be an https:// address or an e-mail address.", f),
  logo_type: (f) => tx("{0}: the image must be PNG, JPEG or WebP.", f),
  logo_size: (f) => tx("{0}: the image is too large.", f),
  logo_invalid: (f) => tx("{0}: the image is damaged or incomplete.", f),
  unknown_feed: (f) => tx("{0}: this feed no longer exists. Choose another, or None.", f),
  sort_needs_waiting: () => tx("The oldest-first order is only for requests that are waiting."),
  text_unstorable: (f) => tx("{0}: contains characters that cannot be saved.", f),
  text_not_visible: (f) => tx("{0}: contains invisible characters, or nothing visible.", f),
  web_url: (f) => tx("{0}: only web addresses starting with https:// or http:// are accepted.", f),
  url_parentheses: (f) => tx("{0}: parentheses in the address must come in pairs.", f),
  privacy_url_needed: () => tx("To ask visitors to confirm they have read the privacy notice, enter its address."),
  secret_origin_changed: (f) => tx("{0}: what is saved is sent only to the address it was saved for. Enter it again to use this address.", f),
  placeholder_in_host: (f) => tx("{0}: write the site in the address. Only the path and the query may take values from the arguments.", f),
  country: (f) => tx("{0}: choose a country from the list.", f),
  range_empty: () => tx("The end of the period must come after its start."),
  range_too_long: (f, d) => tx("This period is too long for these figures: at most {0} days. Choose a longer step (a day or a month) or a shorter period.", fmtNumber(d.maximum)),
};

/** The form control for an API path ("theme.links.2.url"), by its name; the nearest named parent otherwise. */
function findField(form, path) {
  if (!form || !path) return null;
  const named = [...form.querySelectorAll("[name]")];
  for (let p = path; p; p = p.includes(".") ? p.slice(0, p.lastIndexOf(".")) : "") {
    const el = named.find((x) => x.getAttribute("name") === p);
    if (el) return el;
  }
  return null;
}

/** The label of the value at `path`: the form's own label, a known one, or "<list>, line N". */
function pathLabel(path, form) {
  const el = findField(form, path);
  if (el && el.getAttribute("name") === path && el.dataset.label) return el.dataset.label;
  const known = FIELD_LABELS()[path];
  if (known) return known;
  const link = /^theme\.links\.(\d+)(?:\.(\w+))?$/.exec(path);
  if (link) {
    const n = Number(link[1]) + 1;
    return link[2] === "url" ? tx("Start screen link {0}: address", n) : link[2] === "label" ? tx("Start screen link {0}: label", n) : tx("Start screen link {0}", n);
  }
  const item = /^(.+)\.(\d+)$/.exec(path);
  if (item) {
    const base = pathLabel(item[1], form);
    if (base) return tx("{0}, line {1}", base, Number(item[2]) + 1);
  }
  return el?.dataset.label ?? null;
}

/** Why a test call was not made (its `code`), in words; null for any other code. */
export function notCalledText(code) {
  if (code === "secret_unreadable") return tx("Headers not readable: enter them again.");
  // In a test both mean that the arguments move the call to another site: the address has to change, not the headers.
  return code === "placeholder_in_host" || code === "secret_origin_changed" ? REASONS.placeholder_in_host(pathLabel("url")) : null;
}

/** One validation problem in words, or null when its kind is unknown. */
function issueText(d, label) {
  const f = label ?? tx("A value");
  const kind = d.origin;
  const number = kind === "number" || kind === "int" || kind === "bigint";
  const list = kind === "array" || kind === "set";
  switch (d.code) {
    case "too_big":
      if (kind === "string") return tx("{0}: too long (at most {1} characters).", f, fmtNumber(d.maximum));
      if (list) return tx("{0}: too many (at most {1}).", f, fmtNumber(d.maximum));
      if (number) return d.inclusive === false ? tx("{0}: must be less than {1}.", f, fmtNumber(d.maximum)) : tx("{0}: must be at most {1}.", f, fmtNumber(d.maximum));
      return null;
    case "too_small":
      if (kind === "string") return Number(d.minimum) <= 1 ? tx("{0}: required.", f) : tx("{0}: too short (at least {1} characters).", f, fmtNumber(d.minimum));
      if (list) return Number(d.minimum) <= 1 ? tx("{0}: add at least one.", f) : tx("{0}: too few (at least {1}).", f, fmtNumber(d.minimum));
      if (number) return d.inclusive === false ? tx("{0}: must be more than {1}.", f, fmtNumber(d.minimum)) : tx("{0}: must be at least {1}.", f, fmtNumber(d.minimum));
      return null;
    case "invalid_type":
      return tx("{0}: missing or not valid.", f);
    case "invalid_format":
    case "invalid_string":
      if (d.format === "url") return tx("{0}: not a valid web address.", f);
      if (d.format === "email") return tx("{0}: not a valid e-mail address.", f);
      return tx("{0}: not in the expected format.", f);
    case "invalid_value":
    case "invalid_enum_value":
      return tx("{0}: not one of the allowed choices.", f);
    default:
      return REASONS[d.reason]?.(f, d) ?? null;
  }
}

/**
 * An error in words for the person: the sentence to show, the fields at fault, and the server's own
 * text (English, technical) when the sentence had to be a generic one.
 */
function errorParts(err, form) {
  if (!(err instanceof ApiError)) return { text: err?.message ?? String(err), fields: [], technical: null };
  const texts = ERROR_TEXTS();
  const d = err.details;
  const raw = [err.message, d && typeof d === "object" ? JSON.stringify(d) : d].filter(Boolean).join("\n");
  if (err.code === "bad_request" && Array.isArray(d) && d.length) {
    const fields = [];
    const unknown = [];
    for (const x of d) {
      const path = x.path ?? "";
      // The caller may name the value itself (x.label), such as one item of a list it sent.
      const label = x.label ?? pathLabel(path, form);
      const known = x.code ? issueText(x, label) : null;
      if (!known) unknown.push(`${x.path || "body"}: ${x.message}`);
      // One message per field: the first one this console can say in words.
      const same = fields.find((f) => f.path === path);
      if (same) {
        if (known && same.generic) Object.assign(same, { text: known, generic: false });
        continue;
      }
      fields.push({ path, text: known ?? tx("{0}: this value is not valid.", label ?? tx("A value")), generic: !known });
    }
    return { text: [...new Set(fields.map((x) => x.text))].join("\n"), fields, technical: unknown.join("\n") || null };
  }
  // Approving MCP tools (1.0.45): a person, not an admin key.
  if (err.code === "forbidden" && d?.reason === "person_only") return { text: tx("Only a person signed in to the console can do this, not an admin key."), fields: [], technical: null };
  if (err.code === "forbidden" && d?.reason === "owner_only") {
    const text = d.action ? (OWNER_ONLY()[d.action] ?? tx("Only an Owner can do this.")) : OWNER_ONLY()["keys.admin"];
    return { text, fields: [], technical: null };
  }
  if (err.code === "forbidden" && d?.role) return { text: tx("Your role ({0}) does not allow this. Ask an administrator.", roleName(d.role)), fields: [], technical: null };
  if (err.code === "conflict" && CONFLICTS()[d?.reason]) return { text: CONFLICTS()[d.reason], fields: [], technical: null };
  if (err.code === "file_too_large" && d?.limit) return { text: tx("The file is too large (at most {0}).", fmtBytes(d.limit)), fields: [], technical: null };
  // A key, header or secret saved with another server key (SECRET_KEY): it must be entered again where it is edited.
  if (d?.reason === "secret_unreadable") return { text: tx("A saved key or secret cannot be read: enter it again."), fields: [], technical: raw };
  if (err.code === "session_ended" || err.code === "unreachable") return { text: texts[err.code], fields: [], technical: null };
  if (texts[err.code]) return { text: texts[err.code], fields: [], technical: err.code === "internal_error" ? (err.requestId ? `request id: ${err.requestId}` : null) : raw };
  // A code this console does not know (an older or newer server, a proxy): a plain sentence, the rest folded away.
  return {
    text: err.status ? tx("The server could not do this (error {0}). Try again; if it keeps happening, tell whoever runs the server.", err.status) : texts.unreachable,
    fields: [],
    technical: [err.code, raw].filter(Boolean).join("\n") || null,
  };
}

/** An error as one plain sentence (or a few lines) in the console's language. */
export const errorText = (err) => errorParts(err).text;

/** The server's own words, folded away under "Technical details" (for whoever runs the server). */
export const technicalDetails = (text) =>
  text ? h("details", { class: "small", style: "margin-top:6px" }, h("summary", { text: tx("Technical details") }), h("code", { style: "display:block;white-space:pre-wrap;overflow-wrap:anywhere", text })) : null;

/**
 * An error notice: the plain sentence, and the technical details when there are any. With `form`,
 * the fields at fault are marked (aria-invalid) with their message next to them, and the first gets the focus.
 */
export function errorNotice(err, form) {
  const p = errorParts(err, form);
  if (form) markFields(form, p.fields);
  // A mistake found in the browser (such as JSON that does not parse) stays marked on its control.
  if (form && err?.field instanceof HTMLElement && form.contains(err.field)) {
    markField(err.field, err.message);
    err.field.focus();
  }
  return h("div", { class: "notice error pre", role: "alert", "data-session-ended": err?.code === "session_ended" }, p.text, technicalDetails(p.technical));
}

let fieldMessages = 0;
/** Marks one control as wrong, with the reason next to it; typing in it clears the mark. */
export function markField(el, text) {
  unmarkField(el);
  const id = `field-error-${++fieldMessages}`;
  const msg = h("span", { class: "hint bad", id, "data-field-error": "", text });
  el.after(msg);
  el.setAttribute("aria-invalid", "true");
  el.dataset.errorId = id;
  el.setAttribute("aria-describedby", [el.getAttribute("aria-describedby"), id].filter(Boolean).join(" "));
  el.addEventListener("input", () => unmarkField(el), { once: true });
  el.addEventListener("change", () => unmarkField(el), { once: true });
}
/** Clears markField's mark. */
export function unmarkField(el) {
  const id = el.dataset.errorId;
  if (!id) return;
  document.getElementById(id)?.remove();
  el.removeAttribute("aria-invalid");
  delete el.dataset.errorId;
  const rest = (el.getAttribute("aria-describedby") ?? "").split(" ").filter((x) => x && x !== id).join(" ");
  if (rest) el.setAttribute("aria-describedby", rest);
  else el.removeAttribute("aria-describedby");
}
function markFields(form, fields) {
  for (const el of form.querySelectorAll("[data-error-id]")) unmarkField(el);
  let first = null;
  for (const { path, text } of fields) {
    const el = findField(form, path);
    if (!el || el.dataset.errorId) continue;
    markField(el, text);
    first ??= el;
  }
  first?.focus();
}

/** JSON.parse with a plain message that says where the mistake is; `input`, when given, is marked with it. */
export function parseJson(text, input) {
  try {
    return JSON.parse(text);
  } catch (err) {
    let at = /line (\d+) column (\d+)/.exec(err.message)?.slice(1);
    if (!at) {
      const pos = /position (\d+)/.exec(err.message)?.[1] ?? (/end of (JSON )?(data|input)|unterminated/i.test(err.message) ? text.length : null);
      if (pos !== null) {
        const before = text.slice(0, Number(pos)).split("\n");
        at = [before.length, before.at(-1).length + 1];
      }
    }
    const message = at ? tx("This is not valid JSON (line {0}, column {1}).", at[0], at[1]) : tx("This is not valid JSON.");
    if (input) {
      markField(input, message);
      input.focus();
    }
    // The control goes with the error, so errorNotice keeps it marked.
    throw Object.assign(new Error(message, { cause: err }), { field: input ?? null });
  }
}

/** The browser's own message for a value that does not match `pattern`, in the console's words. */
export function explainPattern(input, text) {
  input.title = text;
  input.addEventListener("invalid", () => input.setCustomValidity(input.validity.patternMismatch ? text : ""));
  input.addEventListener("input", () => input.setCustomValidity(""));
  return input;
}

export function notice(text, error = false) {
  return h("div", { class: `notice${error ? " error" : ""}`, role: error ? "alert" : "status", text });
}

/** Why a control is missing for this role (an owner-only action): one line under the list. */
export const ownerNote = (text) => h("p", { class: "owner-note muted small", text });

// ------------------------------------------------------------------ unsaved changes
const guarded = new Set();
/**
 * Asks before unsaved changes in `form` are lost: Escape or Close on its dialog, Back, the menu, the
 * language, signing out, closing the tab. Returns a function to call once the form is saved.
 */
export function guardUnsaved(form) {
  const dirty = () => (form.dataset.dirty = "1");
  form.addEventListener("input", dirty);
  form.addEventListener("change", dirty);
  guarded.add(form);
  return () => delete form.dataset.dirty;
}
function dirtyForms(within = document) {
  for (const f of guarded) if (!f.isConnected) guarded.delete(f);
  return [...guarded].filter((f) => f.dataset.dirty && within.contains(f));
}
/** Whether a guarded form in `within` (default: anywhere) has changes not saved yet. */
export const hasUnsaved = (within) => dirtyForms(within).length > 0;
/** Whether `el` is in a guarded form with nothing unsaved: its fields show what was drawn or saved, not a draft. */
export const inSavedForm = (el) => [...guarded].some((f) => f.contains(el) && !f.dataset.dirty);
/** Marks the guarded forms holding `el` as changed: a draft put back into a page drawn again is still unsaved. */
export function markUnsaved(el) {
  for (const f of guarded) if (f.contains(el)) f.dataset.dirty = "1";
}
/** Resolves true when nothing unsaved would be lost, or the person agrees to lose it. */
export async function mayLeave(within = document) {
  const dirty = dirtyForms(within);
  if (!dirty.length) return true;
  const ok = await confirmAction(tx("You have changes that are not saved. Leave without saving them?"), tx("Leave without saving"));
  if (ok) for (const f of dirty) delete f.dataset.dirty;
  return ok;
}
window.addEventListener("beforeunload", (e) => {
  if (!hasUnsaved()) return;
  e.preventDefault();
  e.returnValue = "";
});

/** Shows a form that may not be changed: texts stay readable and copyable, other controls are off (tabs still switch). */
export function readOnly(form) {
  for (const el of form.querySelectorAll("input, textarea, select, button:not([role=tab])")) {
    if (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && /^(text|url|email|number|search|tel|)$/.test(el.type))) el.readOnly = true;
    else el.disabled = true;
  }
  return form;
}

// ------------------------------------------------------------------ dialogs
export function modal(title, content, { wide = false } = {}) {
  // Where the focus goes back when the dialog closes: the control that opened it, also when it was busy (disabled) meanwhile.
  const opener = document.activeElement && document.activeElement !== document.body ? document.activeElement : lastFocus;
  // Asks first when a form in it has unsaved changes (see guardUnsaved).
  const close = async () => {
    if (await mayLeave(dlg)) dlg.close();
  };
  // Only the body scrolls: the title and Close stay in view in long dialogs.
  const dlg = h(
    "dialog",
    { "aria-label": title },
    h("div", { class: "top" }, h("h2", { text: title }), h("button", { class: "btn", type: "button", onclick: close, text: tx("Close") })),
    h("div", { class: "dlg-body" }, content),
  );
  if (wide) dlg.style.width = "min(900px, calc(100vw - 32px))";
  dlg.addEventListener("cancel", (e) => {
    if (!hasUnsaved(dlg)) return;
    e.preventDefault();
    close();
  });
  // A dialog belongs to its page: leaving it (Back, a link) closes it. With unsaved changes the shell
  // asks first (admin.js) and closes it if the person leaves.
  const leave = () => hasUnsaved(dlg) || dlg.close();
  window.addEventListener("hashchange", leave);
  dlg.addEventListener("close", () => {
    window.removeEventListener("hashchange", leave);
    dlg.remove();
    // Unless something took the focus meanwhile (a row after its action, a new page), it goes back to the opener.
    setTimeout(() => {
      if ((!document.activeElement || document.activeElement === document.body) && opener?.isConnected && !opener.disabled) opener.focus();
    });
  });
  document.body.append(dlg);
  dlg.showModal();
  focusStart(dlg);
  // A dialog asked meanwhile would open over this one (see opener).
  for (const attempt of opening) attempt.abort("dialog");
  return dlg;
}

/** Fields a person can type in or change, as opposed to buttons and read-only text. */
const EDITABLE = "input:not([type=hidden],[type=button],[type=submit],[type=reset],[type=image],[readonly],:disabled), textarea:not([readonly],:disabled), select:not(:disabled)";
/**
 * Where a dialog starts (WAI-ARIA dialog pattern): its first field shown that can be changed, or else its title, so a
 * form is ready to type in and the rest is read from the top. The caller may move it on (confirmAction: Cancel).
 */
function focusStart(dlg) {
  const first = [...dlg.querySelector(".dlg-body").querySelectorAll(EDITABLE)].find((el) => el.getClientRects().length > 0);
  if (first) return first.focus();
  const title = dlg.querySelector(".top h2");
  title.tabIndex = -1;
  title.focus();
}

/**
 * Turns a dialog of `modal` that asked a question into a message once there is nothing left to do in it: its own
 * title (heading and accessible name), and the focus on its Close (the caller removes its other buttons).
 */
export function asMessage(dlg, title) {
  dlg.querySelector(".top h2").textContent = title;
  dlg.setAttribute("aria-label", title);
  dlg.querySelector(".top button").focus();
}

/** The element that had the focus last (see modal). */
let lastFocus = null;
document.addEventListener("focusin", (e) => (lastFocus = e.target));

/** Ids that tie a dialog to its message (aria-describedby). */
let dialogMessages = 0;

/**
 * Asks before an action that cannot be undone, in the console's own dialog (the browser's confirm()
 * blocks the page and cannot be styled or translated). Resolves true only when the action button
 * is pressed; Cancel, Escape, Close and leaving the page resolve false. Cancel has the focus, so Enter does not act.
 * `details` (elements) go under the message.
 */
export function confirmAction(message, actionLabel, { danger = true, details = null } = {}) {
  return new Promise((resolve) => {
    let ok = false;
    const cancel = h("button", { class: "btn", type: "button", text: tx("Cancel"), onclick: () => dlg.close() });
    const act = h("button", { class: `btn ${danger ? "danger-solid" : "primary"}`, type: "button", text: actionLabel, onclick: () => { ok = true; dlg.close(); } });
    const id = `dlg-msg-${++dialogMessages}`;
    const dlg = modal(tx("Please confirm"), h("div", { class: "confirm" }, h("p", { id, text: message }), details, h("div", { class: "row end" }, cancel, act)));
    // Screen readers read the message (and its details) with the dialog's name when focus lands on Cancel.
    if (details) details.id ||= `${id}-details`;
    dlg.setAttribute("aria-describedby", details ? `${id} ${details.id}` : id);
    dlg.classList.add("narrow");
    // Leaving the page closes the dialog (see modal), which cancels.
    dlg.addEventListener("close", () => resolve(ok));
    cancel.focus();
  });
}

/**
 * Before a form saves over an item someone else may have saved since the form opened: reads it again (`path`) and,
 * unless `same(item)`, asks first (texts.ask, **Save anyway**). Resolves the item read, the form's new starting
 * point, or null when the person does not save: then `msg` says how to see the other changes (texts.notSaved).
 */
export async function savedMeanwhile(path, same, texts, msg) {
  const now = await api("GET", path);
  if (same(now) || (await confirmAction(texts.ask, tx("Save anyway")))) return now;
  msg.replaceChildren(notice(texts.notSaved, true));
  return null;
}

/**
 * Shows an error that has no form to appear in (a failed row action, a failed download): a text, or the error itself.
 * Returns its dialog.
 */
export function showError(what) {
  const id = `dlg-msg-${++dialogMessages}`;
  const body = what instanceof Error ? errorNotice(what) : h("p", { class: "notice error pre", text: what });
  body.id = id;
  // A refusal by a rule (the last owner, an owner-only action, a clash) is not a failure: its title and a plain notice
  // say so, and the Close in the title bar is the only button.
  const refused = what instanceof ApiError && (what.status === 403 || what.status === 409);
  if (refused) body.classList.remove("error");
  const dlg = modal(
    refused ? tx("This cannot be done") : tx("Something went wrong"),
    h("div", {}, body, refused ? null : h("div", { class: "row end" }, h("button", { class: "btn", type: "button", text: tx("Close"), onclick: () => dlg.close() }))),
  );
  dlg.setAttribute("aria-describedby", id);
  dlg.classList.add("narrow", "shown-error");
  return dlg;
}

const working = new WeakSet();
/**
 * Runs an async action started by a button. Until it ends the button ignores clicks, so a double click runs it once,
 * and says so (aria-disabled, aria-busy), but stays focusable: a disabled button would drop the keyboard focus to the
 * page, and a dialog opened meanwhile would give it back there. Returns the action's result, or undefined when already running.
 */
export async function busy(button, action) {
  if (!button) return action();
  if (button.disabled || working.has(button)) return undefined;
  working.add(button);
  button.setAttribute("aria-disabled", "true");
  button.setAttribute("aria-busy", "true");
  try {
    return await action();
  } finally {
    working.delete(button);
    button.removeAttribute("aria-disabled");
    button.removeAttribute("aria-busy");
  }
}
// Also the clicks its own handler does not pass through busy, such as Import CSV opening the file picker again.
document.addEventListener(
  "click",
  (e) => {
    if (!working.has(e.target.closest?.("button"))) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  },
  true,
);

/** The same for a form's submit event: the button that submitted it (or the first submit button) is busy. */
export function busySubmit(event, action) {
  event.preventDefault();
  const form = event.currentTarget ?? event.target;
  return busy(event.submitter ?? form?.querySelector?.('[type="submit"]'), action);
}

/**
 * Wraps an async click handler: the clicked button is busy while it runs (see busy), and a failure
 * is shown to the person instead of being lost.
 */
export const safely = (handler) => async (event) => {
  const button = event?.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null;
  try {
    await busy(button, () => handler(event));
  } catch (err) {
    showError(err);
  }
};

/** How long a button that opens a dialog after a request waits for it (see opener) before it gives up and says so. */
const OPEN_WAIT_MS = 30_000;
const LATE = Symbol("late");
/** Dialogs being opened by openers: one that opens meanwhile gives them up (see modal). */
const opening = new Set();

/**
 * The same for a button that opens a dialog after a request: one at a time and a failure shown, but the button stays
 * enabled, so it keeps the focus and the dialog gives it back when it closes. Openers given the same `gate` (one per
 * page shown: Edit, New and the other buttons that read before their dialog) open one dialog at a time: while one is
 * being opened the others do nothing, so quick clicks during a slow read open the dialog asked first. Once it is open,
 * the modal dialog keeps the page from being clicked. The handler gets an AbortSignal and opens nothing once it is
 * aborted: when another dialog opened meanwhile (one that needs no request, such as a confirmation), when the person
 * left the page, or after OPEN_WAIT_MS. A dialog given up frees the page's buttons at once and says nothing, except
 * after OPEN_WAIT_MS, when the person is told.
 */
export const opener = (handler, gate = { opening: false }) => {
  return async (event) => {
    if (gate.opening) return;
    const attempt = new AbortController();
    gate.opening = attempt;
    const button = event?.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null;
    button?.setAttribute("aria-busy", "true");
    // Only while the gate is this attempt's: another one may hold it once this one is given up.
    const release = () => {
      if (gate.opening !== attempt) return;
      gate.opening = false;
      button?.removeAttribute("aria-busy");
    };
    const left = () => attempt.abort("left");
    attempt.signal.addEventListener("abort", release);
    opening.add(attempt);
    window.addEventListener("hashchange", left);
    let timer;
    try {
      const late = new Promise((resolve) => (timer = setTimeout(resolve, OPEN_WAIT_MS, LATE)));
      if ((await Promise.race([handler(event, attempt.signal), late])) === LATE && !attempt.signal.aborted) {
        attempt.abort("late");
        throw new ApiError(0, { error: { code: "timeout", message: "no answer in time" } });
      }
    } catch (err) {
      if (!attempt.signal.aborted || attempt.signal.reason === "late") showError(err);
    } finally {
      clearTimeout(timer);
      opening.delete(attempt);
      window.removeEventListener("hashchange", left);
      release();
    }
  };
};

// ------------------------------------------------------------------ form fields
/** A labelled control with an optional hint (a text, or an element such as a warning); the control remembers its label for error messages. */
export function field(label, input, hint) {
  if (input instanceof HTMLElement && typeof label === "string" && !input.dataset.label) input.dataset.label = label;
  return h("label", {}, label, input, hint ? h("span", { class: "hint" }, hint) : null);
}
export const lines = (v) => v.split("\n").map((s) => s.trim()).filter(Boolean);
export const csv = (v) => v.split(",").map((s) => s.trim()).filter(Boolean);

/**
 * Copies a text. Where the browser refuses (an http:// address, a permission), the text is selected
 * instead, with a line saying to press Ctrl+C.
 */
export function copyButton(text) {
  const b = h("button", { class: "btn", type: "button", text: tx("Copy") });
  const done = () => {
    b.textContent = tx("Copied");
    announce(tx("Copied"));
    setTimeout(() => (b.textContent = tx("Copy")), 1200);
  };
  b.onclick = async () => {
    b.parentElement?.querySelector("[data-copy-help]")?.remove();
    try {
      await navigator.clipboard.writeText(text);
      return done();
    } catch {
      // Below: select the text where it is shown (or in a box made for it), then try the old way.
    }
    let shown = [...(b.parentElement?.querySelectorAll("pre, code, textarea, input") ?? [])].find((el) => (el.value ?? el.textContent).trim() === text.trim());
    if (!shown) {
      shown = h("textarea", { readonly: true, rows: 3, class: "mono", "aria-label": tx("Text to copy"), value: text });
      b.after(shown);
    }
    if (shown.select) shown.select();
    else {
      const range = document.createRange();
      range.selectNodeContents(shown);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {}
    if (copied) return done();
    const help = h("p", { class: "small notice warn", "data-copy-help": "", role: "status", text: tx("This browser does not let the page copy: the text is selected, press Ctrl+C (⌘C on a Mac) to copy it.") });
    b.after(help);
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
  account: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 21a7.5 7.5 0 0 1 15 0",
  logo: "M5 5h14v10H10l-5 4z",
  chevron: "M7 14l5-5 5 5",
  key: "M21 2l-2 2m-7.6 7.6a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8zm0 0 4.1-4.1m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4",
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
/**
 * The organization's name and logo (Settings), or the product's. `subtitle` is the default line under
 * the name (none in the mobile bar); `b` draws another brand, for a preview.
 */
export function brand(subtitle, b = currentBrand()) {
  const mark = b.logo ? h("span", { class: "mark logo" }, h("img", { src: b.logo, alt: "" })) : h("span", { class: "mark" }, icon("logo"));
  const sub = subtitle ? b.subtitle || subtitle : null;
  return h("div", { class: "brand", "data-subtitle": subtitle ?? "" }, mark, h("span", { class: "brand-text" }, b.name || PRODUCT_NAME, sub ? h("small", { text: sub }) : null));
}

/** "Need help? …" with the support contact set in Settings; empty and hidden without one. */
export function supportLine(b = currentBrand()) {
  const text = b.supportContact;
  const href = contactHref(text);
  const label = href?.startsWith("mailto:") ? href.slice(7) : text;
  return h(
    "p",
    { class: "support small muted", "data-support": "", hidden: !text },
    text ? [tx("Need help?"), " ", href ? h("a", { href, ...(href.startsWith("https:") ? { target: "_blank", rel: "noopener noreferrer" } : {}), text: label }) : h("span", { text })] : null,
  );
}

/** Uses a brand (from the server or the cache) and draws it again wherever the console shows it. */
export function setBrand(b, slot) {
  useBrand(b, slot);
  for (const el of document.querySelectorAll(".side .brand, .mobilebar .brand, .login .brand")) el.replaceWith(brand(el.dataset.subtitle || undefined));
  for (const el of document.querySelectorAll(".account-menu [data-support], .login [data-support]")) el.replaceWith(supportLine());
}

// Light, dark, or the system's choice; theme.js applies the saved one before the page paints.
const THEME_KEY = "m-ai-a-admin-theme";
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

/** The console language; changing it reloads the page, so unsaved changes are asked about first. */
export function langSelect() {
  return h("select", {
    "aria-label": tx("Language"),
    onchange: async (e) => {
      const next = e.target.value;
      if (await mayLeave()) setLang(next);
      else e.target.value = LANG;
    },
  }, Object.entries(LANGS).map(([v, name]) => h("option", { value: v, text: name, selected: v === LANG })));
}
