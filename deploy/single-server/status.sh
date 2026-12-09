#!/usr/bin/env bash
# How the server is doing: version and health, containers, memory, disk, the latest backups and model end dates.
#
#   sudo /opt/m-ai-a/status.sh            names no tenant, connection or model (what the Operations workflow runs)
#   sudo /opt/m-ai-a/status.sh --names    on the server: also which connections near their end date
#
# Read-only. Exits 1 when the server does not answer its health check, so it also works in monitoring.
set -uo pipefail
names=0
case "$*" in
  "") ;;
  --names) names=1 ;;
  *) echo "usage: status.sh [--names]" >&2; exit 2 ;;
esac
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
# The log of installs before 1.0.45 until the first backup since (until 1.0.48).
for log in /var/log/m-ai-a-backup.log /var/log/embed-assistant-backup.log; do  # alias until 1.0.48
  if [ -f "$log" ]; then tail -1 "$log"; break; fi
done
echo "== model end dates"
# Connected models near or past their "available until" day, from MODEL_EXPIRY_WARNING_DAYS before it (60 unless
# .env sets it). Days count from today on this machine (its time zone), as the console counts from the viewer's.
# By default counts and the earliest day only: this output reaches the Operations workflow's log, which anyone can
# read when the repository is public. Tenant, connection and model names only with --names.
today=$(date +%F)
# The query reads names only with --names, each on one line: a tab or a line break in a name would shift the columns.
if [ "$names" = 1 ]; then
  cols="regexp_replace(t.name, '[[:cntrl:]]', ' ', 'g'), regexp_replace(m.name, '[[:cntrl:]]', ' ', 'g'), regexp_replace(m.model, '[[:cntrl:]]', ' ', 'g')"
else
  cols="'', '', ''"
fi
warn=$(sed -n 's/^MODEL_EXPIRY_WARNING_DAYS=//p' .env 2>/dev/null | tail -1 | tr -dc '0-9')
warn=${warn:-60}
# DATABASE_URL in .env on another host than the bundled `db`: the server uses that database (README, "Moving later"),
# and what is left in the bundled one may be out of date.
external=$(sed -n 's/^DATABASE_URL=//p' .env 2>/dev/null | tail -1 | tr -d "\"' ")
case "$external" in *@db:*|*@db/*) external="" ;; esac
if [ -n "$external" ]; then
  echo "not read (the server uses the database in DATABASE_URL: see Needs attention on the console's overview)"
# The database the compose file gave the db container (POSTGRES_DB).
elif db=$(docker compose exec -T db printenv POSTGRES_DB 2>/dev/null | tr -d '\r'); ends=$(docker compose exec -T db psql -U postgres -d "${db:-postgres}" -X -A -t -F $'\t' -v ON_ERROR_STOP=1 -c "
    SELECT $cols, m.available_until, m.available_until - DATE '$today'
    FROM model_connections m JOIN tenants t ON t.id = m.tenant_id
    WHERE m.enabled AND m.available_until IS NOT NULL AND m.available_until <= DATE '$today' + $warn
    ORDER BY m.available_until, t.name, m.name" 2>/dev/null); then
  if [ -z "$ends" ]; then
    echo "none within $warn days"
  else
    printf '%s\n' "$ends" | awk -F '\t' -v warn="$warn" -v names="$names" '
      function when(d) {
        if (d < 0) return "ended " (-d) " day" (-d == 1 ? "" : "s") " ago"
        if (d == 0) return "last day today"
        return d " day" (d == 1 ? "" : "s") " left"
      }
      { n++; if ($5 < 0) ended++; if (n == 1) first = $4 ", " when($5); line[n] = $1 ": " $2 " (" $3 ") available until " $4 ", " when($5) }
      END {
        print n " within " warn " days" (ended ? " (" ended " ended)" : "") "; the earliest: " first
        if (names) for (i = 1; i <= n; i++) print line[i]
        else print "which ones: status.sh --names on the server, or Needs attention on the console overview"
      }'
  fi
else
  echo "not read (this script reads the bundled database only)"
fi
exit "$healthy"
