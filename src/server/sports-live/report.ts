// @spec spec://modules/machete/FEAT-011-sports-live#contracts
import type { PrismaClient } from "@prisma/client";
import { analyzeRound, type RoundSquad } from "./impact";
import { applyMatchScores, sumMatchScores, type MatchScores } from "./match-scores";
import { selectRounds, type Team } from "./provider";

export async function readSportsLive(db: PrismaClient, profileId: string, selection: string | null, requestedTour: string | null = null) {
  const profile = await db.sportsLiveProfile.findUnique({ where: { id: profileId } });
  const teams = (profile?.teams ?? []) as unknown as Team[];
  const team = selection ? teams.find(t => t.id === selection) : teams[0];
  const options = teams.map(t => ({ id: t.id, league: t.season.tournament.name, team: t.name }));
  const current = team && selectRounds(team.season.tours, Date.now());
  const history = team ? await db.sportsLiveCohort.findMany({
    where: { profileId, seasonId: team.season.id, squadId: team.id }, orderBy: { startsAt: "desc" },
    select: { tourId: true, tourName: true }
  }) : [];
  const tourId = requestedTour ?? current?.tour.id ?? (team?.archived ? history[0]?.tourId : null);
  const cohort = team && tourId && await db.sportsLiveCohort.findFirst({
    where: { profileId, seasonId: team.season.id, squadId: team.id, tourId }
  });
  const finished = !!cohort && cohort.settled;
  const reconciling = !finished && team?.season.tours.find(t => t.id === tourId)?.status === "FINISHED";
  const historicalRank = cohort && (cohort.settled || team?.archived || (requestedTour && requestedTour !== current?.tour.id));
  const context = { options, history, reconciling, sourceDelayed: !!profile?.lastErrorAt, preparing: !profile?.checkedAt, selected: team?.id ?? null,
    tour: cohort ? cohort.tourName : current?.tour.name ?? null, tourId: tourId ?? null, finished,
    rank: (historicalRank ? cohort.rank : team?.seasonScoreInfo?.place) ?? null,
    officialDelta: (historicalRank ? cohort.delta : team?.seasonScoreInfo?.placeDiff) ?? null,
    observedAt: profile?.checkedAt?.toISOString() ?? null, target: cohort ? cohort.target : 0 };
  if (!cohort) return { ...context, analysis: null };
  const key = { seasonId: cohort.seasonId, tourId: cohort.tourId };
  const [rows, scores] = await Promise.all([
    db.sportsLiveLineup.findMany({ where: { ...key, squadId: { in: [cohort.squadId, ...cohort.peers] } } }),
    !finished ? db.sportsLiveRoundScore.findUnique({ where: { seasonId_tourId: key } }) : null
  ]);
  const totals = scores && sumMatchScores(scores.matches as MatchScores);
  const squads = rows.map(row => {
    const data = row.data as unknown as RoundSquad;
    return scores && totals && !row.final && scores.observedAt >= row.observedAt ? applyMatchScores(data, totals) : data;
  });
  const own = squads.find(s => s.id === cohort.squadId);
  if (!own) return { ...context, analysis: null };
  const ids = [...new Set(squads.flatMap(s => s.picks.map(p => p.id)))];
  const prices = await db.fantasyPlayerPrice.findMany({ where: {
    provider: "SPORTS_RU", providerPlayerId: { in: ids },
    contest: { provider: "SPORTS_RU", rules: { path: ["sportsRuSeasonId"], equals: cohort.seasonId } }
  }, select: { providerPlayerId: true, selectedByPercent: true }, orderBy: { lastSeenAt: "asc" } });
  const ownership = new Map(prices.map(p => [p.providerPlayerId!, p.selectedByPercent === null ? null : p.selectedByPercent / 100]));
  const analysis = analyzeRound(own, squads, finished, ownership);
  const observed = new Date(Math.max(scores?.observedAt.getTime() ?? 0, Math.min(...rows.map(row => +row.observedAt))));
  return { ...context, observedAt: observed.toISOString(), analysis };
}
export type SportsLiveReport = Awaited<ReturnType<typeof readSportsLive>>;
