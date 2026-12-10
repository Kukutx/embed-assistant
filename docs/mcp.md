# MCP

m-ai-a speaks the [Model Context Protocol](https://modelcontextprotocol.io) in both directions:

- **As a server** at `/mcp`: IDE agents, desktop assistants and other AI systems can search and read your knowledge base, or get grounded answers, with the same access rules as the website widget.
- **As a client**: assistants can use the tools of remote MCP servers (ticketing, CRM, booking, internal systems) alongside HTTP actions and page tools.

Both use Streamable HTTP. The current protocol revision (2026-07-28, stateless) is preferred, and the earlier revisions 2025-03-26, 2025-06-18 and 2025-11-25 are supported for older clients and servers.

## The `/mcp` server

1. Create an API key with the scope **Knowledge for AI tools (MCP)** (`mcp`; console → *Settings* → *API keys*, or `POST /v1/admin/keys` with `{ "name": "ide", "scopes": ["mcp"], "access": ["public", "staff"] }`). The key's access tags (**Knowledge the key may read**) decide what it can read, exactly like a signed-in visitor's groups.
2. Add the server to your MCP client:

```json
{
  "mcpServers": {
    "m-ai-a": {
      "type": "http",
      "url": "https://assistant.example.com/mcp",
      "headers": { "Authorization": "Bearer ga_mcp_…" }
    }
  }
}
```

| Tool | |
|---|---|
| `search_knowledge` | Hybrid search. `{ query, limit?, sourceIds? }` → passages with title, URL and `documentId` (also as `structuredContent`). |
| `ask` | A grounded answer with numbered citations from one of your assistants (same instructions, sources and model). `{ question, assistantId? }` |
| `get_document` | Full text of a document. `{ documentId }` |
| `list_sources` | Knowledge sources the key can read. |

Protocol behaviour:

- `POST` only (`GET`/`DELETE` → `405`). JSON responses, no sessions are created.
- 2026-07-28 requests carry `_meta["io.modelcontextprotocol/protocolVersion"]` and must send matching `MCP-Protocol-Version`, `Mcp-Method` and (for `tools/call`) `Mcp-Name` headers; mismatches get `400` with error `-32020`, unknown versions `-32022` with the supported list, unknown methods `404`/`-32601`. Results include `resultType`, and `tools/list` includes `ttlMs`/`cacheScope`.
- Older clients call `initialize` first; the server answers with the newest older revision it shares with the client.
- Requests with an `Origin` header other than this server's own origin are rejected (`403`), which protects against DNS rebinding from browsers.
- Limits: 120 tool calls per minute and 500 `ask` calls per day per key, each over the last minute or 24 hours as they slide (see [rates slide](configuration.md#limits)). Calls are counted in `/metrics` as `ga_mcp_tool_calls_total`.

Authentication uses the API key as a bearer token. OAuth 2.1 with protected-resource metadata is not implemented yet; clients that only support OAuth can't connect.

## Remote MCP servers as tools

Console → *MCP servers* → *Connect MCP server*, or `POST /v1/admin/mcp-servers`:

```json
{
  "name": "helpdesk",
  "title": "Helpdesk",
  "url": "https://mcp.helpdesk.example/mcp",
  "headers": { "Authorization": "Bearer …" },
  "allowedTools": ["create_ticket", "get_ticket"],
  "confirm": true,
  "requireUser": true
}
```

Then tick the server in the assistant's settings (`mcpServerIds`), and have a person approve its tools (below): until then the assistant uses none of them.

- The tool list is fetched when you connect, refreshed every 6 hours in the background, and on demand (*Refresh*, `POST /v1/admin/mcp-servers/{id}/refresh`). Connection errors are shown on the server.
- The model sees each approved tool as `<name>__<tool>` (for example `helpdesk__create_ticket`), with the description and JSON Schema that were approved. Before the call, arguments are checked against that schema as far as this server can read it: a schema using a feature it cannot check (an external `$ref`, `if`/`then`, `not`, …) is not checked at all, and the tool is marked (`warnings: schema_unchecked`, shown in the console). Properties the schema does not list pass unless it sets `additionalProperties: false`.
- `confirm` (default on) asks the visitor before calls; each approved tool has its own setting too, and a call asks when both do. The server's `readOnlyHint` is not trusted: a tool runs without asking only when a person approved it that way.
- `allowedTools` limits which tools are exposed (empty: every tool the server lists, once approved); `requireUser` hides the server from anonymous visitors.
- Headers are encrypted at rest and never returned, and sent only to the origin of the server's `url`: changing it to another origin needs them again (`400`, `details[].reason: secret_origin_changed`, 1.0.45). Requests use the SSRF-safe client (private addresses need `OUTBOUND_ALLOW_PRIVATE_NETWORKS=true`).
- Results are passed to the model as text (structured content as JSON, max 16 KB). Tools that ask for more input mid-call (elicitation, sampling) return an error to the model, because there is nobody on the server side of that loop.
- `POST /v1/admin/mcp-servers/{id}/test` calls a tool with sample arguments, approved or not.

### Approving tools

A remote server decides what its tools are called and what their descriptions say, and those texts reach the model, so a server could change what the assistant does without anyone noticing. A tool is therefore offered to the model only once a person approves it, and stays as approved:

- **New tools stay off.** At connect and at every refresh, a tool the server lists for the first time is `new`: the model does not see it until a person approves it.
- **Changed tools are off until approved again.** When a refresh brings another definition of an approved tool (title, description, input schema or annotations), the tool is `changed` and is not offered until a person approves it as listed now, with its own `confirm` again. A tool the server no longer lists is not offered (`removed`). So the model only ever sees a definition a person approved, and only while the server still offers that one.
- **What a person reviews is what the model reads.** A refresh removes the characters that are drawn as nothing from names, titles, descriptions and schemas, because they can carry text that nobody reviewing the tool sees: format characters (Unicode category Cf: zero-width characters, direction marks, the tag block U+E0000–E007F…) and, since 1.0.46, the other default-ignorable code points of the Unicode standard (variation selectors U+FE00–FE0F and U+E0100–E01EF, the combining grapheme joiner, Hangul fillers…). Line and paragraph separators (U+2028, U+2029), which the console can draw as nothing while the model reads a line break, become plain line feeds. Accents and other marks that show are kept; an emoji loses its presentation selector (U+FE0F), so it may show as a plain symbol. A refresh also keeps only the first of tools listed with one name. Such a tool is marked: `warnings` holds `hidden_characters` or `duplicate_name`. A list cached by an older version, or by a server still on one during an upgrade, is cleaned the same way before anyone sees or approves it, and so is each approval before the model reads it.
- **Exact names.** An approval names each tool; it never covers another one, one the server adds later included (`lookup` does not cover `lookup_all`). An empty `allowedTools` means "every tool the server lists, once approved", not an approval.
- **A person approves, an API key reads.** Only a person signed in to the console with the `config:write` permission (Owner, Admin) approves. An admin key (`ga_admin_…`) gets `403` with `reason: person_only`; it can read the state. Each approval is in the audit log (`mcp-servers.approve`, with every tool named, its digest and `confirm`), and `approvedBy` keeps the person's e-mail address (their user id when they have none).
- **The read-only hint is checked by a person, once per tool.** Each approved tool has its own `confirm` (default on). For a tool the server marks `readOnlyHint`, a person who has checked that it only reads approves it with `confirm: false`; until then it asks the visitor like any other.
- **Another address waits again.** Changing the server's `url` clears its approvals and its tool list: the tools are listed again from the new address and wait for a person, and a refresh of the old address that ends after the change writes nothing. Other changes (title, headers, allowed tools) keep them.

`GET /v1/admin/mcp-servers/{id}/tools` lists each tool as listed now (`current`, with its `warnings`) and as approved (`approved`), with `state` (`approved`, `new`, `changed`, `removed`), `changes` (which fields differ), `allowed` and `inUse` (offered to the model now), and for the caller `canApprove` and `maxPerApproval` (200: approve more in several requests). `GET /v1/admin/mcp-servers` gives each listed tool its `approval`, `digest` and `warnings`, a tool in use whether a call asks the visitor (`confirm`), and each server `pendingTools` (allowed tools waiting for a person). To approve, send the digests as shown:

```http
POST /v1/admin/mcp-servers/{id}/approve
{ "tools": [ { "name": "get_ticket", "digest": "sha256:…", "confirm": false }, { "name": "create_ticket", "digest": "sha256:…" } ] }
```

A tool that is no longer listed, or whose digest differs from the one sent (it changed after it was shown), makes the whole request fail with `409`, `reason: changed` and `tools` (their names); nothing is approved. Approving an approved tool again changes its `confirm`. In the console: *MCP servers* → *Tools*, where each tool's heading is the text visitors see in the chat, on every call and when asked to confirm one: its `title`, or without one (or with spaces only) the name the chat makes of it (`<server title>: <tool name>`, with `_` and `-` as spaces).

**Tools cached or approved before 1.0.46.** At the upgrade, the stored tool lists and approvals lose the characters a refresh now removes as well (variation selectors among them), and their line and paragraph separators become line feeds; a cached tool that had some is marked `hidden_characters`. Approved tools stay approved, with the digest of the texts kept: what is left is what the person saw.

**Servers connected before 1.0.45.** At the upgrade, the cached tool lists were cleaned as a refresh does (invisible characters removed, the first tool of a name kept, the one offered until then), and the tools each server offered (listed at its last refresh and allowed by `allowedTools`) were recorded as approved as they were, asking the visitor as before (tools the server marked read-only run without asking), so nothing changed. They show `approvedBy: null` and `digest: null` and are compared by title, description, input schema and read-only hint until they are approved again. Review them under *Tools*, above all those that run without asking. Going back to an earlier version and up again: tools servers added and servers connected meanwhile come back off, and a server whose address was changed meanwhile keeps the approvals made for its old address (review its tools).

### Tool digests

`digest` identifies a tool's definition, so that a person approves exactly what they saw and another system (an export, a plugin catalogue) can check a tool against it:

1. Take the tool as stored: `name` (at most 128 UTF-16 code units), `title` (at most 100, or `null`), `description` (at most 2000), `inputSchema` (an object schema; `{ "type": "object", "properties": {} }` when the server sends none) and `annotations`, which keeps only `title` (at most 100), `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` (`{}` when none). Texts are cut at these lengths without splitting a surrogate pair, then invisible characters (Unicode category Cf and, since 1.0.46, the other `Default_Ignorable_Code_Point` characters) are removed from every string and object key, and (since 1.0.46) U+2028 and U+2029 become line feeds (U+000A).
2. Write `{ "annotations", "description", "inputSchema", "name", "title" }` as JSON with the keys of every object sorted and no whitespace (RFC 8785, JSON Canonicalization Scheme).
3. `digest` is `sha256:` followed by the lowercase hex SHA-256 of that text in UTF-8.

For example `{"annotations":{"readOnlyHint":true},"description":"Find a case.","inputSchema":{"properties":{"id":{"type":"string"}},"type":"object"},"name":"lookup","title":null}` has the digest `sha256:58a95541d9ed106637b9462ce935a557ba4ccec9a4990605638425179ec7b536`.
