-- @spec spec://common/INFRA-006-continuous-deployment#observability
-- Run with psql -X -v ON_ERROR_STOP=1. Capture the output on the monitoring host.
-- This report never inspects individual accounts, query parameters or raw errors.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL stats_fetch_consistency='snapshot';
SET LOCAL statement_timeout = '4s';
SET LOCAL lock_timeout = '400ms';
SET LOCAL max_parallel_workers_per_gather = 0;
SET LOCAL work_mem = '12MB';

SELECT now(), pg_database_size(current_database()) AS bytes, stats_reset, temp_files, temp_bytes,
  deadlocks, current_setting('track_io_timing') AS io_timing,
  EXISTS (SELECT 1 FROM pg_extension WHERE extname='pg_stat_statements') AS statements
FROM pg_stat_database WHERE datname=current_database();

SELECT relname, pg_total_relation_size(relid) AS bytes, pg_indexes_size(relid) AS indexes,
  n_live_tup, n_dead_tup, n_tup_ins, n_tup_upd, n_tup_hot_upd, n_tup_del, last_autovacuum, last_autoanalyze
FROM pg_stat_user_tables WHERE schemaname='public' ORDER BY bytes DESC LIMIT 25;

-- Identical access definitions can still have different constraint dependencies.
-- The definitions are for review and recovery. No index is modified.
WITH definitions AS (
  SELECT i.indrelid, i.indexrelid, i.indisunique, i.indisprimary, i.indisexclusion, i.indisreplident,
    substr(pg_get_indexdef(i.indexrelid), strpos(pg_get_indexdef(i.indexrelid), ' USING ')) AS definition,
    s.idx_scan, pg_relation_size(i.indexrelid) AS bytes
  FROM pg_index i JOIN pg_stat_user_indexes s ON s.indexrelid=i.indexrelid
  WHERE i.indisvalid AND i.indisready AND s.schemaname='public'
)
SELECT a.indrelid::regclass, a.indexrelid::regclass, b.indexrelid::regclass, a.idx_scan, b.idx_scan, b.bytes,
  ARRAY(SELECT conname FROM pg_constraint WHERE conindid IN (a.indexrelid,b.indexrelid)) AS dependencies,
  pg_get_indexdef(a.indexrelid), pg_get_indexdef(b.indexrelid)
FROM definitions a JOIN definitions b ON a.indrelid=b.indrelid AND a.definition=b.definition
  AND a.indisunique=b.indisunique AND a.indisexclusion=b.indisexclusion AND a.indexrelid<b.indexrelid
ORDER BY a.indrelid, a.indexrelid;

SELECT relname,indexrelname,pg_relation_size(indexrelid) AS bytes,idx_scan,idx_tup_read
FROM pg_stat_user_indexes WHERE schemaname='public' AND idx_scan=0 ORDER BY bytes DESC LIMIT 12;

SELECT CASE WHEN EXISTS (
  SELECT 1 FROM sports_ru_fantasy_contests c WHERE c.provider='SPORTS_RU'
    AND c.league_id=q.league_id AND c.season=q.season
) THEN 'direct' ELSE 'cross-competition' END AS kind,
  count(*) AS entries, count(DISTINCT (league_id,season,team_id)) AS unique_keys,
  count(*) FILTER (WHERE attempts > 0) AS attempted, min(requested_at) AS oldest
FROM fantasy_player_pool_refresh_requests q GROUP BY 1;

SELECT source,league_id,season,cursor->>'status' AS result,cursor->>'reason' AS reason,
  last_processed_date AS last_usable,updated_at AS checked
FROM ingestion_checkpoints WHERE job_type='FOOTBALL_SOURCE_CHECK' ORDER BY 1,2,3;

SELECT m.league_id, m.season, count(*) AS finished, count(*) FILTER (WHERE NOT EXISTS (
  SELECT 1 FROM match_player_stats s WHERE s.match_id=m.id
)) AS without_player_stats, max(m.normalized_at) AS latest_normalization
FROM matches m JOIN league_seasons l ON l.league_id=m.league_id AND l.season=m.season AND l.is_current
WHERE m.finished AND NOT m.cancelled GROUP BY 1,2 ORDER BY 1,2;

SELECT league_id, season, source_variant, count(*) AS stored, count(player_id) AS matched,
  max(fetched_at) AS last_publication FROM foontasy_forecasts GROUP BY 1,2,3 ORDER BY 1,2,3;
SELECT league_id, season, status, count(*) AS rows, max(calculated_at) AS last_calculation
FROM fantasy_model_forecasts GROUP BY 1,2,3 ORDER BY 1,2,3;

SELECT league_id, CASE WHEN last_error ILIKE '%not public%' THEN 'not-public'
  WHEN last_error ILIKE '%players%' THEN 'incomplete' WHEN last_error ILIKE '%tour%' THEN 'tour'
  WHEN last_error ILIKE '%429%' THEN 'rate' WHEN last_error ILIKE '%403%' THEN 'denied'
  WHEN last_error ILIKE '%timeout%' THEN 'timeout' ELSE 'other' END AS category,
  count(*), count(next_attempt_at) AS scheduled, min(next_attempt_at) AS earliest_retry
FROM sports_ru_squad_snapshots WHERE status='UNAVAILABLE' GROUP BY 1,2 ORDER BY 1,2;
SELECT status, count(*), max(observed_at) AS last_observed FROM sports_trend_snapshots GROUP BY 1;
SELECT status, count(*), count(*) FILTER (
  WHERE status='QUEUED' AND greatest(due_at,next_attempt_at)<(now() AT TIME ZONE 'UTC')-interval '5 minutes'
) AS overdue
FROM deadline_stage_jobs GROUP BY 1;
SELECT final, count(*), max("observedAt") AS last_check FROM sports_live_lineups GROUP BY 1;

-- @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts
-- Compare both directions, including matched transfers outside the active roster.
WITH latest AS (
  SELECT DISTINCT ON (contest_id, history_settings_key) id, contest_id, league_id, season, history_settings_key
  FROM fantasy_player_pool_snapshots
  WHERE provider='SPORTS_RU' AND variant='CURRENT_XI' AND status='READY'
  ORDER BY contest_id, history_settings_key, calculated_at DESC, created_at DESC, id
), current_ids AS (
  SELECT DISTINCT l.id, coalesce(m."internalEntityId", p.player_id::text) AS player_id
  FROM latest l
  JOIN fantasy_player_prices p ON p.contest_id=l.contest_id AND p.league_id=l.league_id AND p.provider='SPORTS_RU'
  LEFT JOIN "ProviderEntityMap" m ON m.contest_id=p.contest_id AND m.provider=p.provider
    AND m.provider_season IN (l.season, left(l.season,5)||right(l.season,2))
    AND m."providerEntityType"='FANTASY_PLAYER_PRICE' AND m."internalEntityType"='PLAYER'
    AND m."providerEntityId"=p.id AND m.status='MATCHED'
  WHERE p.player_id IS NOT NULL AND p.team_id IS NOT NULL AND p.season IN (l.season, left(l.season,5)||right(l.season,2))
    AND NOT EXISTS (
      SELECT 1 FROM "ProviderEntityMap" x
      WHERE x.contest_id=p.contest_id AND x.provider=p.provider AND x."providerEntityId"=p.id
        AND x.provider_season IN (l.season, left(l.season,5)||right(l.season,2))
        AND x."providerEntityType"='FANTASY_PLAYER_PRICE' AND x."internalEntityType"='PLAYER' AND x.status='EXCLUDED'
    )
    AND (m."internalEntityId"=p.player_id::text OR EXISTS (
      SELECT 1 FROM team_player_seasons t WHERE t.league_id=l.league_id AND t.season=l.season AND t.active
        AND t.player_id::text=coalesce(m."internalEntityId", p.player_id::text)
    ))
), published AS (
  SELECT l.id, p.player_id FROM latest l JOIN fantasy_player_pool_snapshot_players p ON p.snapshot_id=l.id
), compared AS (
  SELECT id, player_id, c.player_id IS NOT NULL AS priced, p.player_id IS NOT NULL AS ready
  FROM current_ids c FULL JOIN published p USING (id, player_id)
)
SELECT l.league_id, l.season, count(*) FILTER (WHERE priced) AS priced, count(*) FILTER (WHERE ready) AS published,
  array_agg(player_id ORDER BY player_id) FILTER (WHERE priced AND NOT ready) AS missing,
  array_agg(player_id ORDER BY player_id) FILTER (WHERE ready AND NOT priced) AS retired
FROM latest l LEFT JOIN compared USING (id) GROUP BY l.id,l.league_id,l.season ORDER BY l.league_id;
ROLLBACK;
