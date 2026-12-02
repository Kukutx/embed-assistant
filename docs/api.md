# HTTP API (v1)

The complete, machine-readable description is served at `GET /openapi.json`. This page explains the flow.

## Chat flow

1. `GET /v1/widgets/{widgetId}/config`: public settings (name, greeting, suggestions, theme). Cacheable.
2. `POST /v1/sessions` with `{ widgetId, anonymousId }` or `{ widgetId, userToken }` returns `{ token, expiresAt, subject }`. Send the token as `Authorization: Bearer …` below.
3. `POST /v1/conversations` returns a conversation.
4. `POST /v1/conversations/{id}/runs` with `{ content, context?, attachmentIds?, idempotencyKey? }` returns `202 { run, userMessage }`.
5. `GET /v1/runs/{runId}/events` streams Server-Sent Events until a terminal event.

```
id: 4
event: message.delta
data: {"seq":4,"runId":"run_…","type":"message.delta","ts":"…","data":{"messageId":"msg_…","text":"Hello"}}
```

| Event | Data |
|---|---|
| `run.started` | `{ modelAlias }` |
| `retrieval.completed` | `{ sources: Citation[] }` |
| `message.started` | `{ messageId }` |
| `message.delta` | `{ messageId, text }` |
| `message.completed` | `{ message }` (final text and the citations it actually uses) |
| `tool.started` | `{ callId, name, title }` |
| `tool.input_required` | `{ callId, name, title, kind: "client" \| "confirmation", input, timeoutMs }`: answer with `POST /v1/runs/{id}/tool-results` |
| `tool.completed` | `{ callId, name, isError }` |
| `handoff.requested` | `{ message, url }` |
| `message.suggestions` | `{ messageId, suggestions }` (follow-up questions) |
| `run.completed` | `{ usage }` |
| `run.failed` | `{ code, message }`: `code` is stable (`model_error`, `timeout`, `internal_error`, `executor_lost`; more may be added), `message` is safe to show and written in the answer's language |
| `run.cancelled` | `{}` |

Reconnect with `Last-Event-ID: <seq>` (or `?after=<seq>`) to continue exactly where you left off. Events are stored, so any server instance can serve the stream. Clients must ignore unknown event types and fields.

When a person on the team takes over (see [tools.md](tools.md#live-takeover-from-the-console-or-your-helpdesk)), the conversation's `mode` becomes `human`: follow `GET /v1/conversations/{id}/events` (Server-Sent Events `conversation.updated` and `message.created`, resumable with `Last-Event-ID`) and send with `POST /v1/conversations/{id}/messages`.

Other endpoints: `GET /v1/conversations`, `GET/DELETE /v1/conversations/{id}`, `GET /v1/conversations/{id}/messages`, `GET /v1/runs/{id}`, `POST /v1/runs/{id}/cancel`, `POST /v1/messages/{id}/feedback`, `POST /v1/runs/{id}/tool-results`, `POST /v1/conversations/{id}/handoff`, and for signed-in users `GET /v1/memories`, `DELETE /v1/memories/{id}` and `DELETE /v1/memories` (what the assistant remembers, see [identity.md](identity.md#long-term-memory)). `DELETE /v1/conversations/{id}` deletes permanently. Tools and handoff are described in [tools.md](tools.md).

### Images and files

When the widget enables `features.attachments`, a question can carry up to 4 attachments. The public config says what this widget accepts:

- `features.attachments: true`: images (PNG, JPEG, GIF or WebP, at most 3.75 MiB), when the assistant's model can see images.
- `features.files: true`: files (PDF, Word `.docx`, plain text, Markdown or CSV, at most 10 MiB), with any language model. The server reads a file's text once, on upload, and the model gets that text (up to about 60,000 characters per file), never the file itself. Scanned PDFs without a text layer are refused.

1. `POST /v1/conversations/{id}/attachments?name=shot.png` with the bytes as the body returns `201 { id, mediaType, name, size }`. Types are detected from the bytes and the file name, never from the declared type alone; SVG, HTML and anything else are refused.
2. Send the ids with the question: `POST /v1/conversations/{id}/runs` with `{ "content": "Why does this fail?", "attachmentIds": ["att_…"] }`.

The user message then lists `attachments`. `GET /v1/conversations/{id}/attachments/{attachmentId}` downloads one (owner only; admins use `/v1/admin/conversations/{id}/attachments/{attachmentId}`): images are served inline, files as downloads. `DELETE` removes one that was not sent. Unsent uploads are deleted after 24 hours; sent ones live as long as their conversation. Images reach the model only with the question they were sent with; later turns only mention them. The text of files stays available to later questions in the same conversation (about 80,000 characters in all, newest first), so visitors can keep asking about a document. Personal-data masking does not apply to attachments.

The widget's "+" button opens the file picker; paste and drag and drop work too. Large images are downscaled to 2048 px before uploading (fewer tokens, same legibility).

### Help center

With `features.helpCenter` on, the widget shows Home, Messages and Help tabs at the bottom, and the Help tab lets visitors browse, search and read the assistant's knowledge as articles. The same endpoints serve your own help pages (session token, as for chat):

- `GET /v1/help/collections`: the assistant's knowledge sources that hold articles this visitor may read, with `articleCount`.
- `GET /v1/help/articles?collection=&cursor=&limit=`: articles by title, in pages (`nextCursor`). With `q=`, the best matches first, each with the passage that matched; searches count in Insights.
- `GET /v1/help/articles/{id}`: one article as markdown (`content`), with its `url` when it came from a website.

Visitors only see documents they could also get as sources in an answer, so signed-in users with more access groups see more articles. In an answer, a source that has no web page of its own (an uploaded file, an article written in the console) opens in the widget's reader. From the page, `EmbedAssistant.showHelp()` opens the Help tab, `showHelp({ query })` a search and `showHelp({ articleId })` one article (a citation's or search result's `documentId`), for "?" links next to your own forms.

### Search without an answer

`POST /v1/search` with `{ "query": "reset password", "limit": 5 }` (session token, like the chat endpoints) returns `{ results: Citation[] }`: the passages the assistant would read, best first, from the knowledge this visitor may read, without calling a language model. Use it for a search box, or to suggest articles before a contact form. In the page: `await EmbedAssistant.search("reset password")`. Searches (and those that found nothing) appear in Insights. Admins can test retrieval with `GET /v1/admin/assistants/{id}/search?q=…&access=staff` or *Knowledge → Test search* in the console.

Rules:

- One active run per conversation (`409 conflict` otherwise).
- Repeating an `idempotencyKey` returns the original run instead of asking twice.
- Errors: `{ "error": { "code", "message", "requestId", "details?" } }`. `429` responses carry `Retry-After`. `POST /runs` also answers `429 busy` with `Retry-After` when the server is at capacity (answers in progress per process or per IP; not the visitor's doing, unlike `rate_limited`) and `503 model_unavailable` with `Retry-After` while the instance shuts down; past a widget's daily token budget it still answers, in the extractive mode. Anonymous `POST /v1/sessions` needs an `Origin` header in production (see `ANONYMOUS_SESSIONS_WITHOUT_ORIGIN`).
- Every response carries `x-request-id` (send your own, up to 64 characters of `[A-Za-z0-9_.-]`, to correlate with your logs). Requests may carry a W3C `traceparent`; with tracing on, the server continues that trace.

## Admin API

`Authorization: Bearer ea_admin_…` (create the first key with `seed.js --new-admin-key`, more in the console under *Settings*), or a console session token `ea_cs_…` from single sign-on, limited by the person's role ([access.md](access.md)). Resources:

| Path | |
|---|---|
| `/v1/admin/assistants`, `/widgets` (+ `/rotate-secret`, `/snippet`) | Configuration |
| `/v1/admin/assistants/{id}/sources` (`POST { sourceId }`) | Add one knowledge source to an assistant without overwriting other changes made meanwhile |
| `/v1/admin/assistants/preview` (`POST { assistantId?, draft, question, history?, access? }`) | Answer one question with unsaved changes (`draft`, fields as in `PATCH`) to an assistant, or a new one: no conversation is stored and actions, MCP tools and page tools do not run ([quality.md](quality.md#trying-a-change-before-saving)) |
| `/v1/admin/assistant-templates?locale=en\|it\|zh` | Starting points for common uses (customer support, online store, developer docs, IT helpdesk, HR, public services, education): instructions, texts, style, handoff and blocked topics to send to `POST /v1/admin/assistants` |
| `/v1/admin/assistants/{id}/versions` (+ `/{version}`, `/{version}/restore`) | Version history: every saved configuration, who saved it, the change note and which fields changed; restore saves an old configuration as a new version |
| `/v1/admin/sources` (+ `PATCH`, `/sync`, `/documents`, `/files` multipart upload) | Knowledge |
| `/v1/admin/sources/{id}/documents` (`GET ?externalId=`, `PUT`, `DELETE ?externalId=`, `/{docId}` `DELETE`) | Documents of a source. Each one carries its `externalId` (the one you pushed; otherwise its URL or title, `file:<name>` for uploads), so a CMS or script can find and remove its own documents without keeping our ids. `PUT` and file uploads only go to `manual` sources: crawled sources would drop them on the next sync |
| `/v1/admin/sources/test-api` (`POST { url, config, sourceId? }`) | Reads the first page of a JSON API with the settings of an `api` source and returns the first 3 documents it would store, without saving ([knowledge.md](knowledge.md#api-sources-json)) |
| `/v1/admin/sources/{id}/answers` (`GET`, `PUT`, `/{answerId}` `DELETE`, `/import`) | Verified answers of an `answers` source: question (first line; further lines are other wordings) and answer. `PUT` with `id` replaces one; `/import` takes up to 1000 pairs and replaces answers whose first question line matches. Citations from them carry `verified: true` |
| `/v1/admin/actions` (+ `/test`) | HTTP tools |
| `/v1/admin/playbooks` | Procedures the assistant follows ([tools.md](tools.md#playbooks)) |
| `/v1/admin/mcp-servers` (+ `/refresh`, `/test`) | Remote MCP servers as tools ([mcp.md](mcp.md)) |
| `/v1/admin/model-connections` (+ `PATCH`, `DELETE`, `/test`, `/models`) | AI models connected in the console for this tenant: a Claude key or an OpenAI-compatible server, the aliases it serves, its key (write-only) ([configuration.md](configuration.md#models-connected-in-the-console)). `/test` sends a one-line prompt; `/models` lists the server's model names |
| `/v1/admin/webhooks` (+ `/test`, `/rotate-secret`, `/deliveries`) | Webhooks |
| `/v1/admin/conversations` (+ `?handoff=waiting\|active\|resolved`, `DELETE`, `/export?days=` as NDJSON) | Transcripts and the handoff inbox |
| `/v1/admin/conversations/{id}/assign`, `/reply`, `/release` | Live takeover by a person |
| `/v1/admin/conversations/{id}/draft` | A reply drafted by AI from the conversation and the assistant's knowledge, for a person to edit and send with `/reply` (nothing is sent or stored) |
| `/v1/admin/conversations/{id}/runs` | How each answer was produced: passages given to the model, tools and their timings, tokens, model deployment, assistant version, guardrail, errors and an event timeline |
| `/v1/admin/subjects/{subjectId}` (`DELETE`) | Erase everything about one visitor (conversations and memories) |
| `/v1/admin/subjects/{subjectId}/memories` (`GET`, `DELETE`) | What assistants remember about one signed-in user ([identity.md](identity.md#long-term-memory)) |
| `/v1/admin/overview?days=&tz=` | Outcomes for the last `days` calendar days in time zone `tz` against the period before, conversations per day, and what needs a person ([quality.md](quality.md#overview)) |
| `/v1/admin/insights?days=`, `/usage`, `/models` | Analytics |
| `/v1/admin/insights/topics` (`POST` to start, `GET` to list), `/v1/admin/insights/topics/{id}` | Question topics with outcomes and suggested articles ([quality.md](quality.md#topics-and-the-weekly-digest)) |
| `/v1/admin/assistants/{id}/search?q=&access=` | Test what retrieval finds |
| `/v1/admin/keys`, `/settings` | API keys, retention, budget and the weekly digest |
| `/v1/admin/me`, `/users`, `/sso`, `/logout` | Caller and permissions, people and roles, single sign-on |
| `/v1/admin/audit-log` (`?action=&targetId=&actorId=&from=&to=&cursor=`) | Audit log of changes (read-only) |
| `/v1/admin/evals` (+ `/cases`, `/runs`), `/v1/admin/eval-runs/{id}` (+ `/cancel`) | Evaluation suites, runs and per-case results ([quality.md](quality.md)) |

### Audit log

Every successful change made through the admin API (create, update, delete, rotate, sync, upload, test calls, key creation and revocation, settings, erasure) and every conversation export is written to an append-only audit log: when, which key, the action (`widgets.update`), the target id, IP, user agent, request id, trace id, and the request body with secret values (headers, tokens, passwords, keys) redacted and long text shortened. Reads and failed requests are not recorded. There is no API to change or delete entries; they expire after `AUDIT_RETENTION_DAYS`. Subscribe a webhook to `audit.recorded` to stream entries to a SIEM.

## Platform API

For operators of a multi-tenant installation, enabled by `PLATFORM_ADMIN_TOKEN`: `/v1/platform/tenants` to create (with a first admin key), list with usage, rename, suspend, reactivate and delete tenants, and issue recovery keys. See [operations.md](operations.md#tenants).

Keys have a scope: `admin` keys (`ea_admin_…`) can use the whole admin API; `mcp` keys (`ea_mcp_…`) can only use the MCP endpoint `/mcp` ([mcp.md](mcp.md)) and get `401` here. Admin endpoints have no CORS: call them from your backend or the bundled console.

## Compatibility

`/v1` never removes or retypes fields and never changes the meaning of an existing field. New optional fields and new event types may appear at any time.
