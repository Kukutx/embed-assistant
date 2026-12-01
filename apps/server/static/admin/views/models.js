// ------------------------------------------------------------------ AI models
// Models this tenant connects itself (a cloud API key or its own model server), and which model
// serves each alias. Models from the server's configuration are listed but changed there.
import { tx } from "../lib/i18n.js";
import { api, confirmAction, errorText, field, h, modal, notice } from "../lib/ui.js";
import { allowed } from "../lib/auth.js";
import { route } from "../lib/nav.js";

/** Ready-made settings for the usual kinds of model server; the API only knows two protocols. */
const PRESETS = [
  { id: "anthropic", label: "Anthropic (Claude)", provider: "anthropic", baseUrl: "", key: "required", models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] },
  { id: "openai", label: "OpenAI", provider: "openai-compatible", baseUrl: "https://api.openai.com/v1", key: "required" },
  { id: "ollama", label: "Ollama", provider: "openai-compatible", baseUrl: "http://localhost:11434/v1", key: "none", local: true },
  { id: "vllm", label: "vLLM", provider: "openai-compatible", baseUrl: "http://localhost:8000/v1", key: "optional", local: true },
  { id: "other", label: "", provider: "openai-compatible", baseUrl: "", key: "optional" },
];
const presetLabel = (p) => p.label || tx("Another OpenAI-compatible server");
const presetOf = (x) =>
  x.provider === "anthropic"
    ? PRESETS[0]
    : (PRESETS.find((p) => p.provider === x.provider && p.baseUrl && x.baseUrl?.replace(/\/$/, "") === p.baseUrl) ?? PRESETS.at(-1));

export async function models(main) {
  const [list, aliases] = await Promise.all([api("GET", "/model-connections"), api("GET", "/models")]);
  const write = allowed("config:write");
  const names = aliasNames(aliases);
  main.append(
    h("p", { class: "muted", text: tx("Assistants ask for a model by alias (standard, fast…). Connect a cloud model with your API key, or a model server on your own hardware, and choose which aliases it answers. If it cannot be reached, the next model in the list takes over.") }),
    write ? h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", onclick: () => modelForm(null, names), text: tx("Connect a model") })) : null,
    h(
      "div",
      { class: "card" },
      h("h2", { text: tx("Connected here") }),
      list.length
        ? h(
            "table",
            {},
            h("thead", {}, h("tr", {}, [tx("Name"), tx("Model"), tx("Used for"), tx("Status"), ""].map((t) => h("th", { text: t })))),
            h(
              "tbody",
              {},
              list.map((x) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("strong", { text: x.name }), h("div", { class: "small muted", text: presetLabel(presetOf(x)) })),
                  h("td", {}, h("code", { text: x.model }), x.baseUrl ? h("div", { class: "small muted mono", text: x.baseUrl }) : null),
                  h("td", {}, x.aliases.map((a) => h("span", { class: "badge", text: a })), " "),
                  h(
                    "td",
                    { class: "small" },
                    h("span", { class: `badge ${x.enabled ? "ok" : ""}`, text: x.enabled ? tx("On") : tx("Off") }),
                    x.vision ? h("span", { class: "badge", text: tx("sees images") }) : null,
                    h("div", { class: "muted", text: x.hasApiKey ? tx("API key …{0}", x.apiKeyHint ?? "••••") : tx("No API key") }),
                  ),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", onclick: () => testDialog(x), text: tx("Test") }),
                    write ? h("button", { class: "btn", onclick: () => modelForm(x, names), text: tx("Edit") }) : null,
                    write
                      ? h("button", {
                          class: "btn danger",
                          text: tx("Disconnect"),
                          onclick: async () => {
                            if (!(await confirmAction(tx("Disconnect \"{0}\"? Assistants that use its aliases switch to the next model in the list.", x.name), tx("Disconnect")))) return;
                            await api("DELETE", `/model-connections/${x.id}`);
                            route();
                          },
                        })
                      : null,
                  ),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No models connected here yet. The models below come from the server's configuration.") }),
    ),
    h(
      "div",
      { class: "card" },
      h("h2", { text: tx("Which model answers") }),
      h("p", { class: "muted small", text: tx("For each alias, the first available model answers; the others take over if it fails before answering. \"Quotes only\" means no language model: answers are passages quoted from your knowledge.") }),
      h(
        "table",
        {},
        h("thead", {}, h("tr", {}, [tx("Alias"), tx("In order")].map((t) => h("th", { text: t })))),
        h(
          "tbody",
          {},
          aliases.map((m) =>
            h(
              "tr",
              {},
              h("td", {}, h("code", { text: m.alias })),
              h(
                "td",
                {},
                h(
                  "ol",
                  { class: "chain" },
                  m.deployments.map((d) =>
                    h(
                      "li",
                      {},
                      h("span", { class: d.available ? "" : "muted", text: d.provider === "builtin" ? tx("Quotes only") : d.model }),
                      " ",
                      h("span", { class: "badge", text: d.connected ? tx("connected here") : tx("server configuration") }),
                      d.available ? null : h("span", { class: "badge warn", text: tx("not configured") }),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

/** Alias names to offer: the usual three, then any other alias already in use. */
function aliasNames(aliases) {
  return [...new Set(["standard", "fast", "private", ...aliases.map((m) => m.alias)])];
}

function modelForm(x, names) {
  let preset = x ? presetOf(x) : PRESETS[0];
  const f = {
    preset: h("select", {}, PRESETS.map((p) => h("option", { value: p.id, text: presetLabel(p), selected: p === preset }))),
    name: h("input", { value: x?.name ?? "", required: true, maxlength: 100 }),
    baseUrl: h("input", { value: x?.baseUrl ?? "", type: "url", placeholder: "https://…/v1" }),
    apiKey: h("input", { type: "password", autocomplete: "off", value: "" }),
    model: h("input", { value: x?.model ?? "", required: true, list: "ea-model-names", maxlength: 200 }),
    vision: h("input", { type: "checkbox", checked: x?.vision ?? false }),
    contextTokens: h("input", { type: "number", min: 1024, step: 1024, value: x?.contextTokens ?? "" }),
    enabled: h("input", { type: "checkbox", checked: x?.enabled ?? true }),
  };
  const options = h("datalist", { id: "ea-model-names" });
  const aliasBoxes = [...new Set([...names, ...(x?.aliases ?? [])])].map((n) => h("input", { type: "checkbox", value: n, checked: x ? x.aliases.includes(n) : n === "standard" }));
  // A new alias, for assistants that should use this model only (for example "support").
  const otherAlias = h("input", { pattern: "[a-z][a-z0-9_\\-]{0,31}", maxlength: 32, placeholder: "support" });
  const keyHint = h("span", { class: "hint" });
  const urlField = field(tx("Server address (base URL)"), f.baseUrl, tx("Where the server answers the OpenAI-style API, usually ending in /v1."));
  const localNote = h("p", { class: "small muted" });
  const ctxField = field(tx("Context window (tokens)"), f.contextTokens, tx("Only for small local models: long files are cut to fit. Leave empty otherwise."));
  // Claude models always see images.
  const visionLabel = h("label", { class: "check" }, f.vision, tx("The model can see images (visitors may attach screenshots)"));
  const result = h("div", { "aria-live": "polite" });
  const msg = h("div");

  const applyPreset = (fromUser) => {
    const p = preset;
    const claude = p.provider === "anthropic";
    urlField.hidden = claude;
    ctxField.hidden = claude;
    visionLabel.hidden = claude;
    localNote.hidden = !p.local;
    if (fromUser) {
      f.baseUrl.value = p.baseUrl;
      if (!f.name.value || PRESETS.some((q) => presetLabel(q) === f.name.value)) f.name.value = presetLabel(p);
    }
    options.replaceChildren(...(p.models ?? []).map((m) => h("option", { value: m })));
    keyHint.textContent = x?.hasApiKey
      ? tx("A key is saved (…{0}). Leave empty to keep it.", x.apiKeyHint ?? "••••")
      : p.key === "none"
        ? tx("Not needed for this server.")
        : p.key === "required"
          ? tx("Stored encrypted; it is never shown again.")
          : tx("Only if the server asks for one. Stored encrypted.");
    localNote.textContent = p.local
      ? tx("The address must be reachable from the embed-assistant server, not from your browser. If the server runs in Docker, localhost is the container itself: use the host's address or the service name. Addresses on a private network need OUTBOUND_ALLOW_PRIVATE_NETWORKS=true on the server.")
      : "";
  };
  f.preset.addEventListener("change", () => {
    preset = PRESETS.find((p) => p.id === f.preset.value);
    applyPreset(true);
  });
  if (!x) f.name.value = presetLabel(preset);
  applyPreset(false);

  const probe = () => {
    const body = { provider: preset.provider, baseUrl: preset.provider === "anthropic" ? null : f.baseUrl.value.trim() || null, model: f.model.value.trim() || undefined };
    if (f.apiKey.value.trim()) body.apiKey = f.apiKey.value.trim();
    else if (x) body.connectionId = x.id;
    return body;
  };
  /** What a probe was about: its result no longer applies once this changes. */
  const target = () => JSON.stringify(probe());
  const loadButton = h("button", {
    class: "btn",
    type: "button",
    text: tx("Load the server's models"),
    onclick: async (e) => {
      e.target.disabled = true;
      const at = target();
      try {
        const r = await api("POST", "/model-connections/models", probe());
        // Dropped when the kind of server or its address changed meanwhile.
        if (target() !== at) return;
        options.replaceChildren(...r.models.map((m) => h("option", { value: m })));
        result.replaceChildren(notice(r.models.length ? tx("{0} models found: pick one in the Model field.", r.models.length) : tx("The server lists no models."), !r.models.length));
        if (r.models.length && !f.model.value) f.model.value = r.models[0];
      } catch (err) {
        result.replaceChildren(notice(errorText(err), true));
      } finally {
        e.target.disabled = false;
      }
    },
  });
  const testButton = h("button", {
    class: "btn",
    type: "button",
    text: tx("Test the connection"),
    onclick: async (e) => {
      if (!f.model.value.trim()) return f.model.reportValidity();
      e.target.disabled = true;
      result.replaceChildren(notice(tx("Asking the model for a one-word reply…")));
      const at = target();
      try {
        const r = await api("POST", "/model-connections/test", probe());
        result.replaceChildren(target() === at ? testResult(r) : "");
      } catch (err) {
        result.replaceChildren(target() === at ? notice(errorText(err), true) : "");
      } finally {
        e.target.disabled = false;
      }
    },
  });

  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        if (!otherAlias.reportValidity()) return;
        const chosen = [...new Set([...aliasBoxes.filter((b) => b.checked).map((b) => b.value), ...(otherAlias.value.trim() ? [otherAlias.value.trim()] : [])])];
        if (!chosen.length) return msg.replaceChildren(notice(tx("Choose at least one alias for this model."), true));
        const body = {
          name: f.name.value.trim(),
          provider: preset.provider,
          baseUrl: preset.provider === "anthropic" ? null : f.baseUrl.value.trim() || null,
          model: f.model.value.trim(),
          aliases: chosen,
          vision: preset.provider === "anthropic" || f.vision.checked,
          contextTokens: preset.provider !== "anthropic" && f.contextTokens.value ? Number(f.contextTokens.value) : null,
          enabled: f.enabled.checked,
        };
        if (f.apiKey.value.trim()) body.apiKey = f.apiKey.value.trim();
        try {
          await api(x ? "PATCH" : "POST", x ? `/model-connections/${x.id}` : "/model-connections", body);
          dlg.close();
          route();
        } catch (err) {
          msg.replaceChildren(notice(errorText(err), true));
        }
      },
    },
    h("div", { class: "two" }, field(tx("Kind of server"), f.preset), field(tx("Name"), f.name, tx("Shown in this list only."))),
    urlField,
    localNote,
    h("label", {}, tx("API key"), f.apiKey, keyHint),
    h("div", { class: "two" }, field(tx("Model"), f.model, tx("The model's name on that server, for example llama3.3 or gpt-5-mini.")), ctxField),
    options,
    h("div", { class: "row" }, loadButton, testButton),
    result,
    h("fieldset", { class: "aliases" }, h("legend", { text: tx("Answers for these aliases") }), aliasBoxes.map((b) => h("label", { class: "check" }, b, h("code", { text: b.value }))), h("label", { class: "check other-alias" }, tx("Another alias"), otherAlias)),
    h("p", { class: "small muted", text: tx("New assistants use standard. Short helper tasks (rewriting follow-up questions, suggestions, summaries) use fast when a model serves it.") }),
    visionLabel,
    h("label", { class: "check" }, f.enabled, tx("On")),
    msg,
    h("div", { class: "row end" }, h("button", { class: "btn primary", type: "submit", text: x ? tx("Save") : tx("Connect") })),
  );
  const dlg = modal(x ? tx("Edit {0}", x.name) : tx("Connect a model"), form, { wide: true });
}

function testResult(r) {
  return r.ok
    ? h("div", { class: "notice", role: "status" }, h("span", { class: "badge ok", text: tx("Works") }), " ", tx("Replied in {0} ms: {1}", r.durationMs, r.reply || "…"))
    : notice(tx("It did not work: {0}", r.error ?? "?"), true);
}

async function testDialog(x) {
  const out = h("div", { "aria-live": "polite" }, notice(tx("Asking the model for a one-word reply…")));
  modal(tx("Test {0}", x.name), out);
  try {
    out.replaceChildren(testResult(await api("POST", "/model-connections/test", { provider: x.provider, baseUrl: x.baseUrl, model: x.model, connectionId: x.id })));
  } catch (err) {
    out.replaceChildren(notice(errorText(err), true));
  }
}
