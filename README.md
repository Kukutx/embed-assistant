# m-ai-a

**English** · [Italiano](README.it.md)

A self-hostable AI assistant you can add to **any** website or web app with one script tag: help center, product guide, onboarding helper, internal tool, or anything else you point it at.

It is built to be generic and boring to operate:

- **Any site, any stack.** One `<script>` tag (or `window.MAiAConfig`). The UI lives in a Shadow DOM, so it never clashes with your CSS or framework. No adapters to maintain.
- **Any model.** Claude via the official Anthropic SDK, any OpenAI-compatible endpoint (OpenAI, Azure OpenAI, vLLM, LiteLLM, LM Studio, Ollama…), and a built-in offline mode that answers by quoting your docs. Assistants use *aliases* with automatic failover, so you can switch vendors without touching anything else.
- **Grounded answers with citations.** Crawl a website or sitemap, or push documents from any system over HTTP. Hybrid search (multilingual keyword search, plus vectors when you configure embeddings, plus an optional reranker). **Verified answers** written by your team take precedence, and a wrong answer can be corrected from the conversation it appeared in.
- **Knows who is asking, safely.** Your backend signs a short JWT; the assistant only searches knowledge that user may read. Filtering happens in SQL before the model sees anything.
- **One dependency.** Besides the Node.js server, only Postgres (with pgvector). No Redis, no queue service. Multi-instance safe.
- **Takes actions, not just answers.** Call your HTTP APIs as tools (signed requests, optional visitor confirmation), run functions in the visitor's page (`MAiA.registerTool`), and hand the conversation to a person with a summary. Write **playbooks** (procedures in plain language) that it follows step by step, and pick its tone and answer length. See [docs/tools.md](docs/tools.md).
- **People can step in live.** Handed-off chats wait in the console inbox; an agent takes over (with an AI-drafted reply to edit if they want one) and the visitor sees their replies instantly, then hands back to the AI. Helpdesks can do the same through the API and webhooks.
- **Speaks MCP both ways.** Other AI tools (IDE agents, desktop assistants) can search your knowledge and get grounded answers through `/mcp`; assistants can use the tools of any remote MCP server. See [docs/mcp.md](docs/mcp.md).
- **Fits into your systems.** [Standard Webhooks](https://www.standardwebhooks.com/) for conversations, answers, feedback, handoffs, syncs and audit entries; scoped API keys; NDJSON export.
- **Guardrails and evaluations.** Refuse blocked terms and topics, harmful requests and prompt-injection attempts, and stop answers that mention what they must not. Test suites score answers (required phrases, citations, expected behaviour, a model judge against reference answers) and flag regressions after every change. A *Try it* chat beside the assistant editor answers with unsaved settings, so a change is checked before visitors see it. Every save of an assistant is a version you can compare, evaluate and restore, and every answer can be inspected (passages, tools, timings, tokens). See [docs/quality.md](docs/quality.md).
- **Learns where it falls short.** The console opens on the outcomes that matter (conversations, resolved by the assistant, handed to a person, unanswered questions, helpful ratings) against the previous period, with what needs a person. Insights show the share of conversations the assistant resolved on its own, top questions, knowledge gaps, searches that found nothing, unhelpful answers, handoffs and tool usage. **Topics** group questions by what people need, rank the groups that go badly, and suggest the article to write or fix; a weekly digest can send this to your team.
- **Team access with single sign-on or the console's own accounts.** People sign in to the console through any OpenID Connect provider (Entra ID, Google, Okta, Auth0, Keycloak…), or with e-mail, password and two-step verification (an authenticator app or a passkey), and get a role: owner, admin, editor, analyst, agent or viewer (statistics only). See [docs/access.md](docs/access.md).
- **Ready for operations teams.** Docker Compose or a hardened Helm chart for Kubernetes, zero-downtime `SECRET_KEY` rotation, a platform API to create, suspend and delete tenants, audit log of every admin change (streamable to a SIEM), OpenTelemetry tracing with GenAI conventions, Prometheus metrics, request ids and structured JSON logs. See [docs/operations.md](docs/operations.md).
- **Remembers signed-in users, if you want it to.** Opt-in long-term memory keeps facts users share (language, plan, preferences) across conversations; users see and erase it in the widget. See [docs/identity.md](docs/identity.md#long-term-memory).
- **Reads files and screenshots.** Visitors can add a PDF, Word or text file, or paste a screenshot of an error, with the "+" button (optional). Files are read as text, so any language model can use them; images go to vision models (Claude, GPT, or local ones like Qwen-VL).
- **Help center tabs.** Optionally, the panel gets Home, Messages and Help tabs: Home leads to a new or ongoing conversation, Messages lists past ones, and Help lets visitors browse, search and read your knowledge as articles. The default stays a single chat.
- **Voice input.** An optional microphone button dictates questions with the browser's speech recognition.
- **Search without chat.** `POST /v1/search` (or `MAiA.search()`) returns the best passages for a query with the same access rules, for your own search box.
- **Privacy built in.** Optional masking of e-mails, phone numbers, Italian tax codes and VAT numbers, card numbers and IBANs before storage, retention policies, and per-visitor erasure.
- **Open protocol.** Versioned HTTP + Server-Sent Events API with an OpenAPI document. Build your own UI, bot or integration in any language.

## Use cases

The same server, widget and API serve very different sites; what changes is the knowledge, the assistant's settings and the widget's look. **Assistants → New assistant → Start from** offers a tested template for each common use (in English, Italian and Chinese), and `GET /v1/admin/assistant-templates` returns them for your own tooling:

| Template | For | Typical questions |
|---|---|---|
| Customer support | SaaS products, apps, subscriptions | plans and billing, sign-in, fixing a problem |
| Online store | shops and marketplaces | shipping, returns, sizes, order status |
| Developer docs | APIs, SDKs, open-source projects | authentication, limits, code examples |
| IT helpdesk | internal IT, employee self-service | VPN, devices, passwords, software requests |
| HR and policies | people teams, employee handbooks | leave, expenses, benefits, onboarding |
| Public services | public bodies, utilities, transport, nonprofits | opening hours, how to apply, fees, deadlines |
| Education | universities, schools, online courses | enrolment, exams, deadlines, campus services |

Templates only fill in instructions, texts, answer style, handoff, blocked topics and, where the use calls for it, masking of personal data and prompt-injection protection; you can change everything afterwards, or start blank for any other use.

**Try them all:** `docker compose exec server node dist/cli/seed.js --demo-gallery` (`pnpm seed --demo-gallery` from source; the quick start runs it for you) adds seven fictional sites, one per template, each with its own knowledge, assistant, widget theme and evaluation questions, and prints one link to `/demo` where you switch between them. Run their evaluation suites in the console to see how each use case scores with your model.

> Status: 1.0. The `/v1` API only ever adds fields. See [CHANGELOG](CHANGELOG.md).

## Quick start (Docker, about 2 minutes)

```bash
git clone https://github.com/Kukutx/m-ai-a.git
cd m-ai-a
./scripts/quickstart.sh
```

The script creates `.env` with a random `SECRET_KEY`, starts Postgres and the server, and prints:

- an **admin key** for the console at `http://localhost:8787/admin/`
- a **demo page** at `http://localhost:8787/demo?widget=wgt_…`, and a **demo gallery** link that switches between seven example sites (SaaS support, online store, developer docs, IT helpdesk, HR, public services, education)
- the **embed snippet** for your site

It works without any API key (offline quoting mode). For full AI answers, connect a model in the console under *AI models* (a Claude or OpenAI key, or your own Ollama or vLLM server), or add `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `OLLAMA_BASE_URL` to `.env` and run `docker compose up -d`.

To set up your own site, sign in to the console and press **Quick setup**: pick what the assistant is for, enter your website, and copy the embed code it gives you.

Adding it to a site that is already live? Follow the step-by-step [rollout guide](docs/rollout.md): knowledge, evaluation, the script tag, and what to watch each week.

Running it day to day? The [product manuals](docs/guide/README.md), in English and Italian, are written for administrators, operators, web teams and privacy officers, with no technical knowledge needed.

## Embed it

```html
<script src="https://assistant.example.com/widget/loader.js" data-widget-id="wgt_…" async></script>
```

Add your site's origin (for example `https://www.example.com`) to the widget's *allowed websites* in the console. The widget's settings in the console also hold the start screen: an optional notice at the top (an outage, holiday opening hours) and up to six links (help center, status page, contact form) under the suggested questions. The loader is about 7.5 KB gzipped; the chat UI (about 57 KB gzipped) loads on first use.

| Attribute | Meaning |
|---|---|
| `data-widget-id` | Required. |
| `data-locale` | UI language (`en`, `zh`, `it`, `es`, `fr`, `de`, `ja`, `pt` built in; any other with your own `strings`, below). Defaults to the widget's default language, then the page's `<html lang>`, then the visitor's browser. Answers always follow the user's language. Right-to-left languages (Arabic, Hebrew, Persian, Urdu...) mirror the panel. |
| `data-position` | `bottom-right` or `bottom-left`. |
| `data-accent-color` | Hex color, e.g. `#0f766e`, or `auto` to use the site's own brand colour (`--ga-brand`, `--bs-primary`, `--primary`, a `.btn-primary` button, `<meta name="theme-color">`). |
| `data-accent-probe` | Element read for the brand colour, as `tag.class.class` (default `.btn.btn-primary`; empty = none). |
| `data-preset` | Design preset: `default`, `institutional` (public administration, Bootstrap Italia look), `minimal` or `rounded`. Every detail can be tuned with CSS variables: see [docs/theming.md](docs/theming.md). |
| `data-mode` | `light`, `dark` or `auto`. |
| `data-icon` | Icon of the button and the chat header: `chat` (default), `help`, `support` or `sparkle`. |
| `data-icon-url` | Your own square icon or logo (https URL) instead of a built-in icon. |
| `data-launcher-label` | Text next to the icon on the button, e.g. `Ask us`, so visitors notice it. |
| `data-teaser` | A short message shown next to the button after a few seconds, once per visit, e.g. `Questions about your order? Ask me.` |
| `data-teaser-delay` | Seconds before the teaser appears (default 8). |
| `data-launcher="false"` | Hide the floating button and open the chat from your own UI. |
| `data-open` | Open on page load. |
| `data-page-context="false"` | Don't send the page URL and title with questions. Only origin and path are sent anyway, never the query string. |
| `data-message-content="false"` | Leave the answer text out of the `message` event (analytics without content). |
| `data-target="#help"` | Inline mode: render the chat inside that element (sized by it, always open, no floating button), e.g. on a help-center page or in an app sidebar. |
| `data-z-index` | Stacking order of the button (`0` to `2147483647`). Default: the widget setting, then the preset (`institutional`: 1035, above Bootstrap's sticky and fixed bars, below its modals), then 2147483000. |
| `data-z-index-open` | Stacking order of the open chat (`0` to `2147483647`). Default: the widget setting, then 2147483646, above accessibility and cookie widgets. |
| `data-offset-x`, `data-offset-y` | Distance in px (`0` to `400`) from the side and the bottom of the window, e.g. `data-offset-y="96"` to clear a "back to top" button. Default: the widget setting, then 20. |
| `data-launcher-shape` | `circle` or `square` (4px corners) floating button. Default: the widget setting, then the preset (round). |
| `data-storage` | `session` keeps the visitor's conversation only until the tab is closed (shared computers in libraries and offices); `local` (default) keeps it across visits. Default: the widget setting. |
| `data-nonce` | Nonce for the widget's `<style>` elements in browsers without constructed stylesheets, on pages whose CSP needs one. Default: the loader script's own `nonce`. See [docs/security.md](docs/security.md#host-pages-and-content-security-policy). |
| `data-api-base` | API origin, when it differs from the server that serves `loader.js`. |

JavaScript API, available as soon as the loader runs (calls are queued until the UI loads). Code that may run before the loader can queue calls in an array, replayed once it is installed: `window.MAiA = window.MAiA || []; MAiA.push(["on", "ready", fn], ["open"]);` (`push` keeps working afterwards).

```js
MAiA.open();                       // also: close(), toggle()
MAiA.ask("How do I export my data?");
const hits = await MAiA.search("export data"); // knowledge search, no AI answer
MAiA.showHelp({ query: "export" });  // help center tabs: search, or { articleId: hits[0].documentId }
MAiA.setContext({ attributes: { plan: "pro", page: "billing" } });
MAiA.identify(async () => (await fetch("/api/assistant-token")).text());
MAiA.on("message", (m) => analytics.track("assistant_answer", m));
MAiA.on("handoff", ({ conversationId }) => openSupportChat(conversationId));
MAiA.on("feedback", (f) => analytics.track("assistant_feedback", f)); // also: "reset" (new conversation)

// Let the assistant use something only the page knows or can do.
MAiA.registerTool({
  name: "get_cart",
  description: "Items in the visitor's shopping cart.",
  handler: async () => store.cart.items(),
});
```

`MAiA.on("error", ({ code, message, requestId }) => …)` reports failures; `requestId` matches the server logs.

While an administrator pauses the widget, `MAiA.open()` and `MAiA.ask()` open the chat on its paused screen (no question is sent), and `MAiA.search()` rejects with an error whose `code` is `widget_paused` ([pausing a widget](docs/api.md#pausing-a-widget)).

Single-page apps (React, Vue, Svelte, Angular…) can set `window.MAiAConfig = { widgetId: "wgt_…" }` and inject the script once. See [examples/](examples/).

`MAiAConfig.strings` replaces any of the widget's own texts, for a language it does not ship or for your own wording, e.g. `{ locale: "ar", strings: { askQuestion: "اطرح سؤالاً", searchHelp: "ابحث في المساعدة" } }`. The keys are those of the built-in English texts ([packages/widget/src/i18n/en.ts](packages/widget/src/i18n/en.ts)); missing ones come from the next built-in language in that order (`data-locale`, the widget's default, the page, the browser), else the language of the widget's texts, else English. The AI tag under each answer cannot be changed. Greeting, suggestions, placeholder and disclaimer are set per assistant in the console.

## Signed-in users

Anonymous visitors only see knowledge tagged `public`. To recognise a user, your **backend** signs an HS256 JWT with the widget's identity secret:

```json
{ "sub": "user-123", "exp": 1767225600, "name": "Ada", "groups": ["staff"] }
```

`exp` must be at most one hour ahead. Users get the access tags `public`, `users` and every group in `groups`. Any language with a JWT library works; see [docs/identity.md](docs/identity.md) for Node.js, Python, Go, Java, C#, Ruby and Rust.

Each widget also decides **who can use the assistant**: everyone (the default) or only signed-in users (`access: "signed-in"`, with an optional sign-in page and message). With the second, anonymous sessions are refused (403 `sign_in_required`) and visitors who are not signed in see a short sign-in screen instead of the chat, which keeps traffic and model costs down. See [docs/identity.md](docs/identity.md#who-can-use-the-assistant-access-mode).

## Knowledge

- **Website, sitemap or [llms.txt](https://llmstxt.org)**: crawled in the background with an SSRF-safe fetcher (private networks are blocked unless `INGEST_ALLOW_PRIVATE_NETWORKS=true`; models, webhooks, MCP servers, actions and single sign-on have `OUTBOUND_ALLOW_PRIVATE_NETWORKS`, see [configuration](docs/configuration.md)), on demand or on a schedule (every 6 hours, daily, weekly…). A website source follows links from a start page on the same site and under its folder, and respects `robots.txt` and `noindex`/`nofollow`. HTML, Markdown, text, PDF and Word pages are read; pages that disappear are removed, while a page that fails only this time (a timeout, a server error) keeps what it had. Re-syncs send the page's `ETag`/`Last-Modified` back, so pages the site reports as unchanged (304) are not downloaded or read again.
- **Files**: upload PDF, Word (.docx), Markdown, HTML or text files in the console or with `POST /v1/admin/sources/{id}/files` (multipart). Uploading the same file name again replaces it.
- **JSON APIs**: an `api` source reads a REST API on a schedule (news, events, services, products…) and stores each item as a document. Its settings say where the list is, which fields make the title, text, address and dates, and how pages follow each other (page number, offset, cursor or next-page URL); request headers such as an API key are stored encrypted. Items removed from the API are removed after a sync that read every page. See [docs/knowledge.md](docs/knowledge.md#api-sources-json).
- **Push**: `PUT /v1/admin/sources/{id}/documents` on a manual source with `{ title, content, url?, externalId? }` from a CMS, ticketing system, docs build or script. Unchanged content is a no-op; `DELETE /v1/admin/sources/{id}/documents?externalId=...` removes a document by your own id.
- **Verified answers**: questions with the answer your team checked (an FAQ, a policy figure, the right wording for a sensitive topic). When search matches a visitor's question to one of them, the assistant answers from it, follows it over other sources and the widget marks the source as verified. Write them in the console, import and export them as CSV, save a better answer straight from a conversation (*Correct this answer*) or from a knowledge gap on the Insights page, or use `PUT /v1/admin/sources/{id}/answers`. Matching is by search: add the other ways people ask as extra question lines; with an embedding model, differently worded questions match too.
- **Access tags** on each source decide who can get answers from it. Changing them re-tags everything already stored.

## Tools and handoff

- **HTTP actions**: describe an endpoint once (method, URL template, JSON Schema for its arguments, secret headers) and attach it to assistants. Requests are signed with HMAC so your API can verify them; signed-in users are forwarded; risky actions ask the visitor first.
- **Page tools**: functions registered by the host page that run in the visitor's browser.
- **Agentic search**: the model can search the knowledge base again with better queries before answering.
- **Human handoff**: a "talk to a person" button and a model tool. The conversation waits in the console inbox for a person to take over; a webhook can send the transcript and a summary to your help desk, and the widget can show a link to your own support page.
- **MCP servers**: connect remote MCP servers and pick which tools an assistant may use. An assistant uses a tool only once an owner or admin, signed in to the console, approves it under *MCP servers → Tools* (**Approve** on each tool, or **Approve all … waiting**), and again whenever the server changes it; an admin API key can see the tools, not approve them.

Full guide with verification code: [docs/tools.md](docs/tools.md). MCP: [docs/mcp.md](docs/mcp.md).

## Models

With environment variables only, aliases are built for you (`standard`, `fast`, `private`), each ending with the offline mode. For full control, point `MODELS_CONFIG` at a JSON file like [config/models.example.json](config/models.example.json). Failover happens only before the first token, so an answer never mixes two models. Details: [docs/configuration.md](docs/configuration.md).

## API

- Public chat API: sessions, conversations, runs, SSE events with `Last-Event-ID` resume, cancel, feedback.
- MCP server: `POST /mcp` (knowledge search, grounded answers, documents).
- Admin API: assistants, widgets, knowledge, actions, MCP servers, webhooks, conversations (+ export, erasure), overview, insights, usage, models, API keys, settings, audit log, people and single sign-on.
- Machine-readable: `GET /openapi.json`. Overview: [docs/api.md](docs/api.md).

## Architecture

```
host page ── loader.js (~7.5 KB gzipped) ──lazy──> chat UI (Shadow DOM)
                │ HTTPS + SSE (/v1, versioned)
                ▼
          Node.js server (Hono)
   sessions · runs · retrieval · model router · crawler · admin
                │
                ▼
     Postgres + pgvector (data, search, rate limits, job queue, run events)
```

Every run writes its events to Postgres and announces them with `NOTIFY`, so any instance can serve any stream and clients resume without gaps. More in [docs/architecture.md](docs/architecture.md) and the decision records in [docs/adr/](docs/adr/).

## Development

Requirements: Node.js 22.19+ (tested on 22 and 26), pnpm 10 (`npm install -g pnpm@10`, or `corepack enable` on Node.js 24 and older), Docker (for Postgres).

```bash
./scripts/dev.sh          # Postgres in Docker, build, seed, server with auto-reload on :8787
pnpm test                 # unit tests
pnpm test:db              # + API tests against Postgres (TEST_DATABASE_URL, default .../m_ai_a_test; any OS)
pnpm openapi > openapi.json
```

Layout:

```
packages/protocol   wire schemas and types (zod), the single source of truth
packages/widget     loader + chat UI, plain TypeScript, built with esbuild
apps/server         API server, admin console (static/), migrations
```

## Security

Origin allowlist per widget, signed tool requests and webhooks, tool arguments validated against JSON Schema, confirmation for risky actions, optional PII masking, retention and erasure, short-lived session tokens, HS256 user tokens with a capped lifetime, secrets encrypted at rest (AES-256-GCM), admin keys stored as hashes, rate limits and daily token budgets, prompt-injection hardening for retrieved text, safe Markdown rendering (no `innerHTML` of model output), SSRF protection for crawling. See [SECURITY.md](SECURITY.md) and [docs/security.md](docs/security.md). For a privacy review (what is stored, where data goes, retention, access and erasure requests): [docs/privacy.md](docs/privacy.md).

## Versioning

Semantic versioning, currently `1.0.x`. Within 1.x the `/v1` protocol is backward compatible.

## License

[Apache-2.0](LICENSE)
