#!/usr/bin/env bash
# @spec spec://common/INFRA-006-continuous-deployment#recovery
# Restore a local verified dump, exercise the current image without outbound
# access and destroy only the containers and volume owned by this invocation.
set -euo pipefail
umask 077
exec 9>/home/deploy/.cache/fantasy-production-deploy.lock
flock -n 9 || { echo "Production maintenance in progress"; exit 1; }
root=/var/backups/fantasy-scout
checks=/var/www/fantasy-scout-current/scripts/verify-restored-data.sql
test -s "$checks"
dump=$(find "$root" -maxdepth 1 -type f -name 'snapshot-*.dump' -printf '%T@ %p\n' | sort -rn | awk 'NR==1 {print $2}')
[[ "$dump" =~ ^/var/backups/fantasy-scout/snapshot-[0-9]{8}T[0-9]{6}Z-v[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]+\.dump$ && -r "$dump" && ! -L "$dump" ]]
image=$(docker inspect -f '{{.Image}}' fantasy-scout-web)
commit=$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' fantasy-scout-web)
pgimage=$(docker inspect -f '{{.Image}}' fantasy-scout-postgres)
[[ $commit =~ ^[0-9a-f]{40}$ && $image =~ ^sha256:[0-9a-f]{64}$ && $pgimage =~ ^sha256:[0-9a-f]{64}$ ]]
[[ $(docker inspect -f '{{.Image}}' fantasy-scout-worker) == "$image" ]]
[[ $(docker inspect -f '{{.State.Health.Status}}' fantasy-scout-web) == healthy ]]
docker_root=$(docker info --format '{{.DockerRootDir}}')
[[ "$(df -Pk "$docker_root" | awk 'END{print $1}')" == "$(df -Pk / | awk 'END{print $1}')" ]] || {
  echo "Capacity guard requires Docker storage on the root filesystem" >&2
  exit 1
}
owner=$(cat /proc/sys/kernel/random/uuid)
pg= web= worker= pid= volume=
cleanup(){
  local status=$?
  trap - EXIT TERM INT
  if [[ -n "$pid" ]];then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  for c in "$worker" "$web" "$pg";do
    [[ -n "$c" ]] || continue
    if [[ $c =~ ^[a-f0-9]{64}$ && $(docker inspect -f '{{index .Config.Labels "fantasy.recovery"}}' "$c") == "$owner" ]]; then
      docker rm -fv "$c" >/dev/null || status=1
    else status=1; fi
  done
  if [[ -n "$volume" ]] && docker volume inspect "$volume" >/dev/null 2>&1;then echo "Verifier volume retained";status=1;fi
  echo "rehearsal_exit=$status free_kib=$(df -Pk / | awk 'END{print $4}')"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
capacity(){
  local free available
  free=$(df -Pk / | awk 'END{print $4}')
  available=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
  ((free > 20971520 + $1 && available > 1572864 + $2))
}
source_bytes=$(docker exec fantasy-scout-postgres psql -XAtq -v ON_ERROR_STOP=1 -U fantasy_app -d fantasy_scout -c 'SELECT pg_database_size(current_database())')
[[ "$source_bytes" =~ ^[0-9]+$ ]]
capacity "$((source_bytes / 512 + 1048576))" 2097152
echo "restore_input=$(basename "$dump") bytes=$(stat -c %s "$dump") commit=$commit"
start=$SECONDS
pg=$(docker run -d --network none --no-healthcheck --memory=768m --memory-swap=768m --cpus=0.75 --pids-limit 90 --label "fantasy.recovery=$owner" --log-driver none -e POSTGRES_HOST_AUTH_METHOD=trust "$pgimage")
[[ $(docker inspect -f '{{.HostConfig.NetworkMode}}' "$pg") == none ]]
volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{end}}{{end}}' "$pg")
[[ $volume =~ ^[a-f0-9]{64}$ ]]
for i in {1..60};do if docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres >/dev/null;then break;fi;sleep 1;done
docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres >/dev/null
docker exec "$pg" sh -ec 'test $(ls /sys/class/net | wc -l) = 1;test -d /sys/class/net/lo'
timeout 1200 docker exec -i "$pg" pg_restore -h 127.0.0.1 -U postgres -d postgres --exit-on-error --no-owner --no-acl <"$dump" 2>/dev/null &
pid=$!
while kill -0 "$pid" 2>/dev/null;do
  capacity 0 0 || { echo "Capacity guard stopped the rehearsal" >&2; exit 1; }
  if (( SECONDS - start >= 40 * ${samples:-1} ));then
    echo "elapsed=$((SECONDS-start)) free_kib=$(df -Pk / | awk 'END{print $4}')"
    samples=$((${samples:-1}+1))
  fi
  sleep 2
done
wait "$pid" || { echo 'Failed to restore the snapshot' >&2; exit 1; }
pid=
echo "restored_seconds=$((SECONDS-start))"
docker exec -i "$pg" psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 <"$checks"
docker exec "$pg" psql -XAtq -U postgres -d postgres -v ON_ERROR_STOP=1 -c "
  select 'refresh',count(*),count(distinct(league_id,season,team_id)) from fantasy_player_pool_refresh_requests;
  select 'ingestion',status,count(*) from ingestion_jobs group by status;
  select 'delivery',state,count(*) from telegram_outbox group by state;"
capacity 0 1572864
runtime=(--network "container:$pg" --label "fantasy.recovery=$owner" --read-only --tmpfs /tmp:rw,noexec,nosuid,size=24m --cap-drop ALL --security-opt no-new-privileges --pids-limit 110 --no-healthcheck --cpus=0.5 --memory=640m --memory-swap=640m --log-driver json-file --log-opt max-size=1m --log-opt max-file=1 -e 'DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres?connection_limit=3' -e HOSTNAME=127.0.0.1 -e FPL_PRICE_SYNC_ENABLED=false -e PROBABLE_LINEUP_SYNC_ENABLED=false -e KHL_ENABLED=true -e KHL_SYNC_ENABLED=false -e TELEGRAM_SEND_ENABLED=false -e TELEGRAM_DEADLINE_ENABLED=false -e TELEGRAM_POLLING_ENABLED=false -e SPORTS_RU_FANTASY_SYNC_ENABLED=false -e FANTASY_JOB_DIAGNOSTICS=true)
probe(){
  docker exec "$1" node -e 'fetch("http://127.0.0.1:"+process.env.PORT+"/api/health",{signal:AbortSignal.timeout(3000)}).then(r=>r.json()).then(j=>process.exit(j.status==="ok"&&j.release.commit===process.argv[1]?0:1)).catch(()=>process.exit(1))' "$commit"
}
ready(){
  for i in {1..45};do
    if probe "$1" >/dev/null 2>&1;then echo "$2_ready_seconds=$((SECONDS-start))";return 0;fi
    sleep 1
  done
  echo "$2 failed to become ready";return 1
}
web=$(docker run -d "${runtime[@]}" -e PORT=3000 -e INGESTION_WORKER_IN_PROCESS=false "$image")
ready "$web" web
capacity 0 1048576
docker exec "$web" node scripts/production-canary.cjs 2>/dev/null
echo "authenticated_seconds=$((SECONDS-start))"
worker=$(docker run -d "${runtime[@]}" -e PORT=3010 -e INGESTION_WORKER_IN_PROCESS=true "$image")
ready "$worker" worker
capacity 0 0
for i in {1..25};do
  if docker logs "$worker" 2>&1 | python3 -c 'import json,sys
ok=False
for line in sys.stdin:
 try:j=json.loads(line)
 except ValueError:continue
 if type(j)==dict and j.get("scope")=="job-diagnostics" and j.get("job")=="ingestion" and j.get("status")=="returned" and j["orm"]["calls"]>0 and not j["orm"]["errors"]:ok=True
sys.exit(0 if ok else 1)';then
    echo "queue_read_seconds=$((SECONDS-start))";exit 0
  fi
  sleep 1
done
echo "No completed worker queue read"
exit 1
