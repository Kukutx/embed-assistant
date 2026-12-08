# Rename embed-assistant → m-ai-a: what changes and what stays

Decided on 2026-12-07: the project and its repositories are named **m-ai-a**, the internal short name `ea` becomes `ga`, and every name on the wire stays. The GitHub repository was renamed to `Kukutx/m-ai-a` the same day (17:18; GitHub redirects the old address). The commercial name is still open and names users see will come from branding settings, so this rename introduces no brand.

A review of the first run (2026-12-07) found that renaming the Docker image and the Helm chart breaks installed servers and Helm releases. Both keep their names for now; *Follow-ups* lists the steps that rename them safely.

## Running it

```bash
node scripts/rename/rename.mjs --dry-run      # planned moves and line edits, and what keep entries held back
node scripts/rename/rename.mjs                # apply; needs a clean working tree
node scripts/rename/rename.mjs --check        # exit 2 if anything would still change (a second run changes nothing)
node scripts/rename/rename.mjs --dry-run --report   # the count tables below
```

Then run the checks of CONTRIBUTING.md, `pnpm e2e`, `docker build` and `helm lint deploy/helm/embed-assistant`. Helm was not installed on the machine of the runs of 2026-12-07: there the chart is linted by the pull request's CI `helm` job (`.github/workflows/ci.yml`: `helm lint` and `helm template` on `deploy/helm/embed-assistant`).

On a newer main: run `--dry-run` first. The script stops without writing when an old name is left that no keep entry or keep scope explains (classify it in `rules.json`), and prints `note: rule … matched nothing` for a rule whose text moved. Read the *Held back* list: a keep pattern that is too wide shows up there.

## How it works

Everything is data in [`rules.json`](rules.json); `rename.mjs` only applies it.

- **skip**: files never read: `pnpm-lock.yaml`, this folder, and the guards of the wire names (they must fail when a name changes, so the rename never edits them).
- **keep**: protected patterns, each with its reason. Before every rule, every keep match in the file is masked, so no rule can change it. After all rules, each file must still hold every keep match it had, or nothing is written. A rule whose whole pattern matches a keep entry's example is refused at start.
- **keepScopes**: folders where the project-name rule does not run. In the install kits only GitHub addresses change; in the Helm chart only GitHub addresses and the chart's own template names. Old names left in them are explained by the scope.
- **moves**: none (the chart keeps its folder).
- **rules**: ordered `pattern → replace` with optional `files`, `exclude`, `excludeScopes`, `unless` (skip a file that already holds that text) and `enabled: false` (kept for later, not run; the summary names it). The broad `project-name` rule runs last.
- Idempotent: after a run no rule pattern is left outside keep spans; the inserted entry is guarded by `unless`. `--check` after the run proves it.

## What changes (counts on main f998990)

| Rule | Changes | Files | What |
|---|---:|---:|---|
| changelog-entry | 1 | 1 | Entry under *Before you upgrade* of the unreleased version: the image and the chart stay, nothing to do |
| github-urls | 19 | 13 | `github.com/Kukutx/…`, `raw.githubusercontent.com/Kukutx/…` and the folder a clone creates, `cd m-ai-a` (deploy kits 8, READMEs 4, chart 3, rollout docs 2, the image's source label in the Dockerfile 1, the address in operations.md that fetches `upgrade.sh` 1). The crawler's user agent keeps the old address inside it (keep entry user-agents) |
| helm-template-names | 53 | 13 | The chart's named templates `ea.fullname`, `ea.labels`… → `ga.*`: internal to the chart, nothing installed refers to them |
| helm-release-examples | 3 | 2 | `helm install/template ea` → `ga` (docs, CI): the example release name of new installs |
| console-element-ids | 4 | 2 | Console datalist ids `ea-timezones`, `ea-model-names` → `ga-*` |
| mcp-request-ids | 1 | 1 | JSON-RPC ids `ea-N` → `ga-N` (opaque to servers) |
| docs-db-user-example, docs-backup-file-example | 3 | 1 | Example user and dump names in operations.md |
| test-install-path | 2 | 1 | Example path in cli.test.ts |
| project-name | 24 | 18 | README titles, docs prose (mcp, operations, privacy), package descriptions, root package name, comments, the `seed` and start-up log lines, `scripts/smoke.mjs` messages |
| container-image | off | | The image switch, kept for *Follow-ups* 2 |

Total: 110 edits in 44 files, no move. Main f998990 had gained #71, #72 and #73 since the tool was written on 8984f53: their new old names are kept (keep entries installed-paths and crawler-name). A dry run of these rules on main's files (f998990's files checked out in the rename worktree, then put back) planned exactly the branch's changes from main at 96c1ffb, line for line in all 44 files (2026-12-07). Two later changes are by hand, and the script does not make them: the `bearerTokenSecret` example comment in the chart's `values.yaml` (95187bf) and the CI check that a release installed as `ea` keeps its names (`.github/workflows/ci.yml`, job `helm`; keep entry helm-release-check holds the rules off it). On a newer main, apply both again after the run. Run again on main after #74 (visitor languages) and #75 (suggested questions), 2026-12-08: the same 109 edits in 44 files; the old names those two added (part names, storage keys, workspace imports, the widget's types) are kept by the existing entries, with the counts below. And after the database and Caddy image pins (#76), 2026-12-08: 110 edits in 44 files, one more than before (the address in operations.md that fetches `upgrade.sh` for installs before 1.0.32); the old names the pins added (the default database in the image docs and CI, an installed path) are kept by the existing entries.

## What stays: the names the decision lists

| Name on the wire | Keep entry | Matches | Why it stays |
|---|---|---:|---|
| Session tokens: issuer `embed-assistant`, audience `embed-assistant:chat` | session-token | 2 | Issued tokens, and the other servers of a rolling update, verify them |
| `ea-signature` HMAC and canonical string, `ea-user-*` headers | action-headers | 41 | Sites' backends verify them (also `ea-conversation-id`) |
| Webhook headers and event names | webhook-headers | 27 | Receivers check them; event names hold no old name |
| MCP client/server name `embed-assistant` | mcp-name | 6 | Also the WWW-Authenticate realm and the client config example key. The title stays too: see *Names users see* |
| Key prefixes `ea_admin_`, `ea_mcp_`, `ea_cs_` | key-prefixes | 44 | Plus `ea_whs_` (widget secrets) and the secret-masking rule |
| `EmbedAssistant` global | widget-global | 193 | With `EmbedAssistantConfig`, the type names, `__embedAssistantMount` (loader ↔ chat file, cached apart), `embedAssistantChat` (history state) |
| `data-*` attributes | data-attributes | 87 | `data-embed-assistant`, `data-embed-assistant-loader`, the `data-ea-*` variants |
| `--ea-*` CSS properties | css-properties | 690 | Sites set them |
| `ea-*` part names | part-names | 1274 | Class names in the open shadow root; sites, their tests and our e2e select them |
| Storage keys | widget-storage-keys, console-storage-keys | 57 + 23 | Visitors' conversations, handoffs, acknowledgements; the console's sign-in, language, theme, brand cache, inbox state, readiness check already shown |
| Script URL path | loader-url | 34 | `/widget/loader.js`, and `/widget/embed-assistant.d.ts` that sites download |
| Database default `embed_assistant` | database-default | 38 | Also the test databases named after it |
| Existing env names | env-names | 10 | `EMBED_ASSISTANT_VERSION` in installed `.env` files; no other env name holds the old name |
| Workspace packages `@embed-assistant/*` | workspace-scope | 130 | Kept, as the decision says unless there is a reason: not published, and renaming touches ~100 files and every open branch for no effect outside the repo. To rename later: remove this entry, re-run, `pnpm install` |
| Docker image `ghcr.io/kukutx/embed-assistant` | container-image-name | 9 | Kept (review of 2026-12-07): `ghcr.io/kukutx/m-ai-a` does not exist; only the old name has tags (1.0.14 to 1.0.34, 1.0.40, latest). Installed servers pin a version in `.env`, running `install.sh` again replaces their compose file, and `upgrade.sh`'s rollback tags the image that ran before under the name it ran with. Both compose files, the Helm values, the release workflow, CONTRIBUTING and the rollout docs keep it. The Dockerfile's source label points at the renamed repository |
| Helm chart `embed-assistant` | scope helm-chart, helm-chart-name, helm-release-check | 10 left + 13 + 2 | Kept (review of 2026-12-07): `.Chart.Name` is the base of every resource name and of the `app.kubernetes.io/name` selector label, so a renamed chart creates an installed release's resources again under new names, or fails on the Deployments' selectors, which cannot change. The folder stays equal to the chart name (`helm lint`); its values, notes, mount path `/etc/embed-assistant` and CI values keep the name, and so do the links to the folder, the docs' example Secret `embed-assistant-env` and the CI check that renders the chart as a release installed as `ea` |
| Page event `embed-assistant:loaded` | page-event | 3 | Sites listen for it before calling the API |

## Kept although the decision does not list them (something outside checks them too)

| Keep entry / scope | Matches | What |
|---|---:|---|
| stored-secrets-key | 1 | HKDF salt `embed-assistant`: changing it makes every stored secret unreadable |
| cross-version-names | 6 | Postgres notify channels and advisory-lock keys (old and new servers during an update), the `ea_oidc` sign-in cookie |
| metric-names | 47 | `ea_*_total`… in `/metrics`, used by dashboards and alerts |
| telemetry-names | 15 | Log `service`, tracer, default `service.name`, `embed_assistant.*` span attributes |
| crawler-name, user-agents | 7 + 11 | robots.txt agent and `<meta name>`, and comments calling its robots.txt group the one for every embed-assistant (since #71 a site can also address the operator's `FETCH_USER_AGENT`); User-Agents of crawls, actions, webhooks, SSO, MCP, the smoke check (site firewalls may allow them by name) |
| deploy-action | 2 | Default deploy-gate action, installed on servers as `/etc/deploy-gate/embed-assistant` |
| installed-paths | 21 | `/opt/embed-assistant` and the deploy-gate actions `/etc/deploy-gate/embed-assistant`, `…-status`, `…-backup` that the kits installed, also where they are named outside the kits: the status.sh test (#72) reads the status action from `deploy/ssh-deploy/README.md` |
| widget-runtime-props, php-helper | 14 + 26 | `eaName`/`eaNonce`; `ea_widget()`, `ea_b64url()` and `embed_assistant.php` that sites copied |
| scope installed-state | 63 left | `deploy/single-server`, `oracle-cloud`, `ssh-deploy`: `/opt/embed-assistant`, the image, cron, logs, backup names and their cleanup patterns, the backup's instance metadata key, OCI VM/VCN/bucket/policy names. Running a kit again must find what it installed |
| scope embed-contract | 187 left | Widget sources, tests and build, examples: all of it is the embed contract |
| scope history | 21 left | CHANGELOG history and applied migrations |

### Names users see (until branding and the commercial name)

| Keep entry / scope | Matches | What |
|---|---:|---|
| user-visible-names | 8 | Console default product name, MCP server title, OpenAPI title, demo page title (and the manual sentences quoting them) |
| widget-console-messages | 14 | `[embed-assistant]` prefix in the site's browser console, quoted in the manuals |
| scope user-manuals | 34 left | `docs/guide/`: every mention is one of the above or a widget name |

They would show the new project name to customers before the commercial name is chosen. They change with branding (configurable product name) and the commercial name. To change them now: remove the patterns from `user-visible-names` / `widget-console-messages` (or the scope) and re-run.

## Guards

- `apps/server/test/wireNames.test.ts`: session token claims (and a token made before the rename still verifies), action headers and the HMAC canonical string, the Standard Webhooks signature and event names, the MCP client name, key prefixes and masking, the HKDF vector, the crawler name, metric names, the default database, every env name of `config.ts` (98 on main f998990), `EMBED_ASSISTANT_VERSION`, 80 literals and the Helm chart's names. The literals: MCP server name and realm, headers, channels, locks, cookie, every user agent (also the console's test webhook and the deployment check), all 10 `embed_assistant.*` span attributes, the console's browser keys (also those read before the page paints and the per-tenant and per-person ones), `/widget/*`, the default deploy-gate action of the Deploy and Operations workflows, the upgrade, status and backup actions in `deploy/ssh-deploy` and the actions its deploy key may run, and what installed servers use: the image in both compose files, the Helm values and the release workflow, the database in both compose files, `backup.sh` and `status.sh`, the backup's instance metadata key where `offsite-backup.sh` writes it and `backup.sh` reads it, the version line where `install.sh` writes it and `upgrade.sh` reads, writes and restores it, the install folder `/opt/embed-assistant`, the backup cron file and its log (also where `status.sh` reads it), the backup file name and its 14-day cleanup, and the Oracle Cloud VM and bucket names. The chart's names: its name and folder, `.Chart.Name` as the base of the name and the full name, the full name `<release>-<chart>`, and both `app.kubernetes.io/name` lines (labels and selector labels).
- `packages/widget/test/wireNames.test.ts`: the loader's path, `window.EmbedAssistant` and its methods, `embed-assistant:loaded`, `data-embed-assistant`, all 25 `data-*` options, `EmbedAssistantConfig` and the command queue, `[embed-assistant]` messages, storage keys (conversation, handoff, teaser), history key, mount hook, `data-ea-*` variants, the 57 documented `--ea-*` tokens, 148 `ea-*` parts, `embed-assistant.d.ts`.
- `e2e/legacy-embed.spec.js`: a page with the old script-tag snippet (queued `on` and `setContext`, `embed-assistant:loaded`, a site rule `[data-embed-assistant]{--ea-accent}`) and one with the single-page-app snippet (`EmbedAssistantConfig`, queued `open`, `dataset.embedAssistantLoader`): the chat opens and answers, and the conversation survives a reload under its old key.
- `.github/workflows/ci.yml`, job `helm`: renders the chart as a release installed as `ea` and requires `name: ea-embed-assistant` and `app.kubernetes.io/name: embed-assistant`. Not run on 2026-12-07 (no Helm on that machine): its two greps were tried on a hand-written Deployment shaped like the chart's, passing with today's names and failing with either one renamed.
- Proven by mutation on 2026-12-07: 42 single renames of wire names, each caught by the unit guards; 5 caught by the e2e (host attribute, loaded event, storage key, `EmbedAssistantConfig`, message part class). Of the checks added for main f998990, renaming `FETCH_USER_AGENT`, the readiness key, the Operations action or the status action was each caught; each of the 38 checks added after the review fails when its name is renamed once in its file. Of the 16 checks added after the second review (13 literals, the two label lines, the full name), each fails when one of its names is changed once in its file (22 mutants).

## Follow-ups

1. Done 2026-12-07: the GitHub repository is `Kukutx/m-ai-a`. Its old addresses redirect only while no repository named `Kukutx/embed-assistant` exists again: never create one.
2. **Rename the image**, in this order (until the last step everything installs and deploys `ghcr.io/kukutx/embed-assistant`):
   1. By hand (keep entry container-image-name protects the line from every rule): in `.github/workflows/release.yml`, step `meta`, replace `images: ghcr.io/kukutx/embed-assistant` with the list below, and update the release literal of the server guard. Every release then publishes both names; keep entry release-old-image protects the old one's line from the last step.
      ```yaml
                # Also published under the old name "embed-assistant": servers installed before the rename pull that one.
                images: |
                  ghcr.io/kukutx/m-ai-a
                  ghcr.io/kukutx/embed-assistant
      ```
   2. Copy every existing tag of the old name to the new one, with its platforms, e.g. `docker buildx imagetools create -t ghcr.io/kukutx/m-ai-a:<tag> ghcr.io/kukutx/embed-assistant:<tag>` for 1.0.14 to 1.0.34, 1.0.40 and `latest`.
   3. Make the package `ghcr.io/kukutx/m-ai-a` public (a package that Actions creates can start private) and check `docker pull ghcr.io/kukutx/m-ai-a:<version>` signed out.
   4. Make `deploy/single-server/upgrade.sh`'s rollback tag the image that ran before under the reference that `docker compose config --images server` resolves after `.env` is restored, not under the name the container ran with: once a compose file names the new image, `docker compose up --pull never` would find nothing under it.
   5. Then drop keep entry `container-image-name`, switch on rule `container-image`, run the script, update the image literals of the server guard and say in the CHANGELOG that installed servers may keep the old name, which still gets every release.
3. **Rename the Helm chart** only in a major version: a chart named `m-ai-a` must keep an installed release's resource names and selector labels, by documenting `nameOverride: embed-assistant` for releases installed before, or by finding the release's existing Deployment with `lookup` and keeping its name. The first run moved the chart's folder and had two rules for it, here as they were in its `rules.json` (the folder move under `moves`; the rules under `rules`, before `project-name`, which runs last):
   ```json
   { "id": "helm-chart-folder", "from": "deploy/helm/embed-assistant", "to": "deploy/helm/m-ai-a", "why": "Decision: the Helm chart takes the new name." }
   ```
   ```json
   {
     "id": "helm-nameoverride-note",
     "files": ["deploy/helm/m-ai-a/values.yaml"],
     "pattern": "^nameOverride: \"\"$",
     "flags": "m",
     "unless": "chart's old name",
     "replace": "# Releases installed with the chart's old name \"embed-assistant\": set nameOverride to\n# \"embed-assistant\" to keep their resource names and selector labels.\nnameOverride: \"\"",
     "why": "Decision, note for the chart: its name is the base of resource names and of the app.kubernetes.io/name selector label."
   },
   {
     "id": "helm-chart-path",
     "excludeScopes": ["history"],
     "pattern": "((?:deploy/helm|\\.\\./helm)/)embed-assistant(?![\\w-])",
     "replace": "$1m-ai-a",
     "why": "Links and commands that name the moved chart folder, also in the installed-state kits."
   }
   ```
4. Local folders, compose projects and image tags named after the old project are renamed by whoever owns them.
