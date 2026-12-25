/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import { Prisma, type PrismaClient } from "@prisma/client";

import { ExpiringPromiseCache } from "@/lib/expiring-promise-cache";
import { fplRequiredSnapshotAt } from "@/lib/providers/fpl-schedule";
import { FPL_LEAGUE_ID, FPL_PROVIDER, FPL_SEASON } from "@/lib/providers/fpl";
import { plannerReadinessBlocksForecastActions, type PlannerReadiness, type VerifiedPlannerInputs } from "./planner_readiness";
import { sportsRuFantasyPriceHealthThresholds } from "./sports_ru_fantasy_config";

type InputsReader = Pick<PrismaClient, "$queryRaw">;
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

export function withSportsRuPlannerInputs(
  db: InputsReader,
  readiness: PlannerReadiness,
  scope: Scope,
  snapshot?: Pick<VerifiedPlannerInputs, "scheduleRevision" | "matchStatsAt"> | null
) {
  return withVerifiedPlannerInputs(db, readiness, scope, "SPORTS_RU", snapshot);
}

export function withFplPlannerInputs(db: InputsReader, readiness: PlannerReadiness, scope: Scope) {
  if (scope.leagueId !== FPL_LEAGUE_ID || scope.season !== FPL_SEASON) return Promise.resolve(readiness);
  return withVerifiedPlannerInputs(db, readiness, scope, FPL_PROVIDER);
}

async function withVerifiedPlannerInputs(
  db: InputsReader,
  readiness: PlannerReadiness,
  scope: Scope,
  provider: "SPORTS_RU" | typeof FPL_PROVIDER,
  snapshot?: Pick<VerifiedPlannerInputs, "scheduleRevision" | "matchStatsAt"> | null
): Promise<PlannerReadiness> {
  if (!Array.isArray(readiness.reasons) || !plannerReadinessBlocksForecastActions({ reasons: readiness.reasons })) return readiness;

  const key = JSON.stringify([provider, scope.contestId, String(scope.leagueId), scope.season]);
  const observed = snapshot === undefined
    ? await readVerifiedPlannerInputs(db, scope, provider)
    : await inputsCache.getOrCreate(key, 60_000, () => readVerifiedPlannerInputs(db, scope, provider));
  if (!observed) return { ...readiness, fplInputs: undefined, sportsRuInputs: undefined };
  const calendarVerified = observed.calendarFresh && observed.upcoming > 0
    && observed.invalidUpcoming === 0 && observed.canonicalUpcomingMissing === 0;
  const matchStatsAt = observed.latestMatchStatsAt?.toISOString() ?? null;
  const poolRequiresRefresh = snapshot !== undefined && (
    snapshot?.scheduleRevision !== observed.scheduleRevision || snapshot?.matchStatsAt !== matchStatsAt
  );
  const inputs = {
    scheduleRevision: observed.scheduleRevision,
    matchStatsAt,
    calendarVerified,
    upcoming: observed.upcoming,
    rosterFresh: observed.rosterFresh,
    missingMatchStats: observed.missingMatchStats,
    poolRequiresRefresh,
    verified: calendarVerified && observed.rosterFresh && observed.missingMatchStats === 0 && !poolRequiresRefresh
  };
  return {
    ...readiness,
    fplInputs: provider === FPL_PROVIDER ? inputs : undefined,
    sportsRuInputs: provider === "SPORTS_RU" ? inputs : undefined
  };
}

async function readVerifiedPlannerInputs(db: InputsReader, scope: Scope, provider: "SPORTS_RU" | typeof FPL_PROVIDER) {
  // Prisma stores these fields as UTC timestamp without time zone. Cross-type
  // comparisons with a timestamptz parameter otherwise use the connection zone.
  const instant = Date.now();
  const utc = (ms: number) => Prisma.sql`${new Date(ms).toISOString()}::timestamp`;
  const now = utc(instant);
  const isFpl = provider === FPL_PROVIDER;
  const oldest = utc(isFpl ? +fplRequiredSnapshotAt(new Date(instant))
    : instant - sportsRuFantasyPriceHealthThresholds().maximumAgeHours * 3_600_000);
  const overdue = utc(instant - 6 * 3_600_000);
  const openStatus = isFpl ? "SCHEDULED" : "NOT_STARTED";
  const closedStatus = isFpl ? "FINISHED" : "CLOSED";
  const [observed] = await db.$queryRaw<ObservedInputs[]>`
    WITH contest AS (
      SELECT id, schedule_revision, schedule_synced_at, last_synced_at
      FROM sports_ru_fantasy_contests
      WHERE id = ${scope.contestId} AND league_id = ${scope.leagueId} AND season = ${scope.season}
        AND provider = ${provider}
    ), fixtures AS (
      SELECT f.status, f.kickoff_at, f.match_id, f.home_team_id, f.away_team_id,
        COALESCE(r.id IS NOT NULL AND m.id IS NOT NULL
          AND (NOT m.cancelled OR (
            f.provider = 'SPORTS_RU' AND f.status = 'NOT_STARTED' AND f.kickoff_at > ${now}
            AND f.matched_by = 'EXISTING_PROVIDER_FIXTURE_MAP' AND f.mapping_confidence = 1
            AND f.fetched_at = c.schedule_synced_at AND m.match_date < f.fetched_at
            AND m.status = 'POSTPONED' AND NOT m.started AND NOT m.finished
            AND m.home_score IS NULL AND m.away_score IS NULL
          ))
          AND f.home_team_id = m.home_team_id AND f.away_team_id = m.away_team_id
          AND f.home_team_id <> f.away_team_id AND f.mapping_status = 'MATCHED', false) AS correctly_mapped,
        m.finished AND m.home_score IS NOT NULL AND m.away_score IS NOT NULL AS finished
      FROM contest c
      JOIN fantasy_provider_fixtures f ON f.contest_id = c.id AND f.provider = ${provider}
      LEFT JOIN fantasy_provider_rounds r ON r.id = f.round_id AND r.contest_id = c.id AND r.provider = ${provider}
      LEFT JOIN matches m ON m.id = f.match_id AND m.league_id = ${scope.leagueId} AND m.season = ${scope.season}
      WHERE COALESCE(f.status, '') NOT IN ('CANCELLED', 'POSTPONED')
    ), upcoming_teams AS (
      SELECT home_team_id AS team_id FROM fixtures WHERE status = ${openStatus} AND kickoff_at > ${now}
      UNION
      SELECT away_team_id AS team_id FROM fixtures WHERE status = ${openStatus} AND kickoff_at > ${now}
    ), statistics AS (
      SELECT f.match_id, COUNT(*) FILTER (WHERE p.team_id = f.home_team_id)::int AS home_players,
        COUNT(*) FILTER (WHERE p.team_id = f.away_team_id)::int AS away_players, MAX(p.updated_at) AS data_at
      FROM fixtures f
      JOIN match_player_stats p ON p.match_id = f.match_id AND p.minutes > 0
      WHERE f.status = ${closedStatus} AND f.correctly_mapped AND f.finished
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
            WHERE p.contest_id = c.id AND p.provider = ${provider} AND p.team_id = t.team_id
              AND p.last_seen_at BETWEEN ${oldest} AND ${now}
          ) < 11
        ), false) AS "rosterFresh",
      (SELECT COUNT(*)::int FROM fixtures f WHERE f.kickoff_at > ${now} AND f.status = ${openStatus}) AS upcoming,
      (SELECT COUNT(*)::int FROM fixtures f
        WHERE (f.kickoff_at > ${now} AND (f.status IS DISTINCT FROM ${openStatus} OR NOT f.correctly_mapped OR f.finished))
           OR (f.kickoff_at IS NULL AND f.status IS DISTINCT FROM ${closedStatus})) AS "invalidUpcoming",
      (SELECT COUNT(*)::int FROM matches m WHERE m.league_id = ${scope.leagueId} AND m.season = ${scope.season}
        AND NOT m.finished AND NOT m.cancelled AND m.match_date > ${now} AND NOT EXISTS (
          SELECT 1 FROM fixtures f WHERE f.match_id = m.id AND f.correctly_mapped
            AND f.status = ${openStatus} AND f.kickoff_at > ${now}
        )) AS "canonicalUpcomingMissing",
      (SELECT COUNT(*)::int FROM fixtures f LEFT JOIN statistics s ON s.match_id = f.match_id
        WHERE (f.status = ${closedStatus} AND (s.match_id IS NULL OR s.home_players < 11 OR s.away_players < 11))
           OR (f.status IS DISTINCT FROM ${closedStatus} AND f.kickoff_at <= ${overdue}
               AND f.kickoff_at <= c.schedule_synced_at)) AS "missingMatchStats",
      (SELECT MAX(data_at) FROM statistics) AS "latestMatchStatsAt"
    FROM contest c
  `;
  return observed ?? null;
}
