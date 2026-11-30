#!/usr/bin/env bash
# Upgrade the server to a version, wait until it is ready and check that it reports that version.
#
#   sudo /opt/embed-assistant/upgrade.sh 1.0.32     # or "latest"
#
# The version is kept in .env (EMBED_ASSISTANT_VERSION), so a later `docker compose up` stays on it.
# When an executable ./after-upgrade.sh exists (your own checks, such as an evaluation run), it runs
# last and a failure there fails the upgrade.
set -euo pipefail
cd "$(dirname "$0")"
v=${1:-latest}
if [[ $v != latest && ! $v =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "usage: upgrade.sh [x.y.z|latest]" >&2
  exit 2
fi
if grep -q '^EMBED_ASSISTANT_VERSION=' .env; then
  sed -i "s/^EMBED_ASSISTANT_VERSION=.*/EMBED_ASSISTANT_VERSION=$v/" .env
else
  echo "EMBED_ASSISTANT_VERSION=$v" >> .env
fi
docker compose pull -q server
docker compose up -d server
probe() { docker compose exec -T server node -e "fetch('http://127.0.0.1:8787/$1').then(async (r) => { process.stdout.write(await r.text()); process.exit(r.ok ? 0 : 1); }, () => process.exit(1))"; }
ready=
for _ in $(seq 1 90); do
  if probe readyz >/dev/null 2>&1; then ready=1; break; fi
  sleep 2
done
if [ -z "$ready" ]; then
  echo "the server did not become ready: see docker compose logs server" >&2
  exit 1
fi
health=$(probe healthz)
echo "healthz $health"
if [ "$v" != latest ] && ! grep -q "\"version\":\"$v\"" <<<"$health"; then
  echo "the server reports another version than $v" >&2
  exit 1
fi
# Earlier versions' images are no longer needed.
docker image prune -f >/dev/null
if [ -x ./after-upgrade.sh ]; then ./after-upgrade.sh; fi
