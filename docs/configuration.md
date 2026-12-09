# Configuration

All settings are environment variables (a `.env` file works with Docker Compose and `scripts/dev.sh`). Empty values count as unset. Many of them are defaults that a tenant, an assistant, a widget or the page can change: see [where each setting lives](#where-each-setting-lives).

## Startup check

At start (and in the CLI tools) the server checks settings that parse but cannot work as meant, and names the variable, file and field at fault:

- **It refuses to start**, with one line per problem (`Invalid configuration: PORT: …`) and exit status 1, when a variable has a value it cannot use (for example a `DATABASE_URL` that does not start with `postgres://` or `postgresql://`, which the database driver would read as a local PostgreSQL, or a `DEFAULT_LANGUAGE` that is not one of the languages it lists), when embeddings or the reranker are set by halves (`EMBEDDINGS_BASE_URL` without `EMBEDDINGS_MODEL` or the reverse; the same for `RERANK_BASE_URL` and `RERANK_MODEL`), and when `MODELS_CONFIG` cannot be read, is not valid JSON, or has a wrong field (for example `deployments[1].baseUrl: "vllm:8000" is not an http(s) address`, a duplicate deployment id, an alias naming a deployment that does not exist, or a `${VAR}` that is not set outside an `apiKey`).
- **It stops with one line saying what to do** when it cannot use the database: it cannot be reached (host, port), its host name or its socket is not found, `DATABASE_URL` cannot be read (special characters of the password must be percent-encoded, such as `/` as `%2F`), the user or password is refused (also by peer or ident authentication: connect over TCP with a password), the user may not log in, the database does not exist, `pg_hba.conf` refuses the connection, PostgreSQL has no pgvector (install it for that PostgreSQL version, after upgrading one older than 15), the user may not create the `vector` extension (a database administrator runs `CREATE EXTENSION vector;` in that database once) or tables in schema `public` (PostgreSQL 15 and later: make the user the database's owner), PostgreSQL has no free connections or is still starting. Any other database error at start says so in one line with a hint. What PostgreSQL or the network said follows on the next line (never the password), and the exit status is 1; with `LOG_LEVEL=debug` the stack follows. On PostgreSQL older than 15, which is not supported and no longer gets security fixes, it starts with a warning.
- **It warns** when a `${VAR}` in an `apiKey` is not set (that model is skipped), when provider variables are set that `MODELS_CONFIG` replaces (unless the file reads them with `${VAR}`), when `EMBEDDINGS_API_KEY` or `RERANK_API_KEY` is set without its address, when `TRUST_PROXY_HOPS` is set without `TRUST_PROXY`, and in production when `PUBLIC_BASE_URL` points at `localhost` or uses plain `http`.

## Core

| Variable | Default | |
|---|---|---|
| `SECRET_KEY` | (required) | At least 32 characters. Session tokens and the encryption key for stored secrets (widget identity secrets, action and MCP headers, webhook and SSO secrets) are derived from it. Back it up with the database. To change it, follow [key rotation](operations.md#rotating-secret_key). |
| `SECRET_KEY_PREVIOUS` | | Former `SECRET_KEY` values (space-separated) during a rotation: secrets they encrypted still decrypt and sessions they signed stay valid. |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/embed_assistant` | Postgres 15+ with the `vector` extension available; starts with `postgres://` or `postgresql://`. |
| `DATABASE_POOL_MAX` | `10` | Connections per instance. Each instance also keeps one for live events and opens one while a maintenance task runs; see [scaling](operations.md#scaling). |
| `PUBLIC_BASE_URL` | `http://localhost:8787` | Used in embed snippets and the OpenAPI document. |
| `DEFAULT_LANGUAGE` | `en` | The installation's language for visitors: one of `en`, `it`, `zh`, `es`, `fr`, `de`, `ja`, `pt` (the languages both the widget and the server have texts for). It is the last fallback of every visitor text instead of English (the server's own texts, the widget's interface when nothing else names a language, the privacy acknowledgement), the language of `seed`'s texts (its assistant's `mainLanguage`) and demo widget, what a new widget and a new assistant start with in the console (the API's defaults stay as they were: no language), and the console's own language when neither a saved choice nor the browser gives one it has (en, it, zh). Nothing is stored per tenant. A wrong value stops the start with one line naming the accepted values. |
| `HOST` / `PORT` | `0.0.0.0` / `8787` | Where the server listens. Docker Compose sets both inside the container (`0.0.0.0`, `8787`); `PORT` still sets the host side there when `PUBLISH_PORT` is not set. |
| `PUBLISH_PORT` | `PORT`, else `8787` | Docker Compose only: where the server is reachable on this machine, e.g. `127.0.0.1:8787` for this computer only. Not read by the server, so a source run with the same `.env` is not affected. |
| `LOG_LEVEL` | `info` | JSON logs on stdout. `debug` (or `trace`) also prints the stack of a database error at start ([startup check](#startup-check)). |
| `TRUST_PROXY` | `false` | Use `X-Forwarded-For` for client IPs. Enable only behind your own proxy. Behind a proxy without it, every visitor has the proxy's address and the per-IP limits apply to the whole site at once: in production, while requests come from a private or loopback address and `TRUST_PROXY` is off, a warning is logged every 10 minutes and `ea_private_peer_requests_total` counts them (health checks on `/healthz`, `/readyz` and `/metrics` aside). A server that visitors reach directly on a private network can ignore it. |
| `TRUST_PROXY_HOPS` | `1` | With `TRUST_PROXY`, how many proxies you control sit in front of the server (e.g. `2` for a CDN plus a load balancer). The client IP is read that many entries from the right of `X-Forwarded-For`; entries further left are set by the client and are ignored, so rate limits cannot be dodged by sending a fake header. |

## Models

| Variable | Default |
|---|---|
| `ANTHROPIC_API_KEY` | |
| `ANTHROPIC_MODEL` / `ANTHROPIC_FAST_MODEL` | `claude-opus-5-5` / `claude-haiku-5-5` |
| `ANTHROPIC_EFFORT` | `low` (fast, cheap answers; raise for harder domains) |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL` | `https://api.openai.com/v1`, `gpt-5-mini` |
| `OPENAI_VISION` | `true`: the model accepts images (set `false` for a text-only model behind `OPENAI_BASE_URL`) |
| `ANTHROPIC_PRIVATE`, `OPENAI_PRIVATE`, `OLLAMA_PRIVATE`, `EMBEDDINGS_PRIVATE`, `RERANK_PRIVATE` | unset: decided by the provider's address ([on your network](#the-private-alias) or not; Anthropic is always outside). `true`: it may get the data of `private` assistants even outside your network (a contracted provider your data-protection officer accepted); shown as *external service, trusted as private*. `false`: it counts as outside even on a local address, for example a gateway on your network that forwards to a cloud service |
| `ANTHROPIC_REGION`, `OPENAI_REGION`, `OLLAMA_REGION`, `EMBEDDINGS_REGION`, `RERANK_REGION` | unset: by the provider's address ([where a model processes the data](#where-a-model-processes-the-data)). `eu`, `non_eu` or `unknown` when you know better, for example from the provider's contract |
| `ANTHROPIC_OUTPUT_MARKING`, `OPENAI_OUTPUT_MARKING`, `OLLAMA_OUTPUT_MARKING` | unset: not stated. How that provider's answers are marked as AI-generated: `upstream`, `vllm-gumbel` or `none` ([marking](#models-connected-in-the-console)). Read only by the [readiness check](operations.md#readiness-check) |
| `OLLAMA_BASE_URL`, `OLLAMA_MODEL` | `llama3.2` |
| `OLLAMA_VISION` | `false`: set `true` when `OLLAMA_MODEL` is a vision model (e.g. `llama3.2-vision`, `qwen2.5vl`) |
| `OPENAI_TIMEOUT_MS` / `OLLAMA_TIMEOUT_MS` / `ANTHROPIC_TIMEOUT_MS` | `120000`: the longest one streamed answer may take, in milliseconds (at most `300000`). Raise `OLLAMA_TIMEOUT_MS` for a slow CPU-only server. In `MODELS_CONFIG`, the same per deployment is `timeoutMs` |
| `MODEL_FIRST_TOKEN_TIMEOUT_MS` | `60000`, and `OLLAMA_TIMEOUT_MS` for the Ollama deployment: the longest wait for a model's first token (or first reasoning step). A server that accepts the request and then stalls fails over to the next deployment after this, instead of after the whole answer's time limit. Ollama on a CPU queues parallel requests, so a question can wait most of the answer's time before its first token: unless you set this variable, the Ollama deployment waits as long as `OLLAMA_TIMEOUT_MS`. Set, it applies to every deployment, Ollama included. A GPU server or hosted API answers in a few seconds, so `15000` to `30000` fails over sooner. Per deployment in `MODELS_CONFIG`: `firstTokenTimeoutMs` |
| `MODEL_STALL_TIMEOUT_MS` | `25000`: the longest pause between two tokens once a model has started answering (text, reasoning or a tool call). A stream that stops longer is ended: if no text was sent yet, the next deployment answers; otherwise the answer ends as failed and keeps the text already shown. Raise it for slow local models that pause mid-answer. Per deployment in `MODELS_CONFIG`: `stallTimeoutMs` |
| `MODEL_CIRCUIT_FAILURES` / `MODEL_CIRCUIT_COOLDOWN_MS` | `3` / `30000`: after this many failures in a row before the first token (connection refused, server errors, timeouts), a deployment is skipped for the cool-down, then one call tries it again. Visitors get the next deployment (usually the extractive mode) at once instead of each waiting for the time limit while a model server is down. Requests the provider rejects (other 4xx) and calls the caller gave up on do not count. `0` turns it off |
| `OLLAMA_CONTEXT_TOKENS` | `8192`: how much context this server assumes Ollama gives the model, to cut text from visitors' files to fit. It does not change Ollama: set it to the context length Ollama really uses (`OLLAMA_CONTEXT_LENGTH` on the Ollama server, or the model's `num_ctx`) |
| `EMBEDDINGS_BASE_URL`, `EMBEDDINGS_API_KEY`, `EMBEDDINGS_MODEL` | (optional, any OpenAI-compatible `/embeddings`). Stored passages without a vector from this model are embedded in the background |
| `EMBEDDINGS_BATCH_SIZE` | `64`: texts per embeddings request; lower it (e.g. `8`) for a model on a small CPU-only server |
| `RERANK_BASE_URL`, `RERANK_API_KEY`, `RERANK_MODEL` | (optional, any `POST /rerank` endpoint in the Cohere shape: Cohere, Jina, vLLM, Infinity...) |
| `RETRIEVAL_MIN_SIMILARITY` | `0` (off): with embeddings, passages less similar to the question than this (cosine, 0 to 1) are dropped, and keyword matches must cover more than a third of the question's words, so an off-topic question finds no sources instead of the nearest unrelated ones. The right value depends on the embeddings model: try your evaluation set and a few off-topic questions (often between `0.3` and `0.5`) |
| `QUOTES_MIN_RELEVANCE` | `0.25`: answers without a language model (the offline mode: no model, the daily token budget used up, or every model failing) quote a passage only when it covers enough of the question, from `0` (off: quote the closest passages, even unrelated ones) to `1`. Each of the question's content words counts fully when it is in the passage's title or section heading, half when it is only in its text, nothing when the passage lacks it; the passage needs at least this share, with one word in its title or heading at least: a form that lists "identity card" among its documents does not answer "identity card", and at `1` every content word must be in the title or heading. A verified answer counts every way its question is asked as its heading. Content words are the question's words without the stop words of Italian, English, Spanish, French, German and Portuguese (one list per language, in `apps/server/src/knowledge/stopwords.ts`), compared as the keyword search compares them, without accents and final vowels; Chinese and Japanese count by character (half a word each), without their particles and question words, and match in character pairs. A question of stop words only ("come si fa?") has nothing to judge by: only `QUOTES_MIN_SIMILARITY` can quote for it. Below the floor for every passage, the answer is the usual "nothing found" text in the visitor's language (rephrase, or contact the office; the **Talk to a person** button stays) and the question counts as unanswered in **Insights**. Each assistant can set its own (**Answers without an AI model** in its settings: Off, Lenient `0.25`, Strict `0.5`; any value from `0` to `1` with `style.quotesMinRelevance` in the API, which the console shows as **Custom**). Answers written by a language model are not affected: there `RETRIEVAL_MIN_SIMILARITY` and the instructions decide. On a test portal's quality set (55 questions, keyword search; 25 find passages to quote): `0.25` refuses the 9 that got only unrelated quotes, keeps the right page for 12, refuses 1 the portal answers ("ultime notizie dal comune": no word to match) and leaves 3 with an unrelated page (such as another office's hours for "orari anagrafe", refused only at `1`); `0.5` refuses one more unrelated, but four right pages score exactly `0.5`; `0.75` and `1` refuse 11 and 12 the portal answers, so the console offers no floor above `0.5` |
| `QUOTES_MIN_SIMILARITY` | `0` (off): with embeddings, answers without a language model also quote a passage the vector search found at least this similar to the question (cosine, 0 to 1), whatever its words: for a question in another language than the knowledge, which shares none of them. Off, only words decide, and such a question gets the "nothing found" text. The right value depends on the embeddings model, as for `RETRIEVAL_MIN_SIMILARITY`, and one too low for it quotes unrelated passages for any question, hence off by default: try your quality set with a few off-topic questions. On a test portal with `bge-m3`, the right page for questions in English, Arabic, Chinese and Romanian was `0.61` to `0.65` similar, unrelated pages up to `0.615` and off-topic questions (weather, a joke, a fever) below `0.47`: `0.6` quoted the right page for all four languages, with one unrelated page next to two right ones; `0.62` for English and Arabic only, with none unrelated |
| `RETRIEVAL_HNSW_EF_SEARCH` | `100`: how many nearest passages the vector index collects per search (pgvector `hnsw.ef_search`) |
| `RETRIEVAL_HNSW_ITERATIVE_SCAN` | `relaxed_order` (or `strict_order`, `off`): the vector index is shared by every tenant and filtered by tenant, source and access after the search, so one tenant among many could get few or no vector results. With pgvector 0.8 or later the search keeps scanning until enough passages pass the filters. Older pgvector cannot: the server logs a warning at start; update the extension |
| `MODELS_CONFIG` | Path to a JSON file that replaces the provider settings above (`ANTHROPIC_*`, `OPENAI_*`, `OLLAMA_*`, `EMBEDDINGS_*`, `RERANK_*`). `ANTHROPIC_TIMEOUT_MS`, `MODEL_FIRST_TOKEN_TIMEOUT_MS` and `MODEL_STALL_TIMEOUT_MS` (as defaults for deployments that do not set them), `MODEL_CIRCUIT_*` and `RETRIEVAL_*` still apply. The file can read variables with `${VAR}`. |

Without `MODELS_CONFIG`, these aliases are generated from whatever is configured, in this order:

- `standard`: Anthropic main model, OpenAI, Ollama, offline extractive mode
- `fast`: Anthropic fast model, OpenAI, Ollama, extractive
- `private`: for data that must stay on your servers: first the models on your network, then those trusted with `*_PRIVATE=true`, each in the order Ollama, OpenAI-compatible, Anthropic; the quotes-only mode last (alone when there is none). Configured models outside your network without the trust are not listed under it

### The private alias

A model server counts as **on your network** only when its address (`http` or `https`) is one of these:

- a loopback, private or link-local IPv4 address (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`), IPv6 `::1`, `fc00::/7` or `fe80::/10`, or an IPv4-mapped form of those (`::ffff:10.0.0.5`); `0.0.0.0` and `::` reach this machine, so they count as loopback;
- `localhost` or `host.docker.internal`;
- a name without a dot, such as a container service (`http://ollama:11434`), unless it is a public top-level domain such as `ai`, `app` or `dev` (by the Public Suffix List);
- a name ending in `.local`.

A name ending in a dot (`localhost.`, `ollama.local.`) is a complete DNS name, resolved as written, so it counts as outside. Everything else is an **external service**: public addresses, other internal names (`.lan`, `.internal`, `.corp`…), overlay networks such as Tailscale (`100.64.0.0/10`), and Claude (`anthropic`) whatever its address, since a relay in front of it forwards the data to Anthropic. For a server you know is yours, set `*_PRIVATE=true` (or `"private": true` in `models.json`).

The address is all the server can check: a gateway, proxy or relay on your network that forwards to an outside service counts as on your network. Set `*_PRIVATE=false` (or `"private": false`) for it, and do not let it serve `private` in the console unless your data-protection officer accepted the service behind it.

Models connected in the console follow the same rule while `OUTBOUND_ALLOW_PRIVATE_NETWORKS=true`. With it off (the default) this server may not call private addresses, so every console connection counts as an external service (*trusted as private* when marked so), and one it may not call never answers: an address of your network or another private or reserved range (Tailscale's `100.64.0.0/10` included), or a name that resolves to one (`gpu.lan`, a `.internal` name; known after its first call). A cloud metadata address (`169.254.169.254`) is never called, whatever the setting. The console marks such a model *cannot be called*, the overview raises `model_unreachable` with what helps, and choosing models leaves it out (an alias's fallback, helper tasks, image attachments, the context size): another alias than `private` left with nothing to call answers with `standard`. A question on an alias that lists it among others may still try it in its turn: the address check refuses it before anything is sent, and with the circuit on (`MODEL_CIRCUIT_FAILURES`) a few refusals in a row pause it. A name stays marked until a call to it gets past the address check: while its alias has nothing else to call, one call tries it again after each cool-down (`MODEL_CIRCUIT_COOLDOWN_MS`), and saving its connection with another address, model or key clears the mark at once. The console form asks the server where an address counts (`GET /v1/admin/model-connections/location`), so it shows what saving will check. The console shows the result next to each model (*on your network*, *external service*, or *external service, trusted as private*), the API as `location` and `trustedPrivate` in `GET /v1/admin/models`, and the capacity report counts the models on your network as local.

Only `private` promises that the data stays on your network. Every other alias, a site's own included, may use outside models, helpers and search models, even when the models that answer it are on your network.

What an assistant on `private` gets, and what never leaves:

- **Answers** come only from models on your network or trusted with private data: those on your network first (the console's before the server's), trusted outside ones after them as failover. A saved order in *AI models* that puts a trusted outside model first is kept, and the overview raises the warning `private_outside_first`. While only trusted outside models are left to answer (those on your network are failing, or there are none), it raises the warning `private_outside_only`. A model counts as failing from the failure that pauses it (`MODEL_CIRCUIT_FAILURES` in a row; the first one when that is `0`) until one of its calls to answer a question succeeds: the *Test* button in *AI models* does not count. Saving its connection with another address, model or key starts it afresh; renaming it or changing its aliases does not. A model outside your network listed under `private` without `"private": true` in `models.json` is left out (logged at start), and so is a console connection saved before 1.0.42 without the trust; the console shows it under *Not used: outside your network* and, while an assistant uses `private`, the overview raises `private_model_dropped` (for a deployment of `models.json`, the fix is in the server's configuration).
- **No model that can answer `private`** (a `models.json` that defines none, only the quotes-only mode, models without their key, or console connections this server may not call): its assistants answer with quotes only, so nothing leaves your network, and the overview raises the critical alert `private_alias_missing`. An assistant on another alias that no model serves (for example after its connection was removed), or whose models this server cannot call, answers with `standard`, which may send the data outside; the overview raises the critical alert `alias_missing` with the assistants concerned.
- **The limit is the first model that can answer `private` now** (one paused after repeated failures does not count): on your network, or trusted while a trusted model answers first. Helper calls (question rewriting, safety checks, follow-up suggestions, handoff summaries) use `fast` only when every model that may answer `fast` is within that limit (one refused by name that a call tries again included), otherwise the assistant's own alias; the quality-test judge uses the `judge` alias under the same rule, otherwise the same choice as helper calls. The alias is chosen once per conversation turn, test run or analysis, and every call keeps within the limit: if `fast` meanwhile falls back to `standard` (none of its own models can be called), the call is skipped rather than sent further.
- **Search**: an embeddings model or reranker beyond that limit is not used for its questions: one outside your network never (without `EMBEDDINGS_PRIVATE=true`, `RERANK_PRIVATE=true` or `"private": true`), a trusted one only while a trusted model answers first. Without embeddings search uses keyword matches only; without the reranker results keep their search order. `search` in `GET /v1/admin/models` shows this per alias (`used: false`). Embedding your knowledge when it is synced still uses the configured model, since that text is your knowledge, not visitors' data: if the knowledge itself must not leave your network, use an embeddings model on your network.
- **Topic analysis** gives each question only to a model allowed for it, by the stricter of the alias it was answered with and its assistant's alias now: a question asked under `private` stays private after the assistant moves to another alias, and one whose assistant is gone counts as private. Questions no model may see are grouped here by shared words (the 300 most frequent), with no suggested article, and the result says how many (`leftOutQuestions`). The weekly digest webhook (`insights.digest`) gives only the counts of topics with questions asked under `private` (`private: true`, no name, examples or suggestion); the console shows them in full.
- With masking on (`redactPii`), the question sent to the embeddings model and the reranker is masked too, for every assistant (also by `/v1/search` and the help center).
- **Webhooks you subscribe to** carry what they describe to the address you set, `private` conversations included: `message.completed` the question and the answer, `handoff.requested` the transcript and its summary. Point them only at systems allowed to hold that data (only the weekly digest leaves out what `private` questions say).

### models.json

```json
{
  "deployments": [
    { "id": "claude", "provider": "anthropic", "model": "claude-opus-5-5", "apiKey": "${ANTHROPIC_API_KEY}", "effort": "low" },
    { "id": "vllm", "provider": "openai-compatible", "model": "qwen3-vl", "baseUrl": "http://vllm:8000/v1", "requiresKey": false, "vision": true, "contextTokens": 32768 },
    { "id": "extractive", "provider": "builtin-extractive" }
  ],
  "aliases": { "standard": ["claude", "vllm", "extractive"] },
  "embeddings": { "baseUrl": "https://api.openai.com/v1", "model": "text-embedding-3-small", "apiKey": "${OPENAI_API_KEY}" },
  "rerank": { "baseUrl": "http://vllm-rerank:8000/v1", "model": "BAAI/bge-reranker-v2-m3" }
}
```

- Providers: `anthropic` (official SDK; `effort`, `baseUrl` optional), `openai-compatible` (`/chat/completions` streaming; `vision: true` when the model accepts images; `timeoutMs` for the longest answer, default 120000; `contextTokens` for a model with a small context window, so file text sent with questions is cut to about a third of it), `builtin-extractive` (no model, quotes sources).
- `"private": true` on an `anthropic` or `openai-compatible` deployment, on `embeddings` or on `rerank` trusts it with the data of `private` assistants even outside your network; `false` makes it count as outside even on a local address; left out, its address decides ([the private alias](#the-private-alias)), and an `anthropic` deployment is outside whatever its `baseUrl`. List the deployments of `private` under `aliases.private`: outside ones without `"private": true` are left out of it, with a warning at start and `private_model_dropped` in the console. Without `aliases.private`, assistants on `private` answer with quotes only.
- Text the server writes itself (the extractive mode's introduction, the refusal when a model declines, the `run.failed` message) follows the language of each run: the question's own language when it is clearly English, Italian, Chinese, Spanish, French or German, otherwise the page's `locale` (page context), the `locale` the widget sent when the session started, the widget's default locale, and finally English. Messages you write on an assistant (guardrail refusal and support message, handoff) are used as written; while an assistant keeps the built-in English default of one of them, visitors get it in the run's language instead (for a request made with the handoff button, which has no run, the language of the visitor's newest message that shows one: a visitor who switched language gets the new one). The handoff summary for the team is written in the conversation's language, and reply drafts in the inbox follow the visitor's language (their `[check: …]` placeholders too, e.g. `[da verificare: …]`), with errors in the language the console sends (`Accept-Language`). The default name of a person on the team who answers without a name of their own ("Support team", *Operatore*…) also follows the visitor's language ([the name visitors see](tools.md#the-name-visitors-see)).
- With widget `features.attachments`, files (PDF, Word, text) are offered whenever the assistant uses a language model (not the built-in extractive mode), since the model gets their text. Images are offered only when the alias's first available deployment can see images. Claude models always can. If a failover lands on a text-only deployment, the images are replaced by a note so the model asks the visitor to describe them instead of guessing.
- A deployment without credentials is skipped. A failure *before the first token* (connection error, a 408, 409, 429 or 5xx answer, no first token in time, a stream that breaks) moves to the next deployment; after text has streamed the run fails rather than mixing two answers. A request the provider rejects (another 4xx, such as a wrong key) fails the run without failing over.
- `outputMarking` on an `anthropic` or `openai-compatible` deployment states how its answers are marked as AI-generated (`upstream`, `vllm-gumbel` or `none`, as for [console connections](#models-connected-in-the-console)); left out, it is not stated. It only informs the readiness check: nothing changes in the calls.
- `region` on an `anthropic` or `openai-compatible` deployment, on `embeddings` or on `rerank`: `eu`, `non_eu` or `unknown`, where it processes the data, when the default for its address is wrong ([where a model processes the data](#where-a-model-processes-the-data)).
- `maxConcurrent` (per `anthropic` or `openai-compatible` deployment in `models.json`) caps the calls in progress on it, in this process; more go to the next deployment of the alias (for example the extractive mode) rather than queueing on a small server. Unset: no cap.
- **A model on your own hardware**: describe it in `models.json` with `maxConcurrent` and time limits that fit it. Ollama answers a few requests at a time (`OLLAMA_NUM_PARALLEL`, often 1 on a CPU) and queues the rest, so without a cap every visitor waits behind the others, the queued calls run out of time together and the circuit breaker then pauses the model. Set `maxConcurrent` to the requests the server really handles at once (1 or 2 on a CPU), `firstTokenTimeoutMs` equal to `timeoutMs`, and keep the extractive mode after it in the alias:

  ```json
  { "id": "ollama", "provider": "openai-compatible", "model": "qwen2.5:7b", "baseUrl": "http://ollama:11434/v1", "requiresKey": false,
    "contextTokens": 8192, "timeoutMs": 240000, "firstTokenTimeoutMs": 240000, "maxConcurrent": 1 }
  ```
- A reranker is optional. When set, the best 20 fused search results are reordered by it before the top ones go to the model (`{model, query, documents, top_n}` in, `{results: [{index, relevance_score}]}` out). If it fails or takes more than 3 seconds, the fused order is used. It helps most with many similar documents; measure it with an evaluation before and after.
- Prompt caching: with Claude, the instructions and the conversation so far are marked cacheable, so each new question mostly pays for its own sources. OpenAI-compatible servers that cache prompt prefixes benefit from the same stable order.
- Changing the embeddings model is safe: chunks remember their model and dimension, and a vector index per dimension is created automatically. Re-sync sources to re-embed.

### Models connected in the console

Admins can also connect chat models themselves, without a restart, under *Build → AI models* (or `POST /v1/admin/model-connections`): a Claude model with an Anthropic API key, or any OpenAI-compatible server (OpenAI, Ollama, vLLM, LM Studio, a gateway) with an optional key. The console lists the server's models to pick from and can send a one-line test prompt before saving.

- A connection belongs to one tenant. For the aliases it serves, it is tried before the deployments above, which stay as failover; a new alias name works too. Other tenants do not see it.
- Keys are encrypted with `SECRET_KEY` (included in `rotateSecrets.js`), never returned, and redacted in the audit log.
- Calls use the SSRF-safe client: a server on a private or loopback address (a local Ollama, a GPU box on the office network) needs `OUTBOUND_ALLOW_PRIVATE_NETWORKS=true`. Keep it off on shared hosts, where tenants should not reach your internal network; configure such servers here with `OLLAMA_BASE_URL` or `models.json` instead.
- The address must be reachable from this server: in Docker, `localhost` is the container itself.
- A connection outside your network ([the private alias](#the-private-alias): Claude always, and every connection while `OUTBOUND_ALLOW_PRIVATE_NETWORKS` is off) can serve `private` only when it is marked *Trusted with private data* (`trustedPrivate: true`, off by default, recorded in the audit log); otherwise saving it is refused with `400` and `reason: "private_external"`, and the console keeps `private` greyed out until the box is ticked. A connection saved before 1.0.42 that breaks this rule is left out of `private` and shown as a problem: it can still be renamed or turned off, but changing its address, aliases or trust needs the fix (remove `private`, or tick the box).
- Each instance loads changes at once when it makes them and every 15 seconds otherwise. Embeddings and the reranker are set only in the server configuration, since changing them re-indexes the knowledge.
- **Which model answers first** (*Build → AI models → Which model answers*): per alias, arrows change the order of every model that serves it, the ones connected here and the server's own, and a model of the server's configuration can be left out of one alias (*Use for this alias*). The quotes-only mode always stays last and cannot be left out, nor can the last model of an alias that can answer now (one with what it needs, such as its key): such an order is refused with `400` and `reason: "no_model_left"`. If a saved order later leaves no such model while the usual order has one (for example the model it kept lost its key), the usual order answers and the console shows *The saved order … is not used* (`model_order_ignored`). Saved per tenant (`PUT /v1/admin/model-orders/{alias}`), applied by every instance like connections; *Back to the usual order* removes it. A model connected later, or a server model added later, goes after the saved ones; ids that no longer exist are ignored.
- A connection can carry the last day it may be used (`availableUntil`, *Available until*): the day the provider retires the model, or the key expires. From `MODEL_EXPIRY_WARNING_DAYS` (60) days before (days count from today in the viewer's time zone, as on the overview), the connection shows *ending soon*, the overview lists it under *Needs attention* and the readiness check of the widgets it serves gives advice; once the day has passed the item is blocking. Nothing changes in how it answers: connect the next model and change the order before then.
- When another model answers an assistant first after a change on *AI models* (a model connected or disconnected, a connection turned on or off, given other aliases or calling another provider, address or model, an order saved or *Back to the usual order*; a new key or name alone is no change), the console offers to run again the quality tests of the assistants concerned, one click per run or *Run all*: runs use model tokens, so nothing starts on its own. Changing an assistant's model alias offers the same for that assistant. Each run records the model that answered most of its questions (on a tie, the one that answered first), as it was when it answered, counting a resumed run's earlier answers too (when no question reached a model, all refused for example, the one that answered first as the run started); until the tests have run again, the readiness check gives advice when another model answers the assistant first now (`model_changed`), the assistant had another alias then (`alias_changed`), or the run did not record it (`model_not_recorded`: runs before 1.0.43).
- A connection can state how its answers are marked as AI-generated in a machine-readable way (`outputMarking`, *How answers are marked as AI-generated*; AI Act art. 50(2)): `upstream` (the model's provider marks them; see its documentation), `vllm-gumbel` (vLLM's own watermark, with the key kept by whoever runs it), or `none`; empty is *not stated*. The values are one list (`OUTPUT_MARKINGS` in `packages/protocol`, served by `GET /v1/admin/model-connections/output-markings` for the console): a new method is one entry there, and any other value is refused with `400`. It is the admin's statement, from the provider's or the server's documentation: the server checks nothing and changes nothing in the calls. The server's own models state it in `models.json` (`outputMarking`) or with `*_OUTPUT_MARKING`. The readiness check gives advice while a model that may write an assistant's answers, failovers included, is `none` or not stated ([readiness check](operations.md#readiness-check)).
- Each connection shows where it processes the data (*Where it processes the data*, `region`): *Automatic* is the default for its address ([below](#where-a-model-processes-the-data)); an admin who knows better from the provider's contract sets *In the EU*, *Outside the EU* or *Not known*, for that address and model: changing either sets it back to *Automatic*.
- A connection can carry its prices per million input and output tokens (`inputPricePerMillion`, `outputPricePerMillion`, any currency). They are optional and used only to estimate costs on the overview ([capacity and forecast](operations.md#capacity-and-forecast)); nothing is billed or limited by them.

### Where a model processes the data

Every model, the embeddings and the reranker have a region (1.0.45): `eu` (in a member state of the European Union), `non_eu` (outside it, or possibly outside it, such as a global endpoint) or `unknown`. The operator's setting wins: `region` on a console connection, in `models.json`, or `*_REGION`. Without one, the address decides:

| Address | Region |
|---|---|
| Claude without an address, `api.anthropic.com`, `api.openai.com` | `non_eu` |
| `eu.api.openai.com` (OpenAI's data residency in Europe, which covers the EEA and Switzerland) | `unknown`: set `eu` by hand when the contract keeps the data in the EU |
| AWS Bedrock, `bedrock-runtime.<region>.amazonaws.com` (also `bedrock-runtime-fips`, `bedrock-mantle.<region>.api.aws` and VPC endpoints `vpce-….bedrock-runtime.<region>.vpce.amazonaws.com`) | `eu` for `eu-central-1`, `eu-west-1`, `eu-west-3`, `eu-north-1`, `eu-south-1`, `eu-south-2`; `non_eu` for London (`eu-west-2`), Zurich (`eu-central-2`) and regions outside Europe. A model id with an inference profile other than `eu.` (`global.`, `us.`, `apac.`…) may be served elsewhere: `non_eu`. An application inference profile (`…:application-inference-profile/…`) may wrap one of those: `unknown` from an EU address. Other hosts, also named `bedrock` (an agent runtime, a load balancer, a bucket), are `unknown` |
| Google Vertex AI, `<region>-aiplatform.googleapis.com` | `eu` for the `europe-*` regions in member states; `non_eu` for London (`europe-west2`), Zurich (`europe-west6`) and regions outside Europe; the global endpoint with `locations/global`: `non_eu` |
| Azure endpoints that name their region (`<name>.<region>.models.ai.azure.com`, `<name>.<region>.inference.ml.azure.com`): the label just before the suffix, as `<name>` is the owner's choice | `eu` for regions in member states (`westeurope`, `swedencentral`, `italynorth`…), `non_eu` for others (`uksouth`, `switzerlandnorth`, `norwayeast`, `eastus`…) |
| A server on your network, and the quotes-only mode | Where the installation runs: `eu` when the vendor settings' *Hosting country* is an EU member state, `non_eu` for another country, `unknown` without one ([API](api.md#vendor-settings)). A relay there to an outside provider (LiteLLM, say) counts the same though it may forward elsewhere: set its region by hand |
| Anything else: other providers and gateways, an Azure OpenAI or AI Foundry resource address (`<name>.openai.azure.com`: a Global deployment behind it may process anywhere), a region not listed yet, a local address in front of Claude | `unknown` |

The families are data (`apps/server/src/models/endpointRegions.ts`): a new provider or region is one entry there, with a test. A region set on a console connection is for its address and model: changing either sets it back to the default, unless the same change sets another region. An Azure "EU Data Zone" follows the EU Data Boundary, which may include Norway and Switzerland, so check before setting `eu` for it. The region is shown on *AI models* and returned by the API; nothing is refused because of it yet.

### When only quotes answer

Answers are only quotes from the sources while no language model answers the assistant's alias, after an alias no model serves has fallen back to `standard`: none is set up, every one is failing (from the failure that pauses it, see `MODEL_CIRCUIT_FAILURES`, until one of its calls succeeds) or cannot be called, the alias lists the quotes-only mode before its models, the assistant is on `private` without a model of its own (`private` never falls back to `standard`), or the widget's daily token budget is used up. The widget then says so on its start screen, above the greeting and the site's own notice: "The assistant answers with passages from its sources, without writing a summary." (in each of the eight languages, from `apps/server/src/i18n/languages/`). The public config carries it (`answerMode`, [API](api.md#answers-only-as-quotes)); it is cached for a minute, the budget is checked at most every 30 seconds per widget, and each process judges its own models ("Per process, not per installation" below), so the notice can be up to a minute late and differ between replicas for a while. An answer given as quotes shows the notice at once on the next start screen.

The start screen then shows only the suggested questions the sources answer with quotes, also with the keyword search alone; a question not checked yet is left out ([how they are checked](knowledge.md#suggested-questions-and-the-sources)).

## Limits

Per-IP limits count an IPv6 client by its /64 network (one subscriber gets a whole /64, and could otherwise use a new address per request) and an IPv4-mapped address (`::ffff:192.0.2.1`) as the IPv4 address it is. Logs and the audit log keep the full address.

**Per process, not per installation.** The circuit breaker, `maxConcurrent`, `MAX_CONCURRENT_RUNS`, `RUN_QUEUE_MAX`, `MAX_ACTIVE_RUNS_PER_IP`, `MAX_STREAMS_PER_SUBJECT` / `MAX_STREAMS_PER_IP` and `MAX_FOLLOW_STREAMS_PER_SUBJECT` / `MAX_FOLLOW_STREAMS_PER_IP` are counted in each server process (each replica). With N replicas behind a load balancer the real totals are N times these values: divide them by N, and give each replica its share of a local model server (with 2 replicas and an Ollama that handles 2 requests at once, `maxConcurrent: 1` on each). Each replica also finds out on its own that a model is down. The `RATE_LIMIT_*`, `UPLOADS_PER_HOUR_IP`, `UPLOAD_BYTES_PER_DAY_SUBJECT` and `UPLOAD_STORAGE_PER_TENANT` limits and the daily token budgets are kept in Postgres and shared by all replicas.

| Variable | Default | |
|---|---|---|
| `RATE_LIMIT_RUNS_PER_MINUTE` | `10` | Per visitor (session subject). |
| `RATE_LIMIT_RUNS_PER_HOUR_IP` | `600` | Per client IP (generous: offices and mobile carriers share IPs). |
| `RATE_LIMIT_SESSIONS_PER_HOUR_IP` | `300` | Per client IP. Anonymous sessions are reused across page loads. |
| `DEFAULT_DAILY_TOKEN_BUDGET` | `2000000` | Per widget per UTC day; `0` = unlimited. Override per widget or per tenant. Once a widget used it up, its questions are answered in the extractive mode (quotes from the sources, no tokens) until the next UTC day, logged and counted in `ea_budget_extractive_runs_total`. |
| `SESSION_TTL_SECONDS` | `43200` | Anonymous sessions. User sessions last at most 1 hour. |
| `ANONYMOUS_SESSIONS_WITHOUT_ORIGIN` | unset | Anonymous sessions need an `Origin` header (a web page) unless this is `true`: each anonymous session is a new visitor with its own limits, so scripts should not mint them freely. Unset, they are allowed outside production (`NODE_ENV` other than `production`; the Docker image sets `production`). Sessions with a user token never need it. |
| `MAX_CONCURRENT_RUNS` / `RUN_QUEUE_MAX` | `100` / `100` | Answers generated at once in this process, and how many more wait their turn. Past both, a question gets 429 `busy` with `Retry-After` (the widget asks the visitor to try again shortly). |
| `MAX_ACTIVE_RUNS_PER_IP` | `10` | Answers in progress per client IP in this process (offices share an IP: keep it generous). |
| `MAX_STREAMS_PER_SUBJECT` / `MAX_STREAMS_PER_IP` | `8` / `200` | Open answer streams per visitor and per client IP in this process; each one checks the database every few seconds. Past them the widget tries again for about half a minute, then the answer fails. |
| `MAX_FOLLOW_STREAMS_PER_SUBJECT` / `MAX_FOLLOW_STREAMS_PER_IP` | `8` / `500` | Open conversation streams (a chat followed for a person joining and replying) per visitor and per client IP in this process, counted apart from answer streams so chats left open never take an answer's place. Each chat that is open and shown holds one, as does each page of a visitor waiting for a person; each checks the database about every 4 seconds while idle. Offices and mobile carriers put many visitors behind one IP: allow one per chat open at once there. Past the limit the widget keeps retrying (up to every 30 seconds) and answers still work. |
| `UPLOADS_PER_HOUR_IP` | `60` | Attachment uploads per client IP per hour (besides 30 per visitor per hour). |
| `UPLOAD_BYTES_PER_DAY_SUBJECT` | `52428800` (50 MiB) | Attachment bytes per visitor per UTC day, across conversations. |
| `UPLOAD_STORAGE_PER_TENANT` | `0` (no cap) | Attachment bytes stored per tenant, e.g. `2147483648` for 2 GiB; past it, uploads get 429 and a warning is logged. |
| `GUARDRAIL_TIMEOUT_MS` | `5000` | Time limit of the guardrail classifier. When it runs out the question is allowed (fail open) and `ea_guardrail_checks_total{result="error"}` counts it. |
| `QUERY_REWRITE_TIMEOUT_MS` | `4000` | Time limit of the query rewrite for follow-up questions; then the question is searched as written, with the previous question's words. |
| `SUGGESTIONS_TIMEOUT_MS` | `6000` | Time limit of the follow-up suggestions; then none are shown. |
| `HANDOFF_SUMMARY_TIMEOUT_MS` | `8000` | Time limit of the summary sent with a handoff; then it is sent without one. |
| `EVAL_CONCURRENCY` | `4` | Evaluation cases answered at once in a run. On a CPU-only local model use `1`: cases answered together slow each other down and run out of time. |
| `EVAL_CASE_TIMEOUT_MS` | `90000` | Time limit of one evaluation case. A case that runs out of it fails with an error that names this limit. |

The four helper time limits fail silently by design: on a slow local model raise them (for example to 20000-30000), or the guardrail classifier, query rewriting, suggestions and handoff summaries simply stop working.

### Capacity alerts

These settings decide when the alerts of *Overview → Health and forecast* (`GET /v1/admin/capacity`) appear. They only inform: nothing is blocked or changed. Percentages go from 1 to 100. See [capacity and forecast](operations.md#capacity-and-forecast) for what each alert means.

| Variable | Default | |
|---|---|---|
| `CAPACITY_ALERT_MIN_ANSWERS` | `10` | Answers needed in the period before the alerts on backups, failures and speed apply, so a handful of questions does not raise them. |
| `CAPACITY_ALERT_FALLBACK_PERCENT` | `10` | Share of answers that needed a backup: a model failed before its first word and the next one took over, or the quotes-only mode answered although a language model is set up. Usually a key, credit or quota problem of the main model. |
| `CAPACITY_ALERT_FAILED_PERCENT` | `5` | Share of answers that failed with an error. |
| `CAPACITY_ALERT_FIRST_TOKEN_MS` | `10000` | Time to the first words, slowest 5% of answers (p95, queue and search included). |
| `CAPACITY_ALERT_BUDGET_PERCENT` | `80` | A widget's average daily use over the last 7 complete UTC days, against its daily token budget. |
| `CAPACITY_ALERT_BUDGET_DAYS` | `7` | When a widget's daily use is growing, alert if on that trend it reaches the budget within this many days. |
| `CAPACITY_ALERT_STORAGE_PERCENT` | `80` | Attachment storage against `UPLOAD_STORAGE_PER_TENANT` (only when that cap is set). |

A used-up budget, a budget that at today's pace runs out before midnight UTC, and a knowledge source whose last sync failed always raise an alert.

## Processes

| Variable | Default | |
|---|---|---|
| `RUN_WORKER` | `true` | Run background jobs (crawling, webhook delivery, evaluations) in this process. Safe on every instance; with several you can dedicate some to it. |
| `JOB_MAX_RUN_MS` | `21600000` (6 hours) | The longest a worker waits for a background job, renewing the job's lock every minute meanwhile. A job still running then (one that hangs) is left behind: the worker goes on with its next job, and 15 minutes later the job runs again, or is marked failed if that was its last attempt (with its sync, evaluation run or report); what the earlier attempt still does is not recorded. With one instance the job runs again on it, without a restart; with several, on whichever takes it first. Keep it above your longest evaluation run or sync: a sync past it is safe (its source's lease keeps a second sync out), but an evaluation run past it goes on until another attempt continues it, 15 minutes later at the earliest (or it fails after its last attempt), and cases it starts up to 10 seconds after that can be answered twice, at model cost. From 1 minute to 7 days. |
| `RUN_REAPER_STALE_MS` / `RUN_REAPER_INTERVAL_MS` | `12000` / `5000` | An answer whose process stopped sending its heartbeat for `RUN_REAPER_STALE_MS` (the process crashed or was killed) is ended as failed, so the visitor is not left waiting; every instance checks every `RUN_REAPER_INTERVAL_MS`. `RUN_REAPER_STALE_MS` must be at least `6000` (three heartbeats). |
| `SERVE_WIDGET` / `WIDGET_DIST_DIR` | `true` | Serve `/widget/*`. Disable when you host the files on a CDN: copy the whole folder, `i18n/` included, and have the CDN send `Access-Control-Allow-Origin` for them ([theming](theming.md#languages)). |
| `SERVE_CONSOLE` | `true` | Serve `/admin/` and `/demo`. |
| `METRICS_TOKEN` | | Require a bearer token for `/metrics`. Without it `/metrics` is public (a warning is logged at start in production): set it, or block the path at the proxy. |
| `SHUTDOWN_GRACE_MS` | `25000` | On SIGTERM, answers in progress get this long to finish; then they stop with `run.failed` `executor_lost` ("the answer was interrupted", in the visitor's language). Keep it about 10 seconds below the orchestrator's limit, see [operations](operations.md#stopping-and-restarting). |
| `API_SOURCE_PAGE_DELAY_MS` | `250` | Pause between the requests of one `api` source sync. |
| `PLATFORM_ADMIN_TOKEN` | | At least 32 characters. Enables the [platform API](operations.md#tenants) to create, suspend and delete tenants. Unset: that API does not exist. |
| `INGEST_ALLOW_PRIVATE_NETWORKS` | `false` | Allow knowledge sources (websites, sitemaps and llms.txt, single pages, API sources) to read private/loopback addresses (for sites and APIs on your internal network; keep off on shared hosts). |
| `OUTBOUND_ALLOW_PRIVATE_NETWORKS` | `false` | Allow actions, webhooks, MCP servers, single sign-on and models connected in the console to call private/loopback addresses (for services on your internal network; keep off on shared hosts). |
| `FETCH_USER_AGENT` | `embed-assistant-ingest/1.0 (+https://github.com/kukutx/embed-assistant)` | The `User-Agent` of the requests that read knowledge sources (pages, sitemaps, `robots.txt`, API sources), so site admins see who reads their site: your organisation's name and a page about the assistant, e.g. `ComuneDiEsempio-assistente/1.0 (+https://www.example.com/assistente)`. Printable ASCII, up to 256 characters. Its first word (before `/`) also names a `robots.txt` group: one naming it is followed instead of the `embed-assistant` group, and either instead of `*`. Webhooks, actions, MCP servers and single sign-on keep their own. |

## Data

| Variable | Default | |
|---|---|---|
| `DEFAULT_RETENTION_DAYS` | `0` | Delete conversations older than this many days (checked hourly); `0` keeps them. Each tenant can override it in the console under *Settings*. |
| `CONSOLE_SESSION_HOURS` | `12` | How long a single sign-on console session lasts. See [access.md](access.md). |
| `AUDIT_RETENTION_DAYS` | `400` | Delete audit log entries older than this many days; `0` keeps them forever. |
| `MODEL_EXPIRY_WARNING_DAYS` | `60` | Days before a model connection's *Available until* date when the console, the overview and the [readiness check](operations.md#readiness-check) start warning. |
| `READINESS_EVAL_PASS_PERCENT` | `80` | Share of questions (percent) the last quality-test run of an assistant must pass for the readiness check to count it as passed. |

## Where each setting lives

Settings come from five layers, from the broadest to the narrowest: the server (environment variables and `models.json`), the tenant (*Settings* in the console), the assistant, the widget, and the page that embeds it (`data-*` attributes on the script tag or `window.EmbedAssistantConfig`, which wins over the attribute) together with the site's CSS. As a rule the narrowest layer that sets a value wins. The exceptions are marked **Note**.

| Setting | Where it can be set | Which wins |
| --- | --- | --- |
| Chat models | Server (provider variables, or `models.json` instead); tenant (models connected in the console); assistant (`modelAlias`, default `standard`) | The assistant picks the alias. For that alias the tenant's connected models come first, then the server's deployments as failover. An alias nobody defines falls back to `standard`. |
| Embeddings, reranker, model time limits, circuit breaker, search settings | Server only | Changing embeddings re-indexes the knowledge, so tenants cannot. |
| Conversation retention | Server `DEFAULT_RETENTION_DAYS`; tenant `retentionDays` | Tenant; empty means the server default, which the console's empty field shows (*Server default: 90 days*, or *Keep forever* when the server keeps them). **Note:** the tenant value is at least 1 day, so a tenant cannot keep conversations forever when the server default is above 0. |
| Daily token budget | Server `DEFAULT_DAILY_TOKEN_BUDGET`; tenant; widget | Widget, then tenant, then server. **Note:** it is always counted per widget: the tenant value is a default for each widget, not a pool they share. Only the server value `0` means unlimited. |
| Weekly insights digest | Tenant only | |
| Console look (name, subtitle, logo, accent colour, support contact) | Tenant only (*Settings → Console look*, or `brand` in `/v1/admin/settings`) | **Note:** there is no environment variable: each organization sets its own in the console. Nothing set keeps the product's look. The sign-in page, read before anyone signs in from `GET /auth/brand`, shows it only when the installation has a single tenant ([api.md](api.md#console-look)). |
| Instructions, sources, greeting, suggested questions, placeholder, disclaimer, handoff, guardrails, memory, playbooks, tone and length | Assistant only | Time zone: the assistant's, else the visitor's. |
| Allowed websites, features, start screen (`intro`, `subtitle`, `notice`, `links`, `privacyUrl`, `privacyAck`), default language | Widget only | **Note:** `features.attachments` works only when the assistant's model can use it: files need a language model, images a model that sees images. Saving a widget's `theme` or `features` replaces the whole object: send every key. |
| Preset (`default`, `institutional`, `minimal`, `rounded`) | Widget `theme.preset`; page `data-preset` | Page. An unknown name falls back to `default`. |
| Header, suggestions and message layout | Preset only | **Note:** no widget or page setting changes them; only the site's CSS can (below). |
| Feedback style, message meta, start-screen sections | Widget (`feedbackStyle`, `messageMeta`, `sections`); preset default | Widget, then preset. **Note:** unlike the layout above they can be saved per widget, but not set from the page. The feedback style matters only with `features.feedback`; the section titles (`suggestionsTitle`, `linksTitle`) show only when sections are on. |
| Corner radius | Widget `theme.radius` | **Note:** applied only with the `default` preset; the other presets keep their own. |
| Accent colour | Widget; page `data-accent-color` (or `auto`); the site's own brand colour | An explicit page colour, then the site colour (with `auto`, or with the `institutional` preset when one is found), then the widget's, then `#2563eb`. **Note:** with `institutional` the site's brand colour wins over the saved one, and only that preset darkens the accent for contrast. |
| Light or dark mode, z-index of the button and of the open panel, offsets, position, launcher icon and label, teaser, storage | Widget; page | Page. The button's z-index falls back to the preset's (1035 for `institutional`), then 2147483000; the open panel's (`zIndexOpen`, `data-z-index-open`) to the preset's, then 2147483646, above accessibility and cookie widgets ([theming](theming.md#the-open-panel)). |
| Interface language | Without texts in other languages: page `data-locale`; widget default language; the page's `<html lang>`; browser; then the main texts' language (`mainLocale`: the widget's language, else `DEFAULT_LANGUAGE`). With them (1.0.43): the visitor's choice in the ⋯ menu; `data-locale`; `<html lang>`; the browser's languages; `mainLocale` | In that order, everywhere (without versions the widget's default comes first, because the texts written in the console are in it; many sites also set a wrong `<html lang>`): the button, the chat, dictation, and the language the widget sends with the session and each question. With versions only the languages offered count (the main texts' language and each language with a version that the widget has an interface for), so interface and texts never mix; a site with a wrong `<html lang>` fixes it with `data-locale`, a visitor with the menu, which remembers the choice. **Note:** a language the widget has no texts for still sets the direction (right to left for Arabic, Hebrew, Persian, Urdu…); its texts come from the next language in the list that the widget has, else `mainLocale`, else English. With none named, the page's own `dir="rtl"` turns the panel too. The chat UI holds English; the other interface languages are files next to it (`i18n/<code>.json`), fetched for the language in use: see [theming](theming.md). |
| Visitor texts in other languages | Assistant `texts` and `mainLanguage`; widget `texts` (1.0.43) | Per language, field by field over the main texts: a field without a version shows the main text, except the suggested questions, which never come from another language (a question is sent as typed, so it would bring an answer in that other language): each language shows its own typed list, then the items of the assistant's feed and of its most used verified answers in that language ([besides the typed questions](knowledge.md#besides-the-typed-questions)), as far as the check against the sources lets each show in the current mode ([when only quotes answer](#when-only-quotes-answer)), and none when it has nothing of its own; only the languages the widget offers get a list. `links` are replaced as a whole. `mainLanguage` says which language an assistant's main texts are in, so an assistant serving widgets in several languages shows each the right version (`null`: the language of the widget showing them). The server picks the refusal, the support message, the team name and the handoff message by the language the visitor writes in. At most 30 languages each; versions in a language the widget has no interface for are kept and not shown. |
| Language of text the server writes (extractive introduction, refusals, errors) | Question; page context (`setContext` locale, else the interface language above); session (the interface language above); widget default language; `DEFAULT_LANGUAGE` | In that order. **Note:** widgets before 1.0.42 sent the browser's language before the page's. The server has texts in `en`, `it`, `zh`, `es`, `fr`, `de`, `ja` and `pt` (one file each in `apps/server/src/i18n/languages/`). |
| Interface texts | Page `EmbedAssistantConfig.strings` (no `data-*` attribute) | Page. **Note:** the assistant's placeholder and handoff label, and the widget's section titles, win over `strings.placeholder`, `strings.talkToHuman`, `strings.faqTitle` and `strings.servicesTitle`. The AI tag (`aiTag`, `aiAssistant`) cannot be changed. |
| Colours, spacing, fonts | Site CSS: `--ea-*` custom properties on `[data-embed-assistant]` | Site CSS, over the preset and the saved settings. Everything else is inside the Shadow DOM and cannot be styled from the site. See [theming](theming.md). |

## Tracing (OpenTelemetry)

Tracing is off until an OTLP endpoint is set. It uses the standard OpenTelemetry variables, so any backend works (Jaeger, Grafana Tempo, Honeycomb, Datadog, New Relic, Elastic, Langfuse, an OpenTelemetry Collector…).

| Variable | |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Turns tracing on, e.g. `http://otel-collector:4318`. OTLP over HTTP (protobuf). |
| `OTEL_EXPORTER_OTLP_HEADERS` | Auth headers for hosted backends, e.g. `x-honeycomb-team=…`. |
| `OTEL_SERVICE_NAME` | Defaults to `embed-assistant`. |
| `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG` | e.g. `parentbased_traceidratio` and `0.1` to keep 10 %. |
| `OTEL_BSP_SCHEDULE_DELAY`, `OTEL_BSP_MAX_QUEUE_SIZE`, `OTEL_BSP_MAX_EXPORT_BATCH_SIZE`, `OTEL_BSP_EXPORT_TIMEOUT` | Batching of exported spans (milliseconds and counts), as in the OpenTelemetry specification. |
| `OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT`, `OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT` (or the general `OTEL_ATTRIBUTE_*` ones), `OTEL_SPAN_EVENT_COUNT_LIMIT`, `OTEL_SPAN_LINK_COUNT_LIMIT`, `OTEL_EVENT_ATTRIBUTE_COUNT_LIMIT`, `OTEL_LINK_ATTRIBUTE_COUNT_LIMIT` | Span limits, as in the OpenTelemetry specification. |
| `OTEL_SDK_DISABLED=true` | Force tracing off. |

What you get:

- A server span per HTTP request (`GET /v1/admin/widgets/{id}`), continuing the caller's trace from an incoming `traceparent` header.
- `invoke_agent` per run, with child spans for `retrieval`, every model call (`chat <model>`, with the [GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/): provider, model, token usage, finish reason) and every tool call (`execute_tool <name>`).
- A span per background job (crawls, webhook deliveries).
- `traceparent` on every outgoing request: actions, webhooks, MCP servers, crawls and model APIs, so your own services and LLM gateways join the same trace.
- `trace_id` and `span_id` in every log line written inside a span.

Message contents, prompts and tool arguments are never recorded in spans.

## CLI

```bash
node dist/cli/migrate.js            # apply migrations (the server also does this on start)
node dist/cli/seed.js               # first-run setup with demo data
node dist/cli/seed.js --new-admin-key
node dist/cli/seed.js --demo-gallery   # add (or refresh) one example site per assistant template; safe to repeat
node dist/cli/openapi.js > openapi.json
node dist/cli/rotateSecrets.js [--dry-run]   # re-encrypt stored secrets with SECRET_KEY
```

`seed` (first run) creates a tenant, an admin key, a demo knowledge source, an
assistant and a demo widget. The assistant's texts, the language they are in
(`mainLanguage`) and the demo widget's language are those of `--lang` (`en`,
`it`, `zh`, `es`, `fr`, `de`, `ja`, `pt`), else `DEFAULT_LANGUAGE` (not `LANG`,
which the operating system sets); each text can be replaced, as an option or an
environment variable (the option wins).
The demo knowledge stays English: it documents the product.

| Option | Variable | Default |
|---|---|---|
| `--assistant-name` | `SEED_ASSISTANT_NAME` | the language's, `Assistant` in English |
| `--greeting` | `SEED_GREETING` | the language's, `Hi! Ask me anything about this product.` in English |
| `--suggestions "a\|b\|c"` | `SEED_SUGGESTIONS` | three questions about the product in the language; separated by `\|`, empty for none (at most 6) |
| `--disclaimer` | `SEED_DISCLAIMER` | the language's, `AI answers can be wrong. Check important information.` in English; empty for none |

A value that starts with `-` needs the `=` form: `--greeting="-…"`.
Texts too long for an assistant (name 100 characters, greeting 500, a
suggestion 120, disclaimer 300) stop the first run before it creates
anything; other runs ignore the texts, and on a server already seeded they
are not applied (the command says so): change them in the console.
With Docker Compose, pass options after the command
(`docker compose exec server node dist/cli/seed.js --greeting "…"`), or
variables with `-e`. Everything can be changed later in the console.

The demo widget allows the site of `PUBLIC_BASE_URL` (its demo page). Only when
`PUBLIC_BASE_URL` is this computer (`localhost`, `*.localhost`, `127.x.x.x`,
`[::1]`) does it also allow the usual local development servers
(`http://localhost:3000`, `:5173`, `:8080`); `--demo-gallery` sites follow the
same rule. Add your real sites under **Widgets → Edit → Allowed websites**.
