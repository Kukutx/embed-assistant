// ------------------------------------------------------------------ webhooks
import { tx } from "../lib/i18n.js";
import { api, confirmAction, errorText, field, fmtDate, h, modal, notice } from "../lib/ui.js";
import { route } from "../lib/nav.js";
import { secretBox } from "./widgets.js";

const DELIVERY_STATUS = { queued: tx("queued"), running: tx("sending"), succeeded: tx("delivered"), failed: tx("not delivered") };
const WEBHOOK_EVENTS = ["conversation.created", "message.completed", "feedback.submitted", "handoff.requested", "source.synced", "audit.recorded"];

export async function webhooks(main) {
  const list = await api("GET", "/webhooks");
  main.append(
    h("p", { class: "muted", text: tx("Send events to your helpdesk, CRM, chat or automation tool. Signed per the Standard Webhooks spec; failed deliveries are retried for about 4 hours.") }),
    h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", onclick: () => webhookForm(null), text: tx("New webhook") })),
    h(
      "div",
      { class: "card" },
      list.length
        ? h(
            "table",
            {},
            h("thead", {}, h("tr", {}, [tx("Endpoint"), tx("Events"), ""].map((t) => h("th", { text: t })))),
            h(
              "tbody",
              {},
              list.map((w) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("div", { class: "mono small", text: w.url }), w.description ? h("div", { class: "small muted", text: w.description }) : null, w.enabled ? null : h("span", { class: "badge", text: tx("disabled") })),
                  h("td", {}, w.events.map((e) => h("span", { class: "badge", text: e }))),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", onclick: () => webhookForm(w), text: tx("Edit") }),
                    h("button", {
                      class: "btn",
                      text: tx("Send test"),
                      onclick: async (e) => {
                        const r = await api("POST", `/webhooks/${w.id}/test`);
                        e.target.textContent = r.ok ? tx("OK ({0})", r.status) : tx("Failed: {0}", r.error ?? r.status);
                      },
                    }),
                    h("button", { class: "btn", onclick: () => deliveries(w), text: tx("Deliveries") }),
                    h("button", {
                      class: "btn danger",
                      text: tx("Delete"),
                      onclick: async () => {
                        if (!(await confirmAction(tx("Delete this webhook?"), tx("Delete")))) return;
                        await api("DELETE", `/webhooks/${w.id}`);
                        route();
                      },
                    }),
                  ),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No webhooks yet.") }),
    ),
  );
}

function webhookForm(w) {
  const url = h("input", { value: w?.url ?? "", required: true, placeholder: "https://hooks.example.com/assistant" });
  const description = h("input", { value: w?.description ?? "" });
  const enabled = h("input", { type: "checkbox", checked: w?.enabled ?? true });
  const checks = WEBHOOK_EVENTS.map((e) => h("label", { class: "check" }, h("input", { type: "checkbox", value: e, checked: w ? w.events.includes(e) : e === "handoff.requested" }), h("code", { text: e })));
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: async (ev) => {
        ev.preventDefault();
        const body = { url: url.value.trim(), description: description.value, enabled: enabled.checked, events: checks.map((l) => l.querySelector("input")).filter((c) => c.checked).map((c) => c.value) };
        try {
          const r = await api(w ? "PATCH" : "POST", w ? `/webhooks/${w.id}` : "/webhooks", body);
          if (!w) form.replaceChildren(h("p", { text: tx("Webhook created. Verify deliveries with this signing secret:") }), secretBox(r.secret), h("button", { class: "btn", type: "button", text: tx("Done"), onclick: () => (dlg.close(), route()) }));
          else (dlg.close(), route());
        } catch (err) {
          msg.replaceChildren(notice(errorText(err), true));
        }
      },
    },
    field(tx("Endpoint URL"), url),
    field(tx("Description"), description),
    h("fieldset", { class: "box" }, h("legend", { text: tx("Events") }), checks),
    h("label", { class: "check" }, enabled, tx("Webhook enabled")),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: w ? tx("Save") : tx("Create") })),
  );
  const dlg = modal(w ? tx("Edit webhook") : tx("New webhook"), form);
}

async function deliveries(w) {
  const body = h("div", {}, h("p", { class: "muted", text: tx("Loading…") }));
  modal(tx("Recent deliveries"), body, { wide: true });
  const rows = await api("GET", `/webhooks/${w.id}/deliveries`);
  body.replaceChildren(
    rows.length
      ? h(
          "table",
          {},
          h("thead", {}, h("tr", {}, [tx("Event"), tx("Status"), tx("Attempts"), tx("Last error"), tx("Created")].map((t) => h("th", { text: t })))),
          h("tbody", {}, rows.map((d) => h("tr", {}, h("td", {}, h("code", { text: d.event })), h("td", {}, h("span", { class: `badge ${d.status === "succeeded" ? "ok" : d.status === "failed" ? "bad" : "warn"}`, text: DELIVERY_STATUS[d.status] ?? d.status })), h("td", { text: String(d.attempts) }), h("td", { class: "small", text: d.lastError ?? "" }), h("td", { class: "small", text: fmtDate(d.createdAt) })))),
        )
      : h("p", { class: "muted", text: tx("No deliveries yet.") }),
  );
}

