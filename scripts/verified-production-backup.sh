#!/usr/bin/env bash
# @spec spec://common/INFRA-006-continuous-deployment#recovery
set -euo pipefail
export LC_ALL=C
umask 077
root=/var/backups/fantasy-scout
source_db=fantasy-scout-postgres
gib_kib=1048576
# All figures below are KiB. Reserve 10% or 5 GiB, whichever is larger.
check_capacity() {
  local where=$1 need=$2 sample total free reserve
  if [[ $where == verifier ]]; then
    sample=$(docker exec "$verifier" sh -ec 'df -Pk "$PGDATA"') || return 1
  else
    sample=$(df -Pk "$root") || return 1
  fi
  read -r total free <<< "$(awk 'NR==2 {print $2,$4}' <<< "$sample")"
  [[ $total =~ ^[1-9][0-9]*$ && $free =~ ^[0-9]+$ ]] || return 1
  reserve=$((total / 10))
  if (( reserve < 5 * gib_kib )); then reserve=$((5 * gib_kib)); fi
  if (( free < reserve + need )); then
    printf 'Backup stopped at %s. Available KiB=%s required KiB=%s including reserve.\n' "$where" "$free" "$((reserve + need))" >&2
    return 1
  fi
  if (( need > 0 )); then
    printf 'backup_phase=%s available_kib=%s projected_kib=%s reserve_kib=%s\n' "$where" "$free" "$need" "$reserve"
  fi
}

preflight() {
  local bytes kib
  bytes=$(docker exec "$source_db" psql -XAtq -v ON_ERROR_STOP=1 -U fantasy_app -d fantasy_scout \
    -c "BEGIN READ ONLY; SET LOCAL statement_timeout='5s'; SELECT pg_database_size(current_database()); ROLLBACK;")
  [[ $bytes =~ ^[1-9][0-9]*$ ]]
  kib=$(((bytes + 1023) / 1024))
  # Source-sized dump plus a restore allowance for the database, indexes, WAL and temporary files.
  restore_kib=$((2 * kib + gib_kib))
  check_capacity before_dump "$((kib + restore_kib))"
}

if [[ ${1-} == --check-space ]]; then preflight; exit 0; fi
if (( $# )); then echo 'Usage: verified-production-backup.sh [--check-space]' >&2; exit 2; fi

exec 9>"/home/deploy/.cache/fantasy-production-deploy.lock"
flock -w 1800 9
release_path=$(readlink -e /var/www/fantasy-scout-current)
release=$(basename "$release_path")
[[ $release =~ ^[0-9]{8}T[0-9]{6}Z-(v[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{7,40})$ ]]
target="$root/snapshot-$(date -u +%Y%m%dT%H%M%SZ)-${BASH_REMATCH[1]}.dump"
[[ ! -e $target ]]
checks="$(dirname "$0")/verify-restored-data.sql"
if [[ ! -r $checks ]]; then checks="$release_path/scripts/verify-restored-data.sql"; fi
[[ -s $checks ]] || { echo 'Missing verify-restored-data.sql' >&2; exit 1; }
preflight

partial=$(mktemp "$root/.verified-backup.XXXXXX")
verifier=
child=
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n $child ]]; then kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi
  if [[ $verifier =~ ^[0-9a-f]{64}$ ]]; then docker rm -fv "$verifier" >/dev/null || status=1; fi
  rm -f -- "$partial" || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
watch_space() {
  while kill -0 "$child" 2>/dev/null; do
    check_capacity during_backup 0
    if [[ -n $verifier ]]; then check_capacity verifier 0; fi
    sleep 5
  done
  wait "$child"
  child=
}

docker exec "$source_db" pg_dump -U fantasy_app -d fantasy_scout -Fc --no-owner --no-acl > "$partial" &
child=$!
watch_space
[[ -s $partial ]]
check_capacity before_restore "$restore_kib"
image=$(docker inspect -f '{{.Image}}' "$source_db")
verifier=$(docker run -d --network none --memory 768m --cpus 0.75 --label fantasy-scout.role=backup-verifier -e POSTGRES_HOST_AUTH_METHOD=trust "$image")
[[ $verifier =~ ^[0-9a-f]{64}$ ]]
check_capacity verifier "$restore_kib"
for attempt in {1..90}; do
  if docker exec "$verifier" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
docker exec "$verifier" pg_isready -h 127.0.0.1 -U postgres >/dev/null
started=$SECONDS
docker exec -i "$verifier" pg_restore -h 127.0.0.1 -U postgres -d postgres --exit-on-error --no-owner --no-acl < "$partial" &
child=$!
watch_space
check_capacity verifier 0
tables=$(docker exec "$verifier" psql -X -U postgres -Atqc "select count(*) from pg_tables where schemaname = 'public'")
[[ $tables =~ ^[1-9][0-9]*$ ]]
docker exec -i "$verifier" psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 < "$checks"
check_capacity after_restore 0
mv -T -- "$partial" "$target"
echo "Verified $target tables=$tables restore_seconds=$((SECONDS-started)) bytes=$(stat -c %s "$target")"
