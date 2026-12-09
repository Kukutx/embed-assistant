#!/usr/bin/env bash
# Install m-ai-a on one Linux server (Ubuntu/Debian, or Oracle Linux/RHEL-like):
# Docker, Postgres, the server and Caddy with automatic HTTPS, a firewall opening for
# ports 80/443 and a daily database backup.
#
#   sudo DOMAIN=assistant.example.com KEYS_FILE=/path/keys.env ./install.sh
#
# DOMAIN      the address visitors and the console use; its DNS A record must point here.
#             Default: <public-ip>.sslip.io, a free name that works without a domain.
# KEYS_FILE   optional file with KEY=value lines (model API keys and other settings)
#             merged into .env. It is read, never printed.
# LOCAL_EMBEDDINGS=1  run a multilingual embedding model (bge-m3) on this server for semantic
#             search, instead of an embeddings API. Free; needs about 1.3 GB of memory.
# VERSION     image version (default: latest release).
# DIR         install directory (default: /opt/m-ai-a).
#
# Safe to run again: it keeps the existing .env, database and certificates. An install made before
# 1.0.45 in /opt/embed-assistant is moved to /opt/m-ai-a, the old path left as a link to it, and keeps
# its database, volumes (COMPOSE_PROJECT_NAME), version and deploy-gate actions (as aliases).
set -euo pipefail

OLD_DIR=/opt/embed-assistant  # alias until 1.0.48
move=""
if [ -z "${DIR:-}" ]; then
  DIR=/opt/m-ai-a
  if [ -d "$OLD_DIR" ] && [ ! -L "$OLD_DIR" ]; then
    [ ! -e "$DIR" ] || { echo "Both $OLD_DIR and $DIR exist: set DIR to the one in use and run this again."; exit 1; }
    move=1
  fi
fi
VERSION=${VERSION:-latest}
RAW=${RAW:-https://raw.githubusercontent.com/Kukutx/m-ai-a/main/deploy/single-server}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo "")

[ "$(id -u)" -eq 0 ] || { echo "Run as root (sudo)."; exit 1; }
say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

say "Installing Docker"
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  if command -v apt-get >/dev/null; then
    apt-get update -qq && apt-get install -y -qq ca-certificates curl cron >/dev/null
    curl -fsSL https://get.docker.com | sh
  elif command -v dnf >/dev/null; then
    dnf install -y -q dnf-plugins-core curl cronie
    dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo
    dnf install -y -q docker-ce docker-ce-cli containerd.io docker-compose-plugin
    systemctl enable --now crond
  else
    echo "Unsupported system: install Docker with the compose plugin, then run this again."; exit 1
  fi
fi
systemctl enable --now docker >/dev/null 2>&1 || true

say "Opening ports 80 and 443"
if command -v firewall-cmd >/dev/null && systemctl is-active --quiet firewalld; then
  firewall-cmd -q --permanent --add-service=http --add-service=https && firewall-cmd -q --reload
elif command -v iptables >/dev/null && iptables -S INPUT 2>/dev/null | grep -q -- "-j REJECT"; then
  # Oracle's Ubuntu images reject everything but SSH in iptables; allow web traffic before that rule.
  at=$(iptables -L INPUT --line-numbers -n | awk '$2 == "REJECT" { print $1; exit }')
  for p in 80 443; do
    iptables -C INPUT -p tcp --dport "$p" -m state --state NEW -j ACCEPT 2>/dev/null || iptables -I INPUT "$at" -p tcp --dport "$p" -m state --state NEW -j ACCEPT
  done
  iptables -C INPUT -p udp --dport 443 -j ACCEPT 2>/dev/null || iptables -I INPUT "$at" -p udp --dport 443 -j ACCEPT
  if command -v netfilter-persistent >/dev/null; then netfilter-persistent save >/dev/null 2>&1 || true; fi
fi
echo "Also allow TCP 80 and 443 in your cloud's network rules (on Oracle: the VCN security list)."

# Appends KEY=VALUE to .env, on a line of its own.
addenv() {
  [ ! -s .env ] || [ -z "$(tail -c1 .env)" ] || echo >> .env
  printf '%s=%s\n' "$1" "$2" >> .env
}
# The name Docker Compose gives a folder's project (its volumes are <project>_db-data...).
project_of() { basename "$1" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9_-' | sed 's/^[_-]*//'; }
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

if [ -n "$move" ]; then
  say "Moving $OLD_DIR to $DIR"
  cd "$OLD_DIR"
  # Its compose project keeps its name, and with it the database and certificate volumes.
  touch .env
  grep -q '^COMPOSE_PROJECT_NAME=' .env || addenv COMPOSE_PROJECT_NAME "$(project_of "$OLD_DIR")"
  # Not while an upgrade runs (upgrade.sh holds this lock); kept until this script ends.
  exec 9>.upgrade.lock
  flock -w 600 9 || { echo "An upgrade is still running: run this again when it ends."; exit 1; }
  cd /
  mv "$OLD_DIR" "$DIR"
  # Until 1.0.48: the old path keeps working (cron files, deploy-gate actions, your own scripts).
  ln -s "$DIR" "$OLD_DIR"
fi

say "Preparing $DIR"
mkdir -p "$DIR" && cd "$DIR"
# docker-compose.yml, backup.sh, status.sh and upgrade.sh are replaced on every run (settings live in .env);
# Caddyfile only when missing, since you may edit it (other sites go in sites/*.caddy).
for f in docker-compose.yml backup.sh status.sh upgrade.sh Caddyfile; do
  [ "$f" = Caddyfile ] && [ -f "$f" ] && continue
  if [ -n "$HERE" ] && [ -f "$HERE/$f" ] && [ "$HERE" != "$DIR" ]; then cp "$HERE/$f" "$f.new"; else curl -fsSL "$RAW/$f" -o "$f.new"; fi
  mv "$f.new" "$f"
done
chmod +x backup.sh status.sh upgrade.sh
mkdir -p sites

rand() { head -c 64 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-"$1"; }
setenv() { # setenv KEY VALUE: set only when the key is not in .env yet
  grep -q "^$1=" .env 2>/dev/null || addenv "$1" "$2"
}
touch .env && chmod 600 .env
# Named in .env, so that a later change of the compose file's defaults cannot reach other volumes or
# another database: an install made before 1.0.45 has the database embed_assistant (when its volume exists).
setenv COMPOSE_PROJECT_NAME "$(project_of "$DIR")"
project=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env | tail -1 | tr -d "\"' ")
if docker volume inspect "${project}_db-data" >/dev/null 2>&1; then setenv POSTGRES_DB embed_assistant; else setenv POSTGRES_DB m_ai_a; fi  # alias until 1.0.48
# The version line of installs before 1.0.45 keeps its value under the new name.
if ! grep -q '^M_AI_A_VERSION=' .env; then sed -i 's/^EMBED_ASSISTANT_VERSION=/M_AI_A_VERSION=/' .env; fi  # alias until 1.0.48
if [ -z "${DOMAIN:-}" ]; then
  DOMAIN=$(grep -s '^DOMAIN=' .env | cut -d= -f2- || true)
fi
if [ -z "${DOMAIN:-}" ]; then
  ip=$(curl -fsS --max-time 5 https://checkip.amazonaws.com | tr -d '[:space:]')
  DOMAIN="${ip//./-}.sslip.io"
fi
setenv DOMAIN "$DOMAIN"
setenv M_AI_A_VERSION "$VERSION"
setenv SECRET_KEY "$(rand 48)"
setenv POSTGRES_PASSWORD "$(rand 32)"
if [ -n "${KEYS_FILE:-}" ]; then
  [ -f "$KEYS_FILE" ] || { echo "KEYS_FILE not found: $KEYS_FILE"; exit 1; }
  # Only KEY=value lines; later values for the same key replace earlier ones.
  { tr -d '\r' < "$KEYS_FILE" | grep -E '^[A-Z][A-Z0-9_]*=' || true; } | while IFS= read -r line; do
    key=${line%%=*}
    grep -v "^$key=" .env > .env.tmp || true
    printf '%s\n' "$line" >> .env.tmp && mv .env.tmp .env
  done
  chmod 600 .env
fi
# An OpenRouter key works as the OpenAI-compatible provider: point it at OpenRouter.
if grep -q '^OPENAI_API_KEY=sk-or-' .env; then
  setenv OPENAI_BASE_URL https://openrouter.ai/api/v1
  setenv OPENAI_MODEL openai/gpt-5-mini
fi

if [ "${LOCAL_EMBEDDINGS:-}" = 1 ]; then
  setenv COMPOSE_PROFILES embeddings
  setenv EMBEDDINGS_BASE_URL http://embeddings:11434/v1
  setenv EMBEDDINGS_MODEL bge-m3
  setenv EMBEDDINGS_BATCH_SIZE 8
fi

say "Starting (https://$DOMAIN)"
docker compose pull -q --ignore-pull-failures
pull_server
if grep -q '^COMPOSE_PROFILES=.*embeddings' .env; then
  # The model must be there before the server starts embedding documents.
  docker compose up -d embeddings
  model=$(grep '^EMBEDDINGS_MODEL=' .env | cut -d= -f2- || true)
  for _ in $(seq 1 30); do docker compose exec -T embeddings ollama list >/dev/null 2>&1 && break; sleep 2; done
  echo "Downloading the embedding model ${model:-bge-m3} (once, about 1.2 GB)"
  docker compose exec -T embeddings ollama pull "${model:-bge-m3}" >/dev/null
fi
docker compose up -d
for _ in $(seq 1 60); do
  docker compose exec -T server node -e "fetch('http://127.0.0.1:8787/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && break
  sleep 2
done

say "First-run setup"
if [ ! -f first-run.txt ]; then
  (umask 077 && docker compose exec -T server node dist/cli/seed.js > first-run.txt)
  cat first-run.txt
else
  echo "Already set up. The first admin key is in $DIR/first-run.txt (root only)."
fi

say "Daily backup at 03:30"
echo "30 3 * * * root $DIR/backup.sh >> /var/log/m-ai-a-backup.log 2>&1" > /etc/cron.d/m-ai-a-backup
chmod 644 /etc/cron.d/m-ai-a-backup
# The cron file of installs before 1.0.45 would back up a second time.
rm -f /etc/cron.d/embed-assistant-backup  # alias until 1.0.48

# Deploy-gate actions (../ssh-deploy), where they were set up: m-ai-a, -status and -backup run this
# install's scripts; the names of installs before 1.0.45 stay as aliases of them (until 1.0.48),
# since deploy keys list the actions they may run.
gate=/etc/deploy-gate
if [ -e "$gate/m-ai-a" ] || [ -e "$gate/embed-assistant" ]; then  # alias until 1.0.48
  say "Deploy-gate actions"
  # Only the upgrade takes an argument (the version); status and backup take none.
  for action in m-ai-a:upgrade.sh m-ai-a-status:status.sh m-ai-a-backup:backup.sh; do
    name=${action%%:*}
    args=""
    [ "$name" != m-ai-a ] || args=' "$@"'
    printf '#!/bin/sh\nexec %s%s\n' "$DIR/${action#*:}" "$args" > "$gate/$name"
    chmod 755 "$gate/$name"
    old="$gate/embed-assistant${name#m-ai-a}"  # alias until 1.0.48
    if [ -e "$old" ]; then
      printf '#!/bin/sh\nexec %s%s\n' "$gate/$name" "$args" > "$old"
      chmod 755 "$old"
    fi
  done
  echo "Actions: m-ai-a, m-ai-a-status, m-ai-a-backup (the embed-assistant ones run them)."  # alias until 1.0.48
fi

say "Done"
echo "Console: https://$DOMAIN/admin/   (first admin key: $DIR/first-run.txt, readable by root only)"
echo "HTTPS may take a minute on first start while the certificate is issued."
