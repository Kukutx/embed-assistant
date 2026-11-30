#!/usr/bin/env bash
# How the server is doing: version and health, containers, memory, disk and the latest backups.
#
#   sudo /opt/embed-assistant/status.sh
#
# Read-only. Exits 1 when the server does not answer its health check, so it also works in monitoring.
set -uo pipefail
cd "$(dirname "$0")"
healthy=0
echo "== server"
docker compose exec -T server node -e "fetch('http://127.0.0.1:8787/healthz', { signal: AbortSignal.timeout(5000) }).then(async (r) => { console.log(await r.text()); process.exit(r.ok ? 0 : 1); }, () => { console.log('no answer'); process.exit(1); })" || healthy=1
echo "== containers"
docker compose ps --format '{{.Service}}  {{.Status}}'
echo "== memory"
docker stats --no-stream --format '{{.Name}}  {{.MemUsage}}' $(docker compose ps -q)
free -m | awk 'NR==2 { print "available on the host: " $7 " MB of " $2 " MB" }'
echo "== disk"
df -h . | awk 'NR==2 { print $4 " free of " $2 " (" $5 " used)" }'
echo "== backups"
ls -t backups/*.dump 2>/dev/null | head -3 | while read -r f; do echo "$(basename "$f")  $(du -h "$f" | cut -f1)"; done
[ -f /var/log/embed-assistant-backup.log ] && tail -1 /var/log/embed-assistant-backup.log
exit "$healthy"
