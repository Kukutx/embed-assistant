import { allowed, isOwner } from "../lib/auth.js";
import { contrast, currentBrand } from "../lib/brand.js";
import { LANG, tx } from "../lib/i18n.js";
import { address, api, busySubmit, confirmAction, copyButton, errorNotice, field, fmtDate, guardUnsaved, h, hashParam, headRow, lines, markField, MAX_TOKEN_BUDGET, modal, notice, opener, ownerNote, readOnly, safely, savedMeanwhile, showError, THEMES } from "../lib/ui.js";
import { noticeAfterResume, onlyIn, pausedExtras, pauseText, readinessBox, showReadinessIfOpen, sentences } from "../lib/readiness.js";
import { route } from "../lib/nav.js";
import { siteOrigin } from "../lib/addresses.js";
import { installation, installationLanguage, interfaceLanguages, languageBar, languageName, saveNotes, versionField, versionNotes, versionTexts, versionValue } from "../lib/languages.js";
import { showsAssistantTexts, showsWidgetTexts } from "../lib/versionRules.js";

export async function widgets(main) {
  const canWrite = allowed("config:write");
  // Deleting a widget deletes its conversations: only an Owner may.
  const canDelete = canWrite && isOwner();
  const [list, assistantsList, settings] = await Promise.all([
    api("GET", "/widgets"),
    api("GET", "/assistants"),
    // The budget that applies to widgets without their own; only roles that manage Settings may read it.
    allowed("security:manage") ? api("GET", "/settings").catch(() => null) : null,
    // The installation's languages, for the widget's language and the texts in other languages.
    installation(),
  ]);
  /** One dialog at a time on this page as shown: Edit, New, Embed and the link that opens a widget (see opener). */
  const forms = { opening: false };
  // The form opens with the widget, and the assistants it offers, as saved now: another administrator may have saved
  // them since this page loaded (an assistant made and chosen since then shows, so a save keeps it). Not once the
  // opener gave it up (the person left the page, say): the form belongs to the page it was asked on.
  const edit = async (w, signal) => {
    const [now, assistantsNow] = await Promise.all([w && api("GET", `/widgets/${w.id}`), api("GET", "/assistants")]);
    if (!signal.aborted) return widgetForm(now, assistantsNow, () => route(), settings);
  };
  // From the pause dialog of a widget without a notice for every visitor: its form, on the Notice field.
  const addTexts = (w) => opener(async (e, signal) => (await edit(w, signal))?.showNotice(), forms)();
  main.append(
    canWrite ? h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", disabled: !assistantsList.length, onclick: opener((e, signal) => edit(null, signal), forms), text: tx("New widget") })) : "",
    h(
      "div",
      { class: "card" },
      list.length
        ? h(
            "table",
            { class: "stacked" },
            headRow(tx("Name"), tx("Assistant"), tx("Allowed websites"), ""),
            h(
              "tbody",
              {},
              list.map((w) =>
                h(
                  "tr",
                  { "data-widget": w.id },
                  h(
                    "td",
                    { "data-label": tx("Name") },
                    h("strong", { dir: "auto", text: w.name }),
                    h("div", { class: "muted small mono", text: w.id }),
                    w.identitySecretUnreadable ? h("div", { class: "small bad", text: tx("Identity secret not readable: rotate it and give the new one to your site.") }) : null,
                    w.paused ? h("div", { class: "small" }, h("span", { class: "badge warn", text: tx("Paused") }), " ", h("span", { class: "muted", text: pauseText(w.paused, true, pausedExtras(w)) })) : null,
                  ),
                  h("td", { dir: "auto", "data-label": tx("Assistant"), text: assistantsList.find((a) => a.id === w.assistantId)?.name ?? w.assistantId }),
                  h("td", { class: "small", "data-label": tx("Allowed websites") }, w.allowedOrigins.length ? address(w.allowedOrigins.join(", ")) : h("span", { class: "badge bad", text: tx("none (blocked everywhere)") })),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", type: "button", onclick: opener((e, signal) => showSnippet(w, signal), forms), text: tx("Embed") }),
                    // In the widget's language, else the console's: the test page itself is in English.
                    h("a", { class: "btn", href: `/demo?widget=${encodeURIComponent(w.id)}&locale=${encodeURIComponent(w.defaultLocale ?? LANG)}`, target: "_blank", rel: "noopener", text: tx("Try") }),
                    h("button", { class: "btn", type: "button", onclick: opener((e, signal) => edit(w, signal), forms), text: canWrite ? tx("Edit") : tx("View") }),
                    canWrite ? pauseButton(w, () => backToToggle(w.id), () => addTexts(w)) : null,
                    canWrite
                      ? h("button", {
                          class: "btn danger",
                          type: "button",
                          text: tx("Rotate secret"),
                          onclick: safely(async () => {
                            if (!(await confirmAction(tx("Rotate the identity secret? User tokens signed with the old secret stop working immediately."), tx("Rotate secret")))) return;
                            const r = await api("POST", `/widgets/${w.id}/rotate-secret`);
                            if (w.identitySecretUnreadable) route();
                            modal(tx("New identity secret"), secretBox(r.identitySecret));
                          }),
                        })
                      : null,
                    canDelete
                      ? h("button", {
                          class: "btn danger",
                          type: "button",
                          text: tx("Delete"),
                          onclick: safely(async () => {
                            if (!(await confirmAction(tx("Delete widget \"{0}\"? Its conversations are deleted too.", w.name), tx("Delete")))) return;
                            await api("DELETE", `/widgets/${w.id}`);
                            route();
                          }),
                        })
                      : null,
                  ),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: assistantsList.length ? tx("No widgets yet.") : tx("Create an assistant first.") }),
      list.length > 0 && canWrite && !canDelete ? ownerNote(tx("Only an Owner can delete a widget: its conversations are deleted with it.")) : null,
    ),
  );
  // Links from the readiness check and the overview: open the widget (?open=<id>) or its readiness (?readiness=<id>), once.
  const open = list.find((w) => w.id === hashParam("open"));
  const check = list.find((w) => w.id === hashParam("readiness"));
  if (open || check) history.replaceState(null, "", "#/widgets");
  if (open) opener((e, signal) => edit(open, signal), forms)();
  else if (check) modal(tx("Readiness of {0}", check.name), readinessBox(check.id), { wide: true });
}

/**
 * After Pause or Resume in the list the page shows again (its row reads otherwise, so the page cannot tell it is the
 * same): the focus goes to that widget's Resume or Pause, unless the person moved it meanwhile.
 */
async function backToToggle(id) {
  await route();
  const at = document.activeElement;
  if (at && at !== document.body && at.id !== "page-title") return;
  document.querySelector(`section.page:not(.pending) tr[data-widget="${CSS.escape(id)}"] [data-focus-key="pause"]`)?.focus();
}

/**
 * Pause or Resume (config:write), each asked first; acts at once, apart from the widget's form (the API keeps the pause
 * out of PATCH). `done(widget)`: the widget as it is after the change. `addTexts()`: opens where its notice is written,
 * after "Pause and add a notice" in the pause dialog of a widget whose main texts have none (it pauses first). `inForm`:
 * in the widget's form, where Resume points to its fields rather than to Edit.
 */
function pauseButton(w, done, addTexts = null, inForm = false) {
  if (w.paused) {
    return h("button", {
      class: "btn",
      type: "button",
      // One toggle: Resume and Pause take each other's place, and the focus (see backToToggle and pauseBox).
      "data-focus-key": "pause",
      text: tx("Resume"),
      onclick: safely(async () => {
        const ask = tx("Resume \"{0}\"? Visitors can ask the assistant again at once; pages show the chat again within a minute.", w.name);
        // A notice stays once resumed (see noticeAfterResume): shown under the question, so a "closed" notice is not forgotten.
        if (!(await confirmAction(ask, tx("Resume"), { danger: false, details: noticeAfterResume(w, inForm) }))) return;
        done(await api("POST", `/widgets/${w.id}/resume`));
      }),
    });
  }
  return h("button", {
    class: "btn",
    type: "button",
    "data-focus-key": "pause",
    text: tx("Pause"),
    onclick: safely(async () => {
      const mode = await pauseDialog(w, Boolean(addTexts));
      if (!mode) return;
      // Paused at once, with the notice mode: visitors read that the chat is paused until the notice is saved.
      const paused = await api("POST", `/widgets/${w.id}/pause`, { mode: mode === ADD_TEXTS ? "notice" : mode });
      await done(paused);
      if (mode === ADD_TEXTS) addTexts();
    }),
  });
}

/** What the pause dialog resolves with for "Pause and add a notice": the notice mode, then the form's Notice field. */
const ADD_TEXTS = "add-texts";

/**
 * Asks what pausing does and what visitors see meanwhile (hide the chat, the default, or a notice); resolves with the mode,
 * or null. On a paused widget it changes only what visitors see (it stays paused). It says what visitors will read, from
 * the widget's main texts and the languages that have their own (see pausedExtras). When the main texts have no notice
 * and `canAdd`, the notice option offers "Pause and add a notice" (resolves ADD_TEXTS).
 */
function pauseDialog(w, canAdd = false) {
  return new Promise((resolve) => {
    let mode = null;
    const current = w.paused?.mode ?? "hide";
    const shows = pausedExtras(w);
    const noticeHint = sentences(
      shows.notice && shows.links
        ? tx("The button stays. The chat says it is paused and shows the widget's notice and links, so visitors know where else to get help.")
        : shows.notice
          ? tx("The button stays. The chat says it is paused and shows the widget's notice, so visitors know where else to get help.")
          : shows.links
            ? tx("The button stays. The chat says it is paused and shows the widget's links, so visitors know where else to get help.")
            : shows.noticeIn.length || shows.linksIn.length
              ? tx("The button stays. The chat says it is paused and to try again later: the main texts have no notice or links telling visitors where else to get help.")
              : tx("The button stays. The chat only says it is paused and to try again later: this widget has no notice or links telling visitors where else to get help."),
      ...onlyIn(shows),
    );
    const option = (value, label, hint) =>
      h("label", { class: "choice" }, h("input", { type: "radio", name: "pause-mode", value, checked: value === current }), h("span", {}, h("strong", { text: label }), h("span", { class: "small muted", text: hint })));
    // No notice every visitor reads: inside the notice option, the way to write one, the pause made first.
    const add =
      canAdd && !shows.notice
        ? h(
            "div",
            { class: "choice-more" },
            h("button", {
              class: "btn small",
              type: "button",
              text: w.paused ? tx("Add a notice") : tx("Pause and add a notice"),
              onclick: () => {
                mode = ADD_TEXTS;
                dlg.close();
              },
            }),
            // Until then, what the paused chat shows: the main texts' links, or nothing besides saying so (a language with
            // its own notice or links, named just above, shows those).
            h("span", {
              class: "small muted",
              text: shows.links
                ? tx("Until it is saved, visitors read that the chat is paused, with the widget's links.")
                : shows.noticeIn.length || shows.linksIn.length
                  ? tx("Until it is saved, the other visitors read only that the chat is paused.")
                  : tx("Until it is saved, visitors read only that the chat is paused."),
            }),
          )
        : null;
    const options = [
      option("hide", tx("Hide the chat"), tx("No chat button on your pages (pages loaded from now on, within a minute). A chat already open says it is paused at the next question.")),
      add ? h("div", { class: "choice-box" }, option("notice", tx("Show a notice instead"), noticeHint), add) : option("notice", tx("Show a notice instead"), noticeHint),
    ];
    const id = `pause-msg-${w.id}`;
    const cancel = h("button", { class: "btn", type: "button", text: tx("Cancel"), onclick: () => dlg.close() });
    const act = h("button", {
      class: w.paused ? "btn primary" : "btn danger-solid",
      type: "button",
      text: w.paused ? tx("Save") : tx("Pause"),
      onclick: () => {
        mode = dlg.querySelector("input[name=pause-mode]:checked")?.value ?? "hide";
        dlg.close();
      },
    });
    // Paused already: only what visitors see changes, so what pausing does is not said again.
    const intro = w.paused
      ? null
      : h("p", { id, text: tx("While the widget is paused, the assistant answers nobody: new questions are refused at once and reach no AI model (an answer already being written finishes, unless it then needs a tool). Conversations already with a person go on, and the team can still reply in the Inbox, also with Draft with AI. You can resume at any time.") });
    const dlg = modal(
      w.paused ? tx("Change what visitors see") : tx("Pause {0}", w.name),
      h(
        "div",
        { class: "confirm" },
        intro,
        h("fieldset", { class: "field" }, h("legend", { text: tx("What visitors see") }), h("div", { class: "choices" }, options)),
        h("div", { class: "row end", style: "margin-top:18px" }, cancel, act),
      ),
    );
    if (intro) dlg.setAttribute("aria-describedby", id);
    dlg.classList.add("narrow");
    // Leaving the page closes the dialog (see modal), which cancels.
    dlg.addEventListener("close", () => resolve(mode));
    // The way to a notice shows only while the notice option is chosen.
    if (add) {
      const follow = () => (add.hidden = dlg.querySelector("input[name=pause-mode]:checked")?.value !== "notice");
      dlg.addEventListener("change", follow);
      follow();
    }
    cancel.focus();
  });
}

/**
 * At the top of an existing widget's form: whether it is paused, with Pause or Resume. `changed(widget)` after a change;
 * `addTexts()` goes to the form's notice (see pauseButton).
 */
function pauseBox(w, changed, addTexts = null) {
  const canWrite = allowed("config:write");
  const box = h("div", { class: "pause-box" });
  const after = (now) => {
    draw(now);
    changed(now);
  };
  // Someone resumed it since this form opened: nothing changes, and the box says who and when (from the audit log,
  // when this role may read it).
  const resumedMeanwhile = async (now) => {
    const [last] = allowed("security:manage")
      ? ((await api("GET", `/audit-log?action=widgets.resume&targetId=${encodeURIComponent(now.id)}&limit=1`).catch(() => null))?.items ?? [])
      : [];
    after(now);
    told(
      last
        ? tx("{0} resumed this widget on {1}, so it is not paused any more: nothing was changed.", last.actor.name ?? last.actor.id ?? "", fmtDate(last.at))
        : tx("Someone resumed this widget meanwhile, so it is not paused any more: nothing was changed."),
    );
  };
  const told = (text) => {
    const note = notice(text);
    note.tabIndex = -1;
    box.prepend(note);
    // The button pressed is gone: the focus goes to what replaced it.
    note.focus();
  };
  const draw = (now) => {
    // The button pressed is replaced: the focus goes to the one in its place (Resume for Pause, and back).
    const had = box.contains(document.activeElement) ? (document.activeElement.dataset.focusKey ?? "pause") : null;
    box.replaceChildren(
      now.paused
        ? h(
            "div",
            { class: "notice warn row", role: "status" },
            h("span", { style: "flex:1;min-width:16rem", text: pauseText(now.paused, false, pausedExtras(now)) }),
            // What visitors see changes without resuming (no moment when questions are taken).
            canWrite
              ? h("button", {
                  class: "btn",
                  type: "button",
                  "data-focus-key": "visitors",
                  text: tx("Change what visitors see"),
                  // As the widget is now, not as the form opened; whilePaused: a resume while the dialog is open wins too.
                  onclick: safely(async () => {
                    const fresh = await api("GET", `/widgets/${now.id}`);
                    if (!fresh.paused) return resumedMeanwhile(fresh);
                    const chosen = await pauseDialog(fresh, Boolean(addTexts));
                    // Add a notice: the notice mode (unless it has it), then the form's Notice.
                    const mode = chosen === ADD_TEXTS ? "notice" : chosen;
                    if (!mode) return;
                    if (mode === fresh.paused.mode) return chosen === ADD_TEXTS ? addTexts() : undefined;
                    try {
                      after(await api("POST", `/widgets/${now.id}/pause`, { mode, whilePaused: true }));
                      if (chosen === ADD_TEXTS) addTexts();
                    } catch (err) {
                      if (err.status !== 409 || err.details?.reason !== "not_paused") throw err;
                      const again = await api("GET", `/widgets/${now.id}`);
                      if (!again.paused) return await resumedMeanwhile(again);
                      // Resumed and paused again since: that pause, as it is.
                      after(again);
                      told(tx("This widget was resumed and paused again meanwhile, so your change was not saved: this is how it is paused now."));
                    }
                  }),
                })
              : null,
            canWrite ? pauseButton(now, after, addTexts, true) : null,
          )
        : canWrite
          ? h("div", { class: "row", style: "margin-bottom:12px" }, h("span", { class: "muted small", style: "flex:1;min-width:16rem", text: tx("The chat is running. Pause it to refuse new questions at once, for example during an incident.") }), pauseButton(now, after, addTexts, true))
          : "",
    );
    if (had) (box.querySelector(`[data-focus-key="${had}"]`) ?? box.querySelector('[data-focus-key="pause"]'))?.focus();
  };
  draw(w);
  return box;
}

/**
 * A secret shown once, with what it is for and a Copy button. By default a widget's identity secret;
 * other secrets (API keys, webhook signing secrets) pass their own title and text.
 */
export function secretBox(secret, { title = tx("Identity secret (shown once)"), text = tx("Store it in your backend only. It signs the user tokens that tell the assistant who is signed in. Never put it in browser code.") } = {}) {
  return h("div", { class: "secret" }, h("strong", { text: title }), h("p", { class: "small muted", text }), h("pre", { text: secret }), copyButton(secret));
}

/** The widget's code and readiness, once read; not when `signal` (see opener) was aborted meanwhile. */
async function showSnippet(w, signal) {
  const { html } = await api("GET", `/widgets/${w.id}/snippet`);
  if (signal?.aborted) return;
  modal(
    tx("Embed {0}", w.name),
    h(
      "div",
      {},
      h("p", { text: tx("Paste before </body> on any page of an allowed website:") }),
      h("pre", { text: html }),
      copyButton(html),
      h("h3", { class: "rd-heading", text: tx("Readiness check") }),
      readinessBox(w.id),
      h(
        "details",
        { class: "fold box", style: "margin-top:14px" },
        h("summary", {}, h("strong", { text: tx("For developers") })),
        h("p", { class: "small muted", text: tx("Optional attributes: data-locale, data-position, data-preset (default, institutional, minimal, rounded), data-accent-color (a color, or \"auto\" for the site's brand color), data-mode, data-z-index, data-z-index-open, data-offset-x and data-offset-y (distance in px from the side and the bottom), data-storage (local, or session to forget the conversation when the tab is closed), data-nonce (CSP nonce for the widget's styles; default: the script's own), data-icon, data-icon-url, data-launcher-label, data-teaser, data-teaser-delay, data-open, data-launcher=\"false\". An attribute on the page wins over the settings saved here. JavaScript API: window.MAiA (open, close, toggle, ask, setContext, identify, on).") }),
      ),
    ),
  );
}

const MAX_START_LINKS = 6;

/** Design presets of the widget (theme.preset). */
const PRESETS = () => [
  ["default", tx("Default")],
  ["institutional", tx("Institutional – public administration, Bootstrap Italia look, uses the site's brand color")],
  ["minimal", tx("Minimal")],
  ["rounded", tx("Rounded")],
];

/** Icons of a start-screen link (LinkIcon); "" = none chosen, the widget shows the generic link icon. */
const LINK_ICONS = () => [
  ["", tx("Default (link)")],
  ["link", tx("Link")],
  ["doc", tx("Document")],
  ["calendar", tx("Calendar")],
  ["user", tx("User")],
  ["alert", tx("Warning")],
  ["phone", tx("Phone")],
  ["mail", tx("E-mail")],
  ["pin", tx("Place")],
];

/** A select of [value, label] pairs; a saved value outside the list is kept as an option, so it is saved back unchanged. */
export function choice(options, current) {
  const known = options.some(([v]) => v === current);
  const sel = h(
    "select",
    {},
    options.map(([v, t]) => h("option", { value: v, text: t })),
    current && !known ? h("option", { value: current, text: current }) : null,
  );
  sel.value = current ?? options[0][0];
  return sel;
}

/** Empty = null (the style's default); 0 is a value. */
const numberOrNull = (input) => (input.value.trim() === "" ? null : Number(input.value));
const textOrNull = (input) => input.value.trim() || null;

/** A select of the languages the widget has an interface for (the server's); a saved value outside the list is kept as an option. */
const localeSelect = (current) => choice([["", tx("auto (visitor's browser)")], ...interfaceLanguages()], current ?? "");

let hintIds = 0;
/** A checkbox with its explanation visible under it (and read with it by screen readers). */
function checkWithHint(input, label, hint) {
  const id = `widget-hint-${++hintIds}`;
  input.setAttribute("aria-describedby", id);
  return h("div", {}, h("label", { class: "check" }, input, label), h("p", { id, class: "muted small check-hint", text: hint }));
}

/** One explanation for a row of fields, visible under it and read with each of them. */
function rowHint(hint, ...inputs) {
  const id = `widget-hint-${++hintIds}`;
  for (const input of inputs) input.setAttribute("aria-describedby", id);
  return h("p", { id, class: "muted small", style: "margin:0", text: hint });
}

/**
 * The acknowledgement of the privacy notice before the first question (1.0.43): on or off, a text per language,
 * after how many days to ask again, and what else waits for it (1.0.46). It is an acknowledgement, not a consent.
 * Fields are named after their place in the API (theme.privacyAck.…), so a refused value is marked where it is.
 */
function privacyAckEditor(initial) {
  // The language alone, lowercase, as every text per language (the API takes pt, not pt-BR; a pt-BR visitor reads pt).
  const languageOf = (v) => v.trim().toLowerCase().split(/[-_]/)[0];
  const enabled = h("input", { type: "checkbox", checked: initial?.enabled === true, name: "theme.privacyAck.enabled" });
  const rows = h("div", { class: "link-rows" });
  const add = h("button", { type: "button", class: "btn", text: tx("Add a language") });
  const row = (lang = "", text = "") => {
    const code = h("input", { value: lang, maxlength: 35, placeholder: tx("Language, e.g. it"), "aria-label": tx("Language") });
    const body = h("textarea", { value: text, maxlength: 500, rows: 2, placeholder: tx("I have read the [privacy notice]"), "aria-label": tx("Text") });
    // Named after its place in the API, and labelled with its language in error messages.
    const sync = () => {
      const lang = languageOf(code.value);
      body.name = `theme.privacyAck.texts.${lang}`;
      body.dataset.label = lang ? `${tx("Text")} (${lang})` : tx("Text");
    };
    code.addEventListener("input", sync);
    // Shown as it is saved: pt-BR becomes pt when the field is left.
    code.addEventListener("change", () => (code.value = languageOf(code.value)));
    sync();
    const el = h(
      "div",
      { class: "ack-row" },
      code,
      body,
      h("button", {
        type: "button",
        class: "btn",
        text: "×",
        title: tx("Remove language"),
        "aria-label": tx("Remove language"),
        onclick: () => {
          el.remove();
          rows.dispatchEvent(new Event("change", { bubbles: true }));
        },
      }),
    );
    el.ackValue = () => [languageOf(code.value), body.value.trim()];
    el.ackCode = code;
    return el;
  };
  for (const [lang, text] of Object.entries(initial?.texts ?? {})) rows.append(row(lang, text));
  add.addEventListener("click", () => {
    rows.append(row());
    rows.lastElementChild?.querySelector("input")?.focus();
  });
  const reask = h("input", { type: "number", min: 1, max: 3650, value: initial?.reaskDays ?? "", placeholder: tx("Only when it changes"), name: "theme.privacyAck.reaskDays" });
  // What else waits for it besides questions, files and requests for a person (the data protection officer decides).
  const beforeBox = (value) => h("input", { type: "checkbox", value, checked: initial?.alsoBefore?.includes(value) === true, name: "theme.privacyAck.alsoBefore" });
  const before = { conversation: beforeBox("conversation"), search: beforeBox("search") };
  const alsoBefore = h(
    "fieldset",
    { class: "field" },
    h("legend", { text: tx("Also ask before") }),
    checkWithHint(before.conversation, tx("A new conversation"), tx("Matters only for other apps that use the API: the chat itself starts a conversation only with the first question or request for a person, after the acknowledgement.")),
    checkWithHint(before.search, tx("A search"), tx("The search of the chat's Help tab and searches from your site. Off: the words searched are kept for the statistics and go to the search service before the visitor confirms.")),
    h("p", { class: "muted small", style: "margin:4px 0 0", text: tx("Questions, files, requests for a person and messages to them always wait for it. Your data protection officer decides whether these two wait too; both are off by default.") }),
  );
  const textsHint = rowHint(
    tx("One text per language code (it, en, pt…, without the region). Words in [square brackets] link to the privacy notice; [words](https://…) link another page, such as the terms of use. A language without a text gets the built-in one (\"I have read the privacy notice\") in the visitor's language. To add a line, for example for minors, paste the whole text approved by your data protection officer."),
  );
  const details = h(
    "div",
    { class: "ack-details" },
    rows,
    h("div", { class: "row" }, add),
    textsHint,
    field(tx("Ask again after (days)"), reask, tx("Empty: only when the notice address or the text changes.")),
    alsoBefore,
  );
  const syncShown = () => (details.hidden = !enabled.checked);
  enabled.addEventListener("change", syncShown);
  syncShown();
  return {
    el: h(
      "div",
      {},
      checkWithHint(
        enabled,
        tx("Ask visitors to confirm they have read the privacy notice"),
        tx("Before their first question or file, and before they ask for or write to a person, visitors see a short text with the link to the privacy notice and an \"I have read\" button. It is an acknowledgement, not a consent. Asked once per visitor and widget, and again from every visitor when the notice address or any text, in any language, changes. Each conversation records when it started with the acknowledgement; the moment a visitor first gives it in their browser is not stored on the server. The AI notice stays visible under the input box. Needs the privacy notice address."),
      ),
      details,
    ),
    /** The switch: the notice address is needed while it is on. */
    toggle: enabled,
    /** The language field of a row whose language another row has (pt-BR and pt-PT are both pt), marked: one text would be lost. Else null. */
    listedTwice: () => {
      const seen = new Set();
      for (const r of rows.children) {
        const [lang] = r.ackValue();
        if (!lang) continue;
        if (seen.has(lang)) {
          // Shown even while switched off: the texts are saved all the same.
          details.hidden = false;
          markField(r.ackCode, tx("{0} is listed twice: keep it once.", lang));
          r.ackCode.focus();
          return r.ackCode;
        }
        seen.add(lang);
      }
      return null;
    },
    /** Undefined while never set and left off, so widgets that do not use it stay as they were. */
    value: () => {
      const texts = Object.fromEntries([...rows.children].map((r) => r.ackValue()).filter(([lang, text]) => lang || text));
      const reaskDays = reask.value ? Number(reask.value) : null;
      const also = Object.entries(before).flatMap(([k, box]) => (box.checked ? [k] : []));
      if (!initial && !enabled.checked && !Object.keys(texts).length && reaskDays === null && !also.length) return undefined;
      // Sent only when set, or set before: a widget saved without it stays as it was.
      return { enabled: enabled.checked, texts, reaskDays, ...(also.length || initial?.alsoBefore ? { alsoBefore: also } : {}) };
    },
  };
}

/**
 * One row per start-screen link (label, address, optional description, icon); other keys of a saved link are kept.
 * A version's links (`language`) are named under texts.<language>.links and have their own hint.
 */
function linksEditor(initial, { language = null, hint = tx("Up to 6, e.g. your help center, status page or contact form. Empty rows are ignored.") } = {}) {
  const prefix = language ? `texts.${language}.links` : "theme.links";
  const rows = h("div", { class: "link-rows" });
  const add = h("button", { type: "button", class: "btn", text: tx("Add link") });
  const sync = () => {
    add.disabled = rows.children.length >= MAX_START_LINKS;
  };
  const row = (l = {}) => {
    const label = h("input", { value: l.label ?? "", maxlength: 60, placeholder: tx("Label"), "aria-label": tx("Label"), dir: "auto", lang: language ?? undefined });
    const url = h("input", { type: "url", value: l.url ?? "", placeholder: "https://…", "aria-label": tx("Address") });
    const description = h("input", { value: l.description ?? "", maxlength: 140, placeholder: tx("Short description (optional)"), "aria-label": tx("Short description (optional)"), dir: "auto", lang: language ?? undefined });
    const icon = choice(LINK_ICONS(), l.icon ?? "");
    icon.setAttribute("aria-label", tx("Icon"));
    const el = h(
      "div",
      { class: "link-row" },
      label,
      url,
      description,
      icon,
      h("button", {
        type: "button",
        class: "btn",
        text: "×",
        title: tx("Remove link"),
        "aria-label": tx("Remove link"),
        onclick: () => {
          el.remove();
          // A removed link is an unsaved change (the row itself is gone, so the list reports it).
          rows.dispatchEvent(new Event("change", { bubbles: true }));
          sync();
        },
      }),
    );
    // An icon never set stays unset (undefined is left out of the JSON).
    el.linkValue = () => ({ ...l, label: label.value.trim(), url: url.value.trim(), description: description.value.trim() || null, icon: icon.value || (l.icon === undefined ? undefined : null) });
    return el;
  };
  for (const l of initial.slice(0, MAX_START_LINKS)) rows.append(row(l));
  add.addEventListener("click", () => {
    if (rows.children.length < MAX_START_LINKS) rows.append(row());
    sync();
    rows.lastElementChild?.querySelector("input")?.focus();
  });
  sync();
  return {
    el: h(
      "fieldset",
      { class: "box" },
      h("legend", { text: tx("Links on the start screen") }),
      rows,
      h("div", { class: "row" }, add),
      h("span", { class: "hint" }, hint),
    ),
    /** The labels of the links filled in, for the hint of a version. */
    labels: () => [...rows.children].map((r) => r.linkValue()).filter((l) => l.label || l.url).map((l) => l.label || l.url),
    /**
     * Rows with neither a label nor an address are dropped; half-filled rows reach the API and fail
     * validation there. Each kept row's fields are named after their place in the list (theme.links.N.…), so errors land on them.
     */
    value: () => {
      const kept = [...rows.children].filter((r) => {
        const l = r.linkValue();
        return l.label || l.url;
      });
      kept.forEach((r, i) =>
        r.querySelectorAll("input, select").forEach((el, j) => {
          const part = ["label", "url", "description", "icon"][j];
          el.name = `${prefix}.${i}.${part}`;
          // A version's fields say their language in error messages.
          if (language) {
            const n = i + 1;
            const what = part === "url" ? tx("Start screen link {0}: address", n) : part === "label" ? tx("Start screen link {0}: label", n) : tx("Start screen link {0}", n);
            el.dataset.label = tx("{0} ({1})", what, languageName(language));
          }
        }),
      );
      return kept.map((r) => r.linkValue());
    },
  };
}

/** First choice of the layout variants: nothing saved, the style decides. */
const AS_STYLE = () => ["", tx("As in the style")];

/** Built-in icons of the button and the header (WidgetIcon). */
const BUILT_IN_ICONS = () => [
  ["chat", tx("Chat bubble")],
  ["help", tx("Question mark")],
  ["support", tx("Headset")],
  ["sparkle", tx("Sparkle")],
];
/** Panel backgrounds of the widget (packages/widget/src/styles.ts), light and dark theme. */
const WIDGET_BG = { light: "#ffffff", dark: "#17181b" };
/** A picture frame, for an image at an address: the console loads only its own images (CSP). */
const IMAGE_GLYPH =
  '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="M4 18l5-5 3 3 3-3 5 5"/></svg>';

// The widget's built-in icons and text colours (built with the widget), loaded once; null when the bundle is missing.
let lookModule;
const loadLook = () => (lookModule ??= import("/widget/look.js").catch(() => null));

/** The icon choice of a saved theme: the organization logo, an image at an address, or a built-in icon. */
const iconChoice = (t) => (t.icon === "brand" ? "brand" : t.iconUrl ? "url" : (t.icon ?? "chat"));

/**
 * Icon choice, contrast warnings for the accent colour and a preview of the button and the header,
 * kept in step with the form. `value()` gives the theme's icon and iconUrl to save.
 */
function widgetLook(f, t, assistantsList) {
  const logo = currentBrand().logo;
  const ratio = (n) => new Intl.NumberFormat(LANG, { maximumFractionDigits: 1 }).format(n);
  const id = () => `widget-hint-${++hintIds}`;
  const textWarn = h("p", { class: "notice warn small", id: id() });
  const darkWarn = h("p", { class: "notice warn small", id: id() });
  const brandNote = h("p", { id: id() });
  const urlField = field(tx("Image address"), f.iconUrl, tx("A square image at an https:// address. If it cannot be loaded (for example, the website blocks images from other addresses), the widget shows the built-in icon."));
  const movingField = field(
    tx("Moving image (optional)"),
    f.iconUrlAnimated,
    tx("An https:// address of the same picture in motion, played once (for example an animated WebP). The button plays it for 5 seconds when the page opens, with the hint and on hover; once a hint has shown in the visit, or the visitor has opened the chat, later pages show the still image, as for visitors who reduce motion; without a hint it plays on every page until the chat is opened."),
  );
  const shapeField = field(tx("Button shape"), f.launcherShape);
  const labelHelp = h("span");
  const stage = h("div", { class: "wl", "aria-hidden": "true" });
  const caption = h("p", { class: "small muted", text: tx("The image at the address is not shown in this preview.") });
  let look = null;

  function update() {
    const choice = f.icon.value;
    const accent = f.accent.value;
    const preset = f.preset.value;
    const mode = f.mode.value;
    // The colours the widget will use: the Institutional style darkens the accent for white text.
    const used = preset === "institutional" && look ? look.accessibleAccent(accent) : accent;
    const text = look ? look.contrastText(used) : contrast(used, "#ffffff") >= 4.5 ? "#ffffff" : "#000000";

    // White text on the accent is the same ratio as the accent on the white panel.
    const onWhite = contrast(accent, WIDGET_BG.light);
    textWarn.hidden = preset === "institutional" || onWhite >= 4.5;
    textWarn.textContent = tx("White text on this color has a contrast of only {0}:1; at least 4.5:1 is recommended. The widget stays readable by itself: it writes dark text on buttons in this color and uses a darker shade for links. For white text, choose a darker color.", ratio(onWhite));
    // Dark theme: text in the accent is made lighter by the widget; outlines and highlights need 3:1 (WCAG non-text contrast).
    const onDark = contrast(used, WIDGET_BG.dark);
    darkWarn.hidden = mode === "light" || onDark >= 3;
    darkWarn.textContent = tx("On the dark theme this color has a contrast of only {0}:1 with the background, so outlines and highlights in this color are hard to see; at least 3:1 is needed. Choose a lighter color, or set the theme to Light.", ratio(onDark));
    const warned = [textWarn, darkWarn].filter((p) => !p.hidden).map((p) => p.id).join(" ");
    if (warned) f.accent.setAttribute("aria-describedby", warned);
    else f.accent.removeAttribute("aria-describedby");

    urlField.hidden = choice !== "url";
    f.iconUrl.required = choice === "url";
    // A moving image stands in for a still one only.
    movingField.hidden = choice !== "url" && choice !== "brand";
    caption.hidden = choice !== "url";
    brandNote.hidden = choice !== "brand";
    brandNote.className = logo ? "small muted" : "notice warn small";
    brandNote.textContent = logo
      ? tx("The logo set in Settings → Console look. This server provides it to the widget, so there is nothing to publish elsewhere. A new logo reaches the widget within a few minutes.")
      : tx("No logo is set in Settings → Console look yet, so the widget shows the chat bubble. Add a logo there and the widget uses it.");
    if (choice === "brand") f.icon.setAttribute("aria-describedby", brandNote.id);
    else f.icon.removeAttribute("aria-describedby");

    // Preview: the header avatar and the floating button, drawn as the widget draws them.
    const image = (choice === "brand" && logo) || choice === "url";
    const picture = (size) => {
      if (choice === "brand" && logo) {
        // A logo that is not square shows whole inside the ring, its corners on the inner circle, as in the widget.
        const img = h("img", { src: logo, alt: "", width: size, height: size });
        img.onload = () => {
          const m = Math.min(img.naturalWidth, img.naturalHeight) / Math.max(img.naturalWidth, img.naturalHeight);
          img.classList.toggle("fit", m < 0.95);
          img.style.setProperty("--wl-fit", (1 / Math.hypot(1, m)).toFixed(3));
        };
        return img;
      }
      const span = h("span", { class: "wl-icon" });
      // Unknown names (and "brand" without a logo) are the chat bubble in the widget too.
      span.innerHTML = choice === "url" ? IMAGE_GLYPH : (look?.iconSvg(choice, size) ?? "");
      return span;
    };
    const label = look ? look.shortLabel(f.launcherLabel.value) : f.launcherLabel.value.trim();
    const name = assistantsList.find((a) => a.id === f.assistantId.value)?.name || tx("Assistant");
    // The button's style: without one, a pill with the button text, else round. A pill or a bubble without text shows the built-in name.
    const style = f.launcherStyle.value || (label ? "pill" : "icon");
    // What the button text does, and the shape, for the style chosen (a picture is always round).
    const picturing = style === "avatar" || style === "avatar-capsule";
    shapeField.hidden = picturing;
    labelHelp.textContent =
      style === "avatar-capsule"
        ? tx("Shown in a bubble beside the picture, e.g. \"Ask us\". On a narrow screen it can take two lines.")
        : f.launcherStyle.value === "icon" || style === "avatar"
          ? tx("Not shown on a round button or a picture: it names the button for screen readers, e.g. \"Ask us\".")
          : tx("Shown next to the icon, e.g. \"Ask us\". Makes the button easier to notice.");
    const words = style === "pill" || style === "avatar-capsule" ? label || tx("Virtual assistant") : "";
    const iconSize = style === "avatar" || style === "avatar-capsule" ? (image ? 56 : 30) : words ? 22 : 30;
    const button = h(
      "div",
      // Beside the picture, the text is on the page's side: on its right in the bottom left corner.
      { class: `wl-launcher ${style}${f.launcherShape.value === "square" && !picturing ? " square" : ""}${image ? " img" : ""}${f.position.value === "bottom-left" ? " left" : ""}` },
      style === "avatar-capsule" ? h("span", { class: "wl-disc" }, picture(iconSize)) : picture(iconSize),
      words ? h("span", { class: "wl-words", text: words }) : null,
    );
    stage.style.cssText = `--wl-accent:${used};--wl-text:${text};--wl-size:${f.launcherSize.value || 56}px`;
    stage.replaceChildren(
      h(
        "div",
        { class: `wl-head${mode === "dark" ? " dark" : ""}${preset === "institutional" ? " solid" : ""}` },
        h("span", { class: `wl-avatar${image ? " img" : ""}` }, picture(image ? 28 : 18)),
        h("span", { class: "wl-name", text: name }),
      ),
      button,
    );
  }
  for (const el of [f.icon, f.preset, f.mode, f.launcherShape, f.launcherStyle, f.launcherSize, f.position, f.assistantId]) el.addEventListener("change", update);
  for (const el of [f.accent, f.iconUrl, f.launcherLabel]) el.addEventListener("input", update);
  update();
  loadLook().then((m) => {
    look = m;
    update();
  });

  return {
    warnings: [textWarn, darkWarn],
    box: h(
      "fieldset",
      { class: "box" },
      h("legend", { text: tx("Icon of the button and the header") }),
      h(
        "div",
        { class: "two" },
        h("div", { class: "wl-col" }, field(tx("Icon"), f.icon), brandNote, urlField, movingField),
        h("div", { class: "wl-col" }, h("p", { class: "small muted", text: tx("Preview") }), stage, caption),
      ),
      h("div", { class: "two" }, field(tx("Button text"), f.launcherLabel, labelHelp), shapeField),
      h(
        "div",
        { class: "two" },
        field(
          tx("Button style"),
          f.launcherStyle,
          tx("Picture: the icon or image fills a round button with a ring in the accent color. Picture with text: the button text in a bubble beside it. Without button text, a pill or a bubble shows the built-in name in the visitor's language."),
        ),
        field(tx("Button size"), f.launcherSize),
      ),
    ),
    /** An image at an address keeps the saved built-in icon, shown when the image cannot be loaded. A moving image only with a still one. */
    value: () => {
      const choice = f.icon.value;
      const iconUrlAnimated = choice === "url" || choice === "brand" ? (textOrNull(f.iconUrlAnimated) ?? undefined) : undefined;
      if (choice !== "url") return { icon: choice, iconUrl: null, iconUrlAnimated };
      return { icon: t.icon && t.icon !== "brand" ? t.icon : "chat", iconUrl: textOrNull(f.iconUrl), iconUrlAnimated };
    },
  };
}

/** What the hint of a version's field says when the main text is empty and visitors read a built-in one. */
const BUILT_IN = () => tx("Main text: the built-in one, in the visitor's language.");

/**
 * The widget's texts in other languages: the language bar over the main texts (`main`), a tab per version with
 * the same texts, and the notes for Save. Fields are named after their place in the API (texts.<language>.…).
 */
function widgetTexts(f, w, assistantsList, main) {
  const saved = w?.texts ?? {};
  const version = (code) => {
    const s = saved[code] ?? {};
    // A text of the version, with the main field it stands for; addresses are not texts a version must have.
    const text = (key, label, mainInput, { max, area = false, address = false, builtIn = null, counts } = {}) => {
      const control = area
        ? h("textarea", { value: s[key] ?? "", maxlength: max, rows: 2 })
        : h("input", { value: s[key] ?? "", ...(address ? { type: "url", placeholder: "https://…" } : { maxlength: max }) });
      return versionField(code, {
        label,
        control,
        path: `texts.${code}.${key}`,
        value: () => control.value.trim() || undefined,
        main: () => mainInput.value.trim(),
        builtIn,
        ...(address ? { lead: tx("Main address:"), none: tx("Main address: none."), counts: () => false } : { counts }),
      });
    };
    const signedIn = () => f.access.value === "signed-in";
    const fields = {
      launcherLabel: text("launcherLabel", tx("Button text"), f.launcherLabel, { max: 40 }),
      teaser: text("teaser", tx("Hint message"), f.teaser, { max: 140 }),
      subtitle: text("subtitle", tx("Subtitle"), f.subtitle, { max: 80 }),
      intro: text("intro", tx("Introduction"), f.intro, { max: 300, area: true }),
      suggestionsTitle: text("suggestionsTitle", tx("Heading of the suggested questions"), f.suggestionsTitle, { max: 60, builtIn: BUILT_IN() }),
      linksTitle: text("linksTitle", tx("Heading of the links"), f.linksTitle, { max: 60, builtIn: BUILT_IN() }),
      notice: text("notice", tx("Notice"), f.notice, { max: 200 }),
      noticeUrl: text("noticeUrl", tx("Notice link (optional)"), f.noticeUrl, { address: true }),
      privacyUrl: text("privacyUrl", tx("Privacy notice (optional)"), f.privacyUrl, { address: true }),
      signInUrl: text("signInUrl", tx("Sign-in page address"), f.signInUrl, { address: true }),
      signInMessage: text("signInMessage", tx("Message for visitors who are not signed in"), f.signInMessage, { max: 200, builtIn: BUILT_IN(), counts: () => signedIn() && !!f.signInMessage.value.trim() }),
    };
    // Links: the version's list replaces the main one; empty, the main links are shown.
    const linkHint = h("span", {});
    const linkList = linksEditor(s.links ?? [], { language: code, hint: linkHint });
    fields.links = {
      value: () => {
        const links = linkList.value();
        return links.length ? links : undefined;
      },
      missing: () => f.links.labels().length > 0 && !linkList.labels().length,
      refresh: () => {
        const labels = f.links.labels();
        linkHint.textContent = labels.length ? tx("Empty: the main links are shown ({0}).", labels.join(", ")) : tx("Main links: none.");
      },
    };
    const signIn = h("div", { class: "two" }, fields.signInUrl.el, fields.signInMessage.el);
    return {
      el: [
        h("div", { class: "two" }, fields.launcherLabel.el, fields.teaser.el),
        fields.subtitle.el,
        fields.intro.el,
        h("div", { class: "two" }, fields.suggestionsTitle.el, fields.linksTitle.el),
        h("div", { class: "two" }, fields.notice.el, fields.noticeUrl.el),
        fields.privacyUrl.el,
        linkList.el,
        signIn,
      ],
      missing: () => Object.values(fields).filter((x) => x.missing()).length,
      onScreen: () => showsWidgetTexts(versionValue(s, fields)),
      refresh: (lang) => {
        for (const x of Object.values(fields)) x.refresh(lang);
        // As in the main texts: the sign-in texts matter only for a widget for signed-in people.
        signIn.hidden = !signedIn();
      },
      value: () => versionValue(s, fields),
    };
  };
  const bar = languageBar({
    legend: tx("Texts for visitors"),
    main,
    codes: Object.keys(saved),
    mainLanguage: () => f.locale.value || null,
    version,
  });
  /** What to check before saving, in the form as it is now (the readiness check says the same of what is saved, as advice). */
  const notes = () => {
    const lang = f.locale.value || null;
    const versions = bar.versions();
    const assistant = assistantsList.find((a) => a.id === f.assistantId.value);
    const out = [];
    if (!lang && ([...versions.values()].some((v) => v.onScreen()) || Object.values(assistant?.texts ?? {}).some(showsAssistantTexts))) out.push(tx("Choose the Default UI language: with texts in other languages, “auto” cannot say which language the main texts are in."));
    if (lang && versions.has(lang)) out.push(tx("{0} is the language of the main texts, so its own texts are not used.", languageName(lang)));
    out.push(...versionNotes([...versions].filter(([code]) => code !== lang)));
    // The assistant's main texts in another language, and no version in this widget's: they show under its interface.
    const W = lang ?? installationLanguage();
    const A = assistant?.mainLanguage;
    if (A && W && A !== W && !showsAssistantTexts(assistant.texts?.[W])) out.push(tx("The assistant's texts are in {0} and it has none in {1}: this widget shows them in {0}.", languageName(A), languageName(W)));
    return out;
  };
  return { bar, notes };
}

function widgetForm(w, assistantsList, done, settings = null) {
  const canWrite = allowed("config:write");
  const t = w?.theme ?? {};
  // What an empty budget means: the Settings value, else the server's default (null = no limit).
  const shared = settings ? (settings.dailyTokenBudget ?? settings.serverDefaults?.dailyTokenBudget ?? null) : undefined;
  const f = {
    name: h("input", { value: w?.name ?? "", required: true, maxlength: 100 }),
    assistantId: h("select", {}, assistantsList.map((a) => h("option", { value: a.id, text: a.name }))),
    origins: h("textarea", { value: (w?.allowedOrigins ?? [location.origin]).join("\n"), rows: 3 }),
    access: choice([["everyone", tx("All visitors")], ["signed-in", tx("Only people signed in to the site")]], w?.access ?? "everyone"),
    signInUrl: h("input", { type: "url", value: w?.signInUrl ?? "", placeholder: "https://…" }),
    signInMessage: h("input", { value: w?.signInMessage ?? "", maxlength: 200, placeholder: tx("To use the assistant, sign in to the site.") }),
    preset: choice(PRESETS(), t.preset ?? "default"),
    accent: h("input", { type: "color", value: t.accentColor ?? "#2563eb" }),
    mode: choice(Object.entries(THEMES()), t.mode ?? "auto"),
    position: choice([["bottom-right", tx("Bottom right")], ["bottom-left", tx("Bottom left")]], t.position ?? "bottom-right"),
    radius: h("input", { type: "number", min: 0, max: 24, value: String(t.radius ?? 16) }),
    feedbackStyle: choice([AS_STYLE(), ["icons", tx("Icons")], ["text", tx("Text (\"Was this answer helpful? Yes / No\")")]], t.feedbackStyle ?? ""),
    messageMeta: choice([AS_STYLE(), ["none", tx("Time only")], ["name-time", tx("Name and time")]], t.messageMeta ?? ""),
    sections: choice([AS_STYLE(), ["true", tx("Yes")], ["false", tx("No")]], typeof t.sections === "boolean" ? String(t.sections) : ""),
    icon: choice([...BUILT_IN_ICONS(), ["brand", tx("Organization logo (from Console look)")], ["url", tx("Image at an address")]], iconChoice(t)),
    launcherShape: choice([AS_STYLE(), ["circle", tx("Round")], ["square", tx("Square")]], t.launcherShape ?? ""),
    iconUrl: h("input", { type: "url", value: t.iconUrl ?? "", placeholder: "https://…/logo.svg" }),
    launcherLabel: h("input", { value: t.launcherLabel ?? "", maxlength: 40, placeholder: tx("none (icon only)") }),
    launcherStyle: choice(
      [
        ["", tx("Round, or a pill with the button text")],
        ["icon", tx("Round")],
        ["pill", tx("Pill with text")],
        ["avatar", tx("Picture")],
        ["avatar-capsule", tx("Picture with text")],
      ],
      t.launcherStyle ?? "",
    ),
    launcherSize: choice([["", tx("Standard (56 px)")], ["64", tx("Large (64 px)")], ["72", tx("Extra large (72 px)")]], t.launcherSize ? String(t.launcherSize) : ""),
    iconUrlAnimated: h("input", { type: "url", value: t.iconUrlAnimated ?? "", placeholder: "https://…/avatar.webp" }),
    teaser: h("input", { value: t.teaser ?? "", maxlength: 140, placeholder: tx("none") }),
    teaserDelay: h("input", { type: "number", min: 0, max: 120, value: String(t.teaserDelay ?? 8) }),
    teaserMode: choice([["", tx("Once per visit")], ["rotate", tx("With the suggested questions, in turn")]], t.teaserMode === "rotate" ? "rotate" : ""),
    teaserOnHover: h("input", { type: "checkbox", checked: t.teaserOnHover === true }),
    zIndex: h("input", { type: "number", min: 0, max: 2147483647, value: t.zIndex ?? "", placeholder: tx("As in the style") }),
    zIndexOpen: h("input", { type: "number", min: 0, max: 2147483647, value: t.zIndexOpen ?? "", placeholder: tx("As in the style") }),
    offsetX: h("input", { type: "number", min: 0, max: 400, value: t.offsetX ?? "", placeholder: tx("As in the style") }),
    offsetY: h("input", { type: "number", min: 0, max: 400, value: t.offsetY ?? "", placeholder: tx("As in the style") }),
    subtitle: h("input", { value: t.subtitle ?? "", maxlength: 80, placeholder: tx("none") }),
    intro: h("textarea", { value: t.intro ?? "", maxlength: 300, rows: 2, placeholder: tx("none") }),
    suggestionsTitle: h("input", { value: t.suggestionsTitle ?? "", maxlength: 60, placeholder: tx("Frequently asked questions") }),
    linksTitle: h("input", { value: t.linksTitle ?? "", maxlength: 60, placeholder: tx("Online services") }),
    notice: h("input", { value: t.notice ?? "", maxlength: 200, placeholder: tx("none") }),
    noticeUrl: h("input", { type: "url", value: t.noticeUrl ?? "", placeholder: "https://…" }),
    privacyUrl: h("input", { type: "url", value: t.privacyUrl ?? "", placeholder: "https://…" }),
    links: linksEditor(t.links ?? []),
    privacyAck: privacyAckEditor(t.privacyAck),
    // A new widget speaks the installation's language (the API's default stays "auto").
    locale: localeSelect(w ? w.defaultLocale : installationLanguage()),
    budget: h("input", {
      type: "number",
      min: 1,
      max: MAX_TOKEN_BUDGET,
      step: 1,
      value: w?.dailyTokenBudget ?? "",
      placeholder: shared === undefined ? tx("As in Settings") : shared === null ? tx("No daily limit.") : tx("As in Settings: {0}", shared.toLocaleString(LANG)),
    }),
    feedback: h("input", { type: "checkbox", checked: w ? w.features.feedback : true }),
    sources: h("input", { type: "checkbox", checked: w ? w.features.sources : true }),
    history: h("input", { type: "checkbox", checked: w ? w.features.history : true }),
    storage: choice([["local", tx("In the browser (also after closing)")], ["session", tx("Only in the open tab")]], w?.features.storage ?? "local"),
    voice: h("input", { type: "checkbox", checked: w ? w.features.voice : false }),
    attachments: h("input", { type: "checkbox", checked: w ? w.features.attachments : false }),
    helpCenter: h("input", { type: "checkbox", checked: w ? w.features.helpCenter : false }),
  };
  // An assistant the list lacks (chosen since it was read): offered by its id, so a save keeps it, not the first one.
  if (w && !assistantsList.some((a) => a.id === w.assistantId)) f.assistantId.append(h("option", { value: w.assistantId, text: w.assistantId }));
  f.assistantId.value = w?.assistantId ?? assistantsList[0]?.id;
  const look = widgetLook(f, t, assistantsList);
  // What the hint message does, for how the hint shows.
  const teaserHelp = h("span");
  const helpTeaser = () => {
    const rotate = f.teaserMode.value === "rotate";
    const hover = f.teaserOnHover.checked;
    teaserHelp.textContent = rotate
      ? hover
        ? tx("The first line of the rotating hint (on the first page of the visit only), and the message shown while the pointer is on the button or it has the keyboard focus, e.g. \"Questions about your bill? Ask me.\"")
        : tx("The first line of the rotating hint, before the suggested questions, e.g. \"Questions about your bill? Ask me.\" It rotates on the first page of the visit only; closing it or opening the chat stops it.")
      : hover
        ? tx("Appears next to the button once per visit, and while the pointer is on the button or it has the keyboard focus, e.g. \"Questions about your bill? Ask me.\" Closing it or opening the chat hides it.")
        : tx("Appears next to the button once per visit, e.g. \"Questions about your bill? Ask me.\" Closing it or opening the chat hides it.");
  };
  f.teaserMode.addEventListener("change", helpTeaser);
  f.teaserOnHover.addEventListener("change", helpTeaser);
  helpTeaser();
  // The sign-in page and message matter only when the assistant is for signed-in people.
  const signIn = h(
    "div",
    { class: "two" },
    field(tx("Sign-in page address"), f.signInUrl, tx("Where visitors who are not signed in can sign in. Empty: the message has no button.")),
    field(tx("Message for visitors who are not signed in"), f.signInMessage, tx("Empty: the built-in text, in the visitor's language.")),
  );
  const syncAccess = () => (signIn.hidden = f.access.value !== "signed-in");
  f.access.addEventListener("change", syncAccess);
  syncAccess();
  // The privacy notice address is optional until visitors are asked to confirm they have read it.
  const privacyNotice = field(tx("Privacy notice (optional)"), f.privacyUrl, tx("The address of your privacy notice. The chat links it at the bottom as \"Privacy notice\"."));
  const syncPrivacyNotice = () => {
    const needed = f.privacyAck.toggle.checked;
    privacyNotice.firstChild.textContent = f.privacyUrl.dataset.label = needed ? tx("Privacy notice") : tx("Privacy notice (optional)");
    f.privacyUrl.setAttribute("aria-required", String(needed));
  };
  f.privacyAck.toggle.addEventListener("change", syncPrivacyNotice);
  syncPrivacyNotice();
  // Each control is named after its place in the API, so a refused value is marked where it is.
  const PATHS = { origins: "allowedOrigins", locale: "defaultLocale", budget: "dailyTokenBudget", accent: "theme.accentColor", storage: "features.storage" };
  const FEATURES = ["feedback", "sources", "history", "voice", "attachments", "helpCenter"];
  const TOP = ["name", "assistantId", "access", "signInUrl", "signInMessage"];
  for (const [k, el] of Object.entries(f)) {
    if (el instanceof HTMLElement) el.name = PATHS[k] ?? (TOP.includes(k) ? k : FEATURES.includes(k) ? `features.${k}` : `theme.${k}`);
  }
  // After "Pause and add a notice": the notice is the start screen's too, so it stays once the widget is resumed.
  const noticeStays = h("span", { class: "hint", hidden: true, text: tx("It stays visible after you resume too: remove it when you are done.") });
  const noticeField = field(tx("Notice"), f.notice, tx("Shown at the top of the start screen, e.g. a service outage or holiday opening hours."));
  noticeField.append(noticeStays);
  // The visitor texts of the start screen and header in the widget's language, then a tab per other language.
  const texts = widgetTexts(f, w, assistantsList, [
    h("div", { class: "two" }, field(tx("Default UI language"), f.locale, tx("The chat's language when the site does not set one, and the language of the texts below."))),
    field(tx("Subtitle"), f.subtitle, tx("A line under the chat title, e.g. the name of your organization.")),
    field(tx("Introduction"), f.intro, tx("A paragraph under the greeting, e.g. what the assistant can help with.")),
    h("div", { class: "two" }, field(tx("Heading of the suggested questions"), f.suggestionsTitle), field(tx("Heading of the links"), f.linksTitle)),
    rowHint(tx("Shown only with start screen headings (Institutional style, or Start screen headings: Yes). Empty: the built-in heading, in the visitor's language."), f.suggestionsTitle, f.linksTitle),
    h("div", { class: "two" }, noticeField, field(tx("Notice link (optional)"), f.noticeUrl)),
    privacyNotice,
    f.privacyAck.el,
    f.links.el,
  ]);
  // The texts in other languages as the form opened them. Left so, a save does not send them: versions someone else
  // saved meanwhile are kept (the API keeps what is not sent).
  const openedTexts = w && JSON.stringify(versionTexts(texts.bar.versions()));
  // The widget as this form started from it: a save over a newer one asks first (the API keeps the last save).
  let baseUpdated = w?.updatedAt;
  const notes = saveNotes();
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) => busySubmit(e, async () => {
        msg.replaceChildren();
        const origins = allowedSites(f.origins);
        if (!origins) return;
        // A language listed twice is marked on the main texts' tab: shown, also when another language's tab is open.
        const twice = f.privacyAck.listedTwice();
        if (twice) return texts.bar.reveal(twice);
        const body = {
          name: f.name.value.trim(),
          assistantId: f.assistantId.value,
          allowedOrigins: origins,
          // PATCH replaces theme and features as a whole: start from the saved ones, so fields this form
          // does not show are sent back unchanged. An undefined value is left out (the style decides).
          theme: {
            ...w?.theme,
            preset: f.preset.value,
            accentColor: f.accent.value,
            mode: f.mode.value,
            position: f.position.value,
            radius: Number(f.radius.value),
            feedbackStyle: f.feedbackStyle.value || undefined,
            messageMeta: f.messageMeta.value || undefined,
            sections: f.sections.value ? f.sections.value === "true" : undefined,
            ...look.value(),
            launcherShape: f.launcherShape.value || undefined,
            launcherLabel: textOrNull(f.launcherLabel),
            // The button settings of 1.0.47: left out at their defaults, so the widget stays as it was.
            launcherStyle: f.launcherStyle.value || undefined,
            launcherSize: f.launcherSize.value ? Number(f.launcherSize.value) : undefined,
            teaser: textOrNull(f.teaser),
            teaserDelay: Number(f.teaserDelay.value) || 0,
            teaserMode: f.teaserMode.value || undefined,
            teaserOnHover: f.teaserOnHover.checked || undefined,
            zIndex: numberOrNull(f.zIndex),
            zIndexOpen: numberOrNull(f.zIndexOpen),
            offsetX: numberOrNull(f.offsetX),
            offsetY: numberOrNull(f.offsetY),
            subtitle: textOrNull(f.subtitle),
            intro: textOrNull(f.intro),
            suggestionsTitle: textOrNull(f.suggestionsTitle),
            linksTitle: textOrNull(f.linksTitle),
            notice: textOrNull(f.notice),
            noticeUrl: textOrNull(f.noticeUrl),
            privacyUrl: textOrNull(f.privacyUrl),
            privacyAck: f.privacyAck.value(),
            links: f.links.value(),
          },
          defaultLocale: f.locale.value || null,
          texts: versionTexts(texts.bar.versions()),
          dailyTokenBudget: f.budget.value ? Number(f.budget.value) : null,
          access: f.access.value,
          signInUrl: textOrNull(f.signInUrl),
          signInMessage: textOrNull(f.signInMessage),
          features: {
            ...w?.features,
            feedback: f.feedback.checked,
            sources: f.sources.checked,
            history: f.history.checked,
            storage: f.storage.value,
            voice: f.voice.checked,
            attachments: f.attachments.checked,
            helpCenter: f.helpCenter.checked,
          },
        };
        if (JSON.stringify(body.texts) === openedTexts) delete body.texts;
        try {
          if (w) {
            const now = await savedMeanwhile(`/widgets/${w.id}`, (n) => n.updatedAt === baseUpdated, {
              ask: tx("Someone else saved this widget meanwhile: reload to see their changes. If you save now, your version replaces theirs."),
              notSaved: tx("Not saved. To see the other changes, close this window and open the widget again."),
            }, msg);
            if (!now) return;
            baseUpdated = now.updatedAt;
          }
          const r = await api(w ? "PATCH" : "POST", w ? `/widgets/${w.id}` : "/widgets", body);
          dlg.close();
          done();
          if (!w) {
            modal(
              tx("Widget created"),
              h("div", {}, h("p", { text: tx("Embed snippet:") }), h("pre", { text: r.embedSnippet }), copyButton(r.embedSnippet), secretBox(r.identitySecret), h("h3", { class: "rd-heading", text: tx("Readiness check") }), readinessBox(r.widget.id)),
              { wide: true },
            );
          } else showReadinessIfOpen({ widgetId: w.id }).catch(showError);
        } catch (err) {
          msg.replaceChildren(errorNotice(err, form));
          // A refused text of another language: its tab is shown.
          texts.bar.reveal(form.querySelector('[aria-invalid="true"]'));
        }
      }),
    },
    h("div", { class: "two" }, field(tx("Name"), f.name), field(tx("Assistant"), f.assistantId)),
    field(tx("Allowed websites"), f.origins, tx("One website per line, e.g. https://www.example.com (https:// is added when missing); https://*.example.com covers its subdomains. Use * alone only for testing.")),
    field(
      tx("Who can use the assistant"),
      f.access,
      tx("Only people signed in to the site: the assistant answers only visitors your site has identified (MAiA.identify); the others see a short message with a button to your sign-in page and cannot ask questions. This limits traffic and model costs. Information meant for the public should normally stay open to all visitors."),
    ),
    signIn,
    field(tx("Style"), f.preset, tx("Fonts, shapes and layout of the chat. The settings below apply on top of it; corner radius applies to the Default style only.")),
    h(
      "div",
      { class: "two" },
      h(
        "div",
        { class: "wl-col" },
        field(tx("Accent color"), f.accent, tx("The Institutional style takes the color from the site when the site declares one, and uses this one otherwise. The other styles always use this color, unless the embed code has data-accent-color=\"auto\".")),
        look.warnings,
      ),
      field(tx("Theme"), f.mode),
    ),
    h("div", { class: "two" }, field(tx("Corner radius"), f.radius), field(tx("Answer rating"), f.feedbackStyle, tx("Used when Feedback buttons is checked below."))),
    h(
      "div",
      { class: "two" },
      field(tx("Line under messages"), f.messageMeta, tx("The line under the visitor's messages. Answers and replies always show who wrote them.")),
      field(tx("Start screen headings"), f.sections, tx("Headings over the suggested questions and over the links.")),
    ),
    look.box,
    h("div", { class: "two" }, field(tx("Hint message"), f.teaser, teaserHelp), field(tx("Show hint after (seconds)"), f.teaserDelay)),
    h(
      "div",
      { class: "two" },
      field(
        tx("How the hint shows"),
        f.teaserMode,
        tx("With the suggested questions: the hint message, then the assistant's suggested questions in the visitor's language, 4 seconds each, at most three rounds, on the first page of the visit only. A click on a question asks it. Closing the hint or opening the chat stops it; for visitors who reduce motion, only the hint message shows."),
      ),
      checkWithHint(f.teaserOnHover, tx("Show the hint message on hover"), tx("When the pointer is on the button, and when it has the keyboard focus. It goes a second after the pointer leaves, or with Esc.")),
    ),
    h(
      "fieldset",
      { class: "box" },
      h("legend", { text: tx("Position and stacking") }),
      h(
        "div",
        { class: "two" },
        field(tx("Position"), f.position),
        field(tx("Stacking order (z-index)"), f.zIndex, tx("Of the button. Empty: the style's value (1035 for Institutional, otherwise above everything on the page). Set it if the button covers cookie banners or menus, or they cover it.")),
      ),
      h("div", { class: "two" }, field(tx("Stacking order of the open chat (z-index)"), f.zIndexOpen, tx("Empty: above accessibility tools and cookie banners, so nothing covers the open chat. Set a lower value only if something on the site must stay on top of it."))),
      h("div", { class: "two" }, field(tx("Distance from the side (px)"), f.offsetX), field(tx("Distance from the bottom (px)"), f.offsetY)),
      rowHint(tx("0 to 400 px from the side and the bottom of the window, to move the button away from other floating buttons, such as accessibility tools or \"back to top\". Empty: the style's value."), f.offsetX, f.offsetY),
    ),
    texts.bar.el,
    h(
      "div",
      { class: "two" },
      field(
        tx("Daily token budget"),
        f.budget,
        tx("Tokens this widget may use per day, counted for this widget only. Empty: the budget in Settings. When it runs out, the widget answers only with quotes and links from your knowledge until midnight UTC."),
      ),
    ),
    h("div", { class: "row" }, h("label", { class: "check" }, f.feedback, tx("Feedback buttons")), h("label", { class: "check" }, f.sources, tx("Show sources")), h("label", { class: "check" }, f.history, tx("Conversation history"))),
    field(tx("Where the conversation is kept"), f.storage, tx("Only in the open tab: the conversation is forgotten when the visitor closes the tab, so on shared computers, as in libraries and at public counters, the next person does not see it.")),
    checkWithHint(f.voice, tx("Voice input"), tx("Voice input uses the browser's speech recognition; Chrome and Edge send the audio to their vendor's speech service, Safari may process it on the device.")),
    checkWithHint(f.attachments, tx("Attachments"), tx("Visitors can attach files (PDF, Word, text) and screenshots. Files work with any language model; images need a model that can see them (see AI models).")),
    checkWithHint(f.helpCenter, tx("Help center tabs"), tx("Home, Messages and Help tabs at the bottom of the panel. Help lists the knowledge as articles visitors can browse, search and read.")),
    notes.el,
    msg,
    canWrite ? h("div", { class: "row" }, notes.for(h("button", { class: "btn primary", type: "submit", text: w ? tx("Save") : tx("Create") }))) : null,
  );
  // Tab names, counts and the notes follow the form.
  const sync = () => {
    texts.bar.refresh();
    notes.show(texts.notes());
  };
  form.addEventListener("input", sync);
  form.addEventListener("change", sync);
  sync();
  // Read-only roles see the settings without being able to change them.
  if (canWrite) guardUnsaved(form);
  else readOnly(form);
  // The Notice field, on the main texts' tab: where "Pause and add a notice" sends the person, with what it does after.
  const showNotice = () => {
    noticeStays.hidden = false;
    texts.bar.reveal(f.notice);
  };
  // Pause and Resume act at once, apart from Save: the list behind follows.
  const dlg = modal(w ? (canWrite ? tx("Edit {0}", w.name) : w.name) : tx("New widget"), w ? h("div", {}, pauseBox(w, done, showNotice), form) : form, { wide: true });
  return { showNotice };
}

/**
 * The allowed websites of the field, one per line, as origins (lib/addresses.js; the field shows what
 * is saved). null, with the line marked, when one is listed twice.
 */
function allowedSites(input) {
  const origins = lines(input.value).map(siteOrigin);
  input.value = origins.join("\n");
  const twice = origins.find((o, i) => origins.indexOf(o) !== i);
  if (twice) {
    markField(input, tx("{0} is listed twice: keep it once.", twice));
    input.focus();
    return null;
  }
  return origins;
}
