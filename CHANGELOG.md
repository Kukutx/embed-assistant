# Changelog

All notable changes are documented here. The project follows [Semantic Versioning](https://semver.org/); the `/v1` HTTP protocol is backward compatible across 1.x.

## 1.0.41

Hardening before production use: capacity limits, graceful shutdown, safer syncs of `api` sources, search that holds up with many tenants, and a startup check of the configuration. Read **Before you upgrade** first.

### Before you upgrade

- **Breaking: documents can be pushed to manual sources only.** `PUT /v1/admin/sources/{id}/documents` now answers 400 for every source type except `manual` (a crawled or `api` source would overwrite pushed documents on its next sync). Push to a `manual` source instead.
- **`api` sources need `config:write`** (owners and admins) to create, change or test, since their headers are credentials; editors can still sync and delete them.
- **Anonymous sessions without an `Origin` header are refused in production** (403 `origin_not_allowed`), so scripts cannot mint new visitors freely. Set `ANONYMOUS_SESSIONS_WITHOUT_ORIGIN=true` if you start anonymous sessions from a server; sessions with a user token are not affected.
- **`TRUST_PROXY` reads `X-Forwarded-For` from the right**: the client address is the entry `TRUST_PROXY_HOPS` (default 1) from the right, so a forged header cannot dodge the limits. With a CDN in front of your load balancer, set `TRUST_PROXY_HOPS=2`.
- **The server may refuse to start on a configuration that used to be silently ignored**: embeddings or a reranker set by halves (`EMBEDDINGS_BASE_URL` without `EMBEDDINGS_MODEL`, and the like), or a `models.json` that cannot be read, is not JSON, or has a wrong field. The message names the variable, file and field. See [startup check](docs/configuration.md#startup-check).
- **Migrations 022 to 026** run on start, in one transaction, and every lock they take is held until all of them commit. Old instances still serving wait on these tables until then: 023 alters `knowledge_sources` and 025 alters `runs` (both block reads too), 024 resets the rate-limit counters (old instances wait to count a request) and rewrites the page addresses stored in `runs` (a full scan), and 022, 024, 025 and 026 build indexes with a plain `CREATE INDEX`, which blocks writes to `chunks`, `attachments`, `runs`, `messages` and `documents`. Plan a short maintenance window: stop the old instances, start one new instance and wait for `/readyz`, then scale out. To keep that window short on large tables, create the indexes by hand first, under the same names (the migrations then skip them):
  ```sql
  CREATE INDEX CONCURRENTLY IF NOT EXISTS chunks_document ON chunks (document_id);
  CREATE INDEX CONCURRENTLY IF NOT EXISTS attachments_tenant ON attachments (tenant_id) INCLUDE (size);
  CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_unfinished ON runs (heartbeat_at) WHERE finished_at IS NULL;
  CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_tenant_created ON messages (tenant_id, created_at);
  CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_feedback ON messages (tenant_id, created_at) WHERE feedback IS NOT NULL;
  CREATE INDEX CONCURRENTLY IF NOT EXISTS documents_published ON documents (tenant_id, published_at DESC) WHERE published_at IS NOT NULL;
  ```
  `runs_uncompacted` needs a column that 025 adds, so it is built by the migration. A `CONCURRENTLY` build that fails leaves an INVALID index that the migration would skip: drop it and run the statement again.
- **Database connections**: each instance now opens one more connection while a maintenance task runs (the task's lock is held outside the pool, so `DATABASE_POOL_MAX=1` works). Plan for `DATABASE_POOL_MAX + 2` per instance. PgBouncer must run in session mode; see [scaling](docs/operations.md#scaling).
- **pgvector 0.8 or later** is recommended: older versions cannot keep scanning the vector index past other tenants' passages, and the server warns at start.

### Behaviour changes

- **A used-up daily token budget gives extractive answers** (quotes from the sources, no tokens) until the next UTC day, instead of 429 `budget_exceeded`. Counted in `ea_budget_extractive_runs_total`.
- **Page addresses are stored without their query string or fragment**, for storage and for the model (they often carry record ids or tokens); migration 024 cleans the stored ones.
- **Capacity limits per process**: answers generated at once (`MAX_CONCURRENT_RUNS`) with a bounded queue (`RUN_QUEUE_MAX`), answers in progress per IP, open event streams per visitor and per IP, uploads per IP per hour, bytes per visitor per day and, optionally, per tenant. Past them a request gets 429 with `Retry-After`. These limits, the circuit breaker and `maxConcurrent` are counted per process: with N replicas, divide them by N.
- **Per-IP limits group IPv6 addresses by /64** (one subscriber holds a whole /64) and treat IPv4-mapped addresses as IPv4; logs and the audit log keep the full address.
- **Graceful shutdown**: on SIGTERM `/readyz` fails and new questions get 503; answers in progress get `SHUTDOWN_GRACE_MS`, then end with `run.failed` `executor_lost`. Answers of a crashed instance are ended by the others (`RUN_REAPER_*`). `docker-compose.yml` sets `stop_grace_period: 60s`.
- **Model calls**: a deployment that sends no first token in time fails over to the next one; one that fails several times in a row is skipped for a cool-down; `maxConcurrent` caps calls per deployment. The Ollama deployment from `OLLAMA_*` now waits as long as `OLLAMA_TIMEOUT_MS` for its first token unless `MODEL_FIRST_TOKEN_TIMEOUT_MS` is set, since a CPU-only server queues parallel requests. For local models, set `maxConcurrent` in `models.json` ([configuration](docs/configuration.md#modelsjson)).
- **`api` sources guard the stored documents** against an API that changed: an item whose body fields are all empty keeps its stored copy and counts as failed (no more documents reduced to their title); when most items have no text (a renamed field) the sync fails and writes nothing; when a complete sync returns less than half the items of the last good one, nothing is removed; an empty list fails the sync. The source's `lastError` says which field or count, and *Test* shows the same error ([knowledge](docs/knowledge.md#when-the-api-changes-under-you)).
- **Questions about "the latest" items** (*ultime notizie*, *latest news*, *最新*… in the supported languages) also get the 6 most recently published documents the visitor may read, alternating with the best matches. Other questions are searched as before.
- **Vector search with many tenants**: each search raises `hnsw.ef_search` and, with pgvector 0.8+, scans iteratively, so a tenant among many no longer gets fewer (or no) vector results. The vector index for a new embedding dimension is built in the background with `CREATE INDEX CONCURRENTLY` (writes to `chunks` go on), and an index left INVALID by an interrupted build is rebuilt.
- **Text the server writes itself follows the run's language**: the extractive introduction, refusals, failure messages, the default guardrail and handoff texts and the handoff summary. `run.failed` has a stable `code` (`model_error`, `timeout`, `internal_error`, `executor_lost`).
- **Behind a proxy without `TRUST_PROXY`**, the server now warns every 10 minutes in production while requests come from private or loopback addresses (all visitors would share the proxy's per-IP limits) and counts them in `ea_private_peer_requests_total`.
- **SSRF**: IPv4-in-IPv6 (`::/96`, 6to4, Teredo) addresses are blocked, cloud metadata addresses are refused even when private networks are allowed, errors no longer show the resolved address, and request headers are dropped on a redirect to another origin.
- **Personal-data masking** also covers Italian tax codes and VAT numbers, and leaves dates, opening hours and amounts alone. Rate-limit counters are keyed by an HMAC, never by plain IP address.
- **Streaming costs about a quarter of the database queries**:
  - text goes out every 150 ms or 400 characters, the first words at once;
  - each event is stored and announced in one statement and travels inside the notification, so streams read the table only to start or resume;
  - measured: 44 queries per streamed answer instead of about 165.
- **Answers being produced on a stopped or crashed instance end within about 15 s** (`RUN_REAPER_STALE_MS`, before 30–45 s), and a stream whose run ended without a final event closes with `executor_lost` instead of waiting.
- **Text deltas are deleted an hour after a run ends**; the answer itself stays in the conversation, and the inspector keeps the count.
- **A full queue answers 429 `busy`**, no longer `rate_limited`, so the widget doesn't tell a visitor who asked once that they sent too many messages.
- **Every run records where its time went** (`runs.timings`: queue, rewrite, search, rerank, first token, total, failovers, why the extractive mode answered), shown in the run inspector API. One `run ended` log line per run carries the request id, tenant, status, failure code and timings.
- **Maintenance runs on one replica at a time** (advisory locks): the sync scheduler, the embedding backfill, retention and the other cleanups no longer run twice with several replicas.
- **Sources carry how far their date is from today** (`published_when="320 days ago"`, `"in 12 days"`), so small models no longer present past events as upcoming.
- **Evaluations**: cases answered at once and the time limit of one case are configurable (`EVAL_CONCURRENCY`, `EVAL_CASE_TIMEOUT_MS`); a case that runs out of time records an error that names the limit.
- **The next question can be asked as soon as an answer is complete**. Before, the send button stayed a Stop button while the server wrote the follow-up questions (3–6 s with a local model), so a quick visitor's question was ignored or stopped the answer. Now:
  - a question asked in that time shows at once and is sent when the previous run ends;
  - the widget's `message` event and the screen-reader announcement come with the complete text, not after the follow-up questions;
  - a Stop pressed before the run was created also stops it on the server, so the next question isn't refused with 409.

### New settings

| Variable | Default |
| --- | --- |
| `TRUST_PROXY_HOPS` | `1` |
| `OPENAI_TIMEOUT_MS`, `OLLAMA_TIMEOUT_MS`, `ANTHROPIC_TIMEOUT_MS` | `120000` |
| `MODEL_FIRST_TOKEN_TIMEOUT_MS` | `60000` (Ollama: `OLLAMA_TIMEOUT_MS`) |
| `MODEL_CIRCUIT_FAILURES` / `MODEL_CIRCUIT_COOLDOWN_MS` | `3` / `30000` |
| `GUARDRAIL_TIMEOUT_MS`, `QUERY_REWRITE_TIMEOUT_MS`, `SUGGESTIONS_TIMEOUT_MS`, `HANDOFF_SUMMARY_TIMEOUT_MS` | `5000`, `4000`, `6000`, `8000` |
| `MAX_CONCURRENT_RUNS` / `RUN_QUEUE_MAX` / `MAX_ACTIVE_RUNS_PER_IP` | `100` / `100` / `10` |
| `MAX_STREAMS_PER_SUBJECT` / `MAX_STREAMS_PER_IP` | `8` / `200` |
| `ANONYMOUS_SESSIONS_WITHOUT_ORIGIN` | unset (allowed only outside production) |
| `UPLOADS_PER_HOUR_IP` / `UPLOAD_BYTES_PER_DAY_SUBJECT` / `UPLOAD_STORAGE_PER_TENANT` | `60` / `52428800` / `0` (no cap) |
| `RETRIEVAL_MIN_SIMILARITY` | `0` (off) |
| `RETRIEVAL_HNSW_EF_SEARCH` / `RETRIEVAL_HNSW_ITERATIVE_SCAN` | `100` / `relaxed_order` |
| `API_SOURCE_PAGE_DELAY_MS` | `250` |
| `SHUTDOWN_GRACE_MS` | `25000` |
| `RUN_REAPER_STALE_MS` / `RUN_REAPER_INTERVAL_MS` | `12000` / `5000` |
| `EVAL_CONCURRENCY` / `EVAL_CASE_TIMEOUT_MS` | `4` / `90000` |

`models.json` deployments accept `timeoutMs` (Anthropic too), `firstTokenTimeoutMs` and `maxConcurrent`. See [configuration](docs/configuration.md), which now also has a table of [where each setting lives](docs/configuration.md#where-each-setting-lives) (server, tenant, assistant, widget, page) and which one wins.

### Migrations

- `022_chunk_document_index`: index on `chunks(document_id)`, used when a document's chunks are replaced or deleted.
- `023_api_sources`: the `api` source type, with its settings (`config`) and encrypted request headers.
- `024_hardening`: `sync_state` for `api` sources (validators and the item count of the last good sync), rate-limit counters reset, query strings removed from stored page addresses, index for attachment storage per tenant.
- `025_runs_performance`: per-run timings, compacted streaming events, an index for the reaper, and indexes on messages for insights and the overview.
- `026_documents_published`: index on `documents(tenant_id, published_at)` for questions about the latest items.

### Widget and console

- **Design presets**: `default`, `institutional` (public administration, Bootstrap Italia look: the site's brand colour and font, square corners, solid header, list suggestions, boxed answers), `minimal`, `rounded`. Presets are data (design tokens plus variants); see [theming](docs/theming.md).
- **New widget settings** (console and API): z-index, offsets, subtitle, intro text, start-screen headings, a privacy-notice link, link icons, answer rating as icons or as text ("Was this answer helpful? Yes / No"), a name-and-time line on messages, and conversation storage per tab (`session`) for shared computers.
- **Accessibility**:
  - one accessible name for the launcher, in the page's language;
  - speaker labels for screen readers;
  - tables and code blocks reachable by keyboard;
  - full screen at 200% zoom and a compact header at 400%;
  - the phone's Back button closes the chat;
  - colour-independent pressed states;
  - contrast-safe accent and link colours, and a two-tone focus ring.
- **Masked personal data reads in the visitor's language**: the server's markers (`[tax id]`, `[email]`…) show as "[dato oscurato]", "[hidden]" and so on, in the visitor's message, the answer and the screen-reader announcement. The stored text keeps the markers.
- **Links**: relative links resolve against the page; same-site links open in the same tab, other sites in a new one with an icon. A link whose text names another address shows the real one.
- **Robust on hostile pages**: the global config is read only from a plain object (no DOM clobbering), page CSS cannot leak into the widget, keys typed in the chat don't trigger page shortcuts, and the whole widget is hidden in print.
- **Console**: complete Italian and Chinese texts with consistent terms, the new widget settings (saving keeps fields the form doesn't show), help text visible instead of in tooltips, advanced assistant options collapsed, and a "Comune – servizi al cittadino" template (institutional style, Italian instructions, handoff, masking and prompt-injection check on).
- **PHP helper** to embed the widget from PHP pages: [examples/php](examples/php/).

### Fixes from the review and from testing

- **Model streams that break**: a stream that stops without `[DONE]` or a finish reason (the model server crashed), or that carries an error, is now a model error. Before, it was stored as a complete, empty answer. It now fails over like any other model error.
- **Failover covers account and server problems**: a rejected or revoked key (401/403), no credit (402, or 400 "credit balance"), and a model the server has not loaded (404, or LM Studio's 400 "no models loaded") now move on to the next deployment, down to the extractive mode, instead of failing the answer. Same rule for Anthropic and OpenAI-compatible servers ([operations](docs/operations.md)).
- **Answer language**: when the question itself shows its language, the model is told to answer in it, so a visitor writing in English on an Italian site gets English even when the instructions and sources are Italian. Chat and evaluations use the same rule.
- **Answers and the database**:
  - a failed final event is retried;
  - lost answers are cleaned up one at a time, so one failure does not block the others;
  - an answer taken over by another instance no longer leaves a message stuck mid-reply;
  - a stream whose run was stored as completed ends with `run.completed`.
- **Models**: a paused deployment is probed by one call at a time. An `apiKey` with any unset `${VAR}` skips its deployment. Run traces record failovers as `HTTP <status>`, `timeout` or `error` instead of the provider's text. `RUN_REAPER_STALE_MS` must be at least `6000`.
- **`api` sources**:
  - a sync stopped by the 500-request limit, or by the new limit of 100 MB of responses per sync, counts as incomplete and removes nothing;
  - a 304 page that now points elsewhere is read again;
  - validators of a redirect target are no longer saved under the original URL;
  - item ids are kept exactly as the API sends them (long or unusual ones as a hash);
  - headers are refused over plain `http`, except on localhost.
  - One full read without conditional requests follows the upgrade; unchanged texts are not embedded again.
- **Locks**:
  - maintenance takes its lock on its own connection, so `DATABASE_POOL_MAX=1` no longer deadlocks;
  - the tenant storage cap holds under concurrent uploads;
  - a source change no longer writes back headers re-encrypted by a rotation;
  - chunks get the source's current access.
- **Widget**:
  - a link with a malformed percent escape no longer stops the answer from rendering;
  - asking for a person and sending the first question at the same time use one conversation.

### Also

- **Release workflow** refuses to publish a version that is already released, a tag that doesn't match `package.json`, a manual run off `main`, or a commit whose CI has not passed.
- New metrics: `ea_model_circuit_open_total`, `ea_budget_extractive_runs_total`, `ea_rejected_total{reason}`, `ea_queued_runs`, `ea_private_peer_requests_total`.
- New API: `POST /v1/admin/sources/test-api`; `GET` and `DELETE /v1/admin/sources/{id}/documents?externalId=`; documents carry their `externalId`.
- The widget gains presets (`data-preset`), `data-accent-color="auto"`, `data-z-index`, `data-offset-x` / `data-offset-y`, `data-storage` and `data-nonce`, a command queue, and styles that work under a strict CSP ([theming](docs/theming.md), [security](docs/security.md)). The loader is about 7 KB gzipped.
- Removed unused exports: `API_PREFIX` and `RunEventOf` (protocol package), `SUPPORTED_LOCALES` and `CSS_PREFIX` (widget sources), `isObviouslyPrivateUrl` and `JsonRpcError` (server).

## 1.0.40

- **Draft a reply with AI in the inbox**: next to *Send*, *Draft with AI* writes a reply to the visitor's latest message from the whole conversation (including what the team already wrote) and the knowledge the assistant answers from, in the visitor's language and the assistant's tone. It goes into the reply box for the person to read, edit and send; nothing is sent, stored or taken over. Where the knowledge does not settle something, the draft leaves a placeholder such as `[check: delivery date]`, and the console lists the documents it used. Knowledge is searched with the visitor's access (public, plus `users` for a signed-in visitor). Over the API: `POST /v1/admin/conversations/{id}/draft` (permission to reply; 409 when no language model serves the assistant).

## 1.0.39

- **Quick setup**: one dialog takes a new team from nothing to a chat on their website. Pick what the assistant is for (one of the templates, or something else), enter the website and a name; the console creates a knowledge source that reads the site (up to 200 pages, refreshed weekly), an assistant from the template that answers from it, and a widget allowed on that site, then shows the embed code with a copy button and a link to try the chat on a sample page. The website is optional. It opens from the getting-started card on the Overview and from the Assistants page, and uses the same API calls as the separate pages.

## 1.0.38

- **Connect AI models in the console**: *Build → AI models* adds a model without touching the server: Anthropic (Claude) with an API key, OpenAI, or a model server on your own hardware (Ollama, vLLM, LM Studio or any OpenAI-compatible server). The form fills in the usual address, lists the models the server offers, and sends a one-line test prompt before saving. Each connection says which aliases it answers (`standard`, `fast`, `private` or a new one); for those it comes first, and the server's own models stay behind it as failover. The page also shows, for every alias, which models answer and in what order.
- Connections belong to one tenant and change nothing for the others. API keys are encrypted with `SECRET_KEY` (and re-encrypted by `rotateSecrets.js`), never returned, and redacted in the audit log. Calls go through the same address checks as crawling and tools: a server on a private network needs `OUTBOUND_ALLOW_PRIVATE_NETWORKS=true`, and the console says so when that is what stopped it. Every instance loads a change at once when it makes it and within 15 seconds otherwise. Over the API: `/v1/admin/model-connections` (`GET`, `POST`, `PATCH`, `DELETE`, `/test`, `/models`); `GET /v1/admin/models` marks deployments connected in the console.
- Short helper tasks (rewriting follow-up questions, suggested questions, summaries, evaluation judging, topic grouping) use the `fast` alias only when a language model serves it, so a tenant that connected only a `standard` model gets them from that model instead of skipping them.
- A failed connection to an OpenAI-compatible server now says why (refused, unknown host, blocked address) instead of only "fetch failed".
- The getting-started card on the Overview links to the new page.

## 1.0.37

- **Confirmations in the console's own dialog**: deleting, removing, revoking, restoring and rotating a secret now ask in a dialog that matches the console (language, theme, keyboard: *Cancel* has focus, Escape cancels) instead of the browser's `confirm()`. The action button is red when it deletes. Errors from an action appear in the same kind of dialog instead of `alert()`.
- **Accessibility**: the browser tests check the sign-in page and every page of the console with axe-core against WCAG 2.1 A and AA, in the light and the dark theme, and fail on serious or critical problems. Fixed what they found: menu group labels and warning badges had too little contrast in the light theme, and white text on the primary and red buttons in the dark theme. The demo page passes too.
- **More browser tests**: every page in English, Italian and Chinese; the delete confirmation; and the widget as a visitor uses it on the demo page (asking a question, the answer with its sources, closing and reopening without losing the conversation), in both themes.
- The assistants list shows the version under each name; the internal ID moved to the tooltip.
- The demo page has a favicon.

## 1.0.36

- **Admin console code split into modules**: the console is still plain JavaScript with no build step, but instead of one 3,800-line file it is now a small shell and router (`admin.js`), shared code in `lib/` (language, DOM and API helpers, sign-in, navigation, the list of pages) and one file per page in `views/`. A new page is a file in `views/` plus one line in `lib/pages.js`.
- **Browser tests**: `pnpm e2e` starts a fresh server and database (first-run seed, no model provider) and drives the console in Chromium with Playwright: signing in and a refused key, every page in the menu, the *Try it* preview, adding knowledge, switching language, signing out, and the menu drawer on a phone. Any script error in the browser fails the test. CI runs them on every pull request.
- **Lint**: `pnpm lint` checks the console, scripts and tests with ESLint; CI runs it. TypeScript stays checked by `tsc` in strict mode.
- Fix: signing in with a wrong admin key now says so; before, the error went to a form that had already been replaced and the page showed nothing.
- The console has a favicon.
- The audit log records each *Try it* preview as `assistants.preview` (who and when) but no longer keeps the questions and draft settings sent with it, since the preview itself stores nothing.

## 1.0.35

- **Overview with outcomes**: the console opens on the results of the last 7, 30 or 90 days next to the period before: conversations, the share resolved by the assistant, conversations handed to a person, questions without an answer and helpful ratings, each with its change (green or red by whether the change is good, not by direction). A daily chart shows conversations with resolved and handed-off counts on hover, and *Needs attention* lists visitors waiting for a person, knowledge gaps, unhelpful and failed answers, sources whose last sync failed and unreachable MCP servers, each linking to where it is fixed. Token use, response times and model aliases are folded under *Usage and performance*.
- Periods are whole calendar days in the viewer's time zone; the previous period ends at the same time of day. Over the API: `GET /v1/admin/overview?days=7&tz=Europe/Rome` (analytics permission).
- **Try a change before saving**: the assistant editor has a *Try it* chat beside the form that answers with the settings in the form, saved or not, so a new instruction, guardrail or source can be checked before visitors see it. Answers are shown as in the widget, with their sources (verified answers marked), any guardrail refusal or request for a person, and the tokens and time used. Nothing is stored and actions, MCP tools and page tools do not run. Over the API: `POST /v1/admin/assistants/preview`, also for an assistant that does not exist yet.
- The widget bundle includes its Markdown renderer as `/widget/markdown.js`, which the console uses to show answers.

## 1.0.34

- **Verified answers**: a new kind of knowledge source holds questions with the answer your team checked. The first line of a question is the one shown; further lines are other ways people ask it. They are searched like other knowledge (extra question lines, and an embedding model, help differently worded questions match); the model gets them marked as verified and follows them over sources that disagree, keeping their facts and steps. The offline extractive mode quotes a verified answer ranked first on its own, and a page repeating the same text gives way to it. Citations carry `verified: true`, and the widget labels them *Verified by the team*.
- Ways to write them: in the console (*Knowledge → Add knowledge → Verified answers*, with a filterable list, editing and CSV import and export); *Correct this answer* on an assistant reply in Conversations, the Inbox or the unhelpful answers on Insights, which can also add the source to assistants and the pair to an evaluation suite; *Write the answer* on a knowledge gap; and the API: `GET`/`PUT /v1/admin/sources/{id}/answers`, `DELETE .../answers/{answerId}` and `POST .../answers/import` (up to 1000 pairs; a matching first question line replaces the answer). Deleting an answer's document from the documents list deletes the answer too. `POST /v1/admin/assistants/{id}/sources` adds one source to an assistant without overwriting changes made to it meanwhile.
- Console fixes: elements meant to be hidden (such as *Load more* with no further pages) no longer show, and form fields beside a field with a long hint keep their height. Source types show their names (*Website*, *Manual / API push*…) instead of internal codes.

## 1.0.33

- **Admin console redesign**: the menu is grouped (Activity, Build, Deploy, Administration) with an icon per page and stays in place while the page scrolls. Language, theme, the API reference and signing out move into an account menu at the bottom. The console has its own light and dark themes, or follows the system (the default); the widget's theme setting uses the same names. On narrow screens the menu opens as a drawer. Cards, tables, buttons, badges and form fields are tidier and easier to scan.
- Switching pages no longer flashes: the page on screen stays until the next one has its content, and a slow page shows its title and a loading line instead of an empty screen. Refreshing the same page keeps the scroll position. The Insights page no longer shows stray "null" text between its sections.
- **Server status and backups from GitHub**: the single-server install gains `status.sh` (version and health, containers, memory, disk and the latest backups; exits 1 when the server does not answer), and an Operations workflow runs `status` or `backup` on your server over the same restricted SSH key as the Deploy workflow ([`deploy/ssh-deploy`](deploy/ssh-deploy/)).

## 1.0.32

- **OpenTelemetry 3**: tracing moves to the OpenTelemetry JS 3.x SDK (`@opentelemetry/sdk-trace`, API 1.10, OTLP exporter 0.301), which replaces the 2.x packages that no longer receive updates. Configuration is unchanged: the same `OTEL_*` variables turn tracing on, name the service and choose the sampler (`OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG`), and the standard `OTEL_BSP_*` batch settings and `OTEL_SPAN_*` / `OTEL_ATTRIBUTE_*` limits still apply. A test now checks that spans reach an OTLP collector.
- Built and type-checked with TypeScript 7.
- **Deploy from GitHub Actions**: a Deploy workflow upgrades your own server after each release (or by hand), over SSH with a key that can only run the actions you allow on that server ([`deploy/ssh-deploy`](deploy/ssh-deploy/)); it does nothing until `DEPLOY_HOST` is set. The single-server install gains `upgrade.sh`, which pulls a version, waits until the server is ready, checks the version it reports and runs your own `after-upgrade.sh` checks.

## 1.0.31

- **A visitor who leaves gives up their place**: when a visitor closes the page or cancels an upload while their PDF or Word file waits in the reading queue, it leaves the queue at once; when it is already being read, the reader stops. Abandoned uploads no longer fill the visitors' queue (16 waiting) and turn later visitors away with 429.

## 1.0.30

- **Any language, either direction**: `EmbedAssistantConfig.strings` replaces any of the widget's own texts, so sites in a language the widget does not ship (Arabic, Korean, Dutch...) can show their own wording; with `locale` set to it, dates follow that language too. Right-to-left languages (Arabic, Hebrew, Persian, Urdu...) mirror the panel, and questions, answers and the input follow the direction of their own text, so a Hebrew question reads correctly in an English widget and the other way round.
- **Text in more encodings**: knowledge files, crawled pages and visitors' files are read in the encoding they declare: a byte order mark (UTF-8, UTF-16), the charset of the server's or the upload's Content-Type, or an HTML page's meta tag, so GBK, Shift_JIS, Big5 or Windows-1251 pages that say so read correctly. Text that declares nothing is read as UTF-8, else as Windows-1252, which covers spreadsheet CSV exports with accented letters; other undeclared legacy encodings are not guessed. Pages that declare Latin-1 but really send UTF-8 are read as UTF-8.
- **Help center from your own page**: `EmbedAssistant.showHelp()` opens the Help tab, `showHelp({ query })` a search and `showHelp({ articleId })` one article, for "?" links next to your own forms. In an answer, a source without a web page of its own (an uploaded file, an article written in the console) opens in the widget's reader, and Back returns to the conversation.
- **Safer document parsing**: PDF and Word files (knowledge uploads, crawled PDFs and visitors' files) are parsed in a short-lived worker thread with a time limit, a heap limit and a page cap, so a slow or broken file no longer blocks the server's event loop. A page that cannot be read during a crawl (a timeout, a busy reader, a server error) counts as a failed page and keeps the copy stored before, even when the crawl removes other pages; only a page that is gone (404, 410) or now asks for a sign-in (401, 403) loses it. Visitors' files have their own queue (one at a time), apart from knowledge uploads and crawls (two at a time), so neither holds up the other; when too many wait, a visitor's upload is answered 429 with Retry-After instead of 400. A Word file is measured by actually unpacking it with a hard cap (inside the worker, within its time limit) before it is opened, so ZIP bombs with false size fields are refused, and so are archives whose directory leaves room for entries the measurement would not see (a gap before the end record, ZIP64 markers). Knowledge PDFs over 10,000 pages are refused with a clear message instead of being stored in part; visitors' files are read up to 300 pages and the model is told the rest is missing. PDF pages keep their real page numbers when some pages have no text. Pages crawled before are read again on the next sync, since the reader changed.
- **Files fit small models**: for a model with a small context window (`contextTokens` on an OpenAI-compatible deployment, `OLLAMA_CONTEXT_TOKENS` for Ollama, default 8192), the text of visitors' files sent with each question is cut to about a third of the window, so sources, history and the answer still fit.
- When an assistant's model alias fails over between deployments, file text is sized for the smallest context window among them. Switching the signed-in user also clears an open help article, and opening the help center from the page is not replaced by a conversation that finishes loading later.
- Fixes: the help center API answers cross-origin calls like the rest of the widget API (it was blocked in browsers when the API runs on another domain than the site); an image uploaded while the assistant's model could see images is refused, not silently dropped, if the model was switched to a text-only one before the question is sent; article previews and pages never show a passage the visitor may not read, and articles are no longer cached by the browser; text in knowledge, page context or files that looks like the prompt's own markers is escaped instead of removed, so examples in developer docs stay readable; a visitor uploading a file to an assistant whose model cannot read files is told so; with the help center tabs, a conversation that finishes restoring after the visitor has gone to the chat now shows, and a slow restore can no longer replace a conversation the visitor opened meanwhile.

## 1.0.29

- **Files in the chat**: the attach button is now a "+" that takes PDF, Word (`.docx`), plain text, Markdown and CSV files as well as images (paste and drag and drop work too). The server reads a file's text once, on upload, with the same readers as knowledge files, and the model gets only that text, so files work with any language model, not just vision models. The text stays available for later questions in the same conversation, so visitors can keep asking about a contract, an invoice or a log. Limits: 10 MiB per file, about 60,000 characters of text per file, 4 attachments per question; scanned PDFs without a text layer are refused with a clear message. Files show as cards with name, type and size in the chat and in the console, and download as files, never inline. Turn it on with the widget's *Attachments* setting (formerly *Image attachments*); the public config reports `features.files`.
- **Help center tabs (optional)**: a widget can show Home, Messages and Help tabs at the bottom of the panel (*Help center tabs* in the widget settings, or `features.helpCenter`). Home holds the notice, the greeting, a button to ask or to continue the last conversation, a help search and the links; Messages lists past conversations; Help lets visitors browse the knowledge by source, search it and read each document as an article, with a link to the original page. Visitors only see documents they could also get as sources in an answer. The default layout stays a single chat. New endpoints for your own help pages: `GET /v1/help/collections`, `GET /v1/help/articles` and `GET /v1/help/articles/{id}`.
- **Templates suggest a layout**: each assistant template now says whether its widget should use the help center tabs and attachments (support, developer docs and IT helpdesk use both; HR uses the tabs; the store and education take attachments; public services stays a plain chat). The demo gallery applies them, so it shows both layouts side by side.
- The header's "new conversation" button now shows a pencil, so it is not confused with the "+" for attachments.

## 1.0.28

- **Assistant templates for common uses**: new assistants can start from a template for customer support, an online store, developer documentation, an IT helpdesk, HR policies, public services or education (*Assistants → New assistant → Start from*). A template fills in instructions, greeting, suggested questions, placeholder, disclaimer, answer style, handoff and blocked topics. The visitor-facing texts come in English, Italian or Chinese (the console's language); the instructions stay in English, since the model reads them and answers in the visitor's language. Everything stays editable, and a blank assistant remains the default. `GET /v1/admin/assistant-templates?locale=` returns them for your own tooling.
- **Demo gallery**: `seed.js --demo-gallery` (run by the quick start) adds seven fictional sites, one per template, each with its own knowledge, assistant, widget theme, daily token budget and evaluation questions, and prints one `/demo` link that switches between them. Running it again refreshes their documents and creates nothing twice. Tests check that each site's knowledge answers its own questions with keyword search alone.
- **Neutral examples everywhere**: examples in API schema comments, code comments and tests now come from several kinds of site (shops, software products, internal tools) instead of one kind. The pilot guide is now the general [rollout guide](docs/rollout.md) and points to the templates.

## 1.0.27

- **Listing cards keep their own label**: on listing and home pages, a category or date shown above a card's heading ("Release notes 20/11/2026") now stays with that card. Before, it ended the previous card's text, so one item could be shown with its neighbour's date.
- **Cleaner chat panel**: scrollbars are thin, follow the light or dark theme and have no arrow buttons (Windows showed a light grey bar with arrows, also in dark mode). Citation numbers and the idle send button keep readable contrast in dark mode, and links fall back to a readable colour when the accent is below WCAG AA contrast (4.5:1) on the panel background.
- **Start screen with a notice and links**: each widget can show a notice at the top of the start screen (a service outage, holiday opening hours), with an optional link, and up to six link cards with a short description (help center, status page, contact form). Set them in the console under the widget (one row per link), or as `theme.notice`, `theme.noticeUrl` and `theme.links` in the API. Only complete http(s) addresses are accepted; the notice, labels, descriptions, hint and button text are kept on one line, and long text wraps inside its card. The start screen now opens at the top, and the composer is rounder.
- **Steps in the visitor's language**: built-in steps such as "Searching the knowledge base" are shown in the widget's language (8 languages) instead of always in English.
- **Lighter re-syncs**: website, sitemap and llms.txt re-syncs send each page's `ETag` and `Last-Modified` back to the site. Pages the site reports as unchanged (304 Not Modified) are kept as they are, without downloading or reading them again, which saves bandwidth and load on large sites. Pages are read in full again whenever the page reader changes.
- **One sync per source**: a sync claims its source with a short lease it renews while it runs, so two workers never sync the same source at once and a crashed worker does not block the next sync. Each write checks the lease in its own transaction, so a sync that lost its lease stops instead of overwriting the new one. No database connection is held for the run.

## 1.0.26

- **No repeated sources from follow-up searches**: when the assistant searches again during an answer, passages that only repeat text it already has from another page (a home or listing page summarising an article) are left out, so the answer does not cite the same notice twice or weigh a listing's date against the article's. A summary that adds a sentence of its own, beyond a "Read more" link or a listing label, is still kept.
- **Copies are matched with word order**: duplicate detection compares runs of consecutive words instead of single words, so two passages that use the same words with a different meaning ("members may export, guests may not" and the reverse) are both kept.

## 1.0.25

- **The article wins over its summary card**: when a home or listing page repeats an article under a heading with the article's title, answers now cite the article itself, even when the card is longer because of "Read more" links or the next card's date. Visitors land on the real page, and dates come from the article rather than from the listing around it.

## 1.0.24

- **Hint message next to the button**: a widget can show a short message beside the launcher after a few seconds ("Questions about your bill? Ask me."), once per browser session. Clicking it opens the chat; closing it or opening the chat hides it for the rest of the visit. Set it in the console (*Hint message*, *Show hint after*) or with `data-teaser` / `data-teaser-delay`. It follows the widget's light/dark mode and position, and respects reduced motion.
- **Sources show their date**: the widget's source list shows when each page was last updated (or published), in the visitor's language, when the page declares it. Citations carry it as `date`.
- **No duplicate sources**: when the same text appears on several pages (a home or listing page repeating an article's summary), the answer now gets one copy, the fuller passage, instead of citing the article and its summary as separate sources.

## 1.0.23

Review fixes for 1.0.22.

- **JSON-LD dates come from the page's own entity** (an Article, a WebPage…, also written as `https://schema.org/Article`), never from the WebSite or Organization in the same graph, so a site-wide update no longer makes an old article look fresh. An entity whose dates do not parse is skipped.
- Declared dates with impossible times or offsets (`T99:75`, `+25:00`) are ignored.
- A date-only update can no longer overwrite the dates of newer content stored by a concurrent sync.
- A launcher with a text label uses that text as its accessible name, so voice-control users can say what they see.
- An `iconUrl` the widget refuses (not https) falls back to the built-in icon with its normal colors instead of a white icon on white.

## 1.0.22

Answers that know what day it is, and a launcher that fits any site.

- **The assistant knows today's date**: each question carries the current date and time in the assistant's time zone (new *Time zone* setting, e.g. `Europe/Rome`) or, when unset, the visitor's own (the widget now sends it). The model is told to say whether dates in the sources are past, current or upcoming ("the closure ended on 21 November") and to explain what each date on a page refers to instead of calling them contradictory. Before, the model had no idea of the date and could not tell an expired notice from a current one.
- **Sources carry their dates**: pages declare when they were published and updated (Open Graph `article:*_time`, schema.org JSON-LD `datePublished`/`dateModified`, Dublin Core, `<meta name="date">`); Markdown front matter `date`/`updated`/`lastmod` too. The dates are stored with the document and shown to the model with each passage, so it can prefer the newest source when two disagree. The document API takes `publishedAt` and `modifiedAt`. Existing pages get their dates on the next sync.
- **New launcher and header icon**: a speech bubble replaces the sparkle by default. Each widget can pick a built-in icon (`chat`, `help`, `support`, `sparkle`), use its own logo (`iconUrl`, https only) and show a text label next to the icon (`launcherLabel`, e.g. "Ask us") so the button is easier to notice. All three are in the console and as script attributes (`data-icon`, `data-icon-url`, `data-launcher-label`).
- The console's version history now translates the *Name* and *Tone, length and time zone* field labels.

## 1.0.21

- **Answers no longer start with "Let me look that up"**: text the model writes before calling a tool (a search, an action) is not kept in the saved answer when an answer follows the call; the widget replaces it when the answer completes. If nothing follows (for example a handoff after the answer), it is kept. The search instruction also tells the model not to announce searches.

## 1.0.20

Ready for a privacy review.

- **[docs/privacy.md](docs/privacy.md)**: what is stored, what stays in the visitor's browser, which services receive what, how long each kind of data is kept, how to answer access and erasure requests, and a checklist before going live.
- **Export one person's data**: `GET /v1/admin/conversations/export?subjectId=user:123` returns every conversation of that visitor or user, whatever its age, to answer an access request.
- **Feedback comments are masked** like questions when *Redact personal data* is on, in storage and in the `feedback.submitted` webhook. Before, they were stored as typed.
- **Off-site backups expire**: `offsite-backup.sh` adds a lifecycle rule that deletes copies older than 35 days (`KEEP_DAYS`), so erased data does not live on in old backups, and keeps only the newest upload URL. Run it again to apply.

## 1.0.19

Every document gets semantic search.

- **Documents are embedded in the background**: when embeddings are turned on or the model changes, the server now adds vectors to every stored passage within minutes, including manual and uploaded documents, which are never re-crawled. Passages whose embedding failed (the embeddings service was down) are retried every 5 minutes instead of staying keyword-only until their content changes.
- **No unrelated citations**: when the sources do not answer a question, the assistant no longer cites or describes other pages.

## 1.0.18

Semantic search for free.

- **Local embeddings on the single server**: `install.sh` with `LOCAL_EMBEDDINGS=1` runs a multilingual embedding model (bge-m3 through Ollama, about 1.3 GB of memory) next to the server, so questions match by meaning in any language without an embeddings API or per-use cost.
- **Adding or changing the embedding model now embeds existing documents** on the next sync. Before, unchanged documents were skipped and kept their old vectors (or none).
- `EMBEDDINGS_BATCH_SIZE` (or `batchSize` in models.json) sets how many texts go in one embeddings request (default 64).

## 1.0.17

The console speaks Italian and Chinese.

- **Admin console in Italian and Chinese**: the console follows the browser language, with a language picker in the sidebar and on the sign-in page. Translations live in `apps/server/static/admin/i18n/<lang>.json`, keyed by the English text, and a test fails when a text is added without its translations. Dates use the chosen language.
- **Off-site backups on Oracle Cloud in one step**: `deploy/oracle-cloud/offsite-backup.sh` (run in Cloud Shell) creates a private bucket and a write-only upload URL and hands it to the VM through instance metadata; `backup.sh` uploads each daily backup there. Backup files are now readable by root only.

## 1.0.16

Tested on a real public-sector site.

- **Better matches for questions in Italian, Spanish, French, German and Portuguese**: question words, modal verbs and articles ("posso", "dove", "kann", "puedo", "peux") no longer count as search terms, so "Come posso pagare la TARI?" finds the TARI page without embeddings.
- **Clean page titles**: website, sitemap and page sources drop the site name that most sites add to `<title>` ("Opening hours | Example City" becomes "Opening hours"), using the page's h1 or `og:site_name`. Sources and citations read better; run *Sync* to update existing documents.
- **Website crawls skip broken and private links**: linked pages that answer 404, 410, 401 or 403 are skipped instead of reported as failures (the start page must still load). If more than half of the pages need a sign-in, existing documents are kept, as this usually means the crawler was blocked. `source.synced` reports them as `skipped`.
- **Citations numbered 1, 2, 3 in the widget**: an answer that cites passages 4 and 6 now shows [1] and [2], with the source list in the same order.
- **Plainer answers**: the model formats only text to type or copy as `code`, not dates, times or names.
- **Deployment scripts keep the admin key out of logs**: `install.sh` prints the first admin key only on the run that creates it (later runs point to `first-run.txt`), and the Oracle first-boot log is readable by root only.
- **TypeScript types for the widget API**: the server publishes `/widget/embed-assistant.d.ts`, generated from the widget's own types at build time and compiled in CI, so sites written in TypeScript get `window.EmbedAssistant` and `window.EmbedAssistantConfig` typed. See [examples/spa](examples/spa/README.md).

## 1.0.15

Works on any existing website.

- **Website sources**: a new knowledge source type, `website`, starts from a page and follows links on the same site, under that page's folder (`https://x.example/help/` covers `/help/...`). It honours `robots.txt` (and crawls the sitemaps it lists), `noindex` and `nofollow`, skips images and other assets, drops tracking parameters and stops at *Max pages*. Sites without a sitemap no longer have to be added one page at a time. *Knowledge → Add knowledge → Website*; `type: "website"` in the API.
- **Better matches without embeddings**: a question word now also matches the end of a longer word (`site` finds `website`, `zahlung` finds `rechnungszahlung`), so natural questions find the right passages more often.
- **Console**: Overview shows a *Getting started* checklist (a real AI model, knowledge, an assistant, a widget allowed on a real site, the first questions) until everything is done. The console is usable on phones (scrolling navigation, tables scroll inside their card). Insights no longer prints "null" under Topics.
- **Single-server deployment**: `install.sh` no longer stops on a fresh server, refreshes `docker-compose.yml` and `backup.sh` when run again, and Caddy serves extra sites from `sites/*.caddy`. `DATABASE_URL` in `.env` now really switches to another Postgres. New [`deploy/oracle-cloud`](deploy/oracle-cloud/) creates an Always Free Arm VM from Cloud Shell and installs everything on first boot.

## 1.0.14

Ready for a pilot.

- **Optional reranker**: `RERANK_BASE_URL` / `RERANK_MODEL` (or `rerank` in models.json) reorders the best search results with any `/rerank` endpoint in the Cohere shape (Cohere, Jina, vLLM, Infinity). Falls back to the fused order on errors or after 3 seconds. Used by answers, `search_knowledge`, `/v1/search`, MCP and topics. See [docs/configuration.md](docs/configuration.md#models).
- **Cheaper follow-up questions with Claude**: the conversation so far is now a prompt-cache breakpoint as well as the instructions, and in a tool loop the latest tool results are, so later steps re-read sources from the cache.
- **Measured capacity**: `scripts/loadtest` and a Capacity section in [docs/operations.md](docs/operations.md#capacity). One 4-vCPU instance serves about 400 simultaneous answers before latency grows and had no errors at 1,600.
- **Accessibility**: an axe-core scan (WCAG 2.2 AA) of the widget in light and dark mode now passes. Secondary text contrast went from 3.1:1 to 4.8:1, and Windows high-contrast mode keeps controls outlined.
- **Dependencies**: postgres.js 4, undici 8, @hono/node-server 2, node-html-parser 9. The Docker image runs Node.js 26 (LTS); CI tests Node.js 22 and 26. Node.js 22.19 or later is required.

## 1.0.13

Know what to fix next.

- **Question topics**: *Insights → Topics* groups a period's questions by what people need (by the AI model, or by shared words without one), with per-topic questions, conversations, unanswered, rated-down and handed-off counts, a problem rate, example questions and the closest documents. Topics that go worst come first, and for up to five the model suggests the article to write or fix with an outline. Background job; `POST /v1/admin/insights/topics`, `GET /v1/admin/insights/topics[/{id}]`, audited as `insights.analyze-topics`. See [docs/quality.md](docs/quality.md#topics-and-the-weekly-digest).
- **Weekly digest**: `weeklyDigest` in settings runs the analysis every 7 days and sends the `insights.digest` webhook (summary, top topics, suggestions, console link).
- The job worker only claims job types it has a handler for.
- Topic reports, search logs and unsent images follow the retention policy.

## 1.0.12

Sees what visitors see, and measures what it resolves.

- **Screenshots and images**: visitors can attach up to 4 images to a question (paperclip, paste or drag and drop; `features.attachments` on the widget, off by default). Vision models read them with the question: Claude as image blocks, OpenAI-compatible servers as `image_url` parts (`vision: true` in models.json, `OPENAI_VISION`, `OLLAMA_VISION`). Offered only when the assistant's model can see images; a failover to a text-only deployment replaces them with a note. The widget downscales big images before upload. `POST /v1/conversations/{id}/attachments` (image bytes as the body, type detected from the bytes), `attachmentIds` on runs, `attachments` on user messages, downloads for the owner and admins, thumbnails in console transcripts and the inbox. See [docs/api.md](docs/api.md#images-screenshots) and [docs/security.md](docs/security.md).
- **Search without an answer**: `POST /v1/search` and `EmbedAssistant.search(query)` return the best passages for a query with the visitor's access rules and no model call, for your own search box or article suggestions. Admins test retrieval with `GET /v1/admin/assistants/{id}/search?q=&access=` or *Knowledge → Test search*.
- **Resolution rate** in Insights: the share of answered conversations the assistant resolved on its own (no handoff, no answer rated down, last answer found knowledge), with the counts behind it, plus **searches without results**. See [docs/quality.md](docs/quality.md#insights).
- `GET /v1/admin/models` reports which deployments can see images.
- The widget build fails if a bundle grows past its size budget (guards against pulling a library into the page by accident).

## 1.0.11

Procedures and style.

- **Playbooks**: procedures in plain language (refunds, password resets, troubleshooting) attached to assistants with `playbookIds`. The model sees only names and descriptions and reads the steps on demand with the built-in `open_playbook` tool, so many long playbooks cost little context. `/v1/admin/playbooks`, a *Playbooks* page in the console, versioned with the assistant, run in evaluations, visible in the answer inspector. See [docs/tools.md](docs/tools.md#playbooks).
- **Answer style** per assistant: `style.tone` (neutral, friendly, formal) and `style.length` (short, medium, detailed).
- **Multi-turn evaluation cases**: `history` gives earlier turns, to test follow-up questions and steps in the middle of a procedure. The console takes `User:` / `Assistant:` lines.
- Built-in tool names (`open_playbook`, `remember`, `forget`) are reserved for actions.
- Version history no longer lists fields added by a later release as changes.
- Console: the tool and playbook name fields work in browsers that compile input patterns with the `v` flag.

## 1.0.10

Personal and hands-free.

- **Long-term memory** for signed-in users, opt-in per assistant (`memory`): the model keeps short facts users share across conversations with built-in `remember` and `forget` tools. Users see and erase them in the widget (*What I remember*, in all eight UI languages) or through `GET`/`DELETE /v1/memories`; admins through `/v1/admin/subjects/{subjectId}/memories`. Never for anonymous visitors; masked by `redactPii`, capped at 50 facts per user, included in subject erasure (`deletedMemories`) and expired by the retention policy. See [docs/identity.md](docs/identity.md#long-term-memory).
- **Voice input** in the widget (`features.voice`, off by default): a microphone button dictates the question with the browser's speech recognition; nothing is sent until the visitor sends it.
- Session routes now refuse requests without a session even if the middleware were not mounted (defence in depth).
- Viewing a subject's data needs `conversations:read`; deleting it still needs `conversations:delete`.

## 1.0.9

Change with confidence.

- **Assistant version history**: every save is a numbered version with who saved it, an optional change note and the fields that changed. Compare any version with the live one, restore it (saved as a new version; deleted sources, actions and MCP servers are left out), and **evaluate any saved version** (`{"version": n}` on a run) to see whether a change helped. `GET /v1/admin/assistants/{id}/versions`, `GET .../versions/{n}`, `POST .../versions/{n}/restore` (audited as `assistants.restore-version`). Existing assistants start with their current configuration as the first recorded version.
- **Answer inspector**: *Details* on every answer in the console (transcripts and inbox) shows the passages given to the model, the search query, each tool call with its kind, duration and result, tokens, time to first word, the deployment that answered, the assistant version, guardrail or error, and the event timeline. `GET /v1/admin/conversations/{id}/runs`.
- Evaluation runs record `pinnedVersion`; the console's *Run* panel has a version picker.

## 1.0.8

Ready to operate at scale.

- **Helm chart** (`deploy/helm/embed-assistant`): hardened pods (non-root, read-only root filesystem, no capabilities), startup/liveness/readiness probes, graceful drain, PodDisruptionBudget, optional HPA, Ingress, NetworkPolicy, ServiceMonitor, models config as a ConfigMap, existing-Secret support and an optional separate worker Deployment. Linted and rendered in CI.
- **Zero-downtime `SECRET_KEY` rotation**: `SECRET_KEY_PREVIOUS` keeps stored secrets readable and sessions valid during the switch, and `rotateSecrets.js` re-encrypts every stored secret (with `--dry-run`).
- **Platform API** (`/v1/platform/tenants`, enabled by `PLATFORM_ADMIN_TOKEN`): create tenants with a first admin key, list them with 30-day usage, label them with your own ids and metadata, suspend (widgets, keys, console and MCP stop; data kept), reactivate, issue recovery keys, and delete (only after suspension). Platform actions appear in the tenant's audit log.
- **Operations guide** ([docs/operations.md](docs/operations.md)): deployment, scaling, backups and restore, upgrades, key rotation, tenants and alerting.
- Releases can be published from the Actions tab (*Release → Run workflow*): image `ghcr.io/kukutx/embed-assistant:<version>` and a GitHub release.

## 1.0.7

Safe and measurable answers.

- **Guardrails** per assistant: blocked terms (Unicode-aware, whole words or substrings for scripts without spaces), blocked topics in plain language, moderation of harmful requests (with a supportive message for self-harm), prompt-injection detection, and a streaming answer check that replaces answers containing a blocked term before it reaches the visitor. The classifier runs in parallel with retrieval and fails open. Refusals are recorded per run, counted in Insights and sent as the new `guardrail.triggered` webhook event; `message.completed` carries `guardrail`.
- **Evaluations**: suites of cases (required and forbidden phrases, expected citations, expected behaviour, reference answers scored by a model judge), run in the background job queue without side effects, with per-case results compared to the previous run to show regressions and fixes. Run a suite against another assistant to compare configurations. `/v1/admin/evals`, `/v1/admin/eval-runs`, an *Evaluations* page in the console (import, export, run, results), and *Add to evals* from Insights.
- The MCP `ask` tool now uses the same answer path as the widget: guardrails and agentic knowledge search apply there too.
- Metrics: `ea_guardrail_checks_total`, `ea_eval_cases_total`.
- Insights no longer count refused questions as knowledge gaps.

## 1.0.6

People can step in.

- **Inbox** in the console: handed-off conversations wait there; an agent takes over (or just replies), the AI stops, and replies reach the visitor in real time. Hand back to the assistant, which then knows what the person said, or resolve.
- Conversations have a `mode` (`assistant` or `human`) and an assignee. New: `GET /v1/conversations/{id}/events` (Server-Sent Events, resumable), `POST /v1/conversations/{id}/messages`, `GET /v1/admin/conversations/{id}`, `POST /v1/admin/conversations/{id}/assign|reply|release`, `?handoff=` and `?assignee=` filters, `message.received` webhook for helpdesk bridges. Messages written by people carry `author`.
- Widget: "Maria joined the conversation", replies with the person's name, messages routed to the person, back to the AI on hand-back, in all eight UI languages.
- Fix: run event streams could wait up to 2 seconds for an event that was written while the stream was between reads.

## 1.0.5

Team access.

- **Console users with roles**: owner, admin, editor, analyst and agent, enforced on every admin endpoint from one permission table (new endpoints are closed to read-only roles by default). `GET /v1/admin/me`, `/v1/admin/users`, OpenAPI `x-permission` on every admin operation.
- **Single sign-on with OpenID Connect** for any provider: authorization code flow with PKCE, nonce and state, ID token verification against the provider's keys, invitations linked by verified e-mail then by subject, optional auto-provisioning for allowed domains. Console *Team and sign-in* page; `CONSOLE_SESSION_HOURS`.
- Sign-ins, refused sign-ins and sign-outs in the audit log; audit entries name the person who made each change.
- The console shows only the pages a role may use.

## 1.0.4

Operability and compliance.

- **Audit log**: every successful admin change and every conversation export is recorded with the key that made it, action, target, IP, user agent, request id, trace id and the redacted request body. `GET /v1/admin/audit-log` with filters and cursor paging, an *Audit log* page in the console, the `audit.recorded` webhook event for SIEM streaming, and `AUDIT_RETENTION_DAYS` (default 400).
- **OpenTelemetry tracing** over OTLP, configured with the standard `OTEL_*` variables and off by default: HTTP server spans that continue incoming `traceparent`, agent, retrieval, model (GenAI semantic conventions, token usage) and tool spans, job spans, and `traceparent` on every outgoing request including model APIs. Message contents are never recorded.
- Log lines carry `trace_id` and `span_id`; widget `error` events carry the server `requestId`.

## 1.0.3

Knowledge from more places, and inline embedding.

- **File uploads** to manual sources: PDF (page-aware), Word .docx (headings kept), Markdown (front matter title), HTML, text. Console upload dialog and `POST /v1/admin/sources/{id}/files` (multipart, 20 MB per file). Re-uploading a file replaces it.
- **llms.txt** sources: a sitemap URL ending in `/llms.txt` is read as an [llms.txt](https://llmstxt.org) index.
- The crawler reads PDF and Markdown pages as well as HTML.
- **Scheduled re-sync** of crawled sources (`syncIntervalHours`).
- **Edit sources** (`PATCH /v1/admin/sources/{id}`): name, URL, max pages, schedule, and access tags, which re-tag every stored passage immediately.
- **Inline mode** for the widget: `data-target="#element"` renders the chat inside a page element (help-center pages, app sidebars), always open, without the floating button.

## 1.0.2

Model Context Protocol, both directions.

- **MCP server** at `POST /mcp`: `search_knowledge`, `ask` (grounded answer with citations from an assistant), `get_document`, `list_sources`. Stateless 2026-07-28 revision with header validation, plus `initialize` for 2025-03-26 to 2025-11-25 clients. API keys with the `mcp` scope; their access tags filter knowledge. Origin check and per-key limits.
- **Remote MCP servers as tools**: connect servers in the console or API, cache and refresh their tool lists, expose them as `<server>__<tool>` with argument validation, visitor confirmation (except read-only tools), tool allowlists and signed-in-only mode. The client prefers the stateless revision and falls back to sessions; JSON and SSE responses.
- Admin console: *MCP servers* page with connection status, refresh and tool tester; MCP servers in the assistant form.
- Docs: docs/mcp.md, ADR 0006.

## 1.0.1

Agent capabilities. All additions are backward compatible: new optional fields, new endpoints and new event types.

- **Tool calling** for Claude (official SDK, thinking blocks preserved between steps) and OpenAI-compatible models, through one provider-neutral transcript. Bounded agent loop, JSON Schema validation of every tool call.
- **HTTP actions**: endpoints the assistant can call, with URL templates, encrypted secret headers, HMAC-signed requests (`EA-Signature`), optional visitor confirmation, user-only actions that forward the signed-in user, SSRF protection and a test console.
- **Page tools**: `EmbedAssistant.registerTool()` lets the host page offer functions that run in the visitor's browser; `clientTools` + `POST /v1/runs/{id}/tool-results` for custom UIs.
- **Agentic search** (`search_knowledge` tool) and **query rewriting** so follow-up questions retrieve the right passages.
- **Follow-up suggestions** after answers (`message.suggestions` event).
- **Human handoff**: header button, model tool, conversation flag, summary, `handoff` widget event and webhook.
- **Webhooks** following Standard Webhooks: `conversation.created`, `message.completed`, `feedback.submitted`, `handoff.requested`, `source.synced`. Durable retries, delivery log, secret rotation, test sends.
- **Insights**: questions, answer rate from knowledge, knowledge gaps, unhelpful answers, handoffs, satisfaction, tool usage.
- **Privacy**: optional PII masking (e-mail, phone, card, IBAN) before storage, retention policy (`DEFAULT_RETENTION_DAYS` or per tenant), permanent deletion of conversations, per-visitor erasure, NDJSON export.
- **API keys** with scopes (`admin`, `mcp`), managed in the console.
- Admin console: Insights, Actions, Webhooks and Settings pages; actions, handoff and behaviour options on assistants.

## 1.0.0

First release.

- Embeddable widget: 5 KB loader, lazy chat UI in Shadow DOM, streaming answers with citations, conversation history, feedback, copy, stop, dark mode, mobile full-screen, keyboard and screen-reader support, UI in 8 languages, JavaScript API.
- Server: sessions (anonymous and host-signed users), conversations, runs with resumable SSE, idempotent requests, one active run per conversation, cancellation across instances.
- Knowledge: website and sitemap crawling (SSRF-safe), push API, multilingual hybrid search, access tags enforced in SQL.
- Models: Anthropic (official SDK), any OpenAI-compatible endpoint, offline extractive mode; aliases with failover.
- Admin API and console; usage summary; Prometheus metrics; OpenAPI document.
- Docker image, Compose file, one-click scripts, CI.
