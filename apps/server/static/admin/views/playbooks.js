// ------------------------------------------------------------------ playbooks
import { allowed } from "../lib/auth.js";
import { tx } from "../lib/i18n.js";
import { api, confirmAction, errorText, field, h, modal, notice } from "../lib/ui.js";
import { route } from "../lib/nav.js";

export async function playbooks(main) {
  const { items } = await api("GET", "/playbooks");
  const canWrite = allowed("config:write");
  main.append(
    h("p", { class: "muted", text: tx("Procedures in plain language: how to handle a refund, reset a password, troubleshoot a device. The assistant sees each playbook's name and description, reads the steps when a request matches, and follows them (asking for details and using the actions they mention). Attach playbooks to assistants in their settings.") }),
    canWrite ? h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", onclick: () => playbookForm(null), text: tx("New playbook") })) : "",
    h(
      "div",
      { class: "card" },
      items.length
        ? h(
            "table",
            {},
            h("thead", {}, h("tr", {}, [tx("Playbook"), tx("When to use"), tx("Steps"), ""].map((t) => h("th", { text: t })))),
            h(
              "tbody",
              {},
              items.map((x) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("strong", { text: x.title }), h("div", {}, h("code", { text: x.name })), x.enabled ? null : h("span", { class: "badge", text: tx("disabled") })),
                  h("td", { class: "small", text: x.description }),
                  h("td", { class: "small muted", text: tx("{0} lines", x.instructions.split("\n").filter((l) => l.trim()).length) }),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", onclick: () => playbookForm(x), text: canWrite ? tx("Edit") : tx("View") }),
                    canWrite
                      ? h("button", {
                          class: "btn danger",
                          text: tx("Delete"),
                          onclick: async () => {
                            if (!(await confirmAction(tx("Delete playbook \"{0}\"? It is removed from every assistant.", x.title), tx("Delete")))) return;
                            await api("DELETE", `/playbooks/${x.id}`);
                            route();
                          },
                        })
                      : null,
                  ),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No playbooks yet.") }),
    ),
  );
}

function playbookForm(x) {
  const f = {
    name: h("input", { value: x?.name ?? "", required: true, pattern: "[a-z][a-z0-9_\\-]{1,63}", placeholder: "refund_request" }),
    title: h("input", { value: x?.title ?? "", required: true, maxlength: 120, placeholder: tx("Refunds") }),
    description: h("textarea", { value: x?.description ?? "", rows: 2, required: true, minlength: 10, maxlength: 1000, placeholder: tx("When a customer asks for their money back for an order.") }),
    instructions: h("textarea", {
      value: x?.instructions ?? "",
      rows: 12,
      required: true,
      maxlength: 20000,
      placeholder: tx("1. Ask for the order number if you don't have it.\n2. Look it up with get_order_status.\n3. If it was delivered more than 30 days ago, explain the policy and offer store credit.\n4. Otherwise, call create_refund and confirm the amount.\n5. If the customer is upset or the amount is over 500 EUR, hand off to a person."),
    }),
    enabled: h("input", { type: "checkbox", checked: x?.enabled ?? true }),
  };
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        const body = { name: f.name.value.trim(), title: f.title.value.trim(), description: f.description.value.trim(), instructions: f.instructions.value.trim(), enabled: f.enabled.checked };
        try {
          await api(x ? "PATCH" : "POST", x ? `/playbooks/${x.id}` : "/playbooks", body);
          dlg.close();
          route();
        } catch (err) {
          msg.replaceChildren(notice(errorText(err), true));
        }
      },
    },
    h("div", { class: "two" }, field(tx("Name"), f.name, tx("Lowercase, what the model uses to open it.")), field(tx("Title"), f.title)),
    field(tx("When to use"), f.description, tx("The model decides from this alone whether the playbook applies. Be specific.")),
    field(tx("Steps"), f.instructions, tx("Plain language or Markdown. Conditions (if…, otherwise…), what to ask, which actions to call, when to hand off.")),
    h("label", { class: "check" }, f.enabled, tx("Playbook enabled")),
    msg,
    allowed("config:write") ? h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: x ? tx("Save") : tx("Create") })) : "",
  );
  const dlg = modal(x ? x.title : tx("New playbook"), form, { wide: true });
}

export function actionTest(x) {
  const args = h("textarea", { class: "mono", rows: 5, value: "{}" });
  const out = h("div");
  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          const r = await api("POST", `/actions/${x.id}/test`, { arguments: JSON.parse(args.value || "{}") });
          out.replaceChildren(h("p", {}, h("span", { class: `badge ${r.isError ? "bad" : "ok"}`, text: `HTTP ${r.status}` }), ` ${r.durationMs} ms`), h("pre", { text: r.output }));
        } catch (err) {
          out.replaceChildren(notice(err instanceof SyntaxError ? tx("Invalid JSON: {0}", err.message) : errorText(err), true));
        }
      },
    },
    field(tx("Arguments (JSON)"), args),
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Call") })),
    out,
  );
  modal(tx("Test {0}", x.title), form, { wide: true });
}

