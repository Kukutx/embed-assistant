# Single server (Docker Compose + Caddy)

The cheapest production-shaped setup: one Linux VM (a free Oracle Cloud Arm instance, or any VPS with 1+ vCPU and 2+ GB RAM) running Postgres, the server and Caddy, which obtains and renews HTTPS certificates. The image is built for amd64 and arm64.

```bash
# On the server, as root (or with sudo):
curl -fsSL https://raw.githubusercontent.com/Kukutx/m-ai-a/main/deploy/single-server/install.sh -o install.sh
sudo DOMAIN=assistant.example.com KEYS_FILE=./keys.env bash install.sh
```

- `DOMAIN`: point its DNS A record at the server first. Without a domain, leave it out and the script uses `<public-ip>.sslip.io` (a free name that resolves to the IP), which also gets a certificate.
- `KEYS_FILE`: `KEY=value` lines merged into `.env`, for example `ANTHROPIC_API_KEY=…` and `OPENAI_API_KEY=…`. An OpenRouter key (`sk-or-…`) is pointed at OpenRouter automatically, as the failover provider.
- Open TCP 80 and 443 in the cloud's network rules (Oracle: the VCN security list). The script opens the VM's own firewall.

On Oracle Cloud, [`../oracle-cloud`](../oracle-cloud/) creates the VM, the network rules and runs this script for you from Cloud Shell.

The script prints the console URL and the first admin key (also saved in `/opt/m-ai-a/first-run.txt`, readable by root only). Running it again keeps the existing settings, data and certificates (installed before 1.0.45: see [below](#installed-before-1045)). Then check the server from your own computer, the way visitors reach it, with the [deployment check](../../docs/operations.md#checking-a-deployment) (also after every upgrade).

## Operations

| Task | Command (in `/opt/m-ai-a`) |
| --- | --- |
| Logs | `docker compose logs -f server` |
| Status | `./status.sh`: version and health, containers, memory, disk, the latest backups and how many AI models are near their *Available until* date (which ones: `./status.sh --names`) (exits 1 when the server does not answer). From GitHub: the Operations workflow, see [`../ssh-deploy`](../ssh-deploy/) |
| Upgrade | `./upgrade.sh 1.0.32` (or `latest`): pulls it, waits until it is ready and checks the version, then runs your `after-upgrade.sh` if there is one. To upgrade from GitHub Actions after each release, see [`../ssh-deploy`](../ssh-deploy/) |
| Change settings | edit `.env`, then `docker compose up -d` |
| Serve another site | add `sites/<name>.caddy` (for example `www.example.com { reverse_proxy app:8080 }`), then `docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile` |
| Update the deployment files | run `install.sh` again: it replaces `docker-compose.yml`, `backup.sh`, `status.sh` and `upgrade.sh`, keeps `.env`, `Caddyfile`, `sites/`, data and certificates |
| Backup now | `./backup.sh` (daily at 03:30 by cron; 14 kept in `backups/`) |
| Semantic search without an API | run `install.sh` again with `LOCAL_EMBEDDINGS=1`: a multilingual embedding model (bge-m3, about 1.3 GB of memory) runs next to the server, then *Sync* each source once to embed it |
| Off-site backups | set `BACKUP_UPLOAD_URL` in `.env` to a write URL prefix, e.g. an Oracle Object Storage pre-authenticated request ending in `/o/` (on Oracle Cloud, [`offsite-backup.sh`](../oracle-cloud/README.md#off-site-backups) sets it up without copying anything) |
| Restore | `docker compose stop server`, then `docker compose exec -T db sh -c 'pg_restore -U postgres -d "$POSTGRES_DB" --clean --if-exists' < backups/<file>.dump`, then `docker compose start server` (a server that starts during a restore finds some tables not loaded yet; copies made before 1.0.45 are named `embed-assistant-*.dump`) |

## Moving later

Nothing here is tied to the host. To move to a managed database (Supabase, Neon, RDS, Cloud SQL, Azure), restore a backup there with `pg_restore`, set `DATABASE_URL` in `.env` and run `docker compose up -d server`; to move the app, run the same image on any container platform or with the [Helm chart](../helm/m-ai-a). Keep `SECRET_KEY` with it: stored secrets are encrypted with it.

## Installed before 1.0.45

Servers installed before 1.0.45 (as embed-assistant) keep their data. Run `install.sh` once, before or after upgrading to 1.0.45: it brings the `upgrade.sh` that can [go back below 1.0.45](#going-back-to-a-version-before-1045).

- On a server installed before 1.0.45, `install.sh` run again moves `/opt/embed-assistant` to `/opt/m-ai-a` and leaves a link at the old path. It writes the compose project name (`COMPOSE_PROJECT_NAME=embed-assistant`) and the database name (`POSTGRES_DB=embed_assistant`) into `.env`, so the same volumes and the same database stay in use. It renames the version line to `M_AI_A_VERSION`, replaces the backup cron file with `/etc/cron.d/m-ai-a-backup`, and turns the deploy-gate actions into aliases of the new ones (see [`../ssh-deploy`](../ssh-deploy/)).
- `upgrade.sh` writes `POSTGRES_DB` and `COMPOSE_PROJECT_NAME` into `.env` when they are missing, and keeps the version line that the compose file reads.
- Each release is published both as `ghcr.io/kukutx/m-ai-a` and, until 1.0.48, as `ghcr.io/kukutx/embed-assistant`. Both scripts pull a version that exists only under the old name and tag it under the new one.

The old names keep working until 1.0.48 at the earliest: the database default, the path link, the version line `EMBED_ASSISTANT_VERSION` and the old deploy-gate actions.

## Going back to a version before 1.0.45

Ten minutes after it starts, 1.0.45 moves the stored secrets (model connection API keys, action, MCP server and knowledge source headers, webhook and widget identity secrets, the single sign-on client secret) to a key that earlier versions cannot read, and logs a warning that says so. Before an earlier version starts, they must be moved back, with the 1.0.45 image and while no 1.0.45 server runs:

- **`upgrade.sh` of 1.0.45 or later** (also through the Deploy workflow of [`../ssh-deploy`](../ssh-deploy/)): `./upgrade.sh 1.0.44` does it. It stops the server, moves the secrets back and starts 1.0.44.
- **Any other way** (an `upgrade.sh` from before 1.0.45, because `install.sh` was not run again; or `docker compose` by hand), in the install folder, in this order:
  1. `docker compose stop server`
  2. `docker compose run --rm --no-deps server node dist/cli/rotateSecrets.js --before-1.0.45` (`.env` still names 1.0.45)
  3. If `docker-compose.yml` names the image `ghcr.io/kukutx/m-ai-a` (a compose file of 1.0.45 or later), set it back to `ghcr.io/kukutx/embed-assistant`: versions before 1.0.45 exist only under that name. Then set the version line in `.env` to the earlier version and run `docker compose up -d server` (or the old `./upgrade.sh <version>`).

  The order matters: a 1.0.45 server still running would move the secrets forward again.

An earlier version started without this answers, but cannot use those secrets: its log and the console's *Overview → Health and forecast* list them, and nothing is lost. Do not rotate or re-enter these secrets on the earlier version: it says the widget's identity secret must be rotated, and rotating it breaks every site backend that signs user tokens with it. Set the version line back to 1.0.45 and do steps 1 to 3.
