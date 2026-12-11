# Operations

How to run m-ai-a in production: deployment, scaling, backups,
upgrades, key rotation and tenant management. The server is one stateless
Node.js process; all state is in Postgres.

## Deploying

**Docker Compose** (one host): see the README quick start. Put Postgres on a
volume you back up, and set `PUBLIC_BASE_URL` to the HTTPS URL behind your
reverse proxy (`TRUST_PROXY=true` there).

**Shared memory for Postgres in a container**: when a dimension has enough
passages for parallel workers, the vector index is built in one shared memory
segment of about `maintenance_work_mem` (64 MB by default) in `/dev/shm`, and
Docker gives a container 64 MB there. Both compose files give the database
`shm_size: 256mb`; keep it above `maintenance_work_mem` if you raise that. With
`docker run` use `--shm-size=256m`, on Kubernetes a memory `emptyDir` on
`/dev/shm`. With too little, the server builds the index with one process,
more slowly, and logs a warning saying how much shared memory the build asked
for.

**One VM with HTTPS** (a free Oracle Cloud Arm instance, any VPS):
[`deploy/single-server`](../deploy/single-server/) installs Docker, Postgres,
the server and Caddy (automatic certificates), opens the firewall and
schedules daily backups with one command.

**Kubernetes**: the Helm chart in [`deploy/helm/m-ai-a`](../deploy/helm/m-ai-a)
runs the server with a hardened pod (non-root, read-only root filesystem, no
capabilities, no service account token), startup/liveness/readiness probes,
a rolling update that never drops below the desired replicas, a
PodDisruptionBudget, optional HPA, Ingress, NetworkPolicy, ServiceMonitor, a
models config as a ConfigMap and a separate worker Deployment if you want one.

```bash
kubectl create secret generic m-ai-a-env \
  --from-literal=SECRET_KEY="$(openssl rand -base64 48)" \
  --from-literal=DATABASE_URL='postgres://ga:...@postgres:5432/m_ai_a?sslmode=require' \
  --from-literal=ANTHROPIC_API_KEY='...'
helm install ga deploy/helm/m-ai-a \
  --set existingSecret=m-ai-a-env \
  --set publicBaseUrl=https://assistant.example.com \
  --set ingress.enabled=true --set ingress.hosts[0].host=assistant.example.com \
  --set 'ingress.hosts[0].paths[0].path=/' --set 'ingress.hosts[0].paths[0].pathType=Prefix'
```

A release installed before 1.0.45 sets `nameOverride` to the chart's name then, `embed-assistant`, to keep
its resource names: see the [chart's README](../deploy/helm/m-ai-a/README.md), which also has the steps to go
back below 1.0.45.

The chart does not run Postgres. Use a managed Postgres 15+ with the
`pgvector` extension, or your Postgres operator.

Answers stream as Server-Sent Events. Proxies in front of the server must not
buffer responses and must allow long-lived requests (ingress-nginx:
`proxy-buffering: "off"`, `proxy-read-timeout: "3600"`).

### Checking a deployment

After installing on a new server and after every upgrade, check the server
from your own computer, the way a visitor's browser reaches it. It needs
Node.js 20 or later and the file `scripts/smoke.mjs` of this repository,
nothing else:

```bash
node scripts/smoke.mjs https://assistant.example.com --widget wgt_… --origin https://www.example.com
```

`--widget` is a widget id (**Widgets → Embed**), `--origin` a site in its
**Allowed websites**. Each check prints one line, `OK`, `WARN` or `FAIL`, and
what to do; the exit status is 1 when a check failed, and `--json` prints the
results for a monitoring job. It checks that:

- the server answers (`/healthz`, `/readyz`), and where its name points (a
  private address cannot serve public sites);
- HTTPS works, with a `Strict-Transport-Security` header from the proxy (the
  [single-server Caddyfile](../deploy/single-server/Caddyfile) has the line);
- `loader.js` and the chat UI file it loads come as JavaScript that other
  sites may load, and the loader is not cached for long;
- `PUBLIC_BASE_URL` is the address you checked;
- the admin and platform APIs refuse requests without a key, and `/metrics`
  is not public;
- the site gets the widget's configuration with the right CORS headers, and a
  made-up site (`https://not-allowed.invalid`) gets nothing (a warning when
  **Allowed websites** is `*`: any website can then embed the widget and use
  its daily token budget);
- a visitor's session starts, and an event stream reaches your computer at
  once, not held back by proxy buffering.

It creates test conversations and deletes them at once, without calling the
AI model.
`--ask "a question"` also asks one real question, which **costs one model
call**, and reports the time to the first text and to the end, the model
alias, the sources and the start of the answer. Without a language model the
server answers with passages from the sources (quotes-only mode), which is
supported: the line is a `WARN` that starts with `quotes-only mode: no AI
model connected` and always ends with
`[no AI model answered, only quotes from the sources]`, in that wording, for
scripts that look for it. Each hint names the setting or the console page to
change, so the check needs no other file. A widget for signed-in users
only needs `--user-token` with a token signed for a test user
([identity](identity.md)). The options can also be set as environment
variables: `SMOKE_URL`, `SMOKE_WIDGET`, `SMOKE_ORIGIN`, `SMOKE_ASK`,
`SMOKE_USER_TOKEN` (better there than on the command line), `SMOKE_LOADER`
(where the site loads `loader.js` from, if a CDN serves it), `SMOKE_TIMEOUT`
(seconds per request, default 10) and `SMOKE_JSON=1`. Node.js does not trust
a certificate from your organization's own authority: run the check with
`NODE_EXTRA_CA_CERTS=<authority>.pem`.

## Scaling

- **Web**: add replicas. Instances coordinate through Postgres only (LISTEN/NOTIFY
  for live events, row locks for jobs, advisory locks for migrations and
  periodic maintenance). An answer runs in the instance that received it, and
  its stream can be read on any instance. When an instance stops, answers in
  progress get `SHUTDOWN_GRACE_MS` to finish (see
  [stopping and restarting](#stopping-and-restarting)); when it dies, the
  others end its answers as failed (`executor_lost`) once they had no
  heartbeat for `RUN_REAPER_STALE_MS` (12 seconds), checking every
  `RUN_REAPER_INTERVAL_MS` (5 seconds). A visitor then waits 12 to 17
  seconds, not until the stream times out. An answer marked lost while its
  instance was only stalled (a long database pause) is stopped there at its
  next heartbeat and writes nothing more.
- **Waits for a person** past their limit (1.0.47) are ended by every instance
  every `HANDOFF_EXPIRY_INTERVAL_MS` (5 seconds): each round takes the due
  waits of `handoff_waits` (a small table, one row per waiting conversation,
  read by its `expires_at` index) under their conversations' row locks with
  `SKIP LOCKED`, so two instances never end the same wait, a person's take-over
  in progress is left to the next round, and the webhook is queued in the same
  transaction (once). A round with nothing due reads one index page.
- **Maintenance** (retention, compaction of streamed text, scheduled crawls,
  the embedding backfill, rate-limit, session and audit clean-up) runs on a
  timer in every instance, but each task runs on one instance at a time: the
  instance that takes the task's advisory lock (`pg_try_advisory_xact_lock`)
  runs it and the others skip that round. The lock is held on a connection of
  its own, opened for the task and closed after it, so the task never waits
  for its own pool. Weekly digests work the same way.
- **Jobs** (crawling, webhook delivery, evaluations) run on every instance with
  `RUN_WORKER=true` and are claimed with `FOR UPDATE SKIP LOCKED`. Each kind
  has its own lane, so a long crawl never delays webhooks. Within a lane the
  tenants take turns: a worker takes the ready job of the tenant whose last job
  of that kind started longest ago, the oldest first within a tenant, so one
  tenant's backlog (hundreds of suggestion checks or syncs) never holds another
  tenant's jobs back (`job_turns`, one row per tenant and kind). Dedicate instances
  with `RUN_WORKER=false` on the web tier and `worker.separate=true` in Helm.
- **Database**: size the pool with `DATABASE_POOL_MAX` per instance. Each
  instance also keeps one connection for live events (`LISTEN`), one for
  announcing them while answers stream (closed after 30 idle seconds), and
  opens one more while a maintenance task runs, so plan for
  `DATABASE_POOL_MAX + 3` per instance; the sum over all instances must stay below the server's
  `max_connections`. A pooler such as PgBouncer must run in **session** mode:
  transaction mode breaks `LISTEN` (streams on other instances would stop
  receiving events) and the session lock taken while the vector index is
  built. Each open chat stream holds no
  connection; it waits on a shared notification channel. Each event of an
  answer is stored and announced with its content in the notification (up to
  7.5 KB). Postgres commits transactions that notify one at a time across the
  database server, so an instance has one statement that notifies in flight
  at a time, on that connection of its own so it never waits behind a slow
  query of the pool: events stored meanwhile are announced together right
  after, a few milliseconds later. A stream on any instance reads the
  table only to start or resume (`Last-Event-ID`), after a missed
  notification, or for a larger event. While nothing arrives, a stream
  checks the run every 2 seconds; if the run ended without its final event
  (its instance died at that moment) the stream ends it, with `run.completed`
  when the answer was already stored as complete and with `run.failed`
  `executor_lost` otherwise, instead of leaving the widget waiting. Because
  notifications carry the answers' text, and any role that can connect to the
  database can `LISTEN`, give only the application's own role access to it.
- **Models**: spread load and survive outages with several deployments per
  alias in `models.json` or connected in the console (automatic failover), and
  cap spend with token budgets. A deployment is skipped for the next one when it
  times out, is overloaded or rate-limited, or when its own account or server is
  the problem: a rejected or revoked key (401/403), no credit (402, or 400
  "credit balance"), a model that server has not loaded (404, or 400 "no models
  loaded"). A request the model rejects for its content does not fail over. The
  last fallback is the built-in extractive mode, which needs no model.

## Stopping and restarting

On SIGTERM (a rolling update, `docker compose stop`, a node drain) an instance:

1. stops taking questions at once: `/readyz` answers 503 and a new question
   gets 503 `model_unavailable` with `Retry-After`, so the load balancer and
   the widget move to another instance;
2. lets the answers in progress finish for up to `SHUTDOWN_GRACE_MS`
   (default 25 seconds);
3. stops the rest: they end with `run.failed` and the code `executor_lost`
   ("the answer was interrupted, try again" in the visitor's language), the
   same as when an instance is lost (up to 5 seconds);
4. sends the last run events to the other instances and closes the database
   (up to 10 seconds, when the database does not answer), and exits.

The orchestrator must wait longer than that, or it kills the process first
and those answers are only marked failed about 12 seconds later
(`RUN_REAPER_STALE_MS`) by another instance. Keep `SHUTDOWN_GRACE_MS` about 20 seconds below its limit (steps 3 and 4 take up to 15 seconds, and a few to spare):

| Runs on | Its limit | With the default 25 s |
| --- | --- | --- |
| Kubernetes (Helm chart) | `terminationGracePeriodSeconds` (60), which also covers `preStopSleepSeconds` (5) before SIGTERM | fits; up to `35000` fits too |
| Kubernetes defaults | 30 seconds | lower it to `10000`, or raise the grace period |
| Docker Compose | `stop_grace_period` (60 s in `docker-compose.yml`; Docker's own default is 10 s) | fits |

An answer from a slow local model can take a minute or more: raise both
together when that matters more than fast restarts.

## Capacity

Measured on 2026-11-20 with `scripts/loadtest`: one instance (Node.js 22,
`DATABASE_POOL_MAX=10`), Postgres 16 and the load generator sharing one 4-vCPU
machine. A stand-in model answers after 600 ms and streams 60 chunks over
1.2 s; each visitor opens a conversation and asks 3 questions in a row, with
query rewriting and follow-up suggestions on (so 3 model calls per follow-up
question). Server time before the first word, excluding the model, is about
75 ms.

| Visitors at once | Answers per second | First words, p95 | Errors |
| --- | --- | --- | --- |
| 50 | 9.9 | 2.5 s | 0 |
| 200 | 36.7 | 2.9 s | 0 |
| 400 | 66.5 | 3.2 s | 0 |
| 800 | 87.4 | 4.0 s | 0 |
| 1,600 | 76.6 | 6.6 s | 0 |

One instance of this size serves about 400 visitors who are all waiting for
an answer at the same moment before latency grows; past that it slows down
but does not fail. Most of the cost was writing streamed text to Postgres
(then a write per 50 ms per answer, plus a read per event in every open
stream), so scale out with replicas and give Postgres its own machine. The
model provider's rate limits usually bind long before this.

Since 1.0.41 streamed text is written at once for the first words, then every
150 ms or 400 characters (since 1.0.45 every 250 ms after the answer's first
second), and each event is announced with its content, so streams no longer
read each event back.
In the test suite (`test/streaming.test.ts`, the same stand-in answer: 60
chunks over 1.2 s) one answer costs about 44 queries in all, against 165
before (131 before when the stream is read on another instance; 45 now):
one per streamed piece of text, about 25 to set up the question and its
search, and 2 for the stream. The table above was measured before this
change. To reproduce:

```sh
node scripts/loadtest/mock-model.mjs &          # stand-in model on :9912
OLLAMA_BASE_URL=http://localhost:9912 DEFAULT_DAILY_TOKEN_BUDGET=0 \
  RATE_LIMIT_RUNS_PER_MINUTE=100000 RATE_LIMIT_RUNS_PER_HOUR_IP=1000000 \
  RATE_LIMIT_SESSIONS_PER_HOUR_IP=1000000 node apps/server/dist/main.js &
BASE=http://localhost:8787 WIDGET=wgt_... VUS=400 QUESTIONS=3 node scripts/loadtest/run.mjs
```

### Measured again for 1.0.45

The table above was measured on 2026-11-20 on another machine, before the
streaming changes of 1.0.41 and 1.0.45: it is kept for comparison, and so is
the figure of about 400 visitors. Measure on a Linux server like yours before
quoting how many visitors one instance serves.

On 2026-12-08 1.0.43 and 1.0.45 ran the same load in turns on a Windows 11 PC
(Intel Core Ultra 7 355, 8 cores, 32 GB; Node.js 26; Postgres 18.7 in Docker
with 8 CPUs and 7.8 GB, shared with other test databases) that was also busy
with other work: one instance with `DATABASE_POOL_MAX=10`. A stand-in model
streams 60 words 30 ms apart; each visitor, from an IP address of its own,
opens a conversation and asks 3 questions in a row, with query rewriting and
follow-up suggestions on. Seconds, p50 / p95, 1.0.43 → 1.0.45; no errors.

| Visitors at once | First words | Whole answer |
| --- | --- | --- |
| 100 | 0.7 / 1.4 → 0.4 / 1.0 | 3.1 / 4.0 → 2.5 / 3.1 |
| 200 | 4.5 / 8.6 → 2.4 / 3.5 | 10.5 / 38.6 → 4.9 / 5.6 |
| 100, default limits, the PC 87–100 % busy | 4.0 / 5.8 → 0.7 / 1.6 | 11.4 / 30.0 → 2.9 / 3.7 |
| 100, default limits, the PC 77–87 % busy | 2.0 / 3.3 → 1.6 / 3.7 | 4.8 / 6.4 → 3.9 / 5.7 |

The first two rows ran with `MAX_CONCURRENT_RUNS=1000`, so every answer was
written at once, while the PC was 40–90 % busy. The last two ran with the
default limits, one pair each, at different times: the gain is large while
the machine is short of processor time and small while it is not. With the
default `MAX_CONCURRENT_RUNS=100`, 200 visitors at once wait for a place
(first words about 4.5 s with either version), and at 50 the two versions
differ by less than the noise. With 1.0.43 Postgres spent
most of its waiting on the lock that puts commits with `NOTIFY` in line;
with 1.0.45 that wait is gone and writes wait for the disk (the WAL), the
next limit. The server's event store alone (pool of 10, another instance
listening) took about 520 to 630 events a second on 1.0.43 whether 10, 50
or 200 answers were writing, and 1,040, 1,440 and 2,690 on 1.0.45, each one
reaching the other instance in order with its content. Measured again on
2026-12-09 with announcements on their own connection: the same within the
noise of the busy PC (490 to 1,230 events a second, against 120 to 370 on
1.0.43), and with 9 of the pool's 10 connections held by slow queries each
event reached the other instance at most 150 ms after it was stored (up to
1.6 s while announcements shared the pool). 50 streams dropped
twice and resumed at once ended complete, with no gaps or repeats.

Visitors behind one IP address, with the default limits: on 1.0.43, of 25
and 50 visitors asking at once 60 % and 80 % of the questions were refused
as busy, and each refusal used up the hourly allowance; on 1.0.45 none of
25 and 20 to 23 % of 50 (past `MAX_ACTIVE_RUNS_PER_IP`, 40), without using
it up.

These figures compare the two versions on one PC; they do not size a
server.

## Capacity and forecast

The console's *Overview* has a **Health and forecast** section for whoever
looks after the assistant, technical or not: alerts in plain words first
(what happened, what it means, what to do), then a few figures. It answers
"is everything working?" and "what will need attention soon?", so you can
warn colleagues before visitors notice. The same data is
`GET /v1/admin/capacity?days=7&tz=Europe/Rome` (permission
`analytics:read`), for the last `days` calendar days and the period before,
like the rest of the overview.

- **Who answered**: answers by cloud model, local model or quotes-only mode,
  and per deployment (the console connection's name, or the deployment id
  from the server's configuration), with failures and how often each one
  failed and handed over to the next. A model counts as *local* when its
  address is on your network, by the rule of
  [the private alias](configuration.md#the-private-alias) (`localhost`, a
  private or loopback IP, a name without a dot such as a Docker service, or
  a name ending in `.local`), and the server's configuration does not say
  otherwise (`*_PRIVATE=false`). Everything else is *cloud*: Claude always,
  and every console connection while `OUTBOUND_ALLOW_PRIVATE_NETWORKS` is
  off.
- **Backups**: answers where a model failed before its first word and the
  next one took over (`runs.timings.failovers`), and quotes-only answers
  because no model could answer or because the daily budget was used up
  (`runs.timings.extractive`).
- **Speed**: time to the first words, typical (p50) and slowest 5% (p95).
- **Daily token budget**, per widget, counted per UTC day as it is enforced:
  today's use, when it runs out at today's pace (measured over at least an
  hour), the average of the last 7 complete days against the budget and,
  when use is growing, in how many days the trend reaches it. Budgets are
  counted in the usage ledger (since 1.0.45), so answers whose conversation
  was deleted still count; the other figures here count the answers stored.
- **Storage**: attachment bytes against `UPLOAD_STORAGE_PER_TENANT` when set,
  knowledge sources, documents and passages.
- **Estimated cost**, only when at least one model connected in the console
  has prices: answers' tokens times the current prices, per day and per
  deployment, the daily average and 30 days at that rate. Server-configured
  deployments have no price; when cloud answers come from a model without
  one, the estimate is marked partial. Helper calls (rewriting, safety checks,
  follow-up suggestions, summaries) count since 1.0.42, in the run's tokens and
  budget and on the deployment that served them; their failovers are
  `helperFailovers` (per deployment `helperFailedOver`), apart from the
  answers' backups. It is an estimate, not a bill.

Alerts have a stable `code`, a `severity` (`critical`: visitors are affected
now; `warning`: it needs attention soon), `params` for the message and the
`target` they are about. Thresholds are in [configuration](configuration.md#capacity-alerts).

| Code | When | Params |
| --- | --- | --- |
| `budget_used_up` (critical) | A widget used up today's budget: quotes only until midnight UTC | `widget`, `budget`, `used`, `resetsAt` |
| `storage_high` (critical when full) | Attachments reached `CAPACITY_ALERT_STORAGE_PERCENT` of the cap | `percent`, `used`, `cap` |
| `model_fallbacks` | `CAPACITY_ALERT_FALLBACK_PERCENT` of answers needed a backup; often a key, credit or quota problem of the main model | `percent`, `count`, `total`, `deployment` (the one that failed most), `cause` (`key`, `credit`, `rate_limit`, `not_found`, `timeout`, `server`, `other`) |
| `search_keyword_only` | In the last hour the knowledge search could not use the embeddings model (down, or too slow) and used keyword matches only, so answers may miss passages worded differently. Counted by each server process since it started; target: the embeddings model | `failures` (in the last hour), `lastAt` |
| `vector_index_invalid` | A build of the vector index failed (interrupted, or out of memory or disk) and left it invalid, or a dimension of the passages has no index at all, so search by meaning runs without it, more slowly as the knowledge grows. Every start of the server builds it again (in the background); if the alert stays, the server's log says why the build fails. Only for the dimensions of the tenant's passages (read from them at most every 5 minutes per server, so a new model's dimension can take that long to show); an index being built is not counted, nor a missing one with pgvector before 0.5 (no HNSW) | `count`, `indexes` (their names) |
| `failed_answers` | `CAPACITY_ALERT_FAILED_PERCENT` of answers failed | `percent`, `count`, `total`, `previousPercent` |
| `budget_runs_out_today` | At today's pace a widget's budget runs out before midnight UTC | `widget`, `budget`, `used`, `runsOutAt`, `resetsAt` |
| `source_sync_failed` | A knowledge source's last sync failed | `source`, `error`, `documents` (what the source still holds: 0 when nothing was ever read, so answers have nothing from it) |
| `source_sync_partial` | A knowledge source's last sync read it only in part, so it removed nothing but the pages it found gone (1.0.45): one alert per reason, while the source keeps the address and page limit it was read with | `source`, `type` (the source's), `reason` (`page_limit`: it stopped at **Max pages** with more pages found or listed, or an API source at **Max items**; `sitemap_files`: a sitemap index lists more files than a sync reads; `sitemap_unread`: a sitemap a website lists in its robots.txt could not be read; `pages_unread`: pages of a website could not be read (or, read before, now ask for a sign-in), so the pages only they link to were not reached; `start_unread`: a website's start page could not be read; `pages_cut` (1.0.47): pages larger than 8,388,608 characters of HTML (scripts, styles, comments and noscript aside), 100,000 elements or 200,000 texts between tags were read only up to there; with `linked`, how many of them are website pages whose links are followed, so it removed nothing, otherwise it removed what was gone as usual), `limit` (`page_limit`, `sitemap_files`), `url` (`sitemap_unread`, `start_unread`; `pages_cut`: the first page read in part), `count` (`pages_unread`, `pages_cut`), `linked` (`pages_cut`), `goneRemoved` (the documents of pages found gone that the read removed, when it did) |
| `source_list_refused` | A list source's (API, sitemap, llms.txt) last sync refused a much shorter list, so it removed nothing; it can be accepted in Knowledge (1.0.45). A refused empty list fails the sync: its alert is `source_sync_failed` | `source`, `listedBy` (`api`, `sitemap`, `llms_txt`), `items` (what the list holds), `lastComplete` and `measure` (what it was measured against: `last_sync`, the items of the last complete sync, or `held`, the documents the source holds) |
| `slow_first_token` | The slowest 5% wait more than `CAPACITY_ALERT_FIRST_TOKEN_MS` for the first words | `p95Ms`, `thresholdMs` |
| `budget_average_high` | A widget's 7-day average reached `CAPACITY_ALERT_BUDGET_PERCENT` of its budget | `widget`, `budget`, `used`, `average`, `percent` |
| `budget_trend` | On a growing trend, a widget's daily use reaches its budget within `CAPACITY_ALERT_BUDGET_DAYS` days | `widget`, `budget`, `used`, `average`, `days` |
| `private_alias_missing` (critical) | An assistant uses `private` but no model can answer it (no alias of that name, only the quotes-only mode, models without their key, or console connections this server may not call): it answers with quotes only ([the private alias](configuration.md#the-private-alias)) | `alias` |
| `alias_missing` (critical) | Assistants use an alias no model serves (for example after its connection was removed) or whose models this server cannot call: they answer with the `standard` models, which may send the data outside. Only `private` keeps it on your network | `alias`, `assistants` (up to five names), `count` |
| `secret_unreadable` (critical for AI models, widgets, actions and MCP servers) | Saved keys or secrets this server cannot read: they were saved under another `SECRET_KEY`, for example in a backup restored here ([what to do](#restored-under-another-key)). One alert per kind | `kind` (`model_connection`, `widget`, `action`, `mcp_server`, `source`, `webhook`, `sso`), `count`, `names` (up to five; a webhook's description, else its host; single sign-on's issuer) |
| `private_model_dropped` | A model listed under `private` is outside your network and not trusted with private data, so it is not used there; target: that model | `alias`, `deployment` (its name: a console connection's since 1.0.47, before its id), `source` (`console`: a console connection; `server`: the server's configuration, to fix there) |
| `private_outside_only` | No model on your network is left to answer `private` (failing, from the failure that pauses it, or the first one when `MODEL_CIRCUIT_FAILURES=0`, until one of its calls succeeds; or none), so its questions go to the outside services trusted with private data | `alias` |
| `private_outside_first` | A saved order puts a trusted outside model first for `private`, so its questions go there before the models on your network | `alias` |
| `model_unreachable` | A console connection whose address this server refuses, so it never answers: one on your network or another private or reserved range (Tailscale's `100.64.0.0/10` included), or a name that resolves to one, while `OUTBOUND_ALLOW_PRIVATE_NETWORKS` is off; a cloud metadata address always. One alert per connection, whichever aliases list it (`fast` and `judge` included); target: that connection | `alias`, `deployment` (its name), `fix` (`outbound`: set `OUTBOUND_ALLOW_PRIVATE_NETWORKS=true`; `address`: give it another address) |
| `model_order_ignored` | A saved order of an alias the assistants use leaves no model that can answer now, so the usual order answers | `alias` |
| `origin_public_suffix` | A widget's allowed websites hold a wildcard on a public suffix (`https://*.co.uk`, `https://*.github.io`), saved before 1.0.42: it lets no site in | `widget`, `entry` |

The alerts on backups, failures and speed need `CAPACITY_ALERT_MIN_ANSWERS`
answers in the period. They describe the chosen period (7, 30 or 90 days),
except `search_keyword_only`, which is always about the last hour;
for alerts within minutes, use the metrics under [monitoring](#monitoring).

## Backups and restore

What to keep:

| Item | Why |
| --- | --- |
| The Postgres database | Everything: configuration, knowledge, conversations, audit log. |
| `SECRET_KEY` (and any `SECRET_KEY_PREVIOUS`) | Stored secrets (AI model keys, widget identity secrets, action, MCP and API source headers, webhook and SSO secrets, people's authenticator apps) are encrypted with it, and console recovery codes are checked with a key derived from it. A restored database without its key loses those secrets: they must be entered again ([below](#restored-under-another-key)). Keep it in your secret manager, separately from the database backups. |
| `models.json` and your environment | To recreate the deployment. |

**Recommended**: continuous archiving with point-in-time recovery (managed
Postgres backups, or `pgBackRest` / `WAL-G` for self-managed servers), plus a
daily logical dump kept elsewhere:

```bash
pg_dump --format=custom --no-owner "$DATABASE_URL" > ga-$(date +%F).dump
```

**Restore** into an empty database with the same major Postgres version and
the `vector` extension available, then start the server with the same
`SECRET_KEY`:

```bash
createdb m_ai_a
pg_restore --no-owner --dbname "$DATABASE_URL" ga-2026-11-20.dump
```

Stop the server (every instance, separate workers included) while the restore runs, or restore in
one transaction (add `--single-transaction`): a server that starts meanwhile finds some tables loaded
and others not yet, and tidies the database as at every start (it removes readiness confirmations of
widgets that do not exist, unless no widget is loaded yet).

Pending migrations are applied when the server starts. Practise a restore
regularly; a backup you have never restored is a hope, not a backup. Restore
whole dumps into an empty database as above: a dump made with 1.0.45 or later
brings its usage ledger, and one made before gets it from migration 052 when
the server starts. Do not restore data only (`--data-only`) into an existing
schema: the ledger would not match the answers. A dump made with 1.0.45 or
later holds the ledger too, so the triggers on `runs` would count its answers a
second time (or the ledger's rows would be refused as duplicates); a dump made
before, restored with `--disable-triggers`, would leave its answers out.

Knowledge from crawled sites can always be rebuilt with a sync, but uploaded
files and pushed documents exist only in the database.

### Restored under another key

A database restored on a server with another `SECRET_KEY` still works, but
the secrets saved under the old key cannot be read. Each one counts as
missing until someone enters it again; nothing else is lost:

| Saved secret | Until it is entered again | Where |
| --- | --- | --- |
| AI model key | The model is left out: the next model of its alias answers | AI models: Edit, enter the key |
| Widget identity secret | User tokens are refused (`details.reason: secret_unreadable`); anonymous visitors are not affected; the assistant's actions are not called, as they could not be signed | Widgets: Rotate secret, then give the new one to your site |
| Action headers | The action is not called; the assistant is told it failed | Actions: Edit, enter the headers |
| MCP server headers | Its tools fail | MCP servers: Edit, enter the headers |
| API source headers | The source is not updated | Knowledge: Edit, enter the headers |
| Webhook signing secret | Nothing is delivered (deliveries are retried for about 4 hours) | Webhooks: Rotate secret, then give the new one to the receiving side |
| Single sign-on client secret | Single sign-on stops; admin API keys still sign in | Team and sign-in: enter the client secret |
| A person's authenticator app | Their codes cannot be checked; the sign-in page asks for a recovery code | Team and sign-in: Reset verification (or [`console-access`](#console-access)) |

Console recovery codes are not encrypted but checked with a key derived
from `SECRET_KEY`: under another key they stop working too. People who have
neither a readable authenticator app nor a working code need **Reset
verification**; a person who also used passkeys signs in with one.

The server says which ones: at start the log has one warning per secret
(`a saved secret cannot be read`, with its kind in `secret`, its `id` and
`name`; a webhook's description, else its host), the overview shows a
`secret_unreadable` alert per kind, and the console marks each one where it
is edited. If the old key is still available, set it as
`SECRET_KEY_PREVIOUS` instead: everything can be read again, and
[rotating](#rotating-secret_key) moves it to the new key.

## Upgrading

Within 1.x, upgrades are drop-in: the `/v1` API and the widget stay backward
compatible, and migrations only add (columns with defaults, new tables,
indexes). The usual procedure:

1. Read the [changelog](../CHANGELOG.md).
2. Back up (or check that point-in-time recovery is current).
3. Roll out the new image. The first instance to start applies migrations
   under an advisory lock; the others wait for it. Old instances keep serving
   during the rollout because the schema changes are additive.
4. Run the [deployment check](#checking-a-deployment) against the public
   address.

All pending migrations run in one transaction, and every table lock they take
is held until the last one commits. A migration that alters a busy table (or
builds an index on a large one) makes old instances wait on that table for the
whole batch. The changelog says when a release does this (1.0.41: migrations
022 to 026; 1.0.42: 029, an index on `conversations`); then create its
indexes by hand first with `CREATE INDEX CONCURRENTLY`, or upgrade in a short
maintenance window.

Rolling back the image is safe after an additive migration; the database is
not rolled back. Going back below 1.0.45 needs one step first: ten minutes after it starts,
1.0.45 moves the stored secrets to a key that earlier versions cannot read. Move
them back with the 1.0.45 image while no 1.0.45 server runs: `upgrade.sh` of
1.0.45 or later does it; otherwise follow the steps for
[a single server](../deploy/single-server/README.md#going-back-to-a-version-before-1045) (also Docker
Compose by hand, SSH deploy and Oracle Cloud) or [Helm](../deploy/helm/m-ai-a/README.md#going-back-to-a-version-before-1045).

### The database image

The Docker Compose files run the database on `POSTGRES_IMAGE`, by default
`pgvector/pgvector:0.8.7-pg16-bookworm`: the image every compose install ran until
1.0.43, and the one CI tests. A moving tag can change more than pgvector: on
2026-12-08 `pg16` moved to pgvector 1.0 on Debian trixie, whose C library has another
collation version (2.41 instead of bookworm's 2.36) and may sort some text differently,
so indexes on text columns built under one may be out of order under the other. `upgrade.sh` pulls only
the server's image and never changes the database's. Set `POSTGRES_IMAGE` in `.env`,
not in `docker-compose.yml`: `install.sh` replaces that file on every run.

The commands below run in the install directory (`/opt/m-ai-a`) with `sudo`,
since `.env` is readable by root only, and act on the bundled database service and its
database `m_ai_a`, as `backup.sh` does. A block in parentheses stops at the
first command that fails (`set -e`). If `DATABASE_URL` in `.env` names another Postgres
server, its OS and pgvector are managed there and none of this applies. If the Deploy
workflow upgrades this server (`DEPLOY_HOST` set, [deploy/ssh-deploy](../deploy/ssh-deploy/README.md)),
clear that variable before a block that stops the server, wait until a Deploy run
already in progress has finished (Actions → Deploy), and set the variable again once the
block has succeeded: an upgrade meanwhile would start the server early.

- **Installed before 1.0.43:** your `docker-compose.yml` still names the moving tag
  `pgvector/pgvector:pg16`, and a plain `docker compose pull` moves the database to
  whatever that tag is now. Point the file at the pinned image and fetch it; this
  restarts nothing:

  ```sh
  sudo sed -i 's#^    image: pgvector/pgvector:pg16$#    image: ${POSTGRES_IMAGE:-pgvector/pgvector:0.8.7-pg16-bookworm}#' docker-compose.yml
  if sudo docker compose config --images | grep -qx 'pgvector/pgvector:pg16'; then
    echo "docker-compose.yml still names pgvector/pgvector:pg16: change the db image line by hand"
  else
    sudo docker compose pull db
  fi
  ```

  Then see which collation version each database was created with and which one the
  running image provides:

  ```sh
  sudo docker compose exec -T db psql -U postgres -c "SELECT datname, datcollversion AS created_with, pg_database_collation_actual_version(oid) AS image_provides FROM pg_database WHERE datallowconn AND datcollversion IS NOT NULL"
  ```

  If every row shows 2.36 in both columns, that is all: the database container moves to
  the pinned image, with the same OS, at the next `upgrade.sh`. Upgrade with `upgrade.sh`,
  never with a plain `docker compose pull`. (`install.sh` of 1.0.43 or later writes the
  same file, but it also pulls and starts the newest server, without `upgrade.sh`'s
  rollback.) Any other value (trixie's is 2.41) means the database runs on, or was
  created or moved under, another C library, even if Postgres logs no warning: do the
  next point before any upgrade.

  An install from before 1.0.32 has no `upgrade.sh`. Fetch it first; this starts nothing:

  ```sh
  sudo curl -fsSL -o upgrade.sh https://raw.githubusercontent.com/Kukutx/m-ai-a/main/deploy/single-server/upgrade.sh
  sudo chmod +x upgrade.sh
  ```
- **Another collation version** (the query above shows a value other than 2.36, or
  Postgres logs `database "m_ai_a" has a collation version mismatch`): go back
  to the default OS, which CI tests, with the server stopped until every index is
  rebuilt. The indexes are rebuilt once, whichever way the OS changed; `REINDEX`
  rebuilds every index, which takes a while on a large database.

  First, in `.env`, remove `POSTGRES_IMAGE`, or set the image you keep. A database
  created on the new image already has pgvector 1.0: if

  ```sh
  sudo docker compose exec -T db psql -tA -U postgres -d m_ai_a -c "SELECT extversion FROM pg_extension WHERE extname = 'vector'"
  ```

  prints `1.0.0`, set `POSTGRES_IMAGE=pgvector/pgvector:1.0.0-pg16-bookworm` instead,
  the default's OS without taking pgvector back to 0.8.7. Then:

  ```sh
  (
    set -e
    sudo ./backup.sh                       # see Backups and restore
    sudo docker compose stop server
    sudo docker compose up -d --wait db    # recreates the database container on that image and waits until it answers
    dbs=$(sudo docker compose exec -T db psql -tA -U postgres -c "SELECT datname FROM pg_database WHERE datallowconn")
    printf '%s\n' "$dbs" | while IFS= read -r db; do
      sudo docker compose exec -T db psql -v ON_ERROR_STOP=1 -U postgres -d "$db" \
        -c "REINDEX DATABASE \"$db\"" -c "ALTER DATABASE \"$db\" REFRESH COLLATION VERSION" </dev/null
    done
    sudo docker compose start server
  )
  ```

  If a command fails, the block stops there: the server stays stopped and a database not
  yet done keeps its old collation version. Fix what the error names and run the block
  again. If it stopped at `up` and the database is not running, start it first with
  `sudo docker compose up -d --wait db` (the server stays stopped), since `backup.sh`
  needs it.

  To stay on trixie instead, set `POSTGRES_IMAGE=pgvector/pgvector:1.0.0-pg16-trixie`
  in `.env` and run the same block; that image carries pgvector 1.0, so then run the
  block of the next point too.
- **pgvector 1.0**, when you choose to: from the default image,
  `POSTGRES_IMAGE=pgvector/pgvector:1.0.0-pg16-bookworm` keeps Postgres and the OS.
  CI tests pgvector 1.0. It needs Postgres 15 or later, as this server does.

  ```sh
  (
    set -e
    sudo ./backup.sh
    sudo docker compose stop server
    sudo docker compose up -d --wait db
    sudo docker compose exec -T db psql -v ON_ERROR_STOP=1 -U postgres -d m_ai_a -c "ALTER EXTENSION vector UPDATE"
    sudo docker compose start server
  )
  ```

  If you stayed on trixie, this image changes the OS back to bookworm: run the previous
  point's block with it first, then this one.

## Rotating `SECRET_KEY`

Rotate when the key may have leaked, when someone who knew it leaves, or on a
schedule. No downtime, no lost sessions:

1. Deploy with the new key as `SECRET_KEY` and the old one in
   `SECRET_KEY_PREVIOUS`. New secrets use the new key; existing ones still
   decrypt; session tokens signed with the old key stay valid.
2. Re-encrypt everything stored:
   ```bash
   node dist/cli/rotateSecrets.js --dry-run   # what would change
   node dist/cli/rotateSecrets.js
   ```
   It reports, per table, how many values were re-encrypted, and exits with
   code 2 if a value cannot be decrypted with any configured key (see
   [restored under another key](#restored-under-another-key)).
3. Recovery codes cannot be re-encrypted (only a keyed hash of each is
   stored). They keep working while the old key is in `SECRET_KEY_PREVIOUS`:
   ask the people who sign in with a password to make new ones in **My
   account** (**Make new recovery codes**) before you remove it.
4. After the longest session lifetime (`SESSION_TTL_SECONDS`, 12 hours by
   default), remove `SECRET_KEY_PREVIOUS` and redeploy.

Single sign-on attempts in progress during the switch (a few minutes) may
need to be retried, and held sign-in attempts start over (they are keyed with
`SECRET_KEY`). Rotating `SECRET_KEY` does not change widget identity
secrets, admin keys or webhook signing secrets themselves; rotate those
individually in the console or API if they may have leaked.

## Tenants

One installation can serve many tenants (customers, business units or
environments), fully isolated in every query. With `PLATFORM_ADMIN_TOKEN` set,
operators manage them over the platform API:

| Call | |
| --- | --- |
| `POST /v1/platform/tenants` `{ name, externalId?, metadata?, adminKeyName? }` | Create a tenant; returns its first admin key once. |
| `GET /v1/platform/tenants?limit=&cursor=&status=&externalId=&q=` | List with 30-day usage: conversations stored, and tokens of the last 30 UTC days from the usage ledger (deleted conversations included). |
| `GET /v1/platform/tenants/{id}` | One tenant. |
| `PATCH /v1/platform/tenants/{id}` `{ name?, externalId?, metadata?, status? }` | Rename, relabel, `suspended` or `active`. |
| `POST /v1/platform/tenants/{id}/keys` `{ name }` | Recovery admin key for a tenant locked out of its console. |
| `DELETE /v1/platform/tenants/{id}` | Delete the tenant and all its data. Only after suspending it. |
| `GET`, `PATCH /v1/platform/vendor` | The vendor settings of the installation (1.0.45): who supplies and runs it, shown to every tenant. With the platform API on, or more than one tenant, only the operator changes them, here; each change is in every tenant's audit log ([API](api.md#vendor-settings)). |

A **suspended** tenant keeps its data, but its widgets disappear (within
5 seconds), and its admin keys, MCP keys, console sessions and single sign-on
stop working until it is reactivated. Scheduled crawls pause. Every platform
action is written to the tenant's own audit log as the actor
`platform operator`, so tenants can see what the operator did, with secrets
redacted like the admin API's entries ([audit log](api.md#audit-log)).

`externalId` holds your own customer or billing id (unique), and `metadata`
up to 30 string labels such as plan or region.

**Attachment storage.** A visitor's uploads count against
`UPLOAD_BYTES_PER_DAY_SUBJECT` only once accepted (an upload refused for
storage, or a file that cannot be read, does not count). The per-tenant cap
`UPLOAD_STORAGE_PER_TENANT` is off by default (`0`): with retention days at
`0` (keep conversations forever) any cap fills up in normal use, and from
then on every upload is refused with 429. Set retention days first; add a
cap only as a safety net above what the retention keeps.

Keep the platform token out of tenant hands: it controls every tenant. Put
the platform API behind your internal network if you can (it lives under
`/v1/platform/`).

## Console access

People sign in to the console with single sign-on or with a password of the
console's own ([access.md](access.md)). For the e-mails that passwords need
(set-password links, forgot password, notices), set `SMTP_URL` and
`MAIL_FROM` ([configuration](configuration.md#data)); without them, admins copy
links and hand them over. Behind a reverse proxy, set `TRUST_PROXY`: sign-in
attempts are held per client address, and without it every person shares the
proxy's.

**The first sign-in.** A new installation has no person yet: its sign-in page
shows the admin key first (no account has a password and no single sign-on is
set up). `seed` prints the key on the first run (`/opt/m-ai-a/first-run.txt`
with the single-server kit and Oracle Cloud; the Helm chart's notes give the
`seed` command). Sign in with it, invite yourself as Owner under **Team and
sign-in**, set your password from the link and set up two-step verification.
Keep the key for automation and emergencies; from then on it is under **Other
ways to sign in**. Approving the tools of MCP servers needs a person: an admin
key cannot (`person_only`, [MCP](mcp.md#approving-tools)).

### The `console-access` command

When nobody can get into an organization's console (its only owner lost
their second factor, or single sign-on stopped working while its passwords
are off), whoever runs the server can let people back in. It adds no power:
they already hold `SECRET_KEY` and the database. It only works typed by a
person in a terminal: it asks for the e-mail (or the organization id) again
before it changes anything, has no `--yes`, and does nothing when it is not
run interactively.

```bash
# In the image (docker compose exec allocates a terminal; with kubectl use exec -it):
docker compose exec server node dist/cli/consoleAccess.js list --tenant ten_…
# From a source checkout:
pnpm --filter @m-ai-a/server console-access list --tenant ten_…
```

| Command | What it does |
| --- | --- |
| `list --tenant <id>` | The organization's people: role, how they sign in, second factors, and whether passwords are allowed. |
| `password-link --tenant <id> --email <e-mail>` | Prints a set-password link once (an invitation for someone without a password, else a reset); a new link ends older ones. Refused while the organization's passwords are off, and for a disabled person. |
| `reset-second-factor --tenant <id> --email <e-mail>` | Removes the person's authenticator app, passkeys and recovery codes and signs them out; they are told by e-mail, and an owner or admin sets up a new factor at the next sign-in. |
| `unlock --tenant <id> --email <e-mail>` | Lets the e-mail's held sign-in attempts through again, also when it has accounts in other organizations. |
| `passwords-on --tenant <id> [--keep-passwords]` | Turns the organization's passwords back on: the way in when single sign-on stopped working while they were off. Without `--keep-passwords` the passwords people had are cleared, so follow with `password-link`. |

The organization id (`ten_…`) is `tenantId` in `GET /v1/admin/me` (with an
admin key of that organization), or in the platform API's tenant list. The
link is printed only on the terminal: it is never logged or stored, and it is
as good as the password it sets, so hand it over safely. Every run for an
existing organization, refused ones included, is written to that
organization's audit log as `auth.recovery-cli`, by actor type `system` named
`server command line (<user>@<host>)`, with the command and the e-mail.

## Readiness check

The product has no publish step: a widget answers as soon as a site has its code. The readiness check
says, for each widget, what is ready and what is still missing, with the fix and a link to the console
page where it is fixed. The console shows it under **Widgets → Embed**, after a widget or an assistant is
saved (when something blocking is open; once for the same open items and reasons), at the end of **Quick setup**, and in **Overview → Needs
attention**. Over the API: `GET /v1/admin/widgets/{id}/readiness` and `GET /v1/admin/readiness`
([api.md](api.md#admin-api)). It is advice: nothing stops a widget that is not ready.

Each item has a stable id, a severity (`blocking`: do not go live without it; `advice`: worth doing) and
a state (`ok`, `todo`, or `confirmed` by a person). Some apply only to some audiences: a check with a tag
applies only to widgets whose assistant was created from a template with that tag (`minors` for public
services and education).

| Check | Severity | Open when (`reason`) | Fix |
|---|---|---|---|
| `allowed_websites` | blocking | no site listed (`none`), or `*` (`any_site`) | Widgets → Allowed websites |
| `model` | blocking, can be confirmed | no language model answers the assistant's alias, so it answers with quotes only (`quotes_only`); confirm it when quotes only is intended | AI models |
| `privacy_notice` | blocking | the widget links no privacy notice (`missing`) | Widgets → Privacy notice |
| `ai_disclosure` | blocking, can be confirmed | the assistant's own notice does not name AI (`custom_text`): it is searched for the terms of the widget's languages (such as "artificial intelligence", "intelligenza artificiale", "chatbot", "人工智能"; `AI_TERMS` in `apps/server/src/readiness/aiNotice.ts`) and the short forms AI, IA, KI written in capitals as a word of their own. A notice that says it in other words is confirmed by a person. Empty uses the widget's built-in notice, which says it. The notice judged is the one the widget shows: for a widget in another language than the assistant's `mainLanguage`, the assistant's version in the widget's language. Each other language the widget offers with a notice of its own is judged too: one without the words opens the item (`version_text`, or with `custom_text`; `params.versions`: `language`, `text`). A confirmation covers those notices only when there are some | Assistants → Disclaimer, Texts for visitors |
| `sources` | blocking; advice when every source synced | an assistant that answers only from knowledge has none (`none`), a source failed (`failed`) or never synced (`not_synced`); as advice (1.0.46), a source whose last sync read it only in part (`partial`) or refused a much shorter list that waits to be accepted (`list_refused`), with `params.partial` and `params.refused` (their names) | Knowledge |
| `retention` | blocking | conversations are kept forever (`forever`) | Settings (owners) or `DEFAULT_RETENTION_DAYS` |
| `safeguards` | blocking, can be confirmed | a safeguard the assistant's template turns on is off (`off`: moderation, prompt-injection checks, masking of personal data); confirm a deliberate difference, with a note on why | Assistants |
| `handoff` | blocking | handoff is on and nobody receives the requests: no contact page, nobody who answers in the Inbox, no webhook for `handoff.requested` (`nobody`) | Assistants → Human handoff, Team, Webhooks |
| `paused` | advice, not confirmable | the widget is paused (`paused`; `params`: `since`, `by`, `mode`): it answers nobody until it is resumed ([pausing a widget](api.md#pausing-a-widget)); only while it lasts | Widgets → Resume |
| `model_expiry` | advice; blocking once a date has passed | a model connection that may answer the assistant is near its *Available until* date (`expiring`) or past it (`expired`) | AI models |
| `output_marking` | advice | a model that may write the assistant's answers (failovers included) marks nothing (`none`), or nobody stated how (`not_stated`); `params.models` lists them, `connected: false` for the server's own. Only while a language model answers and answers may be longer than 200 tokens (the threshold of the AI Act's Code of Practice; they may be up to 4096) | AI models → How answers are marked; the server's own: `outputMarking` in `models.json` or `*_OUTPUT_MARKING` |
| `quality_tests` | advice | no quality test with questions (`no_suite`), never run (`never_run`), running (`running`), last run not finished (`run_failed`), fewer than `READINESS_EVAL_PASS_PERCENT` of the questions passed (`below`), the assistant had another model alias at the last run (`alias_changed`), the last run did not record which model answered (`model_not_recorded`: runs before 1.0.43), or the model that answers first now is not the one that answered most questions of the last run (`model_changed`: another connection or order, the first one turned off or removed, or calling another provider, address or model; failovers after it do not count) | Quality tests |
| `assistant_languages` | advice | the assistant's visitor texts in other languages ([texts in other languages](api.md#texts-in-other-languages)): it has versions the chat shows but no language for its main texts (`not_set`), a version in that language, which is not used (`version_in_main`), its main texts are in another language than this widget's and it has no version in the widget's (`no_version_for_widget`: they show under the widget's interface), a version the chat shows lacks texts the main ones have (`missing`, one line per language with `texts`; a version with only texts the server picks by the language visitors write in, such as the handoff message, is not offered as a language of the chat, so it lacks none), or a version the chat shows is in a language the widget has no interface for (`no_interface`: kept, not shown). `params.lines` lists each finding, the first gives `reason`. Only for an assistant with versions, or with main texts in another language than the widget's | Assistants → Texts for visitors |
| `widget_languages` | advice | the widget's language is "auto" while it or its assistant has versions the chat shows (`auto`: the language of the main texts is unknown), and as above for the widget's own versions (`version_in_main`, `missing`, `no_interface`) | Widgets → Default UI language, Texts for visitors |
| `suggestions_answered` | advice | a typed suggested question of a language the widget offers has no answer in the sources (`no_answer`: the [check](knowledge.md#suggested-questions-and-the-sources) finds no passage to quote; it still shows while a model answers and is hidden while answers are only quotes; `params.lines`, one per language with `texts`), or some have not been checked yet (`not_checked`, `params.count`: the check runs in the background after each change). Only for a widget whose languages have typed suggested questions, of an assistant with knowledge sources | Assistants → Suggested questions, or Knowledge |
| `suggestions_feed` | advice | the assistant's [feed of suggested questions](knowledge.md#a-feed-of-suggested-questions) has failed for more than a day, or for one read less often for longer than its interval (by an hour: the next read has failed too; 25 hours for a daily feed or one synced by hand), counted from its first failed read since the last good one (`failing`; `params.lastReadAt`, and `keepDays`: its last items show for 7 days after that read; a read in progress is not a failure). A shorter outage is not shown: it loses nothing. Whatever its status, also for a feed synced only by hand: its items stop showing within a day (`expiring`) or have stopped (`expired`); `params.until`. Only for an assistant with a feed | Knowledge → the feed |
| `suggestions_quotes` | advice | a language the widget offers has suggested questions while a model answers, but none while answers are only quotes: none of them is ready for quotes (`none_left`), or some have not been checked yet (`not_checked`); `params.languages`. Only for a widget with suggested questions, of an assistant with knowledge sources | Assistants → Suggested questions, or Knowledge |
| `privacy_review` | blocking, manual | until a person confirms that the data-protection officer has reviewed the privacy notice and the processing of this chat; open again when a setting that changes how visitors' personal data is processed changes (listed below) | Confirm in the readiness list |
| `minors_safeguards` (tag `minors`) | advice, manual | until a person confirms that the safeguards are on and that the AI model's terms allow these users; open again when the safeguards or the models that may write the answers (as configured) change | Confirm in the readiness list |

Manual items are never decided by the server. A person with `config:write` confirms them, and the open items
that can be confirmed, with an optional note (who decided, on which document); the confirmation records who
and when, is in the audit log (`readiness.confirm`, `readiness.withdraw`) and can be withdrawn. The note is
stored in the audit event and goes out with the `audit.recorded` webhook event. Deleting a widget, or its
assistant, deletes its confirmations.

A confirmation holds for what the item judged when it was given (its `covers` in `checks.ts`, kept as a
fingerprint): the notice's text, the assistant and alias for quotes only, the safeguard settings and the
template's, and for the manual items what the table says. When that changes, the item is open again and shows
the earlier confirmation as outdated (`confirmation.outdated: true`), to be confirmed again. Only an open item
can be confirmed: otherwise the API answers `409` with `reason: "not_open"`. A confirmation covers what the person
read: each open item that can be confirmed carries its `fingerprint`, sent back with the confirmation; when the
item changed meanwhile (another tab or admin saved another text), nothing is recorded, the API answers `409` with
`reason: "changed"` and the console shows the item again as it is now. A confirmation stored by someone else after
the item was read is kept, never replaced (`409`: `not_open` when it covers the same, else `changed`); one sent
while the widget is being deleted is not stored. Each item also carries a `revision`, which counts its
confirmations and withdrawals and is sent back with both: once another one was recorded since the item was read
(also one confirmed and withdrawn again, which looks the same), nothing is recorded (`409 changed`), so a
confirmation read before a withdrawal does not bring it back and a withdrawal removes only the confirmation it
showed. A withdrawn confirmation keeps its row for the revision only, without who, the note or what it covered. Confirmations given before 1.0.43 have no fingerprint and are
open again once.

The data-protection officer's review (`privacy_review`) covers the settings that change how visitors' personal
data is processed (`PRIVACY_REVIEW_COVERS` in `checks.ts`). A change to any of these opens it again:

- the assistant the widget uses;
- the websites the widget may run on (`allowedOrigins`): another site is another place visitors' data comes
  from; their order does not count;
- the models that may receive visitors' text, by provider, address and model (the sub-processors): those that
  answer, failovers included; those of the helper calls (search query rewrite, safety checks, follow-up
  questions, handoff summaries: the `fast` alias when it keeps the data as close as the assistant's); those
  that may analyse the questions for insights (`fast`, `standard`, and an alias of the tenant's assistants or
  of their runs in the last 90 days that may see questions those two may not, within the assistant's data
  limit); the embeddings and reranking models. As configured: a model paused after failures or refused by the
  address guard for now still counts, and for `private` the models a pause may let in (a trusted failover
  answering first, the search models it allows). A new API key does not count, nor does another order of the
  same models (the review covers which models may receive the text, not which one answers first); another
  connection, address or model does. Fewer of them does not: the review holds while each model is one it covered (a model
  disconnected, an alias whose last run left the 90 days), and opens again once one is new;
- masking of personal data;
- how long conversations are kept;
- memory of a visitor across conversations;
- handoff: on or off, its contact page, and whether anyone answers in the Inbox;
- webhooks that send visitors' data (every event except `source.synced` and `audit.recorded`), with their
  addresses and events;
- the privacy notice's address, its own address in each language the widget offers that has one
  (`texts.<lang>.privacyUrl`; only when there are some, so a widget without them keeps its review), and the acknowledgement asked before the first
  question (`theme.privacyAck`): on or off and, while on, its texts per language (the built-in ones too), the
  days after which it is asked again, and what else waits for it (`alsoBefore`; only once something does, so a
  widget without it keeps its review);
- conversation history in the visitor's browser, and where it is kept;
- feedback comments on or off (`features.feedback`): visitors' free text kept with the message;
- the weekly insights digest;
- the actions and MCP servers the assistant can call (enabled ones, with their addresses, and whether an action
  sends who the signed-in visitor is: *Signed-in users only; forward their identity*, `requireUser`), and functions
  of the site;
- attachments, voice input (the browser's speech service), and signed-in visitors only.

Anything else keeps the confirmation: a save that changes nothing, the greeting, the tone, the instructions
and other texts, the sources, the safeguards (their own item), the look. The websites and feedback comments are
in the list as a safe default, until the customer's data-protection officer decides they need no new review. A
setting added later that changes the processing is added to `PRIVACY_REVIEW_COVERS`, its test and this list.

A new check is one entry in `apps/server/src/readiness/checks.ts` (id, severity, optional tags, fix page,
rule or manual), its words in `static/admin/lib/readiness.js` and a row here.

### Model end dates in the status report

Hosted models are retired and keys expire. `deploy/single-server/status.sh` counts the connections near their
date and gives the earliest (section *model end dates*). Which ones (tenant, connection, model) only with
`status.sh --names` in a terminal on the server: the Operations workflow runs it without, since anyone can read the
Actions logs of a public repository. Days count from today in the time zone of whoever reads them: the console
uses the viewer's (the browser's), like the overview; `status.sh` the server's local date. `status.sh` reads
the bundled database only: with `DATABASE_URL` set in `.env` to another host it says *not read*, and the console
shows them. Another status report that reads the database can use:

```sql
SET TIME ZONE 'Europe/Rome';  -- the zone whose today counts; without it, the database's
SELECT t.name AS tenant, m.name, m.model, m.available_until, m.available_until - current_date AS days_left
FROM model_connections m JOIN tenants t ON t.id = m.tenant_id
WHERE m.enabled AND m.available_until IS NOT NULL AND m.available_until <= current_date + 60
ORDER BY m.available_until;
```

(60 is `MODEL_EXPIRY_WARNING_DAYS`; a negative `days_left` has passed.) It holds no personal data and no secret, but it
names tenants and connections: keep its output out of logs that others can read.

## Monitoring

`/healthz` (process alive) and `/readyz` (database reachable, and not
shutting down) for probes; `/metrics` in Prometheus format. Without
`METRICS_TOKEN`, `/metrics` is public (in production a warning is logged at
start): set the token, or block the path at the proxy. Until 1.0.48 at the earliest every metric
is also served under its name before 1.0.45 (`ea_runs_total` for `ga_runs_total`...), so dashboards and
alerts keep working while you switch them to the `ga_` names. Useful alerts:

| Signal | Metric |
| --- | --- |
| Answers failing | `rate(ga_runs_total{status="failed"}[5m])` relative to all runs |
| Slow first token | `histogram_quantile(0.95, rate(ga_time_to_first_token_ms_bucket[5m]))` |
| Model provider trouble | `rate(ga_model_failovers_total[5m]) > 0` |
| Model deployment paused after failures | `increase(ga_model_circuit_open_total[15m]) > 0` |
| Daily token budget used up (answers in extractive mode) | `increase(ga_budget_extractive_runs_total[1h]) > 0` |
| Questions waiting or refused for capacity (the widget gets 429 `busy`) | `ga_queued_runs > 0`, `rate(ga_rejected_total[5m])` by `reason` |
| Webhooks failing | `rate(ga_webhook_deliveries_total{status="error"}[15m])` |
| Guardrail classifier unavailable | `rate(ga_guardrail_checks_total{result="error"}[15m])` |
| Spend | `increase(ga_model_tokens_total[1d])` by deployment |

Traces go to any OpenTelemetry backend ([configuration.md](configuration.md#tracing-opentelemetry)),
and every log line is JSON with a request id that also appears in error
responses and in the widget's `error` event.

**One line per answer.** When an answer ends the server logs `run ended`
(`info`, or `warn` when it failed) with `requestId` (of the question's
request), `tenantId`, `runId`, `status`, the failure `code` (`model_error`,
`timeout`, `internal_error`, `executor_lost`, `cancelled`, `widget_paused`
(status `cancelled`: cut off by a pause of the widget), or `taken_over`
when another instance had already ended it), `modelAlias`, `model` (the
deployment that answered) and `timings`:

| Field | |
| --- | --- |
| `queueMs` | Waiting for a free place (`MAX_CONCURRENT_RUNS`) |
| `rewriteMs` | Rewriting a follow-up question for the search |
| `retrievalMs` / `rerankMs` | Knowledge searches (all of the answer's), and the reranker's part of them |
| `firstTokenMs` / `totalMs` | From the start of the run, the queue included |
| `failovers` | Deployments that failed before their first token, and why; `phase`: `answer` or `helper` (1.0.42; none before) |
| `helpers` | Tokens of the helper calls per deployment (1.0.42); the run's token counts include them |
| `extractive` | `budget` (daily token budget used up), `model` (no language model could answer) or `none` |

The same `timings` are stored on the run and returned for each answer by
`GET /v1/admin/conversations/{id}/runs`. When a widget uses up its daily
token budget, a `warn` line says so once per widget per UTC day (per
instance).
