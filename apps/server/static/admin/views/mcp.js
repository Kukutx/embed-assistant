// ------------------------------------------------------------------ MCP servers
import { tx } from "../lib/i18n.js";
import { api, confirmAction, errorText, field, fmtDate, h, modal, notice } from "../lib/ui.js";
import { route } from "../lib/nav.js";

export async function mcpServers(main) {
  const list = await api("GET", "/mcp-servers");
  const endpoint = `${location.origin}/mcp`;
  main.append(
    h(
      "div",
      { class: "card" },
      h("h2", { text: tx("Use this knowledge from other AI tools") }),
      h("p", { class: "muted", text: tx("This server is itself an MCP server (Streamable HTTP, protocol 2026-07-28 and 2025-xx). Create an API key with the mcp scope under Settings, then add it to your MCP client:") }),
      h("pre", { text: JSON.stringify({ mcpServers: { "embed-assistant": { type: "http", url: endpoint, headers: { Authorization: "Bearer ea_mcp_…" } } } }, null, 2) }),
      h("p", { class: "small muted", text: tx("Tools: search_knowledge, ask, get_document, list_sources. The key's access tags decide which knowledge it can read.") }),
    ),
    h("h2", { text: tx("Connected MCP servers") }),
    h("p", { class: "muted", text: tx("Give assistants the tools of remote MCP servers (ticketing, CRM, booking, internal APIs). Attach a server to an assistant under Assistants.") }),
    h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", onclick: () => mcpForm(null), text: tx("Connect MCP server") })),
    h(
      "div",
      { class: "card" },
      list.length
        ? h(
            "table",
            {},
            h("thead", {}, h("tr", {}, [tx("Server"), tx("Tools"), tx("Status"), ""].map((t) => h("th", { text: t })))),
            h(
              "tbody",
              {},
              list.map((x) =>
                h(
                  "tr",
                  {},
                  h("td", {}, h("strong", { text: x.title }), h("div", {}, h("code", { text: x.name })), h("div", { class: "small muted mono", text: x.url })),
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
                    x.lastError ? h("div", { class: "bad clamp", text: x.lastError }) : h("span", { class: "badge ok", text: x.protocolVersion ?? tx("connected") }),
                    x.enabled ? null : h("span", { class: "badge", text: tx("disabled") }),
                    x.confirm ? h("span", { class: "badge warn", text: tx("asks first") }) : null,
                    x.requireUser ? h("span", { class: "badge", text: tx("signed-in only") }) : null,
                    h("div", { class: "muted", text: x.refreshedAt ? tx("Checked {0}", fmtDate(x.refreshedAt)) : "" }),
                  ),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", onclick: () => mcpForm(x), text: tx("Edit") }),
                    h("button", {
                      class: "btn",
                      text: tx("Refresh"),
                      onclick: async (e) => {
                        e.target.disabled = true;
                        await api("POST", `/mcp-servers/${x.id}/refresh`).finally(() => route());
                      },
                    }),
                    h("button", { class: "btn", disabled: !x.tools.length, onclick: () => mcpTest(x), text: tx("Test") }),
                    h("button", {
                      class: "btn danger",
                      text: tx("Remove"),
                      onclick: async () => {
                        if (!(await confirmAction(tx("Remove MCP server \"{0}\"?", x.title), tx("Remove")))) return;
                        await api("DELETE", `/mcp-servers/${x.id}`);
                        route();
                      },
                    }),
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
  const f = {
    name: h("input", { value: x?.name ?? "", required: true, pattern: "[a-z][a-z0-9_]{0,23}", placeholder: "helpdesk" }),
    title: h("input", { value: x?.title ?? "", required: true, placeholder: tx("Helpdesk") }),
    url: h("input", { value: x?.url ?? "", required: true, placeholder: "https://mcp.example.com/mcp" }),
    headers: h("textarea", { class: "mono", rows: 3, value: "", placeholder: x?.headerNames?.length ? tx("Configured: {0}. Leave empty to keep.", x.headerNames.join(", ")) : '{ "Authorization": "Bearer …" }' }),
    allowedTools: h("input", { value: x?.allowedTools?.join(", ") ?? "", placeholder: tx("All tools") }),
    confirm: h("input", { type: "checkbox", checked: x?.confirm ?? true }),
    requireUser: h("input", { type: "checkbox", checked: x?.requireUser ?? false }),
    enabled: h("input", { type: "checkbox", checked: x?.enabled ?? true }),
  };
  const msg = h("div");
  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          const allowed = f.allowedTools.value.split(",").map((t) => t.trim()).filter(Boolean);
          const body = {
            name: f.name.value.trim(),
            title: f.title.value.trim(),
            url: f.url.value.trim(),
            allowedTools: allowed.length ? allowed : null,
            confirm: f.confirm.checked,
            requireUser: f.requireUser.checked,
            enabled: f.enabled.checked,
          };
          if (f.headers.value.trim()) body.headers = JSON.parse(f.headers.value);
          const saved = await api(x ? "PATCH" : "POST", x ? `/mcp-servers/${x.id}` : "/mcp-servers", body);
          if (saved.lastError) {
            msg.replaceChildren(notice(tx("Saved, but connecting failed: {0}", saved.lastError), true));
            x = saved;
            return;
          }
          dlg.close();
          route();
        } catch (err) {
          msg.replaceChildren(notice(err instanceof SyntaxError ? tx("Invalid JSON: {0}", err.message) : errorText(err), true));
        }
      },
    },
    h("div", { class: "two" }, field(tx("Name"), f.name, tx("Prefix of its tools: name__tool.")), field(tx("Label"), f.title)),
    field(tx("URL (Streamable HTTP endpoint)"), f.url),
    field(tx("Headers (JSON, stored encrypted)"), f.headers, tx("For example an API key or bearer token for the server.")),
    field(tx("Allowed tools"), f.allowedTools, tx("Comma-separated tool names. Empty exposes every tool the server lists.")),
    h("label", { class: "check" }, f.confirm, tx("Ask the visitor before each call (tools the server marks read-only run directly)")),
    h("label", { class: "check" }, f.requireUser, tx("Signed-in users only")),
    h("label", { class: "check" }, f.enabled, tx("Server enabled")),
    msg,
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: x ? tx("Save") : tx("Connect") })),
  );
  const dlg = modal(x ? tx("Edit {0}", x.title) : tx("Connect MCP server"), form, { wide: true });
}

function mcpTest(x) {
  const tool = h("select", {}, x.tools.map((t) => h("option", { value: t.name, text: t.name })));
  const args = h("textarea", { class: "mono", rows: 5, value: "{}" });
  const schema = h("pre", { class: "small", style: "max-height:200px" });
  const showSchema = () => (schema.textContent = JSON.stringify(x.tools.find((t) => t.name === tool.value)?.inputSchema ?? {}, null, 2));
  tool.addEventListener("change", showSchema);
  showSchema();
  const out = h("div");
  const form = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          const r = await api("POST", `/mcp-servers/${x.id}/test`, { tool: tool.value, arguments: JSON.parse(args.value || "{}") });
          out.replaceChildren(h("p", {}, h("span", { class: `badge ${r.isError ? "bad" : "ok"}`, text: r.isError ? tx("failed") : tx("ok") }), ` ${r.durationMs} ms`), h("pre", { text: r.output }));
        } catch (err) {
          out.replaceChildren(notice(err instanceof SyntaxError ? tx("Invalid JSON: {0}", err.message) : errorText(err), true));
        }
      },
    },
    field(tx("Tool"), tool),
    schema,
    field(tx("Arguments (JSON)"), args),
    h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit", text: tx("Call") })),
    out,
  );
  modal(tx("Test {0}", x.title), form, { wide: true });
}

