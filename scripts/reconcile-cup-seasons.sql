-- @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
-- One-off data correction for seven competitions imported in 2026.
-- psql -X -v mode=preview (default), -v mode=apply or -v mode=reverse.
-- Run with the production maintenance lock and a verified local backup.
\set ON_ERROR_STOP on
\if :{?mode}
\else
\set mode preview
\endif
BEGIN;
SET LOCAL statement_timeout = '12s';
SET LOCAL lock_timeout = '450ms';
SET LOCAL idle_in_transaction_session_timeout = '30s';
SET LOCAL timezone = 'UTC';
SET LOCAL search_path = pg_catalog, public;

CREATE TEMP TABLE cup_plan(mode text NOT NULL CHECK (mode IN ('preview','apply','reverse'))) ON COMMIT DROP;
INSERT INTO pg_temp.cup_plan VALUES (:'mode');
CREATE TEMP TABLE cup_expected(league bigint PRIMARY KEY, n integer, ids text) ON COMMIT DROP;
INSERT INTO pg_temp.cup_expected VALUES
  (42, 189, '7926cc5558fd389177ccb8f125dd70711e4b3ec058e76952d5e5f7faeaa641b7'),
  (132, 123, '380cc499c8f3d1ef7a731e39919b291185a8ad20b1e0c5663b51fb1bccc4ef7f'),
  (134, 362, 'aa1c72f120704efe4a697b1bec1291631e838e6d56f57f7661726e94dd071233'),
  (137, 101, '4d7195d72d70f88124d751e7918b4de2a2cadcb357f4fdc45628c80dff388867'),
  (138, 117, 'ffdbbe96cced3b289e0ba95e6131bc5fffafcf79fff10bd84f2d761306fa3ab4'),
  (149, 33, '2d2819bbbca2e631239f450511972c83e1770fadbfb84df72e697ac191ad1398'),
  (235, 57, 'b6551698e676a91a07f91459ebe9711b925a23cd8a82b69a417c2d30aad56a4f');

DO $guard$
BEGIN
  IF NOT pg_try_advisory_xact_lock(2026051901) OR EXISTS (
    SELECT FROM ingestion_jobs WHERE status IN ('pending','running')
  ) THEN RAISE EXCEPTION 'Ingestion busy'; END IF;
END
$guard$;

-- Both source and destination are inspected. A mixed set, an unrelated ID,
-- changed team membership or a newly linked result aborts the transaction.
CREATE TEMP TABLE cup_rows ON COMMIT DROP AS
SELECT m.id, m.league_id, m.season, m.utc_time, m.updated_at,
       to_jsonb(m) - 'season' - 'updated_at' AS facts
FROM matches m JOIN pg_temp.cup_expected e ON e.league = m.league_id
JOIN league_seasons l ON l.league_id=m.league_id AND l.season='2025/2026' AND l.source='fotmob'
JOIN league_season_teams h ON (h.league_id,h.season,h.team_id)=(l.league_id,l.season,m.home_team_id)
JOIN league_season_teams a ON (a.league_id,a.season,a.team_id)=(l.league_id,l.season,m.away_team_id)
WHERE m.source='fotmob' AND m.season IN ('2026/2027','2025/2026')
  AND m.utc_time >= '2025-07-01' AND m.utc_time < '2026-06-01'
  AND m.match_date = m.utc_time AND m.home_team_id <> m.away_team_id
  AND ((m.finished AND m.started AND NOT m.cancelled AND m.home_score IS NOT NULL AND m.away_score IS NOT NULL)
       OR (m.cancelled AND NOT m.finished))
  AND NOT EXISTS (SELECT FROM fantasy_provider_fixtures f WHERE f.match_id = m.id)
  AND NOT EXISTS (SELECT FROM fantasy_provider_player_match_scores s WHERE s.match_id = m.id)
  AND NOT EXISTS (SELECT FROM fixture_odds_snapshots o WHERE o.match_id = m.id);

DO $repair$
DECLARE
  requested text := (SELECT mode FROM pg_temp.cup_plan);
  target text := CASE WHEN requested='reverse' THEN '2026/2027' ELSE '2025/2026' END;
  affected integer;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_temp.cup_expected e LEFT JOIN pg_temp.cup_rows r ON e.league=r.league_id
    GROUP BY e.league,e.n,e.ids
    HAVING count(r.id) <> e.n OR e.ids IS DISTINCT FROM
      encode(sha256(convert_to(string_agg(r.id::text,',' ORDER BY r.id),'utf8')),'hex')
  ) OR (SELECT count(DISTINCT season) FROM pg_temp.cup_rows) <> 1
    OR (SELECT count(*) FROM pg_temp.cup_rows) <> 982
  THEN RAISE EXCEPTION 'Unverified season repair set'; END IF;
  IF requested = 'preview' OR (SELECT min(season) FROM pg_temp.cup_rows) = target THEN RETURN; END IF;
  UPDATE matches m SET season=target, updated_at=statement_timestamp() AT TIME ZONE 'UTC'
    FROM pg_temp.cup_rows r WHERE m.id=r.id AND m.season=r.season AND m.updated_at=r.updated_at
    AND m.league_id=r.league_id AND to_jsonb(m) - 'season' - 'updated_at'=r.facts;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 982 OR EXISTS (
    SELECT FROM pg_temp.cup_rows r LEFT JOIN matches m ON m.id=r.id
    WHERE m.season IS DISTINCT FROM target OR (to_jsonb(m) - 'season' - 'updated_at') IS DISTINCT FROM r.facts
  ) THEN RAISE EXCEPTION 'Concurrent match change or modified match facts'; END IF;
END
$repair$;

SELECT p.mode, r.league_id, r.season AS before, m.season AS after, count(*) AS games,
       count(*) FILTER (WHERE m.season <> r.season) AS changed,
       min(m.utc_time)::date, max(m.utc_time)::date
FROM pg_temp.cup_rows r JOIN matches m ON m.id=r.id CROSS JOIN pg_temp.cup_plan p
GROUP BY p.mode,r.league_id,r.season,m.season ORDER BY 2;
COMMIT;
