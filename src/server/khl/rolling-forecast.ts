/** @spec spec://modules/khl/FEAT-013-khl-projections-and-optimizer#rolling-beta */
import { Prisma, type PrismaClient } from "@prisma/client";
import { contentHash } from "@/khl/repositories/revisions";
import type { KhlPosition } from "@/khl/contracts";
import { archivedStats, forecastHistory, previousSeasonKey } from "./player-history";
import { projectHistory, summarizeHockeyHistory } from "@/khl/history-projection";
import { applyOpponent } from "@/khl/forecast-explanation";
import { opponentAdjustment } from "@/khl/opponent-adjustment";
import { KHL_LINE_VERSION } from "@/providers/fonbet/hockey-line";
import type { HockeyMarket } from "@/providers/fonbet/hockey-markets";

const MODEL = "khl-opponent-explained-beta-v4";
/** @spec spec://modules/khl/FEAT-013-khl-projections-and-optimizer#rolling-beta */
export async function publishRollingForecast(db: PrismaClient, contestId: string, asOf = new Date()) {
  // Keep the input snapshot consistent without locking out catalogue imports.
  const prepared = await db.$transaction(async tx => {
    const contest = await tx.khlContest.findUniqueOrThrow({ where: { id: contestId }, include: { season: true } });
    const horizonEnd = new Date(asOf.getTime() + 7 * 86400000);
    if (!contest.calendarComplete || !contest.calendarFrom || contest.calendarFrom > asOf || !contest.calendarTo || contest.calendarTo < horizonEnd) throw new Error("CALENDAR_NOT_READY");
    const fresh = await tx.khlForecastRevision.findFirst({ where: { contestId, modelVersion: MODEL, dataRevision: contest.revision, status: "PUBLISHED", asOf: { gte: new Date(asOf.getTime() - 60000), lte: asOf } }, orderBy: { asOf: "desc" } });
    if (fresh) return { fresh } as const;
    // Calculation needs membership, the previous season and the next seven
    // days, not the current dashboard, prior forecasts or display aggregates.
    const pool = await tx.khlFantasyPlayer.findMany({
      where: { contestId, active: true },
      select: { playerId: true, position: true }, take: 1001
    });
    if (pool.length > 1000) throw new Error("READ_SCOPE_INVALID");
    const playerIds = pool.flatMap(p => p.playerId ? [p.playerId] : []);
    const details = await tx.khlPlayer.findMany({
      where: { id: { in: playerIds } },
      select: {
        id: true,
        historicalSeasons: {
          where: { seasonKey: previousSeasonKey(contest.season.seasonKey), availableAt: { lte: asOf } },
          select: { aggregates: true, observedAt: true }
        },
        memberships: {
          where: { seasonId: contest.seasonId }, orderBy: { startsAt: "desc" }, take: 10,
          select: { startsAt: true, endsAt: true, teamId: true }
        }
      }
    });
    const detailsById = new Map(details.map(p => [p.id, p]));
    const matches = await tx.khlMatch.findMany({
      where: { seasonId: contest.seasonId, status: "SCHEDULED", startsAt: { gte: asOf, lt: horizonEnd } },
      select: { id: true, startsAt: true, homeId: true, awayId: true },
      orderBy: { startsAt: "asc" }, take: 500
    });
    const eventMaps = await tx.khlOddsEventMap.findMany({ where: { provider: "FONBET", dictionaryVersion: KHL_LINE_VERSION, verifiedAt: { lte: asOf }, match: { seasonId: contest.seasonId, status: "SCHEDULED", startsAt: { gt: asOf, lt: horizonEnd } } }, take: 200 });
    const lineChecks = await tx.khlProviderCheckpoint.findMany({ where: { provider: "FONBET_HOCKEY", jobType: "LINE", scope: { in: eventMaps.map(e => e.id) }, completedAt: { lte: asOf } }, take: 200 });
    const historyMap = await forecastHistory(tx, { playerIds, seasonId: contest.seasonId, now: asOf }, contestId);
    const paired = (stats: NonNullable<ReturnType<typeof historyMap.get>>) => stats.filter(s =>
      s.participationStatus === "PLAYED" && s.goals !== null && s.shotsOnGoal !== null && s.goals >= 0 && s.goals <= s.shotsOnGoal
    );
    const leaguePairs = paired([...historyMap.values()].flat());
    const leagueGoals = leaguePairs.reduce((n, s) => n + s.goals!, 0), leagueShots = leaguePairs.reduce((n, s) => n + s.shotsOnGoal!, 0);
    const inputs = pool.flatMap(p => {
      if (!p.playerId) return [];
      const detail = detailsById.get(p.playerId);
      if (!detail) return [];
      const stats = historyMap.get(p.playerId) ?? [], pairs = paired(stats);
      const current = summarizeHockeyHistory(stats, "current", "SPORTS_RU/KHL");
      const explanation = projectHistory({
        position: p.position as KhlPosition, current, previous: archivedStats(detail.historicalSeasons[0]),
        pairedGoals: pairs.reduce((n, s) => n + s.goals!, 0), pairedShots: pairs.reduce((n, s) => n + s.shotsOnGoal!, 0),
        leagueGoals, leagueShots
      });
      if (!explanation) return [];
      const fixtures = matches.flatMap(match => {
        const membership = detail.memberships.find(m => m.startsAt <= match.startsAt && (!m.endsAt || m.endsAt > match.startsAt));
        if (!membership || (membership.teamId !== match.homeId && membership.teamId !== match.awayId)) return [];
        return [{ id: match.id, startsAt: match.startsAt.toISOString(), isHome: membership.teamId === match.homeId }];
      });
      return [{ playerId: p.playerId, explanation, fixtures: fixtures.map(f => {
        const maps = eventMaps.filter(e => e.matchId === f.id), check = maps.length === 1 ? lineChecks.find(c => c.scope === maps[0].id) : undefined;
        const cursor = check?.cursor as { markets?: HockeyMarket[]; source?: string; snapshotIds?: string[]; startsAt?: string } | undefined;
        const compatible = cursor?.startsAt && Math.abs(Date.parse(cursor.startsAt) - Date.parse(f.startsAt)) <= 15 * 60000 && f.isHome !== undefined;
        const adjustment = opponentAdjustment({ home: f.isHome === true, startsAt: new Date(f.startsAt), asOf, ...(compatible ? { markets: cursor?.markets, source: cursor?.source, snapshotIds: cursor?.snapshotIds, observedAt: check?.completedAt } : {}) });
        return { id: f.id, match: applyOpponent(explanation, adjustment) };
      }) }];
    });
    if (!inputs.some(p => p.fixtures.length)) throw new Error("HISTORY_NOT_READY");
    const inputHash = contentHash({ inputs, dataRevision: contest.revision, asOf: asOf.toISOString() });
    return { contest, horizonEnd, inputHash, inputs } as const;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60000 });
  if (prepared.fresh) return prepared.fresh;
  const { contest, horizonEnd, inputHash, inputs } = prepared;
  return db.$transaction(async tx => {
    // Claim exactly the version we read. A concurrent import invalidates all derived values.
    const claimed = await tx.khlContest.updateMany({
      where: { id: contestId, revision: contest.revision },
      data: { revision: { increment: 1 } }
    });
    if (claimed.count !== 1) throw new Error("FORECAST_INPUTS_CHANGED");
    const forecast = await tx.khlForecastRevision.create({ data: { contestId, dataRevision: contest.revision + 1, modelVersion: MODEL, rulesVersion: "provider-official-fp", inputHash, asOf, horizonEnd, status: "PUBLISHED", quality: "BETA_BASELINE", diagnostics: { horizon: "NEXT_7_DAYS", xgReady: false, fittedModel: false, participation: "Empirical appearances with previous-season prior; not probability of starting", historicalPlayers: inputs.filter(p => p.explanation.previousGames > 0).length, warnings: ["BETA_UNCALIBRATED", "XG_UNAVAILABLE"] } } });
    await tx.khlPlayerMatchForecast.createMany({ data: inputs.flatMap(p => p.fixtures.map(f => ({ forecastId: forecast.id, playerId: p.playerId, matchId: f.id, expectedPoints: f.match.perGame * p.explanation.appearanceRate, participationProbability: null, components: { ...p.explanation, match: f.match } as unknown as Prisma.InputJsonValue, uncertainty: null }))) });
    // Restrict FK: remove owned projections before the bounded revision audit window.
    const expired = { contestId, modelVersion: { in: [MODEL, "khl-history-protocols-beta-v3", "khl-history-components-beta-v2", "khl-fp10-participation-beta-v1"] }, asOf: { lt: new Date(asOf.getTime() - 7 * 86400000) } };
    await tx.khlPlayerMatchForecast.deleteMany({ where: { forecast: expired } });
    await tx.khlForecastRevision.deleteMany({ where: expired });
    const excess = await tx.khlForecastRevision.findMany({ where: { contestId, modelVersion: MODEL }, orderBy: { asOf: 'desc' }, skip: 96, select: { id: true } });
    if (excess.length) {
      await tx.khlPlayerMatchForecast.deleteMany({ where: { forecastId: { in: excess.map(f => f.id) } } });
      await tx.khlForecastRevision.deleteMany({ where: { id: { in: excess.map(f => f.id) } } });
    }
    return forecast;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 60000 });
}
