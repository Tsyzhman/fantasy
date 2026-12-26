#!/usr/bin/env bash
# @spec spec://common/INFRA-006-continuous-deployment#observability
# Emit one sample to stdout. This script never deletes, rotates, or copies files.
set -euo pipefail
export LC_ALL=C
backup_root=/var/backups/fantasy-scout
printf 'captured_at=%s\n' "$(date -u +%FT%TZ)"
root_available= backup_available= backup_size=
for path in / "$backup_root"; do
  if [[ -d $path ]]; then
    sample=$(df -B1 --output=size,used,avail,pcent,iavail "$path" | awk 'NR==2 {print $1,$2,$3,$4,$5}')
    read -r size used available pct inodes <<< "$sample"
    printf 'mount_for=%s bytes=%s used=%s available=%s pct=%s inodes_available=%s\n' "$path" "$size" "$used" "$available" "$pct" "$inodes"
    if [[ $path == / ]]; then
      root_available=$available
    else
      backup_available=$available
      backup_size=$size
    fi
  fi
done
if [[ -r $backup_root && -x $backup_root ]]; then
  find "$backup_root" -maxdepth 1 -type f -name 'snapshot-*.dump' -printf '%s %T@\n' |
    awk '{total+=$1; if ($2>latest) {latest=$2; bytes=$1}} END {printf "local_dumps=%d bytes=%.0f newest_bytes=%.0f newest_unix=%.0f\n",NR,total,bytes,latest}'
fi
if command -v journalctl >/dev/null; then journalctl -q --disk-usage || printf 'journal=unavailable\n'; fi
awk '/^MemAvailable:/ {print "host_memory_available_kib=" $2}' /proc/meminfo
# A container name can disappear briefly during promotion. Keep the failed
# inspection visible, but finish the independent database and disk checks.
inspection_status=0
for role in web worker postgres; do
  if ! docker inspect --format 'role={{.Name}} image={{.Config.Image}} running={{.State.Running}} restarts={{.RestartCount}} oom={{.State.OOMKilled}}' "fantasy-scout-$role" 2>/dev/null; then
    printf '<4>role=/fantasy-scout-%s running=unknown inspect=failed\n' "$role"
    inspection_status=1
  fi
done
# Only bounded aggregates and object names go to the rotating system journal.
headroom=$(dirname "$0")/storage-headroom.awk
docker exec -i fantasy-scout-postgres psql -XAtq -v ON_ERROR_STOP=1 -U fantasy_app -d fantasy_scout <<'SQL' | awk -v root="$root_available" -v backup="$backup_available" -v volume="$backup_size" -f "$headroom"
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
-- Read reset epochs and object counters from the same statistics snapshot.
SET LOCAL stats_fetch_consistency='snapshot';
SET LOCAL statement_timeout = '4s';
SET LOCAL lock_timeout = '400ms';
SET LOCAL max_parallel_workers_per_gather=0;
SET LOCAL work_mem='8MB';
SELECT 'database_bytes='||pg_database_size(current_database()),stats_reset,temp_files,temp_bytes,deadlocks,
  current_setting('track_io_timing'),EXISTS(SELECT 1 FROM pg_extension WHERE extname='pg_stat_statements')
FROM pg_stat_database WHERE datname=current_database();
SELECT 'table',relname,pg_total_relation_size(relid),pg_indexes_size(relid),n_live_tup,n_dead_tup,
  n_tup_ins,n_tup_upd,n_tup_del,last_autovacuum,last_autoanalyze
FROM pg_stat_user_tables WHERE schemaname='public' ORDER BY 3 DESC LIMIT 25;
WITH definitions AS (
  SELECT i.indrelid,i.indexrelid,i.indisunique,i.indisexclusion,s.idx_scan,
    substr(pg_get_indexdef(i.indexrelid),strpos(pg_get_indexdef(i.indexrelid),' USING ')) AS definition
  FROM pg_index i JOIN pg_stat_user_indexes s ON s.indexrelid=i.indexrelid
  WHERE i.indisvalid AND i.indisready AND s.schemaname='public'
)
SELECT 'pair',a.indrelid::regclass,a.indexrelid::regclass,b.indexrelid::regclass,a.idx_scan,b.idx_scan,pg_relation_size(b.indexrelid)
FROM definitions a JOIN definitions b USING(indrelid,definition,indisunique,indisexclusion)
WHERE a.indexrelid<b.indexrelid ORDER BY a.indrelid,a.indexrelid LIMIT 20;
SELECT 'queue',count(*),count(DISTINCT (league_id,season,team_id)),count(*) FILTER(WHERE attempts>0),
  min(requested_at) FROM fantasy_player_pool_refresh_requests;
SELECT 'protocols',count(*),count(*) FILTER(WHERE "completedAt" < (now() AT TIME ZONE 'UTC')-interval '7 days')
FROM khl_provider_checkpoints WHERE provider='KHL_PROTOCOL' AND "jobType"='MATCH';
-- Bounded index samples include unchanged and non-unique objects outside the
-- largest tables. Join by OID on this server and split intervals at a reset.
WITH indexes AS (
  SELECT i.indexrelid AS id, i.indisunique, s.idx_scan, pg_relation_size(i.indexrelid) AS bytes,
    row_number() over (ORDER BY i.indexrelid) AS n
  FROM pg_index i JOIN pg_stat_user_indexes s ON i.indexrelid=s.indexrelid
  WHERE s.schemaname='public' AND i.indisvalid AND i.indisready
)
SELECT 'indexes', (n-1)/32, count(*), count(*) FILTER(WHERE idx_scan=0 AND NOT indisunique),
  sum(bytes) FILTER(WHERE idx_scan=0 AND NOT indisunique),
  string_agg(concat_ws(',',id,idx_scan,bytes), ' ' ORDER BY id)
FROM indexes GROUP BY (n-1)/32 ORDER BY 2;
SELECT 'io',backend_type,object,sum(reads),sum(writes),sum(extends),sum(hits),sum(evictions),min(stats_reset)
FROM pg_stat_io GROUP BY backend_type,object ORDER BY 2,3;
SELECT 'wal',wal_bytes,wal_records,wal_fpi,stats_reset FROM pg_stat_wal;
SELECT 'profiles',count(*),count(c."completedAt"),min(c."completedAt"),max(c."completedAt"),
  count(*) FILTER(WHERE c."completedAt" IS NULL OR c."completedAt" <= (now() AT TIME ZONE 'UTC')-interval '48 hours'),
  count(*) FILTER(WHERE c.cursor->>'error' IS NOT NULL),
  count(*) FILTER(WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(c.cursor->'quarantined')='array' THEN c.cursor->'quarantined' ELSE '[]'::jsonb END) q(reason)
    WHERE q.reason LIKE 'HISTORY_DNP_CONFLICT:%'))
FROM khl_fantasy_players p LEFT JOIN khl_provider_checkpoints c
 ON c.provider='SPORTS_RU_STATS' AND c."jobType"='PLAYER' AND c.scope=p.id WHERE p.active;
WITH finals AS (
  SELECT e."externalId",m."startsAt",c."completedAt",c.cursor->>'error' IS NOT NULL AS failed
  FROM khl_external_entity_maps e JOIN khl_matches m ON m.id=e."matchId"
  JOIN khl_contests t ON t."seasonId"=m."seasonId"
  LEFT JOIN khl_provider_checkpoints c ON c.provider='KHL_PROTOCOL' AND c."jobType"='MATCH'
    AND c.scope=t.id||':'||e."externalId"
  WHERE e.provider='KHL' AND e."entityType"='match' AND m.status='FINAL' AND m."startsAt"<=now() AT TIME ZONE 'UTC'
)
SELECT 'finals',count(*), count(*) FILTER(WHERE "completedAt" IS NULL),
  count(*) FILTER(WHERE failed),min("completedAt"),max("completedAt"),
  count(*) FILTER(WHERE "completedAt" <= (now() AT TIME ZONE 'UTC')-interval '7 days')
FROM finals;
SELECT 'franchise',season,squads,generated_at,version,pg_column_size(payload) FROM franchise_analytics_snapshots
  ORDER BY generated_at DESC LIMIT 3;
SELECT 'deadlines',status,count(*),
  count(*) FILTER(WHERE status='QUEUED' AND greatest(due_at,next_attempt_at)<(now() AT TIME ZONE 'UTC')-interval '5 minutes'),
  max(updated_at)
FROM deadline_stage_jobs GROUP BY status ORDER BY status;
SELECT 'outbox',coalesce(state,'ALL'),count(*),count(*)-count(DISTINCT(user_id,campaign_id,report_kind,part_number)),max(updated_at)
FROM telegram_outbox GROUP BY GROUPING SETS ((state),()) ORDER BY state;
ROLLBACK;
SQL
docker ps -a --filter label=purpose=fs-isolated-test --format '{{.ID}}' | awk 'END {print "isolated_test_containers=" NR}'
exit "$inspection_status"
