/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import type { Prisma } from "@prisma/client";

type Comparison = {
  provider: string;
  league: string;
  season: string;
  observations: number;
  missing: number;
  ambiguous: number;
  movedDay: number;
  movedTime: number;
  stale: number;
};

// Keep observations in their own provider namespace. A changed date may trigger
// a FotMob read but a provider fixture ID is never a CoreMatch ID.
export function compareProviderCalendars(db: Prisma.TransactionClient, now = new Date()) {
  const cutoff = new Date(+now - 3 * 86_400_000);
  return db.$queryRaw<Comparison[]>`
    WITH reports AS MATERIALIZED (
      SELECT f.provider, c.league_id, c.season,
        CASE
          WHEN f.fetched_at < ${cutoff} OR f.fetched_at > ${now}
            OR f.fetched_at IS DISTINCT FROM c.schedule_synced_at THEN 'stale'
          WHEN f.home_team_id IS NULL OR f.away_team_id IS NULL OR f.home_team_id = f.away_team_id
            OR f.provider <> c.provider THEN 'ambiguous'
          WHEN f.match_id IS NULL AND f.mapping_status = 'TEAM_MAPPED' AND NOT EXISTS (
            SELECT FROM matches existing WHERE existing.league_id = c.league_id
              AND existing.season = c.season AND existing.home_team_id = f.home_team_id
              AND existing.away_team_id = f.away_team_id AND NOT existing.cancelled
          ) THEN 'missing'
          WHEN f.mapping_status <> 'MATCHED' OR m.id IS NULL OR m.finished OR m.cancelled
            OR m.league_id IS DISTINCT FROM c.league_id OR m.season IS DISTINCT FROM c.season
            OR m.home_team_id IS DISTINCT FROM f.home_team_id OR m.away_team_id IS DISTINCT FROM f.away_team_id
            OR m.utc_time IS NULL OR f.kickoff_at IS NULL THEN 'ambiguous'
          WHEN m.utc_time::date <> f.kickoff_at::date THEN 'day'
          WHEN f.kickoff_at::time <> '00:00' AND m.utc_time <> f.kickoff_at THEN 'time'
          ELSE 'agrees' END AS result
      FROM fantasy_provider_fixtures f
      JOIN sports_ru_fantasy_contests c ON c.id = f.contest_id
      LEFT JOIN matches m ON m.id = f.match_id
      WHERE f.provider IN ('SPORTS_RU', 'FPL')
        AND (f.kickoff_at > ${now} OR (f.kickoff_at IS NULL AND f.status IN ('NOT_STARTED','SCHEDULED','POSTPONED')))
    )
    SELECT provider, league_id::text AS league, season,
      count(*)::int AS observations,
      count(*) FILTER (WHERE result = 'missing')::int AS missing,
      count(*) FILTER (WHERE result = 'ambiguous')::int AS ambiguous,
      count(*) FILTER (WHERE result = 'day')::int AS "movedDay",
      count(*) FILTER (WHERE result = 'time')::int AS "movedTime",
      count(*) FILTER (WHERE result = 'stale')::int AS stale
    FROM reports GROUP BY provider, league_id, season ORDER BY provider, league_id, season`;
}

export function calendarNeedsReview(row: Comparison) {
  return row.missing + row.ambiguous + row.movedDay + row.movedTime + row.stale > 0;
}
