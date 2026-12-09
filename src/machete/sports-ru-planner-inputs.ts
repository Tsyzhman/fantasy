/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import type { PrismaClient } from "@prisma/client";

import { ExpiringPromiseCache } from "@/lib/expiring-promise-cache";
import { plannerReadinessBlocksForecastActions, type PlannerReadiness } from "./planner_readiness";
import { sportsRuFantasyPriceHealthThresholds } from "./sports_ru_fantasy_config";

type Scope = { contestId: string; leagueId: bigint; season: string };
type ObservedInputs = {
  scheduleRevision: string | null;
  calendarFresh: boolean;
  rosterFresh: boolean;
  upcoming: number;
  invalidUpcoming: number;
  canonicalUpcomingMissing: number;
  missingMatchStats: number;
  latestMatchStatsAt: Date | null;
};

const inputsCache = new ExpiringPromiseCache<string, ObservedInputs | null>(16);

export async function withSportsRuPlannerInputs(
  db: PrismaClient,
  readiness: PlannerReadiness,
  scope: Scope,
  snapshot?: Pick<NonNullable<PlannerReadiness["sportsRuInputs"]>, "scheduleRevision" | "matchStatsAt"> | null
): Promise<PlannerReadiness> {
  if (!Array.isArray(readiness.reasons) || !plannerReadinessBlocksForecastActions({ reasons: readiness.reasons })) return readiness;

  const key = JSON.stringify([scope.contestId, String(scope.leagueId), scope.season]);
  const observed = snapshot === undefined
    ? await readSportsRuPlannerInputs(db, scope)
    : await inputsCache.getOrCreate(key, 60_000, () => readSportsRuPlannerInputs(db, scope));
  if (!observed) return readiness;
  const calendarVerified = observed.calendarFresh && observed.upcoming > 0
    && observed.invalidUpcoming === 0 && observed.canonicalUpcomingMissing === 0;
  const matchStatsAt = observed.latestMatchStatsAt?.toISOString() ?? null;
  const poolRequiresRefresh = snapshot !== undefined && (
    snapshot?.scheduleRevision !== observed.scheduleRevision || snapshot?.matchStatsAt !== matchStatsAt
  );
  return {
    ...readiness,
    sportsRuInputs: {
      scheduleRevision: observed.scheduleRevision,
      matchStatsAt,
      calendarVerified,
      upcoming: observed.upcoming,
      rosterFresh: observed.rosterFresh,
      missingMatchStats: observed.missingMatchStats,
      poolRequiresRefresh,
      verified: calendarVerified && observed.rosterFresh && observed.missingMatchStats === 0 && !poolRequiresRefresh
    }
  };
}

async function readSportsRuPlannerInputs(db: PrismaClient, scope: Scope) {
  const now = new Date();
  const oldest = new Date(+now - sportsRuFantasyPriceHealthThresholds().maximumAgeHours * 3_600_000);
  const overdue = new Date(+now - 6 * 3_600_000);
  const [observed] = await db.$queryRaw<ObservedInputs[]>`
    WITH contest AS (
      SELECT id, schedule_revision, schedule_synced_at, last_synced_at
      FROM sports_ru_fantasy_contests
      WHERE id = ${scope.contestId} AND league_id = ${scope.leagueId} AND season = ${scope.season}
        AND provider = 'SPORTS_RU'
    ), fixtures AS (
      SELECT f.status, f.kickoff_at, f.match_id, f.home_team_id, f.away_team_id,
        COALESCE(r.id IS NOT NULL AND m.id IS NOT NULL AND NOT m.cancelled
          AND f.home_team_id = m.home_team_id AND f.away_team_id = m.away_team_id
          AND f.home_team_id <> f.away_team_id AND f.mapping_status = 'MATCHED', false) AS correctly_mapped,
        m.finished AND m.home_score IS NOT NULL AND m.away_score IS NOT NULL AS finished
      FROM contest c
      JOIN fantasy_provider_fixtures f ON f.contest_id = c.id AND f.provider = 'SPORTS_RU'
      LEFT JOIN fantasy_provider_rounds r ON r.id = f.round_id AND r.contest_id = c.id AND r.provider = 'SPORTS_RU'
      LEFT JOIN matches m ON m.id = f.match_id AND m.league_id = ${scope.leagueId} AND m.season = ${scope.season}
      WHERE COALESCE(f.status, '') NOT IN ('CANCELLED', 'POSTPONED')
    ), upcoming_teams AS (
      SELECT home_team_id AS team_id FROM fixtures WHERE status = 'NOT_STARTED' AND kickoff_at > ${now}
      UNION
      SELECT away_team_id AS team_id FROM fixtures WHERE status = 'NOT_STARTED' AND kickoff_at > ${now}
    ), statistics AS (
      SELECT f.match_id, COUNT(*) FILTER (WHERE p.team_id = f.home_team_id)::int AS home_players,
        COUNT(*) FILTER (WHERE p.team_id = f.away_team_id)::int AS away_players, MAX(p.updated_at) AS data_at
      FROM fixtures f
      JOIN match_player_stats p ON p.match_id = f.match_id AND p.minutes > 0
      WHERE f.status = 'CLOSED' AND f.correctly_mapped AND f.finished
      GROUP BY f.match_id
    )
    SELECT
      c.schedule_revision AS "scheduleRevision",
      COALESCE(c.schedule_revision IS NOT NULL AND c.schedule_synced_at BETWEEN ${oldest} AND ${now}, false) AS "calendarFresh",
      COALESCE(c.last_synced_at BETWEEN ${oldest} AND ${now}
        AND EXISTS (SELECT 1 FROM upcoming_teams)
        AND NOT EXISTS (
          SELECT 1 FROM upcoming_teams t WHERE (
            SELECT COUNT(DISTINCT p.player_id) FROM fantasy_player_prices p
            WHERE p.contest_id = c.id AND p.provider = 'SPORTS_RU' AND p.team_id = t.team_id
              AND p.last_seen_at BETWEEN ${oldest} AND ${now}
          ) < 11
        ), false) AS "rosterFresh",
      (SELECT COUNT(*)::int FROM fixtures f WHERE f.kickoff_at > ${now} AND f.status = 'NOT_STARTED') AS upcoming,
      (SELECT COUNT(*)::int FROM fixtures f
        WHERE (f.kickoff_at > ${now} AND (f.status IS DISTINCT FROM 'NOT_STARTED' OR NOT f.correctly_mapped OR f.finished))
           OR (f.kickoff_at IS NULL AND f.status IS DISTINCT FROM 'CLOSED')) AS "invalidUpcoming",
      (SELECT COUNT(*)::int FROM matches m WHERE m.league_id = ${scope.leagueId} AND m.season = ${scope.season}
        AND NOT m.finished AND NOT m.cancelled AND m.match_date > ${now} AND NOT EXISTS (
          SELECT 1 FROM fixtures f WHERE f.match_id = m.id AND f.correctly_mapped
            AND f.status = 'NOT_STARTED' AND f.kickoff_at > ${now}
        )) AS "canonicalUpcomingMissing",
      (SELECT COUNT(*)::int FROM fixtures f LEFT JOIN statistics s ON s.match_id = f.match_id
        WHERE (f.status = 'CLOSED' AND (s.match_id IS NULL OR s.home_players < 11 OR s.away_players < 11))
           OR (f.status IS DISTINCT FROM 'CLOSED' AND f.kickoff_at <= ${overdue})) AS "missingMatchStats",
      (SELECT MAX(data_at) FROM statistics) AS "latestMatchStatsAt"
    FROM contest c
  `;
  return observed ?? null;
}
