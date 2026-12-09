# Rename to m-ai-a, short name ga: what changes, the aliases, what stays

The project is named **m-ai-a** and its internal short name `ea` becomes `ga` (decided 2026-12-07). The first rename (1.0.43) kept every name on the wire. The second one (2026-12-09, shipped in 1.0.45) renames those too. An old name stays only in two cases:

- **As a compatibility alias.** Something already installed reads it: a site's page or stylesheet, a backend, a key in a script, a dashboard, or a server of the previous version during a rolling update. The alias sits next to the new name, and the new name comes first.
- **As history.**

The GitHub repository is `Kukutx/m-ai-a`. Never create a repository named `Kukutx/embed-assistant` again: the old address redirects only while no such repository exists.

## Running it

```bash
node scripts/rename/rename.mjs --dry-run            # planned moves and edits, and what keep entries held back
node scripts/rename/rename.mjs                      # apply; needs a clean working tree
node scripts/rename/rename.mjs --check              # exit 2 if anything would still change
node scripts/rename/rename.mjs --dry-run --report   # the count tables below
```

**On an open branch**, after this rename is on main:

1. Merge main.
2. Run `--dry-run` and read the plan.
3. Commit, then run the script.
4. Run `pnpm install` if a `package.json` changed.
5. Run `--check`, which must exit 0.

The script stops without writing in three cases:

- **An old name is left that no rule converts and no keep entry or scope explains.** Rename it by hand, or add a rule.
- **A file holds more matches of a keep entry than the entry counts for it**, for example a copied alias line. Rename the extra old name. If it really is a new alias, mark its line and raise the count (see *How it works*).
- **A rule would change a protected name.**

The note `rule … matched nothing` is normal on a branch that is already renamed.

Then run the checks of CONTRIBUTING.md and `pnpm e2e`.

## How it works

Everything is data in [`rules.json`](rules.json); `rename.mjs` only applies it.

- **skip**: files never read:
  - `pnpm-lock.yaml`, which `pnpm install` refreshes;
  - this folder;
  - the three guards (*Guards*). They write each new name and each alias by hand, so that they fail when a name changes.
- **keep**: the aliases. An entry has:
  - a `pattern`;
  - a `line`, a regex the match's line must also match. Code lines carry the comment `alias until 1.0.48`, the database-name lines `before 1.0.45`, and doc lines name 1.0.45 or 1.0.48. The old image's line in the release workflow is part of a list and holds no comment: its entry matches the whole line;
  - a `count` per file: the most matches that file may hold. More stops the run; fewer is fine, so older branches can run it too.

  Before every rule, each keep match is masked, so no rule can change it. After all rules, each file must still hold every keep match it had, or nothing is written. Because of `line` and `count`, an old name that only happens to equal an alias, but is not on a marked alias line, is converted like any other. A rule whose whole pattern matches a keep entry's example is refused at start.
- **keepScopes**: files where no rule runs (`excludeScopes`), and where the old names left over are explained: `history`, the CHANGELOG and the applied migrations.
- **moves**: `examples/php/embed_assistant.php` → `examples/php/m_ai_a.php`.
- **rules**: ordered `pattern → replace`, with optional `files`, `exclude`, `excludeScopes`, `unless` and `enabled: false`.
  - The short-name rules convert `ea-`/`ea_`/`EA-`/`EA_` only where no letter or digit comes before, so `idea-` and `area_` stay. An escape sequence (`\nea_…`, `\bea_…`) counts as no letter.
  - `oldNames` is the same search the *Done* check runs. Every match left after the rules must be explained by a keep entry or a scope.
- Idempotent: a second run changes nothing, and `--check` proves it.

## Mapping

| Old | New | Where |
|---|---|---|
| `embed-assistant` | `m-ai-a` | Workspace packages `@m-ai-a/*`; `data-m-ai-a`; storage keys `m-ai-a:<widget>:<name>`, console keys `m-ai-a-admin-*`; event `m-ai-a:loaded`; `/widget/m-ai-a.d.ts`; MCP, crawler, tracer and log service names; user agents; titles; prose |
| `embed_assistant` | `m_ai_a` | Default database, test databases, span attributes `m_ai_a.*`, `m_ai_a.php` |
| `EmbedAssistant`, `embedAssistant` | `MAiA`, `mAiA` | `window.MAiA`, `MAiAConfig`, `MAiAApi`, `__mAiAMount`, `mAiAChat`, `dataset.mAiALoader` |
| `EMBED_ASSISTANT_` | `M_AI_A_` | Environment names |
| `ea-` | `ga-` | `--ga-*` tokens, `ga-*` classes, `data-ga-*` variants, `ga-*` action headers, element ids, MCP request ids, temporary folders |
| `EA-` | `GA-` | Header names as the docs write them (`GA-Signature`, `GA-User-*`, `GA-Conversation-Id`) |
| `ea_` | `ga_` | Key prefixes `ga_admin_`, `ga_mcp_`, `ga_cs_`, `ga_whs_`; metrics `ga_*`; channels `ga_run_events`, `ga_conversation_events`; cookie `ga_oidc`; `ga_widget()`, `ga_b64url()` |
| `eaName`, `eaNonce` | `gaName`, `gaNonce` | Properties on the widget's shadow root |
| `embed-assistant:<task>` | `m-ai-a:<task>` | Advisory-lock keys |

## What changes (counts on main af54d15)

| Rule | Changes | Files | By area |
|---|---:|---:|---|
| project-name | 316 | 169 | apps/server/src 100, packages/widget 99, apps/server/test 37, docs 24, apps/server/static 16, e2e 12, root 10, docs/guide 6, examples 6, scripts 3, others 3 |
| page-api | 171 | 32 | packages/widget 55, root 38, docs 25, docs/guide 24, examples 13, apps/server/static 11, others 5 |
| page-api-camel | 13 | 9 | packages/widget 12, examples 1 |
| snake-name | 42 | 20 | apps/server/src 13, docs 7, root 4, docs/guide 4, e2e 4, examples 4, apps/server/test 3, scripts 3 |
| short-name-dash | 2,020 | 47 | packages/widget 1,870, docs 90, e2e 36, apps/server/test 13, apps/server/src 7, root 2, docs/guide 2 |
| short-name-dash-upper | 23 | 8 | apps/server/static 10, docs 8, apps/server/src 4, packages/protocol 1 |
| short-name-underscore | 104 | 43 | apps/server/src 38, docs 22, apps/server/test 16, docs/guide 14, examples 8, apps/server/static 3, e2e 2, packages/protocol 1 |
| short-name-camel | 14 | 4 | packages/widget 13, docs 1 |
| upper-name, short-name-upper-underscore, short-name-examples, helm-template-names | 0 | 0 | Their names were only in the deploy files, out of these runs (below); they convert what a branch adds |
| move php-helper-file | 1 file | | `examples/php/embed_assistant.php` → `examples/php/m_ai_a.php` |

Total: 2,703 edits in 222 files and one move, outside the deploy files (install kits, compose files, workflows, Dockerfile, Helm chart, the HKDF salt): those were renamed by hand on chore/rename-ga-deploy, with their aliases, and merged here (dd71447). On main af54d15 the current rules plan exactly the branch's mechanical commit c48d302. They also plan two lines that c48d302 missed and later commits fixed by hand: the `\nea_active_runs` in `ops.ts` and the `\bea_admin_` in `e2e/start-server.mjs`. The lock file comes from `pnpm install`. Made by hand on top: the aliases, the three guards, the docs and the CHANGELOG entry.

## The aliases

Each alias is removed in 1.0.48 at the earliest, once every known install runs 1.0.45 or later. Every code line of an alias carries the comment `alias until 1.0.48`. The database-name lines carry `before 1.0.45`.

| # | Old name, still read | New name | Keep entry | What installed thing reads it | Tested in | Removed in |
|---|---|---|---|---|---|---|
| 1 | `--ea-*` tokens on the host element; `--ea-brand` on the page | `--ga-*` | alias-tokens | Sites' stylesheets set them. `withOldTokens` in `setStyle` rewrites each `var(--ga-x, …)` to `var(--ga-x, var(--ea-x, …))`, so the new name wins | widget wireNames; e2e legacy-embed (`--ea-accent`) | 1.0.48 |
| 2 | Classes `ea-*` in the shadow root | `ga-*` | none: **no alias** | Never a documented interface, and the widget has no `part` attribute. A class alias would double about 150 classes on every element. The CHANGELOG tells sites to switch | widget wireNames checks the `ga-*` classes | no alias |
| 3 | Host attributes `data-embed-assistant`, `data-ea-*` | `data-m-ai-a`, `data-ga-*` | alias-host-attributes | Sites' CSS selects `[data-embed-assistant]` and `[data-ea-scheme=dark]`…; the host carries both names | widget wireNames; e2e legacy-embed | 1.0.48 |
| 4 | `window.EmbedAssistant`, `EmbedAssistantConfig`, the queue; types `EmbedAssistantApi`, `EmbedAssistantConfig` | `window.MAiA`, `MAiAConfig`, `MAiAApi` | alias-page-api | Sites' snippets and code. The two globals are the same object, the new config is read first, both queues run, and the declarations keep the old types as aliases | widget wireNames; e2e legacy-embed (both snippets) | 1.0.48 |
| 5 | Event `embed-assistant:loaded` | `m-ai-a:loaded` | alias-loaded-event | Sites wait for it before calling the API; both events fire | widget wireNames; e2e legacy-embed | 1.0.48 |
| 6a | Widget storage under `embed-assistant:` | `m-ai-a:` | alias-widget-storage | Visitors' browsers: conversation, handoff, notices, privacy acknowledgement, teaser. Moved once at load, and a value under the new key wins | widget wireNames; e2e legacy-embed (after a reload) | 1.0.48 |
| 6b | Console storage `embed-assistant-admin-*` | `m-ai-a-admin-*` | alias-console-storage | Operators' browsers: sign-in, language, theme, brand cache, inbox state. Moved once before the page paints | server wireNames (literal) | 1.0.48 |
| 7 | Key prefixes `ea_admin_`, `ea_mcp_`, `ea_cs_` | `ga_…` | alias-key-prefixes | Keys in scripts and MCP clients, and open console sessions. The database stores the hash of the whole key, so only the prefix check needed the alias. Logs mask both shapes | server wireNames; sso.test.ts | 1.0.48 |
| 8 | Session token issuer `embed-assistant`, audience `embed-assistant:chat` | `m-ai-a`, `m-ai-a:chat` | alias-session-token | Open chats hold tokens for up to `SESSION_TTL_SECONDS` (12 h). See *Decisions* | server wireNames | 1.0.48 |
| 9 | Action headers `ea-signature`, `ea-user-*`, `ea-conversation-id` | `ga-…` | alias-action-headers | Sites' backends check them. Each is sent under both names with the same value; the signed string holds no name | server wireNames | 1.0.48 |
| 10 | Cookie `ea_oidc` | `ga_oidc` | alias-state-cookie | A console sign-in started before the upgrade (10 min). The callback reads and clears both | sso.test.ts | 1.0.48 |
| 11 | Channels `ea_run_events`, `ea_conversation_events`; lock keys `embed-assistant:<task>`, `embed-assistant:digests` | `ga_…`, `m-ai-a:…` | alias-channels-locks | 1.0.44 instances on the same database during a rolling update: LISTEN and NOTIFY on both channels (the copy on the old channel is marked `n:1` so new instances ignore it), and periodic tasks take both locks | streaming.test.ts; locks.test.ts | 1.0.48 |
| 12 | Database `embed_assistant` | `m_ai_a` for new installs | alias-database-name | Existing installs keep their database. See *Decisions* | startup.test.ts | 1.0.48 (the start-up hint; existing installs keep the database) |
| 13 | Version line `EMBED_ASSISTANT_VERSION` in `.env` | `M_AI_A_VERSION` | alias-install-kit | `.env` files that `install.sh` wrote before 1.0.45: the compose files read `${M_AI_A_VERSION:-${EMBED_ASSISTANT_VERSION:-latest}}`, `install.sh` run again renames the line, `upgrade.sh` writes the name the compose file reads and restores either | server wireNames (literals); one-off proof on the deploy branch: the kit's dry run | 1.0.48 |
| 14 | Metrics `ea_*` | `ga_*` | alias-metrics | Dashboards and alerts. See *Decisions* | api.test.ts | 1.0.48 |
| 15a | Crawler name `embed-assistant` in robots.txt groups and `<meta name>` | `m-ai-a` | alias-crawler-name | Sites' robots.txt and meta tags. See *Decisions* | server wireNames | 1.0.48 |
| 15b | `embed-assistant-ingest` in the crawler's default User-Agent (`FETCH_USER_AGENT`, `safeFetch.ts`): `m-ai-a-ingest/1.0 (+https://github.com/kukutx/m-ai-a; formerly embed-assistant-ingest)` | `m-ai-a-ingest` | alias-crawler-name | Sites' firewall rules that allow or block the crawler by name. See *Decisions* | server wireNames | 1.0.48 |
| 16a | `/widget/embed-assistant.d.ts` | `/widget/m-ai-a.d.ts` | alias-types-file | TypeScript sites that download the declarations; same body | smoke.test.ts; widget wireNames | 1.0.48 |
| 16b | `ea_widget()` | `ga_widget()` | alias-php-helper | PHP pages that call the copied helper: a one-line wrapper in `m_ai_a.php` | server wireNames (literal); `php -l` | 1.0.48 |
| 17 | Image `ghcr.io/kukutx/embed-assistant` | `ghcr.io/kukutx/m-ai-a` | alias-image, alias-install-kit | Servers and Helm releases installed before 1.0.45 pull the old name: every release publishes both; the kits pull a version that exists only under the old name and tag it under the new one | server wireNames (literals); one-off proof on the deploy branch: the kit's dry run | 1.0.48 |
| 18 | Helm chart `embed-assistant` | `m-ai-a` | alias-helm-chart | Releases installed before 1.0.45: the chart's name is part of every resource name and of the Deployments' selector, which cannot change. `nameOverride: embed-assistant` keeps them; an upgrade without it stops before changing anything | CI job `helm` renders a release installed as `ea` with the override and a new one as `ga`; server wireNames (literals). The lookup check that stops an upgrade without the override has no repeatable test: one-off proof on k3s (deploy branch) | the upgrade check 1.0.48; the override stays for those releases |
| 19 | HKDF salt `embed-assistant` | `m-ai-a` | alias-secret-salt | Stored secrets written before 1.0.45: the old salt's key decrypts, never encrypts. Each server moves them to the new salt 10 minutes after it starts, once no server before 1.0.45 is connected; `rotateSecrets.js --before-1.0.45` moves them back for a rollback | secretSalt.test.ts; server wireNames (both salts' vectors) | 1.0.48, with the move |
| 20 | Install folder `/opt/embed-assistant` | `/opt/m-ai-a` | alias-install-kit | `install.sh` run again moves it and leaves a link at the old path | server wireNames (literals); one-off proof on the deploy branch: the kit's dry run | 1.0.48 (the move block of `install.sh`) |
| 21a | Compose default database `embed_assistant`, when `POSTGRES_DB` is unset | `POSTGRES_DB` in `.env` (`m_ai_a` for new installs) | alias-install-kit | The database of installs before 1.0.45: `install.sh` and `upgrade.sh` write `POSTGRES_DB` into `.env` when it is missing | server wireNames (literals); one-off proofs on the deploy branch: Docker and the kit's dry run | 1.0.48: the default can become `m_ai_a` |
| 21b | Compose project named after the folder (`embed-assistant`) | the `COMPOSE_PROJECT_NAME` pin in `.env` | alias-install-kit | The volumes of installs before 1.0.45: `upgrade.sh` writes the pin when it is missing, and the move writes it | server wireNames (literals); one-off proofs on the deploy branch: Docker and the kit's dry run | 1.0.48: the backfill lines; the pin in each `.env` and `install.sh`'s `setenv` stay |
| 22 | Deploy-gate actions `embed-assistant`, `-status`, `-backup` | `m-ai-a`, `-status`, `-backup` | alias-install-kit, alias-deploy-gate | Deploy keys of servers set up before 1.0.45 may run only the old actions: `install.sh` makes them run the new ones, and the Deploy and Operations workflows fall back to them | server wireNames (literals); one-off proof on the deploy branch: the kit's dry run (workflow fallback, gate, alias) | 1.0.48 |
| 23 | Backups `embed-assistant-*.dump`, cron file `/etc/cron.d/embed-assistant-backup`, log `/var/log/embed-assistant-backup.log` | `m-ai-a-*` | alias-install-kit | The 14-day cleanup removes both names, `install.sh` replaces the old cron file, `status.sh` reads either log | server wireNames (literals); one-off proof on the deploy branch: the kit's dry run | 1.0.48 |
| 24 | Oracle Cloud VM and network `embed-assistant`, bucket `embed-assistant-backups`, policy `embed-assistant-backup-lifecycle`, backup prefix `embed-assistant-` | `m-ai-a`, `m-ai-a-backups`… | alias-oracle-cloud | `create-vm.sh` and `offsite-backup.sh` use a resource made before 1.0.45 when there is no new one; the lifecycle rule covers both backup names | server wireNames (literals); otherwise only `bash -n` and shellcheck, not run against Oracle Cloud | 1.0.48 |
| 25 | Instance metadata key `embed_assistant_backup_url` | `m_ai_a_backup_url` | alias-oracle-cloud, alias-install-kit | A `backup.sh` of either version finds the upload address: `offsite-backup.sh` writes both keys, `backup.sh` reads both (with only the old key it uploads under the old name, which that bucket's rule deletes) | server wireNames (literals); one-off proof on the deploy branch: the backup-url check | 1.0.48 |
| 26 | Chat session tokens signed with the old salt's key | the new salt's key | alias-secret-salt | Tokens issued by 1.0.44 (up to `SESSION_TTL_SECONDS`, 12 h) still verify | secretSalt.test.ts | 1.0.48 |
| 27 | Connection name `postgres.js` of servers before 1.0.45 | `m-ai-a` (or `PGAPPNAME`) | none (no old project name) | The secret move waits while a connection with that name exists | secretSalt.test.ts | 1.0.48, with the move |
| 28 | Single sign-on state signed with the old salt's key | the new salt's key | none (no old name in the code) | A console sign-in started on 1.0.44 (state cookie, 10 minutes) finishes on 1.0.45 | sso.test.ts | 1.0.48 |
| | Tests and doc notes of these aliases | | alias-tests, alias-docs | They name the old names on purpose and go with the aliases | | with the aliases |

Rows 13 and 17 to 27 come from chore/rename-ga-deploy (the deploy files' rename, merged in dd71447); its report has the reasoning and the proofs of each (Docker, k3s, the kit's dry runs).

### Decisions

- **Alias 8, session token.** Tokens are issued with the new issuer and audience, and both pairs are accepted. During a rolling update a 1.0.44 instance refuses a token from a 1.0.45 one, once. The widget answers that 401 by starting a new session and retrying, so the chat goes on: the CHANGELOG says so. Issuing the old values during the alias period was not needed.
- **Alias 12, database name.**
  - The new name applies to new installs only: `POSTGRES_DB=m_ai_a` in `.env.example`. The compose files keep the default `embed_assistant` (deploy branch), so an existing install without `POSTGRES_DB` keeps its database.
  - Installs set `DATABASE_URL`: the compose files, the Helm chart and the kits all do. The default in `config.ts` (`localhost/m_ai_a`) applies only to a server started without it, in development. `scripts/dev.sh` builds its URL from `POSTGRES_DB` and keeps `embed_assistant` as its default.
  - There is no start-up fallback to the other name: two names could split one install's data. Instead, when the configured database is missing but `m_ai_a` or `embed_assistant` exists on the same server, start-up names it and says to set it, instead of suggesting to create an empty one.
  - Existing installs keep the database name for good. Only the start-up hint and the `dev.sh` default can go in 1.0.48.
- **Alias 14, metrics.** One line serves both names: the `/metrics` route appends a copy of the text with `ga_` changed to `ea_`, about 2 KB more per scrape.
- **Alias 15, crawler.**
  - Sites opted out of the old name, so the crawler obeys robots.txt groups and `<meta name>` for `m-ai-a` and for `embed-assistant`, as one level.
  - The default User-Agent is `m-ai-a-ingest/1.0 (+https://github.com/kukutx/m-ai-a; formerly embed-assistant-ingest)`, so firewall rules that match the old name by substring keep matching.
  - A product token for each name was not used: one product token is the convention.

### Not aliased, and why

| Old name | Why no alias |
|---|---|
| User-Agents of action calls, webhooks, single sign-on and MCP (`embed-assistant-action/1.0`, `-webhooks/1.0`, `-sso/1.0`, `-mcp/<version>`, now `m-ai-a-*`) | They reach systems the operator configures (action backends, webhook receivers, the identity provider, MCP servers), whose allow rules can name the new User-Agents before the upgrade; the CHANGELOG says so. Only the crawler's User-Agent keeps the old name (15b): it reads other people's sites |
| Span attributes `embed_assistant.*`, tracer, default `service.name`, log `service` | An alias would double every span attribute. Operators can keep the old service with `OTEL_SERVICE_NAME`; the CHANGELOG says so |
| MCP client and server name, MCP title | Peers find servers by the name in their own configuration; these names are informational |
| `__embedAssistantMount` | The loader names the chat file it was built with (`assistant.<hash>.js`), so the two always come from one build |
| `embedAssistantChat` history state | At worst, a history entry made before the upgrade does nothing on Back, once |
| `eaName`, `eaNonce` | Set and read by the same bundle |
| `data-embed-assistant-loader` | The single-page-app snippet sets and checks it in the site's own code; the widget never reads it |
| `ea_whs_` widget secrets | The secret is used whole; existing secrets keep working |
| Workspace packages `@embed-assistant/*` | Not published |
| Element ids, MCP request ids, test databases, temporary folders | Internal |

## What stays

- **History**, scope `history`:
  - the CHANGELOG entries of past versions;
  - the 1.0.45 entry, which names the old names on purpose;
  - the applied migrations.
- **This folder and the three guards** (skip).
- **Third-party names:** none in the tree. cPanel's `ea-nodejs` is not used.

Final search (`ea-`, `ea_`, `EA_`, `--ea-`, `data-ea-`, `embed-assistant`, `embed_assistant`, `EmbedAssistant`, `EMBED_ASSISTANT`): every match is on a marked alias line, in a guard, in this folder or in history.

## Guards

- **`apps/server/test/wireNames.test.ts`** checks:
  - session claims, and old tokens still verify;
  - the action headers under both names;
  - webhook signatures and event names, and the MCP name;
  - key prefixes, old keys accepted and masked;
  - the HKDF vectors of both salts;
  - the crawler name and the old robots group and meta tag, and the User-Agent;
  - metric names, the default database, every env name of `config.ts`;
  - the literals: one row per name written in code, including each alias constant, and for the deploy files each new name next to the old one it still reads (59 rows).
- **`packages/widget/test/wireNames.test.ts`** checks:
  - the loader path and `window.MAiA`;
  - `window.EmbedAssistant` with its queue and event, `EmbedAssistantConfig`;
  - `data-m-ai-a` and `data-embed-assistant`, every `data-*` option;
  - storage keys and the one-time move from the old prefix, where the new value wins;
  - `data-ga-*` and `data-ea-*` variants;
  - every documented `--ga-*` token and its `--ea-*` fallback;
  - the `ga-*` classes;
  - the type declarations and their old aliases.
- **`e2e/legacy-embed.spec.js`** runs two pages written for 1.0.44, which must open and answer:
  - the old script-tag snippet: queued `on` and `setContext`, `embed-assistant:loaded`, `[data-embed-assistant]{--ea-accent}`, a `data-ea-scheme` variant, and a conversation kept under the old key that survives a reload;
  - the single-page-app snippet with `EmbedAssistantConfig`.
- **Database-backed tests of the aliases:**
  - `sso.test.ts`: old cookie signed with the old salt, old session and key;
  - `secretSalt.test.ts`: stored secrets of the old salt are read, moved to the new one only when no older server is connected, and moved back;
  - `locks.test.ts`: both locks;
  - `streaming.test.ts`: both channels, and the marked copy is ignored;
  - `startup.test.ts`: the hint for the database name;
  - `api.test.ts`: old metric names;
  - `smoke.test.ts`: old declarations address.
- **Proven by breaking names on 2026-12-09.** In each case the named test failed, and passed again after the change was undone:
  - `ADMIN_KEY_PREFIX` changed to `gx_admin_`: server wireNames "keep their prefixes" failed (a new name).
  - The copy of the `ea-` action headers removed: server wireNames "action calls" failed (an alias).
  - The move of the old storage prefix removed: widget wireNames "moves what it kept under embed-assistant:" failed (an alias).
  - The old salt's key removed from the single sign-on callback: sso.test.ts "accepts what was made before the rename" failed with "the sign-in expired" (an alias).

## Removing the aliases (1.0.48 at the earliest)

When every known install runs 1.0.45 or later:

1. Delete the lines `grep -rn "alias until 1.0.48"` finds, the tests marked so, and the doc notes that name 1.0.48.
2. Delete the keep entries `alias-*` and the old-name rows of the guards.
3. Run `node scripts/rename/rename.mjs --check`, then the guards: an old name left behind now stops the script.
4. Add a CHANGELOG entry under *Before you upgrade*.

What installs keep for good stays: their database and compose project names in `.env`, and `nameOverride: embed-assistant` on Helm releases installed before 1.0.45.
