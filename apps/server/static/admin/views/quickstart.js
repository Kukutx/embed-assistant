// ------------------------------------------------------------------ Quick setup
// One dialog from nothing to a chat on the visitor's website: what it is for (a template), the
// website to learn from and allow, a name. It creates a knowledge source, an assistant and a
// widget with the same API calls as the separate pages, then shows the embed code.
import { LANG, LANGS, tx } from "../lib/i18n.js";
import { installation, installationLanguage, newAssistantTexts } from "../lib/languages.js";
import { api, busySubmit, copyButton, errorNotice, field, guardUnsaved, h, modal, notice } from "../lib/ui.js";
import { route } from "../lib/nav.js";
import { readinessBox } from "../lib/readiness.js";

/** The language a template's texts are read in: templates have them in the console's languages, else English. */
export const templateLocale = (code) => (code && Object.hasOwn(LANGS, code) ? code : "en");

/**
 * Visitor texts with a built-in wording. Stored in English, the server shows them to each visitor in their
 * own language; a changed text is shown as it is written. `shown` is the wording in the console's language.
 */
export const STANDARD_TEXTS = {
  refusal: "Sorry, I can't help with that. Is there something else I can help you with?",
  handoff: "I've passed your request to a member of staff. We'll get back to you as soon as possible.",
  support:
    "It sounds like you may be going through a hard time. You don't have to face it alone: please reach out to someone you trust, " +
    "or contact a local crisis line or emergency services if you are in danger.",
};
export const standardShown = () => ({
  refusal: tx("Sorry, I can't help with that. Is there something else I can help you with?"),
  handoff: tx("I've passed your request to a member of staff. We'll get back to you as soon as possible."),
  support: tx("It sounds like you may be going through a hard time. You don't have to face it alone: please reach out to someone you trust, or contact a local crisis line or emergency services if you are in danger."),
});
/** Built-in wordings of earlier releases, still stored on older assistants: shown and treated as built-in. */
const EARLIER_STANDARD = { handoff: ["I've passed this conversation to our team. Someone will get back to you as soon as possible.", "I've passed this conversation to our team."] };
/** Whether a stored visitor text is the built-in one (current or earlier wording). */
export const isStandardText = (kind, stored) =>
  typeof stored === "string" && (stored.trim() === STANDARD_TEXTS[kind] || (EARLIER_STANDARD[kind] ?? []).includes(stored.trim()));
/** A stored visitor text as the console shows it: a built-in one in the console's language. */
export const shownText = (kind, stored) => (isStandardText(kind, stored) ? standardShown()[kind] : stored);

/** "https://www.example.com/help/" -> its origin and a short name, or null when it is not a web address. */
function site(value) {
  const v = value.trim();
  if (!v) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (!u.hostname.includes(".") && u.hostname !== "localhost") return null;
    return { url: u.href, origin: u.origin, host: u.hostname.replace(/^www\./, "") };
  } catch {
    return null;
  }
}

/** Opens Quick setup once its templates are read; not when `signal` (see opener) was aborted meanwhile. */
export async function quickStart(signal) {
  // Listed in the console's language; what is created speaks the installation's (English when a template has none in it).
  await installation();
  const locale = templateLocale(installationLanguage() ?? LANG);
  const [templates, own] = await Promise.all([
    api("GET", `/assistant-templates?locale=${LANG}`).catch(() => []),
    locale === LANG ? null : api("GET", `/assistant-templates?locale=${locale}`).catch(() => null),
  ]);
  const ownOf = (t) => (t.id && own?.find((o) => o.id === t.id)) || t;
  // The language the template texts used are in (the console's when the other list could not be read).
  const textsLanguage = own ? locale : LANG;
  const choices = [...templates, { id: "", name: tx("Something else"), description: tx("Start with plain instructions and write your own."), assistant: null, widget: null }];
  let picked = choices[0];
  const radios = choices.map((t, i) =>
    h(
      "label",
      { class: "choice" },
      h("input", {
        type: "radio",
        name: "qs-template",
        value: t.id,
        checked: i === 0,
        onchange: () => {
          const before = picked;
          picked = t;
          if (!f.name.value.trim() || f.name.value === defaultName(before)) f.name.value = defaultName(t);
        },
      }),
      h("span", {}, h("strong", { text: t.name }), h("span", { class: "small muted", text: t.description })),
    ),
  );
  const defaultName = (t) => (t.id ? ownOf(t).name : tx("Assistant"));
  const f = {
    website: h("input", { type: "text", inputmode: "url", autocomplete: "url", placeholder: "https://www.example.com" }),
    name: h("input", { required: true, maxlength: 100, value: defaultName(picked) }),
  };
  const msg = h("div", { "aria-live": "polite" });
  const submit = h("button", { class: "btn primary", type: "submit", text: tx("Create") });
  // What a failed attempt already created: a retry finishes the rest instead of creating it twice.
  const made = {};

  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          const s = site(f.website.value);
          if (f.website.value.trim() && !s) {
            msg.replaceChildren(notice(tx("That does not look like a web address. Try something like https://www.example.com."), true));
            return f.website.focus();
          }
          msg.replaceChildren(notice(tx("Creating…")));
          try {
            const result = await create(ownOf(picked), s, f.name.value.trim(), made, textsLanguage);
            clean();
            form.replaceWith(done(result, s));
          } catch (err) {
            msg.replaceChildren(errorNotice(err));
            // The answers that went into what was created can no longer change.
            if (made.sourceIds?.length || made.assistant) for (const x of form.querySelectorAll("fieldset")) x.disabled = true;
            submit.textContent = tx("Try again");
          }
        }),
    },
    h("p", { class: "muted", text: tx("Three answers and the chat is ready for your website. You can change everything later.") }),
    h("fieldset", { class: "qs" }, h("legend", { text: tx("1. What will it help with?") }), h("div", { class: "choices" }, radios)),
    h(
      "fieldset",
      { class: "qs" },
      h("legend", { text: tx("2. Your website") }),
      field(tx("Address"), f.website, tx("The assistant learns from its pages (up to 200, kept up to date weekly) and the chat is allowed there. Leave empty to add knowledge later.")),
    ),
    h("fieldset", { class: "qs" }, h("legend", { text: tx("3. Name") }), field(tx("Name"), f.name, tx("Visitors see it as the chat's title and next to the answers."))),
    msg,
    h("div", { class: "row end" }, submit),
  );
  if (signal?.aborted) return;
  const clean = guardUnsaved(form);
  const dlg = modal(tx("Quick setup"), form, { wide: true });
  dlg.addEventListener("close", () => route());
  radios[0].querySelector("input").focus();
}

/**
 * Knowledge, then the assistant that answers from it, then the widget that shows it. Each step
 * is kept in `made`, so a retry after a failure skips what already exists.
 */
async function create(t, s, name, made, templateLanguage) {
  made.sourceIds ??= s ? [(await api("POST", "/sources", { name: s.host.slice(0, 100), type: "website", url: s.url, maxPages: 200, syncIntervalHours: 168 })).id] : [];
  const sourceIds = made.sourceIds;
  const x = t.assistant;
  // A template's own refusal, or the built-in one, which each visitor reads in their language.
  const refusalMessage = x?.refusalMessage || STANDARD_TEXTS.refusal;
  const language = installationLanguage();
  const starting = newAssistantTexts();
  made.assistant ??= await api("POST", "/assistants", {
    name,
    sourceIds,
    // The language its texts are written in: the template's, else the installation's.
    mainLanguage: x ? templateLanguage : language,
    ...(x
      ? {
          instructions: x.instructions,
          greeting: x.greeting,
          suggestions: x.suggestions,
          placeholder: x.placeholder,
          disclaimer: x.disclaimer,
          handoff: x.handoff,
          style: x.style,
          // Optional template settings; the API defaults apply when a template leaves them out.
          ...(x.redactPii !== undefined ? { redactPii: x.redactPii } : {}),
          guardrails: {
            blockedTopics: x.blockedTopics,
            ...(x.promptInjection !== undefined ? { promptInjection: x.promptInjection } : {}),
            ...(x.moderation !== undefined ? { moderation: x.moderation } : {}),
            refusalMessage,
          },
          // The readiness check compares the assistant's safeguards with the template's.
          templateId: t.id,
        }
      : {
          greeting: starting?.greeting ?? tx("Hi! How can I help you today?"),
          // Say that visitors talk to an AI assistant (AI Act art. 50), in words the readiness check knows; editable later.
          disclaimer: starting?.disclaimer ?? tx("You are talking to an AI assistant. It can make mistakes: check important information."),
          handoff: { enabled: false, message: STANDARD_TEXTS.handoff, url: null, label: null },
          guardrails: { refusalMessage },
        }),
  });
  const assistant = made.assistant;
  // The console's own address too, so the demo page can show the chat before the site has the code.
  const origins = [...new Set([...(s ? [s.origin] : []), location.origin])];
  const widget = await api("POST", "/widgets", {
    assistantId: assistant.id,
    name: (s ? s.host : name).slice(0, 100),
    allowedOrigins: origins,
    // A template's own choice, else the language of the assistant's texts (the installation's without a template):
    // a template without texts in the installation's language gives an English widget, not mixed languages.
    ...(t.widget?.defaultLocale || (x ? templateLanguage : language) ? { defaultLocale: t.widget?.defaultLocale || (x ? templateLanguage : language) } : {}),
    ...(t.widget
      ? {
          theme: { teaser: t.widget.teaser, ...(t.widget.preset ? { preset: t.widget.preset } : {}) },
          features: { helpCenter: t.widget.helpCenter, attachments: t.widget.attachments },
        }
      : {}),
  });
  return { assistant, widget: widget.widget, snippet: widget.embedSnippet, sourceIds };
}

function done(r, s) {
  const demo = `${location.origin}/demo?widget=${encodeURIComponent(r.widget.id)}`;
  return h(
    "div",
    { class: "qs-done" },
    notice(tx("Your assistant is ready.")),
    h(
      "ul",
      { class: "steps" },
      s ? h("li", {}, h("span", { class: "badge", text: tx("started") }), " ", tx("Reading {0}: this runs in the background and takes a few minutes. Progress is under Knowledge.", s.host)) : null,
      h("li", {}, h("span", { class: "badge ok", text: tx("done") }), " ", tx("Assistant \"{0}\"", r.assistant.name)),
      h("li", {}, h("span", { class: "badge ok", text: tx("done") }), " ", tx("Chat widget, allowed on {0}", r.widget.allowedOrigins.join(", "))),
    ),
    h("h3", { text: tx("Add it to your website") }),
    h("p", { class: "muted small", text: tx("Paste this code before </body> on every page where the chat should appear, or in your site builder's custom code setting.") }),
    h("pre", { text: r.snippet }),
    h(
      "div",
      { class: "row" },
      copyButton(r.snippet),
      h("a", { class: "btn", href: demo, target: "_blank", rel: "noopener", text: tx("Try it on a sample page") }),
      h("a", { class: "btn", href: "#/assistants", onclick: () => document.querySelector("dialog[open]")?.close(), text: tx("Fine-tune the assistant") }),
    ),
    h("h3", { text: tx("Readiness check") }),
    readinessBox(r.widget.id),
  );
}
