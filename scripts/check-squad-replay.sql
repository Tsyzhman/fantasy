-- @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts
-- psql -X -v ON_ERROR_STOP=1 -v league=63 -f scripts/check-squad-replay.sql
-- Bounded, read-only shadow replay. No production cache, writes or promotion.
-- Compare the exact list payload AND projection details, including SQL nulls.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '4s';
SET LOCAL lock_timeout = '400ms';
SET LOCAL max_parallel_workers_per_gather = 0;
SET LOCAL work_mem = '12MB';

WITH ranked AS (
  SELECT id, contest_id, season, history_settings_key, revision, players_count, calculated_at,
    lag(id) OVER (PARTITION BY contest_id, history_settings_key ORDER BY calculated_at, created_at, id DESC) AS prior_id
  FROM fantasy_player_pool_snapshots
  WHERE provider='SPORTS_RU' AND variant='CURRENT_XI' AND status='READY' AND league_id=:'league'::bigint
), candidate AS (
  SELECT * FROM ranked ORDER BY calculated_at DESC, id LIMIT 1
), pairs AS MATERIALIZED (
  SELECT p.id, p.player_id, p.payload, p.projection_details,
    old.id IS NOT NULL AND old.payload IS NOT DISTINCT FROM p.payload
      AND old.projection_details IS NOT DISTINCT FROM p.projection_details AS reusable,
    p.payload ? 'historicalStats' AND old.payload->'historicalStats' = p.payload->'historicalStats' AS history_same,
    p.projection_details IS NOT NULL AND old.projection_details=p.projection_details AS details_same,
    old.payload AS old_payload, old.projection_details AS old_details
  FROM candidate c JOIN fantasy_player_pool_snapshot_players p ON p.snapshot_id=c.id
  LEFT JOIN fantasy_player_pool_snapshot_players old ON old.snapshot_id=c.prior_id AND old.player_id=p.player_id
), checks AS (
  SELECT player_id, id, reusable, history_same, details_same,
    sha256(convert_to(jsonb_build_array(player_id, payload, projection_details, projection_details IS NULL)::text, 'UTF8')) AS original,
    sha256(convert_to(jsonb_build_array(player_id, CASE WHEN reusable THEN old_payload
        WHEN history_same THEN jsonb_set(payload, '{historicalStats}', old_payload->'historicalStats', false) ELSE payload END,
      CASE WHEN details_same THEN old_details ELSE projection_details END, projection_details IS NULL)::text, 'UTF8')) AS replay,
    CASE WHEN history_same THEN pg_column_size(payload->'historicalStats') ELSE 0 END AS history_bytes,
    CASE WHEN details_same THEN pg_column_size(projection_details) ELSE 0 END AS detail_bytes,
    pg_column_size(payload) + coalesce(pg_column_size(projection_details),0) AS bytes
  FROM pairs
), result AS (
  SELECT count(*) AS rows, count(DISTINCT player_id) AS unique_ids,
    count(*) FILTER (WHERE reusable) AS reused, coalesce(sum(bytes) FILTER (WHERE reusable),0) AS reused_bytes,
    count(*) FILTER (WHERE history_same) AS history_rows, count(*) FILTER (WHERE details_same) AS detail_rows,
    sum(history_bytes+detail_bytes) AS component_bytes,
    sha256(string_agg(original,''::bytea ORDER BY player_id,id)) AS original,
    sha256(string_agg(replay,''::bytea ORDER BY player_id,id)) AS replay
  FROM checks
)
SELECT :'league'::bigint AS league, c.season, c.revision, c.players_count, r.rows, r.unique_ids, r.reused, r.reused_bytes,
  r.history_rows,r.detail_rows,r.component_bytes,
  (c.prior_id IS NOT NULL AND r.rows > 0 AND c.players_count=r.rows AND r.unique_ids=r.rows
    AND r.original=r.replay) IS TRUE AS matches
FROM result r LEFT JOIN candidate c ON true;
ROLLBACK;
