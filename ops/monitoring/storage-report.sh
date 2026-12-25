#!/usr/bin/env bash
# @spec spec://common/INFRA-006-continuous-deployment#observability
# Emit one sample to stdout. This script never deletes, rotates, or copies files.
set -euo pipefail
export LC_ALL=C
backup_root=/var/backups/fantasy-scout
printf 'captured_at=%s\n' "$(date -u +%FT%TZ)"
for path in / "$backup_root"; do
  if [[ -d $path ]]; then
    df -B1 --output=size,used,avail,pcent,iavail "$path" |
      awk -v path="$path" 'NR==2 {print "mount_for=" path, "bytes=" $1, "used=" $2, "available=" $3, "pct=" $4, "inodes_available=" $5}'
  fi
done
if [[ -r $backup_root && -x $backup_root ]]; then
  find "$backup_root" -maxdepth 1 -type f -name 'snapshot-*.dump' -printf '%s %T@\n' |
    awk '{total+=$1; if ($2>latest) {latest=$2; bytes=$1}} END {printf "local_dumps=%d bytes=%.0f newest_bytes=%.0f newest_unix=%.0f\n",NR,total,bytes,latest}'
fi
if command -v journalctl >/dev/null; then journalctl -q --disk-usage || printf 'journal=unavailable\n'; fi
docker exec fantasy-scout-postgres sh -c 'psql -XAtq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "BEGIN READ ONLY; SET LOCAL statement_timeout = 2000; SELECT pg_database_size(current_database()); ROLLBACK;"' |
  awk '{print "database_bytes=" $1}'
docker ps -a --filter label=purpose=fs-isolated-test --format '{{.ID}}' | awk 'END {print "isolated_test_containers=" NR}'
