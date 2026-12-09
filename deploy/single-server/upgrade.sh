#!/usr/bin/env bash
# Upgrade the server to a version, wait until it is ready and check that it reports that version.
#
#   sudo /opt/m-ai-a/upgrade.sh 1.0.32     # or "latest"
#
# The version is kept in .env (M_AI_A_VERSION), so a later `docker compose up` stays on it.
# When the new version does not become ready, or reports another version, the previous one is put back.
# When an executable ./after-upgrade.sh exists (your own checks, such as an evaluation run), it runs
# last and a failure there fails the upgrade (the new version stays: it is running and ready).
set -euo pipefail
cd "$(dirname "$0")"
v=${1:-latest}
if [[ $v != latest && ! $v =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "usage: upgrade.sh [x.y.z|latest]" >&2
  exit 2
fi
# One upgrade at a time on this host, whoever starts it.
exec 9>.upgrade.lock
if ! flock -w 600 9; then
  echo "another upgrade is still running" >&2
  exit 1
fi

# Appends KEY=VALUE to .env, on a line of its own.
addenv() {
  [ ! -s .env ] || [ -z "$(tail -c1 .env)" ] || echo >> .env
  printf '%s=%s\n' "$1" "$2" >> .env
}
# Installs before 1.0.45 name in .env the database and the compose project (volumes) they use, so that
# the compose file's defaults can change later (1.0.48) without reaching another database or volume.
grep -q '^POSTGRES_DB=' .env || addenv POSTGRES_DB embed_assistant  # alias until 1.0.48
grep -q '^COMPOSE_PROJECT_NAME=' .env || addenv COMPOSE_PROJECT_NAME "$(basename "$PWD" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9_-' | sed 's/^[_-]*//')"

# The version line is M_AI_A_VERSION; a compose file from before 1.0.45 (not replaced by install.sh
# since) reads EMBED_ASSISTANT_VERSION only, so that one stays while it is there (until 1.0.48).
key=M_AI_A_VERSION
grep -q 'M_AI_A_VERSION' docker-compose.yml || key=EMBED_ASSISTANT_VERSION  # alias until 1.0.48
setversion() {
  if grep -qE '^(M_AI_A|EMBED_ASSISTANT)_VERSION=' .env; then  # alias until 1.0.48
    sed -i -E "s/^(M_AI_A|EMBED_ASSISTANT)_VERSION=.*/$key=$1/" .env  # alias until 1.0.48
  else
    addenv "$key" "$1"
  fi
}
# Put the version line back exactly as it was (quotes and comments included), or remove it if there was none.
restoreversion() {
  # The copy holds the secrets in .env: only the owner may read it (umask in a subshell, so after-upgrade.sh keeps yours).
  (umask 077 && awk -v line="$1" '/^(M_AI_A|EMBED_ASSISTANT)_VERSION=/ { if (line != "" && !done) print line; done = 1; next } { print } END { if (line != "" && !done) print line }' .env >.env.restore)  # alias until 1.0.48
  # A rename replaces .env in one step: an interruption leaves the old file or the new one, never half of it.
  mv -f .env.restore .env
}
# The server's image. A version published before 1.0.45 exists only as ghcr.io/kukutx/embed-assistant
# (every later release has both names): that one is pulled and tagged under the new name (until 1.0.48).
pull_server() {
  docker compose pull -q server 2>/dev/null && return 0
  local ref
  ref=$(docker compose config --images server | head -1)
  case "$ref" in
    ghcr.io/kukutx/m-ai-a:*) docker pull -q "ghcr.io/kukutx/embed-assistant:${ref#*:}" >/dev/null && docker tag "ghcr.io/kukutx/embed-assistant:${ref#*:}" "$ref" ;;  # alias until 1.0.48
    *) docker compose pull -q server ;;
  esac
}
probe() {
  docker compose exec -T server node -e "fetch('http://127.0.0.1:8787/$1', { signal: AbortSignal.timeout(5000) }).then(async (r) => { process.stdout.write(await r.text()); process.exit(r.ok ? 0 : 1); }, () => process.exit(1))"
}
ready() {
  for _ in $(seq 1 90); do
    if probe readyz >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

# What to go back to: the version line in .env and the image running now, by id and by its resolved
# reference (a moving tag such as "latest" may point elsewhere after the pull). It is also written to
# .upgrade-previous until the upgrade ends, so a run that was killed outright is rolled back from it
# by the next run instead of becoming the new baseline.
# A record counts only when each field appears exactly once and the image fields are both set or
# both empty (empty: no server was running, so only the version line is restored). Anything else is
# ignored (the else branch sets all three again) before .env changes.
record_fields_ok() {
  [ -f .upgrade-previous ] || return 1
  local f
  for f in line image ref; do
    [ "$(grep -c "^previous_$f=" .upgrade-previous)" = 1 ] || return 1
  done
}
# shellcheck disable=SC1091
if record_fields_ok && . ./.upgrade-previous && { [ -n "$previous_image" ] && [ -n "$previous_ref" ] || [ -z "$previous_image$previous_ref" ]; }; then
  echo "an earlier upgrade did not finish: its starting point is kept to go back to" >&2
else
  # The line the compose file reads: its own name first, then the other (the compose file of 1.0.45 reads both).
  previous_line=$(grep -m1 "^$key=" .env || grep -m1 -E '^(M_AI_A|EMBED_ASSISTANT)_VERSION=' .env || true)  # alias until 1.0.48
  previous_image=
  previous_ref=
  running=$(docker compose ps -q server 2>/dev/null | head -1)
  if [ -n "$running" ]; then
    previous_image=$(docker inspect -f '{{.Image}}' "$running")
    previous_ref=$(docker inspect -f '{{.Config.Image}}' "$running")
  fi
  # Written whole and then renamed, so a reader finds the full record or none.
  printf 'previous_line=%q\nprevious_image=%q\nprevious_ref=%q\n' "$previous_line" "$previous_image" "$previous_ref" >.upgrade-previous.tmp
  mv -f .upgrade-previous.tmp .upgrade-previous
fi
state=upgrading
rollback() {
  state=rolling-back
  echo "$1: going back to ${previous_ref:-${previous_line:-the previous version}}" >&2
  restoreversion "$previous_line"
  # Point the reference the compose file now resolves (with the restored .env) at the image that was running, so a
  # moved tag cannot bring the new one back; it may name the image otherwise than the container did (renamed in 1.0.45).
  if [ -n "$previous_image" ] && [ -n "$previous_ref" ]; then
    ref=$(docker compose config --images server 2>/dev/null | head -1 || true)
    docker tag "$previous_image" "${ref:-$previous_ref}"
  fi
  docker compose up -d --pull never server || true
  if ! ready; then
    echo "the previous version did not become ready either: see docker compose logs server" >&2
  elif [ -n "$previous_image" ] && [ "$(docker inspect -f '{{.Image}}' "$(docker compose ps -q server | head -1)")" != "$previous_image" ]; then
    echo "a server is running, but not the image that ran before: see docker compose ps" >&2
  else
    rm -f .upgrade-previous
  fi
  exit 1
}
# An upgrade stopped half-way (an error, Ctrl-C, a lost SSH session) also goes back.
trap '[ "$state" = upgrading ] && rollback "the upgrade stopped before it finished"' EXIT
trap 'exit 1' INT TERM HUP

# Back to a version before 1.0.45 from 1.0.45 or later: the stored secrets go back under the HKDF salt
# that version reads, written by the version that runs now, stopped first so it cannot move them again.
older() { [ "$1" != "$2" ] && [ "$(printf '%s\n' "$1" "$2" | sort -V | head -1)" = "$1" ]; }
now=$(probe healthz 2>/dev/null | sed -n 's/.*"version":"\([0-9][0-9.]*\)".*/\1/p' || true)
if [ "$v" != latest ] && older "$v" 1.0.45 && [ -n "$now" ] && ! older "$now" 1.0.45; then
  docker compose stop server
  docker compose run -T --rm --no-deps server node dist/cli/rotateSecrets.js --before-1.0.45 ||
    rollback "the stored secrets could not be moved back for $v"
fi

setversion "$v"
pull_server || rollback "the image for $v could not be pulled"
docker compose up -d server || rollback "$v could not be started"
ready || rollback "$v did not become ready"
health=$(probe healthz) || rollback "$v did not answer its health check"
echo "healthz $health"
if [ "$v" != latest ] && ! grep -q "\"version\":\"$v\"" <<<"$health"; then
  rollback "the server reports another version than $v"
fi
state=done
rm -f .upgrade-previous
# Earlier versions' images are no longer needed.
docker image prune -f >/dev/null
if [ -x ./after-upgrade.sh ]; then ./after-upgrade.sh; fi
