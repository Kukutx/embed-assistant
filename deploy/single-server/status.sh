#!/usr/bin/env bash
# How the server is doing: version and health, containers, memory, disk, the latest backups and model end dates.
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
echo "== model end dates"
# Connected models near or past their "available until" day, from MODEL_EXPIRY_WARNING_DAYS before it (60 unless
# .env sets it). Days count from today on this machine (its time zone), as the console counts from the viewer's.
today=$(date +%F)
warn=$(sed -n 's/^MODEL_EXPIRY_WARNING_DAYS=//p' .env 2>/dev/null | tail -1 | tr -dc '0-9')
warn=${warn:-60}
# DATABASE_URL in .env on another host than the bundled `db`: the server uses that database (README, "Moving later"),
# and what is left in the bundled one may be out of date.
external=$(sed -n 's/^DATABASE_URL=//p' .env 2>/dev/null | tail -1 | tr -d "\"' ")
case "$external" in *@db:*|*@db/*) external="" ;; esac
if [ -n "$external" ]; then
  echo "not read (the server uses the database in DATABASE_URL: see Needs attention on the console's overview)"
elif ends=$(docker compose exec -T db psql -U postgres -d embed_assistant -X -A -t -F $'\t' -v ON_ERROR_STOP=1 -c "
    SELECT t.name, m.name, m.model, m.available_until, m.available_until - DATE '$today'
    FROM model_connections m JOIN tenants t ON t.id = m.tenant_id
    WHERE m.enabled AND m.available_until IS NOT NULL AND m.available_until <= DATE '$today' + $warn
    ORDER BY m.available_until, t.name, m.name" 2>/dev/null); then
  if [ -z "$ends" ]; then
    echo "none within $warn days"
  else
    printf '%s\n' "$ends" | awk -F '\t' '{
      if ($5 < 0) when = "ended " (-$5) " day" (-$5 == 1 ? "" : "s") " ago"
      else if ($5 == 0) when = "last day today"
      else when = $5 " day" ($5 == 1 ? "" : "s") " left"
      print $1 ": " $2 " (" $3 ") available until " $4 ", " when
    }'
  fi
else
  echo "not read (this script reads the bundled database only)"
fi
exit "$healthy"
