-- @spec spec://common/INFRA-006-continuous-deployment#recovery
-- Intended for an isolated restored database only. Never print account or player data.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '90s';
SET LOCAL max_parallel_workers_per_gather = 0;
SET LOCAL work_mem = '12MB';
SELECT count(*) AS tables FROM pg_tables WHERE schemaname='public';
SELECT count(*) AS migrations FROM _prisma_migrations;
DO $check$
DECLARE summary record;
BEGIN
WITH pools AS (
  SELECT s.id, s.players_count, count(p.id) AS present, count(DISTINCT p.player_id) AS unique_players,
    count(p.id) FILTER (WHERE p.payload->>'playerId' IS DISTINCT FROM p.player_id) AS mismatched,
    sha256(convert_to(string_agg(p.player_id, ',' ORDER BY p.player_id), 'UTF8')) AS fingerprint
  FROM fantasy_player_pool_snapshots s LEFT JOIN fantasy_player_pool_snapshot_players p ON p.snapshot_id=s.id
  WHERE s.status='READY' GROUP BY s.id,s.players_count
)
SELECT count(*) AS pools, coalesce(sum(present),0) AS rows, coalesce(sum(unique_players),0) AS unique_rows,
  count(*) FILTER (WHERE present<>players_count OR unique_players<>present OR mismatched<>0) AS invalid,
  encode(sha256(string_agg(fingerprint,''::bytea ORDER BY id)),'hex') AS id_set_digest
INTO summary FROM pools;
RAISE NOTICE 'Checked player pools %', row_to_json(summary);
IF summary.invalid <> 0 THEN
  RAISE EXCEPTION 'Invalid READY player sets: %', summary.invalid;
END IF;
END $check$;
DO $check$
DECLARE catalog record;
        lineups record;
BEGIN
  SELECT count(*) AS total, count(DISTINCT ("contestId","providerPlayerId")) AS unique_source_ids
    INTO catalog FROM khl_fantasy_players;
  SELECT count(*) AS total, count(DISTINCT (user_id,league_id,season,round_key)) AS unique_lineups
    INTO lineups FROM sports_ru_squad_snapshots WHERE status='COMPLETE';
  RAISE NOTICE 'Checked catalog % and complete lineups %', row_to_json(catalog), row_to_json(lineups);
  IF catalog.total <> catalog.unique_source_ids OR lineups.total <> lineups.unique_lineups THEN
    RAISE EXCEPTION 'Duplicate catalog identifiers or complete lineups';
  END IF;
END $check$;
SELECT count(*) AS trend_entries FROM sports_trend_entries;
SELECT count(*) AS forecast_rows FROM fantasy_model_forecasts;
ROLLBACK;