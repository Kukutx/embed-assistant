// The readiness check of a widget (GET /widgets/{id}/readiness): what is ready and what is missing, each
// with its fix and a link to the page where it is fixed. Shown on the Embed screen and after a save.
// The server decides the items; this file words them by check id and reason.
import { allowed } from "./auth.js";
import { LANG, plural, tx } from "./i18n.js";
import { languageName } from "./languages.js";
import { api, busySubmit, currentPage, errorNotice, field, fmtDate, fmtNumber, h, modal, notice, safely, viewerZone } from "./ui.js";

/** A calendar day (YYYY-MM-DD) in the console's language. */
export const fmtDay = (day) => (day ? new Date(`${day}T00:00:00Z`).toLocaleDateString(LANG, { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" }) : "—");

/**
 * A pause as the console tells it (the Widgets list and form, the overview, the readiness check): since when and by
 * whom, and what visitors see. `p`: { at, by, mode }. `afterBadge`: next to a "Paused" badge, which says it already.
 * `shows`: what the widget has, when known (Widgets, see pausedExtras); otherwise its notice and links are named in general.
 */
export const pauseText = (p, afterBadge = false, shows = null) =>
  sentences(pauseSince(p, afterBadge), ...(p.mode === "hide" ? [tx("Visitors see no chat button.")] : [pausedNotice(shows), ...onlyIn(shows)]));

/**
 * What a paused chat shows besides saying so: the notice and links of the widget's main texts, which every visitor
 * sees, and, where the main texts have none, the languages whose own texts have one (only their visitors see it).
 * `w`: the widget as the API gives it (theme, texts).
 */
export const pausedExtras = (w) => {
  const main = w.theme ?? {};
  const versions = Object.entries(w.texts ?? {});
  const notice = Boolean(main.notice?.trim());
  const links = (main.links?.length ?? 0) > 0;
  return {
    notice,
    links,
    noticeIn: notice ? [] : versions.filter(([, t]) => Boolean(t?.notice?.trim())).map(([code]) => code),
    linksIn: links ? [] : versions.filter(([, t]) => (t?.links?.length ?? 0) > 0).map(([code]) => code),
  };
};

/** A language named inside a sentence, in the console's language ("in italiano", "使用英语"); tabs keep each language's own name. */
const inSentence = (code) => {
  try {
    return new Intl.DisplayNames([LANG], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
};

/** Languages named inside a sentence, as a list ("in italiano e inglese"). */
const languagesInSentence = (codes) => new Intl.ListFormat(LANG, { type: "conjunction" }).format(codes.map(inSentence));

/** The languages whose visitors alone see a notice or links (see pausedExtras), one sentence each. */
export const onlyIn = (s) => [
  s?.noticeIn?.length ? tx("Only visitors who use the chat in {0} see a notice.", languagesInSentence(s.noticeIn)) : "",
  s?.linksIn?.length ? tx("Only visitors who use the chat in {0} see links.", languagesInSentence(s.linksIn)) : "",
];

/**
 * A long notice up to its last whole word within 80 characters when that keeps at least half of them, else its first
 * 80 characters, never half of an emoji (see cut() in src/mcp/approval.ts); without the punctuation the cut ends on,
 * so it reads "lunedì…", not "lunedì.…".
 */
const shortNotice = (s) => {
  if (s.length <= 80) return s;
  const space = s.lastIndexOf(" ", 80);
  const out = s.slice(0, space >= 40 ? space : 80);
  return `${(/[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out).replace(/[\s.,;:!?。，；：！？、]+$/u, "")}…`;
};

/**
 * Under the Resume question: a notice is part of the widget's texts, not of the pause, so it stays on the start screen
 * once the chat answers again (a notice written for the pause would go on saying it is closed). The main texts' notice
 * as visitors read it, and the languages whose texts have their own (those visitors read that one instead); then where
 * to remove them: Edit in the Widgets list, the fields themselves in the widget's form (`inForm`). null without a notice.
 */
export const noticeAfterResume = (w, inForm = false) => {
  const main = (w.theme?.notice ?? "").trim().replace(/\s+/g, " ");
  const codes = Object.entries(w.texts ?? {})
    .filter(([, t]) => Boolean(t?.notice?.trim()))
    .map(([code]) => code);
  if (!main && !codes.length) return null;
  const n = codes.length;
  const languages = n ? languagesInSentence(codes) : "";
  const where = h("p", {
    class: "muted",
    text: !inForm
      ? plural(n + (main ? 1 : 0), tx("If it is no longer needed, remove it with Edit."), tx("If they are no longer needed, remove them with Edit."))
      : !n
        ? tx("If it is no longer needed, remove it from the Notice field of this form.")
        : !main
          ? plural(n, tx("If it is no longer needed, remove it from the Notice field in that language's tab of this form."), tx("If they are no longer needed, remove them from the Notice field in each of those languages' tabs of this form."))
          : plural(n, tx("If they are no longer needed, remove them from the Notice field of this form and from the one in that language's tab."), tx("If they are no longer needed, remove them from the Notice field of this form and from the one in each of those languages' tabs.")),
  });
  if (!main) {
    const lead = plural(n, tx("The notice for visitors who use the chat in {0} stays after resuming too, on the start screen.", languages), tx("The notices for visitors who use the chat in {0} stay after resuming too, on the start screen.", languages));
    return h("div", { class: "notice-stays" }, h("strong", { text: lead }), where);
  }
  return h(
    "div",
    { class: "notice-stays" },
    h("strong", { text: tx("This notice stays after resuming too, on the start screen:") }),
    // As text, whatever quotes or markup it has.
    h("div", { class: "tool-text", dir: "auto", text: shortNotice(main) }),
    n ? h("p", { text: plural(n, tx("The notice for visitors who use the chat in {0} stays too.", languages), tx("The notices for visitors who use the chat in {0} stay too.", languages)) }) : null,
    where,
  );
};

/** What every visitor of the paused chat sees besides it saying so, by what the widget has: never a notice it does not have. */
const pausedNotice = (s) =>
  !s || (s.notice && s.links)
    ? tx("Visitors see that the chat is paused, with the widget's notice and links.")
    : s.notice
      ? tx("Visitors see that the chat is paused, with the widget's notice.")
      : s.links
        ? tx("Visitors see that the chat is paused, with the widget's links.")
        : s.noticeIn?.length || s.linksIn?.length
          ? tx("Visitors see that the chat is paused: the main texts have no notice or links.")
          : tx("Visitors see only that the chat is paused: the widget has no notice or links.");

const pauseSince = (p, afterBadge) => {
  const at = fmtDate(p.at);
  if (afterBadge) return p.by ? tx("since {0} by {1}.", at, p.by) : tx("since {0}.", at);
  return p.by ? tx("Paused since {0} by {1}.", at, p.by) : tx("Paused since {0}.", at);
};

/** What each check looks at. A check this console does not know yet shows its id. */
const TITLES = () => ({
  allowed_websites: tx("Allowed websites"),
  model: tx("An AI model answers"),
  privacy_notice: tx("Privacy notice"),
  ai_disclosure: tx("Notice that answers come from AI"),
  sources: tx("Knowledge synced"),
  retention: tx("Retention period for conversations"),
  safeguards: tx("Safeguards of the template"),
  handoff: tx("Someone receives requests for a person"),
  paused: tx("The chat is not paused"),
  model_expiry: tx("End dates of the AI models"),
  output_marking: tx("Answers marked as AI-generated"),
  quality_tests: tx("Quality tests passed"),
  assistant_languages: tx("The assistant's texts in other languages"),
  widget_languages: tx("The widget's texts in other languages"),
  suggestions_answered: tx("Suggested questions the sources answer"),
  suggestions_feed: tx("Feed of suggested questions"),
  suggestions_quotes: tx("Suggested questions while answers are only quotes"),
  privacy_review: tx("Review by the data protection officer"),
  minors_safeguards: tx("Visitors who may be minors"),
});

/** Pages where items are fixed, by the name the menu shows. */
const PAGES = () => ({
  widgets: tx("Widgets"),
  assistants: tx("Assistants"),
  models: tx("AI models"),
  knowledge: tx("Knowledge"),
  settings: tx("Settings"),
  evals: tx("Quality tests"),
  team: tx("Team and sign-in"),
});

const SAFEGUARD_NAMES = () => ({
  moderation: tx("refuse harmful requests"),
  promptInjection: tx("refuse attempts to override the instructions"),
  redactPii: tx("mask personal data"),
});

const names = (list) => (Array.isArray(list) ? list.join(", ") : "");

/** Between two sentences: a space, none after Chinese or Japanese punctuation. */
const gap = () => (/^(zh|ja)/.test(LANG) ? "" : " ");
/** Sentences one after the other. */
export const sentences = (...parts) => parts.filter(Boolean).join(gap());

/** Models that may write the answers, with how they mark them (open items only list unmarked or not stated). */
const markingList = (models) =>
  new Intl.ListFormat(LANG, { type: "conjunction" }).format(
    (models ?? []).map((m) => tx("{0} ({1})", m.name, [m.marking ? tx("not marked") : tx("not stated"), m.connected ? null : tx("server configuration")].filter(Boolean).join(tx(", ")))),
  );

/** The model that answers first, by the name the server gives (null: quotes only). */
const modelName = (name) => name ?? tx("Quotes only");

/** The open blocking items last shown after a save, per widget, in this tab (showReadinessIfOpen). */
const SHOWN_KEY = "m-ai-a-admin-readiness-shown";
const shownAfterSave = () => {
  try {
    return JSON.parse(sessionStorage.getItem(SHOWN_KEY) || "{}");
  } catch {
    return {};
  }
};
const keepShown = (shown) => {
  try {
    sessionStorage.setItem(SHOWN_KEY, JSON.stringify(shown));
  } catch {}
};
/** Widgets seen ready, wherever (after a save, on Embed, after a confirmation): what was shown for them is forgotten. */
function seenReady(list) {
  const shown = shownAfterSave();
  const ready = list.filter((r) => r.ready && r.widgetId in shown);
  for (const r of ready) delete shown[r.widgetId];
  if (ready.length) keepShown(shown);
}

/** One widget's readiness, with the days to a model's end date counted in the viewer's time zone. */
async function readinessOf(widgetId) {
  const r = await api("GET", `/widgets/${widgetId}/readiness?tz=${encodeURIComponent(viewerZone())}`);
  seenReady([r]);
  return r;
}

/** One model near or past its end date. */
const modelLine = (m) =>
  m.availability === "expired"
    ? tx("{0} was available until {1}.", m.name, fmtDay(m.availableUntil))
    : plural(m.daysLeft, tx("{0} is available until {1} (1 day left).", m.name, fmtDay(m.availableUntil)), tx("{0} is available until {1} ({2} days left).", m.name, fmtDay(m.availableUntil), m.daysLeft));

/** The notices other languages show that do not name AI (ai_disclosure), one sentence each. */
const noticeLines = (versions) => (versions ?? []).map((v) => tx("In {0} the chat shows: \"{1}\"", languageName(v.language), v.text));

/** One finding about texts in other languages (assistant_languages, widget_languages), as the forms say it above Save. */
function languageLine(line) {
  const name = languageName(line.language ?? "");
  switch (line.reason) {
    case "not_set": return tx("Choose the language of the main texts: widgets need it to show the texts in their language.");
    case "auto": return tx("Choose the Default UI language: with texts in other languages, “auto” cannot say which language the main texts are in.");
    case "version_in_main": return tx("{0} is the language of the main texts, so its own texts are not used.", name);
    case "no_version_for_widget": return tx("The assistant's texts are in {0} and it has none in {1}: this widget shows them in {0}.", languageName(line.main), languageName(line.widget));
    case "missing": {
      const n = line.texts?.length ?? 0;
      return plural(n, tx("{0}: {1} text is only in the main language.", name, fmtNumber(n)), tx("{0}: {1} texts are only in the main language.", name, fmtNumber(n)));
    }
    case "no_interface": return tx("{0}: the chat has no interface in this language, so these texts are kept but not shown.", name);
    default: return "";
  }
}

/** The language of the main texts and, if any, the other languages with texts. */
const languagesDone = (main, others) =>
  others?.length ? tx("The main texts are in {0}; texts in other languages: {1}.", languageName(main), new Intl.ListFormat(LANG, { type: "conjunction" }).format(others.map(languageName))) : tx("The main texts are in {0}.", languageName(main));

/** Languages by their names, in a list. */
const languageList = (codes) => new Intl.ListFormat(LANG, { type: "conjunction" }).format((codes ?? []).map(languageName));

/** Suggested questions the sources do not answer, one sentence per language (suggestions_answered). */
const unansweredLines = (lines) =>
  (lines ?? []).map((l) => tx("{0}: {1}.", languageName(l.language), new Intl.ListFormat(LANG, { type: "conjunction" }).format((l.texts ?? []).map((t) => tx("\"{0}\"", t)))));

/** The item's text: what was found and, when open, what to do. */
function describe(item) {
  const p = item.params ?? {};
  // A line for each finding.
  if ((item.id === "assistant_languages" || item.id === "widget_languages") && Array.isArray(p.lines)) return sentences(...p.lines.map(languageLine));
  const key = `${item.id}:${item.reason ?? (item.state === "ok" ? "ok" : "")}`;
  switch (key) {
    case "allowed_websites:none": return tx("No website is allowed, so the chat appears nowhere. Add the address of each site that shows it.");
    case "allowed_websites:any_site": return tx("Any website may show the chat and use its token budget. List the addresses of your sites instead of *.");
    case "allowed_websites:ok": return tx("Websites allowed: {0}.", p.count);
    case "model:quotes_only": return tx("No AI model answers the alias \"{0}\": visitors receive only quotes from the knowledge. Connect a model, or confirm that quotes only is intended.", p.alias);
    case "model:ok": return tx("A language model writes the answers.");
    case "privacy_notice:missing": return tx("The chat links no privacy notice. Enter its address in the widget, under Start screen and header.");
    case "privacy_notice:ok": return tx("Linked at the bottom of the chat: {0}", p.url);
    case "ai_disclosure:builtin": return tx("The chat shows the built-in notice, in each visitor's language.");
    case "ai_disclosure:says_ai": return tx("The chat shows your notice, which says the answers come from AI.");
    case "ai_disclosure:custom_text": return sentences(tx("Check that your own notice says the answers are generated by AI, then confirm. The chat shows: \"{0}\"", p.text), ...noticeLines(p.versions));
    case "ai_disclosure:version_text": return sentences(tx("Check that your notices in other languages say the answers are generated by AI, then confirm."), ...noticeLines(p.versions));
    case "sources:none": return tx("The assistant answers only from its knowledge, but has none. Add a knowledge source.");
    case "sources:failed": return tx("Last sync failed: {0}. Open the source to see why and sync it again.", names(p.sources));
    case "sources:not_synced": return tx("Not synced yet: {0}.", names(p.sources));
    // Synced, but not all of it: those read in part, then those with a much shorter list to accept.
    case "sources:partial":
    case "sources:list_refused":
      return sentences(
        p.partial?.length
          ? plural(p.partial.length, tx("Source read only in part: {0}. Knowledge says why and what to do.", names(p.partial)), tx("Sources read only in part: {0}. Knowledge says why and what to do.", names(p.partial)))
          : "",
        p.refused?.length
          ? plural(
              p.refused.length,
              tx("A much shorter list waits to be accepted: {0}. Accept it in Knowledge only if the source really lists less now.", names(p.refused)),
              tx("Much shorter lists wait to be accepted: {0}. Accept each in Knowledge only if its source really lists less now.", names(p.refused)),
            )
          : "",
      );
    case "sources:none_needed": return tx("No knowledge: the assistant answers without sources.");
    case "sources:ok": return tx("Sources synced: {0}.", p.count);
    case "retention:forever": return tx("Conversations are kept forever. Set after how many days they are deleted (Settings; owners only).");
    case "retention:ok": return tx("Conversations are deleted {0} days after their last message.", p.days);
    case "safeguards:off": {
      const all = SAFEGUARD_NAMES();
      return tx("The template turns these on, but they are off for this assistant: {0}. Turn them on, or confirm that the difference is intended.", (p.missing ?? []).map((k) => all[k] ?? k).join(", "));
    }
    case "safeguards:ok": return tx("On, as the template sets them.");
    case "handoff:nobody": return tx("Handoff to a person is on, but nobody receives the requests: no contact page, nobody in the team who answers in the Inbox, no webhook for handoff.requested.");
    case "handoff:contact_page": return tx("Visitors are given the contact page.");
    case "handoff:operators": return tx("Team members who answer in the Inbox: {0}.", p.count);
    case "handoff:webhook": return tx("Requests are sent to your helpdesk by webhook.");
    case "paused:paused": return sentences(pauseText({ at: p.since, by: p.by, mode: p.mode }), tx("Questions are refused until it is resumed: open the widget to resume it."));
    case "model_expiry:expiring":
    case "model_expiry:expired":
      return sentences(...(p.models ?? []).map(modelLine), tx("Connect the next model before that date, then run the quality tests."));
    case "model_expiry:ok": return tx("No connected model is near its end date.");
    case "output_marking:none": return tx("Some models that may write the answers do not mark them as AI-generated: {0}. The AI Act (art. 50(2)) asks for a machine-readable mark on generated answers: use models, or a model server, that mark them.", markingList(p.models));
    case "output_marking:not_stated": return tx("It is not stated how these models mark their answers as AI-generated: {0}. State it with Edit under AI models; for the server's configuration, whoever runs the server states it there.", markingList(p.models));
    case "output_marking:ok": return tx("Every model that may write the answers marks them as AI-generated.");
    case "quality_tests:no_suite": return tx("This assistant has no quality test. Add the questions visitors ask, with the expected answers, and run them.");
    case "quality_tests:never_run": return tx("The test \"{0}\" has never been run.", p.suite);
    case "quality_tests:running": return tx("The test \"{0}\" is running.", p.suite);
    case "quality_tests:run_failed": return tx("The last run of \"{0}\" did not finish. Run it again.", p.suite);
    case "quality_tests:below": return tx("The last run of \"{0}\" passed {1} of {2} questions ({3}%); at least {4}% is needed.", p.suite, p.passed, p.total, p.percent, p.threshold);
    case "quality_tests:model_changed":
      // The same name: the same connection now calls another provider, address or model.
      return p.from === p.model
        ? tx("The model {1} changed after the last run of \"{0}\": run it again.", p.suite, modelName(p.model))
        : tx("The model that answers first is now {1}, not {2} as at the last run of \"{0}\": run it again.", p.suite, modelName(p.model), modelName(p.from));
    case "quality_tests:model_not_recorded": return tx("The last run of \"{0}\" does not record which model answered it: run it again.", p.suite);
    case "quality_tests:alias_changed": return tx("The assistant now answers with the alias \"{1}\", not \"{2}\" as at the last run of \"{0}\": run it again.", p.suite, p.to, p.from);
    case "quality_tests:ok": return tx("The last runs passed.");
    case "assistant_languages:ok": return languagesDone(p.main, p.languages);
    case "widget_languages:ok": return languagesDone(p.language, p.languages);
    case "suggestions_answered:no_answer":
      return sentences(
        tx("The sources do not answer these suggested questions: while an AI model answers they still show, while answers are only quotes they are hidden."),
        ...unansweredLines(p.lines),
        tx("Rewrite them, or add their answers to the knowledge, for example as verified answers."),
      );
    case "suggestions_answered:not_checked":
      return plural(
        p.count,
        tx("1 suggested question has not been checked against the sources yet: the check runs in the background after each change. Open this list again in a minute."),
        tx("{0} suggested questions have not been checked against the sources yet: the check runs in the background after each change. Open this list again in a minute.", p.count),
      );
    case "suggestions_answered:ok": return plural(p.count, tx("The sources answer the suggested question."), tx("The sources answer all {0} suggested questions.", p.count));
    case "suggestions_feed:failing":
      return p.lastReadAt
        ? tx("The feed \"{0}\" has not been read since {1}. Its last items show for {2} days after that, then they go. Open it under Knowledge to see why, then sync it again.", p.source, fmtDate(p.lastReadAt), p.keepDays)
        : tx("The feed \"{0}\" has never been read. Open it under Knowledge to see why, then sync it again.", p.source);
    case "suggestions_feed:expiring": return tx("The items of the feed \"{0}\" stop showing on {1}: they show for {2} days after its last good read. Sync it under Knowledge, and have it read at least daily.", p.source, fmtDate(p.until), p.keepDays);
    case "suggestions_feed:expired": return tx("The items of the feed \"{0}\" stopped showing on {1}: they show for {2} days after its last good read. Sync it under Knowledge, and have it read at least daily.", p.source, fmtDate(p.until), p.keepDays);
    case "suggestions_feed:ok": return p.lastReadAt ? tx("The feed \"{0}\" was last read on {1}.", p.source, fmtDate(p.lastReadAt)) : tx("The feed \"{0}\" has not been read yet.", p.source);
    case "suggestions_quotes:none_left":
      return tx("While answers are only quotes, no suggested question is left in {0}: the sources do not answer them with quotes, also when searching by words alone. Add their answers to the knowledge, for example as verified answers.", languageList(p.languages));
    case "suggestions_quotes:not_checked": return tx("While answers are only quotes, no suggested question shows yet in {0}: they have not been checked against the sources yet. The check runs in the background after each change: open this list again in a minute.", languageList(p.languages));
    case "suggestions_quotes:ok": return tx("While answers are only quotes, each language keeps suggested questions the sources answer.");
    case "privacy_review:": return tx("A person confirms that the data protection officer has reviewed the privacy notice and how this chat processes visitors' data.");
    case "minors_safeguards:": return tx("The audience may include minors. A person confirms that the safeguards are on and that the AI model's terms allow these users.");
    default: return "";
  }
}

const STATE = () => ({
  ok: ["ok", tx("Done")],
  confirmed: ["ok", tx("Confirmed")],
  blocking: ["bad", tx("To do")],
  advice: ["warn", tx("Advice")],
});

/** Where the item is fixed: its page, and the item opened there. */
function fixHref(fix) {
  if (!fix?.page) return null;
  if (fix.page === "evals" && fix.id) return `#/evals/${encodeURIComponent(fix.id)}`;
  if (fix.id && (fix.page === "widgets" || fix.page === "assistants")) return `#/${fix.page}?open=${encodeURIComponent(fix.id)}`;
  return `#/${fix.page}`;
}

/** Asks for an optional note, then confirms the item. Resolves once closed: true when the list may have changed. */
function confirmDialog(widgetId, item) {
  return new Promise((resolve) => {
    let done = false;
    // An outdated confirmation's note, to confirm again with or change.
    const note = h("textarea", { rows: 2, maxlength: 500, dir: "auto", value: item.confirmation?.note ?? "" });
    const msg = h("div", { "aria-live": "polite" });
    // What the person reads: the confirmation covers this (its fingerprint), not what is saved meanwhile.
    let shown = item;
    const text = h("p", { text: describe(item) });
    const form = h(
      "form",
      {
        onsubmit: (e) =>
          busySubmit(e, async () => {
            try {
              await api("POST", `/widgets/${widgetId}/readiness/confirm`, { check: shown.id, note: note.value.trim() || null, fingerprint: shown.fingerprint, revision: shown.revision });
              done = true;
              dlg.close();
            } catch (err) {
              if (err?.status !== 409) return msg.replaceChildren(errorNotice(err, form));
              // Changed meanwhile: the list is shown again when this closes.
              done = true;
              const now = err.details?.reason === "changed" ? await readinessOf(widgetId).then((r) => r.items.find((i) => i.id === shown.id), () => null) : null;
              if (!now?.fingerprint) return msg.replaceChildren(errorNotice(err, form));
              // Still open: shown as it is now, to read before confirming.
              shown = now;
              text.textContent = describe(now);
              msg.replaceChildren(notice(tx("This item changed while you were reading it. It is shown again as it is now: read it, then confirm.")));
            }
          }),
      },
      text,
      field(tx("Note (optional)"), note, tx("Who decided, and on which document. Your name and today's date are recorded.")),
      msg,
      h("div", { class: "row end" }, h("button", { class: "btn primary", type: "submit", text: tx("Confirm") })),
    );
    const dlg = modal(tx("Confirm: {0}", TITLES()[item.id] ?? item.id), form);
    dlg.classList.add("narrow");
    dlg.addEventListener("close", () => resolve(done));
    note.focus();
  });
}

/** The list of one widget's items; `refresh` reloads it after a confirmation. */
export function readinessPanel(r, refresh) {
  const canWrite = allowed("config:write");
  const titles = TITLES();
  const pages = PAGES();
  const states = STATE();
  const advice = r.open.advice ? h("span", { class: "rd-note", text: gap() + tx("Advice to consider: {0}.", r.open.advice) }) : null;
  const summary = r.ready
    ? h("p", { class: "rd-summary ok" }, h("strong", { text: tx("Ready: nothing blocking is open.") }), advice)
    : h("p", { class: "rd-summary bad" }, h("strong", { text: plural(r.open.blocking, tx("Not ready: 1 blocking item is open."), tx("Not ready: {0} blocking items are open.", r.open.blocking)) }), advice);
  const rows = r.items.map((item) => {
    const [cls, label] = item.state === "todo" ? states[item.severity] : states[item.state];
    const href = fixHref(item.fix);
    const c = item.confirmation;
    const actions = [];
    if (item.state === "todo" && href) actions.push(h("a", { class: "btn", href, text: tx("Open {0}", pages[item.fix.page] ?? item.fix.page) }));
    if (canWrite && item.state === "todo" && (item.manual || item.confirmable)) {
      actions.push(h("button", { class: "btn", type: "button", text: item.manual ? tx("Confirm…") : tx("Confirm as intended…"), onclick: safely(async () => (await confirmDialog(r.widgetId, item)) && refresh()) }));
    }
    if (canWrite && c && item.state === "confirmed") {
      const withdraw = async () => {
        try {
          // The confirmation shown: one given since is kept (409), and the list is shown as it is now.
          await api("POST", `/widgets/${r.widgetId}/readiness/withdraw`, { check: item.id, revision: item.revision });
        } catch (err) {
          if (err?.status !== 409 && err?.status !== 404) throw err;
          await refresh();
          // Withdrawn already (404): as wanted.
          if (err.status === 409) throw err;
          return;
        }
        await refresh();
      };
      actions.push(h("button", { class: "btn", type: "button", text: tx("Withdraw"), onclick: safely(withdraw) }));
    }
    return h(
      "li",
      { class: `rd-item rd-${item.state === "todo" ? item.severity : item.state}`, "data-check": item.id },
      h("span", { class: `badge ${cls}`, text: label }),
      h(
        "div",
        { class: "rd-body" },
        h("strong", { text: titles[item.id] ?? item.id }),
        // Kept on one line: the dot never ends a line on its own.
        item.manual ? h("span", { class: "muted small rd-who", text: `· ${tx("decided by a person")}` }) : null,
        h("p", { class: "small", dir: "auto", text: describe(item) }),
        c && item.state === "confirmed"
          ? h("p", { class: "small muted", dir: "auto", text: sentences(tx("Confirmed by {0} on {1}.", c.by ?? "—", fmtDate(c.at)), c.scope === "tenant" ? tx("Applies to every widget.") : null, c.note) })
          : null,
        // What it confirmed has changed since: open again until confirmed again.
        c?.outdated && item.state === "todo"
          ? h("p", { class: "small rd-outdated", dir: "auto", text: tx("Confirmed by {0} on {1}, but what it covered has changed since: confirm it again.", c.by ?? "—", fmtDate(c.at)) })
          : null,
        actions.length ? h("div", { class: "row" }, actions) : null,
      ),
    );
  });
  return h("section", { class: "readiness", "aria-label": tx("Readiness check") }, summary, h("ul", { class: "rd-list" }, rows));
}

/** A box that loads and shows the readiness of one widget, and reloads itself after a confirmation. */
export function readinessBox(widgetId) {
  const box = h("div", { class: "rd-box", "aria-busy": "true" }, h("p", { class: "muted small", text: tx("Checking…") }));
  const load = async () => {
    try {
      const r = await readinessOf(widgetId);
      box.replaceChildren(readinessPanel(r, load));
    } catch (err) {
      box.replaceChildren(errorNotice(err));
    } finally {
      box.removeAttribute("aria-busy");
    }
  };
  load();
  return box;
}

/**
 * After a save: the readiness of these widgets (an assistant's, or one), in a dialog, when one of them has a
 * blocking item open. Shown once for the same open items, each by its check and reason: a save that leaves them
 * as they were does not show them again, an item open for another reason does, and so does one open again after
 * the widget was ready (Embed and the overview always show them). Nothing is shown when they are ready, for
 * roles that cannot read it, or once the person has left `page`, the page of the save (it stays to show later).
 */
export async function showReadinessIfOpen({ widgetId, assistantId, page = currentPage() }) {
  const list = widgetId
    ? [await readinessOf(widgetId)]
    : (await api("GET", `/readiness?assistantId=${encodeURIComponent(assistantId)}&tz=${encodeURIComponent(viewerZone())}`)).items;
  const shown = shownAfterSave();
  // A widget found ready, also after the person left the page: what opens on it next is shown again.
  for (const r of list) if (r.ready) delete shown[r.widgetId];
  if (currentPage() !== page) return keepShown(shown);
  const blocking = (r) => r.items.filter((i) => i.state === "todo" && i.severity === "blocking").map((i) => `${i.id}:${i.reason ?? ""}`).sort().join(" ");
  const open = list.filter((r) => !r.ready && shown[r.widgetId] !== blocking(r));
  for (const r of open) shown[r.widgetId] = blocking(r);
  keepShown(shown);
  if (!open.length) return;
  const body = h("div", {}, h("p", { class: "muted", text: tx("Saved. Before visitors use the chat, complete these items. You can come back to this list from Widgets → Embed.") }));
  for (const r of open) {
    const box = h("div", { class: "rd-widget" }, open.length > 1 ? h("h3", { dir: "auto", text: r.widgetName }) : null);
    const reload = async () => box.lastChild.replaceWith(readinessPanel(await readinessOf(r.widgetId), reload));
    box.append(readinessPanel(r, reload));
    body.append(box);
  }
  modal(open.length > 1 ? tx("Readiness check") : tx("Readiness of {0}", open[0].widgetName), body, { wide: true });
}
