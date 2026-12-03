import { allowed } from "../lib/auth.js";
import { LANG, tx } from "../lib/i18n.js";
import { api, confirmAction, errorText, field, fmtDate, h, lines, modal, notice, showError } from "../lib/ui.js";
import { route } from "../lib/nav.js";
import { GUARDRAIL_LABELS } from "./insights.js";
import { quickStart } from "./quickstart.js";

export async function assistants(main) {
  const [list, sources, models, actionList, mcpList, playbookList] = await Promise.all([
    api("GET", "/assistants"),
    api("GET", "/sources"),
    api("GET", "/models"),
    api("GET", "/actions"),
    api("GET", "/mcp-servers"),
    api("GET", "/playbooks").then((r) => r.items),
  ]);
  const edit = (a) => assistantForm(a, sources, models, actionList, mcpList, () => route(), playbookList);
  main.append(
    h(
      "div",
      { class: "row", style: "margin-bottom:12px" },
      h("button", { class: "btn primary", onclick: () => edit(null), text: tx("New assistant") }),
      h("button", { class: "btn", onclick: () => quickStart(), text: tx("Quick setup") }),
    ),
    h(
      "div",
      { class: "card" },
      list.length
        ? h(
            "table",
            {},
            h("thead", {}, h("tr", {}, [tx("Name"), tx("Model"), tx("Knowledge sources"), tx("Mode"), tx("Updated"), ""].map((t) => h("th", { text: t })))),
            h(
              "tbody",
              {},
              list.map((a) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("strong", { text: a.name }), h("div", { class: "muted small", title: a.id, text: `v${a.version}` })),
                  h("td", {}, h("code", { text: a.modelAlias })),
                  h("td", { text: a.sourceIds.map((id) => sources.find((s) => s.id === id)?.name ?? id).join(", ") || "—" }),
                  h("td", { text: a.groundedOnly ? tx("Sources only") : tx("Sources + general") }),
                  h("td", { class: "small", text: fmtDate(a.updatedAt) }),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", onclick: () => edit(a), text: tx("Edit") }),
                    h("button", { class: "btn", onclick: () => versionHistory(a, { sources, actionList, mcpList, playbookList }), text: tx("History") }),
                    h("button", {
                      class: "btn danger",
                      text: tx("Delete"),
                      onclick: async () => {
                        if (!(await confirmAction(tx("Delete assistant \"{0}\" and its widgets?", a.name), tx("Delete")))) return;
                        await api("DELETE", `/assistants/${a.id}`);
                        route();
                      },
                    }),
                  ),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No assistants yet.") }),
    ),
  );
}

function assistantForm(a, sources, models, actionList, mcpList, done, playbookList = []) {
  const f = {
    name: h("input", { value: a?.name ?? "", required: true, maxlength: 100 }),
    instructions: h("textarea", { value: a?.instructions ?? "", rows: 6, placeholder: tx("Tone, scope, what to do when unsure…") }),
    modelAlias: h("select", {}, models.map((m) => h("option", { value: m.alias, text: m.alias }))),
    greeting: h("input", { value: a?.greeting ?? tx("Hi! How can I help you today?") }),
    suggestions: h("textarea", { value: (a?.suggestions ?? []).join("\n"), rows: 3 }),
    placeholder: h("input", { value: a?.placeholder ?? "" }),
    disclaimer: h("input", { value: a?.disclaimer ?? "" }),
    groundedOnly: h("input", { type: "checkbox", checked: a ? a.groundedOnly : true }),
    followUps: h("input", { type: "checkbox", checked: a ? a.followUps : true }),
    queryRewrite: h("input", { type: "checkbox", checked: a ? a.queryRewrite : true }),
    agenticSearch: h("input", { type: "checkbox", checked: a ? a.agenticSearch : true }),
    clientTools: h("input", { type: "checkbox", checked: a ? a.clientTools : true }),
    redactPii: h("input", { type: "checkbox", checked: a ? a.redactPii : false }),
    memory: h("input", { type: "checkbox", checked: a ? a.memory : false }),
    handoffEnabled: h("input", { type: "checkbox", checked: a?.handoff?.enabled ?? false }),
    handoffMessage: h("input", { value: a?.handoff?.message ?? tx("I've passed this conversation to our team. Someone will get back to you as soon as possible.") }),
    handoffUrl: h("input", { value: a?.handoff?.url ?? "", placeholder: "https://example.com/contact" }),
    handoffLabel: h("input", { value: a?.handoff?.label ?? "", placeholder: tx("Talk to a person") }),
    blockedTerms: h("textarea", { value: (a?.guardrails?.blockedTerms ?? []).join("\n"), rows: 3, placeholder: tx("One word or phrase per line") }),
    blockedTopics: h("textarea", { value: (a?.guardrails?.blockedTopics ?? []).join("\n"), rows: 3, placeholder: tx("e.g. medical diagnosis\ncompetitor products") }),
    moderation: h("input", { type: "checkbox", checked: a?.guardrails?.moderation ?? false }),
    promptInjection: h("input", { type: "checkbox", checked: a?.guardrails?.promptInjection ?? false }),
    checkAnswers: h("input", { type: "checkbox", checked: a?.guardrails?.checkAnswers ?? true }),
    refusalMessage: h("input", { value: a?.guardrails?.refusalMessage ?? tx("Sorry, I can't help with that. Is there something else I can help you with?"), maxlength: 1000 }),
    changeNote: h("input", { maxlength: 500, placeholder: tx("What changed and why (optional)") }),
    tone: h("select", {}, [["neutral", tx("Neutral")], ["friendly", tx("Friendly")], ["formal", tx("Formal")]].map(([v, t]) => h("option", { value: v, text: t }))),
    length: h("select", {}, [["short", tx("Short")], ["medium", tx("Medium")], ["detailed", tx("Detailed")]].map(([v, t]) => h("option", { value: v, text: t }))),
    timeZone: h("input", { value: a?.style?.timeZone ?? "", maxlength: 64, placeholder: tx("visitor's time zone"), list: "ea-timezones" }),
  };
  f.tone.value = a?.style?.tone ?? "neutral";
  f.length.value = a?.style?.length ?? "medium";
  // New assistants can start from a template for a common use; it only fills the fields below.
  const templatePick = a ? null : h("select", {}, h("option", { value: "", text: tx("Blank assistant") }));
  const templateHint = h("span", { class: "hint", text: tx("Fills instructions, texts and settings for a common use. You can change everything afterwards.") });
  if (templatePick) {
    // "Blank assistant" puts back what the form started with.
    const blank = {
      name: f.name.value, instructions: f.instructions.value, greeting: f.greeting.value, suggestions: f.suggestions.value,
      placeholder: f.placeholder.value, disclaimer: f.disclaimer.value, handoffEnabled: f.handoffEnabled.checked,
      handoffMessage: f.handoffMessage.value, tone: f.tone.value, length: f.length.value, blockedTopics: f.blockedTopics.value,
      refusalMessage: f.refusalMessage.value, redactPii: f.redactPii.checked, promptInjection: f.promptInjection.checked,
      hint: templateHint.textContent,
    };
    api("GET", `/assistant-templates?locale=${LANG}`)
      .then((list) => {
        for (const t of list) templatePick.append(h("option", { value: t.id, text: t.name }));
        templatePick.onchange = () => {
          const t = list.find((x) => x.id === templatePick.value);
          if (!t) {
            for (const k of ["instructions", "greeting", "suggestions", "placeholder", "disclaimer", "handoffMessage", "tone", "length", "blockedTopics", "refusalMessage"]) f[k].value = blank[k];
            for (const k of ["handoffEnabled", "redactPii", "promptInjection"]) f[k].checked = blank[k];
            if (list.some((o) => o.name === f.name.value)) f.name.value = blank.name;
            templateHint.textContent = blank.hint;
            return;
          }
          const x = t.assistant;
          if (!f.name.value.trim() || list.some((o) => o.name === f.name.value)) f.name.value = t.name;
          f.instructions.value = x.instructions;
          f.greeting.value = x.greeting;
          f.suggestions.value = x.suggestions.join("\n");
          f.placeholder.value = x.placeholder ?? "";
          f.disclaimer.value = x.disclaimer ?? "";
          f.handoffEnabled.checked = x.handoff.enabled;
          f.handoffMessage.value = x.handoff.message;
          f.tone.value = x.style.tone;
          f.length.value = x.style.length;
          f.blockedTopics.value = x.blockedTopics.join("\n");
          // Optional template settings; a template without them leaves the form's defaults.
          f.refusalMessage.value = x.refusalMessage ?? blank.refusalMessage;
          f.redactPii.checked = x.redactPii ?? blank.redactPii;
          f.promptInjection.checked = x.promptInjection ?? blank.promptInjection;
          templateHint.textContent = `${t.description} ${tx("Fits: {0}.", t.fitsFor)}`;
        };
      })
      .catch(() => templatePick.closest("label")?.remove());
  }
  const playbookChecks = playbookList.map((x) => {
    const c = h("input", { type: "checkbox", value: x.id, checked: a?.playbookIds?.includes(x.id) });
    return h("label", { class: "check" }, c, `${x.title} `, h("code", { text: x.name }), x.enabled ? null : h("span", { class: "badge", text: tx("disabled") }));
  });
  const actionChecks = actionList.map((x) => {
    const c = h("input", { type: "checkbox", value: x.id, checked: a?.actionIds?.includes(x.id) });
    return h("label", { class: "check" }, c, `${x.title} `, h("code", { text: x.name }), x.confirm ? h("span", { class: "badge warn", text: tx("asks first") }) : null, x.enabled ? null : h("span", { class: "badge", text: tx("disabled") }));
  });
  const mcpChecks = mcpList.map((x) => {
    const c = h("input", { type: "checkbox", value: x.id, checked: a?.mcpServerIds?.includes(x.id) });
    return h("label", { class: "check" }, c, `${x.title} `, h("span", { class: "muted small", text: tx("{0} tools", x.tools.length) }), x.lastError ? h("span", { class: "badge bad", text: tx("error") }) : null, x.enabled ? null : h("span", { class: "badge", text: tx("disabled") }));
  });
  f.modelAlias.value = a?.modelAlias ?? "standard";
  const sourceChecks = sources.map((s) => {
    const c = h("input", { type: "checkbox", value: s.id, checked: a?.sourceIds.includes(s.id) });
    return h("label", { class: "check" }, c, `${s.name} `, h("span", { class: "badge", text: s.access.join(", ") }));
  });
  const msg = h("div");
  // The configuration in the form, as the API takes it (saved on submit, tried in the preview).
  const collect = () => ({
    name: f.name.value.trim(),
    instructions: f.instructions.value,
    modelAlias: f.modelAlias.value,
    greeting: f.greeting.value,
    suggestions: lines(f.suggestions.value),
    placeholder: f.placeholder.value.trim() || null,
    disclaimer: f.disclaimer.value.trim() || null,
    sourceIds: sourceChecks.map((l) => l.querySelector("input")).filter((c) => c.checked).map((c) => c.value),
    groundedOnly: f.groundedOnly.checked,
    mcpServerIds: mcpChecks.map((l) => l.querySelector("input")).filter((c) => c.checked).map((c) => c.value),
    actionIds: actionChecks.map((l) => l.querySelector("input")).filter((c) => c.checked).map((c) => c.value),
    followUps: f.followUps.checked,
    queryRewrite: f.queryRewrite.checked,
    agenticSearch: f.agenticSearch.checked,
    clientTools: f.clientTools.checked,
    redactPii: f.redactPii.checked,
    memory: f.memory.checked,
    playbookIds: playbookChecks.map((l) => l.querySelector("input")).filter((c) => c.checked).map((c) => c.value),
    style: { tone: f.tone.value, length: f.length.value, timeZone: f.timeZone.value.trim() || null },
    handoff: {
      enabled: f.handoffEnabled.checked,
      message: f.handoffMessage.value.trim() || tx("I've passed this conversation to our team."),
      url: f.handoffUrl.value.trim() || null,
      label: f.handoffLabel.value.trim() || null,
    },
    guardrails: {
      blockedTerms: lines(f.blockedTerms.value),
      blockedTopics: lines(f.blockedTopics.value),
      moderation: f.moderation.checked,
      promptInjection: f.promptInjection.checked,
      checkAnswers: f.checkAnswers.checked,
      refusalMessage: f.refusalMessage.value.trim() || undefined,
      ...(a?.guardrails?.supportMessage ? { supportMessage: a.guardrails.supportMessage } : {}),
    },
  });
  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        const body = { ...collect(), ...(f.changeNote.value.trim() ? { changeNote: f.changeNote.value.trim() } : {}) };
        try {
          await api(a ? "PATCH" : "POST", a ? `/assistants/${a.id}` : "/assistants", body);
          dlg.close();
          done();
        } catch (err) {
          msg.replaceChildren(notice(errorText(err), true));
        }
      },
    },
    templatePick ? h("label", {}, tx("Start from"), templatePick, templateHint) : null,
    field(tx("Name"), f.name),
    field(tx("Instructions"), f.instructions, tx("Added to the system prompt. Safety and citation rules are always applied.")),
    h("div", { class: "two" }, field(tx("Model alias"), f.modelAlias), field(tx("Greeting"), f.greeting)),
    field(tx("Suggested questions"), f.suggestions, tx("One per line, up to 6.")),
    h("div", { class: "two" }, field(tx("Input placeholder"), f.placeholder), field(tx("Disclaimer"), f.disclaimer)),
    h("fieldset", { class: "box" }, h("legend", { text: tx("Knowledge sources") }), sourceChecks.length ? sourceChecks : h("span", { class: "muted", text: tx("No sources yet.") })),
    h("label", { class: "check" }, f.groundedOnly, tx("Answer only from knowledge sources (recommended for support)")),
    h("fieldset", { class: "box" }, h("legend", { text: tx("Playbooks") }), playbookChecks.length ? playbookChecks : h("span", { class: "muted", text: tx("No playbooks yet. Write them under Playbooks.") })),
    h("div", { class: "two" }, field(tx("Tone"), f.tone), field(tx("Answer length"), f.length)),
    field(tx("Time zone"), f.timeZone, tx("Where \"today\" is for the assistant, e.g. Europe/Rome. Empty: the visitor's own time zone.")),
    h("datalist", { id: "ea-timezones" }, (Intl.supportedValuesOf?.("timeZone") ?? []).map((z) => h("option", { value: z }))),
    h(
      "fieldset",
      { class: "box" },
      h("legend", { text: tx("Human handoff") }),
      h("label", { class: "check" }, f.handoffEnabled, tx("Offer “Talk to a person”: requests appear in the Inbox, and reach the handoff.requested webhook if you use one")),
      field(tx("Message shown to the visitor"), f.handoffMessage),
      h("div", { class: "two" }, field(tx("Contact link (optional)"), f.handoffUrl), field(tx("Button label"), f.handoffLabel)),
    ),
    h(
      "fieldset",
      { class: "box" },
      h("legend", { text: tx("Guardrails") }),
      h("div", { class: "two" }, field(tx("Blocked terms"), f.blockedTerms, tx("Questions containing one are refused without calling the model.")), field(tx("Blocked topics"), f.blockedTopics, tx("Checked by a classifier on the fast model."))),
      h("label", { class: "check" }, f.moderation, tx("Refuse harmful requests (violence, weapons, self-harm, sexual content, hate, illegal activity)")),
      h("label", { class: "check" }, f.promptInjection, tx("Refuse attempts to override the instructions or reveal the prompt")),
      h("label", { class: "check" }, f.checkAnswers, tx("Replace answers that contain a blocked term")),
      field(tx("Refusal message"), f.refusalMessage),
    ),
    h(
      "fieldset",
      { class: "box" },
      h("legend", { text: tx("Behaviour") }),
      h("label", { class: "check" }, f.followUps, tx("Suggest follow-up questions after answers")),
      h("label", { class: "check" }, f.redactPii, tx("Mask e-mails, phone numbers, card numbers and IBANs")),
      h("label", { class: "check" }, f.memory, tx("Remember signed-in users across conversations (they can see and erase it in the widget)")),
    ),
    // Search tuning and tools: folded away, open when the assistant already uses actions or MCP servers.
    h(
      "details",
      { class: "fold box", open: !!(a?.actionIds?.length || a?.mcpServerIds?.length) },
      h("summary", {}, h("strong", { text: tx("Advanced settings") })),
      h(
        "div",
        { class: "stack" },
        h(
          "fieldset",
          { class: "box" },
          h("legend", { text: tx("Knowledge search") }),
          h("label", { class: "check" }, f.queryRewrite, tx("Understand follow-up questions in context (query rewriting)")),
          h("label", { class: "check" }, f.agenticSearch, tx("Let the model run extra knowledge searches")),
        ),
        h("fieldset", { class: "box" }, h("legend", { text: tx("Actions (tools)") }), actionChecks.length ? actionChecks : h("span", { class: "muted", text: tx("No actions yet. Create them under Actions.") })),
        h("fieldset", { class: "box" }, h("legend", { text: tx("MCP servers") }), mcpChecks.length ? mcpChecks : h("span", { class: "muted", text: tx("None connected. Add them under MCP servers.") })),
        h("fieldset", { class: "box" }, h("legend", { text: tx("Page tools") }), h("label", { class: "check" }, f.clientTools, tx("Accept tools registered by the host page"))),
      ),
    ),
    field(tx("Change note"), f.changeNote, tx("Kept in the version history. Every save is a new version you can compare, evaluate and restore.")),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: a ? tx("Save") : tx("Create") })),
  );
  // The preview answers with what the form holds now; a new assistant has no name until it is typed.
  const pane = previewPane(() => {
    const draft = collect();
    return { ...(a ? { assistantId: a.id } : {}), draft: { ...draft, name: draft.name || tx("New assistant") } };
  });
  const dlg = modal(a ? tx("Edit {0}", a.name) : tx("New assistant"), h("div", { class: "with-preview" }, form, pane));
  dlg.classList.add("xwide");
}

/**
 * A small chat that answers with an unsaved configuration (POST /assistants/preview): nothing is stored,
 * and actions, MCP tools and page tools do not run. `config()` returns { assistantId?, draft }.
 */
// The widget's Markdown renderer (built with the widget), loaded once; plain text when the bundle is missing.
let markdownModule;
const loadMarkdown = () => (markdownModule ??= import("/widget/markdown.js").catch(() => null));
async function answerBody(text) {
  const md = await loadMarkdown();
  if (!md) return h("div", { class: "body", text });
  const body = h("div", { class: "body md" });
  body.append(md.renderMarkdown(text, { citation: (n) => h("sup", { class: "cite", text: `[${n}]` }) }));
  return body;
}

function previewPane(config) {
  let history = [];
  // Bumped by "Start over", so an answer still on its way does not bring the cleared turns back.
  let generation = 0;
  const log = h("div", { class: "pv-log", "aria-live": "polite" }, h("p", { class: "muted small", text: tx("Ask what visitors ask. Answers use the settings in the form, saved or not.") }));
  const input = h("textarea", { rows: 2, maxlength: 4000, placeholder: tx("Ask a question…"), "aria-label": tx("Question") });
  const ask = h("button", { class: "btn primary", type: "submit", text: tx("Ask") });
  const reset = h("button", { class: "btn", type: "button", text: tx("Start over") });
  const turn = (who, cls, ...content) => {
    const el = h("div", { class: `bubble ${cls}` }, h("div", { class: "who", text: who }), ...content);
    log.append(el);
    log.scrollTop = log.scrollHeight;
    return el;
  };
  reset.onclick = () => {
    generation += 1;
    history = [];
    log.replaceChildren(h("p", { class: "muted small", text: tx("Ask what visitors ask. Answers use the settings in the form, saved or not.") }));
    input.focus();
  };
  const submit = async () => {
    const question = input.value.trim();
    if (!question || ask.disabled) return;
    if (log.firstChild?.tagName === "P") log.replaceChildren();
    input.value = "";
    ask.disabled = true;
    const started = generation;
    turn(tx("You"), "visitor", h("div", { class: "body", text: question }));
    const pending = turn(tx("Assistant"), "ai", h("div", { class: "body muted", text: tx("Thinking…") }));
    try {
      const r = await api("POST", "/assistants/preview", { ...config(), question, history });
      const answer = await answerBody(r.answer || "…");
      // Checked after every wait: a reset during either drops this answer.
      if (started !== generation) return;
      const notes = [];
      if (r.guardrail) notes.push(h("span", { class: "badge warn", text: tx("Refused by a guardrail: {0}", GUARDRAIL_LABELS[r.guardrail.kind] ?? r.guardrail.kind) }));
      else if (r.refused) notes.push(h("span", { class: "badge warn", text: tx("Refused") }));
      if (r.handoff) notes.push(h("span", { class: "badge", text: tx("Asked for a person") }));
      const used = r.usage.inputTokens + r.usage.outputTokens;
      // replaceChildren would print a null as text: keep only the parts there are.
      pending.replaceChildren(...[
        h("div", { class: "who", text: tx("Assistant") }),
        answer,
        r.citations.length
          ? h("ol", { class: "pv-cites small" }, r.citations.map((c) => h("li", { value: c.index }, c.url ? h("a", { href: c.url, target: "_blank", rel: "noopener", text: c.title }) : c.title, c.verified ? h("span", { class: "badge ok", text: tx("verified") }) : null)))
          : null,
        h("div", { class: "pv-meta small muted" }, ...notes, used ? tx("{0} tokens · {1}s", used, (r.latencyMs / 1000).toFixed(1)) : tx("{0}s", (r.latencyMs / 1000).toFixed(1))),
      ].filter(Boolean));
      // Refused questions never reach the model, so they stay out of the context of the next one.
      // Earlier turns are limited to 8000 characters each; a longer answer keeps its beginning as context.
      if (!r.guardrail) history = [...history, { role: "user", content: question }, { role: "assistant", content: (r.answer || "…").slice(0, 8000) }].slice(-20);
    } catch (err) {
      if (started !== generation) return;
      pending.replaceChildren(h("div", { class: "who", text: tx("Assistant") }), notice(errorText(err), true));
    } finally {
      ask.disabled = false;
      input.focus();
    }
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });
  // Not a <form>: it sits next to the assistant form, and a nested form would submit that one.
  ask.type = "button";
  ask.onclick = submit;
  return h(
    "aside",
    { class: "pv", "aria-label": tx("Try it") },
    h("h3", { text: tx("Try it") }),
    h("p", { class: "hint", text: tx("Nothing is stored, and actions and tools do not run. Uses model tokens.") }),
    log,
    input,
    h("div", { class: "row" }, ask, reset),
  );
}

const CONFIG_LABELS = {
  name: tx("Name"), instructions: tx("Instructions"), modelAlias: tx("Model alias"), greeting: tx("Greeting"), suggestions: tx("Suggested questions"),
  placeholder: tx("Input placeholder"), disclaimer: tx("Disclaimer"), sourceIds: tx("Knowledge sources"), groundedOnly: tx("Sources only"),
  actionIds: tx("Actions"), mcpServerIds: tx("MCP servers"), handoff: tx("Human handoff"), followUps: tx("Follow-up suggestions"),
  queryRewrite: tx("Query rewriting"), agenticSearch: tx("Extra searches"), clientTools: tx("Page tools"), redactPii: tx("Mask personal data"), guardrails: tx("Guardrails"),
  memory: tx("Memory"), playbookIds: tx("Playbooks"), style: tx("Tone, length and time zone"),
};

/** A config value as readable text: ids become names, objects become indented JSON. */
function configText(key, value, refs) {
  const named = { sourceIds: refs.sources, actionIds: refs.actionList, mcpServerIds: refs.mcpList, playbookIds: refs.playbookList ?? [] }[key];
  if (named) return value.length ? value.map((id) => { const x = named.find((n) => n.id === id); return x ? x.title ?? x.name : tx("{0} (deleted)", id); }).join("\n") : "—";
  if (value === null || value === "") return "—";
  if (typeof value === "boolean") return value ? tx("Yes") : tx("No");
  if (Array.isArray(value)) return value.length ? value.join("\n") : "—";
  if (typeof value === "object") return JSON.stringify(value, null, 2);
  return String(value);
}

async function versionHistory(a, refs) {
  const body = h("div", {}, h("p", { class: "muted", text: tx("Loading…") }));
  const dlg = modal(tx("History of {0}", a.name), body, { wide: true });
  const canWrite = allowed("config:write");
  const list = await api("GET", `/assistants/${a.id}/versions`);
  const current = list.items[0]?.version;
  body.replaceChildren(
    h("p", { class: "muted small", text: tx("Every save is kept. Compare any version with the live one, evaluate it on a suite (Evaluations → Run → Version), or restore it as a new version.") }),
    h(
      "table",
      {},
      h("thead", {}, h("tr", {}, [tx("Version"), tx("Saved"), tx("Changed"), ""].map((t) => h("th", { text: t })))),
      h(
        "tbody",
        {},
        list.items.map((v) =>
          h(
            "tr",
            {},
            h("td", {}, h("strong", { text: `v${v.version}` }), v.version === current ? [" ", h("span", { class: "badge ok", text: tx("Live") })] : null),
            h("td", { class: "small" }, fmtDate(v.createdAt), h("div", { class: "muted", text: v.createdBy ?? "" })),
            h(
              "td",
              { class: "small" },
              v.note ? h("div", { text: v.note }) : null,
              h("div", { class: "row", style: "gap:4px;flex-wrap:wrap" }, v.changes.length ? v.changes.map((c) => h("span", { class: "badge", text: CONFIG_LABELS[c] ?? c })) : h("span", { class: "muted", text: v.version === list.items.at(-1)?.version ? tx("first recorded version") : tx("no field changed") })),
            ),
            h(
              "td",
              { class: "row" },
              v.version === current ? null : h("button", { class: "btn", text: tx("Compare"), onclick: () => compareVersion(a, v.version, current, refs) }),
              v.version === current || !canWrite
                ? null
                : h("button", {
                    class: "btn",
                    text: tx("Restore"),
                    onclick: async () => {
                      if (!(await confirmAction(tx("Restore v{0} of \"{1}\"? It is saved as a new version and goes live immediately.", v.version, a.name), tx("Restore"), { danger: false }))) return;
                      try {
                        await api("POST", `/assistants/${a.id}/versions/${v.version}/restore`, {});
                        dlg.close();
                        route();
                      } catch (err) {
                        showError(errorText(err));
                      }
                    },
                  }),
            ),
          ),
        ),
      ),
    ),
  );
}

async function compareVersion(a, version, current, refs) {
  const [old, live] = await Promise.all([api("GET", `/assistants/${a.id}/versions/${version}`), api("GET", `/assistants/${a.id}/versions/${current}`)]);
  const keys = Object.keys(CONFIG_LABELS).filter((k) => JSON.stringify(old.config[k]) !== JSON.stringify(live.config[k]));
  const cell = (k, v) => h("td", {}, h("pre", { class: "small", style: "white-space:pre-wrap;margin:0;max-height:240px;overflow:auto", text: configText(k, v, refs) }));
  modal(
    tx("v{0} compared with live v{1}", version, current),
    keys.length
      ? h(
          "table",
          {},
          h("thead", {}, h("tr", {}, [tx("Field"), `v${version}`, tx("v{0} (live)", current)].map((t) => h("th", { text: t })))),
          h("tbody", {}, keys.map((k) => h("tr", {}, h("td", { text: CONFIG_LABELS[k] }), cell(k, old.config[k]), cell(k, live.config[k])))),
        )
      : h("p", { class: "muted", text: tx("Same configuration as the live version.") }),
    { wide: true },
  );
}

