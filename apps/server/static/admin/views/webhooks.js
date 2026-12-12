// ------------------------------------------------------------------ webhooks
import { allowed } from "../lib/auth.js";
import { tx } from "../lib/i18n.js";
import { address, api, busySubmit, confirmAction, errorNotice, field, fmtDate, guardUnsaved, h, headRow, markField, modal, readOnly, safely, technicalDetails } from "../lib/ui.js";
import { route } from "../lib/nav.js";
import { secretBox } from "./widgets.js";

const DELIVERY_STATUS = { queued: tx("queued"), running: tx("sending"), succeeded: tx("delivered"), failed: tx("not delivered") };
/** The events a webhook can receive, in words; the code stays visible for whoever builds the receiving side. */
const WEBHOOK_EVENTS = () => [
  ["conversation.created", tx("A conversation starts")],
  ["message.completed", tx("The assistant finishes an answer")],
  ["feedback.submitted", tx("A visitor rates an answer")],
  ["handoff.requested", tx("A visitor asks for a person")],
  ["handoff.expired", tx("A request for a person ends because nobody joined in time")],
  ["handoff.cancelled", tx("A visitor cancels their request for a person")],
  ["message.received", tx("A visitor writes while a person handles the conversation")],
  ["guardrail.triggered", tx("A guardrail blocks a question or an answer")],
  ["source.synced", tx("A knowledge source is updated")],
  ["insights.digest", tx("The weekly insights digest is ready")],
  ["audit.recorded", tx("A change is recorded in the audit log")],
];
const eventLabel = (code) => WEBHOOK_EVENTS().find(([c]) => c === code)?.[1] ?? code;

/**
 * Why a call to another server failed, by the API's code (webhook tests, MCP servers): unreachable,
 * timeout, http_error (with the status), tls, blocked_address, bad_response. null for an unknown code.
 */
export function outboundProblem(code, status) {
  switch (code) {
    case "unreachable":
      return tx("The address could not be reached: check it, and that the server there is running.");
    case "timeout":
      return tx("The server there did not answer in time.");
    case "http_error":
      return status ? tx("The server there answered with error {0}.", status) : tx("The server there answered with an error.");
    case "tls":
      return tx("The secure connection failed: the certificate of the server there is not valid.");
    case "blocked_address":
      return tx("This address is on a private or local network, which this server may not call. Ask whoever manages the server to allow it.");
    case "bad_response":
      return tx("The answer of the server there could not be read.");
    default:
      return null;
  }
}

export async function webhooks(main) {
  const list = await api("GET", "/webhooks");
  const write = allowed("config:write");
  main.append(
    h("p", { class: "muted", text: tx("Send events to your helpdesk, CRM, chat or automation tool. Signed per the Standard Webhooks spec; failed deliveries are retried for about 4 hours.") }),
    write ? h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", type: "button", onclick: () => webhookForm(null), text: tx("New webhook") })) : "",
    h(
      "div",
      { class: "card" },
      list.length
        ? h(
            "table",
            {},
            headRow(tx("Endpoint"), tx("Events"), ""),
            h(
              "tbody",
              {},
              list.map((w) => {
                const testOut = h("div", { class: "small", "aria-live": "polite" });
                return h(
                  "tr",
                  {},
                  h(
                    "td",
                    {},
                    h("div", { class: "mono small" }, address(w.url)),
                    w.description ? h("div", { class: "small muted", dir: "auto", text: w.description }) : null,
                    w.enabled ? null : h("span", { class: "badge", text: tx("disabled") }),
                    w.secretUnreadable ? h("div", { class: "small bad", text: tx("Signing secret not readable: rotate it.") }) : null,
                    testOut,
                  ),
                  h("td", {}, w.events.map((e) => h("span", { class: "badge", title: e, text: eventLabel(e) }))),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", type: "button", onclick: () => webhookForm(w), text: write ? tx("Edit") : tx("View") }),
                    write
                      ? h("button", {
                          class: "btn",
                          type: "button",
                          text: tx("Send test"),
                          onclick: safely(async () => {
                            testOut.replaceChildren(h("span", { class: "muted", text: tx("Sending a test event…") }));
                            testOut.replaceChildren(testResult(await api("POST", `/webhooks/${w.id}/test`)));
                          }),
                        })
                      : null,
                    h("button", { class: "btn", type: "button", onclick: safely(() => deliveries(w)), text: tx("Deliveries") }),
                    // A signing secret saved with another server key (SECRET_KEY) is replaced with a new one.
                    write && w.secretUnreadable
                      ? h("button", {
                          class: "btn",
                          type: "button",
                          text: tx("Rotate secret"),
                          onclick: safely(async () => {
                            if (!(await confirmAction(tx("Rotate the signing secret? The receiving side must check deliveries with the new one."), tx("Rotate secret")))) return;
                            const r = await api("POST", `/webhooks/${w.id}/rotate-secret`);
                            route();
                            modal(tx("New signing secret"), signingSecretBox(r.secret));
                          }),
                        })
                      : null,
                    write
                      ? h("button", {
                          class: "btn danger",
                          type: "button",
                          text: tx("Delete"),
                          onclick: safely(async () => {
                            if (!(await confirmAction(tx("Delete this webhook?"), tx("Delete")))) return;
                            await api("DELETE", `/webhooks/${w.id}`);
                            route();
                          }),
                        })
                      : null,
                  ),
                );
              }),
            ),
          )
        : h("p", { class: "muted", text: tx("No webhooks yet.") }),
    ),
  );
}

/** A new signing secret, shown once. */
const signingSecretBox = (secret) =>
  secretBox(secret, {
    title: tx("Signing secret (shown once)"),
    text: tx("Your endpoint uses it to check that each delivery really comes from this server (Standard Webhooks signature). Store it with the endpoint's settings, never in browser code."),
  });

/** The result of "Send test", in words; the endpoint's own answer only under Technical details. */
function testResult(r) {
  if (r.ok) return h("span", { class: "badge ok", text: tx("Test delivered ({0})", r.status) });
  const why =
    r.code === "secret_unreadable"
      ? tx("Signing secret not readable: rotate it.")
      : (outboundProblem(r.code, r.status) ?? (r.status ? outboundProblem("http_error", r.status) : tx("The test event could not be delivered.")));
  return h("div", { class: "bad" }, tx("Test not delivered: {0}", why), technicalDetails(r.error));
}

function webhookForm(w) {
  const write = allowed("config:write");
  const url = h("input", { name: "url", value: w?.url ?? "", required: true, maxlength: 2048, placeholder: "https://hooks.example.com/assistant" });
  const description = h("input", { name: "description", value: w?.description ?? "", maxlength: 300 });
  const enabled = h("input", { name: "enabled", type: "checkbox", checked: w?.enabled ?? true });
  const checks = WEBHOOK_EVENTS().map(([code, label]) =>
    h("label", { class: "check" }, h("input", { type: "checkbox", value: code, checked: w ? w.events.includes(code) : code === "handoff.requested" }), h("span", {}, label, " ", h("code", { class: "small muted", text: code }))),
  );
  const events = h("fieldset", { class: "box", name: "events" }, h("legend", { text: tx("Events") }), checks);
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (ev) =>
        busySubmit(ev, async () => {
          msg.replaceChildren();
          const chosen = checks.map((l) => l.querySelector("input")).filter((c) => c.checked).map((c) => c.value);
          if (!chosen.length) return markField(events, tx("Choose at least one event."));
          const body = { url: url.value.trim(), description: description.value.trim(), enabled: enabled.checked, events: chosen };
          try {
            const r = await api(w ? "PATCH" : "POST", w ? `/webhooks/${w.id}` : "/webhooks", body);
            if (w) return dlg.close(), route();
            form.replaceChildren(
              h("p", { text: tx("Webhook created.") }),
              signingSecretBox(r.secret),
              h("button", { class: "btn", type: "button", text: tx("Done"), onclick: () => (dlg.close(), route()) }),
            );
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    field(tx("Endpoint URL"), url),
    field(tx("Description"), description),
    events,
    h("label", { class: "check" }, enabled, tx("Webhook enabled")),
    msg,
    write ? h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: w ? tx("Save") : tx("Create") })) : null,
  );
  if (write) guardUnsaved(form);
  else readOnly(form);
  const dlg = modal(w ? (write ? tx("Edit webhook") : tx("Webhook")) : tx("New webhook"), form);
}

async function deliveries(w) {
  const rows = await api("GET", `/webhooks/${w.id}/deliveries`);
  modal(
    tx("Recent deliveries"),
    h(
      "div",
      {},
      h("p", { class: "small muted", text: tx("Events sent with Send test are not listed here: their result shows under the webhook's address.") }),
      rows.length
        ? h(
            "table",
            {},
            headRow(tx("Event"), tx("Status"), tx("Attempts"), tx("Last error"), tx("Created")),
            h(
              "tbody",
              {},
              rows.map((d) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("div", { text: eventLabel(d.event) }), h("code", { class: "small muted", text: d.event })),
                  h("td", {}, h("span", { class: `badge ${d.status === "succeeded" ? "ok" : d.status === "failed" ? "bad" : "warn"}`, text: DELIVERY_STATUS[d.status] ?? d.status })),
                  h("td", { text: String(d.attempts) }),
                  h("td", { class: "small" }, technicalDetails(d.lastError)),
                  h("td", { class: "small", text: fmtDate(d.createdAt) }),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No deliveries yet.") }),
    ),
    { wide: true },
  );
}
