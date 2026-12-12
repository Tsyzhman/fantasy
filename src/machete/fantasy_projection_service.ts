/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import type { PrismaClient } from "@prisma/client";

import { ExpiringPromiseCache } from "@/lib/expiring-promise-cache";
import type { ActiveScoringModel } from "@/lib/scoring";

import { buildFantasyBacktestObservations, runFantasyBacktest } from "./fantasy_backtest";
import { fitFantasyProjectionCalibration, type FantasyProjectionCalibrationModel } from "./fantasy_projection_calibration";

export type LoadedFantasyProjectionCalibration = {
  model: FantasyProjectionCalibrationModel;
  trainingSeason: string;
  trainingMatches: number;
  trainingSamples: number;
  trainedAt: string;
};

const calibrationCache = new ExpiringPromiseCache<string, LoadedFantasyProjectionCalibration | null>({
  maxEntries: 32, cacheNull: false
});
const calibrationCacheMilliseconds = 6 * 60 * 60 * 1000;
const minimumTrainingMatches = 100;

export async function loadFantasyProjectionCalibration(
  prisma: PrismaClient,
  input: {
    leagueId: bigint;
    currentSeason: string;
    scoringModel: ActiveScoringModel;
    modelCacheKey: string;
  }
) {
  const cacheKey = `${input.leagueId}:${input.currentSeason}:${input.modelCacheKey}`;
  return calibrationCache.getOrCreate(cacheKey, calibrationCacheMilliseconds, () =>
    buildFantasyProjectionCalibration(prisma, input)
  );
}

async function buildFantasyProjectionCalibration(
  prisma: PrismaClient,
  input: {
    leagueId: bigint;
    currentSeason: string;
    scoringModel: ActiveScoringModel;
  }
): Promise<LoadedFantasyProjectionCalibration | null> {
  const seasonRows = await prisma.coreMatch.groupBy({
    by: ["season"],
    where: {
      leagueId: input.leagueId,
      finished: true,
      cancelled: false,
      matchDate: { not: null },
      season: { not: null }
    },
    _count: { _all: true },
    orderBy: [{ _max: { matchDate: "desc" } }, { season: "desc" }],
    take: 6
  });
  // The aggregate is only an upper bound. Recheck after excluding season totals.
  const seasons = seasonRows.flatMap(row => row.season && row._count._all >= minimumTrainingMatches ? [row.season] : []);
  const seasonCandidates = [
    ...seasons.filter(season => season !== input.currentSeason),
    ...seasons.filter(season => season === input.currentSeason)
  ];

  for (const trainingSeason of seasonCandidates) {
    const matches = await prisma.coreMatch.findMany({
      where: {
        leagueId: input.leagueId,
        season: trainingSeason,
        finished: true,
        cancelled: false,
        matchDate: { not: null }
      },
      select: {
        status: true, matchDate: true, homeTeamId: true, awayTeamId: true, homeScore: true, awayScore: true,
        teamStats: { select: { teamId: true, xg: true } },
        playerStats: { select: {
          matchId: true, playerId: true, teamId: true, opponentTeamId: true, isHome: true,
          started: true, substitutedIn: true, minutes: true, position: true, rating: true,
          goals: true, assists: true, yellowCards: true, redCards: true, saves: true, goalsConceded: true,
          cleanSheet: true, xg: true, xgot: true, xa: true, shots: true, shotsOnTarget: true,
          keyPasses: true, tacklesWon: true, interceptions: true, clearances: true, recoveries: true
        } }
      },
      orderBy: [{ matchDate: "asc" }, { id: "asc" }]
    });
    const competitionMatches = matches.filter((match) => match.status !== "SEASON_AGGREGATE");
    if (competitionMatches.length < minimumTrainingMatches) continue;

    const observations = buildFantasyBacktestObservations(competitionMatches);
    const raw = runFantasyBacktest(observations, input.scoringModel);
    if (raw.samples.length === 0) continue;
    const model = fitFantasyProjectionCalibration(raw.samples);
    return {
      model,
      trainingSeason,
      trainingMatches: competitionMatches.length,
      trainingSamples: raw.samples.length,
      trainedAt: new Date().toISOString()
    };
  }

  return null;
}
