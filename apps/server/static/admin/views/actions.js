// ------------------------------------------------------------------ actions
import { tx } from "../lib/i18n.js";
import { api, confirmAction, errorText, field, h, modal, notice } from "../lib/ui.js";
import { route } from "../lib/nav.js";
import { actionTest } from "./playbooks.js";

export async function actions(main) {
  const list = await api("GET", "/actions");
  main.append(
    h("p", { class: "muted", text: tx("HTTP endpoints the assistant can call as tools: look up an order, create a ticket, book a demo. Requests are signed (EA-Signature) with the widget identity secret.") }),
    h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", onclick: () => actionForm(null), text: tx("New action") })),
    h(
      "div",
      { class: "card" },
      list.length
        ? h(
            "table",
            {},
            h("thead", {}, h("tr", {}, [tx("Action"), tx("Request"), tx("Rules"), ""].map((t) => h("th", { text: t })))),
            h(
              "tbody",
              {},
              list.map((x) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("strong", { text: x.title }), h("div", {}, h("code", { text: x.name })), h("div", { class: "small muted", text: x.description })),
                  h("td", { class: "small mono", text: `${x.method} ${x.url}` }),
                  h("td", {}, x.enabled ? null : h("span", { class: "badge", text: tx("disabled") }), x.confirm ? h("span", { class: "badge warn", text: tx("asks first") }) : null, x.requireUser ? h("span", { class: "badge", text: tx("signed-in only") }) : null),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", onclick: () => actionForm(x), text: tx("Edit") }),
                    h("button", { class: "btn", onclick: () => actionTest(x), text: tx("Test") }),
                    h("button", {
                      class: "btn danger",
                      text: tx("Delete"),
                      onclick: async () => {
                        if (!(await confirmAction(tx("Delete action \"{0}\"?", x.title), tx("Delete")))) return;
                        await api("DELETE", `/actions/${x.id}`);
                        route();
                      },
                    }),
                  ),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No actions yet.") }),
    ),
  );
}

function actionForm(x) {
  const f = {
    name: h("input", { value: x?.name ?? "", required: true, pattern: "[a-zA-Z][a-zA-Z0-9_\\-]{0,63}", placeholder: "get_order_status" }),
    title: h("input", { value: x?.title ?? "", required: true, placeholder: tx("Checking your order") }),
    description: h("textarea", { value: x?.description ?? "", rows: 3, required: true, placeholder: tx("When the model should use it, and what it returns.") }),
    method: h("select", {}, ["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => h("option", { value: m, text: m }))),
    url: h("input", { value: x?.url ?? "", required: true, placeholder: "https://api.example.com/orders/{orderId}" }),
    parameters: h("textarea", { class: "mono", rows: 7, value: JSON.stringify(x?.parameters ?? { type: "object", properties: { orderId: { type: "string", description: tx("Order number") } }, required: ["orderId"] }, null, 2) }),
    headers: h("textarea", { class: "mono", rows: 3, value: "", placeholder: x?.headerNames?.length ? tx("Configured: {0}. Leave empty to keep.", x.headerNames.join(", ")) : '{ "Authorization": "Bearer …" }' }),
    timeoutMs: h("input", { type: "number", min: 1000, max: 30000, value: x?.timeoutMs ?? 10000 }),
    confirm: h("input", { type: "checkbox", checked: x?.confirm ?? false }),
    requireUser: h("input", { type: "checkbox", checked: x?.requireUser ?? false }),
    enabled: h("input", { type: "checkbox", checked: x?.enabled ?? true }),
  };
  f.method.value = x?.method ?? "POST";
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          const body = {
            name: f.name.value.trim(),
            title: f.title.value.trim(),
            description: f.description.value.trim(),
            method: f.method.value,
            url: f.url.value.trim(),
            parameters: JSON.parse(f.parameters.value || "{}"),
            timeoutMs: Number(f.timeoutMs.value),
            confirm: f.confirm.checked,
            requireUser: f.requireUser.checked,
            enabled: f.enabled.checked,
          };
          if (f.headers.value.trim()) body.headers = JSON.parse(f.headers.value);
          await api(x ? "PATCH" : "POST", x ? `/actions/${x.id}` : "/actions", body);
          dlg.close();
          route();
        } catch (err) {
          msg.replaceChildren(notice(err instanceof SyntaxError ? tx("Invalid JSON: {0}", err.message) : errorText(err), true));
        }
      },
    },
    h("div", { class: "two" }, field(tx("Tool name"), f.name, tx("What the model calls.")), field(tx("Label"), f.title, tx("Shown to visitors while it runs."))),
    field(tx("Description"), f.description),
    h("div", { class: "two" }, field(tx("Method"), f.method), field(tx("Timeout (ms)"), f.timeoutMs)),
    field(tx("URL"), f.url, tx("{name} placeholders are filled from arguments. Other arguments go to the query string (GET, DELETE) or the JSON body.")),
    field(tx("Parameters (JSON Schema)"), f.parameters),
    field(tx("Headers (JSON, stored encrypted)"), f.headers),
    h("label", { class: "check" }, f.confirm, tx("Ask the visitor before each call (use for anything that changes data)")),
    h("label", { class: "check" }, f.requireUser, tx("Signed-in users only; forward their identity as EA-User-* headers")),
    h("label", { class: "check" }, f.enabled, tx("Action enabled")),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: x ? tx("Save") : tx("Create") })),
  );
  const dlg = modal(x ? tx("Edit {0}", x.title) : tx("New action"), form, { wide: true });
}

