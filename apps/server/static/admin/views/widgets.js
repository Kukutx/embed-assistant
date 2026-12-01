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
      h("p", { text: "Paste before </body> on any page of an allowed website:" }),
      h("pre", { text: html }),
      copyButton(html),
      h("p", { class: "small muted", text: tx("Optional attributes: data-locale, data-position, data-accent-color, data-mode, data-icon, data-icon-url, data-launcher-label, data-teaser, data-teaser-delay, data-open, data-launcher=\"false\". JavaScript API: window.EmbedAssistant (open, close, toggle, ask, setContext, identify, on).") }),
    ),
  );
}

const MAX_START_LINKS = 6;

/** One row per start-screen link (label, address, optional description), so any text round-trips. */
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
    const el = h(
      "div",
      { class: "link-row" },
      label,
      url,
      description,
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
    el.linkValue = () => ({ label: label.value.trim(), url: url.value.trim(), description: description.value.trim() || null });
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

function widgetForm(w, assistantsList, done) {
  const f = {
    name: h("input", { value: w?.name ?? "", required: true }),
    assistantId: h("select", {}, assistantsList.map((a) => h("option", { value: a.id, text: a.name }))),
    origins: h("textarea", { value: (w?.allowedOrigins ?? [location.origin]).join("\n"), rows: 3 }),
    accent: h("input", { type: "color", value: w?.theme.accentColor ?? "#2563eb" }),
    mode: h("select", {}, Object.entries(THEMES()).map(([m, name]) => h("option", { value: m, text: name }))),
    position: h("select", {}, ["bottom-right", "bottom-left"].map((m) => h("option", { value: m, text: m }))),
    radius: h("input", { type: "number", min: 0, max: 24, value: String(w?.theme.radius ?? 16) }),
    icon: h("select", {}, [["chat", tx("Chat bubble")], ["help", tx("Question mark")], ["support", tx("Headset")], ["sparkle", tx("Sparkle")]].map(([v, t]) => h("option", { value: v, text: t }))),
    iconUrl: h("input", { type: "url", value: w?.theme.iconUrl ?? "", placeholder: "https://…/logo.svg" }),
    launcherLabel: h("input", { value: w?.theme.launcherLabel ?? "", maxlength: 40, placeholder: tx("none (icon only)") }),
    teaser: h("input", { value: w?.theme.teaser ?? "", maxlength: 140, placeholder: tx("none") }),
    teaserDelay: h("input", { type: "number", min: 0, max: 120, value: String(w?.theme.teaserDelay ?? 8) }),
    notice: h("input", { value: w?.theme.notice ?? "", maxlength: 200, placeholder: tx("none") }),
    noticeUrl: h("input", { type: "url", value: w?.theme.noticeUrl ?? "", placeholder: "https://…" }),
    links: linksEditor(w?.theme.links ?? []),
    locale: h("input", { value: w?.defaultLocale ?? "", placeholder: tx("auto (visitor's browser)") }),
    budget: h("input", { type: "number", min: 1, value: w?.dailyTokenBudget ?? "", placeholder: tx("server default") }),
    feedback: h("input", { type: "checkbox", checked: w ? w.features.feedback : true }),
    sources: h("input", { type: "checkbox", checked: w ? w.features.sources : true }),
    history: h("input", { type: "checkbox", checked: w ? w.features.history : true }),
    voice: h("input", { type: "checkbox", checked: w ? w.features.voice : false }),
    attachments: h("input", { type: "checkbox", checked: w ? w.features.attachments : false }),
    helpCenter: h("input", { type: "checkbox", checked: w ? w.features.helpCenter : false }),
  };
  f.assistantId.value = w?.assistantId ?? assistantsList[0]?.id;
  f.mode.value = w?.theme.mode ?? "auto";
  f.position.value = w?.theme.position ?? "bottom-right";
  f.icon.value = w?.theme.icon ?? "chat";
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
          theme: {
            accentColor: f.accent.value,
            mode: f.mode.value,
            position: f.position.value,
            radius: Number(f.radius.value),
            icon: f.icon.value,
            iconUrl: f.iconUrl.value.trim() || null,
            launcherLabel: f.launcherLabel.value.trim() || null,
            teaser: f.teaser.value.trim() || null,
            teaserDelay: Number(f.teaserDelay.value) || 0,
            notice: f.notice.value.trim() || null,
            noticeUrl: f.noticeUrl.value.trim() || null,
            links: f.links.value(),
          },
          defaultLocale: f.locale.value.trim() || null,
          dailyTokenBudget: f.budget.value ? Number(f.budget.value) : null,
          features: { feedback: f.feedback.checked, sources: f.sources.checked, history: f.history.checked, voice: f.voice.checked, attachments: f.attachments.checked, helpCenter: f.helpCenter.checked },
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
    h("div", { class: "two" }, field(tx("Accent color"), f.accent), field(tx("Theme"), f.mode)),
    h("div", { class: "two" }, field(tx("Position"), f.position), field(tx("Corner radius"), f.radius)),
    h("div", { class: "two" }, field(tx("Icon"), f.icon), field(tx("Button text"), f.launcherLabel, tx("Shown next to the icon, e.g. \"Ask us\". Makes the button easier to notice."))),
    h("div", { class: "two" }, field(tx("Hint message"), f.teaser, tx("Appears next to the button once per visit, e.g. \"Questions about your bill? Ask me.\" Closing it or opening the chat hides it.")), field(tx("Show hint after (seconds)"), f.teaserDelay)),
    h("div", { class: "two" }, field(tx("Notice"), f.notice, tx("Shown at the top of the start screen, e.g. a service outage or holiday opening hours.")), field(tx("Notice link (optional)"), f.noticeUrl)),
    f.links.el,
    field(tx("Your own icon (optional)"), f.iconUrl, tx("A square image at an https:// address, such as your logo. Replaces the built-in icon.")),
    h("div", { class: "two" }, field(tx("Default UI language"), f.locale), field(tx("Daily token budget"), f.budget)),
    h("div", { class: "row" }, h("label", { class: "check" }, f.feedback, tx("Feedback buttons")), h("label", { class: "check" }, f.sources, tx("Show sources")), h("label", { class: "check" }, f.history, tx("Conversation history")), h("label", { class: "check" }, f.voice, tx("Voice input")), h("label", { class: "check", title: tx("Visitors can attach files (PDF, Word, text) and screenshots. Files work with any language model; images need a model that can see them (see Models).") }, f.attachments, tx("Attachments")), h("label", { class: "check", title: tx("Home, Messages and Help tabs at the bottom of the panel. Help lists the knowledge as articles visitors can browse, search and read.") }, f.helpCenter, tx("Help center tabs"))),
    h("p", { class: "muted small", style: "margin-top:4px", text: tx("Voice input uses the browser's speech recognition; Chrome and Edge send the audio to their vendor's speech service, Safari may process it on the device.") }),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: w ? tx("Save") : tx("Create") })),
  );
  const dlg = modal(w ? tx("Edit {0}", w.name) : tx("New widget"), form);
}

