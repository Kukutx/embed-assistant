// ------------------------------------------------------------------ MCP servers
import { allowed } from "../lib/auth.js";
import { brandSlug } from "../lib/brand.js";
import { tx } from "../lib/i18n.js";
import { address, api, busySubmit, confirmAction, errorNotice, explainPattern, field, fmtDate, fmtDuration, guardUnsaved, h, headRow, modal, parseJson, readOnly, safely, technicalDetails } from "../lib/ui.js";
import { route } from "../lib/nav.js";
import { outboundProblem } from "./webhooks.js";

/** Why connecting failed, in words (the API's code when it gives one); the server's own text folded away. */
function connectProblem(x) {
  const code = x.lastErrorCode ?? x.lastError?.code;
  const why =
    code === "secret_unreadable"
      ? tx("Headers not readable: enter them again.")
      : (outboundProblem(code, x.lastErrorStatus ?? x.lastError?.status) ?? tx("The server could not be reached, or it did not answer as an MCP server."));
  const raw = typeof x.lastError === "string" ? x.lastError : (x.lastError?.message ?? null);
  return { why, raw };
}

export async function mcpServers(main) {
  const list = await api("GET", "/mcp-servers");
  const write = allowed("config:write");
  const endpoint = `${location.origin}/mcp`;
  main.append(
    h(
      "div",
      { class: "card" },
      h("h2", { text: tx("Use this knowledge from other AI tools") }),
      h("p", { class: "muted", text: tx("This server is itself an MCP server (Streamable HTTP, protocol versions 2025-03-26 to 2026-07-28). Create an API key with the mcp scope under Settings, then add it to your MCP client:") }),
      h("pre", { text: JSON.stringify({ mcpServers: { [brandSlug()]: { type: "http", url: endpoint, headers: { Authorization: "Bearer ga_mcp_…" } } } }, null, 2) }),
      h("p", { class: "small muted", text: tx("Tools: search_knowledge, ask, get_document, list_sources. The key's access tags decide which knowledge it can read.") }),
    ),
    h("h2", { text: tx("Connected MCP servers") }),
    h("p", { class: "muted", text: tx("Give assistants the tools of remote MCP servers (ticketing, CRM, booking, internal APIs). Attach a server to an assistant under Assistants.") }),
    write ? h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", type: "button", onclick: () => mcpForm(null), text: tx("Connect MCP server") })) : null,
    h(
      "div",
      { class: "card" },
      list.length
        ? h(
            "table",
            {},
            headRow(tx("Server"), tx("Tools"), tx("Status"), ""),
            h(
              "tbody",
              {},
              list.map((x) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("strong", { dir: "auto", text: x.title }), h("div", {}, h("code", { text: x.name })), h("div", { class: "small muted mono" }, address(x.url))),
                  h(
                    "td",
                    { class: "small" },
                    x.tools.length
                      ? x.tools.map((t) => {
                          const off = x.allowedTools && !x.allowedTools.includes(t.name);
                          return h("div", { class: off ? "muted" : "" }, h("code", { text: t.name }), t.readOnly ? h("span", { class: "badge", text: tx("read-only") }) : null, off ? tx(" (hidden)") : "");
                        })
                      : h("span", { class: "muted", text: "—" }),
                  ),
                  h(
                    "td",
                    { class: "small" },
                    x.headersUnreadable
                      ? h("div", { class: "bad", text: tx("Headers not readable: enter them again.") })
                      : x.lastError
                        ? (() => {
                            const p = connectProblem(x);
                            return h("div", { class: "bad" }, p.why, technicalDetails(p.raw));
                          })()
                        : h("span", { class: "badge ok", text: x.protocolVersion ?? tx("connected") }),
                    x.enabled ? null : h("span", { class: "badge", text: tx("disabled") }),
                    x.confirm ? h("span", { class: "badge warn", text: tx("asks first") }) : null,
                    x.requireUser ? h("span", { class: "badge", text: tx("signed-in only") }) : null,
                    h("div", { class: "muted", text: x.refreshedAt ? tx("Checked {0}", fmtDate(x.refreshedAt)) : "" }),
                  ),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", type: "button", onclick: () => mcpForm(x), text: write ? tx("Edit") : tx("View") }),
                    write
                      ? h("button", {
                          class: "btn",
                          type: "button",
                          text: tx("Refresh"),
                          onclick: safely(async () => {
                            await api("POST", `/mcp-servers/${x.id}/refresh`);
                            route();
                          }),
                        })
                      : null,
                    write ? h("button", { class: "btn", type: "button", disabled: !x.tools.length, onclick: () => mcpTest(x), text: tx("Test") }) : null,
                    write
                      ? h("button", {
                          class: "btn danger",
                          type: "button",
                          text: tx("Remove"),
                          onclick: safely(async () => {
                            if (!(await confirmAction(tx("Remove MCP server \"{0}\"?", x.title), tx("Remove")))) return;
                            await api("DELETE", `/mcp-servers/${x.id}`);
                            route();
                          }),
                        })
                      : null,
                  ),
                ),
              ),
            ),
          )
        : h("p", { class: "muted", text: tx("No MCP servers connected.") }),
    ),
  );
}

function mcpForm(x) {
  const write = allowed("config:write");
  const f = {
    name: h("input", { name: "name", value: x?.name ?? "", required: true, pattern: "[a-z][a-z0-9_]{0,23}", maxlength: 24, placeholder: "helpdesk" }),
    title: h("input", { name: "title", value: x?.title ?? "", required: true, maxlength: 100, placeholder: tx("Helpdesk") }),
    url: h("input", { name: "url", value: x?.url ?? "", required: true, maxlength: 2048, placeholder: "https://mcp.example.com/mcp" }),
    headers: h("textarea", { name: "headers", class: "mono", rows: 3, value: "", placeholder: x?.headerNames?.length ? tx("Configured: {0}. Leave empty to keep.", x.headerNames.join(", ")) : '{ "Authorization": "Bearer …" }' }),
    allowedTools: h("input", { name: "allowedTools", value: x?.allowedTools?.join(", ") ?? "", placeholder: tx("All tools") }),
    confirm: h("input", { type: "checkbox", checked: x?.confirm ?? true }),
    requireUser: h("input", { type: "checkbox", checked: x?.requireUser ?? false }),
    enabled: h("input", { type: "checkbox", checked: x?.enabled ?? true }),
  };
  const nameRule = tx("Lowercase letters, digits and _, starting with a letter (up to 24), for example helpdesk.");
  explainPattern(f.name, nameRule);
  const msg = h("div");
  const submit = h("button", { class: "btn primary", type: "submit", text: x ? tx("Save") : tx("Connect") });
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          msg.replaceChildren();
          try {
            const tools = f.allowedTools.value.split(",").map((t) => t.trim()).filter(Boolean);
            const body = {
              name: f.name.value.trim(),
              title: f.title.value.trim(),
              url: f.url.value.trim(),
              allowedTools: tools.length ? tools : null,
              confirm: f.confirm.checked,
              requireUser: f.requireUser.checked,
              enabled: f.enabled.checked,
            };
            if (f.headers.value.trim()) body.headers = parseJson(f.headers.value, f.headers);
            const saved = await api(x ? "PATCH" : "POST", x ? `/mcp-servers/${x.id}` : "/mcp-servers", body);
            if (saved.lastError) {
              // Saved: from now on this form changes that server, and the list behind shows it.
              x = saved;
              submit.textContent = tx("Save and connect again");
              resetDirty();
              route();
              const p = connectProblem(saved);
              msg.replaceChildren(h("div", { class: "notice error", role: "alert" }, tx("Saved, but connecting failed: {0}", p.why), technicalDetails(p.raw)));
              return;
            }
            dlg.close();
            route();
          } catch (err) {
            msg.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    h("div", { class: "two" }, field(tx("Name"), f.name, tx("Prefix of its tools (name__tool). {0}", nameRule)), field(tx("Label"), f.title)),
    field(tx("URL (Streamable HTTP endpoint)"), f.url),
    field(
      tx("Headers (JSON, stored encrypted)"),
      f.headers,
      x?.headersUnreadable ? h("span", { class: "bad", text: tx("Headers not readable: enter them again.") }) : tx("For example an API key or bearer token for the server."),
    ),
    field(tx("Allowed tools"), f.allowedTools, tx("Comma-separated tool names. Empty exposes every tool the server lists.")),
    h("label", { class: "check" }, f.confirm, tx("Ask the visitor before each call (tools the server marks read-only run directly)")),
    h("label", { class: "check" }, f.requireUser, tx("Signed-in users only")),
    h("label", { class: "check" }, f.enabled, tx("Server enabled")),
    msg,
    write ? h("div", { class: "row" }, submit) : null,
  );
  const resetDirty = write ? guardUnsaved(form) : () => {};
  if (!write) readOnly(form);
  const dlg = modal(x ? (write ? tx("Edit {0}", x.title) : x.title) : tx("Connect MCP server"), form, { wide: true });
}

function mcpTest(x) {
  const tool = h("select", { name: "tool" }, x.tools.map((t) => h("option", { value: t.name, text: t.name })));
  const args = h("textarea", { name: "arguments", class: "mono", rows: 5, value: "{}" });
  const schema = h("pre", { class: "small", style: "max-height:200px" });
  const showSchema = () => (schema.textContent = JSON.stringify(x.tools.find((t) => t.name === tool.value)?.inputSchema ?? {}, null, 2));
  tool.addEventListener("change", showSchema);
  showSchema();
  const out = h("div", { "aria-live": "polite" });
  const form = h(
    "form",
    {
      onsubmit: (e) =>
        busySubmit(e, async () => {
          try {
            const r = await api("POST", `/mcp-servers/${x.id}/test`, { tool: tool.value, arguments: parseJson(args.value || "{}", args) });
            // Not called: its saved headers cannot be read.
            if (r.code === "secret_unreadable") return out.replaceChildren(h("div", { class: "notice error", role: "alert", text: tx("Headers not readable: enter them again.") }));
            out.replaceChildren(h("p", {}, h("span", { class: `badge ${r.isError ? "bad" : "ok"}`, text: r.isError ? tx("failed") : tx("ok") }), ` ${fmtDuration(r.durationMs)}`), h("pre", { text: r.output }));
          } catch (err) {
            out.replaceChildren(errorNotice(err, form));
          }
        }),
    },
    field(tx("Tool"), tool),
    schema,
    field(tx("Arguments (JSON)"), args),
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Call") })),
    out,
  );
  modal(tx("Test {0}", x.title), form, { wide: true });
}
