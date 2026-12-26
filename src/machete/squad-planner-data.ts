/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import {
  fantasySquadRoundPlansFromFilters, savedFantasySquadTransferState, loadOpeningFreeTransfers,
  fantasySquadRoundIdsFromFilters, fantasySquadRoundShift, rolloverFantasySquadRoundPlans
} from "./squad-persistence";
import {
  sportsRuFantasyPositionsByPlayerId, resolveFantasyPlannerOwnership, sportsRuPricePosition,
  sportsRuSeasonAliases
} from "./squad-price-roster";
import { type PlannerFixture } from "./squad-team-strength";
import { loadSquadXi } from "./squad-xi-read";
import { matchesSquadXi, type SquadXi } from "./squad-xi";
import {
  buildFixtureComponentInputs, buildFormulaProjectionIndex, fixtureTeamProjectionKey,
  fixturePlayerProjectionKey, fantasyPlannerPosition, modelForecastPointsByRound
} from "./squad-projection";
import { type PrismaClient } from "@prisma/client";
import { loadRotationRisks } from "@/server/rotation-risk";
import { normalizeSportsRuPlayerName } from "@/lib/providers/sports-ru-fantasy";
import { FPL_PROVIDER, FPL_SEASON } from "@/lib/providers/fpl";
import { fpl202627Rules } from "@/lib/providers/fpl-rules";
import { aggregateFplForecastResults, fplForecastPointsFromProjection, type FplForecastAdjustments } from "@/lib/providers/fpl-scoring";
import { playerPhotoPublicUrl } from "./player-photo-cache";
import { loadSquadFoontasyForecasts, squadFoontasyRound } from "./squad-foontasy";
import { type PlayerFixtureProjection } from "./deterministic_fantasy_projection";
import { buildFantasyFixtureCalendar } from "./squad-fixture-calendar-builder";
import { type FantasyFixtureCalendar } from "./squad-fixture-calendar";
import { FANTASY_MODEL_VERSION } from "./foontasy_style_model";
import { researchForecastableRounds, scoreSquadResearchRound } from "./squad-research-projection";
import { prepareSquadFivePlus, scoreSquadFivePlusRound } from "./squad-research-five-plus";
import { squadPointCalibration, squadPointHistory } from "./squad-point-calibration";
import { loadPlannerReadinessByScope, plannerReadinessKey, type PlannerReadiness } from "./planner_readiness";
import { withFplPlannerInputs, withSportsRuPlannerInputs } from "./verified-planner-inputs";
import { defaultFantasyHistorySettings, resolveFantasyHistory, type FantasyHistorySettings } from "./squad-history";
import { type SharedLeagueSeasonOption } from "./shared_read_model";
import {
  defaultFantasySquadRules, fantasyProviderPlaceholderPlannerPlayer,
  fantasyProviderPlaceholdersFromFilters, isFantasySquadPlayerId, sportsRuTransferRules,
  normalizeFantasyHorizon, normalizeFantasyPosition, roundFantasyValue, roundForecastPoints,
  type FantasyPlannerPlayer, type FantasyPositionGroup, type FantasyRoundProjection,
  type FantasySquadRules, type FantasySquadSelection, type FantasySquadRoundPlan
} from "./squad_logic";
import { sportsRuMaxPlayersPerTeamForLeague } from "./sports_ru_team_limits";
import {
  type FantasyBookmakerFavorite, loadUpcomingRoundFixtures, buildBookmakerFavorites,
  projectFixtureFantasyPoints, aggregateRoundDifficulty
} from "./squad-fixtures";
import {
  type FantasyProjectionEngine, configuredFantasyProjectionEngine, emptyComponentProjectionIndex,
  nearestPlannerFixture, aggregatePlayerFantasyPointComponents, projectionFormulaFantasyPoints,
  opponentAdjustedRoundForecast, projectionRoundFormulaWithBreakdown, calibratedPlayerFixturePoints,
  buildFantasyForecastExplanation
} from "./squad-formulas";
import {
  fantasyContestClient, loadFplRosterPriceContext, hasCompletedCoreLeagueMatch,
  loadBaltikaPlayerMetricsByName, loadSportsRuAuthoritativeRosterContext, applySportsRuRosterOverrides,
  priceLookup, resolveFantasyPlannerPrice, compareFantasyPlannerPlayers, playerTeamKey
} from "./squad-roster";
import { loadProjectedPlayerRows } from "./squad-player-history";
import { buildFplRecentOfficialPoints, buildFplOfficialForecastAdjustments, numericHistoricalStats } from "./squad-fpl-forecast";

export type SavedFantasySquad = {
  strategy?: import("./squad_logic").FantasySquadStrategy;
  id: string | null;
  name: string;
  leagueId: string;
  season: string;
  horizonRounds: number;
  selections: FantasySquadSelection[];
  roundPlans: FantasySquadRoundPlan[];
  sportsPublicationId?: string | null;
  sportsPreviousRoundIds?: string[];
  sportsPublicationTour?: string;
  transferBaselinePlayerIds?: string[] | null;
  openingFreeTransfers?: number | null;
};

export type SavedFantasySquadOption = {
  id: string;
  name: string;
  playersCount: number;
  updatedAt: string;
};

export type FantasySquadPlannerData = {
  provider: string;
  contestId: string | null;
  readiness: PlannerReadiness;
  rules: FantasySquadRules;
  rounds: FantasyRoundProjection[];
  bookmakerFavorites: FantasyBookmakerFavorite[];
  fixtureCalendar?: FantasyFixtureCalendar | null;
  players: FantasyPlannerPlayer[];
  squad: SavedFantasySquad;
  squads: SavedFantasySquadOption[];
  priceStatus: {
    sportsRuPrices: number;
    fplPrices: number;
    estimatedPrices: number;
    lastSyncedAt: string | null;
  };
  historySeasonOptions: string[];
  playerPoolSnapshotId?: string | null;
  dataFreshness?: {
    fotmobStatsAt: string | null;
    bookmakerOddsAt: string | null;
    startingXiOldest?: { teamName: string; at: string | null } | null;
    startingXiNewest?: { teamName: string; at: string | null } | null;
  };
};

/**
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#ffo-current-round
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#research-forecasts
 * @spec spec://modules/machete/FEAT-004-rotation-risk#contracts
 */
export async function loadFantasySquadPlannerData(
  prisma: PrismaClient,
  userId: string,
  league: SharedLeagueSeasonOption,
  squadId?: string | null,
  options?: {
    playerIds?: bigint[];
    projectionXi?: SquadXi;
    readiness?: PlannerReadiness;
    historySettings?: FantasyHistorySettings;
    deferFormulaProjections?: boolean;
    skipSavedSquads?: boolean;
    provider?: string;
    contestId?: string | null;
  }
): Promise<FantasySquadPlannerData> {
  const {
    isFpl, priceMaps, rosterPlayerCount, priceRows, savedSquad, provider, roundsAndFixtures,
    rules, scopedContest, readiness, savedSquads, history, playerInputs
  } = await readPlannerInputs(prisma, userId, league, squadId, options);
  const rosterPlayers = calculateRosterPlayers(playerInputs);

  const basePlayers = isFpl
    ? rosterPlayers.filter((player) => player.priceSource === FPL_PROVIDER)
    : sportsRuPricedFantasyPlayers(rosterPlayers);
  const sportsRuPrices = !isFpl && options?.playerIds !== undefined
    ? new Set(priceMaps.map((row) => row.internalEntityId).filter((playerId): playerId is string => Boolean(playerId))).size
    : !isFpl ? basePlayers.filter((player) => player.priceSource === "SPORTS_RU").length : 0;
  const fplPrices = isFpl
    ? basePlayers.filter((player) => player.priceSource === FPL_PROVIDER).length
    : 0;
  const estimatedPrices = Math.max(0, rosterPlayerCount - sportsRuPrices - fplPrices);
  const latestPriceSync = priceRows.reduce<Date | null>((latest, row) => {
    if (!latest || row.lastSeenAt > latest) return row.lastSeenAt;
    return latest;
  }, null);
  const placeholderPlayers = fantasyProviderPlaceholdersFromFilters(savedSquad?.filters, provider).map((placeholder) =>
    fantasyProviderPlaceholderPlannerPlayer(placeholder, league.displayName, roundsAndFixtures.rounds.length || 5)
  );
  const riskObservedAt = new Date();
  const rotationRisks = options?.deferFormulaProjections ? new Map() : await loadRotationRisks(prisma, basePlayers.map((player) => ({
    playerId: player.playerId,
    kickoffAt: nearestPlannerFixture(roundsAndFixtures.rounds.flatMap((round) => roundsAndFixtures.fixturesByTeamRound.get(round.id)?.get(player.teamId ?? "") ?? [])
      .filter((fixture) => fixture.kickoffAt && +fixture.kickoffAt > +riskObservedAt))?.kickoffAt ?? null
  })), riskObservedAt);
  const players = mergeFantasyPlannerPlayerPools(basePlayers.map((player) => ({ ...player, rotationRisk: rotationRisks.get(player.playerId) ?? null })), placeholderPlayers);
  const playersById = new Map(players.map((player) => [player.playerId, player]));
  const horizonRounds = normalizeFantasyHorizon(savedSquad?.horizonRounds, rules.horizonOptions);
  const savedSelections =
    savedSquad?.players.flatMap((player): FantasySquadSelection[] => {
      const playerId = String(player.playerId);
      if (!playersById.has(playerId)) return [];
      return [{
        playerId,
        isStarter: player.isStarter,
        isLocked: player.isLocked,
        isCaptain: player.isCaptain,
        isViceCaptain: player.isViceCaptain,
        slotIndex: player.slotIndex,
        purchasePrice: playersById.get(playerId)?.price ?? player.purchasePrice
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
  const openingFreeTransfers = await loadOpeningFreeTransfers(prisma, {
    userId,
    provider,
    contestId: scopedContest?.id ?? null
  });

  return {
    provider,
    contestId: scopedContest?.id ?? null,
    readiness,
    rules,
    rounds: roundsAndFixtures.rounds,
    bookmakerFavorites: buildBookmakerFavorites(roundsAndFixtures),
    fixtureCalendar: buildFantasyFixtureCalendar(roundsAndFixtures),
    players: players.sort(compareFantasyPlannerPlayers),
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
      horizonRounds,
      selections: currentSelections,
      roundPlans,
      ...savedFantasySquadTransferState(savedSquad?.filters, openingFreeTransfers)
    },
    priceStatus: {
      sportsRuPrices,
      fplPrices,
      estimatedPrices,
      lastSyncedAt: latestPriceSync?.toISOString() ?? null
    },
    historySeasonOptions: history.availableSeasons
  };
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
async function readPlannerInputs(...args: Parameters<typeof loadFantasySquadPlannerData>) {
  const [prisma, userId, league, squadId, options] = args;
  const provider = options?.provider ?? "SPORTS_RU";
  const isFpl = provider === FPL_PROVIDER;
  const roundComponentPoints = isFpl ? roundFantasyValue : roundForecastPoints;
  const preferredProjectionEngine = configuredFantasyProjectionEngine();
  if (isFpl && (league.leagueId !== 47n || league.season !== FPL_SEASON)) {
    throw new Error(`FPL is available only for CoreLeague 47 season ${FPL_SEASON}.`);
  }
  const readinessBase = options?.readiness ?? (await loadPlannerReadinessByScope(prisma, [league])).get(plannerReadinessKey(league));
  if (!readinessBase) throw new Error(`Planner readiness could not be evaluated for ${league.leagueId}:${league.season}.`);
  const history = await resolveFantasyHistory(prisma, league, options?.historySettings ?? defaultFantasyHistorySettings);
  const starterStatusKnown = !isFpl || await hasCompletedCoreLeagueMatch(prisma, league);
  const sportsRuSeasons = sportsRuSeasonAliases(league.season);
  const contest = await fantasyContestClient(prisma).findFirst({
    where: {
      provider,
      leagueId: league.leagueId,
      season: isFpl ? FPL_SEASON : { in: sportsRuSeasons }
    },
    orderBy: { lastSyncedAt: "desc" }
  });
  const scopedContest = options?.contestId
    ? await fantasyContestClient(prisma).findFirst({
        where: {
          id: options.contestId,
          provider,
          leagueId: league.leagueId,
          season: isFpl ? FPL_SEASON : { in: sportsRuSeasons }
        }
      })
    : contest;
  if (options?.contestId && !scopedContest) throw new Error("Fantasy contest does not exist for the selected provider and league season.");
  const confirmProviderInputs = isFpl ? withFplPlannerInputs : withSportsRuPlannerInputs;
  const readiness = scopedContest && (isFpl || provider === "SPORTS_RU")
    ? await confirmProviderInputs(prisma, readinessBase, { contestId: scopedContest.id, leagueId: league.leagueId, season: league.season })
    : readinessBase;
  const { priceRows, priceMaps, rosterOverrides } = isFpl
    ? await loadFplRosterPriceContext(prisma, league, scopedContest?.id ?? null, options?.playerIds)
    : await loadSportsRuAuthoritativeRosterContext(prisma, league, options?.playerIds, scopedContest?.id ?? null);
  const schedule = loadUpcomingRoundFixtures(
    prisma, league, provider, scopedContest?.id ?? null, scopedContest?.scheduleRevision ?? null
  );
  const [savedSquads, fotmobRosterRows, playerRows, roundsAndFixtures, foontasyRows, modelForecastRows, baltikaMetricsByName, fplOfficialScoreRows, xi] = await Promise.all([
    options?.skipSavedSquads
      ? Promise.resolve([])
      : prisma.userFantasySquad.findMany({
          where: {
            userId,
            provider,
            contestId: scopedContest?.id ?? "__missing_fantasy_contest__",
            leagueId: league.leagueId,
            season: league.season
          },
          include: {
            players: {
              orderBy: { slotIndex: "asc" }
            }
          },
          orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }]
        }),
    prisma.teamPlayerSeason.findMany({
      where: {
        leagueId: league.leagueId,
        season: league.season,
        active: true,
        ...(options?.playerIds !== undefined ? { playerId: { in: options.playerIds } } : {})
      },
      include: {
        player: true,
        team: true
      },
      orderBy: [{ team: { name: "asc" } }, { player: { name: "asc" } }]
    }),
    loadProjectedPlayerRows(
      prisma,
      userId,
      league,
      history,
      options?.playerIds,
      options?.deferFormulaProjections,
      rosterOverrides,
      !isFpl || !starterStatusKnown,
      !isFpl && preferredProjectionEngine === "COMPONENT_XFP_V1"
    ),
    schedule,
    isFpl
      ? Promise.resolve([])
      : schedule.then(({ rounds }) =>
          loadSquadFoontasyForecasts(
            prisma,
            squadFoontasyRound(league, scopedContest?.rules, rounds[0]?.id),
            options?.playerIds
          )
        ),
    isFpl
      ? Promise.resolve([])
      : prisma.fantasyModelForecast?.findMany({
          where: {
            leagueId: league.leagueId, season: league.season, modelVersion: FANTASY_MODEL_VERSION, horizon: { in: [3, 5] },
            ...(options?.playerIds !== undefined ? { playerId: { in: options.playerIds } } : {})
          },
          select: { playerId: true, horizon: true, points: true, status: true, calculatedAt: true, breakdown: true }
        }) ?? Promise.resolve([]),
    loadBaltikaPlayerMetricsByName(prisma, sportsRuSeasons),
    isFpl && scopedContest
      ? prisma.fantasyProviderPlayerMatchScore.findMany({
          where: {
            contestId: scopedContest.id,
            provider: FPL_PROVIDER,
            status: "OFFICIAL",
            ...(options?.playerIds !== undefined ? { playerId: { in: options.playerIds } } : { playerId: { not: null } })
          },
          orderBy: [{ gameweek: "desc" }, { fetchedAt: "desc" }],
          select: { playerId: true, gameweek: true, points: true, breakdown: true, status: true }
        })
      : Promise.resolve([]),
    options?.deferFormulaProjections || typeof prisma.$queryRaw !== "function"
      ? undefined
      : options?.projectionXi ?? loadSquadXi(prisma, league)
  ]);
  const rosterRows = applySportsRuRosterOverrides(
    fotmobRosterRows.map((row) => ({
      leagueId: row.leagueId,
      season: row.season,
      teamId: row.teamId,
      playerId: row.playerId,
      position: row.position,
      age: row.age,
      nationality: row.nationality,
      photoUrl: row.photoUrl,
        isStarter: isFpl && !starterStatusKnown ? undefined : row.isStarter === true,
      player: { name: row.player.name },
      team: { name: row.team.name }
    })),
    rosterOverrides
  );
  const rosterPlayerCount = rosterRows.length;
  const savedSquad = (squadId ? savedSquads.find((squad) => squad.id === squadId) : null) ?? savedSquads[0] ?? null;
  const rules = fantasyRulesForLeague(league, scopedContest ?? null, provider, roundsAndFixtures.rounds);
  const prices = priceLookup(priceRows, priceMaps);
  const foontasyByPlayerId = new Map(foontasyRows.map((row) => [String(row.playerId), row]));
  const modelForecastByPlayerHorizon = new Map(modelForecastRows.map((row) => [`${row.playerId}:${row.horizon}`, row] as const));
  const officialFplPointsByPlayerId = isFpl ? buildFplRecentOfficialPoints(fplOfficialScoreRows) : new Map<string, number[]>();
  const fplPositionsByPlayerId = new Map<string, Exclude<FantasyPositionGroup, "UNK">>(isFpl
    ? [...prices.byPlayerId.entries()].flatMap(([playerId, row]) => {
        const position = normalizeFantasyPosition(row.position);
        return position === "UNK" ? [] : [[playerId, position] as const];
      })
    : []);
  const officialFplForecastAdjustmentsByPlayerId = isFpl
    ? buildFplOfficialForecastAdjustments(fplOfficialScoreRows, fplPositionsByPlayerId)
    : new Map<string, FplForecastAdjustments>();
  const providerPositionsByPlayerId = isFpl
    ? new Map([...fplPositionsByPlayerId].map(([playerId, position]) => [playerId, position]))
    : sportsRuFantasyPositionsByPlayerId(priceRows, priceMaps);
  const projectionRows = isFpl && !starterStatusKnown
    ? {
        ...playerRows,
        rows: playerRows.rows.map((row) => ({ ...row, isStarter: false })),
        friendRows: playerRows.friendRows.map((row) => ({ ...row, isStarter: false }))
      }
    : playerRows;
  const effectivePlayerRows = projectionRows;
  // @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes
  // Use one dated XI for both formulas, independently of the visible history filters.
  const lineup = xi ? { xi, now: Date.now() } : undefined;
  const projectedByPlayerTeam = new Map(effectivePlayerRows.rows.map((row) => [playerTeamKey(row.playerId, row.teamId), row]));
  const opponentAdjustments = new Map(effectivePlayerRows.friendRows.flatMap((row) =>
    row.opponentAttackAdjustment ? [[playerTeamKey(row.playerId, row.teamId), row.opponentAttackAdjustment] as const] : []
  ));
  const componentProjections = options?.deferFormulaProjections
    ? emptyComponentProjectionIndex()
    : buildFormulaProjectionIndex(
        effectivePlayerRows.friendRows,
        roundsAndFixtures,
        providerPositionsByPlayerId,
        effectivePlayerRows.expectedProjectionConfig,
        false,
        isFpl ? "FPL" : "GENERIC",
        lineup
      );
  const friendAlternativeProjections = options?.deferFormulaProjections
    ? emptyComponentProjectionIndex()
    : buildFormulaProjectionIndex(
        effectivePlayerRows.friendRows,
        roundsAndFixtures,
        providerPositionsByPlayerId,
        effectivePlayerRows.alternativeProjectionConfig,
        // Sports still projects the entire roster. Only Alt availability is masked on read.
        isFpl,
        isFpl ? "FPL" : "GENERIC",
        lineup
      );
  const researchAsOf = new Date();
  const researchRounds = provider === "SPORTS_RU" && !options?.deferFormulaProjections
    ? researchForecastableRounds(roundsAndFixtures, researchAsOf)
    : [];
  const hasResearchRounds = researchRounds.some(Boolean);
  const fivePlusFeatures = hasResearchRounds && typeof prisma.$queryRaw === "function"
    ? await prepareSquadFivePlus(prisma, roundsAndFixtures, researchRounds, researchAsOf,
        options?.playerIds ? new Set(rosterRows.map(({ teamId }) => String(teamId))) : undefined)
    : null;
  return {
    isFpl, priceMaps, rosterPlayerCount, priceRows, savedSquad, provider, roundsAndFixtures,
    rules, scopedContest, readiness, savedSquads, history,
    playerInputs: {
      rosterRows, projectedByPlayerTeam, roundsAndFixtures, prices, providerPositionsByPlayerId,
      provider, options, playerRows, isFpl, foontasyByPlayerId, modelForecastByPlayerHorizon,
      componentProjections, effectivePlayerRows, officialFplForecastAdjustmentsByPlayerId,
      preferredProjectionEngine, friendAlternativeProjections, baltikaMetricsByName,
      officialFplPointsByPlayerId, hasResearchRounds, researchRounds, fivePlusFeatures,
      roundComponentPoints, opponentAdjustments, league, starterStatusKnown, lineup
    }
  };
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#projection-precision */
function calculateRosterPlayers(
  inputs: Awaited<ReturnType<typeof readPlannerInputs>>["playerInputs"]
): FantasyPlannerPlayer[] {
  const {
    rosterRows, projectedByPlayerTeam, roundsAndFixtures, prices, providerPositionsByPlayerId,
    provider, options, playerRows, isFpl, foontasyByPlayerId, modelForecastByPlayerHorizon,
    componentProjections, effectivePlayerRows, officialFplForecastAdjustmentsByPlayerId,
    preferredProjectionEngine, friendAlternativeProjections, baltikaMetricsByName,
    officialFplPointsByPlayerId, hasResearchRounds, researchRounds, fivePlusFeatures,
    roundComponentPoints, opponentAdjustments, league, starterStatusKnown, lineup
  } = inputs;
  return rosterRows.flatMap((row) => {
    const playerId = String(row.playerId);
    const teamId = String(row.teamId);
    const projected = projectedByPlayerTeam.get(playerTeamKey(row.playerId, row.teamId));
    const teamFixturesByRound = roundsAndFixtures.rounds.map((round) =>
      roundsAndFixtures.fixturesByTeamRound.get(round.id)?.get(teamId) ?? []
    );
    const nextRoundFixtures = teamFixturesByRound[0] ?? [];
    const fixturesForTeam = teamFixturesByRound.flat();
    const nextFixture = nearestPlannerFixture(lineup
      ? fixturesForTeam.filter(f => f.kickoffAt && +f.kickoffAt > lineup.now)
      : fixturesForTeam) ?? nearestPlannerFixture(fixturesForTeam);
    const teamXi = lineup?.xi.teams[teamId];
    const forecastStarter = lineup
      ? matchesSquadXi(teamXi, nextFixture?.kickoffAt?.getTime() ?? NaN, lineup.now) && teamXi.roster[playerId] === true
      : isFpl && row.isStarter === true;
    const priceRow = prices.byPlayerId.get(playerId);
    const providerPosition = providerPositionsByPlayerId.get(playerId) ?? (priceRow ? sportsRuPricePosition(priceRow) : null);
    const position = fantasyPlannerPosition(providerPosition, row.position, projected?.position ?? null);
    const positionGroup = normalizeFantasyPosition(position);
    // @spec spec://modules/machete/FEAT-001-global-ranking-strategy#research-forecasts
    const pointHistory = provider === "SPORTS_RU" && !options?.deferFormulaProjections
      ? squadPointHistory(positionGroup, false, projected?.rawMetrics, projected?.recentFp)
      : null;
    const foCalibration = playerRows.standardExpected ? squadPointCalibration("fo", pointHistory) : undefined;
    const altCalibration = playerRows.standardAlt ? squadPointCalibration("alt", pointHistory) : undefined;
    const legacyFixturePointsById = new Map<string, number | null>();
    const legacyFixturePoints = (fixture: PlannerFixture) => {
      if (legacyFixturePointsById.has(fixture.id)) return legacyFixturePointsById.get(fixture.id) ?? null;
      if (!projected) return null;
      const fixturePoints = calibratedPlayerFixturePoints(
        projected,
        fixture,
        playerRows.calibration?.model ?? null,
        playerRows.scoringModel
      ) ?? 0;
      const result = playerRows.calibration
        ? fixturePoints
        : projectFixtureFantasyPoints(fixturePoints, positionGroup, fixture);
      legacyFixturePointsById.set(fixture.id, result);
      return result;
    };
    const legacyNextPoints = !isFpl && projected
      ? roundsAndFixtures.rounds.length > 0
        ? nextRoundFixtures.reduce((total, fixture) => total + (legacyFixturePoints(fixture) ?? 0), 0)
        : calibratedPlayerFixturePoints(projected, nextFixture, playerRows.calibration?.model ?? null, playerRows.scoringModel)
      : null;
    const legacyPredictedFp = legacyNextPoints === null ? null : roundForecastPoints(legacyNextPoints);
    const foontasy = foontasyByPlayerId.get(String(row.playerId)) ?? null;
    const modelT3 = modelForecastByPlayerHorizon.get(`${row.playerId}:3`) ?? null;
    const modelT5 = modelForecastByPlayerHorizon.get(`${row.playerId}:5`) ?? null;
    const nextFixturePlayerKey = fixturePlayerProjectionKey(nextFixture?.id ?? "", playerId);
    const nextComponentProjection = nextFixture
      ? componentProjections.byFixturePlayer.get(nextFixturePlayerKey) ?? null
      : null;
    const nextComponentRoundFormula = !isFpl
      ? projectionRoundFormulaWithBreakdown(
          nextRoundFixtures,
          playerId,
          componentProjections,
          effectivePlayerRows.expectedProjectionConfig,
          foCalibration
        )
      : null;
    const nextComponentRoundProjections = nextRoundFixtures.map((fixture) =>
      componentProjections.byFixturePlayer.get(fixturePlayerProjectionKey(fixture.id, playerId)) ?? null
    );
    const completeNextComponentRound = nextComponentRoundProjections.every(
      (projection): projection is PlayerFixtureProjection => projection !== null
    );
    const nextComponentRoundComponents = completeNextComponentRound
      ? aggregatePlayerFantasyPointComponents(nextComponentRoundProjections.map((projection) => projection.components))
      : null;
    const nextFplForecast = isFpl && completeNextComponentRound && nextComponentRoundProjections.length > 0
      ? aggregateFplForecastResults(nextComponentRoundProjections.map((projection) =>
          fplForecastPointsFromProjection(projection, officialFplForecastAdjustmentsByPlayerId.get(playerId))
        ))
      : null;
    const componentPredictedFp = isFpl
      ? roundsAndFixtures.rounds.length > 0 && nextRoundFixtures.length === 0
        ? 0
        : nextFplForecast ? roundFantasyValue(nextFplForecast.points) : null
      : roundsAndFixtures.rounds.length > 0 && nextRoundFixtures.length === 0
        ? 0
        : nextComponentRoundFormula?.total ?? null;
    const projectionEngine: FantasyProjectionEngine =
      isFpl || (preferredProjectionEngine === "COMPONENT_XFP_V1" && componentPredictedFp !== null)
        ? "COMPONENT_XFP_V1"
        : "LEGACY_RIDGE19_V1";
    const predictedFp = isFpl
      ? componentPredictedFp
      : projectionEngine === "COMPONENT_XFP_V1" ? componentPredictedFp : legacyPredictedFp;
    const nextFriendProjection = nextFixture
      ? friendAlternativeProjections.byFixturePlayer.get(nextFixturePlayerKey) ?? null
      : null;
    const nextFriendRoundFormula = !isFpl
      ? projectionRoundFormulaWithBreakdown(
          nextRoundFixtures,
          playerId,
          friendAlternativeProjections,
          playerRows.alternativeProjectionConfig,
          altCalibration
        )
      : null;
    const nextFriendRoundProjections = nextRoundFixtures.map((fixture) =>
      friendAlternativeProjections.byFixturePlayer.get(fixturePlayerProjectionKey(fixture.id, playerId)) ?? null
    );
    const completeNextFriendRound = nextFriendRoundProjections.every(
      (projection): projection is PlayerFixtureProjection => projection !== null
    );
    const nextFriendRoundComponents = completeNextFriendRound
      ? aggregatePlayerFantasyPointComponents(nextFriendRoundProjections.map((projection) => projection.components))
      : null;
    const nextFplAlternativeForecast = isFpl && completeNextFriendRound && nextFriendRoundProjections.length > 0
      ? aggregateFplForecastResults(nextFriendRoundProjections.map((projection) =>
          fplForecastPointsFromProjection(projection, officialFplForecastAdjustmentsByPlayerId.get(playerId))
        ))
      : null;
    const alternativePredictedFp = isFpl
      ? roundsAndFixtures.rounds.length > 0 && nextRoundFixtures.length === 0
        ? 0
        : nextFplAlternativeForecast ? roundFantasyValue(nextFplAlternativeForecast.points) : null
      : roundsAndFixtures.rounds.length > 0 && nextRoundFixtures.length === 0
        ? 0
        : nextFriendRoundFormula?.total ?? null;
    const price = resolveFantasyPlannerPrice(priceRow, predictedFp, positionGroup, provider);
    const playerName = priceRow?.playerName ?? row.player.name;
    const baltikaMetric = baltikaMetricsByName.get(normalizeSportsRuPlayerName(playerName));
    const recentFp = isFpl
      ? officialFplPointsByPlayerId.get(String(row.playerId)) ?? []
      : projected?.recentFp ?? [];
    const researchRoundPoints = hasResearchRounds
      ? teamFixturesByRound.map((fixtures, i) => scoreSquadResearchRound(
          researchRounds[i], fixtures, playerId, positionGroup, componentProjections, projected?.rawMetrics, recentFp
        ))
      : undefined;
    const researchRoundFivePlus = fivePlusFeatures
      ? teamFixturesByRound.map((fixtures, i) => scoreSquadFivePlusRound(
          researchRounds[i], fixtures, playerId, positionGroup, componentProjections, fivePlusFeatures,
          { age: row.age, price: price.price, confidence: projected?.forecastConfidence, starter: false },
          projected?.rawMetrics, recentFp
        ))
      : undefined;
    const legacyRoundPoints = teamFixturesByRound.map((fixtures) => {
      return roundForecastPoints(
        fixtures.reduce((total, fixture) => total + (legacyFixturePoints(fixture) ?? 0), 0)
      );
    });
    const componentRoundPoints = teamFixturesByRound.map((fixtures) => {
      if (fixtures.length === 0) return 0;
      const values = fixtures.map((fixture) => {
        const projection = componentProjections.byFixturePlayer.get(fixturePlayerProjectionKey(fixture.id, playerId));
        const key = fixturePlayerProjectionKey(fixture.id, playerId);
        if (!projection) return null;
        if (isFpl) return fplForecastPointsFromProjection(
          projection,
          officialFplForecastAdjustmentsByPlayerId.get(playerId)
        ).points;
        return projectionFormulaFantasyPoints(
          projection,
          fixture,
          playerRows.expectedProjectionConfig,
          componentProjections.formulaMetricsByFixturePlayer.get(key),
          foCalibration
        );
      });
      return values.some((value) => value === null)
        ? null
        : roundComponentPoints(values.reduce<number>((total, value) => total + (value ?? 0), 0));
    });
    const roundPoints = roundsAndFixtures.rounds.map((_, index) => isFpl
      ? componentRoundPoints[index] ?? 0
      : projectionEngine === "COMPONENT_XFP_V1" && componentRoundPoints[index] !== null
        ? componentRoundPoints[index] ?? 0
        : legacyRoundPoints[index] ?? 0
    );
    const alternativeRoundPoints = teamFixturesByRound.map((fixtures) => {
      if (fixtures.length === 0) return 0;
      const values = fixtures.map((fixture) => {
        const projection = friendAlternativeProjections.byFixturePlayer.get(fixturePlayerProjectionKey(fixture.id, playerId));
        const key = fixturePlayerProjectionKey(fixture.id, playerId);
        if (!projection) return null;
        if (isFpl) return fplForecastPointsFromProjection(
          projection,
          officialFplForecastAdjustmentsByPlayerId.get(playerId)
        ).points;
        return projectionFormulaFantasyPoints(
          projection,
          fixture,
          playerRows.alternativeProjectionConfig,
          friendAlternativeProjections.formulaMetricsByFixturePlayer.get(key),
          altCalibration
        );
      });
      return values.some((value) => value === null)
        ? null
        : roundComponentPoints(values.reduce<number>((total, value) => total + (value ?? 0), 0));
    });
    const opponentAttackAdjustment = opponentAdjustments.get(playerTeamKey(playerId, teamId));
    const opponentAdjustedRoundPoints = opponentAttackAdjustment
      ? teamFixturesByRound.map((fixtures) => opponentAdjustedRoundForecast(
          fixtures, playerId, componentProjections, playerRows.expectedProjectionConfig, opponentAttackAdjustment, foCalibration
        ))
      : undefined;
    const alternativeOpponentAdjustedRoundPoints = opponentAttackAdjustment
      ? teamFixturesByRound.map((fixtures) => opponentAdjustedRoundForecast(
          fixtures, playerId, friendAlternativeProjections, playerRows.alternativeProjectionConfig, opponentAttackAdjustment, altCalibration
        ))
      : undefined;
    const roundFixtureCounts = teamFixturesByRound.map((teamFixtures) => teamFixtures.length);
    const fixtures = teamFixturesByRound.map((teamFixtures) => {
      return teamFixtures.map((fixture) => `${fixture.side} ${fixture.opponentName}`).join(", ");
    });
    const fixtureFullNames = teamFixturesByRound.map((teamFixtures) => {
      return teamFixtures.map((fixture) => `${fixture.side} ${fixture.opponentFullName}`).join(", ");
    });
    const fixtureDifficulties = teamFixturesByRound.map((teamFixtures) => {
      return aggregateRoundDifficulty(teamFixtures, positionGroup);
    });
    // Even when a team forecast lacks xG, the confirmed forecast of playing time is available.
    const nextMetrics = componentProjections.formulaMetricsByFixturePlayer.get(nextFixturePlayerKey);
    const baseMinutes = typeof nextMetrics?.base_expected_minutes === "number"
      ? nextMetrics.base_expected_minutes : nextComponentProjection?.expectedMinutes ?? projected?.expectedMinutes ?? null;
    const expectedMinutes = forecastStarter ? Math.max(baseMinutes ?? 0, positionGroup === "GK" ? 90 : 60) : baseMinutes;
    const forecastExplanation = buildFantasyForecastExplanation({
      matchesPlayed: projected?.matchesPlayed ?? 0,
      expectedMinutes,
      forecastConfidence: projected?.forecastConfidence ?? null,
      recentFp,
      fixtureDifficulties,
      isStarter: forecastStarter
    });
    if (projectionEngine === "COMPONENT_XFP_V1" && componentPredictedFp !== null) {
      forecastExplanation.factors.unshift("Component xFP: team forecast allocated by player xG/xA and expected minutes");
      if (nextFixture?.teamOver15Probability !== null && nextFixture?.teamOver15Probability !== undefined) {
        forecastExplanation.factors.push("Fresh bookmaker team-goal probability included");
      }
      if (nextFixture?.cleanSheetProbability !== null && nextFixture?.cleanSheetProbability !== undefined) {
        forecastExplanation.factors.push("Fresh bookmaker clean-sheet probability included");
      }
    } else if (!isFpl && preferredProjectionEngine === "COMPONENT_XFP_V1") {
      const reason = nextFixture
        ? componentProjections.errorsByFixtureTeam.get(fixtureTeamProjectionKey(nextFixture.id, String(row.teamId)))
        : "No upcoming fixture";
      forecastExplanation.risks.unshift(`Component xFP unavailable; legacy fallback${reason ? `: ${reason}` : ""}`);
    }
    if (isFpl) {
      if (componentPredictedFp === null) {
        const reason = nextFixture
          ? componentProjections.errorsByFixtureTeam.get(fixtureTeamProjectionKey(nextFixture.id, String(row.teamId)))
          : "No upcoming fixture";
        forecastExplanation.risks.unshift(`FPL component forecast unavailable; no generic scoring fallback${reason ? `: ${reason}` : ""}`);
      }
      forecastExplanation.factors.unshift("FPL scoring adapter: official appearance, goals, assists, clean sheets, saves, cards, goals-conceded and defensive-contribution rules");
      if (recentFp.length > 0) forecastExplanation.factors.unshift("Recent FPL points are sourced from finalized official provider results");
      const adjustments = officialFplForecastAdjustmentsByPlayerId.get(String(row.playerId));
      if ((adjustments?.bonusCoverage ?? 0) > 0) {
        forecastExplanation.factors.unshift("Expected FPL bonus is the appearance-weighted rolling mean from finalized official FPL matches");
      } else {
        forecastExplanation.risks.unshift("FPL bonus forecast is zero until this player has finalized official FPL history; BPS is not converted directly into points");
      }
      if (positionGroup !== "GK" && (adjustments?.defensiveContributionCoverage ?? 0) > 0) {
        forecastExplanation.factors.unshift("Expected FPL defensive-contribution points use the official 10-CBIT/12-CBIRT threshold outcomes from finalized FPL matches");
      } else if (positionGroup !== "GK") {
        forecastExplanation.risks.unshift("FPL defensive-contribution forecast is zero until finalized official FPL threshold outcomes exist; generic recoveries never score directly");
      }
      forecastExplanation.risks.unshift("FPL penalty events and own goals are not forecast without official player-level event probabilities");
    }

    return [
      {
        id: playerId,
        playerId,
        providerPlayerId: priceRow?.providerPlayerId ?? null,
        teamId,
        name: playerName,
        fotmobName: row.player.name,
        teamName: row.team.name,
        projectedFixtureComponents: buildFixtureComponentInputs(
          nextComponentProjection,
          nextFixture
            ? componentProjections.formulaMetricsByFixturePlayer.get(fixturePlayerProjectionKey(nextFixture.id, playerId))
            : undefined
        ),
        teamShortName: roundsAndFixtures.teamShortNameById.get(teamId) ?? row.team.name,
        photoUrl: row.photoUrl ? playerPhotoPublicUrl(playerId) : null,
        leagueName: league.displayName,
        position,
        positionGroup,
        age: projected?.age ?? null,
        nationality: projected?.nationality ?? null,
        isStarter: isFpl && !starterStatusKnown ? undefined : row.isStarter ?? undefined,
        price: price.price,
        priceSource: price.priceSource,
        predictedFp,
        legacyPredictedFp,
        componentPredictedFp,
        projectionEngine,
        projectionComponents: isFpl ? null : nextComponentRoundComponents,
        fplForecastBreakdown: nextFplForecast?.breakdown ?? null,
        fplForecastStatus: nextFplForecast?.status ?? null,
        projectionFormula: !isFpl && projectionEngine === "COMPONENT_XFP_V1" ? nextComponentRoundFormula : null,
        alternativeProjectedFixtureComponents: buildFixtureComponentInputs(
          nextFriendProjection,
          nextFixture
            ? friendAlternativeProjections.formulaMetricsByFixturePlayer.get(fixturePlayerProjectionKey(nextFixture.id, playerId))
            : undefined
        ),
        alternativeProjectionComponents: isFpl ? null : nextFriendRoundComponents,
        alternativeFplForecastBreakdown: nextFplAlternativeForecast?.breakdown ?? null,
        alternativeProjectionFormula: nextFriendRoundFormula,
        alternativePredictedFp,
        alternativeRoundPoints,
        opponentAdjustedRoundPoints,
        alternativeOpponentAdjustedRoundPoints,
        researchRoundPoints,
        researchRoundFivePlus,
        opponentAttackAdjustment,
        foontasyPoints: foontasy?.points ?? null,
        ownershipPercent: resolveFantasyPlannerOwnership(priceRow, foontasy),
        // Foontasy publishes its current round only. Do not invent a T3/T5
        // total from one matchweek; this becomes numeric only when the source
        // supplies projections for every round in the selected horizon.
        foontasyHorizonPoints: null,
        foontasyFetchedAt: foontasy?.fetchedAt.toISOString() ?? null,
        modelRoundPoints: !isFpl && !options?.deferFormulaProjections
          ? modelForecastPointsByRound(teamFixturesByRound, (modelT5 ?? modelT3)?.breakdown)
          : undefined,
        modelT3Points: modelT3?.points ?? null,
        modelT5Points: modelT5?.points ?? null,
        modelT3Status: modelT3?.status ?? null,
        modelT5Status: modelT5?.status ?? null,
        modelForecastCalculatedAt: (modelT5?.calculatedAt ?? modelT3?.calculatedAt)?.toISOString() ?? null,
        expectedMinutes,
        historicalStartProbability: typeof nextMetrics?.historical_start_probability === "number"
          ? nextMetrics.historical_start_probability : null,
        ...(expectedMinutes !== baseMinutes ? { minutesBeforeStart: baseMinutes } : {}),
        startProbability: nextComponentProjection?.probabilities.appearance ?? null,
        forecastConfidence: projected?.forecastConfidence ?? null,
        forecastFactors: forecastExplanation.factors,
        forecastRisks: forecastExplanation.risks,
        forecastCalculatedAt: playerRows.calculatedAt,
        forecastDataUpdatedAt: projected?.dataUpdatedAt?.toISOString() ?? null,
        forecastModelVersion: isFpl
          ? "FPL_2026_27_OFFICIAL_SCORING_V2"
          : projectionEngine === "COMPONENT_XFP_V1" ? "COMPONENT_XFP_V1" : playerRows.modelVersion,
        recentFp,
        historicalStats: numericHistoricalStats({
          ...(projected?.rawMetrics ?? {}),
          average_rating: projected?.averageRating10 ?? projected?.averageRating ?? null
        }),
        valueScore: price.price > 0 ? roundFantasyValue((roundPoints[0] ?? predictedFp ?? 0) / price.price) : 0,
        roundPoints,
        roundFixtureCounts,
        fixtureKickoffsByRound: teamFixturesByRound.map(fixtures =>
          fixtures.flatMap(f => f.kickoffAt ? [f.kickoffAt.toISOString()] : [])
        ),
        fixtures,
        fixtureFullNames,
        fixtureDifficulties,
        baltikaXg: baltikaMetric?.xg ?? null,
        baltikaXa: baltikaMetric?.xa ?? null,
        baltikaMatchesPlayed: baltikaMetric?.matchesPlayed ?? null,
        baltikaTeamName: baltikaMetric?.teamName ?? null
      }
    ];
  });
}

export function sportsRuPricedFantasyPlayers(players: FantasyPlannerPlayer[]) {
  return players.filter((player) => player.priceSource === "SPORTS_RU");
}

export function mergeFantasyPlannerPlayerPools(
  base: FantasyPlannerPlayer[],
  additions: FantasyPlannerPlayer[]
) {
  const merged = new Map(base.map((player) => [player.playerId, player]));
  for (const player of additions) merged.set(player.playerId, player);
  return [...merged.values()];
}

export function savedFantasySquadPlayersCount(fallbackCount: number, filters: unknown) {
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return fallbackCount;
  const plans = (filters as { roundPlans?: unknown }).roundPlans;
  if (!Array.isArray(plans)) return fallbackCount;
  const firstPlan = plans.find((plan) =>
    plan && typeof plan === "object" && !Array.isArray(plan) && Number((plan as { roundOffset?: unknown }).roundOffset) === 0
  );
  if (!firstPlan || typeof firstPlan !== "object" || Array.isArray(firstPlan)) return fallbackCount;
  const selections = (firstPlan as { selections?: unknown }).selections;
  if (!Array.isArray(selections)) return fallbackCount;
  return new Set(selections.flatMap((selection) => {
    if (!selection || typeof selection !== "object" || Array.isArray(selection)) return [];
    const playerId = (selection as { playerId?: unknown }).playerId;
    return typeof playerId === "string" && isFantasySquadPlayerId(playerId) ? [playerId] : [];
  })).size;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
export function fantasyRulesForLeague(
  league: Pick<SharedLeagueSeasonOption, "leagueId" | "season"> & Partial<SharedLeagueSeasonOption>,
  contest: {
    budgetLimit: number;
    squadSize: number;
    maxPlayersPerTeam: number;
    name: string;
  } | null,
  provider = "SPORTS_RU",
  rounds: FantasyRoundProjection[] = []
): FantasySquadRules {
  if (provider === FPL_PROVIDER) {
    return {
      ...defaultFantasySquadRules,
      budgetLimit: fpl202627Rules.budgetLimit,
      squadSize: fpl202627Rules.squadSize,
      starterSize: fpl202627Rules.starterSize,
      benchSize: fpl202627Rules.squadSize - fpl202627Rules.starterSize,
      maxPlayersPerTeam: fpl202627Rules.maxPlayersPerTeam,
      transferLimitPerRound: fpl202627Rules.initialFreeTransfers,
      maxBankedTransfers: fpl202627Rules.maxBankedFreeTransfers,
      paidTransferPointCost: Math.abs(fpl202627Rules.extraTransferCost),
      positionLimits: { ...fpl202627Rules.positionLimits },
      starterPositionLimits: { ...fpl202627Rules.starterPositionLimits },
      sourceLabel: "FPL 2026/27 official rules",
      supportsBenchBoost: true,
      supportsTripleCaptain: true
    };
  }
  const configuredMaxPlayers = sportsRuMaxPlayersPerTeamForLeague(league.leagueId);
  return sportsRuTransferRules({
    ...defaultFantasySquadRules,
    budgetLimit: contest?.budgetLimit ?? 100,
    squadSize: contest?.squadSize ?? defaultFantasySquadRules.squadSize,
    maxPlayersPerTeam: contest?.maxPlayersPerTeam ?? configuredMaxPlayers,
    sourceLabel: contest ? `Sports.ru: ${contest.name}` : "Configured Sports.ru league rules"
  }, (league.leagueId === 48n || league.leagueId === 42n) && league.season === "2026/2027" ? rounds : []);
}
