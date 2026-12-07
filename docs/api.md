# HTTP API (v1)

The complete, machine-readable description is served at `GET /openapi.json`. This page explains the flow.

## Chat flow

1. `GET /v1/widgets/{widgetId}/config`: public settings (name, greeting, suggestions, theme, and `access`: `everyone` or `signed-in`). Cacheable.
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
| `message.completed` | `{ message }` (final text and the citations it actually uses; `message.mode` is `quotes_budget` or `quotes_fallback` when the answer only quotes the sources because the daily token budget is used up or no language model could answer; also on the "nothing found" answer of that mode, which has no citations) |
| `tool.started` | `{ callId, name, title }` |
| `tool.input_required` | `{ callId, name, title, kind: "client" \| "confirmation", input, timeoutMs }`: answer with `POST /v1/runs/{id}/tool-results` |
| `tool.completed` | `{ callId, name, isError }` |
| `handoff.requested` | `{ message, url }` |
| `message.suggestions` | `{ messageId, suggestions }` (follow-up questions) |
| `run.completed` | `{ usage }` |
| `run.failed` | `{ code, message }`: `code` is stable (`model_error`, `timeout`, `internal_error`, `executor_lost`; more may be added), `message` is safe to show and written in the answer's language |
| `run.cancelled` | `{}` |

Reconnect with `Last-Event-ID: <seq>` (or `?after=<seq>`) to continue exactly where you left off. Events are stored, so any server instance can serve the stream. Clients must ignore unknown event types and fields.

After a reload, `GET /v1/conversations/{id}` names the answer being written as `activeRunId` (null when none), and in `GET /v1/conversations/{id}/messages` an answer still being written has `status: "streaming"` and its `runId`: follow `GET /v1/runs/{runId}/events` again (from the start, or after the last event seen). Stored answers keep their `mode` (1.0.42).

When a person on the team takes over (see [tools.md](tools.md#live-takeover-from-the-console-or-your-helpdesk)), the conversation's `mode` becomes `human`: follow `GET /v1/conversations/{id}/events` (Server-Sent Events `conversation.updated` and `message.created`, resumable with `Last-Event-ID`) and send with `POST /v1/conversations/{id}/messages`.

Other endpoints: `POST /v1/conversations/{id}/privacy-ack` ([privacy acknowledgement](#privacy-acknowledgement)), `GET /v1/conversations`, `GET/DELETE /v1/conversations/{id}`, `GET /v1/conversations/{id}/messages`, `GET /v1/runs/{id}`, `POST /v1/runs/{id}/cancel`, `POST /v1/messages/{id}/feedback`, `POST /v1/runs/{id}/tool-results`, `POST /v1/conversations/{id}/handoff`, and for signed-in users `GET /v1/memories`, `DELETE /v1/memories/{id}` and `DELETE /v1/memories` (what the assistant remembers, see [identity.md](identity.md#long-term-memory)). `DELETE /v1/conversations/{id}` deletes permanently. Tools and handoff are described in [tools.md](tools.md).

### Privacy acknowledgement

A widget can ask visitors to acknowledge its privacy notice before their first question (`theme.privacyAck`, off by default; it needs `theme.privacyUrl`). It is an acknowledgement that the notice was read, not a consent. The exchange works for any client, the widget or a text-only one (a messaging channel, a phone menu):

1. `POST /v1/conversations/{id}/runs` on a conversation without the acknowledgement answers `428 privacy_ack_required` (also when a person handles it: before the `409` with `human_mode`), and so do `POST /v1/conversations/{id}/handoff` and `POST /v1/conversations/{id}/messages` (in either mode), and nothing of a refused request is stored. Uploads and searches (`POST /v1/search`, and `GET /v1/help/articles?q=`, the help center's) are not refused: an upload waits for a question, which is refused; a search is handled as without the acknowledgement: its text is kept for Insights (masked when the assistant masks personal data) and, when they are configured, sent to the embeddings provider and the reranker ([privacy](privacy.md#where-data-goes)). Nor is creating a conversation: a `title` given there (API clients only; the widget sends none) is stored as sent. `details` holds what to show, in the session's language (`locale` of `POST /v1/sessions`, else the widget's default language):
   ```json
   { "version": "Qm3…", "text": "I have read the privacy notice", "markdown": "I have read the [privacy notice](https://example.org/privacy)",
     "links": [{ "label": "privacy notice", "url": "https://example.org/privacy" }], "url": "https://example.org/privacy", "reaskDays": null }
   ```
   A text-only client sends `text` followed by each link's `url` (or `markdown` where links render) and waits for the visitor's reply.
2. `POST /v1/conversations/{id}/privacy-ack` with `{ "version": "Qm3…" }` records the acknowledgement on the conversation with the server's time of the call (`privacyAcknowledgedAt` in `GET /v1/conversations/{id}` and in the admin conversation list; a time sent by the client is never used: a client that keeps an earlier acknowledgement sends it when a conversation starts, so the time is when the conversation started with it) and answers `{ required: true, version, acknowledgedAt }`. A `version` that is no longer current answers `428` again with the current text. Acknowledging the same version again keeps the first time. A widget that asks for nothing answers `{ required: false, version: null, acknowledgedAt: null }` and records nothing.
3. Ask the question again.

The public config carries `privacyAck: { version, url, texts, reaskDays }` (or `null`), so a client can show the text before the first question and acknowledge right after creating the conversation, as the widget does. `version` changes when the notice address or any text, in any language, changes, so every visitor is asked again: keep the version acknowledged (and when, for `reaskDays`) with the visitor's other data, and ask again for a new one. `reaskDays` asks again after that many days (`null`: only on a change); the server then refuses a conversation whose acknowledgement is older.

`theme.privacyAck` in the admin API: `{ enabled, texts, reaskDays }`. `texts` holds one text per language code, as `handoff.messages`: the language alone, lowercase (`it`, `en`, `pt`…; `pt-BR` is a `400`), at most 30, each up to 500 characters. A visitor reads the text of their locale's language (`pt-BR` and `pt-PT` read `pt`). In a text, `[words]` link the privacy notice, `[words](https://…)` another page (terms of use, a second notice); a text without brackets is a link as a whole. An address may hold parentheses in pairs (`https://example.org/privacy_(it)`). A link to anything but an `http(s)` address with a host name (`[words](mailto:…)`, `[words](javascript:…)`, an address with a space) is a `400` (`details[].reason: web_url`, as for a `privacyUrl` that is not one); so is, while the acknowledgement is on, a `privacyUrl` with parentheses that do not pair (`reason: url_parentheses`). A language without a text gets the built-in one in that language (the widget's languages: `it`, `en`, `zh`, `es`, `fr`, `de`, `ja`, `pt`), else the text of the widget's default language. `enabled: true` without `privacyUrl` is a `400` on `privacyUrl` (`reason: privacy_url_needed`).

### Widget icon

The widget's button and header show a built-in icon (`theme.icon`: `chat`, `help`, `support` or `sparkle`), an image at an `https://` address (`theme.iconUrl`) or, since 1.0.42, the organization's logo from the [console look](#console-look): save `theme.icon: "brand"` through the admin API. The public config never carries `brand`: it sends `icon: "chat"` and the logo's absolute address (from `PUBLIC_BASE_URL`) as `theme.iconUrl`, so widgets of any version show it. Without a logo, `iconUrl` is `null` and the chat bubble shows.

`GET /v1/widgets/{widgetId}/logo` (no authentication) serves that logo: its own `Content-Type` (PNG, JPEG or WebP), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: cross-origin`, `Cache-Control: public, max-age=300` and an `ETag` (`If-None-Match` gets `304`). The `?v=` in the address changes with the image, so caches never show an old one. It answers `404` when the widget does not exist, does not show the logo or the organization has none, and `403 origin_not_allowed` to a page whose origin the widget does not allow, like the config. It serves nothing else.

### Images and files

When the widget enables `features.attachments`, a question can carry up to 4 attachments. The public config says what this widget accepts:

- `features.attachments: true`: images (PNG, JPEG, GIF or WebP, at most 3.75 MiB), when the assistant's model can see images.
- `features.files: true`: files (PDF, Word `.docx`, plain text, Markdown or CSV, at most 10 MiB), with any language model. The server reads a file's text once, on upload, and the model gets that text (up to about 60,000 characters per file), never the file itself. Scanned PDFs without a text layer are refused.

1. `POST /v1/conversations/{id}/attachments?name=shot.png` with the bytes as the body returns `201 { id, mediaType, name, size }`. Types are detected from the bytes and the file name, never from the declared type alone; SVG, HTML and anything else are refused.
2. Send the ids with the question: `POST /v1/conversations/{id}/runs` with `{ "content": "Why does this fail?", "attachmentIds": ["att_…"] }`.

The user message then lists `attachments`. `GET /v1/conversations/{id}/attachments/{attachmentId}` downloads one (owner only; admins use `/v1/admin/conversations/{id}/attachments/{attachmentId}`): images are served inline, files as downloads. `DELETE` removes one that was not sent. Unsent uploads are deleted after 24 hours; sent ones live as long as their conversation. Images reach the model only with the question they were sent with; later turns only mention them. The text of files stays available to later questions in the same conversation (about 80,000 characters in all, newest first), so visitors can keep asking about a document. With personal-data masking on, a file's text is masked before it is stored or sent to the model (images are not changed).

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

- One answer in progress per conversation (`409 conflict`, `details.reason: run_active`). Once `message.completed` arrived the next question is accepted, while the run may still send `message.suggestions`. Other reasons: `human_mode` (a person handles the conversation: use `/messages`), `assistant_mode`, `not_waiting`, `already_answered`.
- Repeating an `idempotencyKey` returns the original run instead of asking twice.
- Errors: `{ "error": { "code", "message", "requestId", "details?" } }`. `429` responses carry `Retry-After`. `POST /runs` also answers `429 busy` with `Retry-After` when the server is at capacity (answers in progress per process or per IP; not the visitor's doing, unlike `rate_limited`) and `503 model_unavailable` with `Retry-After` while the instance shuts down; past a widget's daily token budget it still answers, in the extractive mode. Anonymous `POST /v1/sessions` needs an `Origin` header in production (see `ANONYMOUS_SESSIONS_WITHOUT_ORIGIN`).
- `428 privacy_ack_required`: the widget asks for an acknowledgement of its privacy notice first; `details` has the text and links to show ([above](#privacy-acknowledgement)).
- `403 sign_in_required`: the widget is for signed-in users only (`access: "signed-in"` in its config). `POST /v1/sessions` answers it without a `userToken`, and every chat endpoint answers it to an anonymous session; start the session with a user token ([identity.md](identity.md#who-can-use-the-assistant-access-mode)). An open event stream ends when the widget stops accepting the visitor; reconnecting gets the reason.
- A refused `userToken` says why in `details.reason`: `token_expired`, `token_invalid`, `token_lifetime`, or `secret_unreadable` (the widget's identity secret was saved under another `SECRET_KEY`: an administrator rotates it) (`401 unauthorized`; `403 sign_in_required` on a widget for signed-in users only).
- Uploads: `400 file_empty`, `400 file_type` (not a supported type), `400 file_unreadable` (damaged, or a PDF or Word file without text), `400 files_unavailable` (attachments are off, or the model cannot read this kind), `413 file_too_large` with `details.limit` in bytes, `507 storage_full` with `Retry-After` (the site's storage is full; not the visitor's doing).
- Text with NUL characters or unpaired surrogates is refused anywhere (body, query, path) with `400` and `details[].reason: text_unstorable`.
- Every public response carries `Vary: Origin`, and CORS headers for the request's `Origin` (errors and downloads too).
- Every response carries `x-request-id` (send your own, up to 64 characters of `[A-Za-z0-9_.-]`, to correlate with your logs). Requests may carry a W3C `traceparent`; with tracing on, the server continues that trace.

## Admin API

`Authorization: Bearer ea_admin_…` (create the first key with `seed.js --new-admin-key`, more in the console under *Settings*), or a console session token `ea_cs_…` from single sign-on or a password sign-in, limited by the person's role ([access.md](access.md); [console accounts](#console-accounts) below). Resources:

| Path | |
|---|---|
| `/v1/admin/assistants`, `/widgets` (+ `/rotate-secret`, `/snippet`) | Configuration |
| `/v1/admin/assistants/{id}/sources` (`POST { sourceId }`) | Add one knowledge source to an assistant without overwriting other changes made meanwhile |
| `/v1/admin/assistants/preview` (`POST { assistantId?, draft, question, history?, access? }`) | Answer one question with unsaved changes (`draft`, fields as in `PATCH`) to an assistant, or a new one: no conversation is stored and actions, MCP tools and page tools do not run ([quality.md](quality.md#trying-a-change-before-saving)) |
| `/v1/admin/assistant-templates?locale=en\|it\|zh` | Starting points for common uses (customer support, online store, developer docs, IT helpdesk, HR, public services, education): instructions, texts, style, handoff and blocked topics to send to `POST /v1/admin/assistants`. Built-in and template handoff and refusal texts are stored in English whatever `locale` showed them; each visitor gets them in their language |
| `/v1/admin/assistants/{id}/versions` (+ `/{version}`, `/{version}/restore`) | Version history: every saved configuration, who saved it, the change note and which fields changed; restore saves an old configuration as a new version. Deleting a source, action, MCP server or playbook saves a new version of each assistant that used it (who deleted it, and a note) |
| `/v1/admin/sources` (+ `PATCH`, `/sync`, `/documents`, `/files` multipart upload) | Knowledge |
| `/v1/admin/sources/{id}/documents` (`GET ?externalId=`, `PUT`, `DELETE ?externalId=`, `/{docId}` `DELETE`) | Documents of a source. Each one carries its `externalId` (the one you pushed; otherwise its URL or title, `file:<name>` for uploads), so a CMS or script can find and remove its own documents without keeping our ids. `PUT` and file uploads only go to `manual` sources: crawled sources would drop them on the next sync |
| `/v1/admin/sources/test-api` (`POST { url, config, sourceId? }`) | Reads the first page of a JSON API with the settings of an `api` source and returns the first 3 documents it would store, without saving ([knowledge.md](knowledge.md#api-sources-json)) |
| `/v1/admin/sources/{id}/answers` (`GET`, `PUT`, `/{answerId}` `DELETE`, `/import`) | Verified answers of an `answers` source: question (first line; further lines are other wordings) and answer. `PUT` with `id` replaces one; `/import` takes up to 1000 pairs and replaces answers whose first question line matches. Citations from them carry `verified: true` |
| `/v1/admin/actions` (+ `/test`) | HTTP tools |
| `/v1/admin/playbooks` | Procedures the assistant follows ([tools.md](tools.md#playbooks)) |
| `/v1/admin/mcp-servers` (+ `/refresh`, `/test`) | Remote MCP servers as tools ([mcp.md](mcp.md)) |
| `/v1/admin/model-orders` (+ `PUT`/`DELETE /{alias}`) | Which model answers each alias first, for this tenant: `{ order, unused }` (deployment ids to try first; server deployments left out). Others follow in their usual order, the quotes-only mode stays last, unknown ids are ignored; leaving an alias without a model that can answer now (one with its key, at an address this server may call) is a `400` with `reason: "no_model_left"`, an unknown alias a `404`. `GET /v1/admin/models` shows the result: each alias's `deployments` in order, with `location` (`network` or `external`) and `trustedPrivate: true` for an outside model trusted with private data, plus `unused` and `ordered: true` when an order is saved, `dropped` (models `private` does not use: outside and not trusted), `problems` (`{ code, deployment?, fix? }` with `private_model_dropped`, `private_alias_missing`: no model can answer `private`, so quotes only, `private_outside_only`: no model on your network is left to answer `private`, `private_outside_first`: a saved order puts a trusted outside model first, `model_unreachable`: a console connection whose address this server refuses, which never answers (`fix`: `outbound` while `OUTBOUND_ALLOW_PRIVATE_NETWORKS` is off, `address` for one never called, such as a cloud metadata service), `alias_missing`: another alias none of whose models this server can call, so it answers with `standard`, or `model_order_ignored`: a saved order that leaves no model able to answer, so the usual order answers) and `search` (`{ embeddings, reranker }`, each `null` or `{ id, model, location, trustedPrivate?, used }`; `used: false` on `private` when that model is outside your network and not trusted, or trusted while a model on your network answers first), and `firstModelKey`: a short key of the model that answers the alias first (its connection or deployment, provider, address and model; not its API key), which quality-test runs record, or `null` when nothing answers ([configuration.md](configuration.md#models-connected-in-the-console)) |
| `/v1/admin/model-connections` (+ `PATCH`, `DELETE`, `/test`, `/models`, `/location`, `/output-markings`) | AI models connected in the console for this tenant: a Claude key or an OpenAI-compatible server, the aliases it serves, its key (write-only) and, optionally, its prices per million tokens for cost estimates, the last day it may be used (`availableUntil`, with `availability` and `daysLeft`, counted in the time zone `?tz=` names, such as the viewer's `Europe/Rome`; UTC without one) and how its answers are marked as AI-generated (`outputMarking`: one of the ids `GET /output-markings` lists, or `null` for not stated) ([configuration.md](configuration.md#models-connected-in-the-console)). Each has `location` (`network` or `external`, from its address; Claude, and every connection while `OUTBOUND_ALLOW_PRIVATE_NETWORKS` is off, are `external`) and `trustedPrivate` (default `false`): a connection outside your network may serve `private` only with `trustedPrivate: true`, otherwise `400` with `reason: "private_external"` (on `PATCH`, when it sets `provider`, `baseUrl`, `aliases` or `trustedPrivate`). `/test` sends a one-line prompt; `/models` lists the server's model names; `GET /location?provider=&baseUrl=` answers `{ location }` for details not saved yet, by the same rule |
| `/v1/admin/widgets/{id}/readiness`, `/v1/admin/readiness?assistantId=` | What a widget still needs before visitors use it: each item has a stable `id`, `severity` (`blocking` or `advice`), `state` (`ok`, `todo`, `confirmed`), a `reason` code with `params`, `fix` (the console page and item where it is fixed) and `confirmation` (who confirmed it, when, the note; `outdated: true` when what it covered has changed since, and the item is `todo` again); `ready` is true when no blocking item is open. `?tz=`: the viewer's time zone, for the days to a model's end date (UTC without one). Advice only: nothing stops a widget that is not ready ([operations.md](operations.md#readiness-check)) |
| `/v1/admin/widgets/{id}/readiness/confirm` (`POST { check, note?, fingerprint, revision }`), `/withdraw` (`POST { check, revision }`) | Items a person decides (the data-protection officer's review, minors) or accepts as intended (quotes only, a custom AI notice, safeguards that differ from the template): records who and when, for what the item covers now (when that changes, the item is open again). `fingerprint` is the item's `fingerprint` from the readiness list the person read: when the item has changed since (another text saved meanwhile), nothing is recorded and the answer is 409 `changed` with `state`; read the item again. `revision` is the item's `revision` from the same list: once a confirmation or a withdrawal was recorded since (also one confirmed and withdrawn again), confirm and withdraw record nothing. A confirmation is checked first for an item that is no longer open: someone else's confirmation stored after the item was read is kept and answers 409 `not_open` when it covers the same; a stale `revision` on an item still open answers 409 `changed`. A stale withdrawal answers 409 `changed`, so it never removes a confirmation given after the one shown; withdrawing an item that is not confirmed answers 404. Only an open item can be confirmed: otherwise 409 `not_open` with `state` (`ok`, `confirmed` or `not_applicable`). A computed item gives 400 `not_confirmable`, an unknown one `unknown_check`; audit actions `readiness.confirm` and `readiness.withdraw`. The note is stored in the audit event (`changes`) and goes out with the `audit.recorded` webhook event, like the body of every admin change |
| `/v1/admin/webhooks` (+ `/test`, `/rotate-secret`, `/deliveries`) | Webhooks |
| `/v1/admin/conversations` (+ `?handoff=waiting\|active\|resolved`, `DELETE`, `/export?days=` as NDJSON) | Transcripts and the handoff inbox. Each conversation has `privacyAcknowledgedAt` (when the visitor acknowledged the widget's privacy notice, or `null`), `handoffRequestedAt`, `handoffReleasedAt` (last hand-back without closing) and `waitingSince` (null when nobody is waiting); `?handoff=waiting&sort=waiting_oldest` lists the longest waiting first (`sort` is `recent` by default; `waiting_oldest` with another filter is a 400 with `reason: "sort_needs_waiting"`). In the export, each message has `author`: `{ type: "human", name }` for a person's reply, else `null` |
| `/v1/admin/conversations/{id}/assign`, `/reply`, `/release` | Live takeover by a person |
| `/v1/admin/conversations/{id}/draft` | A reply drafted by AI from the conversation and the assistant's knowledge, for a person to edit and send with `/reply` (nothing is sent or stored); `toFill` lists its parts in square brackets still to fill in. When the team wrote last: 409 `no_new_visitor_message`, unless `?followUp=true` |
| `/v1/admin/conversations/{id}/runs` | How each answer was produced: passages given to the model, tools and their timings, tokens, model deployment, assistant version, guardrail, errors and an event timeline |
| `/v1/admin/subjects/{subjectId}` (`DELETE`) | Erase everything about one visitor (conversations and memories) |
| `/v1/admin/subjects/{subjectId}/memories` (`GET`, `DELETE`) | What assistants remember about one signed-in user ([identity.md](identity.md#long-term-memory)) |
| `/v1/admin/overview?days=&tz=` | Outcomes for the last `days` calendar days in time zone `tz` (an IANA name such as `Europe/Rome`, or `UTC`; a UTC offset such as `+02:00` is refused with 400) against the period before, conversations per day, and what needs a person ([quality.md](quality.md#overview)) |
| `/v1/admin/capacity?days=&tz=` | Health and forecast for the same periods: answers, failures, tokens, who answered (cloud, local, quotes-only; per deployment) and how often a model failed over, time to the first words, each widget's daily token budget with a projection, storage, an estimated cost when connected models have prices, and alerts as stable codes with parameters ([operations.md](operations.md#capacity-and-forecast)) |
| `/v1/admin/insights?days=`, `/usage`, `/models` | Analytics. Without `conversations:read` (the `viewer` role), the lists that quote visitors are empty and `quotesWithheld` is `true` |
| `/v1/admin/insights/topics` (`POST` to start, `GET` to list), `/v1/admin/insights/topics/{id}` | Question topics with outcomes and suggested articles; `private: true` on topics with questions asked under `private` ([quality.md](quality.md#topics-and-the-weekly-digest)) |
| `/v1/admin/assistants/{id}/search?q=&access=` | Test what retrieval finds |
| `/v1/admin/keys` (+ `PATCH /{id}` `{ name }` to rename), `/settings` | API keys, retention, budget, the weekly digest, the console look (`brand`, [below](#console-look)) and whether the organization allows passwords (`localPasswords`, [below](#console-accounts)); `serverDefaults` (read-only) shows the server's own retention and budget. Only owners change `retentionDays` and `localPasswords` |
| `/v1/admin/me`, `/users`, `/sso`, `/logout` | Caller, permissions and the console look of its organization, people and roles, single sign-on. People carry `password`, `sso`, `secondFactors`, `secondFactorDueAt` and `signInHeld` (1.0.44) |
| `/v1/admin/audit-log` (`?action=&targetId=&actorId=&from=&to=&cursor=`) | Audit log of changes (read-only) |
| `/v1/admin/evals` (+ `/cases`, `/runs`), `/v1/admin/eval-runs/{id}` (+ `/cancel`) | Evaluation suites, runs and per-case results ([quality.md](quality.md)) |

### Audit log

Every successful change made through the admin API (create, update, delete, rotate, sync, upload, test calls, key creation and revocation, settings, erasure) and every conversation export is written to an append-only audit log: when, which key, the action (`widgets.update`), the target id, IP, user agent, request id, trace id, and the request body with secret values (headers, tokens, passwords, keys) redacted and long text shortened. Reads and failed requests are not recorded. There is no API to change or delete entries; they expire after `AUDIT_RETENTION_DAYS`. Subscribe a webhook to `audit.recorded` to stream entries to a SIEM.

### Console look

`brand` in `/v1/admin/settings` makes the console look like the organization's own tool: `name` and `subtitle` (one line, up to 60 characters), `logo` (a PNG, JPEG or WebP `data:` URL, up to 200 KB decoded; the server checks the bytes, SVG is refused), `accentColor` (`#rrggbb`) and `supportContact` (up to 120 characters; a link must be `https://` or an e-mail address). `null` means the product default. `PATCH /v1/admin/settings { "brand": { … } }` changes only the fields sent; it needs `security:manage` and is audited as `settings.update`. Every signed-in role reads it in `/v1/admin/me`.

Widgets can show the logo on their button and header ([widget icon](#widget-icon)).

`GET /auth/brand` (no authentication) returns the same five fields and `logoUrl` for the sign-in page: the organization's own when the installation has exactly one active tenant (suspended ones do not count), otherwise all `null`. Nothing else is returned. It is cacheable for a minute and answers `If-None-Match` (weak or strong form) with `304`. `logoUrl` (1.0.42) points to `GET /auth/brand/logo`, which serves the image like the [widget logo](#widget-icon) (`404` without one); prefer it to the inline `logo`, which may be dropped from this response in a later release.

### Console accounts

People sign in with a password of the console's own where their organization allows it ([access.md](access.md)). The public sign-in endpoints take JSON only (`415`, `reason: json_required`) and refuse another site's `Origin` (`403`, `reason: origin`). Full schemas are in the OpenAPI document.

| Endpoint | |
|---|---|
| `GET /auth/methods` | `{ sso: { enabled, tenantRequired }, password: { enabled, forgotPassword } }`: what the sign-in page offers |
| `POST /auth/password` `{ email, password, tenant? }` | Answers a step: `next: done` with a session (as `POST /auth/session`), `next: second-factor` with `pending` and `methods` (`totp`, `passkey`, `recovery`), or `next: setup` with `pending`, `postponable` and `dueAt`. Every failure is `401 sign_in_failed`; `409 tenant_required` when the password is right in several organizations; `503 busy` when password checks queue up |
| `POST /auth/forgot-password` `{ email, tenant? }` | Always `202`; the link is e-mailed afterwards to accounts that qualify |
| `POST /auth/password-link/check` `{ token }`, `POST /auth/password-link` `{ token, password }` | What a set-password link is for (`email`, `organisation`, `purpose`, `expiresAt`); then set the password and go on as `POST /auth/password`. `410 link_invalid`, `400 password_rule` with `rule` (`too_short`, `too_long`, `contains_email`, `contains_org`, `common`), `409 passwords_off` |
| `POST /auth/second-factor` `{ pending, code }` | A 6-digit code or a recovery code. `401 code_wrong`, `410 pending_expired`, `429 held` with `Retry-After` |
| `POST /auth/passkey/options`, `POST /auth/passkey` `{ pending, response }` | Sign in with a passkey: options for `navigator.credentials.get`, then its answer. `409 no_passkey`; answers count like codes |
| `POST /auth/setup/totp`, `/auth/setup/totp/confirm` `{ pending, code }`, `/auth/setup/passkey/options`, `/auth/setup/passkey` `{ pending, response, name }`, `/auth/setup/postpone` | Set up a second factor during sign-in; confirming answers `next: done` with `recoveryCodes` (shown once). `403 not_postponable` |
| `GET /v1/admin/me/security` | How the signed-in person signs in: password, factors, passkeys, recovery codes left, sessions |
| `PUT /v1/admin/me/password` `{ current, password }` | Change the password; ends the person's other sessions |
| `POST /v1/admin/me/totp`, `/me/totp/confirm`, `DELETE /me/totp` | Add, replace or remove the authenticator app |
| `POST /v1/admin/me/recovery-codes` | A new set of recovery codes (`409 second_factor_missing` without a factor) |
| `POST /v1/admin/me/passkeys/options`, `/me/passkeys`, `PATCH`/`DELETE /me/passkeys/{id}` | Add, rename or remove a passkey (`409 passkey_exists`, `passkey_invalid`, `no_session`) |
| `DELETE /v1/admin/me/sessions` | Sign out the person's other sessions |
| `POST /v1/admin/users/{id}/password-link` `{ purpose, send? }` | A set-password link (`invite`, 72 hours; `reset`, 30 minutes): `{ expiresAt, sent, url? }`, `url` only when it was not e-mailed. `409 passwords_off`, `user_disabled`, `no_password`, `has_password` |
| `POST /v1/admin/users/{id}/unlock` | Let held attempts through (`204`; the holds of an e-mail shared with another organization end on their own) |
| `DELETE /v1/admin/users/{id}/second-factors` | Remove a person's factors and sign them out |
| `PATCH /v1/admin/settings` `{ localPasswords, keepPasswords? }` | Turn the organization's passwords on or off (owners). `409 sso_required`, `sso_owner_required` |
| `GET`/`PUT /v1/admin/sso` | Adds `passwordsOffAt` (when the set-up turned passwords off) and `ownerLinked` (an enabled owner has signed in with it since it last changed). While passwords are off: `409 passwords_off` (switching it off, a new issuer, `DELETE`) and `409 last_sso_owner` (domains that leave out every such owner; also demoting, disabling or removing the last one under `/users`) |

Changes to one's own factors and password confirm with `current` (the password) or `code` (from the authenticator app): `403 step_up` otherwise, and `409 second_factor_required` when an owner or admin would remove their last factor. Calls of the `/me` routes with an admin key answer `400 not_a_user`.

Audit actions: `auth.login` (with `method` and `factor`), `auth.login-denied` (with `reason`), `auth.locked`, `auth.password-set`, `auth.password-reset-requested`, `auth.second-factor-setup`, `auth.second-factor-added`, `auth.second-factor-removed`, `auth.second-factor-postponed`, `auth.recovery-code-used`, `auth.recovery-codes-generated`, `auth.password-changed`, `auth.sessions-ended`, `auth.passkey-renamed`, `auth.step-up-denied`, `users.password-link`, `users.unlocked`, `users.second-factor-reset`, `auth.recovery-cli` (the [`console-access` command](operations.md#console-access)) and `settings.update` (by `system` when single sign-on turned passwords off). Passwords, codes and passkey answers are never recorded (nor the bodies of the `/me` routes that carry them).

### Errors

Every error is `{ "error": { "code", "message", "requestId", "details?" } }`. `message` is for people; branch on `code` and the stable fields below.

- `400 bad_request` from validation: `details` lists `{ path, message, code }` per problem, with `maximum`, `minimum`, `inclusive`, `origin`, `format` when they apply and a `reason` for the server's own rules: `text_unstorable`, `text_not_visible`, `origin_format` (also a port outside 1–65535), `origin_wildcard` (a wildcard other than `https://*.example.com`), `origin_public_suffix` (a wildcard on a public suffix such as `https://*.co.uk` or `https://*.github.io`, which anyone can register under), `no_model_left`, `private_external`, `time_zone`, `contact_scheme`, `logo_type`, `logo_size`, `logo_invalid`, `sort_needs_waiting`.
- `401 invalid_key`: the key is wrong, revoked or not a key (one answer for all). `401 unauthorized`: no key. `400 bad_request`: an empty key (`Bearer` with nothing after it).
- `403 forbidden` for a role: `details: { permission, role }`. Owner-only actions refused to another role: `details: { role, reason: "owner_only", action }`, with `action` `settings.retention` (a changed `retentionDays`), `assistants.delete`, `widgets.delete`, `sso.issuer` (a changed `issuer` in `PUT /v1/admin/sso`, or `DELETE /v1/admin/sso`), `sso.disable` (`enabled` changed from `true` to `false` in `PUT /v1/admin/sso`), `sso.settings` (any other value changed there: `clientId`, any `clientSecret`, `allowedDomains`, `autoProvisionRole`, `enabled` from `false` to `true`) `keys.admin` (keys with the `admin` scope; servers before 1.0.43 send no `action`), `settings.local-passwords` (a changed `localPasswords`) or `users.sign-in-reset` (a set-password link or a second-factor reset for an owner or admin) ([access.md](access.md#roles)).
- `409 conflict`: `details.reason` is one of the [console accounts](#console-accounts) reasons, `last_owner` (the organization keeps an enabled owner), `already_handled` (with `assignee`: another console user or another API key handles the conversation; take it over with `force: true`. The same key with another `displayName` is the same handler: it answers, and visitors see the new name), `name_taken`, `user_exists`, `already_running`, `external_id_taken`, `tenant_active`, `no_model`, `no_visitor_message`, or one of the chat reasons above.
- Test calls answer `200` with a stable `code` when the target failed: `/model-connections/test` `{ ok, reply, error, code, status, durationMs }` with `code` `auth_failed`, `no_credit`, `model_not_found`, `rate_limited`, `unreachable`, `timeout`, `bad_response`, `upstream_error` (`status`: the model server's HTTP status); `/webhooks/{id}/test` `{ ok, status, error, code }` and `/mcp-servers/{id}/test` `{ isError, output, code?, status?, durationMs }` with `unreachable`, `timeout`, `http_error`, `tls`, `blocked_address`, `bad_response`. MCP servers carry `lastErrorCode` with the same codes. `/model-connections/models` and `/sources/test-api` answer `400` with `details: { reason, status? }` (the model codes above; for APIs `http_error`, `not_json`, `unreachable`, `timeout`, `blocked_address`, `items_not_found`). What the remote server answered goes to the server logs only.
- A saved key or secret this server cannot read (saved under another `SECRET_KEY`, for example in a restored backup; [operations](operations.md#restored-under-another-key)) counts as missing. Objects that hold one say so: `apiKeyUnreadable` (model connections), `identitySecretUnreadable` (widgets), `headersUnreadable` (actions, MCP servers, the `config` of api sources), `secretUnreadable` (webhooks), `clientSecretUnreadable` (`/sso`); left out by servers before 1.0.43. The test calls above answer `code: "secret_unreadable"` (also `/actions/{id}/test`, and `lastErrorCode` of MCP servers), and `/model-connections/models` and `/sources/test-api` answer `400` with `details.reason: secret_unreadable`.
- `/sources/{id}/files` lists each file with `code` (`file_empty`, `file_too_large` with `limit`, `file_type`, `file_unreadable`; `null` when stored). Evaluation results give each check a `code` (`missing_terms`, `forbidden_terms`, `sources_not_cited`, `wrong_outcome`, `judge_score`, `lexical_match`) and `params`; a `lexical_match` with `params.judge` (`failed`, `timeout`, `no_score`) means a judge model was there but gave no score, and `params.reply` holds the first 200 characters of a reply without a score.
- `/sources/{id}/answers/import` takes `{ items: [{ question, answer, line? }], firstLine? }`, saves the valid rows in one transaction and answers `{ created, updated, unchanged, skipped, errors: [{ index, line, code, message }] }` (`code`: `question_missing`, `answer_missing`, `question_too_long`, `answer_too_long`; `line` from `items[].line` or `firstLine + index`). A file that is not text (NUL or other control characters) is refused whole with `400 file_binary`.

## Platform API

For operators of a multi-tenant installation, enabled by `PLATFORM_ADMIN_TOKEN`: `/v1/platform/tenants` to create (with a first admin key), list with usage, rename, suspend, reactivate and delete tenants, and issue recovery keys. See [operations.md](operations.md#tenants).

Keys have a scope: `admin` keys (`ea_admin_…`) can use the whole admin API; `mcp` keys (`ea_mcp_…`) can only use the MCP endpoint `/mcp` ([mcp.md](mcp.md)) and get `401` here. Admin endpoints have no CORS: call them from your backend or the bundled console.

## Compatibility

`/v1` never removes or retypes fields and never changes the meaning of an existing field. New optional fields and new event types may appear at any time.
