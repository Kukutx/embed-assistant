// ------------------------------------------------------------------ channels
// Channel widgets: the assistant on a messaging service (WhatsApp, Telegram…). A thin page over the admin API
// (/widgets?kind=channel, /widgets/{id}/channel and its actions): the connection form is drawn from each adapter's
// field list, so a new adapter needs no code here.
import { allowed, isOwner } from "../lib/auth.js";
import { tx } from "../lib/i18n.js";
import { api, busySubmit, confirmAction, copyButton, errorNotice, field, fmtDate, fmtNumber, guardUnsaved, h, headRow, MAX_TOKEN_BUDGET, modal, opener, readOnly, safely, technicalDetails } from "../lib/ui.js";
import { route } from "../lib/nav.js";
import { readinessBox } from "../lib/readiness.js";
import { installation, installationLanguage, interfaceLanguages } from "../lib/languages.js";

/** The channel's name people know; the adapter's own title says the format. */
export const channelName = (provider) => ({ whatsapp: "WhatsApp", telegram: "Telegram", simulator: tx("Simulator") })[provider] ?? provider;

/** Labels and help of the adapters' fields (the API gives them in English). */
const FIELD_TEXT = () => ({
  phoneNumberId: [tx("Phone number ID"), tx("The number's ID in WhatsApp Manager (not the phone number itself).")],
  accessToken: [tx("Access token"), tx("A system user's permanent token with whatsapp_business_messaging, or the partner's API key.")],
  appSecret: [tx("App secret"), tx("The Meta app's secret: it signs each call (X-Hub-Signature-256). Needed with the signature check.")],
  verifyToken: [tx("Verify token"), tx("Paste it with the callback address in the app's WhatsApp webhook settings.")],
  verification: [tx("How calls are checked"), tx("signature: Meta's X-Hub-Signature-256. header: a gateway that sends the verify token in a header of its calls.")],
  verifyHeader: [tx("Header with the verify token"), tx("Only with the header check.")],
  apiBaseUrl: [tx("Provider address"), tx("The provider's API address; change it only for a partner gateway or your own API server.")],
  apiVersion: [tx("API version"), tx("Meta retires versions: use one listed as current in the Graph API changelog.")],
  messagesPath: [tx("Send path"), tx("Path of the send call after the provider address; a gateway may use another (e.g. messages).")],
  authHeader: [tx("Token header"), tx("Authorization sends Bearer <token>; another name sends the token as it is.")],
  botToken: [tx("Bot token"), tx("From @BotFather (/newbot). Paste it here only, never in chat or mail.")],
  groups: [tx("Answer in groups"), tx("Off: private chats only. On: in groups the bot answers only when mentioned or replied to (keep its privacy mode on).")],
  botUsername: [tx("Bot user name"), tx("Read from Telegram by Register.")],
  secret: [tx("Signing secret"), tx("Signs the calls that play incoming messages (X-Simulator-Signature).")],
  markup: [tx("Markup"), tx("How bold, italic and links are written.")],
  maxText: [tx("Longest text"), tx("Characters in one message; longer texts are split between paragraphs.")],
  replyWindowHours: [tx("Reply window (hours)"), tx("Replies after this many hours of the person's silence wait for them to write again; 0 = no window.")],
  buttons: [tx("Buttons"), tx("Buttons one message can carry; 0 = options as a numbered list.")],
});
const fieldText = (f) => FIELD_TEXT()[f.name] ?? [f.label, f.help];

/** A value to read or copy (an address, a token to paste at the provider): not a form field, so not a label. */
const readout = (label, value, help, copy = true) =>
  // The label holds the value and its hint; Copy stays outside it, so its name is "Copy".
  h("div", { class: "row" }, field(label, h("code", { class: "mono", text: value }), help), copy && value ? copyButton(value) : null);

/** The state of an outgoing text, in words. */
export const OUT_STATES = () => ({ waiting: tx("waiting"), sent: tx("sent"), failed: tx("not delivered"), kept: tx("waiting for the person to write again") });

/** What a register, check or test answered, in words. */
function actionText(r, ok) {
  if (r.ok) return h("span", { class: "badge ok", text: ok + (r.detail ? ` (${r.detail})` : "") });
  const why =
    {
      not_supported: tx("This provider is set up in its own console: paste the address below there."),
      not_https: tx("The provider calls https:// addresses only: the server's public address must be https."),
      unreachable: tx("The provider could not be reached: check the address and the server's outgoing connection."),
      refused: tx("The provider refused the request: check the token and the IDs."),
      window_closed: tx("The person has not written in the last 24 hours: the provider allows a reply only after they write."),
      opted_out: tx("The person blocked this channel."),
      missing_fields: tx("Fill in the required fields first."),
    }[r.code] ?? tx("It did not work.");
  return h("div", { class: "bad" }, why, technicalDetails(r.detail));
}

export async function channels(main) {
  const write = allowed("config:write");
  const [channelList, assistants, adapters] = await Promise.all([api("GET", "/channels"), api("GET", "/assistants"), api("GET", "/channels/adapters"), installation()]);
  const list = channelList.items.map((x) => x.widget);
  const connections = channelList.items.map((x) => x.connection);
  const adapterOf = (id) => adapters.items.find((a) => a.id === id);
  main.append(
    h("p", { class: "muted", text: tx("The assistant on a messaging service: people write to your number or bot, the assistant answers there, and requests for a person reach the Inbox. Every channel is off until you switch it on.") }),
    write ? h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", disabled: !assistants.length, onclick: opener(() => newChannel(assistants, adapters.items)), text: tx("New channel") })) : null,
    allowed("conversations:reply") && list.length ? findPerson() : null,
    h(
      "div",
      { class: "card" },
      list.length
        ? h(
            "table",
            { class: "stacked" },
            headRow(tx("Name"), tx("Channel"), tx("Activity"), ""),
            h(
              "tbody",
              {},
              list.map((w, i) => {
                const c = connections[i];
                return h(
                  "tr",
                  {},
                  h("td", { "data-label": tx("Name") }, h("strong", { dir: "auto", text: w.name }), h("div", { class: "small muted", dir: "auto", text: assistants.find((a) => a.id === w.assistantId)?.name ?? "" })),
                  h(
                    "td",
                    { "data-label": tx("Channel") },
                    c ? h("span", { text: channelName(c.provider) }) : h("span", { class: "muted", text: tx("not connected") }),
                    " ",
                    c ? h("span", { class: `badge ${c.enabled ? "ok" : ""}`, text: c.enabled ? tx("on") : tx("off") }) : null,
                    c?.missing.length ? h("div", { class: "small bad", text: tx("Required fields missing") }) : null,
                    c?.secretsUnreadable ? h("div", { class: "small bad", text: tx("Secrets not readable: enter them again.") }) : null,
                  ),
                  h(
                    "td",
                    { class: "small", "data-label": tx("Activity") },
                    c
                      ? [
                          h("div", { text: tx("Last message in: {0}", fmtDate(c.status.lastInAt)) }),
                          h("div", { text: tx("Last message out: {0}", fmtDate(c.status.lastOutAt)) }),
                          h("div", { text: tx("Sent this month: {0}", fmtNumber(c.status.sentThisMonth)) }),
                          c.status.kept ? h("div", { text: tx("Waiting for the person to write again: {0}", fmtNumber(c.status.kept)) }) : null,
                          c.status.lastError ? h("div", { class: "bad" }, tx("Last error, {0}:", fmtDate(c.status.lastErrorAt)), technicalDetails(c.status.lastError)) : null,
                        ]
                      : "—",
                  ),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", type: "button", onclick: opener(() => connectionForm(w, c, assistants, adapters.items)), text: write ? tx("Set up") : tx("View") }),
                    write && c && adapterOf(c.provider)?.capabilities.simulate ? h("button", { class: "btn", type: "button", onclick: opener(() => tryIt(w)), text: tx("Try it") }) : null,
                    write && isOwner()
                      ? h("button", {
                          class: "btn danger",
                          type: "button",
                          text: tx("Delete"),
                          onclick: safely(async () => {
                            if (!(await confirmAction(tx("Delete this channel and its conversations?"), tx("Delete")))) return;
                            await api("DELETE", `/widgets/${w.id}`);
                            route();
                          }),
                        })
                      : null,
                  ),
                );
              }),
            ),
          )
        : h("p", { class: "muted", text: tx("No channels yet.") }),
    ),
  );
}

/** A new channel: its name, assistant, language and provider; the connection follows. */
async function newChannel(assistants, adapters) {
  await installation();
  const name = h("input", { name: "name", required: true, maxlength: 100, placeholder: tx("e.g. WhatsApp help desk") });
  const assistant = h("select", { name: "assistant" }, assistants.map((a) => h("option", { value: a.id, text: a.name })));
  const language = h("select", { name: "language" }, interfaceLanguages().map(([code, name]) => h("option", { value: code, selected: code === installationLanguage(), text: name })));
  const provider = h("select", { name: "provider" }, adapters.map((a) => h("option", { value: a.id, text: `${channelName(a.id)} · ${a.title}` })));
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (ev) =>
        busySubmit(ev, async () => {
          msg.replaceChildren();
          try {
            const { widget } = await api("POST", "/widgets", { kind: "channel", name: name.value.trim(), assistantId: assistant.value, defaultLocale: language.value });
            const conn = await api("PUT", `/widgets/${widget.id}/channel`, { provider: provider.value, enabled: false });
            dlg.close();
            route();
            connectionForm(widget, conn, assistants, adapters);
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    field(tx("Name"), name),
    field(tx("Assistant"), assistant),
    field(tx("Language"), language, tx("Of the lines the server writes itself when it cannot tell the person's language.")),
    field(tx("Channel"), provider),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Create") })),
  );
  guardUnsaved(form);
  const dlg = modal(tx("New channel"), form);
}

/** The connection: fields from the adapter, the address to paste at the provider, and the checks. */
function connectionForm(w, c, assistants, adapters) {
  const write = allowed("config:write");
  const adapter = adapters.find((a) => a.id === c?.provider) ?? adapters[0];
  const inputs = new Map();
  const row = (f) => {
    const [label, help] = fieldText(f);
    const value = c?.settings?.[f.name] ?? f.default;
    let input;
    if (f.kind === "secret") {
      input = h("input", { name: `secrets.${f.name}`, type: "password", autocomplete: "off", placeholder: c?.secrets?.[f.name] ? tx("Saved: leave empty to keep it") : "" });
    } else if (f.kind === "generated") {
      if (!f.shown) return null;
      const v = c?.generated?.[f.name] ?? "";
      return readout(label, v, help);
    } else if (f.kind === "readonly") {
      return value ? readout(label, String(value), help, false) : null;
    } else if (f.kind === "boolean") {
      input = h("input", { name: `settings.${f.name}`, type: "checkbox", checked: value === true });
      inputs.set(f, input);
      return h("label", { class: "check" }, input, label, help ? h("span", { class: "hint", text: help }) : null);
    } else if (f.kind === "choice") {
      input = h("select", { name: `settings.${f.name}` }, (f.options ?? []).map((o) => h("option", { value: o, selected: o === value, text: o })));
    } else {
      input = h("input", { name: `settings.${f.name}`, type: f.kind === "number" ? "number" : f.kind === "url" ? "url" : "text", min: f.kind === "number" ? 0 : undefined, value: value ?? "", required: f.required && f.kind !== "secret" });
    }
    inputs.set(f, input);
    // Required by the adapter, or by these settings (the server lists what is missing).
    return field(label + (f.required || c?.missing?.includes(f.name) ? " *" : ""), input, help);
  };
  // Settings rarely changed (a gateway's address, an API version) are folded away.
  const advanced = adapter.fields.filter((f) => f.advanced).map(row).filter(Boolean);
  const rows = [
    ...adapter.fields.filter((f) => !f.advanced).map(row),
    advanced.length ? h("details", { class: "fold box" }, h("summary", {}, h("strong", { text: tx("Advanced settings") })), advanced) : null,
  ];
  const enabled = h("input", { name: "enabled", type: "checkbox", checked: c?.enabled ?? false });
  const budget = h("input", { name: "budget", type: "number", min: 1, max: MAX_TOKEN_BUDGET, value: w.dailyTokenBudget ?? "", placeholder: tx("installation default") });
  const privacy = h("input", { name: "privacyUrl", type: "url", value: w.theme?.privacyUrl ?? "", placeholder: "https://example.com/privacy" });
  const assistant = h("select", { name: "assistant" }, assistants.map((a) => h("option", { value: a.id, selected: a.id === w.assistantId, text: a.name })));
  const out = h("div", { "aria-live": "polite" });
  const msg = h("div");
  const testTo = h("input", { name: "testTo", maxlength: 64, placeholder: "+39…" });
  const save = async () => {
    const settings = {};
    const secrets = {};
    for (const [f, input] of inputs) {
      if (f.kind === "secret") {
        if (input.value.trim()) secrets[f.name] = input.value.trim();
      } else if (f.kind === "boolean") settings[f.name] = input.checked;
      else if (f.kind === "number") settings[f.name] = input.value === "" ? null : Number(input.value);
      else settings[f.name] = input.value.trim() === "" ? null : input.value.trim();
    }
    await api("PATCH", `/widgets/${w.id}`, { assistantId: assistant.value, dailyTokenBudget: budget.value ? Number(budget.value) : null, theme: { privacyUrl: privacy.value.trim() || null } });
    return api("PUT", `/widgets/${w.id}/channel`, { provider: adapter.id, enabled: enabled.checked, settings, secrets });
  };
  const action = (label, path, ok, body) =>
    h("button", {
      class: "btn",
      type: "button",
      text: label,
      onclick: safely(async () => {
        msg.replaceChildren();
        out.replaceChildren(h("span", { class: "muted", text: tx("Working…") }));
        // What the form shows is what the provider is asked with: saved first.
        try {
          await save();
        } catch (err) {
          out.replaceChildren();
          return msg.replaceChildren(errorNotice(err, form));
        }
        const r = await api("POST", `/widgets/${w.id}/channel/${path}`, body?.());
        out.replaceChildren(actionText(r, ok));
      }),
    });
  const form = h(
    "form",
    {
      onsubmit: (ev) =>
        busySubmit(ev, async () => {
          msg.replaceChildren();
          try {
            await save();
            dlg.close();
            route();
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    h("p", { class: "small muted" }, tx("Format: {0}.", adapter.title), " ", h("a", { href: adapter.docsUrl, target: "_blank", rel: "noopener", text: tx("Provider documentation") })),
    readout(tx("Address to paste at the provider"), c?.webhookUrl ?? "", tx("The provider sends the messages here. It must be this server's public https address.")),
    rows,
    field(tx("Assistant"), assistant),
    field(tx("Privacy notice"), privacy, tx("Linked under the AI notice that opens every conversation.")),
    field(tx("Daily token budget"), budget, tx("Past it, answers are passages of the sources, as on the website.")),
    h("label", { class: "check" }, enabled, tx("Channel on (the provider's calls are accepted and answers are sent)")),
    msg,
    write
      ? h(
          "div",
          { class: "row" },
          h("button", { class: "btn primary", type: "submit", text: tx("Save") }),
          adapter.capabilities.register ? action(tx("Register at the provider"), "register", tx("Registered")) : null,
          action(tx("Check connection"), "check", tx("Reachable")),
        )
      : null,
    write
      ? h(
          "div",
          { class: "row", style: "align-items:end" },
          field(tx("Send a test message to"), testTo, tx("A phone number in international format (WhatsApp), or a chat id (Telegram). WhatsApp delivers it only if the person wrote in the last 24 hours.")),
          action(tx("Send a test message"), "test", tx("Sent"), () => ({ to: testTo.value.trim() || "-" })),
        )
      : null,
    out,
    h("h3", { class: "rd-heading", text: tx("Readiness check") }),
    readinessBox(w.id),
  );
  if (write) guardUnsaved(form);
  else readOnly(form);
  const dlg = modal(tx("Channel {0}", w.name), form, { wide: true });
}

/** The simulator: write as a person would, and read what the assistant sent back. */
function tryIt(w) {
  const from = h("input", { name: "from", value: "+390000000001", maxlength: 64 });
  const text = h("input", { name: "text", maxlength: 500, required: true, placeholder: tx("Write a question…") });
  const log = h("div", { "aria-live": "polite" });
  const refresh = async () => {
    const found = await api("GET", `/channels/threads?address=${encodeURIComponent(from.value.trim())}`).catch(() => ({ items: [] }));
    const thread = found.items.find((t) => t.widgetId === w.id);
    if (!thread?.conversationId) return log.replaceChildren(h("p", { class: "muted small", text: tx("Nothing sent yet.") }));
    const conv = await api("GET", `/conversations/${thread.conversationId}/channel`);
    log.replaceChildren(
      conv.items.length
        ? h("table", {}, headRow(tx("Sent"), tx("State")), h("tbody", {}, conv.items.map((o) => h("tr", {}, h("td", { dir: "auto", style: "white-space:pre-wrap", text: o.text }), h("td", { class: "small", text: OUT_STATES()[o.state] ?? o.state })))))
        : h("p", { class: "muted small", text: tx("Nothing sent yet.") }),
    );
  };
  const form = h(
    "form",
    {
      onsubmit: (ev) =>
        busySubmit(ev, async () => {
          await api("POST", `/widgets/${w.id}/channel/simulate`, { from: from.value.trim(), text: text.value });
          text.value = "";
          for (let i = 0; i < 20; i++) {
            await new Promise((r) => setTimeout(r, 750));
            await refresh();
          }
        }),
    },
    h("p", { class: "small muted", text: tx("The simulator needs no outside account: what you write here arrives as from a phone, and the table shows what the assistant sent back.") }),
    field(tx("Sender's number"), from),
    field(tx("Message"), text),
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Send") }), h("button", { class: "btn", type: "button", text: tx("Refresh"), onclick: safely(refresh) })),
    log,
  );
  modal(tx("Try {0}", w.name), form, { wide: true });
  void refresh();
}

/** Find a person by their number or chat id: for a question about their data, or to erase it. */
function findPerson() {
  const input = h("input", { name: "address", type: "search", minlength: 3, maxlength: 64, placeholder: tx("Number or chat id") });
  const out = h("div", { "aria-live": "polite" });
  const search = async () => {
    const r = await api("GET", `/channels/threads?address=${encodeURIComponent(input.value.trim())}`);
    out.replaceChildren(
      r.items.length
        ? h(
            "table",
            {},
            headRow(tx("Sender"), tx("Last message"), ""),
            h(
              "tbody",
              {},
              r.items.map((t) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("div", { text: [channelName(t.provider), t.address, t.displayName].filter(Boolean).join(" · ") }), h("div", { class: "small muted mono", text: t.subjectId }), t.optedOutAt ? h("span", { class: "badge", text: tx("asked for no more messages") }) : null),
                  h("td", { class: "small", text: fmtDate(t.lastInAt) }),
                  h(
                    "td",
                    {},
                    allowed("conversations:delete")
                      ? h("button", {
                          class: "btn danger",
                          type: "button",
                          text: tx("Erase this person's data"),
                          onclick: safely(async () => {
                            if (!(await confirmAction(tx("Erase every conversation of this person and their number? This cannot be undone."), tx("Erase")))) return;
                            await api("DELETE", `/subjects/${encodeURIComponent(t.subjectId)}`);
                            await search();
                          }),
                        })
                      : null,
                  ),
                ),
              ),
            ),
          )
        : h("p", { class: "muted small", text: tx("Nobody found.") }),
    );
  };
  return h(
    "form",
    { class: "card", onsubmit: (ev) => busySubmit(ev, search) },
    h("div", { class: "row", style: "align-items:end" }, field(tx("Find a person"), input), h("button", { class: "btn", type: "submit", text: tx("Find") })),
    out,
  );
}
