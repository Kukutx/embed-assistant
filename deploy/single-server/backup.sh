#!/usr/bin/env bash
# Daily database backup (run by cron from install.sh). Keeps 14 local copies and,
# when BACKUP_UPLOAD_URL is set in .env, also uploads each one with an HTTP PUT
# (for example an Oracle Object Storage pre-authenticated request URL ending in "/o/",
# or any S3-compatible presigned prefix). On Oracle Cloud the URL can instead come from
# the instance metadata key m_ai_a_backup_url (set by oracle-cloud/offsite-backup.sh).
set -euo pipefail
cd "$(dirname "$0")"
set -a; . ./.env; set +a
umask 077  # dumps hold all data, including encrypted secrets
mkdir -p backups && chmod 700 backups
name="m-ai-a-$(date -u +%Y%m%d-%H%M%S).dump"
# The database the compose file gave the db container (POSTGRES_DB).
docker compose exec -T db sh -c 'exec pg_dump -U postgres --format=custom --no-owner "$POSTGRES_DB"' > "backups/$name"
# Copies made before 1.0.45 are named embed-assistant-*.dump (until 1.0.48).
find backups \( -name 'm-ai-a-*.dump' -o -name 'embed-assistant-*.dump' \) -mtime +14 -delete  # alias until 1.0.48
# "new <url>", or "old <url>" when only the key written before 1.0.45 is set (embed_assistant_backup_url, until 1.0.48):
# that bucket's lifecycle rule, made before 1.0.45, deletes objects named embed-assistant-* only.
oci_url() {
  curl -fsS -m 2 -H "Authorization: Bearer Oracle" http://169.254.169.254/opc/v2/instance/ 2>/dev/null |
    python3 -c 'import json,sys; d=json.load(sys.stdin); m={**(d.get("metadata") or {}), **(d.get("extendedMetadata") or {})}; n=m.get("m_ai_a_backup_url"); o=m.get("embed_assistant_backup_url"); print(f"new {n}" if n else f"old {o}" if o else "")' 2>/dev/null || true  # alias until 1.0.48
}
kind=new
url=${BACKUP_UPLOAD_URL:-}
[ -n "$url" ] || read -r kind url <<<"$(oci_url)" || true
object=$name
[ "$kind" != old ] || object="embed-assistant-${name#m-ai-a-}"  # alias until 1.0.48
where=""
if [ -n "$url" ]; then
  curl -fsS --retry 3 -T "backups/$name" "${url}${object}" >/dev/null
  where=", uploaded"
fi
echo "backup ok: $name ($(du -h "backups/$name" | cut -f1)$where)"
