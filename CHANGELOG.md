# Changelog

All notable changes are documented here. The project follows [Semantic Versioning](https://semver.org/); the `/v1` HTTP protocol is backward compatible across 1.x.

## 1.0.43 (Unreleased)

### New

- **Links that read well in answers.** The assistant writes each link with short text that says where it leads, in the visitor's language ("Book an appointment"), never a bare address or "click here" (a screen reader lists links out of context). A link alone in its paragraph, the answer's main action, shows as a button in the site's link colour, in every style and in the dark theme. A bare address that still comes through shows only its site and page (`example.org/booking`, without `https://`, `www.` and parameters), also when read aloud; the link and the copied text keep the full address. Site owners choose the text of a link in **Instructions**. The widget bundle budget is 191.5 KB (958 bytes more).
- **API sources: links cleaned in templates.** In a document template or URL template, `{{field|url}}` reads a field as a link: HTML tags, spaces and entities are removed and a relative address is resolved against the API. Some CMSs wrap a value in list markup (e.g. `/booking?office=<div class="item-list"><ul><li>41</li></ul></div>&amp;service=7`), so the answer can now give the booking link as a working address. Templates without `|url` read as before.
- **API sources: dates day or month first, also inside a text.** The optional setting `config.dateOrder` (`dmy`, the default, or `mdy`) says how a date with the year last is read, so a CMS that writes `01/15/2026` keeps its dates (and "the latest news" can sort them). A date field may also hold the date inside other text, as some CMSs send it (`Thu, 01/15/2026 - 11:40`): the one date there is read, with a 24-hour time right after it; two dates, none or one that does not exist (`31/02/2026`) give no date rather than a guess. Year-first dates with slashes or dots (`2026/01/15`) and the one `<time datetime>` of an HTML value are read too. Settings saved without the field read a value that is only a date day first, as before, and a date inside other text only when it reads one way only (`01/15/2026`, not `01/08/2026`, which gives no date); nothing to migrate (the settings are JSON). The next sync of each API source reads every page in full once (without the API's `ETag`), so dates that could not be read before are filled in. In the console: **Date order** in the API settings (**Day first (31/12/2026)** or **Month first (12/31/2026)**); saving a source from the console stores it.

### Dependencies

- Server: `@anthropic-ai/sdk` 1.14, `hono` 4.13, `@hono/node-server` 2.1.11, `jose` 6.2, `undici` 8.13, `unpdf` 2.2.3, `tldts` 7.6. Tests: `vitest` 5, `happy-dom` 21. CI: `pnpm/action-setup` 6, `actions/upload-artifact` 7, `docker/setup-buildx-action` 4, `docker/setup-qemu-action` 4, `azure/setup-helm` 5. No change in behaviour.

### Fixes

- **Handoff confirmation shown once.** The assistant often repeats the handoff message in its answer, and the widget showed it again in the handoff box, followed by the rating question. When the answer already says the message (spacing, punctuation and case aside), the box keeps only its link (nothing without one), and an answer that says nothing else has no copy or rating buttons. Other answers show the box as before.
- **Handoff texts in the visitor's newest language.** A request made with the handoff button (also the handoff summary for the team and the default team name) took the language of the visitor's last three messages read together, so a visitor who switched from Italian to Chinese got the built-in message in Italian. The newest message that shows its language now decides; short ones ("ok") do not. AI reply drafts in the inbox (and their placeholders) follow the same rule. Messages written on an assistant are still sent as written.
- **Widget: names cut with "…" shown whole on hover.** The person or team answering, in the header ("Ti risponde Ufficio Relazioni c…"), and the name in the line under a message now show the whole name on hover, like the assistant's name in the title; only when it is cut, and screen readers read nothing more.
- **Widget: the AI notice read in its own language.** With the page's own texts for a language the widget does not ship (e.g. `lang: "ar"` with its own `strings`), the AI notice stays in the first language the widget ships while the panel says `lang="ar"`, so screen readers read it with the wrong voice. The description read when the chat opens and the AI tag under each answer now carry the language of their texts (`lang`).
- **Widget: a source number never starts a line.** On narrow screens the end of the word before it (12 characters at most, 2 in Chinese, Japanese and Korean; letters, digits and punctuation only, so an emoji or a symbol is never cut in two or joined) now stays on its line too, with the numbers right after it ("[1][2]", "[2], [3]", four at most) and the punctuation after them, full-width `。` and `，` included; after code, a link or bold text the number keeps only its punctuation, as before. The widget bundle budget is 192.2 KB (738 bytes more).
- **Widget: a person taking over shows at once.** When someone on the team took over a conversation in which the visitor never asked for a person, the visitor saw it only after a reload or their next message. While the chat is open and the page shown, the widget now follows its conversation, so the header ("You're talking to Maria"), the "joined" notice and the person's replies appear at once; closed or hidden, it stops unless a person is asked for or answering, and picks up what came meanwhile when the chat is looked at again. Each open chat holds one conversation event stream, as a request for a person already did; a widget removed from the page follows nothing, also when a load was still under way, and a conversation whose load failed is followed once the visitor asks in it. The server counts these streams apart from answer streams, so chats left open never take an answer's place: `MAX_FOLLOW_STREAMS_PER_SUBJECT` / `MAX_FOLLOW_STREAMS_PER_IP` (default 8 / 500 per server process; one per open, shown chat and one per page waiting for a person, each checking the database about every 4 seconds while idle; raise the IP limit where many visitors share one address). Past them the widget tries again, up to every 30 seconds, and answers still work. The widget bundle budget is 193.2 KB (962 bytes more, 237 of them for the source numbers above).
- **Widget: the open chat above accessibility and cookie widgets.** The open panel used the button's stacking order, so with the `institutional` style (1035, which keeps the button under Bootstrap modals and cookie banners) an accessibility tool's tooltip covered the open chat for a few seconds after each page load, and on phones its button and the cookie badge covered the full-screen chat. The open panel now has its own level, above such widgets in every style: 2147483646 by default (they often use 2147483645), set with `data-z-index-open`, `EmbedAssistantConfig.zIndexOpen`, **Stacking order of the open chat (z-index)** in **Widgets → Edit** (`theme.zIndexOpen`) or the token `--ea-z-index-open`. The button, the hint and an inline chat keep `zIndex` as before, and **Stacking order (z-index)** now sets the button only. Saved widgets need nothing (no value = the default); after a rollback a saved value is ignored. To keep a cookie banner or the site's modals above the open chat, as before, set it to the button's level (1035 with `institutional`). The widget bundle budget is 193.4 KB (195 bytes more), the loader's 18.5 / 7.7 KB gzip (137 / 22 bytes more).
- **Quality tests: the judge's score read in Markdown, and a clear reason when there is none.** A judge model replying `**SCORE:** 4` or `Score: 4/5` was not understood, and the check fell back to key terms saying "no judge model" although there was one. The score is now read in those forms too. When the judge model's call fails, runs out of time or its reply has no score, the key-term check carries `params.judge` (`failed`, `timeout` or `no_score`, detail "judge did not answer"), and the server logs a warning with the run, the case and the reason (never the question, the answer or the reply); the console's results say "(the AI model gave no score)" instead of "(no AI model compared them)", also when the key terms were enough to pass. Without a judge model nothing changes.
- **Docker Compose: `PUBLISH_PORT` for the host side.** In 1.0.42 `.env.example` suggested `PORT=127.0.0.1:8787`, which a source run (`pnpm dev`, seed, migrate) reading the same `.env` refuses (`PORT` must be a number). `PUBLISH_PORT` (e.g. `127.0.0.1:8787`) now sets where Compose publishes the server; `PORT` still does when it is unset, so existing `.env` files keep working. Both compose files (also `deploy/single-server`) now set `HOST=0.0.0.0` and `PORT=8787` in the container: `HOST=127.0.0.1` in `.env` made the server unreachable from outside the container while its health check still passed.
- Tests: every widget mounted by a test is removed after it (one kept following a conversation into later tests and failed CI on a slow runner); the AI tag under an answer is checked against the page's own texts too; the masking speed test fails only when time grows faster than the text, not on a slow runner (it failed a CI run at 4.5 s for a 4 s limit while growing linearly); the streaming tests wait for the "run ended" log line, written just after the run is stored, instead of reading the logs at once (it failed a CI run), and for a run's final event as well as its status (stored just before that event, so a test could read the events in between and failed a CI run).
- Console layout: in AI models the "Use for this alias" box and the order arrows stay in one column on the right, also beside a long model name; Settings → Console look shows logo and accent colour as plain fields side by side, lined up with the fields around them, and "Default" and "Remove logo" as the same kind of button; the weekly digest's hint sits under its box; the account name at the bottom of the menu takes two lines (the whole name on hover); on a phone, wide tables (Knowledge, Quality tests, Webhooks, Audit log, Settings) no longer make the whole page scroll sideways, and the lists of Knowledge, Widgets and Team show each row as a card (like Assistants) instead of squeezing names to a few letters per line.
- Docs: the privacy checklist says where the fixed AI tag is (under every answer, after the assistant's name).
- Docs: a side offset for wide screens only. `data-offset-x` (or `--ea-offset-x`, **Distance from the side**) applies on phones too, where 96px put the chat button near the middle of the screen; theming and the integration guides show the media query to use instead (`@media (min-width: 768px) { [data-embed-assistant] { --ea-offset-x: 96px } }`).
- Texts and docs: the README in Italian too (`README.it.md`), and corrected (bundle sizes, language order, masking list, the console inbox for handoffs); Italian console texts and manuals reworded where they were unnatural or unclear (e.g. «Accedi», «nella tua rete», «Ottenuto»), their examples on `example.com`; English docs quote the console's labels exactly, the knowledge JSON example is valid, a first test set is 10–20 questions and Postgres 15+ everywhere.

### Rolling back to 1.0.42

- **Copy `PUBLISH_PORT` into `PORT` first** (e.g. `PORT=127.0.0.1:8787`) before going back to 1.0.42's `docker-compose.yml`: 1.0.42 ignores `PUBLISH_PORT`, so with `PORT` unset it would publish the server on every interface of the machine. Do it before `docker compose up`; a source run then needs `PORT` back as a number.

## 1.0.42

### Before you upgrade

- **Migration 029 builds an index on `conversations`** with a plain `CREATE INDEX`, which blocks writes to conversations (new chats, handoffs, take-overs) until the migrations commit; it also adds columns to `conversations`, `messages` and `mcp_servers` (short locks, held until then too). On a large `conversations` table, create the index by hand first, under the same name (the migration then skips it):
  ```sql
  CREATE INDEX CONCURRENTLY IF NOT EXISTS conversations_tenant_created ON conversations (tenant_id, created_at);
  ```
  A `CONCURRENTLY` build that fails leaves an INVALID index that the migration would skip: drop it and run the statement again.
- **Status and error codes that changed**, for clients that branch on them ([errors](docs/api.md#errors)):
  - A wrong or revoked admin key: still `401`, with code `invalid_key` instead of `unauthorized` (no key at all stays `401 unauthorized`). An empty key (`Bearer` with nothing after it): `400 bad_request` instead of `401`.
  - Attachment storage full: `507 storage_full` instead of `429 rate_limited` (still with `Retry-After`).
  - An image upload over the size limit: `413 file_too_large` (with `details.limit`) instead of `400`. Other refused uploads stay `400`, with the codes `file_empty`, `file_type`, `file_unreadable` or `files_unavailable` instead of `bad_request`.
  - A reply from an API key or console user that is not handling the conversation: `409 already_handled` instead of `201` (take over first). The key or user handling it keeps it, whatever name it sends. **Conversations an API key took over before the upgrade** do not record the key (1.0.41 let any key reply under the stored name): on those, every key, the one that took over included, must send the same `displayName` with each reply, or take over again. A helpdesk bridge that sends `displayName` only when taking over gets `409` there. A take-over without `displayName`, where 1.0.41 stored the key's label, goes back to that key on its next reply.
  - Admins (not owners) creating, renaming or revoking admin-scope keys: `403` with `reason: "owner_only"` (the console no longer offers it to them). Starting a topic analysis needs `knowledge:write` (`403` otherwise).
  - Text with NUL characters or broken Unicode: `400 text_unstorable` instead of `500`. An unknown time zone on the overview: `400` with `reason: "time_zone"`.
  - A new question while the previous answer is complete but its follow-up suggestions are still being written: accepted (`202`) instead of `409`.
- **Allowed websites with a wildcard host now match.** An entry such as `https://*.example.com` was saved but matched no site; it now lets in every subdomain at any depth (`https://www.example.com`, `https://a.b.example.com`), with the same scheme and port, but not `example.com` itself, nor sites under a public suffix below it (`https://*.amazonaws.com` does not let in `https://bucket.s3.amazonaws.com`). Check your widgets' allowed websites before upgrading and remove wildcard entries you do not want; this lists them:
  ```sql
  SELECT tenant_id, id, name, allowed_origins FROM widgets WHERE EXISTS (SELECT 1 FROM unnest(allowed_origins) o WHERE o LIKE '%*%' AND o <> '*');
  ```
  Other uses of `*` (other than `*` alone) are now refused with `400` and `reason: "origin_wildcard"`, such as `*.example.com` without the scheme, `https://*.com` or `https://www.*.example.com`; a widget that has one must fix it before its allowed websites can be saved again (such entries still match no site). A wildcard on a public suffix, where anyone can have a site (`https://*.co.uk`, `https://*.github.io`, from the Public Suffix List), is refused with `reason: "origin_public_suffix"`; one saved earlier matches no site and raises the `origin_public_suffix` alert. A port must be 1–65535 (`origin_format`).
- **The `private` alias keeps the data on your network, strictly** ([the private alias](docs/configuration.md#the-private-alias)). If an assistant uses it (`SELECT tenant_id, id, name FROM assistants WHERE model_alias = 'private';`), check before upgrading:
  - Only models whose address is on your network serve it: loopback, private and link-local IP addresses (`0.0.0.0` and `::` included), `localhost`, `host.docker.internal`, names without a dot (a container service, unless it is a public top-level domain such as `ai` or `app`) and names ending in `.local` (not with a final dot). Anything else, such as Ollama at `http://gpu.lan:11434`, a `.internal` name or a Tailscale address, no longer serves `private` (it was Ollama whatever its address); with nothing else for it, `private` assistants answer with quotes only and the overview raises `private_alias_missing`. Set `OLLAMA_PRIVATE=true` for a server you know is yours.
  - Claude (`anthropic`) is outside whatever its `baseUrl`, also through a relay or gateway on your network: it serves `private` only with `ANTHROPIC_PRIVATE=true` or, in the console, *Trusted with private data*. Any other gateway on your network that forwards to an outside service counts as on your network by its address: set `*_PRIVATE=false` for it.
  - The OpenAI-compatible server now also serves `private` when `OPENAI_BASE_URL` is on your network (for example vLLM at `http://vllm:8000/v1`); `OPENAI_PRIVATE=false` keeps it out. Each provider has such a setting: `ANTHROPIC_PRIVATE`, `OPENAI_PRIVATE`, `OLLAMA_PRIVATE`, `EMBEDDINGS_PRIVATE`, `RERANK_PRIVATE` (`true` trusts a provider outside your network that your data-protection officer accepted; `false` keeps one out).
  - With `MODELS_CONFIG`: deployments under `aliases.private` outside your network are left out unless marked `"private": true` (a warning at start names them). A file without `aliases.private` now gives `private` assistants quotes-only answers, instead of the `standard` models, and the critical alert `private_alias_missing`.
  - A console connection outside your network that serves `private` is left out of it until it is marked *Trusted with private data*. With `OUTBOUND_ALLOW_PRIVATE_NETWORKS` off (the default) every console connection counts as outside, its address aside, and one at an address it may not call never answers: on your network or another private or reserved range (Tailscale's `100.64.0.0/10` included), or a name that resolves to one (known after its first call); a cloud metadata address whatever the setting. The console marks it *cannot be called*, the overview raises `model_unreachable` for every alias that lists it, and choosing models leaves it out (an alias's fallback, helper tasks, image attachments, the context size). A question on an alias that lists it among others may still try it in its turn, refused before anything is sent, until the circuit pauses it. After upgrading, this lists the ones left out (before migration 032, without the last condition):
    ```sql
    SELECT tenant_id, id, name, base_url FROM model_connections WHERE 'private' = ANY(aliases) AND NOT trusted_private;
    ```
  - The models on your network answer `private` first (the console's before the server's), trusted outside ones after them as failover. A saved order that puts a trusted one first is kept and raises the warning `private_outside_first`.
  - For these assistants, helper calls (rewriting, safety checks, suggestions, handoff summaries), the quality-test judge, the embeddings model and the reranker are held to the first model that can answer `private` now (one paused after repeated failures does not count): one on your network, or a trusted outside one only while it answers first (as failover). So `fast` or `judge` are used only when they are as private (checked at each call, also when one falls back to `standard` meanwhile), search otherwise uses keyword matches only, and topic analysis groups the questions no model may see by shared words here. A question asked under `private` stays private after its assistant moves to another alias. The weekly digest webhook (`insights.digest`) gives only the counts of topics with such questions (`private: true`); the console shows them in full.
  - Only `private` makes this promise (the console says so where an assistant's alias is chosen): other aliases, a site's own included, keep using outside helpers and search models. An assistant on an alias no model serves answers with `standard`, as before, and now raises the critical alert `alias_missing`; so does one on an alias none of whose models this server can call (`private` aside: it answers with quotes only).

### New

- **Who can use the assistant, per widget**: `access` is `everyone` (default, unchanged) or `signed-in`, with an optional sign-in page (`signInUrl`) and message (`signInMessage`); in the console under *Widgets → Edit → Who can use the assistant*. With `signed-in`, anonymous sessions are refused with 403 `sign_in_required` (also those started before the change), signed-in users work as before, and per-IP limits and budgets stay as they are. Visitors who are not signed in still see the launcher; opening it shows a short sign-in screen in their language (8 languages), with a button to the sign-in page when one is set, no input box and no session request, until the page calls `EmbedAssistant.identify()`. The public config carries the three fields. See [identity](docs/identity.md#who-can-use-the-assistant-access-mode).
- **Health and forecast on the overview** (Italian *Stato e previsioni*, Chinese *运行状态与预测*): plain-language alerts for whoever looks after the assistant, each with what it means and what to do, then compact figures: who answered (cloud model, local model or quotes-only mode), how often a model failed and the next one took over, time to the first words, each widget's daily token budget with a projection, storage and, when models have prices, an estimated cost. See [capacity and forecast](docs/operations.md#capacity-and-forecast).
- **`GET /v1/admin/capacity?days=&tz=`**: the same report for scripts, for a period and the one before, with a daily series, per-deployment figures, budgets, storage, cost and alerts as stable codes with parameters (`model_fallbacks`, `failed_answers`, `slow_first_token`, `budget_used_up`, `budget_runs_out_today`, `budget_average_high`, `budget_trend`, `storage_high`, `source_sync_failed`, `search_keyword_only`). `GET /v1/admin/usage` is unchanged.
- **Alert when the search loses its embeddings model**: when the vector search fails (for example the embeddings model is down) the knowledge search still answers with keyword matches only, which until now only the server log said. The capacity report now shows `search_keyword_only` (warning) when it happened at least once in the last hour, with `failures` and `lastAt` and the embeddings model as target; each server process counts its own.
- **Budget projection**: when a widget's budget runs out at today's pace, its 7-day average against the budget and, when use is growing, in how many days the trend reaches it.
- **Optional model prices**: models connected in the console take a price per million input and output tokens (`inputPricePerMillion`, `outputPricePerMillion`), used only to estimate costs per day and for the next 30 days. Without prices the cost is `null`; there is no built-in price list.
- **Alert thresholds** in the environment: `CAPACITY_ALERT_MIN_ANSWERS`, `CAPACITY_ALERT_FALLBACK_PERCENT`, `CAPACITY_ALERT_FAILED_PERCENT`, `CAPACITY_ALERT_FIRST_TOKEN_MS`, `CAPACITY_ALERT_BUDGET_PERCENT`, `CAPACITY_ALERT_BUDGET_DAYS`, `CAPACITY_ALERT_STORAGE_PERCENT` ([configuration](docs/configuration.md#capacity-alerts)).
- **Team name for handoffs**: assistants take an optional `handoff.agentName` (1–80 characters, one line; in the console *Team name shown to visitors*), shown to visitors when the person answering has no name of their own, e.g. *Customer service*. An update that leaves it out keeps the current one; no migration (handoff settings are stored as JSON).
- **Your name for visitors** in the inbox (Italian *Il tuo nome per i visitatori*, Chinese *对访客显示的名字*): prefilled with a console user's own name, remembered in the browser per account, sent as `displayName` when taking over and replying. Anonymous visitors are listed as *Anonymous visitor (3f9a2c)* instead of the raw `anon:…` id, which stays in the tooltip.
- **Server defaults in the settings API**: `GET /v1/admin/settings` returns read-only `serverDefaults` (`retentionDays`, `dailyTokenBudget`; `null` when not set). The console shows them in the empty retention and daily budget fields.
- **Console look per organization** (*Settings → Console look*, Italian *Aspetto della console*): name, subtitle, logo (PNG, JPEG or WebP up to 200 KB, also the tab icon), accent color (text color, hover and dark-theme shades derived for contrast, with a warning when links would be hard to read) and a support contact shown as "Need help? …" in the account menu and on the sign-in page; live preview, applied at once, audited. API: `brand` in `/v1/admin/settings` and `/v1/admin/me`, and the public `GET /auth/brand` for the sign-in page (the organization's look only when the installation has one tenant). Nothing set keeps today's look. Console texts no longer name the product (the MCP example key follows the brand). See [the console look](docs/api.md#console-look).
- **Organization logo as the widget icon, and accent contrast warnings** (*Widgets → Edit → Icon of the button and the header*, Italian *Icona del pulsante e dell'intestazione*): besides the built-in icons and an image at an `https://` address, a widget can show the logo set under *Console look* (`theme.icon: "brand"`), served by this server from `GET /v1/widgets/{widgetId}/logo` (its own content type, `nosniff`, ETag and 304, 5-minute cache, 404 unless the widget shows the logo; nothing else is served there), with a live preview of the button and the header in the form. The public config sends it as `theme.iconUrl` with `icon: "chat"`, so widgets of any version show it; without a logo the chat bubble shows and the form says so. The widget also accepts http images from its own server (development), still only https from other hosts, and shows its built-in icon when an image cannot be loaded (for example, blocked by the page's CSP). Under the widget's accent color, warnings like the console look's: white text on it below 4.5:1, or less than 3:1 against the dark theme's background; the widget now writes black text on mid tones where neither white nor near-black reaches 4.5:1. No migration; on 1.0.41 such widgets show the chat bubble, and saving one there needs another icon. See [widget icon](docs/api.md#widget-icon).
- **Rename API keys**: `PATCH /v1/admin/keys/{id}` `{ name }` and *Rename* under *Settings → API keys*; the name is what the menu shows while signed in with the key.
- **Visitors waiting, on every console page**: their number on the *Inbox* menu item and in the tab title ("(2) …"), for roles that read conversations, checked about every 25 seconds (open tabs share one check; a hidden tab waits until it is shown again). Under the Inbox tabs, an optional sound and browser notification for each visitor who starts waiting (Italian *Suono quando un visitatore si mette in attesa*, *Notifica del browser quando un visitatore si mette in attesa*): off by default, remembered per browser, the notification permission asked only when it is turned on; notifications carry no visitor text.
- **Server version in the console's account menu**, from the public `GET /readyz`, for support requests.
- **Console alert "Search by meaning failed … times in the last hour"** for `search_keyword_only` (Italian *La ricerca per significato non ha funzionato … volte nell'ultima ora*); it asks whoever manages the server to check the embeddings model, which is set in the server's configuration. The overview also counts helper calls moved to a backup model (`helperFailovers`, `helperFailedOver`) apart from the answers.
- **Which model answers first, per alias** (*Build → AI models → Which model answers*, Italian *Quale modello risponde*): arrows change the order of all the models of an alias, those connected in the console and the server's own, and a model of the server's configuration can be left out of one alias (*Use for this alias*); the quotes-only mode always stays last, and an order must keep a model that can answer now (one with its key; otherwise `400 no_model_left`). If a saved order later leaves none while the usual order has one, the usual order answers and the console and the overview say so (`model_order_ignored`). Saved per tenant, applied by every instance like model connections, audited (`model-orders.upsert`, `model-orders.delete`). API: `GET /v1/admin/model-orders`, `PUT` and `DELETE /v1/admin/model-orders/{alias}` with `{ order, unused }` (same permission as model connections). Without a saved order nothing changes. See [models connected in the console](docs/configuration.md#models-connected-in-the-console).
- **Where each model sends the data**: next to each model, *on your network*, *external service* or *external service, trusted as private* (Italian *nella tua rete*, *servizio esterno*, *servizio esterno, autorizzato ai dati riservati*), judged from its address by the rule above and the operator's say (`*_PRIVATE`, `"private"` in `models.json`, a connection's trust); `location` and `trustedPrivate` in `GET /v1/admin/models` and on model connections. The connect form asks the server where an address counts (`GET /v1/admin/model-connections/location?provider=&baseUrl=`), so it shows what saving will check. Each alias also lists its search models and whether it uses them (`search`), and the models `private` leaves out (`dropped`, `problems`). The capacity report and the `private` alias use the same rule.
- **Trusted with private data** (*Build → AI models → Connect a model*, Italian *Autorizzato ai dati riservati*): a connection outside your network (Claude always) may serve `private` only with this box ticked (`trustedPrivate: true`, off by default, recorded in the audit log); otherwise saving is refused with `400` and `reason: "private_external"`, and the form keeps `private` greyed out until the box is ticked. A connection saved earlier that breaks the rule can still be renamed or turned off.
- **Model and website problems on the overview**, also in `GET /v1/admin/capacity`: `private_alias_missing` (critical: assistants on `private` with no model that can answer it answer with quotes only), `alias_missing` (critical: assistants on another alias no model serves, or none of whose models can be called, answer with `standard`; with their names), `private_model_dropped` (a model outside your network listed under `private`; `source` says whether the console or the server's configuration lists it), `private_outside_only` (only trusted outside models are left to answer `private`: from the failure that pauses the models on your network, or the first one with `MODEL_CIRCUIT_FAILURES=0`, until one of their calls succeeds; the *Test* button does not count, saving a connection with another address, model or key starts it afresh), `private_outside_first` (a saved order puts a trusted outside model first for `private`), `model_unreachable` (a console connection whose address this server refuses; `fix` says what helps), `model_order_ignored` and `origin_public_suffix`, each with what to do ([alerts](docs/operations.md#capacity-and-forecast)). `GET /v1/admin/models` lists the same per alias (`problems`).
- **Widget: a fixed AI tag under every answer** (EU AI Act, art. 50): "AI" in the visitor's language (*IA*, *KI*…), as plain text in the line's own style. Under every answer of the assistant, in every preset, a muted line *Assistente virtuale · IA · 11:39* (from the answer's start; a long name is cut). The header shows no tag, because a person on the team may be the one answering; a long name there wraps to two lines, then is cut with the whole name on hover. Every message now has its line under it, the same in every preset and with names in the line's normal weight: the visitor's time (*Tu · 11:39* where the theme shows names), *● Marco · 11:39* under replies by people on the team (never the tag); the names above messages and the person badge are gone; screen readers read "Assistant powered by artificial intelligence" (Italian *Assistente con intelligenza artificiale*) with each answer and as the panel's description when the chat opens. It is not configurable, unlike the disclaimer (`strings` cannot rename or blank it).
- **Widget: a source number keeps the punctuation after it** on the same line ("17 ¹." no longer leaves "." alone on narrow screens).
- **Widget: institutional preset without Titillium Web** (sites that do not load it): the system font, as in the other presets, instead of Tahoma, which looked oversized on Windows.

### Changed

- **Answer language rebuilt**: one table of words, endings and letters per language decides only on clear evidence, so short or mixed messages no longer get a confidently wrong language. When unsure, the model gets no "Answer in" hint and server texts use the language the widget asked for (see the widget's language order below; else the widget's default, else English). Addresses and e-mail addresses are ignored.
- **Handoff only when the visitor asks for a person**: questions about an office, its hours or contacts get an answer; when the assistant cannot help, it offers a person and hands over only if the visitor accepts.
- **New English default handoff text**: "I've passed your request to a member of staff. We'll get back to you as soon as possible." (Italian *Ho inoltrato la tua richiesta a un operatore…*). Earlier default wordings (English, Italian, Chinese, and the customer-support, IT helpdesk and HR template texts of 1.0.28–1.0.40) are still recognized and shown in each visitor's language; the console shows them as built-in.
- **Read-only roles no longer see write buttons** on Assistants, Widgets, Knowledge and Conversations: *Edit* becomes *View*; *New*, *Delete*, *Rotate secret*, *Sync*, uploads and exports are hidden when the role does not allow them.
- **Clearer confirmations**: deleting an assistant lists everything deleted with it (widgets, their conversations, quality tests, version history); deleting a knowledge document or a test question now asks first.
- **Errors in plain words**: known API error codes show a translated sentence (plus the server's detail for invalid values, conflicts and permissions); unknown codes keep the server's text; an unreachable server says so. On the overview only a 404 from `/v1/admin/capacity` hides *Health and forecast*; other errors are shown there.
- **Evaluations are now *Quality tests*** in the console: *test sets* of *questions*, "got worse" / "now passes" instead of regression / fixed, plain wording for reference-answer scores. Earlier-conversation lines also accept the console language's prefixes (*Utente:*, *用户：*).
- **Masked personal data in console transcripts reads by type** ("[e-mail hidden]", "[tax ID hidden]"…, translated) instead of the raw markers. The masking option now names tax codes and VAT numbers; it stays off by default.
- **Budget wording**: *Daily token budget per widget* in Settings, with hints saying each widget counts its own use and answers only with quotes and links until midnight UTC once it runs out; the widget field shows the value from Settings instead of "server default".
- **New blank assistants** and Quick setup's *Something else* start with a short, editable AI disclaimer (AI Act art. 50). Existing assistants are unchanged.
- **Console texts**: Italian plurals; no untranslated "deployment" or "time to first token"; no technical jargon in hints; Italian texts and the public-services template no longer assume a municipality; US spelling; the upload hint lists CSV and JSON; the model's on/off checkbox says what it does.
- **Docs**: `knowledge.md` uses a generic news API example; `privacy.md` and the user guides follow the new labels.
- **API: stable codes for clients** (all additive, see [errors](docs/api.md#errors)): validation details carry `code`, limits and a `reason` for the server's own rules; 403 carries `{ permission, role }`; 409 carries `details.reason`; a wrong or revoked admin key is `401 invalid_key` and an empty one `400`; model, webhook and MCP tests, `api` source tests, MCP servers (`lastErrorCode`), knowledge uploads and evaluation checks return codes; uploads use `file_empty`, `file_type`, `file_unreadable`, `files_unavailable`, `413 file_too_large` (`details.limit`) and `507 storage_full`; a refused user token says why (`details.reason`). Upstream answers (which may echo secrets) are no longer in API errors, stored MCP errors, tool tests or run traces, only in the server logs, with key-like strings hidden there too.
- **Verified answers import** computes the new answers' vectors first and then saves the valid rows in one short transaction (unchanged answers are not embedded again), and lists the others with their file line (`errors`, `skipped`; `firstLine` or `items[].line`); a binary file is refused with `400 file_binary`. The console sends each row's line and names the rows left out, and the row with characters that are not text, in its own words.
- **Inbox *Waiting* lists the visitor who has waited longest first**, in the server's order across pages (`sort=waiting_oldest`), each with how long ("waiting for 12 min", from `waitingSince`, so a request handed back counts from the hand-back). The waiting count on the menu and in the tab title counts every page (shown as "1000+" beyond 1,000).
- **Conversations CSV export names who wrote each message**: *Visitor*, *Assistant* or the person of the team ("Maria (team)"), from the export's `author`.
- **Inbox API: waiting time, order and authors**: admin conversations carry `handoffReleasedAt` and `waitingSince` (from the last hand-back without closing, else from the request; `null` when nobody waits), and `GET /v1/admin/conversations?handoff=waiting&sort=waiting_oldest` lists the longest waiting first across pages (`sort` defaults to `recent`, the order so far). After a hand-back, asking again keeps the visitor's place: `handoffRequestedAt` becomes the hand-back time (`handoffReleasedAt` is cleared, `handoffReason` stays) and `handoff.requested` is always sent. After a resolve, asking again is a new request: it waits from then (`handoffRequestedAt` moves to it, with the new reason) and always sends `handoff.requested`. Asking again while still waiting keeps the visitor's place and the first reason (`handoffRequestedAt` and `handoffReason` stay); the team is notified again (`handoff.requested` with the same `requestedAt` and `reason`) at most every 10 minutes, counted from the last notification. While a person handles the conversation, asking again changes nothing. The conversations export gives each message `author`: `{ type: "human", name }` for a person's reply, else `null`.
- **Helper calls count**: their tokens are in each run's usage, the daily budget and cost, and their failovers apart (`helperFailovers`).
- **Answers that only quote the sources say why** (`message.mode`, also in `GET …/messages` after a reload), and a message being written names its run (`runId`); `GET /v1/conversations/{id}` names the answer in progress (`activeRunId`).
- **Template texts in every language**: the handoff and refusal texts of built-in defaults and templates are stored in English whatever language the console showed them in, and each visitor gets them in their language (also texts stored that way by earlier versions, and the 1.0.41 wording of the public-services template). A template text with no English version of its own is stored as written, so its wording is kept. The assistant editor sends a stored text back unchanged unless it was edited.
- **Personal-data masking covers every prompt**: with masking on, what models get is masked in one place: the visitor's text, replies from people on the team (they often repeat the visitor's details), the page context (address, title, attributes), memory facts, attached files (names and text) and what page tools return, also those saved before masking was turned on; the assistant's own answers and action and MCP results stay as they were. This holds for every prompt: console previews, evaluations (answers and the judge) and the MCP `ask` tool now too (until now they sent the question as typed), as well as query rewriting, follow-up suggestions, handoff summaries and reply drafts. Masked too: a detail joined to other text by `_`, `-`, `.` or `/` (`RSSMRA80A01H501U_doc.pdf`), glued to its label (`tel3331234567`) or, shaped like a phone number, to a short word such as `al` or `nr` (`al3331234567`; an IBAN to any word), written with no-break or thin spaces, Unicode dashes or full-width digits, spaced or boxed (`R S S M R A…`), or split by one line break (card numbers too); phone numbers with `39` or `0039` and no `+`; each phone number in a run of more than 15 digits (`3331234567/0612345678`); a card number anywhere in a run of digit groups; e-mails with accented letters or other alphabets; a detail URL-encoded twice in a page address. Fewer false positives: a bare number right after a reference word (`pratica n. 12345678`, `protocollo`, `fattura`, `CIG`, `order`…, plurals and lists too) or a technical word for IT and industry (`S/N`, `seriale`, `part number`, `lotto`, `asset`, `cespite`, `firmware`, `versione`, `model`, `incident`…) stays unless a phone word is nearer or it is shaped like an Italian phone number (also after a short number: `modello 730 [phone]`) or it passes the card check, and after `numero` or `n.` an international number with `00` is masked; codes with letters glued to digits stay (`CIG ZA03123456`); years and ranges (`2025-2026`), dates, times, amounts (`1.234.567`, `€ 12.500`, `1.000-2.000`), IPv4 addresses, version numbers, references with a year (`2024/0012345`), ISBN/EAN codes and image names (`logo@2x.png`) stay; in page addresses and titles a number counts as a phone number only when written like one (after `+`, after `00` and a country code, or in groups) or after a phone word. Only the file text that fits in the prompt is masked.
- **No action runs with a masked detail**: with masking on, or while the conversation still holds a placeholder from when it was on, an action, MCP tool or page tool called with `[email]`, `[phone]` or another placeholder in its arguments is not run, also when the model writes it another way (`[e-mail]`, `[tax_id]`, `[phone number]`, `[telefono]`, `[CF]`, `[tel]`, `[your email]`, `[EMAIL_1]`, `[email hidden]`, `[REDACTED: email]`, `[omesso]`, `[IT_FISCAL_CODE]`, `[redacted]`, HTML entities, URL-encoded…) or the page, a file or memory holds one; the model is told the detail was hidden for privacy and points the visitor to the official form or channel. Square brackets count (Markdown only where Markdown puts it: link text, a reference id and a definition with an address, so `[tel]: …` mid-line and `[email]: x` are refused); `<email>`, `{{email}}` and Markdown links are ordinary text, and so is everything when no placeholder is in play.
- **The model name hint follows the kind of server** in the connect form (a Claude model name for Anthropic, `gpt-5-mini` for OpenAI, `llama3.3` for Ollama…).
- **Deleting a source, action, MCP server or playbook** saves a new version of each assistant it is taken off, with who deleted it and a note, instead of crediting the change to the next person who saves. The console's version history shows these notes in its language.
- **Search questions are masked for the search models**: with masking on, `/v1/search` and the help center send the masked question to the embeddings model and the reranker, as answers already did; the keyword search still matches the visitor's own words.

### Fixes

- **Docker Compose with `PORT=127.0.0.1:8787` in `.env`**: the server stopped at start-up (`PORT` reached the container as an address, not a number). Inside the container the server now always listens on 8787; `PORT` in `.env` sets only the host side, so `PORT=127.0.0.1:8787` keeps the server reachable from this computer only.
- **A draft's unfilled parts could reach the visitor**: *Send* now asks first while parts of an AI draft in square brackets are still in the reply (`[check: …]` notes, masked data such as `[email]`), and selects the first one. The API returns them in `toFill`.
- **Console, found in a usability review**:
  - In the inbox, opening another request with text in the reply box (typed or drafted) now asks first instead of dropping it; *Your name for visitors* moved above the box and shows the name visitors see when it is empty.
  - *Try* on Widgets opens the chat in the widget's language, or the console's (it was in English).
  - Removing a start-screen link, removing the console logo and *Default* for the console colour now count as unsaved changes.
  - New API keys default to the narrower scope (*Knowledge for AI tools (MCP)*).
  - Changing a person's role asks first, since it signs them out.
  - New website sources refresh daily by default, as the manual recommends.
  - The quality-test form starts with the question.
  - Erasing a visitor's data uses one verb in the form and in its confirmation.
- **Draft with AI after the team's own reply answered the same message again**: when the team wrote last, the console asks whether to draft a follow-up (for example after "let me check"); over the API that is a 409 `no_new_visitor_message` without asking the model, unless `?followUp=true`.
- **`pnpm --filter @embed-assistant/server openapi` left out 7 route groups** (memory, search, help center, model connections and order, quality tests, playbooks, platform): it kept its own list of routes. The server and the command now register routes through one function, so the printed document matches `/openapi.json`.
- **Visitors saw the label of an admin API key** as the name of the person answering ("Ti risponde seed", "Scrivi a seed…") when someone signed in to the console with a key took over or replied. The name is now the `displayName` sent, else a console user's own name (never their e-mail address), else the assistant's `handoff.agentName`, else a default in the visitor's language (*Operatore*, "Support team", *Equipo de atención*, *Équipe d'assistance*, *Support-Team*, 人工客服). A key label stored by an older release is replaced on the next reply from that key. See [the name visitors see](docs/tools.md#the-name-visitors-see).
- **The widget's input box shows the full name** of the person answering when it fits (up to 20 characters: "Scrivi a Maria Rossi…") instead of the first word only ("Scrivi a Ufficio…"); a longer name gives a generic text in 8 languages ("Scrivi all'operatore…", "Write to the support team…").
- **Who is handling a conversation no longer depends on the name visitors see**: a console user is identified by their account, an API key by the key and the name it took over with. Two helpdesk bridges without a `displayName` (both shown as the team name) get 409 from each other again instead of taking over silently, and a key can take back a conversation it took over under 1.0.41 (where its label was stored as the name). The 409 message is in plain words ("Maria is already handling this conversation"); in the console, *Take over* or a reply then names who has it and asks whether to take it over anyway (Italian *… sta già seguendo questa conversazione. Vuoi prenderla in carico comunque?*); *Take over anyway* takes it with `force` and sends the reply. `?assignee=me` also works for API keys.
- **Resolving a request, or handing it back, before anyone wrote left the visitor waiting**: the widget kept showing "Waiting for an operator". It now tells the visitor, also after a reload, in their language (8 languages): resolved, "Your request has been closed. You can keep asking the assistant." (no longer waiting); handed back, "The assistant is answering again. Your request is still in the queue: a person can still reply here." (still waiting, as a colleague can pick it up). The public conversation (and its `conversation.updated` event) carries `handoffEnded`: `resolved`, `released` or null. In the inbox, a hint under the buttons explains that *Hand back to assistant* puts the request back in *Waiting* while *Resolve* closes it.
- **Time zones are IANA names only** (`Europe/Rome`, `UTC`): `tz` on `/v1/admin/overview` and `/v1/admin/capacity` and an assistant's `style.timeZone` refuse UTC offsets such as `+02:00` (the database reads them with the opposite sign, so days were split differently) with a clear validation message; an unknown zone on the reports now gives 400 instead of silently using UTC. An offset saved earlier in an assistant's style is ignored (the visitor's time zone applies) and the rest of the style is kept.
- **Signed-in users only, in streams too**: when a widget becomes for signed-in users only while a visitor is chatting, the answer's stream, the stream that follows a person, their reconnects and messages to the person now show the sign-in screen instead of a generic error, endless retries or a silent stop; keyboard focus moves to that screen.
- **Widget: an answer still being written after a reload** is followed again with *Searching…* and the text as it comes (1.0.42 servers name its run on the message, `runId`); with older servers it reads "Still being written…" and is checked every few seconds until it shows. A question asked meanwhile waits ("Waiting for the previous answer to finish…") and then goes, instead of failing with a conflict error; no answer bubble is ever empty. The next question can be asked while the follow-up suggestions are written: it waits only when the server still holds the previous run, and late suggestions are dropped. What the page already received before the reload (`onEvent` tool and handoff events, `onMessage`) is not sent to it again. Page tools run once, in one page: the page that asked or, once it is gone (closed, reloaded, a link clicked mid-answer), one other page following the answer, for the calls no page has started; a started call is not run again (the assistant is told its outcome is unknown, once), also when several tabs write to the browser at once (one short-lived record per call, kept in `localStorage` also with `storage: "session"`), and one the server already answered is not run. A page kept in the back/forward cache counts as gone and stops waiting to take over; shown again, it follows the answer as after a reload, and a tool it was still running sends its own result.
- **Widget: files the server does not take** say why in the visitor's language (empty, unreadable or password-protected, unsupported type, too large, attachment space full, no files in this chat): the file stays in the tray with the reason and the question is not sent. Codes `file_empty`, `file_unreadable`, `file_type`, `file_too_large`, `storage_full` (507), `files_unavailable`, and the English messages of older servers. *Retry* on a failed answer sends its files again; the attach button goes when the chat takes no files. A stored file that cannot be downloaded says so, an image that cannot be loaded reads "Image not available".
- **Widget: a refused user token** (expired, wrong secret, lifetime over one hour) shows the sign-in screen on widgets for signed-in users (403 `sign_in_required` with `details.reason`, or 401 from older servers) and writes the reason in the browser console; open widgets go on anonymously with the same warning. What the widget keeps in the browser belongs to one identity: `identify(null)` after a signed-in user or such a fallback, or a session for someone else (another user, another refused user told apart by the token's unchecked `sub`, or a later page that identifies nobody), starts over with a new anonymous id and none of the previous conversation, request or notices, also what other tabs still write after a sign-out or another user's sign-in. `identify()` called while a session is being started replaces it; called again with a new token function, it keeps the chat and the request for the same user and clears them, also mid-answer, for another one. The same user identified a moment after the page loads keeps them: with a signed-in user's state in the browser, the widget waits up to 3 seconds for `identify()` before it starts a session, loads nothing kept before then, and sends a question asked meanwhile as the visitor who is known then.
- **Widget: replies from a person while the chat is closed**, or after the visitor moved to another page of the site, show a badge with their number on the chat button, read out by screen readers and cleared when the chat opens; while a request is open, the loader starts the chat UI on each page to follow it. The request box (with its link) and "[name] joined" stay in place after a reload, and after about 2 minutes of waiting one line says the visitor can keep asking the assistant (once, also with two tabs open). Pages stop following a request 24 hours after its last message or change (page views do not count), or when the server says its conversation is gone or not this visitor's (not after a network error or a page the server refuses); widgets for signed-in users wait for `identify()` first, and the badge waits until the session confirms the request is this visitor's. Notices are kept once per event, so a person joining again is kept again.
- **Widget: "Connection lost, retrying…"** while an answer streams and the browser is offline, reconnects keep failing or the stream stays silent for 45 seconds; it goes once the answer flows again.
- **Widget: one language order everywhere**: `data-locale`, the widget's default language (the console's texts are written in it), the page's `<html lang>`, the browser's, for the button, the chat, dictation and the language sent with the session and each question. Right-to-left languages turn the panel also when the widget has no texts for them (Arabic texts are not included: the next language in the list is used).
- **Server races**: two simultaneous take-overs could both win, and a reply could land after a hand-back it did not see; take-overs, replies and hand-backs of one conversation now happen one at a time. Two settings saved at the same time both stay. A reply from an API key or person not handling the conversation is refused with 409 `already_handled` (take over first); one key is one handler, so the same key may answer with another `displayName` (visitors see the new name) and, without one, keeps the name it showed. After a rollback to 1.0.41 and back, a key id kept from before is no longer trusted.
- **Server: the next question is accepted once the answer is complete**, while follow-up suggestions are still being written (it was refused with 409 until they were); stopping that run keeps the answer.
- **Server: a visitor who types a request for a person** ("operatore", "talk to a human"…) is handed over also when the extractive mode answers (no language model, budget used up, or every model failed).
- **Server, smaller fixes**: a model stream that stops for `MODEL_STALL_TIMEOUT_MS` (default 25 s) ends instead of hanging; text with NUL characters or broken Unicode is refused with 400 `text_unstorable` instead of a 500; an unknown time zone on the overview is a 400; open event streams end when the widget stops accepting the visitor; `Vary: Origin` and CORS headers on every public answer, downloads and errors included; lowercase IBANs and the text of attached files are masked when masking is on; one-off answers (console test, MCP `ask`, evaluations) give the model the handoff text in the visitor's language, like chat runs; language detection covers more languages and scripts; the sign-in brand counts only active organizations, answers weak ETags and links its logo (`logoUrl`, `GET /auth/brand/logo`); admins can no longer create admin-scope keys (owners only); starting a topic analysis needs `knowledge:write`; static files are served also when their folder is configured with a trailing slash; the widget config and logo read and check the organization's logo at most every 30 seconds per instance (a new logo shows at once on the instance that saved it, within 30 seconds on the others).
- **Answers in the visitor's language, also for languages close to the site's**: Romanian, Albanian, Tagalog and Polish are recognized from their words and letters, Bengali, Punjabi, Sinhala and Tamil from their scripts, and the model is told to answer in them (Romanian questions on an Italian site were answered in Italian). Short Italian questions with *o*, *a* or *in* ("TARI o IMU?") are no longer taken for Portuguese.
- **A light brand colour stays readable**: with an accent such as yellow or light green, the console's links, focus rings, selected borders and chart bars, and the widget's focus rings (the chat button's halo follows the ring's shade), use a darker shade of it (in the dark theme a lighter one) instead of the colour itself, at least 4.5:1 on every console background where they appear (pages, panels, the menu, notices and chat bubbles, the selected item, tinted warnings); buttons and other fills keep the exact colour. The default blue's links are a shade darker for the same reason.
- **Built-in handoff text in the usual words of each language**: *Ho inoltrato la tua richiesta a un operatore*, *已将你的请求转给人工客服*, *He pasado tu solicitud a un agente*, *J'ai transmis votre demande à un conseiller*, *Ich habe Ihre Anfrage an einen Mitarbeiter weitergeleitet* (English unchanged). Assistants that stored the earlier wording, or the new one in any language, still get the text in each visitor's language.
- **Base answering rules** (every assistant): a request for a person in any language or wording hands over at once; earlier answers are not "corrected" only because the current passages do not repeat them; conditions and limits in the sources (who can use a service, exceptions) are mentioned when they change the answer; with masking on, the model is told that placeholders such as `[email]` are intended, so it no longer tells visitors their address "is missing".
- **Widget, smaller fixes**: a counter near the 4,000-character limit and a notice when pasted or dictated text was cut; a second loader tag for another widget is ignored with a console warning; Markdown images become a link named by their text (never loaded; only the text for addresses such as `data:`), and link addresses with parentheses stay whole; without a disclaimer set, the widget shows its own short notice in the visitor's language; quotes-only answers (`message.mode` `quotes_budget` or `quotes_fallback`) carry a short note saying so, also after a reload; the question box and the help search use at least 16px on touch screens and phones, so iOS Safari no longer zooms the page when they are tapped; an answer with no text (a typed request for a person in the extractive mode) shows only the request box, with no empty bubble or copy button; after a reload, an answer not started yet is followed with the conversation's `activeRunId`. 17 new widget texts in 8 languages.
- **Console, smaller fixes**: the sign-in page shows the logo from `logoUrl` (the inline `logo` still works); invalid JSON in a playbook action's test arguments marks the field like other forms; *Analyze the last 30 days* in Insights shows only to roles that may start it; invalid fields are marked by the stylesheet instead of an inline color; the audit log names model tests, model lists, source tests and answer imports (`model-connections.test`, `model-connections.list-models`, `sources.test`, `answers.import`).
- **Console, allowed websites**: a line such as `*.example.com` (or `*.example.com/help`, whose path is dropped) gets `https://` added like other lines (it was refused as a wildcard without a scheme), and the hint shows the wildcard form. Each *Use for this alias* box under *Which model answers* names its model for screen readers (*Use llama3.3 for this alias*).
- **Masking was slow on long text** (also in 1.0.41): the e-mail pattern took seconds on a long run of letters, digits or dots (tens of thousands of characters, as in a long file), holding up the run; every masking pattern now takes time in proportion to the text, and only the file text that fits in the prompt is masked.

### Migrations

- `027_widget_access`: `access`, `sign_in_url` and `sign_in_message` on `widgets` (existing widgets stay open to everyone).
- `028_connection_prices`: optional prices per million input and output tokens on `model_connections` (two nullable columns, no table rewrite).
- `029_handoff_identity`: `assignee_key_id` and `assignee_key_at` (the API key that took a conversation over, and when) and `handoff_released_at` (when the team last handed it back) on `conversations`; `last_error_code` on `mcp_servers`; `run_id` and `answer_mode` on `messages` (nullable columns, no table rewrite); an index on `conversations (tenant_id, created_at)` for the overview.
- `030_console_brand`: `console_brand` (JSON, default `{}`) on `tenants`.
- `031_model_order`: a new table `model_orders` (per tenant and alias: the order and the server deployments left out).
- `032_connection_trust`: `trusted_private` (boolean, default `false`) on `model_connections`.
- `033_handoff_notified`: `handoff_notified_at` (nullable) on `conversations`: when the team was last notified of a request for a person.

### Rolling back to 1.0.41

Migrations 027 to 033 only add columns, one index and one table, so going back to the 1.0.41 image is safe: its migration runner ignores the newer applied versions and it ignores the new columns. While on 1.0.41: **widgets for signed-in users only are open to everyone again**, and **assistants on `private` lose this release's protection**: `private` is Ollama whatever its address (or, with `MODELS_CONFIG`, whatever `aliases.private` lists, and `standard` without it), plus every console connection that lists it, and helper calls, the judge, topic analysis and search use their usual models (keep both in mind before rolling back; the trust marks of migration 032 are ignored); model prices and the capacity report are not used, API keys are told apart by name again (coming back, take-overs made meanwhile are recognised by name), answers do not store their run or quotes-only note, a request resolved or handed back before anyone wrote shows "Waiting for an operator" again, a visitor who asks again while waiting goes back to the end of the queue (1.0.41 ignores `handoff_notified_at`), the console shows its standard look, saved model orders are not applied (each alias uses the usual order), and allowed websites with a wildcard host match no site again. The stored values stay and apply again when you come back to 1.0.42, except a team name (`handoff.agentName`), which 1.0.41 drops when the assistant is saved.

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

- **Screenshots and images**: visitors can attach up to 4 images to a question (paperclip, paste or drag and drop; `features.attachments` on the widget, off by default). Vision models read them with the question: Claude as image blocks, OpenAI-compatible servers as `image_url` parts (`vision: true` in models.json, `OPENAI_VISION`, `OLLAMA_VISION`). Offered only when the assistant's model can see images; a failover to a text-only deployment replaces them with a note. The widget downscales big images before upload. `POST /v1/conversations/{id}/attachments` (image bytes as the body, type detected from the bytes), `attachmentIds` on runs, `attachments` on user messages, downloads for the owner and admins, thumbnails in console transcripts and the inbox. See [docs/api.md](docs/api.md#images-and-files) and [docs/security.md](docs/security.md).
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
