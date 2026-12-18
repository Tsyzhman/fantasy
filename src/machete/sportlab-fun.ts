/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#sportlab-fun */
import type { PrismaClient } from "@prisma/client";

import { type SportLabFunForecast } from "@/lib/providers/sportlab-fun";
import { currentSportsRuPhase } from "./foontasy_forecasts";
import { parseFantasyProviderRoundKey } from "./sports-trends";

type ContestScope = { leagueId: bigint; season: string };

export async function publishSportLabFunForecast(
  db: PrismaClient, scope: ContestScope, forecast: SportLabFunForecast, observedAt: Date
) {
  const contest = await loadContest(db, scope);
  const phase = currentSportsRuPhase(contest?.rules);
  if (!contest || !phase || phase.seasonId !== forecast.providerSeasonId) {
    throw new Error("SportLab season does not match the synchronized Sports.ru contest.");
  }

  const tourIds = new Set(phase.tours.map((tour) => tour.id));
  const prices = await db.fantasyPlayerPrice.findMany({
    where: { contestId: contest.id, provider: "SPORTS_RU", providerPlayerId: { not: null } },
    select: { providerPlayerId: true }
  });
  const playerIds = new Set(prices.map((row) => row.providerPlayerId));
  const rounds = forecast.tours.flatMap(({ tourId, pointsByProviderPlayerId }) => {
    if (!tourIds.has(tourId)) return [];
    const points = Object.entries(pointsByProviderPlayerId).filter(([id]) => playerIds.has(id));
    return points.length ? [{ tourId, points }] : [];
  });

  if (rounds.length > 0) {
    const observedUtc = observedAt.toISOString();
    await db.$transaction(rounds.map(({ tourId, points }) => db.$executeRaw`
      INSERT INTO sportlab_fun_snapshots (contest_id, provider_season_id, tour_id, points, fetched_at)
      VALUES (${contest.id}, ${phase.seasonId}, ${tourId}, ${JSON.stringify(Object.fromEntries(points))}::jsonb,
              ${observedUtc}::timestamptz AT TIME ZONE 'UTC')
      ON CONFLICT (contest_id, provider_season_id, tour_id) DO UPDATE
      SET points = EXCLUDED.points, fetched_at = EXCLUDED.fetched_at
      WHERE sportlab_fun_snapshots.fetched_at < EXCLUDED.fetched_at
    `));
  }
  return {
    rounds: rounds.map(({ tourId, points }) => ({ tourId, players: points.length })),
    unavailableTours: forecast.tours.length - rounds.length
  };
}

export async function loadSportLabFunForecast(db: PrismaClient, scope: ContestScope, roundKey: string) {
  const { ordinal, providerRoundId } = parseFantasyProviderRoundKey(roundKey);
  if (!ordinal || !providerRoundId) return null;

  const contest = await loadContest(db, scope);
  const phase = currentSportsRuPhase(contest?.rules);
  if (!contest || !phase?.tours.some((tour) => tour.id === providerRoundId)) return null;

  return db.sportLabFunSnapshot.findUnique({
    where: {
      contestId_providerSeasonId_tourId: {
        contestId: contest.id, providerSeasonId: phase.seasonId, tourId: providerRoundId
      }
    },
    select: { points: true, fetchedAt: true }
  });
}

function loadContest(db: PrismaClient, scope: ContestScope) {
  return db.fantasyContest.findUnique({
    where: { provider_leagueId_season: { provider: "SPORTS_RU", ...scope } },
    select: { id: true, rules: true }
  });
}
