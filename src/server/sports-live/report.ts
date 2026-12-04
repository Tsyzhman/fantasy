// @spec spec://modules/machete/FEAT-011-sports-live#contracts
import type { PrismaClient } from "@prisma/client";
import { playerPhotoPublicUrl } from "@/machete/player-photo-cache";
import { analyzeRound, projectNextRound, type RoundSquad } from "./impact";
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
    select: { tourId: true, tourName: true, settled: true }
  }) : [];
  // Keep the latest published basis accessible during the next lineup publication delay.
  const latestId = current && history.some(h => h.tourId === current.tour.id) ? current.tour.id : history[0]?.tourId;
  const tourId = requestedTour ?? latestId ?? null;
  const cohort = team && tourId && await db.sportsLiveCohort.findFirst({
    where: { profileId, seasonId: team.season.id, squadId: team.id, tourId }
  });
  const finished = !!cohort && cohort.settled;
  const reconciling = !finished && team?.season.tours.find(t => t.id === tourId)?.status === "FINISHED";
  const historicalRank = cohort && (cohort.settled || team?.archived || (requestedTour && requestedTour !== current?.tour.id));
  const schedule = team?.season.tours ?? [];
  const statuses = new Map(schedule.map(t => [t.id, t.status]));
  const pastTours = history.filter(h => h.settled || statuses.get(h.tourId) === "FINISHED");
  const latest = schedule.find(t => t.id === latestId);
  const upcoming = latest && !team?.archived ? schedule.filter(t => t.status !== "FINISHED" && Date.parse(t.startedAt) > Date.parse(latest.startedAt))
    .sort((a,b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))[0] : null;
  const next = tourId === latestId ? upcoming : null;
  const basis = schedule.find(t => t.id === tourId);
  const views = { latestId: latestId ?? null, pastTours, live: latest?.status === "IN_PROGRESS", upcoming: !!upcoming };
  const context = { views, nextTour: next ? { id: next.id, name: next.name, startsAt: next.startedAt, finalBasis: basis?.status === "FINISHED" } : null, options, history, reconciling, sourceDelayed: !!profile?.lastErrorAt, preparing: !profile?.checkedAt, selected: team?.id ?? null,
    tour: cohort ? cohort.tourName : current?.tour.name ?? null, tourId: tourId ?? null, finished,
    rank: (historicalRank ? cohort.rank : team?.seasonScoreInfo?.place) ?? null,
    officialDelta: (historicalRank ? cohort.delta : team?.seasonScoreInfo?.placeDiff) ?? null,
    observedAt: profile?.checkedAt?.toISOString() ?? null, windowTotal: cohort ? cohort.windowTotal : null, target: cohort ? cohort.target : 0 };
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
  }, select: { playerId: true, providerPlayerId: true, selectedByPercent: true }, orderBy: { lastSeenAt: "asc" } });
  const ownership = new Map(prices.map(p => [p.providerPlayerId!, p.selectedByPercent === null ? null : p.selectedByPercent / 100]));
  const analysis = analyzeRound(own, squads, finished, ownership);
  const photos = new Map(prices.map(p => [p.providerPlayerId, p.playerId ? playerPhotoPublicUrl(String(p.playerId)) : null]));
  const outlook = next ? projectNextRound(own, squads, basis?.status === "FINISHED") : null;
  const players = analysis.players.map(player => ({ ...player, photoUrl: photos.get(player.id) ?? null, outlook: outlook?.players.get(player.id) ?? null }));
  const observed = new Date(Math.max(scores?.observedAt.getTime() ?? 0, Math.min(...rows.map(row => +row.observedAt))));
  return { ...context, observedAt: observed.toISOString(), analysis: { ...analysis, players, outlookCompared: outlook?.compared ?? 0 } };
}
export type SportsLiveReport = Awaited<ReturnType<typeof readSportsLive>>;
