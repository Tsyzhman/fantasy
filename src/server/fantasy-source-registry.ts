/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#data */
import type { PrismaClient } from "@prisma/client";
import { loadSportsRuPriceSyncScopes, currentEuropeanSeason } from "@/machete/fantasy-source-sync-config";

export function activeFantasyScope(leagueId: bigint, season: string, now = new Date()) {
  // National tournaments have explicit calendars, rather than LeagueSeason.updatedAt.
  if (leagueId === 77n) return season === "2026" && now >= new Date("2026-06-01") && now < new Date("2026-07-20");
  if (leagueId === 44n) return false; // Copa America 2024 is retained as an archive.
  return season === currentEuropeanSeason(now);
}
export async function loadActiveFantasySourceScopes(db: Pick<PrismaClient, "leagueSeason">, now = new Date()) {
  return (await loadSportsRuPriceSyncScopes(db, now)).filter(scope => activeFantasyScope(scope.leagueId, scope.season, now));
}

export type DailyLeague = { leagueId: bigint; season: string };
export const leagueKey = (scope: DailyLeague) => String(scope.leagueId) + ":" + scope.season;
export const footballWindowMs = 14 * 86_400_000;

/** @spec spec://common/INFRA-006-continuous-deployment#heavy-jobs */
export function orderUpcomingLeagues<T extends DailyLeague>(scopes: T[], fixtures: Array<DailyLeague & {
  kickoff: Date | null; status: string | null; finished?: boolean; cancelled?: boolean;
}>, now: Date) {
  const starts = new Map<string, number>();
  for (const fixture of fixtures) {
    if (!fixture.kickoff || fixture.finished || fixture.cancelled ||
        /^(FINISHED|COMPLETED|PLAYED|CLOSED|CANCELED|CANCELLED|POSTPONED|ABANDONED|SEASON_AGGREGATE)$/i.test(fixture.status?.trim() ?? "")) continue;
    const time = +fixture.kickoff;
    if (!(time >= +now && time <= +now + footballWindowMs)) continue;
    const key = leagueKey(fixture);
    starts.set(key, Math.min(time, starts.get(key) ?? Infinity));
  }
  return [...new Map(scopes.map(scope => [leagueKey(scope), scope])).values()]
    .filter(scope => starts.has(leagueKey(scope)))
    .sort((a, b) => starts.get(leagueKey(a))! - starts.get(leagueKey(b))! || leagueKey(a).localeCompare(leagueKey(b)));
}

export async function upcomingFootballLeagues<T extends DailyLeague>(db: Pick<PrismaClient, "coreMatch" | "fantasyProviderFixture">,
  scopes: T[], now = new Date()) {
  if (!scopes.length) return [];
  const range = { gte: now, lte: new Date(+now + footballWindowMs) };
  const OR = scopes.map(({ leagueId, season }) => ({ leagueId, season }));
  const [matches, calendar] = await Promise.all([
    db.coreMatch.findMany({
      where: { OR, matchDate: range, finished: false, cancelled: false },
      select: { leagueId: true, season: true, status: true, matchDate: true }
    }),
    db.fantasyProviderFixture.findMany({
      where: { provider: "SPORTS_RU", contest: { OR }, kickoffAt: range },
      select: { contest: { select: { leagueId: true, season: true } }, kickoffAt: true, status: true,
        match: { select: { finished: true, cancelled: true, status: true } } }
    })
  ]);
  return orderUpcomingLeagues(scopes, [
    ...matches.flatMap(m => m.leagueId && m.season
      ? [{ leagueId: m.leagueId, season: m.season, status: m.status, kickoff: m.matchDate }] : []),
    ...calendar.map(f => ({ ...f.contest, kickoff: f.kickoffAt, status: f.status, finished: f.match?.finished,
      cancelled: f.match?.cancelled || /^(POSTPONED|CANCELLED|CANCELED)$/i.test(f.match?.status ?? "") }))
  ], now);
}
