# Notes for coding agents

Read [CONTRIBUTING.md](CONTRIBUTING.md) first: setup, checks and the rules for changes. This file adds where things are and the traps that cost time.

## Where things are

| What | Where |
|---|---|
| Wire schemas and types, the single source of truth | `packages/protocol/src` (`index.ts` public API, `admin.ts` admin API) |
| Chat widget | `packages/widget/src`: `loader.ts` runs on every page view; `app.ts`, `chat/`, `views/` are the lazy chunk; `i18n/` holds the visitor texts, one file per language (English in the chat UI, the others fetched as `dist/i18n/<code>.json`) |
| Server | `apps/server/src`: `http/routes/` one file per area, `runs/` agent loop and handoff, `models/` providers and failover, `knowledge/` sources and search, `insights/` overview and capacity, `db/store.ts` SQL, `i18n/languages/` server texts for visitors (one file per language), `i18n/messages.ts` language detection and choice |
| Database changes | `apps/server/migrations/NNN_name.sql` |
| Admin console | `apps/server/static/admin` (layout in CONTRIBUTING) |
| Manuals for people who use the product (English, Italian) | `docs/guide/` |
| Docs for developers and operators | `docs/*.md`; design decisions in `docs/adr/` |

## Rules that are easy to miss

- Migrations: a new numbered file, additive only (new nullable or defaulted columns, no renames or drops), so the previous version still runs on the new schema. Say in `CHANGELOG.md` what a rollback loses.
- Every change gets a line under `## x.y.z (Unreleased)` in `CHANGELOG.md`.
- A changed visible text is changed everywhere it lives: console catalogs, widget `i18n/<code>.ts` (all languages), server `i18n/languages/<code>.ts` (all languages), and where `docs/guide/` quotes it. A new language is one file in each of those two folders plus a line in each `index.ts` (`apps/server/test/languageLists.test.ts` names what is missing).
- Errors sent to the console or the widget carry a stable code (and details) that the client translates. Never pass raw upstream or library text to people.
- Nothing tied to one customer, site, model or provider; examples use `example.com`.
- No secrets in code, logs, errors or the audit log.

## Traps

- The server and the widget import the protocol's `dist/`: after changing `packages/protocol`, run `pnpm --filter @embed-assistant/protocol build` before typechecking them.
- `packages/widget/build.mjs` enforces bundle budgets (the numbers are there). The loader runs on every page view: keep libraries and anything not needed before the chat opens out of it.
- Database tests drop and recreate the schema of `TEST_DATABASE_URL`: never point it at a real database. One file: `node scripts/test-db.mjs inbox`. Agents working in parallel need one test database each.
- On Windows use the Node scripts (`scripts/test-db.mjs`); `scripts/*.sh` need a POSIX shell.
