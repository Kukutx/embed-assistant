// ------------------------------------------------------------------ playbooks
import { allowed } from "../lib/auth.js";
import { plural, tx } from "../lib/i18n.js";
import { api, busy, busySubmit, confirmAction, errorNotice, errorText, field, fmtDuration, fmtNumber, guardUnsaved, h, headRow, modal, notCalledText, parseJson, showError } from "../lib/ui.js";
import { route } from "../lib/nav.js";

/** How many non-empty lines the steps have, in words. */
function lineCount(text) {
  const n = text.split("\n").filter((l) => l.trim()).length;
  return plural(n, tx("{0} line", fmtNumber(n)), tx("{0} lines", fmtNumber(n)));
}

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
            { class: "stacked" },
            headRow([tx("Playbook"), tx("When to use"), tx("Steps"), ""]),
            h(
              "tbody",
              {},
              items.map((x) =>
                h(
                  "tr",
                  {},
                  h("td", { "data-label": tx("Playbook") }, h("strong", { dir: "auto", text: x.title }), h("div", {}, h("code", { text: x.name })), x.enabled ? null : h("span", { class: "badge", text: tx("disabled") })),
                  h("td", { class: "small", "data-label": tx("When to use") }, h("div", { class: "clamp", dir: "auto", title: x.description, text: x.description })),
                  h("td", { class: "small muted", "data-label": tx("Steps"), text: lineCount(x.instructions) }),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", onclick: () => playbookForm(x), text: canWrite ? tx("Edit") : tx("View") }),
                    canWrite
                      ? h("button", {
                          class: "btn danger",
                          text: tx("Delete"),
                          onclick: (e) =>
                            busy(e.currentTarget, async () => {
                              if (!(await confirmAction(tx("Delete playbook \"{0}\"? It is removed from every assistant.", x.title), tx("Delete")))) return;
                              try {
                                await api("DELETE", `/playbooks/${x.id}`);
                                route();
                              } catch (err) {
                                showError(errorText(err));
                              }
                            }),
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
  for (const [k, el] of Object.entries(f)) el.name = k;
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          const body = { name: f.name.value.trim(), title: f.title.value.trim(), description: f.description.value.trim(), instructions: f.instructions.value.trim(), enabled: f.enabled.checked };
          try {
            await api(x ? "PATCH" : "POST", x ? `/playbooks/${x.id}` : "/playbooks", body);
            saved();
            dlg.close();
            route();
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    h("div", { class: "two" }, field(tx("Name"), f.name, tx("Lowercase, what the model uses to open it.")), field(tx("Title"), f.title)),
    field(tx("When to use"), f.description, tx("The model decides from this alone whether the playbook applies. Be specific.")),
    field(tx("Steps"), f.instructions, tx("Plain language or Markdown. Conditions (if…, otherwise…), what to ask, which actions to call, when to hand off.")),
    h("label", { class: "check" }, f.enabled, tx("Playbook enabled")),
    msg,
    allowed("config:write") ? h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: x ? tx("Save") : tx("Create") })) : "",
  );
  const saved = guardUnsaved(form);
  const dlg = modal(x ? x.title : tx("New playbook"), form, { wide: true });
}

export function actionTest(x) {
  const args = h("textarea", { name: "arguments", class: "mono", rows: 5, value: "{}" });
  const out = h("div");
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          try {
            const r = await api("POST", `/actions/${x.id}/test`, { arguments: parseJson(args.value || "{}", args) });
            // Not called: its saved headers cannot be read, or its address or the arguments would send it elsewhere.
            const notCalled = notCalledText(r.code);
            if (notCalled) return out.replaceChildren(h("div", { class: "notice error", role: "alert", text: notCalled }));
            out.replaceChildren(h("p", {}, h("span", { class: `badge ${r.isError ? "bad" : "ok"}`, text: `HTTP ${r.status}` }), ` ${fmtDuration(r.durationMs)}`), h("pre", { text: r.output }));
          } catch (err) {
            out.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    field(tx("Arguments (JSON)"), args),
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Call") })),
    out,
  );
  modal(tx("Test {0}", x.title), form, { wide: true });
}

