/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import {
  fantasySquadRoundPlansFromFilters, fantasySquadTransferBaselineFromFilters,
  savedFantasySquadTransferState, fantasySquadRoundIdsFromFilters, fantasySquadRoundShift,
  rolloverFantasySquadRoundPlans
} from "./squad-persistence";
import {
  loadPricedSportsRoster, loadFantasySquadPlayerPoolLoadPlan, loadFantasySquadPlayerPoolBaseBatch,
  sportsRuSeasonAliases
} from "./squad-price-roster";
import { type PrismaClient } from "@prisma/client";
import { macheteLeagueDisplayName } from "@/lib/leagues/display";
import { squadFoontasyRound, withSquadFoontasyForecasts } from "./squad-foontasy";
import { readSnapshotListPlayers, userCanUseCurrentXiFantasyPlayerPoolSnapshot } from "./squad-snapshot-read";
import { buildFantasyFixtureCalendar } from "./squad-fixture-calendar-builder";
import { parseFantasyFixtureCalendar } from "./squad-fixture-calendar";
import { loadPlannerReadinessByScope, plannerReadinessKey, type PlannerReadiness } from "./planner_readiness";
import { withSportsRuPlannerInputs } from "./verified-planner-inputs";
import {
  defaultFantasyHistorySettings, fantasyHistorySettingsKey, resolveFantasyHistory,
  type FantasyHistorySettings
} from "./squad-history";
import { type SharedLeagueSeasonOption } from "./shared_read_model";
import {
  fantasyProviderPlaceholderPlannerPlayer, fantasyProviderPlaceholdersFromFilters, sportsRuTransferRules,
  normalizeFantasyHorizon, type FantasySquadSelection
} from "./squad_logic";
import {
  type FantasySquadPlannerData, mergeFantasyPlannerPlayerPools, savedFantasySquadPlayersCount,
  fantasyRulesForLeague
} from "./squad-planner-data";
import { loadUpcomingRoundFixtures, buildBookmakerFavorites } from "./squad-fixtures";
import { fantasyContestClient } from "./squad-roster";

export {
  saveFantasySquad, authoritativeFantasyRosterByPlayerId, fantasySquadRoundPlansFromFilters,
  fantasySquadTransferBaselineFromFilters, resolveFantasySquadTransferBaseline, fantasySquadFiltersPayload,
  sportsPublicationId, loadOpeningFreeTransfers, fantasySquadRoundIdsFromFilters,
  fantasySquadRoundShift, rolloverFantasySquadRoundPlans, normalizeFantasySquadName,
  defaultFantasySquadNameForUser, uniqueFantasySquadName, maxFantasySquadNameLength
} from "./squad-persistence";
export {
  loadPricedSportsRoster, loadFantasySquadPlayerPoolLoadPlan, loadFantasySquadPlayerPoolBaseBatch,
  resolveFantasyPlannerOwnership, sportsRuPricePosition, sportsRuSeasonAliases, type FantasySquadPlayerPoolLoadPlan,
  loadSportsRuFantasyPositionsByPlayerId, sportsRuFantasyPositionsByPlayerId
} from "./squad-price-roster";
export { type PlannerRoundFixtures, buildFormulaProjectionIndex, countsAsFullFantasyMatch, friendStartingRows, fantasyPlannerPosition } from "./squad-projection";
export { type PlannerFixture, fixtureStrengthProjection, fixtureStrengthWithBookmaker, fillTeamStrengthStatsFromScore, addPromotedTeamStrengthProfiles, fixtureOddsAreFresh } from "./squad-team-strength";
export {
  type SavedFantasySquad, type SavedFantasySquadOption, type FantasySquadPlannerData,
  loadFantasySquadPlannerData, sportsRuPricedFantasyPlayers, mergeFantasyPlannerPlayerPools,
  savedFantasySquadPlayersCount, fantasyRulesForLeague
} from "./squad-planner-data";
export {
  type FantasyBookmakerFavorite, loadUpcomingRoundFixtures, fantasyProviderRoundKey,
  leftoverFixtureInClosedProviderRound, buildPlannerRoundFixtures, buildBookmakerFavorites,
  projectFixtureFantasyPoints, fixtureDifficultyFromMultipliers, aggregateRoundDifficulty,
  buildTeamStrengthProfilesFromMatches
} from "./squad-fixtures";
export {
  type FantasyFixtureProjection, type FantasyProjectionEngine, friendAlternativeScoringModel,
  resolvedExpectedProjectionConfig, resolvedAlternativeProjectionConfig,
  configuredFantasyProjectionEngine, fixtureFormulaMetrics, componentProjectionFormulaMetrics,
  aggregatePlayerFantasyPointComponents, projectionFormulaFantasyPoints, opponentAdjustedRoundForecast,
  projectionRoundFormulaWithBreakdown, componentProjectionFantasyPoints,
  friendAlternativeProjectionFantasyPoints, bookmakerFixtureMultiplier, calibratedPlayerFixturePoints,
  buildFantasyForecastExplanation
} from "./squad-formulas";
export {
  type SportsRuRosterPriceRow, type FantasyPlannerRosterRow, type SportsRuFantasyPriceRef,
  loadFplRosterPriceContext, loadSportsRuFantasyPriceRefsByScopedPlayer,
  sportsRuFantasyPriceRefsByScopedPlayer, sportsRuFantasyPriceScopeKey,
  sportsRuAuthoritativeRosterOverrides, loadSportsRuAuthoritativeRosterContext,
  applySportsRuRosterOverrides, resolveFantasyPlannerPrice, fantasyTeamShortName,
  fantasyTeamShortNamesByTeamId, compareFantasyPlannerPlayers
} from "./squad-roster";
export { preferredArchivedSeason, fantasyPlannerSharedRowIdentity } from "./squad-player-history";
export {
  loadCachedFantasySquadPlayerPool, type CachedFantasySquadPlayerPoolResult,
  loadCachedFantasySquadPlayerPools, fantasyPlayerPoolPreferenceGroups, fantasyPlayerPoolCacheKey,
  fantasyPlayerFeaturePoolCacheKey, fantasyPlayerPoolCacheMetrics
} from "./squad-pool-cache";
export { buildFplRecentOfficialPoints, buildFplOfficialForecastAdjustments } from "./squad-fpl-forecast";

/**
 * Builds the first Sports.ru planner HTML from compact persisted rows only.
 * Forecast features deliberately stay out of this path: the progressive API
 * adds every lightweight player row first and enriches forecasts afterwards.
 */
export async function loadSportsRuFantasySquadPlannerShellData(
  prisma: PrismaClient,
  userId: string,
  league: SharedLeagueSeasonOption,
  squadId: string | null | undefined,
  options: {
    readiness?: PlannerReadiness;
    historySettings?: FantasyHistorySettings;
    contestId?: string | null;
    // Save checks require current prices, schedule and transfer state, not projections.
    savePlayerIds?: readonly string[];
    onMissingSaveMapping?: () => Promise<FantasySquadPlannerData>;
  }
): Promise<FantasySquadPlannerData> {
  const contest = await fantasyContestClient(prisma).findFirst({
    where: {
      ...(options.contestId ? { id: options.contestId } : {}),
      provider: "SPORTS_RU",
      leagueId: league.leagueId,
      season: { in: sportsRuSeasonAliases(league.season) }
    },
    orderBy: { lastSyncedAt: "desc" }
  });
  if (options.contestId && !contest) {
    throw new Error("Fantasy contest does not exist for the selected provider and league season.");
  }

  const snapshotShell = contest && !options.savePlayerIds
    ? await loadSportsRuFantasySquadSnapshotShellData(prisma, userId, league, squadId, contest, options.historySettings)
    : null;
  if (snapshotShell) return snapshotShell;

  const readinessBase = options.readiness
    ?? (await loadPlannerReadinessByScope(prisma, [league])).get(plannerReadinessKey(league));
  if (!readinessBase) throw new Error(`Planner readiness could not be evaluated for ${league.leagueId}:${league.season}.`);

  const readiness = contest
    ? await withSportsRuPlannerInputs(prisma, readinessBase, { contestId: contest.id, leagueId: league.leagueId, season: league.season })
    : readinessBase;
  const [savedSquads, roundsAndFixtures, history, latestPriceSync, rosterPlayerCount] = await Promise.all([
    contest
      ? prisma.userFantasySquad.findMany({
          where: {
            userId,
            provider: "SPORTS_RU",
            contestId: contest.id,
            leagueId: league.leagueId,
            season: league.season
          },
          include: {
            players: {
              orderBy: { slotIndex: "asc" }
            }
          },
          orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }]
        })
      : Promise.resolve([]),
    loadUpcomingRoundFixtures(
      prisma,
      league,
      "SPORTS_RU",
      contest?.id ?? null,
      contest?.scheduleRevision ?? null
    ),
    resolveFantasyHistory(prisma, league, options.historySettings ?? defaultFantasyHistorySettings),
    contest
      ? prisma.fantasyPlayerPrice.aggregate({
          where: {
            provider: "SPORTS_RU",
            contestId: contest.id,
            leagueId: league.leagueId,
            season: { in: sportsRuSeasonAliases(league.season) }
          },
          _max: { lastSeenAt: true }
        })
      : Promise.resolve({ _max: { lastSeenAt: null } }),
    prisma.teamPlayerSeason.count({
      where: {
        leagueId: league.leagueId,
        season: league.season,
        active: true
      }
    })
  ]);

  const savedSquad = (squadId ? savedSquads.find((squad) => squad.id === squadId) : null) ?? savedSquads[0] ?? null;
  const selectedPlayerIds = [...new Set([
    ...(options.savePlayerIds ?? []),
    ...(options.savePlayerIds ? fantasySquadTransferBaselineFromFilters(savedSquad?.filters) ?? [] : []),
    ...(savedSquad?.players.map((player) => String(player.playerId)) ?? []),
    ...fantasySquadRoundPlansFromFilters(savedSquad?.filters, []).flatMap(plan => plan.selections.map(player => player.playerId))
  ])];
  const [basePlayers, loadPlan] = await Promise.all([
    contest
      ? loadFantasySquadPlayerPoolBaseBatch(prisma, league, contest.id, selectedPlayerIds)
      : Promise.resolve([]),
    contest && !options.savePlayerIds
      ? loadFantasySquadPlayerPoolLoadPlan(prisma, league, contest.id, selectedPlayerIds, [], contest.lastSyncedAt?.toISOString())
      : Promise.resolve({ playerIds: [], priorityPlayerIds: [], priorityPlayers: 0 })
  ]);

  const rules = fantasyRulesForLeague(league, contest, "SPORTS_RU", roundsAndFixtures.rounds);
  const placeholderPlayers = fantasyProviderPlaceholdersFromFilters(savedSquad?.filters, "SPORTS_RU").map((placeholder) =>
    fantasyProviderPlaceholderPlannerPlayer(placeholder, league.displayName, roundsAndFixtures.rounds.length || 5)
  );
  const players = mergeFantasyPlannerPlayerPools(basePlayers, placeholderPlayers);
  const playersById = new Map(players.map((player) => [player.playerId, player]));
  if (options.savePlayerIds && options.onMissingSaveMapping && (!contest || selectedPlayerIds.some(id => {
    const player = playersById.get(id);
    return !player || (!player.isProviderPlaceholder && (player.positionGroup === "UNK" || !player.teamId || !(Number(player.price) > 0)));
  }))) {
    // Older aliases or incomplete mappings still use the authoritative planner.
    return options.onMissingSaveMapping();
  }
  const savedSelections = savedSquad?.players.flatMap((player): FantasySquadSelection[] => {
    const playerId = String(player.playerId);
    const plannerPlayer = playersById.get(playerId);
    if (!plannerPlayer) return [];
    return [{
      playerId,
      isStarter: player.isStarter,
      isLocked: player.isLocked,
      isCaptain: player.isCaptain,
      isViceCaptain: player.isViceCaptain,
      slotIndex: player.slotIndex,
      purchasePrice: plannerPlayer.price ?? player.purchasePrice
    }];
  }) ?? [];
  const storedRoundPlans = fantasySquadRoundPlansFromFilters(savedSquad?.filters, savedSelections, playersById);
  const roundShift = fantasySquadRoundShift(
    fantasySquadRoundIdsFromFilters(savedSquad?.filters),
    roundsAndFixtures.rounds.map((round) => round.id)
  );
  const roundPlans = rolloverFantasySquadRoundPlans({
    plans: storedRoundPlans,
    shift: roundShift,
    fallbackSelections: savedSelections,
    pool: players,
    rules
  });
  const currentSelections = roundPlans[0]?.selections ?? savedSelections;
  const pricedPlayers = loadPlan.playerIds.length;

  return {
    provider: "SPORTS_RU",
    contestId: contest?.id ?? null,
    readiness,
    rules,
    rounds: roundsAndFixtures.rounds,
    bookmakerFavorites: buildBookmakerFavorites(roundsAndFixtures),
    fixtureCalendar: buildFantasyFixtureCalendar(roundsAndFixtures),
    players,
    squads: savedSquads.map((squad) => ({
      id: squad.id,
      name: squad.name,
      playersCount: savedFantasySquadPlayersCount(squad.players.length, squad.filters),
      updatedAt: squad.updatedAt.toISOString()
    })),
    squad: {
      id: savedSquad?.id ?? null,
      name: savedSquad?.name ?? "My squad",
      leagueId: String(league.leagueId),
      season: league.season,
      horizonRounds: normalizeFantasyHorizon(savedSquad?.horizonRounds, rules.horizonOptions),
      selections: currentSelections,
      roundPlans,
      ...savedFantasySquadTransferState(savedSquad?.filters, null)
    },
    priceStatus: {
      sportsRuPrices: pricedPlayers,
      fplPrices: 0,
      estimatedPrices: Math.max(0, rosterPlayerCount - pricedPlayers),
      lastSyncedAt: latestPriceSync._max.lastSeenAt?.toISOString() ?? null
    },
    historySeasonOptions: history.availableSeasons
  };
}

type FantasyPlayerPoolSnapshotShellMetadata = Pick<
  FantasySquadPlannerData,
  "readiness" | "rules" | "rounds" | "bookmakerFavorites" | "fixtureCalendar" | "priceStatus" | "historySeasonOptions" | "dataFreshness"
> & { version: 1 };

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#ffo-current-round */
async function loadSportsRuFantasySquadSnapshotShellData(
  prisma: PrismaClient,
  userId: string,
  league: SharedLeagueSeasonOption,
  squadId: string | null | undefined,
  contest: { id: string; maxPlayersPerTeam: number; rules: unknown; scheduleRevision?: string | null },
  historySettings: FantasyHistorySettings | undefined
): Promise<FantasySquadPlannerData | null> {
  const requestedHistory = historySettings ?? defaultFantasyHistorySettings;
  const defaultHistoryKey = fantasyHistorySettingsKey(defaultFantasyHistorySettings);
  if (!await userCanUseCurrentXiFantasyPlayerPoolSnapshot(prisma, userId, fantasyHistorySettingsKey(requestedHistory))) return null;

  const snapshot = await prisma.fantasyPlayerPoolSnapshot.findFirst({
    where: {
      provider: "SPORTS_RU",
      contestId: contest.id,
      variant: "CURRENT_XI",
      status: "READY",
      historySettingsKey: defaultHistoryKey
    },
    orderBy: [{ calculatedAt: "desc" }, { createdAt: "desc" }, { id: "asc" }],
    select: { id: true, metadata: true }
  });
  const metadata = fantasyPlayerPoolSnapshotShellMetadata(snapshot?.metadata, contest.maxPlayersPerTeam);
  if (!snapshot || !metadata) return null;

  const savedSquads = await prisma.userFantasySquad.findMany({
    where: {
      userId,
      provider: "SPORTS_RU",
      contestId: contest.id,
      leagueId: league.leagueId,
      season: league.season
    },
    include: { players: { orderBy: { slotIndex: "asc" } } },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }]
  });
  const savedSquad = (squadId ? savedSquads.find((squad) => squad.id === squadId) : null) ?? savedSquads[0] ?? null;
  const selectedPlayerIds = [...new Set([
    ...(savedSquad?.players.map((player) => String(player.playerId)) ?? []),
    ...fantasySquadRoundPlansFromFilters(savedSquad?.filters, []).flatMap(plan => plan.selections.map(player => player.playerId))
  ])];
  const snapshotPlayers = await readSnapshotListPlayers(prisma, snapshot.id, selectedPlayerIds);
  const known = new Set(snapshotPlayers.map(p => p.playerId));
  const missing = selectedPlayerIds.filter(id => !known.has(id) && /^\d{1,20}$/.test(id));
  // A new mapping can precede the next forecast. Keep its saved slot, with null projections.
  if (missing.length) {
    const roster = new Set(await loadPricedSportsRoster(prisma, league, contest.id));
    const priced = missing.filter(id => roster.has(id));
    if (priced.length) snapshotPlayers.push(...await loadFantasySquadPlayerPoolBaseBatch(prisma, league, contest.id, priced));
  }
  const placeholderPlayers = fantasyProviderPlaceholdersFromFilters(savedSquad?.filters, "SPORTS_RU").map((placeholder) =>
    fantasyProviderPlaceholderPlannerPlayer(placeholder, league.displayName, metadata.rounds.length || 5)
  );
  const currentSnapshotPlayers = await withSquadFoontasyForecasts(
    prisma,
    snapshotPlayers,
    squadFoontasyRound(league, contest.rules, metadata.rounds[0]?.id)
  );
  const players = mergeFantasyPlannerPlayerPools(currentSnapshotPlayers, placeholderPlayers);
  const playersById = new Map(players.map((player) => [player.playerId, player]));
  const savedSelections = savedSquad?.players.flatMap((player): FantasySquadSelection[] => {
    const playerId = String(player.playerId);
    const plannerPlayer = playersById.get(playerId);
    if (!plannerPlayer) return [];
    return [{
      playerId,
      isStarter: player.isStarter,
      isLocked: player.isLocked,
      isCaptain: player.isCaptain,
      isViceCaptain: player.isViceCaptain,
      slotIndex: player.slotIndex,
      purchasePrice: plannerPlayer.price ?? player.purchasePrice
    }];
  }) ?? [];
  const storedRoundPlans = fantasySquadRoundPlansFromFilters(savedSquad?.filters, savedSelections, playersById);
  const roundShift = fantasySquadRoundShift(
    fantasySquadRoundIdsFromFilters(savedSquad?.filters),
    metadata.rounds.map((round) => round.id)
  );
  const roundPlans = rolloverFantasySquadRoundPlans({
    plans: storedRoundPlans,
    shift: roundShift,
    fallbackSelections: savedSelections,
    pool: players,
    rules: metadata.rules
  });
  const currentSelections = roundPlans[0]?.selections ?? savedSelections;

  return {
    provider: "SPORTS_RU",
    contestId: contest.id,
    readiness: await withSportsRuPlannerInputs(prisma, metadata.readiness,
      { contestId: contest.id, leagueId: league.leagueId, season: league.season }, metadata.readiness.sportsRuInputs ?? null),
    rules: metadata.rules,
    rounds: metadata.rounds,
    // The odds schedule is independent from the daily player projections.
    bookmakerFavorites: await loadUpcomingRoundFixtures(prisma, league, "SPORTS_RU", contest.id, contest.scheduleRevision)
      .then(buildBookmakerFavorites).catch(() => metadata.bookmakerFavorites),
    fixtureCalendar: parseFantasyFixtureCalendar(metadata.fixtureCalendar),
    players,
    squads: savedSquads.map((squad) => ({
      id: squad.id,
      name: squad.name,
      playersCount: savedFantasySquadPlayersCount(squad.players.length, squad.filters),
      updatedAt: squad.updatedAt.toISOString()
    })),
    squad: {
      id: savedSquad?.id ?? null,
      name: savedSquad?.name ?? "My squad",
      leagueId: String(league.leagueId),
      season: league.season,
      horizonRounds: normalizeFantasyHorizon(savedSquad?.horizonRounds, metadata.rules.horizonOptions),
      selections: currentSelections,
      roundPlans,
      ...savedFantasySquadTransferState(savedSquad?.filters, null)
    },
    priceStatus: metadata.priceStatus,
    historySeasonOptions: metadata.historySeasonOptions,
    playerPoolSnapshotId: missing.length ? null : snapshot.id,
    dataFreshness: metadata.dataFreshness
  };
}

/**
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#club-limits
 */
function fantasyPlayerPoolSnapshotShellMetadata(value: unknown, currentClubLimit?: number): FantasyPlayerPoolSnapshotShellMetadata | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const metadata = value as Partial<FantasyPlayerPoolSnapshotShellMetadata>;
  if (metadata.version !== 1 || !metadata.readiness || !metadata.rules || !metadata.priceStatus || !metadata.dataFreshness) return null;
  if (!Array.isArray(metadata.rounds) || !Array.isArray(metadata.bookmakerFavorites) || !Array.isArray(metadata.historySeasonOptions)) {
    return null;
  }
  return {
    ...(metadata as FantasyPlayerPoolSnapshotShellMetadata),
    rules: sportsRuTransferRules({
      ...metadata.rules,
      maxPlayersPerTeam: currentClubLimit ?? metadata.rules.maxPlayersPerTeam
    }, metadata.rounds)
  };
}

export function displayLeagueName(league: SharedLeagueSeasonOption) {
  return macheteLeagueDisplayName({
    id: league.providerLeagueId,
    name: league.name,
    country: league.country,
    providerLeagueId: league.providerLeagueId
  });
}
