# Contributing

1. `npm install -g pnpm@10` (or `corepack enable` on Node.js 24 and older), then `pnpm install`
2. `./scripts/dev.sh` (or start Postgres yourself and run `pnpm -r build && pnpm seed && pnpm --filter @embed-assistant/server dev`; `dev`, `seed` and `migrate` read the root `.env` if there is one, without overriding variables already set)
3. `pnpm -r typecheck && pnpm lint && pnpm test` (and `pnpm test:db` with a Postgres + pgvector database: `TEST_DATABASE_URL`, default `postgres://postgres:postgres@localhost:5432/embed_assistant_test`, whose schema is dropped and recreated)
4. Browser tests of the admin console: `pnpm -r build`, `npx playwright install chromium` once, then `pnpm e2e`. They need the same Postgres (`E2E_DATABASE_URL`, default `postgres://postgres:postgres@localhost:5432/embed_assistant_e2e`; the database is dropped and recreated on each run) and use port 8788 (`E2E_PORT`). With a Chromium already installed, set `PLAYWRIGHT_CHROMIUM_PATH` instead of installing one.

Guidelines:

- The wire protocol lives in `packages/protocol`. Changes to `/v1` must be additive (new optional fields, new event types).
- Every data-access function takes the tenant id. Never query tenant data without it.
- Keep the widget dependency-free and never assign untrusted text to `innerHTML`.
- New dependencies must be widely used and maintained; installs only accept versions older than 7 days (`minimumReleaseAge`).
- Commit messages: imperative mood, explain why.
- Admin console texts are English in the console's ES modules (`apps/server/static/admin/`: `admin.js` is the shell and router, `lib/` the shared code, `views/` one file per page), wrapped in `tx("…")` (`tx("{0} days", n)` for values). Add the translation of each new text to every file in `apps/server/static/admin/i18n/`; `console-i18n.test.ts` fails otherwise. A new language is a new `<lang>.json` plus its entry in `LANGS` (`lib/i18n.js`). A new page is a file in `views/` that exports its render function; in `lib/pages.js` import it, add it to `VIEWS` (title, render function, permission) and to a group in `GROUPS` (otherwise it is not in the menu); add it to `e2e/console.spec.js` only if it needs more than opening (every menu page is opened already).

## Releasing

1. Raise the version in every `package.json` (root, `apps/server`, `packages/protocol`, `packages/widget`) and in `deploy/helm/embed-assistant/Chart.yaml` (`version` and `appVersion`), and add a section to `CHANGELOG.md`.
2. Push to `main` and wait for CI.
3. Run the **Release** workflow by hand on `main` (Actions → Release → Run workflow), or push a tag `v<version>`. It publishes `ghcr.io/kukutx/embed-assistant:<version>` and `:latest` and creates the GitHub release.
4. Servers installed with `deploy/single-server/install.sh` upgrade with `sudo /opt/embed-assistant/upgrade.sh latest` (or a version). It pulls the server's image only; a plain `docker compose pull` would also move the database image ([operations](docs/operations.md#the-database-image)).

Within 1.x, `/v1` and the database stay backward compatible; migrations only add.
