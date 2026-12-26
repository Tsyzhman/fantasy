import { historyWindows, type RollingRows } from "@/khl/player-windows";
import { forecastPreview } from "@/khl/forecast-explanation";
import { dailyForecastWindow } from "@/khl/daily-forecast";
/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api */
import type { KhlFantasyPlayer, Prisma } from "@prisma/client";
import type { KhlPlayer, KhlPosition, Observation, KhlForecastExplanation } from "@/khl/contracts";
import { unknown, seasonStatFields, playerStatFields } from "@/khl/contracts";
import { archivedStats, groupHistory, previousSeasonKey, recentOfficialScores, recentPlayedStats } from "./player-history";

export const KHL_READINESS = {
  status: "degraded",
  reasons: ["XG_UNAVAILABLE", "STATS_FEED_UNVERIFIED", "WEEK_BOUNDARY_UNVERIFIED", "SCORING_PROVISIONAL", "HOCKEY_ODDS_DICTIONARY_UNVERIFIED", "PROVIDER_TEAM_IMPORT_UNAVAILABLE"],
  coverage: { xg: null, detailedStats: null, odds: null },
  features: { localDrafts: true, verifiedTransfers: false, forecasts: false }
};
export function playerDto(p: KhlFantasyPlayer, catalogCheckedAt?: Date | null): KhlPlayer {
  const asOf = catalogCheckedAt && catalogCheckedAt > p.observedAt ? catalogCheckedAt : p.observedAt;
  const fact = <T>(value: T | null): Observation<T> => ({ value, quality: value === null ? "UNKNOWN" : "FACT", source: "SPORTS_RU", asOf: asOf.toISOString() });
  return { id: p.id, contestId: p.contestId, playerId: p.playerId, name: p.name, clubId: p.clubId, clubName: p.clubName, position: p.position as KhlPosition,
    price: fact(p.currentPriceUnits), priceRevision: p.priceRevision, priceDelta: p.priceDelta, providerLock: fact(p.providerLock),
    goals: unknown("Нет протокола"), assists: unknown("Нет протокола"), shotsOnGoal: unknown("Нет протокола"), blockedShots: unknown("Нет протокола"), pimMinutes: unknown("Нет протокола"), plusMinus: unknown("Нет протокола"),
    injury: unknown("Нет актуального подтверждения травмы"), attackZoneSeconds: unknown("Нет времени в атаке в протоколах"), toiSeconds: unknown("Нет протокола"), ppToiSeconds: unknown("Нет протокола"), pkToiSeconds: unknown("Нет протокола"),
    officialFp: unknown("История не импортирована"), ep: unknown("Прогноз не готов"), ixg: unknown("В протоколах нет готового индивидуального xG; отдельный источник пока не подключён"), saves: unknown("Нет протокола"), goalsAgainst: unknown("Нет протокола"), fixtures: [] };
}
export function envelope(contest: { id: string; seasonId: string; revision: number; publishedAt: Date | null; catalogCheckedAt?: Date | null }, data: unknown) {
  return { apiVersion: 1, scope: { sport: "ICE_HOCKEY", contestId: contest.id, seasonId: contest.seasonId }, asOf: contest.catalogCheckedAt?.toISOString() ?? contest.publishedAt?.toISOString() ?? null, dataRevision: contest.revision, readiness: KHL_READINESS, sources: ["SPORTS_RU"], data };
}

export const playerScope = {
  id: true, seasonId: true, revision: true, publishedAt: true, catalogCheckedAt: true,
  season: { select: { seasonKey: true, label: true } }
} satisfies Prisma.KhlContestSelect;
type Scope = Prisma.KhlContestGetPayload<{ select: typeof playerScope }>;

/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#protocol-aggregates */
export function readKhlMatches(db: Prisma.TransactionClient, { id: contestId, seasonId }: Scope, now: Date, weekId?: string) {
  return db.khlMatch.findMany({ where: { seasonId: seasonId, startsAt: { gte: now, lt: new Date(now.getTime() + 42 * 86400000) }, ...(weekId ? { weeks: { some: { contestId, weekId: weekId } } } : {}) }, select: {
    id: true, homeId: true, awayId: true, startsAt: true, status: true,
    home: { select: { name: true } }, away: { select: { name: true } },
    weeks: { where: { contestId }, select: { weekId: true } }
  }, orderBy: { startsAt: "asc" }, take: 500 });
}

type HydrationOptions = {
  deferForecast?: boolean;
  initialView?: "players" | "squad";
  alternate?: RollingRows;
  signal?: AbortSignal;
  now?: Date;
  weekId?: string;
  historyWindow?: 5 | 10 | 20;
  contest?: Scope;
  matches?: Awaited<ReturnType<typeof readKhlMatches>>;
};

/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#protocol-aggregates
 * Bounded queries, no process-wide cache. All callers may share a repeatable-read transaction. */
export async function hydratePlayers(db: Prisma.TransactionClient, rows: KhlFantasyPlayer[], options: HydrationOptions = {}): Promise<KhlPlayer[]> {
  options.signal?.throwIfAborted();
  if (!rows.length) return [];
  if (rows.length > 1000 || new Set(rows.map(p => p.contestId)).size !== 1) throw new Error("READ_SCOPE_INVALID");
  const now = options.now ?? new Date();
  const historyWindow = options.historyWindow ?? 10;
  const historyLimit = options.alternate ? 20 : historyWindow;
  const contestId = rows[0].contestId;
  const contest = options.contest ?? await db.khlContest.findUniqueOrThrow({ where: { id: contestId }, select: playerScope });
  if (contest.id !== contestId) throw new Error("READ_SCOPE_INVALID");
  const priorSeason = previousSeasonKey(contest.season.seasonKey);
  const ids = [...new Set(rows.flatMap(p => p.playerId ? [p.playerId] : []))];
  const readDetails = db.khlPlayer.findMany({ where: { id: { in: ids } }, select: {
    id: true,
    historicalSeasons: options.initialView ? false : { where: { seasonKey: priorSeason, availableAt: { lte: now } }, select: { aggregates: true, observedAt: true } },
    availability: { where: { observedAt: { lte: now }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, orderBy: { observedAt: "desc" }, take: 10, select: { field: true, value: true, quality: true, source: true, observedAt: true } },
    xgObservations: { where: { availableAt: { lte: now }, metric: "ixG", strength: "ALL", match: { seasonId: contest.seasonId, status: "FINAL" } }, orderBy: [{ match: { startsAt: "desc" } }, { revision: "desc" }], take: 100, select: { matchId: true, source: true, definitionVersion: true, observedAt: true, value: true } },
    memberships: { where: { seasonId: contest.seasonId }, orderBy: { startsAt: "desc" }, take: 10, select: { teamId: true, startsAt: true, endsAt: true } }
  } });
  // The HTTP path runs in a single repeatable-read transaction. Check for
  // disconnects before queueing all remaining history and forecast reads.
  const detailRows = options.signal ? await readDetails : readDetails;
  options.signal?.throwIfAborted();
  const [details, playedByPlayer, scoreMap, matches, forecast, seasonTotals] = await Promise.all([
    detailRows,
    options.initialView ? undefined : recentPlayedStats(db, { playerIds: ids, seasonId: contest.seasonId, now }, historyLimit),
    recentOfficialScores(db, contestId, rows.map(p => p.id), now, historyLimit),
    options.matches ?? readKhlMatches(db, contest, now, options.weekId),
    db.khlForecastRevision.findFirst({ where: { contestId, dataRevision: contest.revision, status: "PUBLISHED", asOf: dailyForecastWindow(now), horizonEnd: { gt: now } }, orderBy: { asOf: "desc" }, select: {
      modelVersion: true, asOf: true, horizonEnd: true, quality: true,
      players: { where: { playerId: { in: ids } }, take: 40000, select: {
        id: true, playerId: true, matchId: true, components: true, expectedPoints: true, participationProbability: true
      } }
    } }),
    db.khlPlayerMatchStat.groupBy({ by: ["playerId"], where: { playerId: { in: ids }, participationStatus: "PLAYED", availableAt: { lte: now }, match: { seasonId: contest.seasonId, status: "FINAL", startsAt: { lte: now } } },
      _sum: { toiSeconds: true, ppToiSeconds: true, pkToiSeconds: true, attackZoneSeconds: true, goals: true, assists: true, shotsOnGoal: true, blockedShots: true, pimMinutes: true, plusMinus: true, saves: true, goalsAgainst: true },
      _count: { _all: true, toiSeconds: true, ppToiSeconds: true, pkToiSeconds: true, attackZoneSeconds: true, goals: true, assists: true, shotsOnGoal: true, blockedShots: true, pimMinutes: true, plusMinus: true, saves: true, goalsAgainst: true }, _max: { observedAt: true } })
  ]);
  options.signal?.throwIfAborted();
  function addAverages(dto: KhlPlayer, detail: typeof details[number] | undefined, size: 5 | 10 | 20) {
    const official = scoreMap.get(dto.id)?.slice(0, size) ?? [];
    if (official.length && official.every(s => s.points !== null)) dto.officialFp = { value: official.reduce((n, s) => n + s.points!, 0) / official.length, quality: "FACT", source: [...new Set(official.map(s => s.source))].join(","), asOf: official.reduce((a, s) => a > s.observedAt ? a : s.observedAt, official[0].observedAt).toISOString(), reason: `Среднее за ${official.length} последних матчей с официальной оценкой` };
    if (!detail) return;
    const xg = [...new Map([...detail.xgObservations].reverse().map(x => [x.matchId, x])).values()].slice(-size);
    if (xg.length && xg.every(x => x.value !== null) && new Set(xg.map(x => `${x.source}:${x.definitionVersion}`)).size === 1) dto.ixg = { value: xg.reduce((n, x) => n + x.value!, 0) / xg.length, quality: "FACT", source: `${xg[0].source}:${xg[0].definitionVersion}`, asOf: xg[xg.length - 1].observedAt.toISOString(), reason: `Среднее готового ixG за ${xg.length} матчей` };
    if (options.initialView) return;
    const played = playedByPlayer?.get(detail.id)?.slice(0, size) ?? [];
    for (const field of playerStatFields) {
      const known = played.filter(s => s[field] !== null);
      dto[field] = { ...dto[field]!, knownGames: known.length, totalGames: played.length };
      if (known.length) {
        const mean = known.reduce((n, s) => n + s[field]!, 0) / known.length;
        dto[field] = { value: field.endsWith("Seconds") ? Math.round(mean) : mean, quality: "FACT", source: [...new Set(known.flatMap(s => s.sources && typeof s.sources === "object" && !Array.isArray(s.sources) && typeof s.sources[field] === "string" ? [s.sources[field] as string] : []))].join(",") || null, asOf: known.reduce<Date | null>((latest, s) => s.observedAt && (!latest || s.observedAt > latest) ? s.observedAt : latest, null)?.toISOString() ?? null, knownGames: known.length, totalGames: played.length, reason: `Среднее по известным данным: ${known.length} из ${played.length} последних сыгранных матчей` };
      }
    }
  }

  const detailMap = new Map(details.map(p => [p.id, p]));
  const totalMap = new Map(seasonTotals.map(s => [s.playerId, s]));
  const matchesByTeam = new Map<string, typeof matches>();
  const visibleMatches = options.initialView === "players"
    ? matches.filter(match => forecast && match.startsAt < forecast.horizonEnd) : matches;
  for (const match of visibleMatches) {
    for (const teamId of new Set([match.homeId, match.awayId])) {
      const teamMatches = matchesByTeam.get(teamId) ?? [];
      teamMatches.push(match);
      matchesByTeam.set(teamId, teamMatches);
    }
  }
  const forecastsByPlayer = groupHistory(forecast?.players ?? [], p => p.playerId);
  return rows.map(row => {
    const dto = playerDto(row, contest.catalogCheckedAt), detail = row.playerId ? detailMap.get(row.playerId) : undefined;
    addAverages(dto, detail, historyWindow);
    if (options.alternate) for (const size of historyWindows) {
      if (size === historyWindow) continue;
      const windowRow = playerDto(row, contest.catalogCheckedAt);
      addAverages(windowRow, detail, size);
      options.alternate[size].push(windowRow);
    }
    const total = row.playerId ? totalMap.get(row.playerId) : undefined;
    if (total) dto.seasonStats = { games: total._count._all, asOf: total._max.observedAt?.toISOString() ?? null, totals: Object.fromEntries(seasonStatFields.map(f => [f, { value: total._sum[f], knownGames: total._count[f] }])) as NonNullable<KhlPlayer["seasonStats"]>["totals"] };
    dto.forecastHorizonEnd = forecast?.horizonEnd.toISOString() ?? null;
    if (!detail) return dto;
    const archive = archivedStats(detail.historicalSeasons?.[0]);
    if (archive) dto.previousSeasonStats = archive;
    const playerForecasts = forecastsByPlayer.get(detail.id) ?? [];
    const explained = playerForecasts[0]?.components;
    if (explained && typeof explained === "object" && !Array.isArray(explained) && "perGame" in explained) {
      const full = explained as unknown as KhlForecastExplanation;
      dto.forecastExplanation = options.deferForecast ? forecastPreview(full, playerForecasts[0].id) : full;
    }
    const injury = detail.availability.find(a => a.field === "injury");
    if (injury && (typeof injury.value === "string" || injury.value === null)) dto.injury = { value: injury.value as string | null, quality: injury.quality === "FACT" ? "FACT" : injury.quality === "ESTIMATE" ? "ESTIMATE" : "UNKNOWN", source: injury.source, asOf: injury.observedAt.toISOString() };
    const forecastsByMatch = new Map(playerForecasts.map(p => [p.matchId, p]));
    // Multi-club histories use the original chronological scan for transfers.
    const candidates = detail.memberships.length === 1 ? matchesByTeam.get(detail.memberships[0].teamId) ?? [] : visibleMatches;
    dto.fixtures = candidates.flatMap(match => {
      const membership = detail.memberships.find(m => m.startsAt <= match.startsAt && (!m.endsAt || m.endsAt > match.startsAt));
      if (!membership || membership.teamId !== match.homeId && membership.teamId !== match.awayId || !["SCHEDULED", "LIVE", "FINAL", "POSTPONED", "CANCELLED"].includes(match.status)) return [];
      const projection = forecastsByMatch.get(match.id);
      return [{ isHome: membership.teamId === match.homeId, forecast: projection?.components ? (projection.components as unknown as KhlForecastExplanation).match : undefined, id: match.id, weekId: match.weeks[0]?.weekId ?? "", startsAt: match.startsAt.toISOString(), opponent: membership.teamId === match.homeId ? match.away.name : match.home.name, status: match.status as KhlPlayer["fixtures"][number]["status"], expectedPoints: projection?.expectedPoints != null ? { value: projection.expectedPoints, quality: "ESTIMATE" as const, source: forecast!.modelVersion, asOf: forecast!.asOf.toISOString(), reason: "Суточный прогноз на момент расчёта · " + forecast!.quality } : unknown<number>("Прогноз матча не готов"), startProbability: projection?.participationProbability != null ? { value: projection.participationProbability, quality: "ESTIMATE" as const, source: forecast!.modelVersion, asOf: forecast!.asOf.toISOString() } : unknown<number>("Нет подтверждённой вероятности участия") }];
    });
    const fixtureIds = new Set(dto.fixtures.filter(f => f.status === "SCHEDULED" && forecast && new Date(f.startsAt) < forecast.horizonEnd).map(f => f.id));
    const projections = playerForecasts.filter(p => fixtureIds.has(p.matchId));
    if (fixtureIds.size && projections.length === fixtureIds.size && projections.every(p => p.expectedPoints !== null) && dto.fixtures.filter(f => fixtureIds.has(f.id)).every(f => f.expectedPoints?.value != null)) dto.ep = { value: projections.reduce((n, p) => n + p.expectedPoints!, 0), quality: "ESTIMATE", source: forecast!.modelVersion, asOf: forecast!.asOf.toISOString(), reason: `Горизонт: ${fixtureIds.size} матчей; ${forecast!.quality}` };
    return dto;
  });
}

/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api */
export async function readKhlForecastDetail(db: Prisma.TransactionClient, contestId: string, playerId: string, projectionId: string) {
  // A later publication must never silently replace the projection on screen.
  return db.khlPlayerMatchForecast.findFirst({
    where: { id: projectionId, playerId, forecast: { contestId, status: "PUBLISHED" } },
    select: { id: true, playerId: true, components: true }
  });
}

export async function readiness(db: Prisma.TransactionClient, contestId: string) {
  const [contest, contracts, rules, weeks, forecast] = await Promise.all([
    db.khlContest.findUniqueOrThrow({ where: { id: contestId } }), db.khlSourceContract.findMany({ take: 100 }),
    db.khlRuleset.findFirst({ where: { contestId }, orderBy: { fetchedAt: "desc" } }),
    db.khlFantasyWeek.count({ where: { contestId, verified: true } }),
    db.khlForecastRevision.findFirst({ where: { contestId, status: "PUBLISHED", asOf: dailyForecastWindow(new Date()) }, orderBy: { asOf: "desc" } })
  ]);
  const ready = (provider: string) => contracts.some(c => c.provider === provider && c.permissionStatus === "VERIFIED" && c.health === "HEALTHY" && c.verifiedAt && c.lastSuccessAt && Date.now() - c.lastSuccessAt.getTime() < 86400000);
  const reasons = [!contest.catalogComplete && "CATALOG_INCOMPLETE", !contest.calendarComplete && "CALENDAR_INCOMPLETE", !weeks && "WEEK_BOUNDARY_UNVERIFIED", !rules?.verifiedAt && "SCORING_PROVISIONAL", !ready("KHL_XG") && "XG_UNAVAILABLE", !ready("KHL_STATS") && "STATS_FEED_UNVERIFIED", !ready("FONBET_HOCKEY") && "HOCKEY_ODDS_DICTIONARY_UNVERIFIED", !ready("SPORTS_RU_TEAM") && "PROVIDER_TEAM_IMPORT_UNAVAILABLE"].filter((v): v is string => !!v);
  return { status: reasons.length ? "degraded" : "ready", reasons, features: { localDrafts: true, verifiedTransfers: ready("SPORTS_RU_TEAM") && !!weeks, forecasts: !!forecast && forecast.dataRevision === contest.revision && contest.calendarComplete }, coverage: Object.fromEntries(contracts.map(c => [c.provider, c.coverage])) };
}
