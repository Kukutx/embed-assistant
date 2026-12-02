# ADR 0002: Hand-written SQL with postgres.js instead of an ORM

Status: accepted (1.0.0)

## Context
The schema uses Postgres-specific features (generated tsvector columns, `vector` without fixed dimension, partial HNSW indexes per dimension, array overlap filters, advisory locks).

## Decision
Use postgres.js with tagged-template SQL (parameterised by construction) and numbered `.sql` migrations applied under an advisory lock. Queries live next to the code that owns the data: shared tables (tenants, widgets, assistants, sources, conversations, runs) in `src/db/store.ts`, and each feature's own tables in its module (for example `src/knowledge/`, `src/evals/evals.ts`, `src/insights/`, `src/models/connections.ts`). Every query that reads tenant data takes the tenant id explicitly.

## Consequences
No ORM abstraction leaks, queries are visible and tunable, and migrations are portable SQL that any DBA can read. The cost is writing row mappers by hand, which is small at this size.
