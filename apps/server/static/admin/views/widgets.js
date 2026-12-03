import { tx } from "../lib/i18n.js";
import { api, confirmAction, copyButton, errorText, field, h, lines, modal, notice, THEMES } from "../lib/ui.js";
import { route } from "../lib/nav.js";

export async function widgets(main) {
  const [list, assistantsList] = await Promise.all([api("GET", "/widgets"), api("GET", "/assistants")]);
  const edit = (w) => widgetForm(w, assistantsList, () => route());
  main.append(
    h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", disabled: !assistantsList.length, onclick: () => edit(null), text: tx("New widget") })),
    h(
      "div",
      { class: "card" },
      list.length
        ? h(
            "table",
            {},
            h("thead", {}, h("tr", {}, [tx("Name"), tx("Assistant"), tx("Allowed websites"), ""].map((t) => h("th", { text: t })))),
            h(
              "tbody",
              {},
              list.map((w) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("strong", { text: w.name }), h("div", { class: "muted small mono", text: w.id })),
                  h("td", { text: assistantsList.find((a) => a.id === w.assistantId)?.name ?? w.assistantId }),
                  h("td", { class: "small" }, w.allowedOrigins.length ? w.allowedOrigins.join(", ") : h("span", { class: "badge bad", text: tx("none (blocked everywhere)") })),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", onclick: () => showSnippet(w), text: tx("Embed") }),
                    h("a", { class: "btn", href: `/demo?widget=${encodeURIComponent(w.id)}`, target: "_blank", rel: "noopener", text: tx("Try") }),
                    h("button", { class: "btn", onclick: () => edit(w), text: tx("Edit") }),
                    h("button", {
                      class: "btn",
                      text: tx("Rotate secret"),
                      onclick: async () => {
                        if (!(await confirmAction(tx("Rotate the identity secret? User tokens signed with the old secret stop working immediately."), tx("Rotate secret")))) return;
                        const r = await api("POST", `/widgets/${w.id}/rotate-secret`);
                        modal(tx("New identity secret"), secretBox(r.identitySecret));
                      },
                    }),
                    h("button", {
                      class: "btn danger",
                      text: tx("Delete"),
                      onclick: async () => {
                        if (!(await confirmAction(tx("Delete widget \"{0}\"? Its conversations are deleted too.", w.name), tx("Delete")))) return;
                        await api("DELETE", `/widgets/${w.id}`);
                        route();
                      },
                    }),
                  ),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: assistantsList.length ? tx("No widgets yet.") : tx("Create an assistant first.") }),
    ),
  );
}

export function secretBox(secret) {
  return h(
    "div",
    { class: "secret" },
    h("strong", { text: tx("Identity secret (shown once)") }),
    h("p", { class: "small muted", text: tx("Store it in your backend only. It signs the user tokens that tell the assistant who is signed in. Never put it in browser code.") }),
    h("pre", { text: secret }),
    copyButton(secret),
  );
}

async function showSnippet(w) {
  const { html } = await api("GET", `/widgets/${w.id}/snippet`);
  modal(
    tx("Embed {0}", w.name),
    h(
      "div",
      {},
      h("p", { text: tx("Paste before </body> on any page of an allowed website:") }),
      h("pre", { text: html }),
      copyButton(html),
      h("p", { class: "small muted", text: tx("Optional attributes: data-locale, data-position, data-preset (default, institutional, minimal, rounded), data-accent-color (a colour, or \"auto\" for the site's brand colour), data-mode, data-z-index, data-offset-x and data-offset-y (distance in px from the side and the bottom), data-storage (local, or session to forget the conversation when the tab is closed), data-nonce (CSP nonce for the widget's styles; default: the script's own), data-icon, data-icon-url, data-launcher-label, data-teaser, data-teaser-delay, data-open, data-launcher=\"false\". An attribute on the page wins over the settings saved here. JavaScript API: window.EmbedAssistant (open, close, toggle, ask, setContext, identify, on).") }),
    ),
  );
}

const MAX_START_LINKS = 6;

/** Design presets of the widget (theme.preset). */
const PRESETS = () => [
  ["default", tx("Default")],
  ["institutional", tx("Institutional – public administration, Bootstrap Italia look, uses the site's brand colour")],
  ["minimal", tx("Minimal")],
  ["rounded", tx("Rounded")],
];

/** Languages the widget ships (packages/widget/src/i18n.ts), named in their own language. */
const WIDGET_LOCALES = [
  ["it", "Italiano"],
  ["en", "English"],
  ["de", "Deutsch"],
  ["fr", "Français"],
  ["es", "Español"],
  ["pt", "Português"],
  ["zh", "中文"],
  ["ja", "日本語"],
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
function choice(options, current) {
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

/** A select of the widget languages; a saved value outside the list is kept as an option. */
const localeSelect = (current) => choice([["", tx("auto (visitor's browser)")], ...WIDGET_LOCALES], current ?? "");

let hintIds = 0;
/** A checkbox with its explanation visible under it (and read with it by screen readers). */
function checkWithHint(input, label, hint) {
  const id = `widget-hint-${++hintIds}`;
  input.setAttribute("aria-describedby", id);
  return h("div", {}, h("label", { class: "check" }, input, label), h("p", { id, class: "muted small", style: "margin:2px 0 0 24px", text: hint }));
}

/** One explanation for a row of fields, visible under it and read with each of them. */
function rowHint(hint, ...inputs) {
  const id = `widget-hint-${++hintIds}`;
  for (const input of inputs) input.setAttribute("aria-describedby", id);
  return h("p", { id, class: "muted small", style: "margin:0", text: hint });
}

/** One row per start-screen link (label, address, optional description, icon); other keys of a saved link are kept. */
function linksEditor(initial) {
  const rows = h("div", { class: "link-rows" });
  const add = h("button", { type: "button", class: "btn", text: tx("Add link") });
  const sync = () => {
    add.disabled = rows.children.length >= MAX_START_LINKS;
  };
  const row = (l = {}) => {
    const label = h("input", { value: l.label ?? "", maxlength: 60, placeholder: tx("Label"), "aria-label": tx("Label") });
    const url = h("input", { type: "url", value: l.url ?? "", placeholder: "https://…", "aria-label": tx("Address") });
    const description = h("input", { value: l.description ?? "", maxlength: 140, placeholder: tx("Short description (optional)"), "aria-label": tx("Short description (optional)") });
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
      h("span", { class: "hint", text: tx("Up to 6, e.g. your help center, status page or contact form. Empty rows are ignored.") }),
    ),
    /** Rows with neither a label nor an address are dropped; half-filled rows reach the API and fail validation there. */
    value: () => [...rows.children].map((r) => r.linkValue()).filter((l) => l.label || l.url),
  };
}

/** First choice of the layout variants: nothing saved, the style decides. */
const AS_STYLE = () => ["", tx("As in the style")];

function widgetForm(w, assistantsList, done) {
  const t = w?.theme ?? {};
  const f = {
    name: h("input", { value: w?.name ?? "", required: true }),
    assistantId: h("select", {}, assistantsList.map((a) => h("option", { value: a.id, text: a.name }))),
    origins: h("textarea", { value: (w?.allowedOrigins ?? [location.origin]).join("\n"), rows: 3 }),
    preset: choice(PRESETS(), t.preset ?? "default"),
    accent: h("input", { type: "color", value: t.accentColor ?? "#2563eb" }),
    mode: choice(Object.entries(THEMES()), t.mode ?? "auto"),
    position: choice([["bottom-right", tx("Bottom right")], ["bottom-left", tx("Bottom left")]], t.position ?? "bottom-right"),
    radius: h("input", { type: "number", min: 0, max: 24, value: String(t.radius ?? 16) }),
    feedbackStyle: choice([AS_STYLE(), ["icons", tx("Icons")], ["text", tx("Text (\"Was this answer helpful? Yes / No\")")]], t.feedbackStyle ?? ""),
    messageMeta: choice([AS_STYLE(), ["none", tx("No header")], ["name-time", tx("Name and time")]], t.messageMeta ?? ""),
    sections: choice([AS_STYLE(), ["true", tx("Yes")], ["false", tx("No")]], typeof t.sections === "boolean" ? String(t.sections) : ""),
    icon: choice([["chat", tx("Chat bubble")], ["help", tx("Question mark")], ["support", tx("Headset")], ["sparkle", tx("Sparkle")]], t.icon ?? "chat"),
    launcherShape: choice([AS_STYLE(), ["circle", tx("Round")], ["square", tx("Square")]], t.launcherShape ?? ""),
    iconUrl: h("input", { type: "url", value: t.iconUrl ?? "", placeholder: "https://…/logo.svg" }),
    launcherLabel: h("input", { value: t.launcherLabel ?? "", maxlength: 40, placeholder: tx("none (icon only)") }),
    teaser: h("input", { value: t.teaser ?? "", maxlength: 140, placeholder: tx("none") }),
    teaserDelay: h("input", { type: "number", min: 0, max: 120, value: String(t.teaserDelay ?? 8) }),
    zIndex: h("input", { type: "number", min: 0, max: 2147483647, value: t.zIndex ?? "", placeholder: tx("As in the style") }),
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
    locale: localeSelect(w?.defaultLocale ?? null),
    budget: h("input", { type: "number", min: 1, value: w?.dailyTokenBudget ?? "", placeholder: tx("server default") }),
    feedback: h("input", { type: "checkbox", checked: w ? w.features.feedback : true }),
    sources: h("input", { type: "checkbox", checked: w ? w.features.sources : true }),
    history: h("input", { type: "checkbox", checked: w ? w.features.history : true }),
    storage: choice([["local", tx("In the browser (also after closing)")], ["session", tx("Only in the open tab")]], w?.features.storage ?? "local"),
    voice: h("input", { type: "checkbox", checked: w ? w.features.voice : false }),
    attachments: h("input", { type: "checkbox", checked: w ? w.features.attachments : false }),
    helpCenter: h("input", { type: "checkbox", checked: w ? w.features.helpCenter : false }),
  };
  f.assistantId.value = w?.assistantId ?? assistantsList[0]?.id;
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        const body = {
          name: f.name.value.trim(),
          assistantId: f.assistantId.value,
          allowedOrigins: lines(f.origins.value).map((o) => (o === "*" ? o : o.replace(/\/+$/, ""))),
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
            icon: f.icon.value,
            launcherShape: f.launcherShape.value || undefined,
            iconUrl: textOrNull(f.iconUrl),
            launcherLabel: textOrNull(f.launcherLabel),
            teaser: textOrNull(f.teaser),
            teaserDelay: Number(f.teaserDelay.value) || 0,
            zIndex: numberOrNull(f.zIndex),
            offsetX: numberOrNull(f.offsetX),
            offsetY: numberOrNull(f.offsetY),
            subtitle: textOrNull(f.subtitle),
            intro: textOrNull(f.intro),
            suggestionsTitle: textOrNull(f.suggestionsTitle),
            linksTitle: textOrNull(f.linksTitle),
            notice: textOrNull(f.notice),
            noticeUrl: textOrNull(f.noticeUrl),
            privacyUrl: textOrNull(f.privacyUrl),
            links: f.links.value(),
          },
          defaultLocale: f.locale.value || null,
          dailyTokenBudget: f.budget.value ? Number(f.budget.value) : null,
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
        try {
          const r = await api(w ? "PATCH" : "POST", w ? `/widgets/${w.id}` : "/widgets", body);
          dlg.close();
          done();
          if (!w) modal(tx("Widget created"), h("div", {}, h("p", { text: tx("Embed snippet:") }), h("pre", { text: r.embedSnippet }), copyButton(r.embedSnippet), secretBox(r.identitySecret)));
        } catch (err) {
          msg.replaceChildren(notice(errorText(err), true));
        }
      },
    },
    h("div", { class: "two" }, field(tx("Name"), f.name), field(tx("Assistant"), f.assistantId)),
    field(tx("Allowed websites"), f.origins, tx("One origin per line, e.g. https://www.example.com. Use * only for testing.")),
    field(tx("Style"), f.preset, tx("Fonts, shapes and layout of the chat. The settings below apply on top of it; corner radius applies to the Default style only.")),
    h(
      "div",
      { class: "two" },
      field(tx("Accent color"), f.accent, tx("The Institutional style takes the colour from the site when the site declares one, and uses this one otherwise. The other styles always use this colour, unless the embed code has data-accent-color=\"auto\".")),
      field(tx("Theme"), f.mode),
    ),
    h("div", { class: "two" }, field(tx("Corner radius"), f.radius), field(tx("Answer rating"), f.feedbackStyle, tx("Used when Feedback buttons is checked below."))),
    h(
      "div",
      { class: "two" },
      field(tx("Message header"), f.messageMeta, tx("Who wrote each message and when, shown above it.")),
      field(tx("Start screen headings"), f.sections, tx("Headings over the suggested questions and over the links.")),
    ),
    h("div", { class: "two" }, field(tx("Icon"), f.icon), field(tx("Button text"), f.launcherLabel, tx("Shown next to the icon, e.g. \"Ask us\". Makes the button easier to notice."))),
    h(
      "div",
      { class: "two" },
      field(tx("Button shape"), f.launcherShape),
      field(tx("Your own icon (optional)"), f.iconUrl, tx("A square image at an https:// address, such as your logo. Replaces the built-in icon.")),
    ),
    h("div", { class: "two" }, field(tx("Hint message"), f.teaser, tx("Appears next to the button once per visit, e.g. \"Questions about your bill? Ask me.\" Closing it or opening the chat hides it.")), field(tx("Show hint after (seconds)"), f.teaserDelay)),
    h(
      "fieldset",
      { class: "box" },
      h("legend", { text: tx("Position and stacking") }),
      h(
        "div",
        { class: "two" },
        field(tx("Position"), f.position),
        field(tx("Stacking order (z-index)"), f.zIndex, tx("Empty: the style's value (1035 for Institutional, otherwise above everything on the page). Set it if the chat covers cookie banners or menus, or they cover it.")),
      ),
      h("div", { class: "two" }, field(tx("Distance from the side (px)"), f.offsetX), field(tx("Distance from the bottom (px)"), f.offsetY)),
      rowHint(tx("0 to 400 px from the side and the bottom of the window, to move the button away from other floating buttons, such as accessibility tools or \"back to top\". Empty: the style's value."), f.offsetX, f.offsetY),
    ),
    h(
      "fieldset",
      { class: "box" },
      h("legend", { text: tx("Start screen and header") }),
      field(tx("Subtitle"), f.subtitle, tx("A line under the chat title, e.g. the name of your organisation.")),
      field(tx("Introduction"), f.intro, tx("A paragraph under the greeting, e.g. what the assistant can help with.")),
      h("div", { class: "two" }, field(tx("Heading of the suggested questions"), f.suggestionsTitle), field(tx("Heading of the links"), f.linksTitle)),
      rowHint(tx("Shown only with start screen headings (Institutional style, or Start screen headings: Yes). Empty: the built-in heading, in the visitor's language."), f.suggestionsTitle, f.linksTitle),
      h("div", { class: "two" }, field(tx("Notice"), f.notice, tx("Shown at the top of the start screen, e.g. a service outage or holiday opening hours.")), field(tx("Notice link (optional)"), f.noticeUrl)),
      field(tx("Privacy notice (optional)"), f.privacyUrl, tx("The address of your privacy notice. The chat links it at the bottom as \"Privacy notice\".")),
    ),
    f.links.el,
    h("div", { class: "two" }, field(tx("Default UI language"), f.locale), field(tx("Daily token budget"), f.budget)),
    h("div", { class: "row" }, h("label", { class: "check" }, f.feedback, tx("Feedback buttons")), h("label", { class: "check" }, f.sources, tx("Show sources")), h("label", { class: "check" }, f.history, tx("Conversation history"))),
    field(tx("Where the conversation is kept"), f.storage, tx("Only in the open tab: the conversation is forgotten when the visitor closes the tab, so on shared computers, as in libraries and at public counters, the next person does not see it.")),
    checkWithHint(f.voice, tx("Voice input"), tx("Voice input uses the browser's speech recognition; Chrome and Edge send the audio to their vendor's speech service, Safari may process it on the device.")),
    checkWithHint(f.attachments, tx("Attachments"), tx("Visitors can attach files (PDF, Word, text) and screenshots. Files work with any language model; images need a model that can see them (see Models).")),
    checkWithHint(f.helpCenter, tx("Help center tabs"), tx("Home, Messages and Help tabs at the bottom of the panel. Help lists the knowledge as articles visitors can browse, search and read.")),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: w ? tx("Save") : tx("Create") })),
  );
  const dlg = modal(w ? tx("Edit {0}", w.name) : tx("New widget"), form, { wide: true });
}
