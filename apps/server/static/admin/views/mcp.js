// ------------------------------------------------------------------ MCP servers
import { allowed } from "../lib/auth.js";
import { brandSlug } from "../lib/brand.js";
import { plural, tx } from "../lib/i18n.js";
import { address, announce, api, busySubmit, confirmAction, errorNotice, explainPattern, field, fmtDate, fmtDuration, fmtNumber, guardUnsaved, h, hashParam, headRow, modal, opener, parseJson, readOnly, safely, technicalDetails } from "../lib/ui.js";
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
    write ? h("div", { class: "row", style: "margin-bottom:12px" }, h("button", { class: "btn primary", type: "button", onclick: () => mcpForm(null), text: tx("Connect MCP server") })) : "",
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
                          const waiting = t.approval === "new" || t.approval === "changed";
                          return h(
                            "div",
                            { class: off ? "muted" : "" },
                            h("code", { text: t.name }),
                            waiting ? h("span", { class: "badge warn", text: TOOL_STATE()[t.approval][1] }) : null,
                            // Only for a tool in use: whether a call asks the visitor, as the server works it out.
                            t.confirm === true ? h("span", { class: "badge", text: tx("asks first") }) : null,
                            t.confirm === false ? h("span", { class: "badge warn", text: tx("runs without asking") }) : null,
                            off ? tx(" (hidden)") : "",
                          );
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
                    x.pendingTools ? h("div", {}, h("span", { class: "badge warn", text: plural(x.pendingTools, tx("1 tool to approve"), tx("{0} tools to approve", x.pendingTools)) })) : null,
                    x.enabled ? null : h("span", { class: "badge", text: tx("disabled") }),
                    x.requireUser ? h("span", { class: "badge", text: tx("signed-in only") }) : null,
                    h("div", { class: "muted", text: x.refreshedAt ? tx("Checked {0}", fmtDate(x.refreshedAt)) : "" }),
                  ),
                  h(
                    "td",
                    { class: "row" },
                    h("button", { class: "btn", type: "button", onclick: opener(() => mcpTools(x)), text: tx("Tools") }),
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
  // A link from the overview opens a server's tools (?tools=<id>), once.
  const open = list.find((x) => x.id === hashParam("tools"));
  if (open) {
    history.replaceState(null, "", "#/mcp");
    opener(() => mcpTools(open))();
  }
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
    field(tx("Allowed tools"), f.allowedTools, tx("Comma-separated tool names. Empty offers every tool the server lists, once a person approves it under Tools.")),
    h("label", { class: "check" }, f.confirm, tx("Ask the visitor before each call (each tool can be set apart under Tools)")),
    h("label", { class: "check" }, f.requireUser, tx("Signed-in users only")),
    h("label", { class: "check" }, f.enabled, tx("Server enabled")),
    msg,
    write ? h("div", { class: "row" }, submit) : null,
  );
  const resetDirty = write ? guardUnsaved(form) : () => {};
  if (!write) readOnly(form);
  const dlg = modal(x ? (write ? tx("Edit {0}", x.title) : x.title) : tx("Connect MCP server"), form, { wide: true });
}

/** How a tool's state is shown: badge class, short label, and what it means. */
const TOOL_STATE = () => ({
  approved: ["ok", tx("Approved"), tx("The assistant can use it. The AI model reads the text that was approved.")],
  new: ["warn", tx("New"), tx("Not approved yet: the assistant does not use it.")],
  changed: ["warn", tx("Modified"), tx("The server changed it after it was approved: the assistant does not use it until you approve the change.")],
  removed: ["", tx("Removed"), tx("Approved, but the server no longer offers it.")],
});

/** What the refresh noticed in the server's listing (McpRemoteTool.warnings). */
const TOOL_WARNINGS = () => ({
  hidden_characters: tx("The server's text had invisible characters. They were removed: what you read here is what the AI model reads."),
  duplicate_name: tx("The server lists more than one tool with this name. Only the first is kept: the one shown here."),
  schema_unchecked: tx("Its input fields use features that cannot be checked: what the AI model sends reaches the server unchecked."),
});

/**
 * The input fields of a JSON Schema with what the AI model reads about each (name, type, required, default,
 * description), nested ones as a.b and list items as a[]. Presentation only: the raw schema is shown too.
 */
function schemaFields(schema, path = "", out = [], depth = 0) {
  if (!schema || typeof schema !== "object" || depth > 5 || out.length >= 100) return out;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  for (const [k, v] of Object.entries(props)) {
    const p = path ? `${path}.${k}` : k;
    const type = Array.isArray(v?.type) ? v.type.join(" | ") : (v?.type ?? (Array.isArray(v?.enum) ? "enum" : ""));
    out.push({ path: p, type, required: required.has(k), def: v && "default" in v ? JSON.stringify(v.default) : null, description: typeof v?.description === "string" ? v.description : "" });
    schemaFields(v, p, out, depth + 1);
    if (v?.items && typeof v.items === "object") schemaFields(v.items, `${p}[]`, out, depth + 1);
  }
  return out;
}

/**
 * A text of a remote tool as the server wrote it (its spaces and line breaks show, see .tool-text), with long runs
 * folded into a marker that says how many there were: 3 or more empty lines, 10 or more spaces or tabs. So text after
 * them stays in view, and nothing can hide far below or far to the side. Blank is any white space but the line feed
 * (the CR of CRLF line ends, no-break and ideographic spaces); U+2028 and U+2029 are drawn as spaces there, not breaks.
 */
function verbatim(text) {
  const out = [];
  let at = 0;
  for (const m of text.matchAll(/\n(?:[^\S\n]*\n){3,}|[^\S\n]{10,}/g)) {
    out.push(text.slice(at, m.index));
    const run = m[0];
    const lines = (run.match(/\n/g)?.length ?? 0) - 1;
    const label =
      lines > 0
        ? tx("[{0} empty lines]", fmtNumber(lines))
        : run.includes("\t")
          ? tx("[{0} spaces and tabs]", fmtNumber(run.length))
          : tx("[{0} spaces]", fmtNumber(run.length));
    out.push(lines > 0 ? "\n" : " ", h("span", { class: "ws-fold", text: label }), lines > 0 ? "\n" : " ");
    at = m.index + run.length;
  }
  out.push(text.slice(at));
  return out.filter((x) => x !== "");
}

/** A tool's input fields as a list, open, then its JSON Schema folded away. */
function inputFields(schema) {
  const fields = schemaFields(schema);
  return [
    h("p", { class: "small" }, h("strong", { text: tx("Input fields") })),
    typeof schema?.description === "string" && schema.description ? h("p", { class: "small tool-text", dir: "auto" }, verbatim(schema.description)) : null,
    fields.length
      ? h(
          "ul",
          { class: "small" },
          fields.map((f) =>
            h(
              "li",
              { dir: "auto" },
              h("code", { text: f.path }),
              [f.type, f.required ? tx("required") : null, f.def !== null ? tx("default {0}", f.def) : null].filter(Boolean).map((x) => ` · ${x}`).join(""),
              f.description ? h("div", { class: "tool-text", dir: "auto" }, verbatim(f.description)) : "",
            ),
          ),
        )
      : h("p", { class: "small muted", text: tx("No input fields.") }),
    h("details", { class: "small" }, h("summary", { text: tx("Input schema (JSON)") }), h("pre", { text: JSON.stringify(schema ?? {}, null, 2) })),
  ];
}

/** What changed in a tool, by API field. */
const TOOL_FIELDS = () => ({ title: tx("Title"), description: tx("Description"), inputSchema: tx("Input fields"), annotations: tx("Hints from the server") });

const toolValue = (def, key) => {
  const v = def?.[key];
  if (v === null || v === undefined || v === "") return "—";
  return typeof v === "string" ? v : JSON.stringify(v, null, 2);
};

/** A field of a changed tool, side by side: its texts as the server wrote them (see verbatim), the rest as JSON. */
const cmpText = (def, key) => (typeof def?.[key] === "string" && def[key] ? verbatim(def[key]) : toolValue(def, key));

/**
 * The server's tools, as offered now and as approved (GET /mcp-servers/{id}/tools): a person signed in as Owner or Admin
 * approves each tool as shown, and sets whether the visitor is asked before each call. The rules are the server's.
 */
async function mcpTools(x) {
  let shown = await api("GET", `/mcp-servers/${x.id}/tools`);
  const body = h("div", { class: "readiness" });
  // What visitors see of a tool in the chat, on every call and when asked to confirm one: its title, else (none, or
  // only spaces) the name the server makes of its own label and the tool's name (mcp/servers.ts mcpRunTools).
  const ownTitle = (def) => Boolean(def?.title?.trim());
  const visitorTitle = (t, def) => (ownTitle(def) ? def.title : `${x.title}: ${t.name.replace(/[_-]+/g, " ")}`);
  // As many requests as the server's limit per approval needs (maxPerApproval), one after the other. `one`: the tool
  // whose own button was pressed. The list is drawn again, so the focus goes where the person goes on: to that tool's
  // button that took the place of the one pressed, else (Approve all, a refusal) to the notice that says what happened.
  const approve = async (items, done, one = null) => {
    const size = shown.maxPerApproval || items.length;
    let approved = 0;
    try {
      let r = shown;
      for (let i = 0; i < items.length; i += size) {
        r = await api("POST", `/mcp-servers/${x.id}/approve`, { tools: items.slice(i, i + size) });
        approved += Math.min(size, items.length - i);
      }
      // Said to screen readers once (announce); the notice stays in view.
      const note = h("p", { class: "notice", tabindex: "-1", text: done });
      render(r, note);
      announce(done);
      (body.querySelector(`li[data-tool="${CSS.escape(one ?? "")}"] .row button`) ?? note).focus();
    } catch (err) {
      // Changed since shown: nothing more was approved; the tools are shown again as they are now.
      if (err?.status !== 409) throw err;
      const why = approved
        ? tx("{0} tools were approved. The server changed the others while you were reading: they were not approved. Check them again below.", approved)
        : tx("The server changed these tools while you were reading: nothing was approved. Check them again below.");
      const alert = h("div", { class: "notice error", role: "alert", tabindex: "-1", text: why });
      render(await api("GET", `/mcp-servers/${x.id}/tools`), alert);
      alert.focus();
    }
    route();
  };
  const item = (t, can) => {
    const [cls, label, meaning] = TOOL_STATE()[t.state];
    const def = t.state === "new" ? t.current : t.approved;
    // As offered now (what an approval approves), or as approved once the server no longer offers it.
    const shownDef = t.current ?? t.approved;
    const hints = shownDef?.annotations ?? {};
    // A changed tool starts ticked: what ran without asking may now do more.
    const ask = h("input", { type: "checkbox", checked: t.state === "changed" || (t.approved?.confirm ?? true) });
    const a = t.approved;
    const actions =
      can && t.current
        ? h(
            "div",
            { class: "row" },
            h("label", { class: "check" }, ask, tx("Ask the visitor before each call")),
            h("button", {
              class: t.state === "approved" ? "btn" : "btn primary",
              type: "button",
              text: t.state === "approved" ? tx("Save") : tx("Approve"),
              "aria-label": t.state === "approved" ? tx("Save {0}", t.name) : tx("Approve {0}", t.name),
              onclick: safely(() => approve([{ name: t.name, digest: t.current.digest, confirm: ask.checked }], t.state === "approved" ? tx("Saved.") : tx("Approved: {0}.", visitorTitle(t, t.current)), t.name)),
            }),
          )
        : null;
    return h(
      "li",
      { class: "rd-item", "data-tool": t.name },
      h("span", { class: `badge ${cls}`, text: label }),
      h(
        "div",
        { class: "rd-body" },
        // The title is the heading (the dialog says once that visitors see it); the tool's name under it, and whether
        // the server gave no title, so the chat makes this one.
        h("strong", { class: "tool-title", dir: "auto", text: visitorTitle(t, shownDef) }),
        h(
          "div",
          { class: "small muted" },
          h("code", { text: t.name }),
          ownTitle(shownDef) ? null : ` · ${tx("The server gives no title: visitors see this one in the chat.")}`,
          t.allowed ? null : ` · ${tx("hidden (not in Allowed tools)")}`,
        ),
        h("p", { class: "small", text: meaning }),
        (t.current?.warnings ?? []).map((w) => h("p", { class: "small rd-outdated", text: TOOL_WARNINGS()[w] ?? w })),
        t.state === "changed"
          ? h(
              "table",
              { class: "stacked cmp" },
              headRow(tx("What changed"), tx("Approved"), tx("Offered now")),
              h(
                "tbody",
                {},
                t.changes.map((k) =>
                  h(
                    "tr",
                    {},
                    h("td", { "data-label": tx("What changed") }, h("strong", { text: TOOL_FIELDS()[k] ?? k })),
                    h("td", { "data-label": tx("Approved") }, h("div", { class: "cmp-value", dir: "auto" }, cmpText(t.approved, k))),
                    h("td", { "data-label": tx("Offered now") }, h("div", { class: "cmp-value", dir: "auto" }, cmpText(t.current, k))),
                  ),
                ),
              ),
            )
          : def?.description
            ? h("p", { class: "small tool-text", dir: "auto" }, verbatim(def.description))
            : h("p", { class: "small", text: tx("(no description)") }),
        t.state === "changed" ? null : inputFields(def?.inputSchema),
        // The server's word, not checked: who can approve is told what to do with it.
        hints.readOnlyHint
          ? h("p", {
              class: "small muted",
              text: actions
                ? tx("The server says this tool only reads data. That is not checked: untick Ask the visitor before each call only once you know it changes nothing.")
                : tx("The server says this tool only reads data; that is not checked."),
            })
          : null,
        // How a call runs is said only for a tool in use, as the server works it out (both switches).
        a
          ? h("p", {
              class: "small muted",
              dir: "auto",
              text: [
                a.approvedBy ? tx("Approved by {0} on {1}.", a.approvedBy, fmtDate(a.approvedAt)) : tx("Approved automatically at the update of {0}.", fmtDate(a.approvedAt)),
                t.inUse ? (t.current?.confirm ? tx("Asks the visitor before each call.") : tx("Runs without asking the visitor.")) : null,
              ]
                .filter(Boolean)
                .join(" "),
            })
          : null,
        actions,
      ),
    );
  };
  const render = (r, note = null) => {
    shown = r;
    // The tools the list counts as waiting (pendingTools): new or changed, and not hidden by Allowed tools.
    const waiting = r.tools.filter((t) => (t.state === "new" || t.state === "changed") && t.allowed);
    const all =
      r.canApprove && waiting.length > 1
        ? h("button", {
            class: "btn",
            type: "button",
            text: tx("Approve all {0} waiting", waiting.length),
            onclick: safely(async () => {
              if (!(await confirmAction(tx("Approve {0} tools as they are offered now? Each asks the visitor before each call unless you untick it in its row.", waiting.length), tx("Approve all"), { danger: false }))) return;
              const rows = new Map([...body.querySelectorAll("li[data-tool]")].map((li) => [li.dataset.tool, li.querySelector('input[type="checkbox"]')]));
              await approve(waiting.map((t) => ({ name: t.name, digest: t.current.digest, confirm: rows.get(t.name)?.checked ?? true })), tx("Approved: {0} tools.", waiting.length));
            }),
          })
        : null;
    body.replaceChildren(
      ...[
        note,
        // One paragraph: what an approval does, then what the title is.
        h(
          "p",
          { class: "muted" },
          tx("The assistant uses a tool only once a person approves it, and the AI model reads the text that was approved. A tool the server adds or changes waits here until it is approved."),
          " ",
          tx("The title is what visitors see in the chat, also when they are asked to confirm."),
        ),
        r.approveBlocked === "person_only" ? h("p", { class: "notice", text: tx("Only a person signed in to the console as Owner or Admin can approve tools. With an admin key you can see them, not approve them.") }) : null,
        r.approveBlocked === "permission" ? h("p", { class: "notice", text: tx("Only an Owner or Admin can approve tools. With your role you can see them, not approve them.") }) : null,
        x.confirm ? null : h("p", { class: "small muted", text: tx("This server is set never to ask the visitor (Edit), so the setting of each tool has no effect.") }),
        all ? h("div", { class: "row" }, all) : null,
        r.tools.length ? h("ul", { class: "rd-list" }, r.tools.map((t) => item(t, r.canApprove))) : h("p", { class: "muted", text: tx("The server lists no tools. Refresh it, or check its connection.") }),
      ].filter(Boolean),
    );
  };
  render(shown);
  modal(tx("Tools of {0}", x.title), body, { wide: true });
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
