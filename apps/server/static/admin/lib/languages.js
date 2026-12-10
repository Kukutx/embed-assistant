// Visitor texts in more languages: the installation's languages, and the language bar the assistant and widget
// forms put above their visitor texts. The languages come from the server (GET /defaults, its language files),
// so a new language is added there only.
import { plural, tx } from "./i18n.js";
import { api, confirmAction, field, fmtNumber, h, srOnly } from "./ui.js";
import { translatesItself } from "./versionRules.js";

let known = null;
let loading = null;
/**
 * What new widgets and assistants start with on this installation (GET /defaults): its language, the languages
 * the widget has an interface for (each by its own name) and a new assistant's texts. Read once; null when it
 * cannot be read (then asked again next time).
 */
export function installation() {
  loading ??= api("GET", "/defaults").then(
    (d) => (known = d),
    () => {
      loading = null;
      return null;
    },
  );
  return loading;
}

/** The installation's language, once installation() has answered. */
export const installationLanguage = () => known?.language ?? null;
/** The greeting and disclaimer a new assistant starts with, in the installation's language (null before installation() answers). */
export const newAssistantTexts = () => known?.assistant ?? null;
/** The languages the widget has an interface for, as [code, own name], in the server's order. */
export const interfaceLanguages = () => (known?.languages ?? []).map((l) => [l.code, l.name]);
/** Whether the widget has an interface in this language. */
export const hasInterface = (code) => (known?.languages ?? []).some((l) => l.code === code);
/** Whether a refusal ("refusal") or handoff ("handoff") message reaches each visitor in their language by itself, as the server says. */
export const selfTranslating = (kind, text) => translatesItself(known?.selfTranslating?.[kind], text);

/** A language's own name ("Italiano"): the server's for an interface language, the browser's for another, else its code. */
export function languageName(code) {
  const own = known?.languages?.find((l) => l.code === code)?.name;
  if (own) return own;
  try {
    const name = new Intl.DisplayNames([code], { type: "language" }).of(code);
    if (name && name !== code) return name.charAt(0).toLocaleUpperCase(code) + name.slice(1);
  } catch {}
  return code;
}

/**
 * One field of a version: its control, named after its place in the API (so a refused value is marked on it),
 * labelled with its language for error messages, and the main text under it. spec:
 * - label, control, path: the field's name as in the main texts, its control (with the saved value), its API path;
 * - value(): what it holds, undefined when empty (visitors then read the main text);
 * - main(): the main text now, "" when there is none;
 * - builtIn: what the hint says when the main text is empty and visitors get a built-in text instead;
 * - empty: a hint said instead of the main text (suggested questions: none is used);
 * - lead, none: how the hint names the main text, and says there is none (an address is not a text);
 * - lines: how many lines the hint shows at most (3), more for a long lead, so the main text still begins on a phone;
 * - counts(): whether this version should have its own text (default: the main text is not empty).
 */
export function versionField(code, spec) {
  const { label, control, path, value, main, builtIn = null, empty = null, lead = tx("Main text:"), none = tx("Main text: none.") } = spec;
  const counts = spec.counts ?? (() => !!main());
  control.name = path;
  control.dataset.label = tx("{0} ({1})", label, languageName(code));
  if (control.matches?.("input, textarea")) {
    control.lang = code;
    control.dir = "auto";
  }
  const text = h("span", { dir: "auto" });
  const hint = h("span", { class: "clamp", style: spec.lines ? `-webkit-line-clamp:${spec.lines}` : null });
  const refresh = (mainLanguage) => {
    if (empty) return hint.replaceChildren(empty);
    const m = main();
    text.textContent = m;
    if (mainLanguage) text.lang = mainLanguage;
    else text.removeAttribute("lang");
    hint.replaceChildren(...(m ? [lead, " ", text] : [builtIn ?? none]));
  };
  return { el: field(label, control, hint), value, missing: () => counts() && value() === undefined, refresh };
}

let bars = 0;

/**
 * A group of visitor texts with its language bar: a tab for the main texts, one per language that has a
 * version (with how many texts of the main version it lacks), and "Add a language", the interface languages not
 * used yet. A version's tab shows the form's fields for it and ends with "Remove this language". opts:
 * - legend, main: the group's name and the main texts' fields;
 * - codes: the languages that have a version, as saved;
 * - mainLanguage(): the language of the main texts, or null (the tab then reads "Main texts");
 * - version(code): the fields of a version, { el, missing(), onScreen(), refresh(mainLanguage) } and what the form reads;
 * - beforeAdd(): false when no version can be added yet (it says why).
 * Returns { el, versions() (language → version, in tab order), refresh(), reveal(control) }.
 */
export function languageBar({ legend, main, codes, mainLanguage, version, beforeAdd = () => true }) {
  const id = `langs-${++bars}`;
  const list = h("div", { class: "lang-tabs", role: "tablist", "aria-label": tx("Languages of these texts") });
  const pages = [];
  const panels = h("div", { class: "stack" });
  const choices = h("div", { class: "row" });
  const menu = h("div", { class: "lang-add", id: `${id}-add`, hidden: true }, h("p", { class: "small muted", text: tx("Add the texts in:") }), choices);
  const add = h("button", { type: "button", class: "btn ghost", "aria-expanded": "false", "aria-controls": menu.id, text: tx("+ Add a language") });
  const root = h(
    "fieldset",
    { class: "box lang-group" },
    h("legend", { text: legend }),
    h("div", { class: "lang-bar" }, list, add),
    menu,
    h("p", { class: "small muted lang-note", text: tx("Visitors whose language has its own texts read them; everyone else reads the main texts.") }),
    panels,
  );
  const changed = () => root.dispatchEvent(new Event("change", { bubbles: true }));

  const select = (page, { focus = false } = {}) => {
    for (const p of pages) {
      const on = p === page;
      p.tab.classList.toggle("primary", on);
      p.tab.setAttribute("aria-selected", String(on));
      p.tab.tabIndex = on ? 0 : -1;
      p.panel.hidden = !on;
    }
    if (focus) page.tab.focus();
  };
  const addPage = (code, content) => {
    const key = code ?? "main";
    const name = h("span", {});
    const count = h("span", { class: "badge warn", "aria-hidden": "true", hidden: true });
    const said = srOnly("");
    const tab = h("button", { type: "button", role: "tab", class: "btn", id: `${id}-tab-${key}`, "aria-controls": `${id}-panel-${key}` }, name, count, said);
    const panel = h("div", { role: "tabpanel", class: "stack", id: `${id}-panel-${key}`, "aria-labelledby": tab.id, hidden: true }, content);
    const page = { code, tab, panel, name, count, said };
    tab.addEventListener("click", () => select(page));
    list.append(tab);
    panels.append(panel);
    pages.push(page);
    return page;
  };
  // Arrow keys, Home and End move between the tabs (one tab stop for the whole bar).
  list.addEventListener("keydown", (e) => {
    const at = pages.findIndex((p) => p.tab === document.activeElement);
    if (at < 0) return;
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: pages.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    select(pages[(to + pages.length) % pages.length], { focus: true });
  });

  const versions = new Map();
  const first = addPage(null, main);
  const openVersion = (code) => {
    const v = version(code);
    const remove = h("button", { type: "button", class: "btn danger", text: tx("Remove this language") });
    const page = addPage(code, [...[v.el].flat(), h("div", { class: "row" }, remove)]);
    remove.addEventListener("click", async () => {
      if (!(await confirmAction(tx("Remove the texts in {0}? They are deleted when you save.", languageName(code)), tx("Remove")))) return;
      page.tab.remove();
      page.panel.remove();
      pages.splice(pages.indexOf(page), 1);
      versions.delete(code);
      select(first, { focus: true });
      changed();
      refresh();
    });
    versions.set(code, v);
    return page;
  };
  for (const code of codes) openVersion(code);

  const closeMenu = (focus) => {
    menu.hidden = true;
    add.setAttribute("aria-expanded", "false");
    if (focus) add.focus();
  };
  add.addEventListener("click", () => {
    if (!menu.hidden) return closeMenu(false);
    if (!beforeAdd()) return;
    // The main texts' language is not offered: its texts are the main ones. Auto counts as the installation's.
    const taken = new Set([...versions.keys(), mainLanguage() ?? installationLanguage()]);
    const left = interfaceLanguages().filter(([code]) => !taken.has(code));
    choices.replaceChildren(
      ...(left.length
        ? left.map(([code, name]) =>
            h("button", {
              type: "button",
              class: "btn",
              lang: code,
              text: name,
              onclick: () => {
                closeMenu(false);
                const page = openVersion(code);
                select(page);
                changed();
                refresh();
                page.panel.querySelector("input, textarea, select")?.focus();
              },
            }),
          )
        : [h("span", { class: "small muted", text: tx("Every language the chat has an interface for already has texts here.") })]),
    );
    menu.hidden = false;
    add.setAttribute("aria-expanded", "true");
    choices.querySelector("button")?.focus();
  });
  // Escape closes the list, not the dialog around it.
  menu.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    closeMenu(true);
  });

  /** Tab names and counts, and the main texts under each version's fields, as the form holds them now. */
  function refresh() {
    const lang = mainLanguage();
    first.name.textContent = lang ? languageName(lang) : tx("Main texts");
    first.tab.title = tx("Main texts");
    for (const p of pages) {
      if (!p.code) continue;
      const v = versions.get(p.code);
      v.refresh(lang);
      const missing = v.missing();
      p.name.textContent = languageName(p.code);
      p.count.hidden = !missing;
      p.count.textContent = fmtNumber(missing);
      p.count.title = plural(missing, tx("{0} main text not yet in this language", fmtNumber(missing)), tx("{0} main texts not yet in this language", fmtNumber(missing)));
      p.said.textContent = missing ? `, ${p.count.title}` : "";
    }
  }
  select(first);
  refresh();

  // A value the browser refuses on a hidden tab: that tab is shown, so the browser can point at it. Only the
  // first of one check counts (the browser points at the first), so a later one does not hide it again.
  let checking = false;
  root.addEventListener(
    "invalid",
    (e) => {
      if (checking) return;
      checking = true;
      setTimeout(() => (checking = false));
      const page = pages.find((p) => p.panel.contains(e.target));
      if (page?.panel.hidden) select(page);
    },
    true,
  );
  return {
    el: root,
    versions: () => new Map(pages.filter((p) => p.code).map((p) => [p.code, versions.get(p.code)])),
    refresh,
    /** Shows the tab of a control (one the server refused, say) and puts the focus on it. */
    reveal: (control) => {
      const page = control && pages.find((p) => p.panel.contains(control));
      if (!page) return;
      if (page.panel.hidden) select(page);
      control.focus();
    },
  };
}

/** Each version's texts as the API takes them: what its fields hold over what was saved (fields this form does not show are kept). */
export function versionTexts(versions) {
  const out = {};
  for (const [code, v] of versions) {
    const text = v.value();
    if (Object.keys(text).length) out[code] = text;
  }
  return out;
}

/**
 * The fields of a version over its saved value: a field that holds something is set, an empty one is left out
 * (visitors read the main text), and keys the form does not show stay as saved.
 */
export function versionValue(saved, fields) {
  const out = { ...saved };
  for (const [key, f] of Object.entries(fields)) {
    const v = f.value();
    if (v === undefined) delete out[key];
    else out[key] = v;
  }
  return out;
}

/**
 * Lines for a version that lacks texts of the main version, or is in a language the chat has no interface for (as the
 * readiness check: texts the server picks by the language visitors write in are used in any language, and a version
 * with only those is not offered as a language of the chat, so it lacks nothing on screen).
 */
export function versionNotes(versions) {
  const notes = [];
  for (const [code, v] of versions) {
    const name = languageName(code);
    if (!hasInterface(code) && interfaceLanguages().length) {
      if (v.onScreen()) notes.push(tx("{0}: the chat has no interface in this language, so these texts are kept but not shown.", name));
      continue;
    }
    const missing = v.onScreen() ? v.missing() : 0;
    if (missing) notes.push(plural(missing, tx("{0}: {1} text is only in the main language.", name, fmtNumber(missing)), tx("{0}: {1} texts are only in the main language.", name, fmtNumber(missing))));
  }
  return notes;
}

let noteIds = 0;
/**
 * Notes shown above a form's Save button while they apply (things to check, not mistakes: saving still works);
 * the button is described by them, so a screen reader reads them with it.
 */
export function saveNotes() {
  const el = h("div", { class: "notice warn lines", id: `save-notes-${++noteIds}`, hidden: true });
  let button = null;
  return {
    el,
    /** The button the notes describe. */
    for: (b) => (button = b),
    show: (lines) => {
      el.replaceChildren(...(lines.length ? [h("p", { text: tx("Before saving, check:") }), h("ul", {}, lines.map((t) => h("li", { text: t })))] : []));
      el.hidden = !lines.length;
      if (!button) return;
      if (lines.length) button.setAttribute("aria-describedby", el.id);
      else button.removeAttribute("aria-describedby");
    },
  };
}
