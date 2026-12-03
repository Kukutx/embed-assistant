# Operations

How to run embed-assistant in production: deployment, scaling, backups,
upgrades, key rotation and tenant management. The server is one stateless
Node.js process; all state is in Postgres.

## Deploying

**Docker Compose** (one host): see the README quick start. Put Postgres on a
volume you back up, and set `PUBLIC_BASE_URL` to the HTTPS URL behind your
reverse proxy (`TRUST_PROXY=true` there).

**One VM with HTTPS** (a free Oracle Cloud Arm instance, any VPS):
[`deploy/single-server`](../deploy/single-server/) installs Docker, Postgres,
the server and Caddy (automatic certificates), opens the firewall and
schedules daily backups with one command.

**Kubernetes**: the Helm chart in [`deploy/helm/embed-assistant`](../deploy/helm/embed-assistant)
runs the server with a hardened pod (non-root, read-only root filesystem, no
capabilities, no service account token), startup/liveness/readiness probes,
a rolling update that never drops below the desired replicas, a
PodDisruptionBudget, optional HPA, Ingress, NetworkPolicy, ServiceMonitor, a
models config as a ConfigMap and a separate worker Deployment if you want one.

```bash
kubectl create secret generic embed-assistant-env \
  --from-literal=SECRET_KEY="$(openssl rand -base64 48)" \
  --from-literal=DATABASE_URL='postgres://ea:...@postgres:5432/embed_assistant?sslmode=require' \
  --from-literal=ANTHROPIC_API_KEY='...'
helm install ea deploy/helm/embed-assistant \
  --set existingSecret=embed-assistant-env \
  --set publicBaseUrl=https://assistant.example.com \
  --set ingress.enabled=true --set ingress.hosts[0].host=assistant.example.com \
  --set 'ingress.hosts[0].paths[0].path=/' --set 'ingress.hosts[0].paths[0].pathType=Prefix'
```

The chart does not run Postgres. Use a managed Postgres 15+ with the
`pgvector` extension, or your Postgres operator.

Answers stream as Server-Sent Events. Proxies in front of the server must not
buffer responses and must allow long-lived requests (ingress-nginx:
`proxy-buffering: "off"`, `proxy-read-timeout: "3600"`).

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
- **Maintenance** (retention, compaction of streamed text, scheduled crawls,
  the embedding backfill, rate-limit, session and audit clean-up) runs on a
  timer in every instance, but each task runs on one instance at a time: the
  instance that takes the task's advisory lock (`pg_try_advisory_xact_lock`)
  runs it and the others skip that round. The lock is held on a connection of
  its own, opened for the task and closed after it, so the task never waits
  for its own pool. Weekly digests work the same way.
- **Jobs** (crawling, webhook delivery, evaluations) run on every instance with
  `RUN_WORKER=true` and are claimed with `FOR UPDATE SKIP LOCKED`. Each kind
  has its own lane, so a long crawl never delays webhooks. Dedicate instances
  with `RUN_WORKER=false` on the web tier and `worker.separate=true` in Helm.
- **Database**: size the pool with `DATABASE_POOL_MAX` per instance. Each
  instance also keeps one connection for live events (`LISTEN`) and opens one
  more while a maintenance task runs, so plan for `DATABASE_POOL_MAX + 2` per
  instance; the sum over all instances must stay below the server's
  `max_connections`. A pooler such as PgBouncer must run in **session** mode:
  transaction mode breaks `LISTEN` (streams on other instances would stop
  receiving events) and the session lock taken while the vector index is
  built. Each open chat stream holds no
  connection; it waits on a shared notification channel. Each event of an
  answer is stored and announced in one statement, and its content travels
  in the notification (up to 7.5 KB), so a stream on any instance reads the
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
   same as when an instance is lost;
4. closes the database pool (up to 5 seconds) and exits.

The orchestrator must wait longer than that, or it kills the process first
and those answers are only marked failed about 12 seconds later
(`RUN_REAPER_STALE_MS`) by another instance. Keep `SHUTDOWN_GRACE_MS` about 10 seconds below its limit:

| Runs on | Its limit | With the default 25 s |
| --- | --- | --- |
| Kubernetes (Helm chart) | `terminationGracePeriodSeconds` (60), which also covers `preStopSleepSeconds` (5) before SIGTERM | fits; up to `45000` fits too |
| Kubernetes defaults | 30 seconds | lower it to `15000`, or raise the grace period |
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
150 ms or 400 characters, in one statement that stores the event and
announces it with its content, and streams no longer read each event back.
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

## Backups and restore

What to keep:

| Item | Why |
| --- | --- |
| The Postgres database | Everything: configuration, knowledge, conversations, audit log. |
| `SECRET_KEY` (and any `SECRET_KEY_PREVIOUS`) | Stored secrets (widget identity secrets, action and MCP headers, webhook and SSO secrets) are encrypted with it. A restored database without its key loses those secrets. Keep it in your secret manager, separately from the database backups. |
| `models.json` and your environment | To recreate the deployment. |

**Recommended**: continuous archiving with point-in-time recovery (managed
Postgres backups, or `pgBackRest` / `WAL-G` for self-managed servers), plus a
daily logical dump kept elsewhere:

```bash
pg_dump --format=custom --no-owner "$DATABASE_URL" > ea-$(date +%F).dump
```

**Restore** into an empty database with the same major Postgres version and
the `vector` extension available, then start the server with the same
`SECRET_KEY`:

```bash
createdb embed_assistant
pg_restore --no-owner --dbname "$DATABASE_URL" ea-2026-11-20.dump
```

Pending migrations are applied when the server starts. Practise a restore
regularly; a backup you have never restored is a hope, not a backup.

Knowledge from crawled sites can always be rebuilt with a sync, but uploaded
files and pushed documents exist only in the database.

## Upgrading

Within 1.x, upgrades are drop-in: the `/v1` API and the widget stay backward
compatible, and migrations only add (columns with defaults, new tables,
indexes). The usual procedure:

1. Read the [changelog](../CHANGELOG.md).
2. Back up (or check that point-in-time recovery is current).
3. Roll out the new image. The first instance to start applies migrations
   under an advisory lock; the others wait for it. Old instances keep serving
   during the rollout because the schema changes are additive.

All pending migrations run in one transaction, and every table lock they take
is held until the last one commits. A migration that alters a busy table (or
builds an index on a large one) makes old instances wait on that table for the
whole batch. The changelog says when a release does this; then create its
indexes by hand first with `CREATE INDEX CONCURRENTLY`, or upgrade in a short
maintenance window.

Rolling back the image is safe after an additive migration; the database is
not rolled back.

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
   code 2 if a value cannot be decrypted with any configured key.
3. After the longest session lifetime (`SESSION_TTL_SECONDS`, 12 hours by
   default), remove `SECRET_KEY_PREVIOUS` and redeploy.

Single sign-on attempts in progress during the switch (a few minutes) may
need to be retried. Rotating `SECRET_KEY` does not change widget identity
secrets, admin keys or webhook signing secrets themselves; rotate those
individually in the console or API if they may have leaked.

## Tenants

One installation can serve many tenants (customers, business units or
environments), fully isolated in every query. With `PLATFORM_ADMIN_TOKEN` set,
operators manage them over the platform API:

| Call | |
| --- | --- |
| `POST /v1/platform/tenants` `{ name, externalId?, metadata?, adminKeyName? }` | Create a tenant; returns its first admin key once. |
| `GET /v1/platform/tenants?limit=&cursor=&status=&externalId=&q=` | List with 30-day usage (conversations, tokens). |
| `GET /v1/platform/tenants/{id}` | One tenant. |
| `PATCH /v1/platform/tenants/{id}` `{ name?, externalId?, metadata?, status? }` | Rename, relabel, `suspended` or `active`. |
| `POST /v1/platform/tenants/{id}/keys` `{ name }` | Recovery admin key for a tenant locked out of its console. |
| `DELETE /v1/platform/tenants/{id}` | Delete the tenant and all its data. Only after suspending it. |

A **suspended** tenant keeps its data, but its widgets disappear (within
5 seconds), and its admin keys, MCP keys, console sessions and single sign-on
stop working until it is reactivated. Scheduled crawls pause. Every platform
action is written to the tenant's own audit log as the actor
`platform operator`, so tenants can see what the operator did.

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

## Monitoring

`/healthz` (process alive) and `/readyz` (database reachable, and not
shutting down) for probes; `/metrics` in Prometheus format. Without
`METRICS_TOKEN`, `/metrics` is public (in production a warning is logged at
start): set the token, or block the path at the proxy. Useful alerts:

| Signal | Metric |
| --- | --- |
| Answers failing | `rate(ea_runs_total{status="failed"}[5m])` relative to all runs |
| Slow first token | `histogram_quantile(0.95, rate(ea_time_to_first_token_ms_bucket[5m]))` |
| Model provider trouble | `rate(ea_model_failovers_total[5m]) > 0` |
| Model deployment paused after failures | `increase(ea_model_circuit_open_total[15m]) > 0` |
| Daily token budget used up (answers in extractive mode) | `increase(ea_budget_extractive_runs_total[1h]) > 0` |
| Questions waiting or refused for capacity (the widget gets 429 `busy`) | `ea_queued_runs > 0`, `rate(ea_rejected_total[5m])` by `reason` |
| Webhooks failing | `rate(ea_webhook_deliveries_total{status="error"}[15m])` |
| Guardrail classifier unavailable | `rate(ea_guardrail_checks_total{result="error"}[15m])` |
| Spend | `increase(ea_model_tokens_total[1d])` by deployment |

Traces go to any OpenTelemetry backend ([configuration.md](configuration.md#tracing-opentelemetry)),
and every log line is JSON with a request id that also appears in error
responses and in the widget's `error` event.

**One line per answer.** When an answer ends the server logs `run ended`
(`info`, or `warn` when it failed) with `requestId` (of the question's
request), `tenantId`, `runId`, `status`, the failure `code` (`model_error`,
`timeout`, `internal_error`, `executor_lost`, `cancelled`, or `taken_over`
when another instance had already ended it), `modelAlias`, `model` (the
deployment that answered) and `timings`:

| Field | |
| --- | --- |
| `queueMs` | Waiting for a free place (`MAX_CONCURRENT_RUNS`) |
| `rewriteMs` | Rewriting a follow-up question for the search |
| `retrievalMs` / `rerankMs` | Knowledge searches (all of the answer's), and the reranker's part of them |
| `firstTokenMs` / `totalMs` | From the start of the run, the queue included |
| `failovers` | Deployments that failed before their first token, and why |
| `extractive` | `budget` (daily token budget used up), `model` (no language model could answer) or `none` |

The same `timings` are stored on the run and returned for each answer by
`GET /v1/admin/conversations/{id}/runs`. When a widget uses up its daily
token budget, a `warn` line says so once per widget per UTC day (per
instance).
