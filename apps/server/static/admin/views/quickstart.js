// ------------------------------------------------------------------ Quick setup
// One dialog from nothing to a chat on the visitor's website: what it is for (a template), the
// website to learn from and allow, a name. It creates a knowledge source, an assistant and a
// widget with the same API calls as the separate pages, then shows the embed code.
import { LANG, tx } from "../lib/i18n.js";
import { api, copyButton, errorText, field, h, modal, notice } from "../lib/ui.js";
import { route } from "../lib/nav.js";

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

export async function quickStart() {
  const templates = await api("GET", `/assistant-templates?locale=${LANG}`).catch(() => []);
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
  const defaultName = (t) => (t.id ? t.name : tx("Assistant"));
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
      onsubmit: async (e) => {
        e.preventDefault();
        const s = site(f.website.value);
        if (f.website.value.trim() && !s) {
          msg.replaceChildren(notice(tx("That does not look like a web address. Try something like https://www.example.com."), true));
          return f.website.focus();
        }
        submit.disabled = true;
        msg.replaceChildren(notice(tx("Creating…")));
        try {
          const result = await create(picked, s, f.name.value.trim(), made);
          form.replaceWith(done(result, s));
        } catch (err) {
          msg.replaceChildren(notice(errorText(err), true));
          // The answers that went into what was created can no longer change.
          if (made.sourceIds?.length || made.assistant) for (const x of form.querySelectorAll("fieldset")) x.disabled = true;
          submit.textContent = tx("Try again");
          submit.disabled = false;
        }
      },
    },
    h("p", { class: "muted", text: tx("Three answers and the chat is ready for your website. You can change everything later.") }),
    h("fieldset", { class: "qs" }, h("legend", { text: tx("1. What will it help with?") }), h("div", { class: "choices" }, radios)),
    h(
      "fieldset",
      { class: "qs" },
      h("legend", { text: tx("2. Your website") }),
      field(tx("Address"), f.website, tx("The assistant learns from its pages (up to 200, kept up to date weekly) and the chat is allowed there. Leave empty to add knowledge later.")),
    ),
    h("fieldset", { class: "qs" }, h("legend", { text: tx("3. Name") }), field(tx("Name"), f.name, tx("Shown to your team; visitors see the greeting."))),
    msg,
    h("div", { class: "row end" }, submit),
  );
  const dlg = modal(tx("Quick setup"), form, { wide: true });
  dlg.addEventListener("close", () => route());
  radios[0].querySelector("input").focus();
}

/**
 * Knowledge, then the assistant that answers from it, then the widget that shows it. Each step
 * is kept in `made`, so a retry after a failure skips what already exists.
 */
async function create(t, s, name, made) {
  made.sourceIds ??= s ? [(await api("POST", "/sources", { name: s.host.slice(0, 100), type: "website", url: s.url, maxPages: 200, syncIntervalHours: 168 })).id] : [];
  const sourceIds = made.sourceIds;
  const x = t.assistant;
  // Visitor-facing texts default to the console's language, as in the assistant form (the API's defaults are English).
  const refusalMessage = x?.refusalMessage || tx("Sorry, I can't help with that. Is there something else I can help you with?");
  made.assistant ??= await api("POST", "/assistants", {
    name,
    sourceIds,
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
            refusalMessage,
          },
        }
      : {
          greeting: tx("Hi! How can I help you today?"),
          handoff: { enabled: false, message: tx("I've passed this conversation to our team. Someone will get back to you as soon as possible."), url: null, label: null },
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
    ...(t.widget
      ? {
          theme: { teaser: t.widget.teaser, ...(t.widget.preset ? { preset: t.widget.preset } : {}) },
          features: { helpCenter: t.widget.helpCenter, attachments: t.widget.attachments },
          ...(t.widget.defaultLocale ? { defaultLocale: t.widget.defaultLocale } : {}),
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
  );
}
