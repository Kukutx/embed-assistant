# Architecture

```
┌──────────── host page (any site) ────────────┐
│ <script loader.js>  ── window.EmbedAssistant │
│   Shadow DOM: launcher ──lazy──> chat UI     │
└───────────────┬──────────────────────────────┘
                │ fetch + SSE, /v1 (versioned, OpenAPI)
┌───────────────▼──────────────────────────────┐
│ Node.js server (Hono)                        │
│  sessions · conversations · runs · admin     │
│  run executor ── retrieval ── model router   │
│  job worker (crawler)                        │
└───────────────┬──────────────────────────────┘
                │ SQL, LISTEN/NOTIFY
┌───────────────▼──────────────────────────────┐
│ Postgres + pgvector                          │
│  tenants, assistants, widgets, conversations │
│  messages, runs, run_events, knowledge,      │
│  chunks (tsvector + vector), jobs, limits    │
└──────────────────────────────────────────────┘
```

## A question, end to end

1. The widget posts the question. The server checks the session, origin, the visitor's rate limit and daily budget, then, in one transaction guarded by a per-conversation advisory lock, stores the user message and a `queued` run and counts it towards its IP's hourly allowance (so a question refused for any reason uses none of it).
2. The run executor (in the same process) retrieves passages: full-text search (language-neutral tokens; CJK as bigrams; word-form folding with prefix matching) and, when configured, vector search, fused with Reciprocal Rank Fusion, then reordered by a reranker when one is configured. The access-tag filter is part of both SQL queries.
3. The prompt keeps the system instructions stable (cache-friendly) and puts sources and page context in delimited blocks marked as untrusted data.
4. The model router streams from the first available deployment of the assistant's alias (a deployment with no first token in time fails over to the next). The first words are flushed at once, then text goes out as `message.delta` events every 150 ms during the answer's first second and every 250 ms after it, or at 400 characters.
5. Every event is stored in `run_events` and announced with `pg_notify`, carrying the event itself when it fits (7,500 bytes). Postgres commits transactions that notify one at a time across the whole database server, so each instance keeps one such statement in flight, on a connection of its own: an event stored meanwhile is stored without it and announced right after, together with the others that waited, in the order they were stored. Other instances deliver it from the notification; an instance ignores its own echo. SSE handlers read the table only to start or resume (`Last-Event-ID`), after a sequence gap, or for an oversized event, so streams survive disconnects and work across instances.
6. A heartbeat updates the run every 2 s, notices cancellation requested on another instance, and stops a run that is no longer active. Runs without a heartbeat for `RUN_REAPER_STALE_MS` (12 s) are ended as `executor_lost` by any instance; a stream whose run ended without a final event sends one itself. An hour after a run ends, its text deltas are deleted (their count is kept for the inspector), and `runs.timings` records where its time went.

## Packages

- `packages/protocol`: zod schemas for every request, response and event. The server validates with them, the OpenAPI document is generated from them, and the widget imports their types only (zod never ships to browsers).
- `packages/widget`: `loader.js` (launcher, API queue, lazy load) and `assistant.<hash>.js` (UI). No framework.
- `apps/server`: HTTP layer (`src/http`), data access (`src/db/store.ts`, every function takes the tenant id), knowledge (`src/knowledge`), models (`src/models`), runs (`src/runs`).

## Multi-tenancy

Every row belongs to a tenant and every store function filters by tenant. Today a deployment usually has one tenant created by `seed`; the schema and admin keys are ready for hosting several.

## Scaling

The server is stateless apart from in-flight runs. Run several instances behind a load balancer; SSE streams can land on any instance. Postgres is the only shared component. Set `RUN_WORKER=false` on instances that should not crawl.
