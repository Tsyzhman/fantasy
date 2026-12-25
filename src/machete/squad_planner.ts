import { type PlannerFixture, type TeamStrengthSide, type TeamStrengthBlock, type TeamStrengthProfile, type TeamStrengthProfiles, type TeamStrengthMatchInput, fixtureStrengthProjection, fixtureStrengthWithBookmaker, fillTeamStrengthStatsFromScore, addPromotedTeamStrengthProfiles, numericOrNull, poissonOver15Probability, fixtureOddsAreFresh, clamp } from "./squad-team-strength";
import { buildFixtureComponentInputs, type PlannerRoundFixtures, type ComponentProjectionIndex, buildFormulaProjectionIndex, comparePlannerFixtures, fixtureTeamProjectionKey, fixturePlayerProjectionKey, fantasyPlannerPosition, modelForecastPointsByRound } from "./squad-projection";

export { type PlannerRoundFixtures, buildFormulaProjectionIndex, countsAsFullFantasyMatch, friendStartingRows, fantasyPlannerPosition } from "./squad-projection";

export { type PlannerFixture, fixtureStrengthProjection, fixtureStrengthWithBookmaker, fillTeamStrengthStatsFromScore, addPromotedTeamStrengthProfiles, fixtureOddsAreFresh } from "./squad-team-strength";
import { ImportStatus, Prisma, type PrismaClient } from "@prisma/client";
import { loadRotationRisks } from "@/server/rotation-risk";

import { OFFICIAL_TRANSFER_ROSTER_SOURCE } from "@/core_data/models";
import { formatDate } from "@/lib/format";
import { ExpiringPromiseCache } from "@/lib/expiring-promise-cache";
import { macheteLeagueDisplayName } from "@/lib/leagues/display";
import { createLogger } from "@/lib/logger";
import { normalizeSportsRuPlayerName } from "@/lib/providers/sports-ru-fantasy";
import { FPL_PROVIDER, FPL_SEASON } from "@/lib/providers/fpl";
import { fpl202627Rules } from "@/lib/providers/fpl-rules";
import { aggregateFplForecastResults, fplForecastPointsFromProjection, type FplForecastAdjustments } from "@/lib/providers/fpl-scoring";
import { calculateAlternativeScore, calculateFantasyScore, getActiveScoringModelBundleForSource, type ActiveScoringModel } from "@/lib/scoring";
import {
  calculateCustomFormulaScore,
  calculateCustomFormulaScoreWithBreakdown
} from "@/lib/scoring/formula";
import { friendAlternativeFormulaDefaults } from "@/lib/scoring/formula-display";
import { usesPersonalSquadAlt, type UserScoringFormulaPreference } from "@/lib/scoring/user-preferences";
import { providerTeamShortName } from "@/lib/teams/display";
import { playerPhotoPublicUrl } from "./player-photo-cache";
import { loadSquadFoontasyForecasts, squadFoontasyRound, withSquadFoontasyForecasts } from "./squad-foontasy";
import {
  expectedProjectionFormulaConfig,
  friendAltProjectionFormulaConfig,
  parseProjectionFormulaConfig,
  type ProjectionFormulaConfig
} from "./projection-formula-config";
import {
  withPlayerAttackEvents,
  type PlayerFixtureProjection,
  type PlayerFantasyPointComponents
} from "./deterministic_fantasy_projection";
import { loadHistoricalOpponentFactors, type OpponentAttackAdjustment } from "./historical-opponent-strength";

import type { FantasyBacktestSample } from "./fantasy_backtest";
import {
  FANTASY_PROJECTION_CALIBRATION,
  predictCalibratedFantasyPoints,
  type FantasyProjectionCalibrationModel
} from "./fantasy_projection_calibration";
import { loadFantasyProjectionCalibration } from "./fantasy_projection_service";
import { readSnapshotListPlayers, userCanUseCurrentXiFantasyPlayerPoolSnapshot } from "./squad-snapshot-read";
import { buildFantasyFixtureCalendar } from "./squad-fixture-calendar-builder";
import { fixtureDifficultyFromSignal, parseFantasyFixtureCalendar, type FantasyFixtureCalendar } from "./squad-fixture-calendar";
import { FANTASY_MODEL_VERSION } from "./foontasy_style_model";
import { researchForecastableRounds, scoreSquadResearchRound } from "./squad-research-projection";
import { prepareSquadFivePlus, scoreSquadFivePlusRound } from "./squad-research-five-plus";
import { calibratedSquadFixturePoints, squadPointCalibration, squadPointHistory, type SquadPointCalibration } from "./squad-point-calibration";
import {
  feederLeagueIdFor,
  leagueAttackTranslationFactor
} from "./player-season-prior";
import { loadPlannerReadinessByScope, plannerReadinessKey, type PlannerReadiness } from "./planner_readiness";
import { withFplPlannerInputs, withSportsRuPlannerInputs } from "./verified-planner-inputs";
import {
  defaultFantasyHistorySettings,
  fantasyHistorySettingsKey,
  resolveFantasyHistory,
  type FantasyHistorySettings,
  type ResolvedFantasyHistory
} from "./squad-history";
import {
  createSharedMacheteReadContext,
  loadSharedMachetePlayerRows,
  type SharedLeagueSeasonOption,
  type SharedMachetePlayerRow,
  type SharedPlayerRowsScope,
  type SharedRosterOverride
} from "./shared_read_model";
import {
  defaultFantasySquadRules,
  countFantasySquadTransfers,
  fantasyTransferBudget,
  nextBankedTransfers,
  fantasyProviderPlaceholderPlannerPlayer,
  fantasyProviderPlaceholdersFromFilters,
  isFantasyProviderPlaceholderPlayerId,
  isFantasySquadPlayerId,
  parseFantasyProviderPlaceholders,
  sportsRuTransferRules,
  normalizeFantasyHorizon,
  normalizeFantasyPosition,
  roundFantasyValue,
  roundForecastPoints,
  summarizeFantasySquad,
  createFantasySquadRoundPlans,
  validateFantasySquadForSave,
  type FantasyPlannerPlayer,
  type FantasyProviderPlaceholder,
  type FantasyPositionGroup,
  type FantasyRoundProjection,
  type FantasySquadRules,
  type FantasySquadSelection,
  type FantasySquadRoundPlan
} from "./squad_logic";
import { sportsRuMaxPlayersPerTeamForLeague } from "./sports_ru_team_limits";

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

export type FantasyBookmakerFavorite = {
  fixtureId: string;
  roundId: string;
  roundLabel: string;
  kickoffAt: string | null;
  teamId: string;
  teamName: string;
  teamFullName: string;
  opponentTeamId: string | null;
  opponentName: string;
  opponentFullName: string;
  side: "H" | "A";
  teamOver15Probability: number;
  cleanSheetProbability: number;
  oddsFetchedAt: string;
  source: "FONBET";
};

type PlannerMatch = {
  id: string;
  coreMatchId?: string;
  round: string | null;
  providerRoundId?: string | null;
  providerRoundLabel?: string | null;
  providerRoundOrdinal?: number | null;
  providerRoundStatus?: string | null;
  matchDate: Date | null;
  homeTeamId: string | null;
  awayTeamId: string | null;
  homeTeamName: string | null;
  awayTeamName: string | null;
  homeTeamFullName?: string | null;
  awayTeamFullName?: string | null;
  finished: boolean;
  cancelled: boolean;
  homeOver15Probability?: number | null;
  awayOver15Probability?: number | null;
  homeCleanSheetProbability?: number | null;
  awayCleanSheetProbability?: number | null;
  oddsFetchedAt?: Date | null;
};

export type FantasyFixtureProjection = Pick<PlannerFixture, "side" | "attackMultiplier" | "defenseMultiplier">;

export type FantasyProjectionEngine = "COMPONENT_XFP_V1" | "LEGACY_RIDGE19_V1";

type TeamStrengthSample = {
  teamId: string;
  side: TeamStrengthSide;
  xgFor: number | null;
  xgAgainst: number | null;
  weight: number;
};

type SportsRuPositionPriceRow = {
  id: string;
  playerId: bigint | null;
  position: string | null;
  positionLabel?: string | null;
  sourceKind?: string | null;
  sourceRowIndex?: number | null;
};

type SportsRuPositionMapRow = {
  providerEntityId: string;
  internalEntityId: string | null;
};

type SportsRuScopedPriceRow = SportsRuPositionPriceRow & {
  leagueId: bigint;
  season: string;
  playerName: string;
  price: number;
};

export type SportsRuRosterPriceRow = SportsRuPositionPriceRow & {
  leagueId: bigint;
  season: string;
  teamId: bigint | null;
  lastSeenAt: Date;
  player: {
    id: bigint;
    name: string;
    country: string | null;
  } | null;
  team: {
    id: bigint;
    name: string;
  } | null;
};

export type FantasyPlannerRosterRow = {
  leagueId: bigint;
  season: string;
  teamId: bigint;
  playerId: bigint;
  position: string | null;
  age: number | null;
  nationality: string | null;
  photoUrl: string | null;
  isStarter?: boolean | null;
  player: {
    name: string;
  };
  team: {
    name: string;
  };
};

type BaltikaPlayerMetric = {
  xg: number | null;
  xa: number | null;
  matchesPlayed: number | null;
  minutesPlayed: number | null;
  teamName: string;
};

export type SportsRuFantasyPriceRef = {
  playerId: string;
  leagueId: string;
  season: string;
  playerName: string;
  position: string | null;
  price: number;
};

const maxProjectionRounds = 10;
const opponentForecastLogger = createLogger("historical-opponent-forecast");
const teamStrengthHalfLifeDays = 180;
const teamStrengthOverallPriorMatches = 6;
const teamStrengthVenuePriorMatches = 8;

type FantasyPlayerScoringOverlay = Pick<
  FantasyPlannerPlayer,
  | "playerId"
  | "alternativeProjectedFixtureComponents"
  | "alternativeProjectionComponents"
  | "alternativeFplForecastBreakdown"
  | "alternativeProjectionFormula"
  | "alternativePredictedFp"
  | "alternativeRoundPoints"
  | "alternativeOpponentAdjustedRoundPoints"
>;
const fantasyPlayerPoolCacheTtlMs = 5 * 60_000;
const fantasyPlayerFeaturePoolCache = new ExpiringPromiseCache<string, FantasyPlannerPlayer[]>({
  name: "featurePool",
  maxEntries: 20,
  maxBytes: 96 * 1024 * 1024,
  estimateBytes: jsonByteLength
});
const fantasyPlayerScoringOverlayCache = new ExpiringPromiseCache<string, FantasyPlayerScoringOverlay[]>({
  name: "scoringOverlay",
  maxEntries: 60,
  maxBytes: 32 * 1024 * 1024,
  estimateBytes: jsonByteLength
});
/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts
 * Read the complete confirmed price membership without saved squads or user formulas. */
export async function loadPricedSportsRoster(
  prisma: PrismaClient,
  league: Pick<SharedLeagueSeasonOption, "leagueId" | "season">,
  contestId: string
) {
  const priceRows = await prisma.fantasyPlayerPrice.findMany({
    where: {
      provider: "SPORTS_RU",
      contestId,
      leagueId: league.leagueId,
      season: { in: sportsRuSeasonAliases(league.season) },
      playerId: { not: null },
      teamId: { not: null }
    },
    select: {
      id: true,
      playerId: true,
      teamId: true,
      selectedByPercent: true,
      lastSeenAt: true
    },
    orderBy: [
      { selectedByPercent: { sort: "desc", nulls: "last" } },
      { lastSeenAt: "desc" },
      { id: "asc" }
    ]
  });
  const activeMemberships = await prisma.teamPlayerSeason.findMany({
    where: {
      leagueId: league.leagueId,
      season: league.season,
      active: true
    },
    select: { playerId: true }
  });
  const priceMaps = await prisma.providerEntityMap.findMany({
    where: {
      provider: "SPORTS_RU",
      contestId,
      providerSeason: { in: sportsRuSeasonAliases(league.season) },
      providerEntityType: "FANTASY_PLAYER_PRICE",
      internalEntityType: "PLAYER",
      status: { in: ["MATCHED", "EXCLUDED"] }
    },
    select: { providerEntityId: true, internalEntityId: true, status: true }
  });
  const activePlayerIds = new Set(activeMemberships.map((row) => String(row.playerId)));
  const excluded = new Set(priceMaps.filter(row => row.status === "EXCLUDED").map(row => row.providerEntityId));
  const mappedPlayerIdByPriceId = new Map(priceMaps.flatMap((row) =>
    row.status !== "EXCLUDED" && row.internalEntityId ? [[row.providerEntityId, row.internalEntityId] as const] : []
  ));
  const popularityOrderedIds: string[] = [];
  const availableIds = new Set<string>();
  for (const row of priceRows) {
    if (excluded.has(row.id)) continue;
    const mappedPlayerId = mappedPlayerIdByPriceId.get(row.id);
    const playerId = mappedPlayerId ?? (row.playerId ? String(row.playerId) : null);
    if (
      !playerId ||
      (!activePlayerIds.has(playerId) && !(mappedPlayerId && row.playerId && String(row.playerId) === mappedPlayerId && row.teamId))
    ) continue;
    if (availableIds.has(playerId)) continue;
    availableIds.add(playerId);
    popularityOrderedIds.push(playerId);
  }
  return popularityOrderedIds;
}

type FantasyPlayerLoadOrderIndex = {
  popularityOrderedIds: string[];
  activeIds: string[];
};
const fantasyPlayerLoadOrderCacheTtlMs = 15_000;
const fantasyPlayerLoadOrderCache = new ExpiringPromiseCache<string, FantasyPlayerLoadOrderIndex>({
  name: "loadOrder",
  maxEntries: 40,
  maxBytes: 4 * 1024 * 1024,
  estimateBytes: jsonByteLength
});
const upcomingRoundFixturesCacheTtlMs = 5 * 60_000;
const upcomingRoundFixturesCache = new ExpiringPromiseCache<string, PlannerRoundFixtures>(20);
export const maxFantasySquadNameLength = 80;

export type FantasySquadPlayerPoolLoadPlan = {
  playerIds: string[];
  priorityPlayerIds: string[];
  priorityPlayers: number;
};

/**
 * Builds the stable visual loading order from small DB rows only. Players used
 * by saved squads in the current contest come first; the rest follow the
 * Sports.ru selectedBy percentage. The currently open squad wins ties so its
 * cards remain at the front of the first batch.
 */
export async function loadFantasySquadPlayerPoolLoadPlan(
  prisma: PrismaClient,
  league: Pick<SharedLeagueSeasonOption, "leagueId" | "season"> & Partial<SharedLeagueSeasonOption>,
  contestId: string,
  currentSquadPlayerIds: readonly string[],
  additionalPlayerIds: readonly string[] = [],
  priceRevision = ""
): Promise<FantasySquadPlayerPoolLoadPlan> {
  const activeSquadRevision = await prisma.userFantasySquad.aggregate({
    where: {
      provider: "SPORTS_RU",
      contestId,
      leagueId: league.leagueId,
      season: league.season
    },
    _count: { id: true },
    _max: { updatedAt: true }
  });
  const cacheKey = [
    contestId,
    league.leagueId,
    league.season,
    priceRevision,
    activeSquadRevision._count.id,
    activeSquadRevision._max.updatedAt?.toISOString() ?? "no-squads"
  ].join(":");
  const { popularityOrderedIds, activeIds } = await fantasyPlayerLoadOrderCache.getOrCreate(
    cacheKey,
    fantasyPlayerLoadOrderCacheTtlMs,
    async () => {
      // Keep these compact reads on the already-open connection rather than
      // fanning out the cold request across additional PostgreSQL connections.
      const popularityOrderedIds = await loadPricedSportsRoster(prisma, league, contestId);
      const availableIds = new Set(popularityOrderedIds);
      const savedSquadPlayers = await prisma.userFantasySquadPlayer.findMany({
        where: {
          squad: {
            provider: "SPORTS_RU",
            contestId,
            leagueId: league.leagueId,
            season: league.season
          }
        },
        select: { playerId: true, addedAt: true }
      });
      const activeUsage = new Map<string, { count: number; latestAt: number }>();
      for (const row of savedSquadPlayers) {
        const playerId = String(row.playerId);
        if (!availableIds.has(playerId)) continue;
        const current = activeUsage.get(playerId) ?? { count: 0, latestAt: 0 };
        current.count += 1;
        current.latestAt = Math.max(current.latestAt, row.addedAt.getTime());
        activeUsage.set(playerId, current);
      }
      const popularityRank = new Map(popularityOrderedIds.map((playerId, index) => [playerId, index]));
      const activeIds = [...activeUsage]
        .sort(([leftId, left], [rightId, right]) =>
          right.count - left.count ||
          right.latestAt - left.latestAt ||
          (popularityRank.get(leftId) ?? Number.MAX_SAFE_INTEGER) - (popularityRank.get(rightId) ?? Number.MAX_SAFE_INTEGER)
        )
        .map(([playerId]) => playerId);
      return { popularityOrderedIds, activeIds };
    }
  );
  const availableIds = new Set(popularityOrderedIds);
  const extraIds = new Set(additionalPlayerIds);
  const currentIds = uniqueStrings(currentSquadPlayerIds).filter((playerId) =>
    availableIds.has(playerId) || extraIds.has(playerId)
  );
  const priorityPlayerIds = uniqueStrings([...currentIds, ...activeIds]);
  const playerIds = uniqueStrings([...priorityPlayerIds, ...additionalPlayerIds, ...popularityOrderedIds]);
  return {
    playerIds,
    priorityPlayerIds,
    priorityPlayers: priorityPlayerIds.length
  };
}

/**
 * Loads one lightweight visual batch without invoking the expensive forecast
 * pipeline. Every returned item is immediately usable for search, filters and
 * squad edits; forecast fields are enriched only after all base rows are on
 * screen.
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts
 */
export async function loadFantasySquadPlayerPoolBaseBatch(
  prisma: PrismaClient,
  league: Pick<SharedLeagueSeasonOption, "leagueId" | "season" | "displayName">,
  contestId: string,
  requestedPlayerIds: readonly string[]
) {
  const requestedIds = uniqueStrings(requestedPlayerIds);
  const numericIds = requestedIds.flatMap((playerId) =>
    /^\d{1,20}$/.test(playerId) ? [BigInt(playerId)] : []
  );
  if (numericIds.length === 0) return [];
  const priceSelect = {
    playerId: true,
    providerPlayerId: true,
    teamId: true,
    playerName: true,
    position: true,
    positionLabel: true,
    sourceKind: true,
    sourceRowIndex: true,
    price: true,
    selectedByPercent: true,
    lastSeenAt: true,
    player: { select: { id: true, name: true, country: true } },
    team: { select: { id: true, name: true } }
  } satisfies Prisma.FantasyPlayerPriceSelect;
  const where = {
    provider: "SPORTS_RU",
    contestId,
    leagueId: league.leagueId,
    season: { in: sportsRuSeasonAliases(league.season) },
    playerId: { in: numericIds }
  } satisfies Prisma.FantasyPlayerPriceWhereInput;
  const priceRows = await prisma.fantasyPlayerPrice.findMany({
    where,
    select: priceSelect,
    orderBy: [
      { selectedByPercent: { sort: "desc", nulls: "last" } },
      { lastSeenAt: "desc" }
    ]
  });
  const priceByPlayerId = new Map<string, (typeof priceRows)[number]>();
  for (const row of priceRows) {
    if (!row.playerId) continue;
    const playerId = String(row.playerId);
    if (!priceByPlayerId.has(playerId)) priceByPlayerId.set(playerId, row);
  }
  const candidateIds = [...priceByPlayerId.keys()].map((playerId) => BigInt(playerId));
  const memberships = candidateIds.length > 0
    ? await prisma.teamPlayerSeason.findMany({
        where: {
          leagueId: league.leagueId,
          season: league.season,
          active: true,
          playerId: { in: candidateIds }
        },
        select: {
          playerId: true,
          teamId: true,
          position: true,
          age: true,
          nationality: true,
          photoUrl: true,
          isStarter: true,
          player: { select: { name: true, country: true } },
          team: { select: { name: true } }
        },
        orderBy: { lastSeenAt: "desc" }
      })
    : [];
  const membershipByPlayerTeam = new Map(memberships.map((row) => [
    `${row.playerId}:${row.teamId}`,
    row
  ]));
  const latestMembershipByPlayer = new Map<string, (typeof memberships)[number]>();
  for (const membership of memberships) {
    const playerId = String(membership.playerId);
    if (!latestMembershipByPlayer.has(playerId)) latestMembershipByPlayer.set(playerId, membership);
  }

  const basePlayersById = new Map([...priceByPlayerId.entries()].flatMap(([playerId, row]): Array<[string, FantasyPlannerPlayer]> => {
    const membership = (row.teamId ? membershipByPlayerTeam.get(`${playerId}:${row.teamId}`) : null)
      ?? latestMembershipByPlayer.get(playerId);
    const playerName = row.playerName || row.player?.name || membership?.player.name;
    const teamId = row.teamId ?? membership?.teamId;
    const teamName = row.team?.name ?? membership?.team.name;
    if (!playerName || !teamId || !teamName) return [];
    const position = sportsRuPricePosition(row) ?? membership?.position ?? null;
    return [[playerId, {
      id: playerId,
      playerId,
      providerPlayerId: row.providerPlayerId,
      teamId: String(teamId),
      name: playerName,
      fotmobName: row.player?.name ?? membership?.player.name ?? null,
      teamName,
      teamShortName: teamName,
      photoUrl: membership?.photoUrl ? playerPhotoPublicUrl(playerId) : null,
      leagueName: league.displayName,
      position,
      positionGroup: normalizeFantasyPosition(position),
      age: membership?.age ?? null,
      nationality: membership?.nationality ?? row.player?.country ?? membership?.player.country ?? null,
      isStarter: membership?.isStarter,
      price: row.price,
      priceSource: "SPORTS_RU",
      predictedFp: null,
      legacyPredictedFp: null,
      componentPredictedFp: null,
      alternativePredictedFp: null,
      ownershipPercent: resolveFantasyPlannerOwnership(row, null),
      expectedMinutes: null,
      startProbability: null,
      forecastConfidence: null,
      forecastFactors: [],
      forecastRisks: [],
      recentFp: [],
      historicalStats: {},
      valueScore: 0,
      roundPoints: [],
      roundFixtureCounts: [],
      fixtures: [],
      fixtureFullNames: [],
      fixtureDifficulties: []
    }]];
  }));
  return requestedIds.flatMap((playerId) => {
    const player = basePlayersById.get(playerId);
    return player ? [player] : [];
  });
}

function uniqueStrings(values: readonly string[]) {
  return [...new Set(values.filter(Boolean))];
}

type ScopeContest = Pick<Prisma.FantasyContestGetPayload<object>,
  "id" | "provider" | "leagueId" | "season" | "lastSyncedAt" | "updatedAt" | "scheduleRevision">;

export async function loadCachedFantasySquadPlayerPool(
  prisma: PrismaClient,
  userId: string,
  league: SharedLeagueSeasonOption,
  historySettings: FantasyHistorySettings = defaultFantasyHistorySettings,
  provider = "SPORTS_RU",
  contestId?: string | null,
  scope?: { contest: ScopeContest; rosterRevision?: string }
) {
  const contestMetadata = await fantasyContestCacheMetadata(prisma, league, provider, contestId, scope?.contest);
  const resolvedContestId = contestMetadata.contestId;
  const [preference, latestStartingXiChange, foontasyRevision] = await Promise.all([
    prisma.userScoringPreference.findUnique({
      where: { userId_modelSource: { userId, modelSource: "MACHETE" } },
      select: { id: true, updatedAt: true }
    }),
    provider === FPL_PROVIDER ? prisma.leagueSeasonTeam.aggregate({
      where: { leagueId: league.leagueId, season: league.season, active: true },
      _max: { startingXiChangedAt: true }
    }) : null,
    provider === FPL_PROVIDER && resolvedContestId
      ? loadLatestFplOfficialScoreRevision(prisma, resolvedContestId)
      : loadLatestFoontasyForecastRevision(prisma, league)
  ]);
  const preferenceKey = preference ? `${preference.id}:${preference.updatedAt.toISOString()}` : "global";
  const startingXiRevision = latestStartingXiChange?._max.startingXiChangedAt?.toISOString() ?? "no-xi-change";
  return loadCachedFantasySquadPlayerPoolWithMetadata(
    prisma,
    userId,
    league,
    historySettings,
    preferenceKey,
    startingXiRevision,
    foontasyRevision,
    scope?.rosterRevision ? `${contestMetadata.revision}:roster:${scope.rosterRevision}` : contestMetadata.revision,
    provider,
    resolvedContestId
  );
}

export type CachedFantasySquadPlayerPoolResult =
  | { players: FantasyPlannerPlayer[]; error: null }
  | { players: null; error: unknown };

export async function loadCachedFantasySquadPlayerPools(
  prisma: PrismaClient,
  userIds: string[],
  league: SharedLeagueSeasonOption,
  historySettings: FantasyHistorySettings = defaultFantasyHistorySettings,
  provider = "SPORTS_RU",
  contestId?: string | null
) {
  const uniqueUserIds = [...new Set(userIds)];
  if (uniqueUserIds.length === 0) return new Map<string, CachedFantasySquadPlayerPoolResult>();
  const contestMetadata = await fantasyContestCacheMetadata(prisma, league, provider, contestId);
  const resolvedContestId = contestMetadata.contestId;
  const [preferences, latestStartingXiChange, foontasyRevision] = await Promise.all([
    prisma.userScoringPreference.findMany({
      where: { userId: { in: uniqueUserIds }, modelSource: "MACHETE" },
      select: { userId: true, id: true, updatedAt: true }
    }),
    provider === FPL_PROVIDER ? prisma.leagueSeasonTeam.aggregate({
      where: { leagueId: league.leagueId, season: league.season, active: true },
      _max: { startingXiChangedAt: true }
    }) : null,
    provider === FPL_PROVIDER && resolvedContestId
      ? loadLatestFplOfficialScoreRevision(prisma, resolvedContestId)
      : loadLatestFoontasyForecastRevision(prisma, league)
  ]);
  const startingXiRevision = latestStartingXiChange?._max.startingXiChangedAt?.toISOString() ?? "no-xi-change";
  const groups = fantasyPlayerPoolPreferenceGroups(uniqueUserIds, preferences);
  const results = new Map<string, CachedFantasySquadPlayerPoolResult>();
  for (const [preferenceKey, group] of groups) {
    try {
      const players = await loadCachedFantasySquadPlayerPoolWithMetadata(
        prisma,
        group.representativeUserId,
        league,
        historySettings,
        preferenceKey,
        startingXiRevision,
        foontasyRevision,
        contestMetadata.revision,
        provider,
        resolvedContestId
      );
      for (const userId of group.userIds) results.set(userId, { players, error: null });
    } catch (error) {
      for (const userId of group.userIds) results.set(userId, { players: null, error });
    }
  }
  return results;
}

export function fantasyPlayerPoolPreferenceGroups(
  userIds: string[],
  preferences: Array<{ userId: string; id: string; updatedAt: Date }>
) {
  const preferenceByUserId = new Map(preferences.map((preference) => [preference.userId, preference]));
  const groups = new Map<string, { representativeUserId: string; userIds: string[] }>();
  for (const userId of [...new Set(userIds)]) {
    const preference = preferenceByUserId.get(userId);
    const preferenceKey = preference ? `${preference.id}:${preference.updatedAt.toISOString()}` : "global";
    const group = groups.get(preferenceKey);
    if (group) group.userIds.push(userId);
    else groups.set(preferenceKey, { representativeUserId: userId, userIds: [userId] });
  }
  return groups;
}

function fantasyPlayerCommonFeatures(player: FantasyPlannerPlayer): FantasyPlannerPlayer {
  const {
    alternativeProjectedFixtureComponents: _alternativeProjectedFixtureComponents,
    alternativeProjectionComponents: _alternativeProjectionComponents,
    alternativeFplForecastBreakdown: _alternativeFplForecastBreakdown,
    alternativeProjectionFormula: _alternativeProjectionFormula,
    alternativePredictedFp: _alternativePredictedFp,
    alternativeRoundPoints: _alternativeRoundPoints,
    alternativeOpponentAdjustedRoundPoints: _alternativeOpponentAdjustedRoundPoints,
    ...features
  } = player;
  return features;
}

function fantasyPlayerScoringOverlay(player: FantasyPlannerPlayer): FantasyPlayerScoringOverlay {
  return {
    playerId: player.playerId,
    alternativeProjectedFixtureComponents: player.alternativeProjectedFixtureComponents,
    alternativeProjectionComponents: player.alternativeProjectionComponents,
    alternativeFplForecastBreakdown: player.alternativeFplForecastBreakdown,
    alternativeProjectionFormula: player.alternativeProjectionFormula,
    alternativePredictedFp: player.alternativePredictedFp,
    alternativeRoundPoints: player.alternativeRoundPoints,
    alternativeOpponentAdjustedRoundPoints: player.alternativeOpponentAdjustedRoundPoints
  };
}

function mergeFantasyPlayerScoringOverlay(
  features: FantasyPlannerPlayer[],
  overlays: FantasyPlayerScoringOverlay[]
) {
  const overlayByPlayerId = new Map(overlays.map((overlay) => [overlay.playerId, overlay]));
  return features.map((player) => ({ ...player, ...overlayByPlayerId.get(player.playerId) }));
}

function jsonByteLength(value: unknown) {
  const json = JSON.stringify(value);
  return json ? Buffer.byteLength(json, "utf8") : 0;
}

function loadCachedFantasySquadPlayerPoolWithMetadata(
  prisma: PrismaClient,
  userId: string,
  league: SharedLeagueSeasonOption,
  historySettings: FantasyHistorySettings,
  preferenceKey: string,
  startingXiRevision: string,
  foontasyRevision: string,
  contestRevision: string,
  provider: string,
  contestId?: string | null
) {
  const cacheKeyInput = {
    provider,
    contestId,
    leagueId: league.leagueId,
    season: league.season,
    leagueUpdatedAt: league.updatedAt,
    startingXiRevision,
    foontasyRevision,
    contestRevision,
    preferenceKey,
    historySettingsKey: fantasyHistorySettingsKey(historySettings)
  };
  const featureKey = fantasyPlayerFeaturePoolCacheKey(cacheKeyInput);
  const overlayKey = fantasyPlayerPoolCacheKey(cacheKeyInput);
  let fullPoolPromise: Promise<FantasyPlannerPlayer[]> | null = null;
  const loadFullPool = () => {
    fullPoolPromise ??= loadFantasySquadPlannerData(prisma, userId, league, null, {
      historySettings,
      skipSavedSquads: true,
      provider,
      contestId
    }).then((data) => data.players);
    return fullPoolPromise;
  };
  return Promise.all([
    fantasyPlayerFeaturePoolCache.getOrCreate(featureKey, fantasyPlayerPoolCacheTtlMs, async () =>
      (await loadFullPool()).map(fantasyPlayerCommonFeatures)
    ),
    fantasyPlayerScoringOverlayCache.getOrCreate(overlayKey, fantasyPlayerPoolCacheTtlMs, async () =>
      (await loadFullPool()).map(fantasyPlayerScoringOverlay)
    )
  ]).then(async ([features, overlays]) => {
    const players = mergeFantasyPlayerScoringOverlay(features, overlays);
    if (provider !== "SPORTS_RU") return players;
    const { loadSquadXi } = await import("./squad-xi-read");
    const { applySquadXi } = await import("./squad-xi");
    return applySquadXi(players, await loadSquadXi(prisma, league));
  });
}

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
    readiness?: PlannerReadiness;
    historySettings?: FantasyHistorySettings;
    deferFormulaProjections?: boolean;
    skipSavedSquads?: boolean;
    provider?: string;
    contestId?: string | null;
  }
): Promise<FantasySquadPlannerData> {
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
  const [savedSquads, fotmobRosterRows, playerRows, roundsAndFixtures, foontasyRows, modelForecastRows, baltikaMetricsByName, fplOfficialScoreRows] = await Promise.all([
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
      : Promise.resolve([])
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
        isFpl ? "FPL" : "GENERIC"
      );
  const friendAlternativeProjections = options?.deferFormulaProjections
    ? emptyComponentProjectionIndex()
    : buildFormulaProjectionIndex(
        effectivePlayerRows.friendRows,
        roundsAndFixtures,
        providerPositionsByPlayerId,
        effectivePlayerRows.alternativeProjectionConfig,
        // Calculate every Sports player once. Apply XI availability on read.
        isFpl,
        isFpl ? "FPL" : "GENERIC"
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
  const rosterPlayers: FantasyPlannerPlayer[] = rosterRows.flatMap((row) => {
    const playerId = String(row.playerId);
    const teamId = String(row.teamId);
    const projected = projectedByPlayerTeam.get(playerTeamKey(row.playerId, row.teamId));
    const teamFixturesByRound = roundsAndFixtures.rounds.map((round) =>
      roundsAndFixtures.fixturesByTeamRound.get(round.id)?.get(teamId) ?? []
    );
    const nextRoundFixtures = teamFixturesByRound[0] ?? [];
    const nextFixture = nearestPlannerFixture(teamFixturesByRound.flat());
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
    const forecastExplanation = buildFantasyForecastExplanation({
      matchesPlayed: projected?.matchesPlayed ?? 0,
      expectedMinutes: nextComponentProjection?.expectedMinutes ?? projected?.expectedMinutes ?? null,
      forecastConfidence: projected?.forecastConfidence ?? null,
      recentFp,
      fixtureDifficulties,
      isStarter: isFpl && row.isStarter === true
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
        expectedMinutes: nextComponentProjection?.expectedMinutes ?? projected?.expectedMinutes ?? null,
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

async function loadLatestFoontasyForecastRevision(prisma: PrismaClient, league: SharedLeagueSeasonOption) {
  const latest = await prisma.foontasyForecast.aggregate({
    where: {
      leagueId: league.leagueId,
      season: league.season,
      sourceVariant: "sports"
    },
    _max: { fetchedAt: true }
  });
  return latest._max.fetchedAt?.toISOString() ?? "no-foontasy";
}

export function buildFplRecentOfficialPoints(
  rows: ReadonlyArray<{ playerId: bigint | null; gameweek: number; points: number; status: string }>,
  limit = 5
) {
  const pointsByPlayerId = new Map<string, number[]>();
  for (const row of rows) {
    if (row.status !== "OFFICIAL" || !row.playerId || !Number.isFinite(row.points)) continue;
    const key = String(row.playerId);
    const points = pointsByPlayerId.get(key) ?? [];
    if (points.length < limit) points.push(row.points);
    pointsByPlayerId.set(key, points);
  }
  return pointsByPlayerId;
}

async function loadLatestFplOfficialScoreRevision(prisma: PrismaClient, contestId: string) {
  const latest = await prisma.fantasyProviderPlayerMatchScore.aggregate({
    where: { contestId, provider: FPL_PROVIDER, status: "OFFICIAL" },
    _max: { fetchedAt: true }
  });
  return latest._max.fetchedAt?.toISOString() ?? "no-fpl-official-scores";
}

type FplOfficialForecastHistoryRow = {
  playerId: bigint | null;
  gameweek: number;
  points: number;
  breakdown?: unknown;
  status: string;
};

type FplOfficialAppearanceSample = {
  bonus: number;
  /** Raw contribution count, retained only for legacy aggregate rows. */
  defensiveContribution: number | null;
  /** Official awarded points from a per-fixture explanation row. */
  defensiveContributionPoints: number | null;
};

/**
 * Builds leakage-safe forecast adjustments from finalized official FPL rows.
 * Per-fixture explanation values take precedence, so double gameweeks remain
 * separate samples; older aggregate-only rows retain a conservative fallback.
 * Bonus is a match-level rank award, so it is learned from the official bonus
 * outcome rather than reconstructed from incomplete third-party BPS inputs.
 * For current per-fixture rows, both bonus and defensive-contribution points
 * come from the official awarded-points explanation. A missing scoring
 * identifier means zero awarded points for that fixture, not missing data.
 * Legacy aggregate rows convert the official raw contribution count using
 * the position-specific 10-CBIT/12-CBIRT threshold. Generic ball recoveries
 * are deliberately ignored in both paths.
 */
export function buildFplOfficialForecastAdjustments(
  rows: ReadonlyArray<FplOfficialForecastHistoryRow>,
  positionsByPlayerId: ReadonlyMap<string, Exclude<FantasyPositionGroup, "UNK">>,
  limit = 5
) {
  const historyLimit = Math.max(1, Math.floor(limit));
  const historyByPlayerId = new Map<string, FplOfficialAppearanceSample[]>();
  for (const row of rows) {
    if (row.status !== "OFFICIAL" || !row.playerId) continue;
    const breakdown = numericRecord(row.breakdown);
    if (!breakdown) continue;
    const key = String(row.playerId);
    const history = historyByPlayerId.get(key) ?? [];
    for (const sample of fplOfficialAppearanceSamples(breakdown)) {
      if (history.length >= historyLimit) break;
      history.push(sample);
    }
    historyByPlayerId.set(key, history);
  }

  const adjustmentsByPlayerId = new Map<string, FplForecastAdjustments>();
  for (const [playerId, history] of historyByPlayerId) {
    const position = positionsByPlayerId.get(playerId);
    const defensiveRule = position === "DEF" || position === "MID" || position === "FWD"
      ? fpl202627Rules.scoring.defensiveContributions[position]
      : null;
    const defensiveRows = defensiveRule
      ? history.filter((row) => row.defensiveContributionPoints !== null || row.defensiveContribution !== null)
      : [];
    adjustmentsByPlayerId.set(playerId, {
      expectedBonusPerAppearance: averageKnown(history.map((row) => row.bonus)),
      expectedDefensiveContributionPointsPerAppearance: defensiveRule ? averageKnown(defensiveRows.map((row) =>
        row.defensiveContributionPoints
          ?? ((row.defensiveContribution ?? 0) >= defensiveRule.threshold ? defensiveRule.points : 0)
      )) : null,
      bonusCoverage: history.length / historyLimit,
      defensiveContributionCoverage: defensiveRule ? defensiveRows.length / historyLimit : position === "GK" ? 1 : 0
    });
  }
  return adjustmentsByPlayerId;
}

function fplOfficialAppearanceSamples(breakdown: Record<string, unknown>): FplOfficialAppearanceSample[] {
  const fixtureBreakdowns = Array.isArray(breakdown.fixture_breakdowns)
    ? breakdown.fixture_breakdowns.flatMap((value) => {
        const fixture = numericRecord(value);
        const stats = numericRecord(fixture?.stats);
        if (!stats) return [];
        const minutes = fplFixtureStatValue(stats.minutes);
        if (minutes === null || minutes <= 0) return [];
        return [{
          bonus: clamp(fplFixtureStatPoints(stats.bonus) ?? 0, 0, fpl202627Rules.scoring.bonus.max),
          defensiveContribution: null,
          defensiveContributionPoints: clamp(
            fplFixtureStatPoints(stats.defensive_contribution) ?? 0,
            0,
            fpl202627Rules.scoring.defensiveContributions.DEF.points
          )
        }];
      })
    : [];
  if (fixtureBreakdowns.length > 0) return fixtureBreakdowns;

  const minutes = finiteNumber(breakdown.minutes);
  const bonus = finiteNumber(breakdown.bonus);
  if (minutes === null || minutes <= 0 || bonus === null) return [];
  return [{
    bonus: clamp(bonus, 0, fpl202627Rules.scoring.bonus.max),
    defensiveContribution: finiteNumber(breakdown.defensive_contribution),
    defensiveContributionPoints: null
  }];
}

function fplFixtureStatValue(value: unknown) {
  const stat = numericRecord(value);
  return finiteNumber(stat?.value);
}

function fplFixtureStatPoints(value: unknown) {
  const stat = numericRecord(value);
  return finiteNumber(stat?.points);
}

function numericRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function numericHistoricalStats(metrics: Record<string, unknown> | undefined) {
  if (!metrics) return {};
  return Object.fromEntries(Object.entries(metrics).flatMap(([key, value]) =>
    typeof value === "number" && Number.isFinite(value) ? [[key, value]] : []
  ));
}

type FantasyContestDelegate = PrismaClient["fantasyContest"];

function fantasyContestClient(prisma: PrismaClient): FantasyContestDelegate {
  const candidate = prisma as unknown as {
    fantasyContest?: FantasyContestDelegate;
    sportsRuFantasyContest?: FantasyContestDelegate;
  };
  return candidate.fantasyContest ?? candidate.sportsRuFantasyContest ?? {
    findFirst: async () => null,
    findMany: async () => [],
    findUnique: async () => null
  } as unknown as FantasyContestDelegate;
}

async function ensureFantasyContest(
  tx: Prisma.TransactionClient,
  input: {
    contestId?: string | null;
    provider: string;
    leagueId: bigint;
    season: string;
    rules: FantasySquadRules;
  }
) {
  const delegate = (tx as unknown as { fantasyContest?: FantasyContestDelegate }).fantasyContest;
  if (!delegate) {
    return { id: input.contestId ?? `test-${input.provider}-${input.leagueId}-${input.season}` };
  }
  if (input.contestId) {
    const existing = await delegate.findUnique({ where: { id: input.contestId }, select: { id: true } });
    if (!existing) throw new Error("Fantasy contest does not exist for the selected provider and league season.");
    return existing;
  }
  if (input.provider === FPL_PROVIDER) {
    const existing = await delegate.findUnique({
      where: { provider_leagueId_season: { provider: FPL_PROVIDER, leagueId: input.leagueId, season: FPL_SEASON } },
      select: { id: true }
    });
    if (!existing) throw new Error("FPL contest is not synchronized yet.");
    return existing;
  }
  return delegate.upsert({
    where: {
      provider_leagueId_season: {
        provider: input.provider,
        leagueId: input.leagueId,
        season: input.season
      }
    },
    update: {
      budgetLimit: input.rules.budgetLimit,
      squadSize: input.rules.squadSize,
      maxPlayersPerTeam: input.rules.maxPlayersPerTeam
    },
    create: {
      provider: input.provider,
      leagueId: input.leagueId,
      season: input.season,
      name: `${input.provider} ${input.leagueId} ${input.season}`,
      budgetLimit: input.rules.budgetLimit,
      squadSize: input.rules.squadSize,
      maxPlayersPerTeam: input.rules.maxPlayersPerTeam
    },
    select: { id: true }
  });
}

export function fantasyPlayerPoolCacheKey(input: {
  provider: string;
  contestId?: string | null;
  leagueId: bigint;
  season: string;
  leagueUpdatedAt: Date;
  startingXiRevision: string;
  foontasyRevision: string;
  contestRevision: string;
  preferenceKey: string;
  historySettingsKey: string;
}) {
  return `${input.provider}:${input.contestId ?? "no-contest"}:${input.leagueId}:${input.season}:${input.leagueUpdatedAt.toISOString()}:${input.startingXiRevision}:${input.foontasyRevision}:${input.contestRevision}:${input.preferenceKey}:${input.historySettingsKey}`;
}

export function fantasyPlayerFeaturePoolCacheKey(
  input: Parameters<typeof fantasyPlayerPoolCacheKey>[0]
) {
  return `features:${fantasyPlayerPoolCacheKey({ ...input, preferenceKey: "shared" })}`;
}

export function fantasyPlayerPoolCacheMetrics() {
  return {
    loadOrder: fantasyPlayerLoadOrderCache.getMetrics(),
    featurePool: fantasyPlayerFeaturePoolCache.getMetrics(),
    scoringOverlay: fantasyPlayerScoringOverlayCache.getMetrics()
  };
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

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#player-identity */
export async function loadFplRosterPriceContext(
  prisma: PrismaClient,
  league: Pick<SharedLeagueSeasonOption, "leagueId" | "season" | "name" | "country">,
  contestId: string | null,
  requestedPlayerIds?: bigint[]
) {
  const priceRows = contestId
    ? await prisma.fantasyPlayerPrice.findMany({
        where: {
          contestId,
          provider: FPL_PROVIDER,
          leagueId: league.leagueId,
          season: FPL_SEASON,
          ...(requestedPlayerIds !== undefined ? { playerId: { in: requestedPlayerIds } } : {})
        },
        select: {
          id: true,
          leagueId: true,
          season: true,
          playerId: true,
          providerPlayerId: true,
          teamId: true,
          playerName: true,
          normalizedName: true,
          teamName: true,
          position: true,
          positionLabel: true,
          sourceKind: true,
          sourceRowIndex: true,
          price: true,
          selectedByPercent: true,
          lastSeenAt: true,
          player: { select: { id: true, name: true, country: true } },
          team: { select: { id: true, name: true } }
        },
        orderBy: { lastSeenAt: "desc" }
      })
    : [];
  const maps = priceRows.length > 0 ? await prisma.providerEntityMap.findMany({
    where: {
      provider: FPL_PROVIDER,
      providerSeason: FPL_SEASON,
      contestId: contestId!,
      providerEntityType: "PLAYER",
      providerEntityId: { in: priceRows.flatMap((row) => row.providerPlayerId ? [row.providerPlayerId] : []) },
      internalEntityType: "PLAYER",
      internalEntityId: { not: null },
      status: "MATCHED"
    },
    select: { providerEntityId: true, internalEntityId: true }
  }) : [];
  const byProviderId = new Map(maps.map((map) => [map.providerEntityId, map.internalEntityId]));
  const priceMaps = priceRows.flatMap((row) => {
    const internalEntityId = row.providerPlayerId ? byProviderId.get(row.providerPlayerId) : null;
    return row.playerId && internalEntityId === String(row.playerId)
      ? [{ providerEntityId: row.id, internalEntityId }]
      : [];
  });
  return {
    priceRows,
    priceMaps,
    rosterOverrides: sportsRuAuthoritativeRosterOverrides(priceRows, priceMaps, league, requestedPlayerIds)
  };
}

async function hasCompletedCoreLeagueMatch(prisma: PrismaClient, league: Pick<SharedLeagueSeasonOption, "leagueId" | "season">) {
  const completed = await prisma.coreMatch.findFirst({
    where: { leagueId: league.leagueId, season: league.season, finished: true, cancelled: false },
    select: { id: true }
  });
  return Boolean(completed);
}

async function loadBaltikaPlayerMetricsByName(prisma: PrismaClient, seasonNames: string[]) {
  const rows = await prisma.playerSnapshot.findMany({
    where: {
      teamImport: {
        status: ImportStatus.PUBLISHED,
        isCurrentPublished: true
      },
      season: {
        name: { in: seasonNames }
      }
    },
    select: {
      normalizedName: true,
      playerName: true,
      teamName: true,
      xg: true,
      xa: true,
      matchesPlayed: true,
      minutesPlayed: true
    },
    orderBy: [{ minutesPlayed: "desc" }, { playerName: "asc" }]
  });

  const grouped = new Map<string, BaltikaPlayerMetric[]>();
  for (const row of rows) {
    const key = row.normalizedName || normalizeSportsRuPlayerName(row.playerName);
    if (!key) continue;
    const metrics = grouped.get(key) ?? [];
    metrics.push({
      xg: row.xg,
      xa: row.xa,
      matchesPlayed: row.matchesPlayed,
      minutesPlayed: row.minutesPlayed,
      teamName: row.teamName
    });
    grouped.set(key, metrics);
  }

  const unique = new Map<string, BaltikaPlayerMetric>();
  for (const [key, metrics] of grouped) {
    const teams = new Set(metrics.map((metric) => metric.teamName));
    if (metrics.length > 1 && teams.size > 1) continue;
    unique.set(key, metrics[0]);
  }

  return unique;
}

/** @spec spec://modules/agents/FEAT-017-squad-workflows#squads */
export async function saveFantasySquad(
  prisma: PrismaClient,
  input: {
    userId: string;
    leagueId: bigint;
    season: string;
    squadId?: string | null;
    name?: string;
    horizonRounds: number;
    selections: FantasySquadSelection[];
    roundPlans?: FantasySquadRoundPlan[];
    roundPlanRoundIds?: string[];
    rules: FantasySquadRules;
    provider?: string;
    contestId?: string | null;
    providerPlaceholders?: FantasyProviderPlaceholder[];
    resetTransferBaseline?: boolean;
    expectedUpdatedAt?: Date;
    expectedSportsPublicationId?: string | null;
    importedPublication?: { tourName?: string; id: string; firstMatchAt: Date };
    publication?: { tourName?: string; id: string; firstMatchAt: Date; baseline: string[]; expectedUpdatedAt: Date; profileId: string };
    providerSquadId?: string;
    strategy?: import("./squad_logic").FantasySquadStrategy;
  },
  transaction?: Prisma.TransactionClient
) {
  const horizonRounds = normalizeFantasyHorizon(input.horizonRounds, input.rules.horizonOptions);
  const name = normalizeFantasySquadName(input.name);
  const save = async (tx: Prisma.TransactionClient) => {
    const provider = input.provider ?? "SPORTS_RU";
    const providerPlaceholders = parseFantasyProviderPlaceholders(input.providerPlaceholders, provider);
    const placeholdersById = new Map(providerPlaceholders.map((placeholder) => [placeholder.playerId, placeholder]));
    const selectionIds = new Set(input.selections.map((selection) => selection.playerId));
    if (selectionIds.size !== input.selections.length || input.selections.some((selection) =>
      !/^\d+$/.test(selection.playerId) && !placeholdersById.has(selection.playerId)
    )) {
      throw new Error("Fantasy squad contains an invalid provider placeholder.");
    }
    const canonicalSelections = input.selections.filter((selection) => !isFantasyProviderPlaceholderPlayerId(selection.playerId));
    const roundPlans = (input.roundPlans ?? createFantasySquadRoundPlans(input.selections)).map((plan) => ({
      ...plan,
      selections: plan.selections.map((selection) => {
        const placeholder = placeholdersById.get(selection.playerId);
        return placeholder ? { ...selection, purchasePrice: placeholder.price } : selection;
      })
    }));
    if (roundPlans.some((plan) => plan.selections.some((selection) =>
      !/^\d+$/.test(selection.playerId) && !placeholdersById.has(selection.playerId)
    ))) {
      throw new Error("Fantasy squad round plan contains an invalid provider placeholder.");
    }
    const usedPlaceholderIds = new Set(
      roundPlans.flatMap((plan) => plan.selections.map((selection) => selection.playerId))
        .filter(isFantasyProviderPlaceholderPlayerId)
    );
    const storedProviderPlaceholders = providerPlaceholders.filter((placeholder) => usedPlaceholderIds.has(placeholder.playerId));
    const contest = await ensureFantasyContest(tx, {
      contestId: input.contestId,
      provider,
      leagueId: input.leagueId,
      season: input.season,
      rules: input.rules
    });
    const selectedPlayerIds = [...new Set(canonicalSelections.map((selection) => selection.playerId))].map(BigInt);
    const sportsSeasons = sportsRuSeasonAliases(input.season);
    const [fotmobRosterRows, sportsRosterRows, fplPriceRows, sportsPositionsByPlayerId] = await Promise.all([
      provider === FPL_PROVIDER || selectedPlayerIds.length === 0
        ? Promise.resolve([] as Array<{ playerId: bigint; teamId: bigint; position: string | null; source: string }>)
        : tx.$queryRaw<Array<{ playerId: bigint; teamId: bigint; position: string | null; source: string }>>(Prisma.sql`
          SELECT
            "player_id" AS "playerId",
            "team_id" AS "teamId",
            "position",
            "source"
          FROM "team_player_seasons"
          WHERE "league_id" = ${input.leagueId}
            AND "season" = ${input.season}
            AND "player_id" IN (${Prisma.join(selectedPlayerIds)})
            AND "active" = TRUE
          FOR SHARE
        `),
      provider === FPL_PROVIDER || selectedPlayerIds.length === 0
        ? Promise.resolve([] as Array<{ playerId: bigint; teamId: bigint; position: string | null }>)
        : tx.$queryRaw<Array<{ playerId: bigint; teamId: bigint; position: string | null }>>(Prisma.sql`
          SELECT
            prices."player_id" AS "playerId",
            prices."team_id" AS "teamId",
            prices."position"
          FROM "fantasy_player_prices" prices
          INNER JOIN "league_season_teams" season_team
            ON season_team."league_id" = ${input.leagueId}
            AND season_team."season" = ${input.season}
            AND season_team."team_id" = prices."team_id"
            AND season_team."active" = TRUE
          WHERE prices."provider" = 'SPORTS_RU'
            AND prices."contest_id" = ${contest.id}
            AND prices."league_id" = ${input.leagueId}
            AND prices."season" IN (${Prisma.join(sportsSeasons)})
            AND prices."player_id" IN (${Prisma.join(selectedPlayerIds)})
            AND prices."team_id" IS NOT NULL
          ORDER BY prices."last_seen_at" DESC
          FOR SHARE OF prices, season_team
        `),
      provider === FPL_PROVIDER
        ? tx.fantasyPlayerPrice.findMany({
            where: { contestId: contest.id, provider: FPL_PROVIDER, playerId: { in: selectedPlayerIds } },
            select: { playerId: true, teamId: true, position: true, price: true },
            orderBy: { lastSeenAt: "desc" }
          })
        : Promise.resolve([] as Array<{ playerId: bigint | null; teamId: bigint | null; position: string | null; price: number }>),
      provider === FPL_PROVIDER
        ? Promise.resolve(new Map<string, string>())
        : loadSportsRuFantasyPositionsByPlayerId(tx, {
            leagueId: input.leagueId,
            season: input.season,
            contestId: contest.id
          })
    ]);
    const fplRosterByPlayerId = new Map(
      fplPriceRows
        .filter((row) => row.playerId && row.teamId)
        .map((row) => [String(row.playerId), { playerId: row.playerId!, teamId: row.teamId!, position: row.position }] as const)
    );
    const rosterByPlayerId = provider === FPL_PROVIDER
      ? fplRosterByPlayerId
      : authoritativeFantasyRosterByPlayerId(fotmobRosterRows, sportsRosterRows);
    if (selectedPlayerIds.length !== canonicalSelections.length || rosterByPlayerId.size !== selectedPlayerIds.length) {
      throw new Error("Fantasy squad contains a player who is no longer active in the selected league and season.");
    }
    const positionByPlayerId = new Map(
      canonicalSelections.map((selection) => [
        selection.playerId,
        (provider === FPL_PROVIDER
          ? fplPriceRows.find((row) => String(row.playerId) === selection.playerId)?.position
          : sportsPositionsByPlayerId.get(selection.playerId))
        ?? rosterByPlayerId.get(selection.playerId)?.position
        ?? null
      ])
    );
    if (canonicalSelections.some((selection) => normalizeFantasyPosition(positionByPlayerId.get(selection.playerId)) === "UNK")) {
      throw new Error("Fantasy squad contains a player without an authoritative fantasy position.");
    }
    const resolvedPool = input.selections.map((selection) => {
      const placeholder = placeholdersById.get(selection.playerId);
      if (placeholder) {
        return fantasyProviderPlaceholderPlannerPlayer(placeholder, String(input.leagueId), horizonRounds);
      }
      const position = positionByPlayerId.get(selection.playerId)!;
      const teamId = String(rosterByPlayerId.get(selection.playerId)!.teamId);
      return {
        id: selection.playerId,
        playerId: selection.playerId,
        teamId,
        name: `Player ${selection.playerId}`,
        teamName: `Team ${teamId}`,
        leagueName: String(input.leagueId),
        position,
        positionGroup: normalizeFantasyPosition(position),
        price: selection.purchasePrice ?? 0,
        priceSource: provider === FPL_PROVIDER ? "FPL" as const : "ESTIMATED" as const,
        predictedFp: null,
        valueScore: 0,
        roundPoints: [],
        fixtures: [],
        fixtureDifficulties: []
      };
    });
    const resolvedSummary = summarizeFantasySquad(resolvedPool, input.selections, input.rules, horizonRounds);
    if (resolvedSummary.violations.length > 0) {
      throw new Error(`Fantasy squad changed during save: ${resolvedSummary.violations[0]}`);
    }
    const bank = resolvedSummary.bank;
    let squad: { id: string; name: string };
    if (input.squadId) {
      const ownedSquad = await tx.userFantasySquad.findFirst({
        where: {
          id: input.squadId,
          userId: input.userId,
          provider,
          contestId: contest.id,
          leagueId: input.leagueId,
          season: input.season
        },
        select: { id: true, updatedAt: true, filters: true, players: { select: { playerId: true } } }
      });
      if (!ownedSquad) throw new Error("Fantasy squad does not belong to the selected user, league, and season.");
      const publication = input.publication;
      if (input.expectedSportsPublicationId !== undefined &&
          input.expectedSportsPublicationId !== sportsPublicationId(ownedSquad.filters)) {
        throw new Error("SPORTS_PUBLICATION_CHANGED");
      }
      const transferBaselinePlayerIds = input.publication?.baseline ?? resolveFantasySquadTransferBaseline({
        stored: fantasySquadTransferBaselineFromFilters(ownedSquad.filters),
        previousPlayerIds: (ownedSquad.players ?? []).map((player) => String(player.playerId)),
        nextPlayerIds: input.selections.map((selection) => selection.playerId),
        squadSize: input.rules.squadSize,
        reset: input.resetTransferBaseline === true
      });
      squad = await tx.userFantasySquad.update({
        where: {
          id: ownedSquad.id, updatedAt: publication?.expectedUpdatedAt ?? input.expectedUpdatedAt ?? ownedSquad.updatedAt,
          ...(publication ? { user: { externalProfiles: { some: { provider: "SPORTS_RU", providerUserId: publication.profileId } } } } : {})
        },
        data: {
          name,
          budgetLimit: input.rules.budgetLimit,
          bank,
          horizonRounds,
          filters: fantasySquadFiltersPayload({
            previousFilters: ownedSquad.filters,
            sportsPublicationId: (publication ?? input.importedPublication)?.id,
            sportsPublicationTour: (publication ?? input.importedPublication)?.tourName,
            sportsPreviousRoundIds: publication ? fantasySquadRoundIdsFromFilters(ownedSquad.filters) : undefined,
            sportsPublicationAt: (publication ?? input.importedPublication)?.firstMatchAt.toISOString(),
            providerSquadId: input.providerSquadId,
            strategy: input.strategy,
            roundPlans,
            providerPlaceholders: storedProviderPlaceholders,
            roundPlanRoundIds: normalizeFantasySquadRoundIds(input.roundPlanRoundIds),
            transferBaselinePlayerIds
          })
        },
        select: { id: true, name: true }
      });
    } else {
      const transferBaselinePlayerIds = resolveFantasySquadTransferBaseline({
        stored: null,
        previousPlayerIds: [],
        nextPlayerIds: input.selections.map((selection) => selection.playerId),
        squadSize: input.rules.squadSize,
        reset: input.resetTransferBaseline === true
      });
      squad = await tx.userFantasySquad.create({
        data: {
          userId: input.userId,
          provider,
          contestId: contest.id,
          leagueId: input.leagueId,
          season: input.season,
          name,
          budgetLimit: input.rules.budgetLimit,
          bank,
          horizonRounds,
          filters: fantasySquadFiltersPayload({
            sportsPublicationId: input.importedPublication?.id,
            sportsPublicationTour: input.importedPublication?.tourName,
            sportsPublicationAt: input.importedPublication?.firstMatchAt.toISOString(),
            strategy: input.strategy,
            providerSquadId: input.providerSquadId,
            roundPlans,
            providerPlaceholders: storedProviderPlaceholders,
            roundPlanRoundIds: normalizeFantasySquadRoundIds(input.roundPlanRoundIds),
            transferBaselinePlayerIds
          })
        },
        select: { id: true, name: true }
      });
    }

    await tx.userFantasySquadPlayer.deleteMany({ where: { squadId: squad.id } });
    await tx.userFantasySquadPlayer.createMany({
      data: input.selections.flatMap((selection, index) => {
        if (isFantasyProviderPlaceholderPlayerId(selection.playerId)) return [];
        return [{
          squadId: squad.id,
          playerId: BigInt(selection.playerId),
          teamId: rosterByPlayerId.get(selection.playerId)!.teamId,
          position: positionByPlayerId.get(selection.playerId)!,
          isStarter: selection.isStarter,
          isLocked: selection.isLocked,
          isCaptain: selection.isCaptain,
          isViceCaptain: selection.isViceCaptain,
          slotIndex: selection.slotIndex ?? index,
          purchasePrice: selection.purchasePrice
        }];
      })
    });

    return squad;
  };
  return transaction ? save(transaction) : prisma.$transaction(save);
}

export function authoritativeFantasyRosterByPlayerId<T extends {
  playerId: bigint;
  teamId: bigint;
  position: string | null;
  source?: string | null;
}>(fotmobRows: T[], sportsRows: T[]) {
  const rosterByPlayerId = new Map(fotmobRows.map((row) => [String(row.playerId), row]));
  const protectedPlayerIds = new Set(
    fotmobRows
      .filter((row) => row.source === OFFICIAL_TRANSFER_ROSTER_SOURCE)
      .map((row) => String(row.playerId))
  );
  const sportsPlayerIds = new Set<string>();
  for (const row of sportsRows) {
    const playerId = String(row.playerId);
    if (sportsPlayerIds.has(playerId) || protectedPlayerIds.has(playerId)) continue;
    sportsPlayerIds.add(playerId);
    rosterByPlayerId.set(playerId, row);
  }
  return rosterByPlayerId;
}

export function fantasySquadRoundPlansFromFilters(
  filters: unknown,
  fallbackSelections: FantasySquadSelection[],
  playersById?: ReadonlyMap<string, FantasyPlannerPlayer>
) {
  const fallback = createFantasySquadRoundPlans(fallbackSelections);
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return fallback;
  const rawPlans = (filters as { roundPlans?: unknown }).roundPlans;
  if (!Array.isArray(rawPlans)) return fallback;

  return fallback.map((fallbackPlan, roundOffset) => {
    const raw = rawPlans.find((item) => item && typeof item === "object" && !Array.isArray(item) && Number((item as { roundOffset?: unknown }).roundOffset) === roundOffset);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallbackPlan;
    const rawSelections = Array.isArray((raw as { selections?: unknown }).selections) ? (raw as { selections: unknown[] }).selections : [];
    const seen = new Set<string>();
    const selections = rawSelections.flatMap((item, index): FantasySquadSelection[] => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const record = item as Record<string, unknown>;
      const playerId = typeof record.playerId === "string" && isFantasySquadPlayerId(record.playerId) ? record.playerId : null;
      if (!playerId || seen.has(playerId) || (playersById && !playersById.has(playerId))) return [];
      seen.add(playerId);
      const purchasePrice = Number(record.purchasePrice);
      return [{
        playerId,
        isStarter: record.isStarter !== false,
        isLocked: record.isLocked === true,
        isCaptain: record.isCaptain === true,
        isViceCaptain: record.isViceCaptain === true,
        slotIndex: Number.isInteger(Number(record.slotIndex)) ? Math.max(0, Number(record.slotIndex)) : index,
        purchasePrice: Number.isFinite(purchasePrice) ? purchasePrice : null
      }];
    });
    return {
      roundOffset,
      linkedToPrevious: roundOffset > 0 && (raw as { linkedToPrevious?: unknown }).linkedToPrevious !== false,
      selections: selections.length > 0 || fallbackSelections.length === 0 ? selections : fallbackPlan.selections
    };
  });
}

export function fantasySquadTransferBaselineFromFilters(filters: unknown): string[] | null {
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return null;
  const raw = (filters as { transferBaselinePlayerIds?: unknown }).transferBaselinePlayerIds;
  if (!Array.isArray(raw)) return null;
  const ids = [...new Set(raw.filter((value): value is string => typeof value === "string" && value.trim().length > 0))];
  return ids.length > 0 ? ids : null;
}

export function resolveFantasySquadTransferBaseline(input: {
  stored: string[] | null;
  previousPlayerIds: string[];
  nextPlayerIds: string[];
  squadSize: number;
  reset?: boolean;
}) {
  if (input.reset) return uniquePlayerIds(input.nextPlayerIds);
  if (input.stored && input.stored.length > 0) return uniquePlayerIds(input.stored);
  if (input.previousPlayerIds.length === input.squadSize) return uniquePlayerIds(input.previousPlayerIds);
  if (input.nextPlayerIds.length === input.squadSize) return uniquePlayerIds(input.nextPlayerIds);
  return uniquePlayerIds(input.nextPlayerIds);
}

function uniquePlayerIds(values: string[]) {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#data */
export function fantasySquadFiltersPayload(input: {
  sportsPublicationId?: string;
  sportsPublicationAt?: string;
  sportsPreviousRoundIds?: string[];
  sportsPublicationTour?: string;
  providerSquadId?: string;
  previousFilters?: unknown;
  strategy?: import("./squad_logic").FantasySquadStrategy;
  roundPlans: FantasySquadRoundPlan[];
  providerPlaceholders: FantasyProviderPlaceholder[];
  roundPlanRoundIds: string[];
  transferBaselinePlayerIds: string[];
}) {
  const previousFilters = input.previousFilters && typeof input.previousFilters === "object" && !Array.isArray(input.previousFilters)
    ? { ...input.previousFilters as Prisma.InputJsonObject } : {};
  delete previousFilters.transferBaselinePlayerIds;
  return {
    ...previousFilters,
    ...(input.sportsPublicationId ? { sportsPublicationId: input.sportsPublicationId, sportsPublicationAt: input.sportsPublicationAt, sportsPublicationTour: input.sportsPublicationTour } : {}),
    ...(input.sportsPreviousRoundIds ? { sportsPreviousRoundIds: input.sportsPreviousRoundIds } : {}),
    ...(input.strategy ? { strategy: input.strategy } : {}),
    ...(input.providerSquadId ? { globalStrategyBinding: { providerSquadId: input.providerSquadId } } : {}),
    roundPlans: input.roundPlans,
    providerPlaceholders: input.providerPlaceholders,
    roundPlanRoundIds: input.roundPlanRoundIds,
    ...(input.transferBaselinePlayerIds.length > 0 ? { transferBaselinePlayerIds: input.transferBaselinePlayerIds } : {})
  };
}

export function sportsPublicationId(filters: unknown) {
  const id = (filters as { sportsPublicationId?: unknown } | null)?.sportsPublicationId;
  return typeof id === "string" ? id : null;
}

function savedFantasySquadTransferState(filters: unknown, openingFreeTransfers: number | null) {
  const value = filters && typeof filters === "object" ? (filters as { strategy?: unknown }).strategy : null;
  const strategy: import("./squad_logic").FantasySquadStrategy = value === "GLOBAL_AUTO" || value === "reliable" || value === "upside" ? value : "balanced";
  return {
    strategy,
    sportsPublicationId: sportsPublicationId(filters),
    sportsPublicationTour: typeof (filters as { sportsPublicationTour?: unknown } | null)?.sportsPublicationTour === "string" ? (filters as { sportsPublicationTour: string }).sportsPublicationTour : undefined,
    sportsPreviousRoundIds: normalizeFantasySquadRoundIds((filters as { sportsPreviousRoundIds?: unknown } | null)?.sportsPreviousRoundIds),
    transferBaselinePlayerIds: fantasySquadTransferBaselineFromFilters(filters),
    openingFreeTransfers
  };
}

export async function loadOpeningFreeTransfers(
  prisma: Pick<Prisma.TransactionClient, "fantasyUserGameweekState">,
  input: { userId: string; provider: string; contestId: string | null }
) {
  if (input.provider !== FPL_PROVIDER || !input.contestId) return null;
  const state = await prisma.fantasyUserGameweekState.findFirst({
    where: { userId: input.userId, contestId: input.contestId, provider: FPL_PROVIDER },
    orderBy: { gameweek: "desc" },
    select: { bankedFreeTransfers: true }
  });
  return state?.bankedFreeTransfers ?? fpl202627Rules.initialFreeTransfers;
}

export function fantasySquadRoundIdsFromFilters(filters: unknown) {
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return [];
  return normalizeFantasySquadRoundIds((filters as { roundPlanRoundIds?: unknown }).roundPlanRoundIds);
}

export function fantasySquadRoundShift(storedRoundIds: string[], currentRoundIds: string[]) {
  const currentRoundId = currentRoundIds[0];
  if (!currentRoundId || storedRoundIds.length === 0 || storedRoundIds[0] === currentRoundId) return 0;

  const exactIndex = storedRoundIds.indexOf(currentRoundId);
  if (exactIndex > 0) return exactIndex;

  const storedRoundNumber = fantasyRoundNumber(storedRoundIds[0]);
  const currentRoundNumber = fantasyRoundNumber(currentRoundId);
  if (storedRoundNumber === null || currentRoundNumber === null || currentRoundNumber <= storedRoundNumber) return 0;
  return currentRoundNumber - storedRoundNumber;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
export function rolloverFantasySquadRoundPlans(input: {
  plans: FantasySquadRoundPlan[];
  shift: number;
  fallbackSelections: FantasySquadSelection[];
  pool: FantasyPlannerPlayer[];
  rules: FantasySquadRules;
}) {
  const plans = input.plans.length > 0 ? input.plans : createFantasySquadRoundPlans(input.fallbackSelections);
  const shift = Math.max(0, Math.floor(input.shift));
  if (shift === 0) return plans.map(cloneFantasySquadRoundPlan);

  const validate = (selections: FantasySquadSelection[]) =>
    validateFantasySquadForSave({ pool: input.pool, selections, rules: input.rules, horizon: 1 });
  const preferredStartIndex = Math.min(shift, plans.length - 1);
  const startCandidates = [
    ...plans.slice(0, preferredStartIndex + 1).reverse(),
    ...plans.slice(preferredStartIndex + 1),
    { roundOffset: 0, linkedToPrevious: false, selections: input.fallbackSelections }
  ];
  const validStart = startCandidates
    .map((plan) => validate(plan.selections))
    .find((result) => result.ok);
  const startSelections = validStart?.ok ? validStart.selections : [];
  const rolled = createFantasySquadRoundPlans(startSelections);
  const budget = fantasyTransferBudget(input.rules);
  let availableTransfers = budget.perRound;

  for (let roundOffset = 1; roundOffset < rolled.length; roundOffset += 1) {
    availableTransfers = budget.byRound?.[roundOffset] ?? availableTransfers;
    const sourceIndex = roundOffset + shift;
    if (sourceIndex >= plans.length) {
      rolled[roundOffset].selections = rolled[roundOffset - 1].selections.map((selection) => ({ ...selection }));
      availableTransfers = nextBankedTransfers(availableTransfers, 0, budget);
      continue;
    }

    const sourcePlan = plans[sourceIndex];
    const validated = validate(sourcePlan.selections);
    const previousSelections = rolled[roundOffset - 1].selections;
    const transferCount = validated.ok ? countFantasySquadTransfers(previousSelections, validated.selections) : Number.POSITIVE_INFINITY;
    if (!validated.ok || transferCount > availableTransfers) {
      rolled[roundOffset].selections = previousSelections.map((selection) => ({ ...selection }));
      rolled[roundOffset].linkedToPrevious = true;
      availableTransfers = nextBankedTransfers(availableTransfers, 0, budget);
      continue;
    }
    availableTransfers = nextBankedTransfers(availableTransfers, transferCount, budget);

    rolled[roundOffset] = {
      roundOffset,
      linkedToPrevious: sourcePlan.linkedToPrevious,
      selections: validated.selections.map((selection) => ({ ...selection }))
    };
  }

  return rolled;
}

function normalizeFantasySquadRoundIds(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim().slice(0, 128))
    .slice(0, 5);
}

function fantasyRoundNumber(roundId: string) {
  const match = roundId.match(/^(?:round:|fpl:event:|sports-ru:tour:|[a-z0-9-]+:round:)(\d+)(?::|$)/i);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : null;
}

function cloneFantasySquadRoundPlan(plan: FantasySquadRoundPlan): FantasySquadRoundPlan {
  return {
    ...plan,
    selections: plan.selections.map((selection) => ({ ...selection }))
  };
}

export function normalizeFantasySquadName(value: string | null | undefined, fallback = "My squad") {
  const normalized = value?.replace(/\s+/g, " ").trim() || fallback;
  return normalized.slice(0, maxFantasySquadNameLength).trim() || fallback;
}

export function defaultFantasySquadNameForUser(user: { name?: string | null; email?: string | null }) {
  const displayName = user.name?.replace(/\s+/g, " ").trim()
    || user.email?.split("@", 1)[0]?.replace(/\s+/g, " ").trim()
    || "User";
  const suffix = " squad";
  const stem = displayName.slice(0, maxFantasySquadNameLength - suffix.length).trimEnd() || "User";
  return `${stem}${suffix}`;
}

export function uniqueFantasySquadName(existingNames: Iterable<string>, requestedName: string | null | undefined) {
  const baseName = normalizeFantasySquadName(requestedName);
  const used = new Set([...existingNames].map((name) => normalizeFantasySquadName(name).toLocaleLowerCase()));
  if (!used.has(baseName.toLocaleLowerCase())) return baseName;

  for (let index = 2; index < 10_000; index += 1) {
    const suffix = ` (${index})`;
    const stem = baseName.slice(0, Math.max(1, maxFantasySquadNameLength - suffix.length)).trimEnd();
    const candidate = `${stem}${suffix}`;
    if (!used.has(candidate.toLocaleLowerCase())) return candidate;
  }

  return `${baseName.slice(0, maxFantasySquadNameLength - 14)} ${Date.now()}`;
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

export function friendAlternativeScoringModel(
  baseModel: ActiveScoringModel,
  preference: UserScoringFormulaPreference | null | undefined
): ActiveScoringModel {
  const personalEnabled = Boolean(
    preference?.alternativeFormulaEnabled &&
    [
      preference.alternativeFormulaGk,
      preference.alternativeFormulaDef,
      preference.alternativeFormulaMid,
      preference.alternativeFormulaFwd
    ].some((formula) => formula?.trim())
  );
  const formula = (personal: string | null | undefined, fallback: string) =>
    personalEnabled ? personal?.trim() || fallback : fallback;

  return {
    ...baseModel,
    alternativeFormulaGk: formula(preference?.alternativeFormulaGk, friendAlternativeFormulaDefaults.alternativeFormulaGk),
    alternativeFormulaDef: formula(preference?.alternativeFormulaDef, friendAlternativeFormulaDefaults.alternativeFormulaDef),
    alternativeFormulaMid: formula(preference?.alternativeFormulaMid, friendAlternativeFormulaDefaults.alternativeFormulaMid),
    alternativeFormulaFwd: formula(preference?.alternativeFormulaFwd, friendAlternativeFormulaDefaults.alternativeFormulaFwd),
    alternativeFormulaEnabled: true
  };
}

export function resolvedExpectedProjectionConfig(model: ActiveScoringModel) {
  const parsed = parseProjectionFormulaConfig(model.projectionFormulaConfig, expectedProjectionFormulaConfig).config;
  if (model.projectionFormulaConfig || !model.customFormulaEnabled) return parsed;

  return {
    ...parsed,
    scoreByPosition: {
      GK: model.customFormulaGk?.trim() || model.customFormula?.trim() || parsed.scoreByPosition.GK,
      DEF: model.customFormulaDef?.trim() || model.customFormula?.trim() || parsed.scoreByPosition.DEF,
      MID: model.customFormulaMid?.trim() || model.customFormula?.trim() || parsed.scoreByPosition.MID,
      FWD: model.customFormulaFwd?.trim() || model.customFormula?.trim() || parsed.scoreByPosition.FWD
    }
  };
}

export function resolvedAlternativeProjectionConfig(preference: UserScoringFormulaPreference | null | undefined) {
  const parsed = parseProjectionFormulaConfig(
    preference?.alternativeProjectionFormulaConfig,
    friendAltProjectionFormulaConfig
  ).config;
  if (preference?.alternativeProjectionFormulaConfig || !preference?.alternativeFormulaEnabled) return parsed;

  return {
    ...parsed,
    scoreByPosition: {
      GK: preference.alternativeFormulaGk?.trim() || parsed.scoreByPosition.GK,
      DEF: preference.alternativeFormulaDef?.trim() || parsed.scoreByPosition.DEF,
      MID: preference.alternativeFormulaMid?.trim() || parsed.scoreByPosition.MID,
      FWD: preference.alternativeFormulaFwd?.trim() || parsed.scoreByPosition.FWD
    }
  };
}

async function loadProjectedPlayerRows(
  prisma: PrismaClient,
  userId: string,
  league: SharedLeagueSeasonOption,
  history: ResolvedFantasyHistory,
  playerIds?: bigint[],
  deferFormulaProjections = false,
  rosterOverrides: SharedRosterOverride[] = [],
  ignoreStarterFlags = false,
  includeHistoricalOpponentFactors = false
) {
  const [modelBundle, preference] = await Promise.all([
    getActiveScoringModelBundleForSource("MACHETE", prisma),
    prisma.userScoringPreference.findUnique({ where: { userId_modelSource: { userId, modelSource: "MACHETE" } } })
  ]);
  const readTimeScoringModel = friendAlternativeScoringModel(modelBundle.model, preference);
  const expectedProjectionConfig = resolvedExpectedProjectionConfig(modelBundle.model);
  const alternativeProjectionConfig = resolvedAlternativeProjectionConfig(preference);
  const baseModelVersion = `${modelBundle.identity.configuredModelSource}:${modelBundle.identity.configuredModelId ?? "built-in"}:v${modelBundle.identity.configuredModelVersion}`;
  const readContext = createSharedMacheteReadContext();
  const projectionLeagueIds = [...new Set(history.projectionScopes.map((scope) => scope.leagueId))];
  const historicalOpponentFactors = !deferFormulaProjections && includeHistoricalOpponentFactors
    ? loadHistoricalOpponentFactors(prisma, projectionLeagueIds).catch((error: unknown) => {
        opponentForecastLogger.warn("Historical opponent factors are unavailable.", {
          leagueId: String(league.leagueId),
          error: error instanceof Error ? error.message : String(error)
        });
        return undefined;
      })
    : Promise.resolve(undefined);
  const [rawRows, rawFriendRows, calibration] = await Promise.all([
    loadSharedMachetePlayerRows(prisma, {
      scopes: history.historyScopes,
      rosterScopes: history.rosterScopes,
      matchWindow: history.matchWindow,
      combineTeamCompetitions: true,
      fallbackToRecentPlayerHistory: history.includePlayerHistory,
      fallbackToRecentClubHistory: true,
      scoringModel: modelBundle.model,
      playerIds,
      rosterOverrides,
      ignoreStarterFlags,
      readContext
    }),
    deferFormulaProjections
      ? Promise.resolve([])
      : historicalOpponentFactors.then((factors) => loadSharedMachetePlayerRows(prisma, {
          scopes: history.projectionScopes,
          rosterScopes: history.rosterScopes,
          matchWindow: { kind: "days", days: 365 },
          combineTeamCompetitions: true,
          fallbackToRecentPlayerHistory: false,
          fallbackToRecentClubHistory: true,
          fallbackLeagueIds: projectionLeagueIds,
          scoringModel: modelBundle.model,
          playerIds,
          rosterOverrides,
          ignoreStarterFlags,
          historicalOpponentFactors: factors,
          readContext
        })),
    loadFantasyProjectionCalibration(prisma, {
      leagueId: league.leagueId,
      currentSeason: league.season,
      scoringModel: modelBundle.model,
      modelCacheKey: `${baseModelVersion}:${modelBundle.identity.configuredModelUpdatedAt?.toISOString() ?? "built-in"}`
    })
  ]);
  const archivedRows = await addArchivedPlayerSeasonMetrics(
    prisma,
    deferFormulaProjections ? rawRows : [...rawRows, ...rawFriendRows],
    league
  );
  const rows = archivedRows.slice(0, rawRows.length);
  const friendRows = deferFormulaProjections ? rawFriendRows : archivedRows.slice(rawRows.length);

  return {
    calculatedAt: new Date().toISOString(),
    modelVersion: calibration
      ? `${baseModelVersion}+${FANTASY_PROJECTION_CALIBRATION.featureVersion}@${calibration.trainingSeason}`
      : `${baseModelVersion}+uncalibrated`,
    calibration,
    scoringModel: readTimeScoringModel,
    standardExpected: !modelBundle.model.projectionFormulaConfig && !modelBundle.model.customFormulaEnabled,
    standardAlt: !usesPersonalSquadAlt(preference),
    expectedProjectionConfig,
    alternativeProjectionConfig,
    friendRows: friendRows.map((row) => {
      const { teamId, playerId } = fantasyPlannerSharedRowIdentity(row.id);
      return { ...row, teamId, playerId };
    }),
    rows: rows.map((row) => {
      const { teamId, playerId } = fantasyPlannerSharedRowIdentity(row.id);
      return {
        ...row,
        teamId,
        playerId
      };
    })
  };
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#league-translation */
async function addArchivedPlayerSeasonMetrics(
  prisma: PrismaClient,
  rows: SharedMachetePlayerRow[],
  league: SharedLeagueSeasonOption
) {
  if (rows.length === 0) return rows;
  const identities = rows.map((row) => fantasyPlannerSharedRowIdentity(row.id));
  const playerIds = [...new Set(identities.map((identity) => identity.playerId))]
    .filter((value) => /^\d+$/.test(value))
    .map(BigInt);
  const [archives, currentStats, teamStatRows] = await Promise.all([
    prisma.playerSeasonArchive.findMany({
      where: {
        playerId: { in: playerIds },
        season: { lt: league.season },
        aggregateScope: "LEAGUE"
      },
      orderBy: [{ season: "desc" }, { fetchedAt: "desc" }]
    }),
    prisma.matchPlayerStat.findMany({
      where: {
        playerId: { in: playerIds },
        match: { leagueId: league.leagueId, season: league.season }
      },
      select: { playerId: true, matchId: true, minutes: true, xg: true, xa: true, goals: true, assists: true }
    }),
    prisma.matchPlayerStat.findMany({
      where: {
        teamId: { in: [...new Set(identities.map((identity) => identity.teamId))].filter((value) => /^\d+$/.test(value)).map(BigInt) },
        match: { leagueId: league.leagueId, season: league.season }
      },
      select: { teamId: true, matchId: true }
    })
  ]);
  const archivesByPlayer = new Map<string, typeof archives>();
  for (const archive of archives) {
    const key = String(archive.playerId);
    const values = archivesByPlayer.get(key) ?? [];
    values.push(archive);
    archivesByPlayer.set(key, values);
  }
  const currentByPlayer = new Map<string, { minutes: number; xg: number; xa: number; appearances: Set<string> }>();
  for (const stat of currentStats) {
    const key = String(stat.playerId);
    const current = currentByPlayer.get(key) ?? { minutes: 0, xg: 0, xa: 0, appearances: new Set<string>() };
    current.minutes += Math.max(0, stat.minutes ?? 0);
    current.xg += Math.max(0, stat.xg ?? stat.goals ?? 0);
    current.xa += Math.max(0, stat.xa ?? stat.assists ?? 0);
    if ((stat.minutes ?? 0) > 0 || stat.xg !== null || stat.xa !== null) current.appearances.add(String(stat.matchId));
    currentByPlayer.set(key, current);
  }
  const statMatchesByTeam = new Map<string, Set<string>>();
  for (const stat of teamStatRows) {
    if (!stat.teamId) continue;
    const key = String(stat.teamId);
    const matches = statMatchesByTeam.get(key) ?? new Set<string>();
    matches.add(String(stat.matchId));
    statMatchesByTeam.set(key, matches);
  }

  return rows.map((row) => {
    const identity = fantasyPlannerSharedRowIdentity(row.id);
    const options = archivesByPlayer.get(identity.playerId) ?? [];
    const archive = preferredArchivedSeason(options, identity.teamId, league.leagueId);
    if (!archive || !archive.appearances || archive.appearances <= 0) return row;
    const current = currentByPlayer.get(identity.playerId);
    return {
      ...row,
      rawMetrics: {
        ...(row.rawMetrics ?? {}),
        current_season_minutes: current?.minutes ?? 0,
        current_season_appearances: current?.appearances.size ?? 0,
        current_season_xg: current?.xg ?? 0,
        current_season_xa: current?.xa ?? 0,
        current_team_stat_matches: statMatchesByTeam.get(identity.teamId)?.size ?? 0,
        archive_prior_season: archive.season,
        archive_prior_league_id: Number(archive.leagueId),
        archive_prior_team_id: Number(archive.teamId),
        archive_prior_appearances: archive.appearances,
        archive_prior_minutes: archive.minutes,
        archive_prior_goals: archive.goals,
        archive_prior_assists: archive.assists,
        archive_prior_team_matches: archive.teamMatches,
        archive_prior_same_team: String(archive.teamId) === identity.teamId ? 1 : 0,
        archive_tier_factor: leagueAttackTranslationFactor(archive.leagueId, league.leagueId)
      }
    };
  });
}

export function preferredArchivedSeason<T extends {
  season: string;
  teamId: bigint;
  leagueId: bigint;
  appearances: number | null;
}>(options: T[], currentTeamId: string, currentLeagueId: bigint) {
  const latestSeason = options.find((candidate) => (candidate.appearances ?? 0) > 0)?.season;
  if (!latestSeason) return null;
  const latest = options.filter((candidate) => candidate.season === latestSeason && (candidate.appearances ?? 0) > 0);
  const feederLeagueId = feederLeagueIdFor(currentLeagueId);
  const sameClub = (candidate: T) => String(candidate.teamId) === currentTeamId;
  return (
    latest.find((candidate) => candidate.leagueId === currentLeagueId && sameClub(candidate)) ??
    latest.find((candidate) => candidate.leagueId === currentLeagueId) ??
    latest.find((candidate) => candidate.leagueId === feederLeagueId && sameClub(candidate)) ??
    latest.find((candidate) => candidate.leagueId === feederLeagueId) ??
    latest
      .filter(sameClub)
      .sort((left, right) => (right.appearances ?? 0) - (left.appearances ?? 0))[0] ??
    [...latest].sort((left, right) => (right.appearances ?? 0) - (left.appearances ?? 0))[0] ??
    null
  );
}

export function fantasyPlannerSharedRowIdentity(rowId: string) {
  const parts = rowId.split(":");
  return parts[0] === "combined"
    ? { teamId: parts[1] ?? "", playerId: parts[2] ?? "" }
    : { teamId: parts[2] ?? "", playerId: parts[3] ?? "" };
}

export function configuredFantasyProjectionEngine(envValue = process.env.FANTASY_PROJECTION_ENGINE): FantasyProjectionEngine {
  return envValue?.trim().toLowerCase() === "legacy" ? "LEGACY_RIDGE19_V1" : "COMPONENT_XFP_V1";
}

function emptyComponentProjectionIndex(): ComponentProjectionIndex {
  return {
    byFixturePlayer: new Map(),
    formulaMetricsByFixturePlayer: new Map(),
    errorsByFixtureTeam: new Map()
  };
}

function nearestPlannerFixture(fixtures: PlannerFixture[]) {
  return fixtures.reduce<PlannerFixture | null>(
    (nearest, fixture) => !nearest || comparePlannerFixtures(fixture, nearest) < 0 ? fixture : nearest,
    null
  );
}

export function fixtureFormulaMetrics(
  rawMetrics: Record<string, unknown> | undefined,
  fixture: PlannerFixture | null,
  now = new Date()
): Record<string, unknown> {
  return assignFixtureFormulaMetrics({ ...(rawMetrics ?? {}) }, fixture, now);
}

function assignFixtureFormulaMetrics(
  metrics: Record<string, unknown>,
  fixture: PlannerFixture | null,
  now = new Date()
) {
  const oddsAgeHours = fixture?.oddsFetchedAt
    ? Math.max(0, (now.getTime() - fixture.oddsFetchedAt.getTime()) / (60 * 60 * 1_000))
    : 0;
  const oddsAvailable = fixture?.teamOver15Probability !== null && fixture?.teamOver15Probability !== undefined &&
    fixture.cleanSheetProbability !== null && fixture.cleanSheetProbability !== undefined;

  return Object.assign(metrics, {
    fixture_team_over_1_5_probability: fixture?.teamOver15Probability ?? 0,
    fixture_clean_sheet_probability: fixture?.cleanSheetProbability ?? 0,
    fixture_bookmaker_odds_available: oddsAvailable ? 1 : 0,
    fixture_bookmaker_odds_age_hours: oddsAvailable ? oddsAgeHours : 0,
    fixture_projected_xg: fixture?.projectedXg ?? 0,
    fixture_projected_xga: fixture?.projectedXga ?? 0,
    next_projected_xg: fixture?.projectedXg ?? 0,
    next_projected_xga: fixture?.projectedXga ?? 0,
    next_fixture_count: fixture ? 1 : 0,
    next_is_home: fixture?.side === "H" ? 1 : 0,
    next_is_away: fixture?.side === "A" ? 1 : 0
  });
}

type CachedComponentFormulaMetrics = {
  projection: PlayerFixtureProjection;
  fixture: PlannerFixture | null;
  metrics: Record<string, unknown>;
};

type CachedComponentFormulaMetricsWithoutExtra = {
  byFixture: WeakMap<PlannerFixture, Record<string, unknown>>;
  withoutFixture?: Record<string, unknown>;
};

const componentFormulaMetricsByExtraMetrics = new WeakMap<Record<string, unknown>, CachedComponentFormulaMetrics>();
const componentFormulaMetricsWithoutExtra = new WeakMap<PlayerFixtureProjection, CachedComponentFormulaMetricsWithoutExtra>();
const materializedComponentFormulaMetrics = new WeakSet<Record<string, unknown>>();

export function componentProjectionFormulaMetrics(
  projection: PlayerFixtureProjection,
  fixture: PlannerFixture | null,
  extraMetrics?: Record<string, unknown>
): Record<string, unknown> {
  if (extraMetrics && materializedComponentFormulaMetrics.has(extraMetrics)) return extraMetrics;
  if (extraMetrics) {
    const cached = componentFormulaMetricsByExtraMetrics.get(extraMetrics);
    if (cached?.projection === projection && cached.fixture === fixture) return cached.metrics;
  } else {
    const cached = componentFormulaMetricsWithoutExtra.get(projection);
    const metrics = fixture ? cached?.byFixture.get(fixture) : cached?.withoutFixture;
    if (metrics) return metrics;
  }

  const metrics = materializeComponentProjectionFormulaMetrics(
    projection,
    fixture,
    extraMetrics ? Object.create(extraMetrics) as Record<string, unknown> : {}
  );

  if (extraMetrics) {
    componentFormulaMetricsByExtraMetrics.set(extraMetrics, { projection, fixture, metrics });
  } else {
    const cached: CachedComponentFormulaMetricsWithoutExtra = componentFormulaMetricsWithoutExtra.get(projection) ?? {
      byFixture: new WeakMap<PlannerFixture, Record<string, unknown>>()
    };
    if (fixture) cached.byFixture.set(fixture, metrics);
    else cached.withoutFixture = metrics;
    componentFormulaMetricsWithoutExtra.set(projection, cached);
  }
  return metrics;
}

function materializeComponentProjectionFormulaMetrics(
  projection: PlayerFixtureProjection,
  fixture: PlannerFixture | null,
  metrics: Record<string, unknown>
) {
  const { components, expectedEvents, probabilities } = projection;
  Object.assign(metrics, {
    matches_played: 1,
    minutes_played: projection.expectedMinutes,
    appearance_probability: probabilities.appearance,
    sixty_minute_probability: probabilities.sixtyMinutes,
    full_match_probability: probabilities.fullMatch,
    xg: expectedEvents.goals,
    xa: expectedEvents.assists,
    recoveries: expectedEvents.recoveries,
    saves: expectedEvents.saves,
    goals_conceded: expectedEvents.goalsConceded,
    clean_sheets: expectedEvents.cleanSheets,
    yellow_cards: expectedEvents.yellowCards,
    red_cards: expectedEvents.redCards,
    expected_goals: expectedEvents.goals,
    expected_assists: expectedEvents.assists,
    expected_recoveries: expectedEvents.recoveries,
    expected_saves: expectedEvents.saves,
    expected_goals_conceded: expectedEvents.goalsConceded,
    expected_clean_sheets: expectedEvents.cleanSheets,
    expected_yellow_cards: expectedEvents.yellowCards,
    expected_red_cards: expectedEvents.redCards,
    appearance_fp: components.appearance,
    "60_minutes_fp": components.sixtyMinutes,
    full_match_fp: components.fullMatch,
    goal_fp: components.goals,
    assist_fp: components.assists,
    clean_sheet_fp: components.cleanSheet,
    save_fp: components.saves,
    recovery_fp: components.recoveries,
    goals_conceded_fp: components.goalsConceded,
    yellow_card_fp: components.yellowCards,
    red_card_fp: components.redCards
  });
  assignFixtureFormulaMetrics(metrics, fixture);
  materializedComponentFormulaMetrics.add(metrics);
  return metrics;
}

export function aggregatePlayerFantasyPointComponents(
  components: readonly PlayerFantasyPointComponents[]
): PlayerFantasyPointComponents | null {
  if (components.length === 0) return null;
  const keys = [
    "appearance",
    "sixtyMinutes",
    "fullMatch",
    "goals",
    "assists",
    "cleanSheet",
    "saves",
    "recoveries",
    "goalsConceded",
    "yellowCards",
    "redCards",
    "total"
  ] as const satisfies readonly (keyof PlayerFantasyPointComponents)[];
  return Object.fromEntries(keys.map((key) => [
    key,
    roundFantasyValue(components.reduce((total, component) => total + component[key], 0))
  ])) as PlayerFantasyPointComponents;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#projection-precision */
/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#research-forecasts */
export function projectionFormulaFantasyPoints(
  projection: PlayerFixtureProjection,
  fixture: PlannerFixture | null,
  config: ProjectionFormulaConfig,
  extraMetrics?: Record<string, unknown>,
  calibration?: SquadPointCalibration
) {
  const points = calculateCustomFormulaScore(
    config.scoreByPosition[projection.position],
    componentProjectionFormulaMetrics(projection, fixture, extraMetrics)
  );
  return calibratedSquadFixturePoints(points, fixture?.side === "H", calibration);
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#historical-opponent-forecast */
export function opponentAdjustedRoundForecast(
  fixtures: readonly PlannerFixture[],
  playerId: string,
  index: ComponentProjectionIndex,
  config: ProjectionFormulaConfig,
  adjustment: OpponentAttackAdjustment,
  calibration?: SquadPointCalibration
) {
  let points = 0;
  for (const fixture of fixtures) {
    const key = fixturePlayerProjectionKey(fixture.id, playerId);
    const projection = index.byFixturePlayer.get(key);
    const metrics = index.formulaMetricsByFixturePlayer.get(key);
    const teamGoals = numericOrNull(metrics?.expected_goals);
    const assistsPerGoal = numericOrNull(metrics?.assists_per_goal);
    if (!projection || teamGoals === null || assistsPerGoal === null) return null;
    const adjusted = withPlayerAttackEvents(
      projection,
      Math.min(teamGoals, projection.expectedEvents.goals * adjustment.goalFactor),
      Math.min(teamGoals * assistsPerGoal, projection.expectedEvents.assists * adjustment.assistFactor)
    );
    points += projectionFormulaFantasyPoints(adjusted, fixture, config, metrics, calibration);
  }
  return roundForecastPoints(points);
}

function projectionFormulaWithBreakdown(
  projection: PlayerFixtureProjection,
  fixture: PlannerFixture | null,
  config: ProjectionFormulaConfig,
  extraMetrics?: Record<string, unknown>,
  calibration?: SquadPointCalibration
) {
  const formula = config.scoreByPosition[projection.position];
  const breakdown = calculateCustomFormulaScoreWithBreakdown(
    formula,
    componentProjectionFormulaMetrics(projection, fixture, extraMetrics)
  );
  const total = calibratedSquadFixturePoints(breakdown.value, fixture?.side === "H", calibration);
  if (calibration) {
    const delta = total - breakdown.value;
    const term = "{Sports.ru points adjustment}";
    return {
      formula: `${formula} + ${term}`,
      total,
      terms: [...breakdown.terms, {
        expression: term, resolvedExpression: `Sports.ru Δ (${total.toFixed(4)} − ${breakdown.value.toFixed(4)})`,
        sign: 1 as const, value: delta
      }]
    };
  }
  return {
    formula,
    total: breakdown.value,
    terms: breakdown.terms
  };
}

export function projectionRoundFormulaWithBreakdown(
  fixtures: PlannerFixture[],
  playerId: string,
  index: ReturnType<typeof buildFormulaProjectionIndex>,
  config: ProjectionFormulaConfig,
  calibration?: SquadPointCalibration
) {
  if (fixtures.length === 0) return null;
  const fixtureBreakdowns = fixtures.map((fixture) => {
    const key = fixturePlayerProjectionKey(fixture.id, playerId);
    const projection = index.byFixturePlayer.get(key);
    if (!projection) return null;
    const breakdown = projectionFormulaWithBreakdown(
      projection,
      fixture,
      config,
      index.formulaMetricsByFixturePlayer.get(key),
      calibration
    );
    return { fixture, breakdown };
  });
  if (!fixtureBreakdowns.every((item): item is NonNullable<typeof item> => item !== null)) return null;

  const hasMultipleFixtures = fixtureBreakdowns.length > 1;
  return {
    formula: fixtureBreakdowns[0].breakdown.formula,
    total: roundForecastPoints(fixtureBreakdowns.reduce((total, item) => total + item.breakdown.total, 0)),
    terms: fixtureBreakdowns.flatMap(({ fixture, breakdown }) => breakdown.terms.map((term) => ({
      ...term,
      fixtureLabel: hasMultipleFixtures ? `${fixture.side} ${fixture.opponentName}` : undefined
    })))
  };
}

export function componentProjectionFantasyPoints(
  projection: PlayerFixtureProjection,
  fixture: PlannerFixture | null,
  scoringModel: ActiveScoringModel
) {
  const positionFormula =
    projection.position === "GK"
      ? scoringModel.customFormulaGk
      : projection.position === "DEF"
        ? scoringModel.customFormulaDef
        : projection.position === "MID"
          ? scoringModel.customFormulaMid
          : scoringModel.customFormulaFwd;
  const formula = positionFormula?.trim() || scoringModel.customFormula?.trim();

  if (!scoringModel.customFormulaEnabled || !formula) return projection.components.total;
  return calculateFantasyScore(componentProjectionFormulaMetrics(projection, fixture), projection.position, scoringModel);
}

export function friendAlternativeProjectionFantasyPoints(
  projection: PlayerFixtureProjection,
  fixture: PlannerFixture | null,
  scoringModel: ActiveScoringModel
) {
  return calculateAlternativeScore(
    componentProjectionFormulaMetrics(projection, fixture),
    projection.position,
    scoringModel
  );
}

export function bookmakerFixtureMultiplier(
  fixture: Pick<PlannerFixture, "projectedXg" | "projectedXga" | "teamOver15Probability" | "cleanSheetProbability"> | null,
  positionGroup: FantasyPositionGroup
) {
  if (!fixture) return 1;
  const attackSignal = relativeProbabilitySignal(
    fixture.teamOver15Probability,
    poissonOver15Probability(fixture.projectedXg)
  );
  const defenseSignal = relativeProbabilitySignal(
    fixture.cleanSheetProbability,
    poissonCleanSheetProbability(fixture.projectedXga)
  );
  const weights = bookmakerSignalWeights(positionGroup);
  return clamp(1 + (attackSignal - 1) * weights.attack + (defenseSignal - 1) * weights.defense, 0.85, 1.15);
}

export function calibratedPlayerFixturePoints(
  row: SharedMachetePlayerRow & { teamId: string; playerId: string },
  fixture: PlannerFixture | null,
  calibration: FantasyProjectionCalibrationModel | null,
  scoringModel?: ActiveScoringModel
) {
  const rawFixtureScore = scoringModel
    ? calculateFantasyScore(fixtureFormulaMetrics(row.rawMetrics, fixture), row.position, scoringModel)
    : row.fantasyScore;
  if (typeof rawFixtureScore !== "number" || !Number.isFinite(rawFixtureScore)) return null;
  const position = normalizeFantasyPosition(row.position);
  const fixtureScore = rawFixtureScore * (
    scoringModel && expectedFormulaUsesBookmaker(scoringModel, position)
      ? 1
      : bookmakerFixtureMultiplier(fixture, position)
  );
  if (!calibration) return fixtureScore;

  if (position === "UNK") return fixtureScore;
  const recentPoints = row.recentFp.filter(Number.isFinite);
  const baselinePoints = recentPoints.length > 0 ? average(recentPoints) : fixtureScore;
  const expectedMinutes = row.expectedMinutes ?? 0;
  const startRate = row.startProbability ?? 0;
  const minutesDeviation = row.minutesDeviation ?? 0;
  const sample: FantasyBacktestSample = {
    matchId: fixture?.id ?? `upcoming:${row.teamId}:${row.playerId}`,
    playerId: row.playerId,
    teamId: row.teamId,
    opponentTeamId: fixture?.opponentTeamId ?? null,
    isHome: fixture ? fixture.side === "H" : null,
    homeTeamId: fixture?.side === "A" ? fixture.opponentTeamId : row.teamId,
    awayTeamId: fixture?.side === "H" ? fixture.opponentTeamId : row.teamId,
    homeScore: null,
    awayScore: null,
    homeXg: null,
    awayXg: null,
    matchDate: fixture?.kickoffAt?.toISOString() ?? new Date().toISOString(),
    position,
    playingTimeGroup:
      startRate >= 0.8 && expectedMinutes >= 60
        ? "STABLE_STARTER"
        : (startRate >= 0.2 && startRate < 0.8) || minutesDeviation >= 25
          ? "UNCERTAIN_MINUTES"
          : "OTHER",
    historyMatchIds: recentPoints.map((_, index) => `history:${index}`),
    historyFeatures: {
      expectedMinutes,
      startRate,
      minutesDeviation,
      averageRating: row.averageRating ?? 0,
      recentPointsDeviation: standardDeviation(recentPoints, baselinePoints),
      recentPointsTrend: recentTrend(recentPoints)
    },
    predictedPoints: fixtureScore,
    baselinePoints,
    seasonBaselinePoints: baselinePoints,
    actualPoints: 0
  };

  return predictCalibratedFantasyPoints(calibration, sample);
}

export function buildFantasyForecastExplanation(input: {
  matchesPlayed: number;
  expectedMinutes: number | null;
  forecastConfidence: number | null;
  recentFp: number[];
  fixtureDifficulties: Array<number | null>;
  isStarter: boolean | null;
}) {
  const factors: string[] = [];
  const risks: string[] = [];

  if (input.isStarter === true) factors.push("Active-roster starter flag");
  if (input.matchesPlayed >= 5) factors.push("Five-match historical sample");
  if ((input.expectedMinutes ?? 0) >= 70) factors.push(`Expected minutes ${Math.round(input.expectedMinutes ?? 0)}`);
  if (recentTrend(input.recentFp) > 0.5) factors.push("Recent fantasy-points trend is positive");
  if (input.fixtureDifficulties.some((difficulty) => difficulty !== null && difficulty <= 2)) factors.push("Favourable upcoming fixture");

  if (input.matchesPlayed === 0) risks.push("No prior match statistics");
  if (input.expectedMinutes !== null && input.expectedMinutes < 60) risks.push(`Expected minutes only ${Math.round(input.expectedMinutes)}`);
  if (input.forecastConfidence === null || input.forecastConfidence < 0.6) risks.push("Low forecast confidence");
  if (input.fixtureDifficulties.length === 0 || input.fixtureDifficulties.every((difficulty) => difficulty === null)) risks.push("Upcoming fixture strength is unavailable");
  if (input.fixtureDifficulties.some((difficulty) => difficulty !== null && difficulty >= 4)) risks.push("Difficult upcoming fixture");

  if (factors.length === 0) factors.push("Historical per-match event rates");
  return { factors, risks };
}

function recentTrend(values: number[]) {
  if (values.length < 3) return 0;
  const recent = values.slice(-2);
  const earlier = values.slice(0, -2);
  return average(recent) - average(earlier);
}

function average(values: number[]) {
  return values.length > 0 ? values.reduce((total, value) => total + value, 0) / values.length : 0;
}

function standardDeviation(values: number[], mean: number) {
  return values.length > 0 ? Math.sqrt(average(values.map((value) => (value - mean) ** 2))) : 0;
}

export async function loadUpcomingRoundFixtures(
  prisma: PrismaClient,
  league: SharedLeagueSeasonOption,
  provider = "SPORTS_RU",
  contestId: string | null = null,
  scheduleRevision: string | null = null
) {
  const key = `${provider}:${contestId ?? "no-contest"}:${scheduleRevision ?? "no-schedule"}:${league.leagueId}:${league.season}`;
  return upcomingRoundFixturesCache.getOrCreate(key, upcomingRoundFixturesCacheTtlMs, () =>
    loadUpcomingRoundFixturesUncached(prisma, league, provider, contestId)
  );
}

async function loadUpcomingRoundFixturesUncached(
  prisma: PrismaClient,
  league: SharedLeagueSeasonOption,
  provider: string,
  contestId: string | null
) {
  const now = new Date();
  const activeRoundLookback = new Date(now.getTime() - 21 * 24 * 60 * 60 * 1000);
  const providerMatches = await loadProviderPlannerMatches(prisma, provider, contestId, activeRoundLookback, now);
  if (providerMatches !== null) {
    return finalizeProviderPlannerMatches(prisma, league, providerMatches, now);
  }
  const [matches, teamStrength, seasonTeams] = await Promise.all([
    prisma.coreMatch.findMany({
      where: {
        leagueId: league.leagueId,
        season: league.season,
        cancelled: false,
        // Keep the beginning of an in-progress round. Its already completed
        // fixtures must stay in the round total alongside the remaining ones.
        OR: [{ finished: false }, { matchDate: { gte: activeRoundLookback } }]
      },
      include: {
        homeTeam: { select: { name: true } },
        awayTeam: { select: { name: true } },
        oddsSnapshots: {
          where: { provider: "FONBET", status: "AVAILABLE" },
          orderBy: { fetchedAt: "desc" },
          take: 1
        }
      },
      orderBy: [{ matchDate: "asc" }, { id: "asc" }],
      take: 180
    }),
    loadTeamStrengthProfiles(prisma, league.leagueId),
    prisma.leagueSeasonTeam.findMany({
      where: {
        leagueId: league.leagueId,
        season: league.season,
        active: true
      },
      select: {
        teamId: true,
        metadata: true,
        team: { select: { name: true } }
      }
    })
  ]);
  const missingShortNameTeamIds = seasonTeams
    .filter((row) => !providerTeamShortName({ metadata: row.metadata }))
    .map((row) => row.teamId);
  const fallbackSeasonTeams = missingShortNameTeamIds.length > 0
    ? await prisma.leagueSeasonTeam.findMany({
        where: { teamId: { in: missingShortNameTeamIds } },
        select: { teamId: true, metadata: true },
        orderBy: { updatedAt: "desc" }
      })
    : [];
  const shortNameByTeamId = fantasyTeamShortNamesByTeamId(seasonTeams, fallbackSeasonTeams);
  const teamFullNameById = new Map(seasonTeams.map((row) => [String(row.teamId), row.team.name]));
  const coreFixtures = buildPlannerRoundFixtures(
    matches.map((match) => {
      const odds = match.oddsSnapshots[0];
      const freshOdds = odds && fixtureOddsAreFresh(odds.fetchedAt, now) ? odds : null;
      return {
      id: String(match.id),
      round: match.round,
      matchDate: match.matchDate,
      homeTeamId: match.homeTeamId ? String(match.homeTeamId) : null,
      awayTeamId: match.awayTeamId ? String(match.awayTeamId) : null,
      homeTeamName: (match.homeTeamId ? shortNameByTeamId.get(String(match.homeTeamId)) : null) ?? match.homeTeam?.name ?? null,
      awayTeamName: (match.awayTeamId ? shortNameByTeamId.get(String(match.awayTeamId)) : null) ?? match.awayTeam?.name ?? null,
      homeTeamFullName: match.homeTeam?.name ?? null,
      awayTeamFullName: match.awayTeam?.name ?? null,
      finished: match.finished,
      cancelled: match.cancelled,
      homeOver15Probability: freshOdds?.homeOver15Probability ?? null,
      awayOver15Probability: freshOdds?.awayOver15Probability ?? null,
      homeCleanSheetProbability: freshOdds?.homeCleanSheetProbability ?? null,
      awayCleanSheetProbability: freshOdds?.awayCleanSheetProbability ?? null,
      oddsFetchedAt: freshOdds?.fetchedAt ?? null
      };
    }),
    now
  );

  if (coreFixtures.rounds.length > 0) {
    return applyFixtureStrength({ ...coreFixtures, teamShortNameById: shortNameByTeamId, teamFullNameById }, teamStrength);
  }

  const legacyFixtures = await loadLegacyMacheteUpcomingRoundFixtures(prisma, league, now);
  return applyFixtureStrength({ ...legacyFixtures, teamShortNameById: shortNameByTeamId, teamFullNameById }, teamStrength);
}

async function loadProviderPlannerMatches(
  prisma: PrismaClient,
  provider: string,
  contestId: string | null,
  activeRoundLookback: Date,
  now: Date
): Promise<PlannerMatch[] | null> {
  if (!contestId || !["SPORTS_RU", FPL_PROVIDER].includes(provider)) return null;
  const delegate = (prisma as unknown as {
    fantasyProviderFixture?: PrismaClient["fantasyProviderFixture"];
  }).fantasyProviderFixture;
  // Old narrow unit-test doubles do not expose the newly generated delegate.
  // The real Prisma client always does; an empty real table therefore returns
  // an empty schedule and never falls back to FotMob rounds.
  if (!delegate) return null;

  const fixtures = await delegate.findMany({
    where: {
      contestId,
      roundId: { not: null },
      OR: [
        { kickoffAt: { gte: activeRoundLookback } },
        { status: null },
        { status: { notIn: ["FINISHED", "COMPLETED", "PLAYED", "CANCELLED", "POSTPONED"] } }
      ]
    },
    include: {
      round: true,
      homeTeam: { select: { name: true } },
      awayTeam: { select: { name: true } },
      match: {
        include: {
          oddsSnapshots: {
            where: { provider: "FONBET", status: "AVAILABLE" },
            orderBy: { fetchedAt: "desc" },
            take: 1
          }
        }
      }
    },
    orderBy: [{ kickoffAt: "asc" }, { providerFixtureId: "asc" }],
    take: 500
  });

  return fixtures.flatMap((fixture): PlannerMatch[] => {
    if (!fixture.round) return [];
    const odds = fixture.match?.oddsSnapshots[0];
    const freshOdds = odds && fixtureOddsAreFresh(odds.fetchedAt, now) ? odds : null;
    const status = fixture.status?.toUpperCase() ?? "";
    const finished = fixture.match?.finished === true || ["FINISHED", "COMPLETED", "PLAYED", "CLOSED"].includes(status);
    const postponed = fixture.match?.cancelled === true || ["CANCELLED", "POSTPONED"].includes(status);
    return [{
      id: `provider-fixture:${provider.toLocaleLowerCase("en-US")}:${fixture.providerFixtureId}`,
      coreMatchId: fixture.matchId?.toString(),
      round: fixture.sourceRoundLabel,
      providerRoundId: fantasyProviderRoundKey(provider, fixture.round.ordinal, fixture.round.providerRoundId),
      providerRoundLabel: fixture.round.name,
      providerRoundOrdinal: fixture.round.ordinal,
      providerRoundStatus: fixture.round.status,
      matchDate: fixture.kickoffAt ?? fixture.match?.matchDate ?? null,
      homeTeamId: fixture.homeTeamId ? String(fixture.homeTeamId) : null,
      awayTeamId: fixture.awayTeamId ? String(fixture.awayTeamId) : null,
      homeTeamName: fixture.homeTeam?.name ?? fixture.providerHomeTeamName ?? providerTeamIdLabel(fixture.providerHomeTeamId),
      awayTeamName: fixture.awayTeam?.name ?? fixture.providerAwayTeamName ?? providerTeamIdLabel(fixture.providerAwayTeamId),
      homeTeamFullName: fixture.homeTeam?.name ?? fixture.providerHomeTeamName ?? providerTeamIdLabel(fixture.providerHomeTeamId),
      awayTeamFullName: fixture.awayTeam?.name ?? fixture.providerAwayTeamName ?? providerTeamIdLabel(fixture.providerAwayTeamId),
      finished,
      cancelled: postponed || leftoverFixtureInClosedProviderRound(fixture.round.status, finished),
      homeOver15Probability: freshOdds?.homeOver15Probability ?? null,
      awayOver15Probability: freshOdds?.awayOver15Probability ?? null,
      homeCleanSheetProbability: freshOdds?.homeCleanSheetProbability ?? null,
      awayCleanSheetProbability: freshOdds?.awayCleanSheetProbability ?? null,
      oddsFetchedAt: freshOdds?.fetchedAt ?? null
    }];
  });
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
async function fantasyContestCacheMetadata(
  prisma: PrismaClient,
  league: Pick<SharedLeagueSeasonOption, "leagueId" | "season"> & Partial<SharedLeagueSeasonOption>,
  provider: string,
  contestId?: string | null,
  resolved?: ScopeContest
) {
  const inScope = resolved && resolved.id === contestId && resolved.provider === provider
    && resolved.leagueId === league.leagueId && resolved.season === league.season;
  const contest = inScope ? resolved : await fantasyContestClient(prisma).findFirst({
    where: {
      ...(contestId ? { id: contestId } : {}),
      provider,
      leagueId: league.leagueId,
      season: provider === FPL_PROVIDER ? FPL_SEASON : { in: sportsRuSeasonAliases(league.season) }
    },
    orderBy: { lastSyncedAt: "desc" },
    select: { id: true, lastSyncedAt: true, scheduleRevision: true, updatedAt: true }
  });
  const scoreRevision = provider === FPL_PROVIDER && contest?.updatedAt ? ":" + contest.updatedAt.toISOString() : "";
  return {
    // Preserve an explicitly requested ID so the uncached loader can reject
    // an out-of-scope contest instead of silently selecting another one.
    contestId: contest?.id ?? contestId ?? null,
    revision: contest
      ? `${contest.lastSyncedAt?.toISOString() ?? "never"}:${contest.scheduleRevision ?? "no-schedule"}${scoreRevision}`
      : "no-contest"
  };
}

async function finalizeProviderPlannerMatches(
  prisma: PrismaClient,
  league: SharedLeagueSeasonOption,
  matches: PlannerMatch[],
  now: Date
) {
  const [teamStrength, seasonTeams] = await Promise.all([
    loadTeamStrengthProfiles(prisma, league.leagueId),
    prisma.leagueSeasonTeam.findMany({
      where: { leagueId: league.leagueId, season: league.season, active: true },
      select: { teamId: true, metadata: true, team: { select: { name: true } } }
    })
  ]);
  const missingShortNameTeamIds = seasonTeams
    .filter((row) => !providerTeamShortName({ metadata: row.metadata }))
    .map((row) => row.teamId);
  const fallbackSeasonTeams = missingShortNameTeamIds.length > 0
    ? await prisma.leagueSeasonTeam.findMany({
        where: { teamId: { in: missingShortNameTeamIds } },
        select: { teamId: true, metadata: true },
        orderBy: { updatedAt: "desc" }
      })
    : [];
  const shortNameByTeamId = fantasyTeamShortNamesByTeamId(seasonTeams, fallbackSeasonTeams);
  const rounds = buildPlannerRoundFixtures(matches.map((match) => ({
    ...match,
    homeTeamName: (match.homeTeamId ? shortNameByTeamId.get(match.homeTeamId) : null) ?? match.homeTeamName,
    awayTeamName: (match.awayTeamId ? shortNameByTeamId.get(match.awayTeamId) : null) ?? match.awayTeamName
  })), now);
  const teamFullNameById = new Map(seasonTeams.map((row) => [String(row.teamId), row.team.name]));
  return applyFixtureStrength({ ...rounds, teamShortNameById: shortNameByTeamId, teamFullNameById }, teamStrength);
}

export function fantasyProviderRoundKey(provider: string, ordinal: number, providerRoundId: string) {
  if (provider === FPL_PROVIDER) return `fpl:event:${ordinal}`;
  if (provider === "SPORTS_RU") return `sports-ru:tour:${ordinal}:${encodeURIComponent(providerRoundId)}`;
  return `${provider.toLocaleLowerCase("en-US").replace(/_/g, "-")}:round:${ordinal}:${encodeURIComponent(providerRoundId)}`;
}

function providerTeamIdLabel(providerTeamId: string) {
  const words = providerTeamId.trim().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!words) return "—";
  if (/^\d+$/.test(words)) return `#${words}`;
  return words.replace(/(^|\s)\p{L}/gu, (letter) => letter.toLocaleUpperCase("en-US"));
}

export function leftoverFixtureInClosedProviderRound(roundStatus: string | null | undefined, fixtureFinished: boolean) {
  return providerRoundIsClosed(roundStatus) && !fixtureFinished;
}

function providerRoundIsClosed(status: string | null | undefined) {
  const normalized = status?.trim().toUpperCase() ?? "";
  return normalized === "FINISHED" || normalized === "COMPLETED";
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
export function buildPlannerRoundFixtures(matches: PlannerMatch[], now = new Date()): PlannerRoundFixtures {
  const eligible = matches.filter((match) => !match.cancelled && !leftoverFixtureInClosedProviderRound(match.providerRoundStatus, match.finished));
  const upcoming = eligible.filter((match) => !match.finished && (!match.matchDate || match.matchDate >= startOfTodayUtc(now)));
  const upcomingGroups = groupMatchesByRound(upcoming);
  const sportsRu = upcomingGroups[0]?.id.startsWith("sports-ru:tour:");
  if (sportsRu) upcomingGroups.sort((left, right) => dateMs(left.startsAt) - dateMs(right.startsAt) || left.rank - right.rank);
  const firstUpcomingRoundId = upcomingGroups[0]?.id ?? null;
  const allGroups = groupMatchesByRound(eligible);
  const firstUpcomingIndex = firstUpcomingRoundId === null ? -1 : allGroups.findIndex((group) => group.id === firstUpcomingRoundId);
  // For the first still-open round retain its finished fixtures too. Otherwise
  // a split round becomes a forecast for only the remaining games, which makes
  // the displayed squad total collapse mid-tour. Subsequent rounds keep only
  // their unplayed fixtures; fully completed earlier rounds stay excluded.
  // Sports.ru can mark a tour FINISHED while one postponed match stays
  // NOT_STARTED; that leftover must not keep the planner on the closed tour.
  const grouped = sportsRu
    ? upcomingGroups.map((group) => group.id === firstUpcomingRoundId
      ? { ...group, matches: allGroups[firstUpcomingIndex].matches }
      : group)
    : firstUpcomingIndex >= 0
      ? allGroups.slice(firstUpcomingIndex).map((group) => ({
          ...group,
          matches: group.id === firstUpcomingRoundId ? group.matches : group.matches.filter((match) => !match.finished)
        })).filter((group) => group.matches.length > 0)
      : groupMatchesByRound(eligible.filter((match) => !match.finished));
  const rounds = grouped.slice(0, maxProjectionRounds).map((group, index) => ({
    id: group.id,
    label: group.label || `Round ${index + 1}`,
    startsAt: group.startsAt?.toISOString() ?? null,
    fixtureCount: group.matches.length
  }));
  const selectedRoundIds = new Set(rounds.map((round) => round.id));
  const fixturesByTeamRound = new Map<string, Map<string, PlannerFixture[]>>();
  const teamFullNameById = new Map<string, string>();
  for (const match of eligible) {
    if (match.homeTeamId) teamFullNameById.set(match.homeTeamId, match.homeTeamFullName ?? match.homeTeamName ?? match.homeTeamId);
    if (match.awayTeamId) teamFullNameById.set(match.awayTeamId, match.awayTeamFullName ?? match.awayTeamName ?? match.awayTeamId);
  }

  for (const group of grouped) {
    if (!selectedRoundIds.has(group.id)) continue;
    for (const match of group.matches) {
      if (match.homeTeamId) {
        addTeamFixture(fixturesByTeamRound, group.id, {
          id: match.id,
          coreMatchId: match.coreMatchId,
          roundId: group.id,
          teamId: match.homeTeamId,
          teamName: match.homeTeamName ?? "Team",
          teamFullName: match.homeTeamFullName ?? match.homeTeamName ?? "Team",
          opponentTeamId: match.awayTeamId,
          opponentName: match.awayTeamName ?? "—",
          opponentFullName: match.awayTeamFullName ?? match.awayTeamName ?? "—",
          side: "H",
          kickoffAt: match.matchDate,
          projectedXg: null,
          projectedXga: null,
          attackMultiplier: null,
          defenseMultiplier: null,
          teamOver15Probability: match.homeOver15Probability ?? null,
          cleanSheetProbability: match.homeCleanSheetProbability ?? null,
          oddsFetchedAt: match.oddsFetchedAt ?? null,
          finished: match.finished
        });
      }
      if (match.awayTeamId) {
        addTeamFixture(fixturesByTeamRound, group.id, {
          id: match.id,
          coreMatchId: match.coreMatchId,
          roundId: group.id,
          teamId: match.awayTeamId,
          teamName: match.awayTeamName ?? "Team",
          teamFullName: match.awayTeamFullName ?? match.awayTeamName ?? "Team",
          opponentTeamId: match.homeTeamId,
          opponentName: match.homeTeamName ?? "—",
          opponentFullName: match.homeTeamFullName ?? match.homeTeamName ?? "—",
          side: "A",
          kickoffAt: match.matchDate,
          projectedXg: null,
          projectedXga: null,
          attackMultiplier: null,
          defenseMultiplier: null,
          teamOver15Probability: match.awayOver15Probability ?? null,
          cleanSheetProbability: match.awayCleanSheetProbability ?? null,
          oddsFetchedAt: match.oddsFetchedAt ?? null,
          finished: match.finished
        });
      }
    }
  }

  return {
    rounds,
    fixturesByTeamRound,
    teamShortNameById: new Map(),
    teamFullNameById
  };
}

export function buildBookmakerFavorites(fixtures: PlannerRoundFixtures): FantasyBookmakerFavorite[] {
  const roundOrder = new Map(fixtures.rounds.map((round, index) => [round.id, index]));
  const roundLabel = new Map(fixtures.rounds.map((round) => [round.id, round.label]));
  const favorites: FantasyBookmakerFavorite[] = [];

  for (const round of fixtures.rounds) {
    const fixtureSides = new Map<string, Map<string, PlannerFixture>>();
    for (const teamFixtures of fixtures.fixturesByTeamRound.get(round.id)?.values() ?? []) {
      for (const fixture of teamFixtures) {
        if (fixture.finished) continue;
        const sides = fixtureSides.get(fixture.id) ?? new Map<string, PlannerFixture>();
        sides.set(fixture.teamId, fixture);
        fixtureSides.set(fixture.id, sides);
      }
    }

    for (const sidesByTeam of fixtureSides.values()) {
      const sides = [...sidesByTeam.values()];
      const pricedSides = sides.filter(hasCompleteBookmakerMarket);
      if (pricedSides.length === 0) continue;
      pricedSides.sort(compareBookmakerFavoriteSides);

      const favorite = pricedSides[0];
      const opponentSide = sides.find((side) => side.teamId === favorite.opponentTeamId) ?? null;
      const teamName = favorite.teamName
        ?? fixtures.teamShortNameById.get(favorite.teamId)
        ?? opponentSide?.opponentName
        ?? favorite.teamId;
      const teamFullName = favorite.teamFullName ?? opponentSide?.opponentFullName ?? teamName;

      favorites.push({
        fixtureId: favorite.id,
        roundId: favorite.roundId,
        roundLabel: roundLabel.get(favorite.roundId) ?? favorite.roundId,
        kickoffAt: favorite.kickoffAt?.toISOString() ?? null,
        teamId: favorite.teamId,
        teamName,
        teamFullName,
        opponentTeamId: favorite.opponentTeamId,
        opponentName: favorite.opponentName,
        opponentFullName: favorite.opponentFullName,
        side: favorite.side,
        teamOver15Probability: favorite.teamOver15Probability,
        cleanSheetProbability: favorite.cleanSheetProbability,
        oddsFetchedAt: favorite.oddsFetchedAt.toISOString(),
        source: "FONBET"
      });
    }
  }

  return favorites.sort((left, right) =>
    (roundOrder.get(left.roundId) ?? Number.MAX_SAFE_INTEGER) - (roundOrder.get(right.roundId) ?? Number.MAX_SAFE_INTEGER)
    || right.teamOver15Probability - left.teamOver15Probability
    || right.cleanSheetProbability - left.cleanSheetProbability
    || left.teamName.localeCompare(right.teamName)
  );
}

function hasCompleteBookmakerMarket(fixture: PlannerFixture): fixture is PlannerFixture & {
  teamOver15Probability: number;
  cleanSheetProbability: number;
  oddsFetchedAt: Date;
} {
  return validProbability(fixture.teamOver15Probability)
    && validProbability(fixture.cleanSheetProbability)
    && fixture.oddsFetchedAt instanceof Date
    && !Number.isNaN(fixture.oddsFetchedAt.getTime());
}

function compareBookmakerFavoriteSides(
  left: PlannerFixture & { teamOver15Probability: number; cleanSheetProbability: number },
  right: PlannerFixture & { teamOver15Probability: number; cleanSheetProbability: number }
) {
  return right.teamOver15Probability - left.teamOver15Probability
    || right.cleanSheetProbability - left.cleanSheetProbability
    || Number(left.side === "A") - Number(right.side === "A");
}

function validProbability(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function projectFixtureFantasyPoints(
  basePoints: number,
  positionGroup: FantasyPositionGroup,
  fixture: FantasyFixtureProjection
) {
  return basePoints * fixtureMultiplier(fixture, positionGroup);
}

export function fixtureDifficultyFromMultipliers(
  fixture: Pick<PlannerFixture, "attackMultiplier" | "defenseMultiplier" | "side">,
  positionGroup: FantasyPositionGroup
): number | null {
  const attack = fixture.attackMultiplier;
  const defense = fixture.defenseMultiplier;
  if (attack === null && defense === null) return null;

  const weights = fixtureSignalWeights(positionGroup);
  const weightTotal = weights.attack + weights.defense;
  const attackComponent = attack ?? defense ?? 1;
  const defenseComponent = defense ?? attack ?? 1;
  const score = weightTotal > 0
    ? (attackComponent * weights.attack + defenseComponent * weights.defense) / weightTotal
    : 1;

  return fixtureDifficultyFromSignal(score);
}

export function aggregateRoundDifficulty(
  teamFixtures: PlannerFixture[],
  positionGroup: FantasyPositionGroup
): number | null {
  if (teamFixtures.length === 0) return null;
  const values = teamFixtures
    .map((fixture) => fixtureDifficultyFromMultipliers(fixture, positionGroup))
    .filter((value): value is number => value !== null);
  if (values.length === 0) return null;
  return Math.round(sum(values) / values.length);
}

export function buildTeamStrengthProfilesFromMatches(
  matches: TeamStrengthMatchInput[],
  options: { fallbackToGoals?: boolean } = {}
): TeamStrengthProfiles {
  const samples: TeamStrengthSample[] = [];
  const datedMatches = matches
    .map((match) => teamStrengthMatchDateMs(match.matchDate))
    .filter((value): value is number => value !== null);
  const referenceDateMs = datedMatches.length > 0 ? Math.max(...datedMatches) : null;

  for (const match of matches) {
    const weight = teamStrengthRecencyWeight(match.matchDate, referenceDateMs);
    for (const stat of match.teamStats) {
      const teamId = stat.teamId.trim();
      if (!teamId) continue;

      const opponent = findOpponentTeamStat(match, stat);
      const side = teamStatSide(match, stat);
      if (!side) continue;

      samples.push({
        teamId,
        side,
        xgFor: numericOrNull(stat.xg) ?? (options.fallbackToGoals ? numericOrNull(stat.goals) : null),
        xgAgainst: numericOrNull(opponent?.xg) ?? (options.fallbackToGoals ? numericOrNull(opponent?.goals) : null),
        weight
      });
    }
  }

  const teamIds = new Set(samples.map((sample) => sample.teamId));
  const league = profileFromSamples(samples);
  const byTeamId = new Map<string, TeamStrengthProfile>();
  for (const teamId of teamIds) {
    const teamSamples = samples.filter((sample) => sample.teamId === teamId);
    byTeamId.set(teamId, profileFromSamples(teamSamples, league));
  }

  return {
    byTeamId,
    league
  };
}

function applyFixtureStrength(fixtures: PlannerRoundFixtures, profiles: TeamStrengthProfiles): PlannerRoundFixtures {
  for (const roundFixtures of fixtures.fixturesByTeamRound.values()) {
    for (const teamFixtures of roundFixtures.values()) {
      for (const fixture of teamFixtures) {
        const projection = fixtureStrengthProjection(fixture, profiles);
        fixture.projectedXg = projection.projectedXg;
        fixture.projectedXga = projection.projectedXga;
        const marketProjection = fixtureStrengthWithBookmaker(projection, fixture);
        fixture.attackMultiplier = marketProjection.attackMultiplier;
        fixture.defenseMultiplier = marketProjection.defenseMultiplier;
      }
    }
  }

  return fixtures;
}

async function loadTeamStrengthProfiles(prisma: PrismaClient, leagueId: bigint) {
  const feederLeagueId = feederLeagueIdFor(leagueId);
  const [matches, feederMatches] = await Promise.all([
    loadTeamStrengthMatches(prisma, leagueId),
    feederLeagueId ? loadTeamStrengthMatches(prisma, feederLeagueId) : Promise.resolve([])
  ]);
  const profiles = buildTeamStrengthProfilesFromMatches(matches);
  if (!feederLeagueId || feederMatches.length === 0) {
    return profiles;
  }

  const feederProfiles = buildTeamStrengthProfilesFromMatches(feederMatches, { fallbackToGoals: true });
  return addPromotedTeamStrengthProfiles(profiles, feederProfiles);
}

async function loadTeamStrengthMatches(prisma: PrismaClient, leagueId: bigint): Promise<TeamStrengthMatchInput[]> {
  const matches = await prisma.coreMatch.findMany({
    where: {
      leagueId,
      finished: true,
      cancelled: false
    },
    orderBy: [{ matchDate: "desc" }, { id: "desc" }],
    take: 600,
    select: {
      homeTeamId: true,
      awayTeamId: true,
      homeScore: true,
      awayScore: true,
      matchDate: true,
      teamStats: {
        select: {
          teamId: true,
          opponentTeamId: true,
          isHome: true,
          xg: true,
          goals: true
        }
      }
    }
  });

  return matches.map((match) => {
    const parsedTeamStats = match.teamStats.map((stat) => ({
      teamId: String(stat.teamId),
      opponentTeamId: stringifyBigInt(stat.opponentTeamId),
      isHome: stat.isHome,
      xg: stat.xg,
      goals: stat.goals
    }));
    return fillTeamStrengthStatsFromScore({
      homeTeamId: stringifyBigInt(match.homeTeamId),
      awayTeamId: stringifyBigInt(match.awayTeamId),
      matchDate: match.matchDate,
      teamStats: parsedTeamStats,
      homeScore: match.homeScore,
      awayScore: match.awayScore
    });
  });
}

export async function loadSportsRuFantasyPositionsByPlayerId(
  prisma: Pick<PrismaClient, "fantasyPlayerPrice" | "providerEntityMap">,
  input: {
    leagueId: bigint;
    season: string;
    contestId?: string | null;
  }
) {
  const priceRows = await prisma.fantasyPlayerPrice.findMany({
    where: {
      provider: "SPORTS_RU",
      ...(input.contestId ? { contestId: input.contestId } : {}),
      leagueId: input.leagueId,
      season: { in: sportsRuSeasonAliases(input.season) }
    },
    select: {
      id: true,
      playerId: true,
      position: true,
      positionLabel: true,
      sourceKind: true,
      sourceRowIndex: true
    },
    orderBy: { lastSeenAt: "desc" }
  });
  if (priceRows.length === 0) return new Map<string, string>();

  const maps = await prisma.providerEntityMap.findMany({
    where: {
      provider: "SPORTS_RU",
      ...(input.contestId ? { contestId: input.contestId } : {}),
      providerSeason: { in: sportsRuSeasonAliases(input.season) },
      providerEntityType: "FANTASY_PLAYER_PRICE",
      providerEntityId: { in: priceRows.map((row) => row.id) },
      internalEntityType: "PLAYER",
      internalEntityId: { not: null }
    },
    select: {
      providerEntityId: true,
      internalEntityId: true
    }
  });
  return sportsRuFantasyPositionsByPlayerId(priceRows, maps);
}

export async function loadSportsRuFantasyPriceRefsByScopedPlayer(
  prisma: PrismaClient,
  input: {
    scopes: SharedPlayerRowsScope[];
  }
) {
  const priceScopes = sportsRuPriceScopes(input.scopes);
  if (priceScopes.length === 0) return new Map<string, SportsRuFantasyPriceRef>();

  const contests = await fantasyContestClient(prisma).findMany({
    where: {
      provider: "SPORTS_RU",
      OR: priceScopes.map((scope) => ({ leagueId: scope.leagueId, season: scope.season }))
    },
    select: { id: true }
  });
  if (contests.length === 0) return new Map<string, SportsRuFantasyPriceRef>();
  const contestIds = contests.map((contest) => contest.id);

  const priceRows = await prisma.fantasyPlayerPrice.findMany({
    where: {
      provider: "SPORTS_RU",
      contestId: { in: contestIds },
      OR: priceScopes.map((scope) => ({
        leagueId: scope.leagueId,
        season: scope.season
      }))
    },
    select: {
      id: true,
      leagueId: true,
      season: true,
      playerId: true,
      playerName: true,
      position: true,
      price: true,
      positionLabel: true,
      sourceKind: true,
      sourceRowIndex: true
    },
    orderBy: { lastSeenAt: "desc" }
  });
  if (priceRows.length === 0) return new Map<string, SportsRuFantasyPriceRef>();

  const maps = await prisma.providerEntityMap.findMany({
    where: {
      provider: "SPORTS_RU",
      contestId: { in: contestIds },
      providerSeason: { in: [...new Set(priceRows.map((row) => row.season))] },
      providerEntityType: "FANTASY_PLAYER_PRICE",
      providerEntityId: { in: priceRows.map((row) => row.id) },
      internalEntityType: "PLAYER",
      internalEntityId: { not: null }
    },
    select: {
      providerEntityId: true,
      internalEntityId: true
    }
  });

  return sportsRuFantasyPriceRefsByScopedPlayer(priceRows, maps);
}

export function sportsRuFantasyPositionsByPlayerId(priceRows: SportsRuPositionPriceRow[], priceMaps: SportsRuPositionMapRow[]) {
  const mappedPlayerIdsByPriceId = new Map(
    priceMaps
      .filter((row) => row.internalEntityId)
      .map((row) => [row.providerEntityId, row.internalEntityId as string])
  );
  const positionsByPlayerId = new Map<string, string>();

  for (const row of priceRows) {
    const position = sportsRuPricePosition(row);
    if (!position) continue;
    const playerId = mappedPlayerIdsByPriceId.get(row.id) ?? (row.playerId ? String(row.playerId) : null);
    if (!playerId || positionsByPlayerId.has(playerId)) continue;
    positionsByPlayerId.set(playerId, position);
  }

  return positionsByPlayerId;
}

export function sportsRuFantasyPriceRefsByScopedPlayer(priceRows: SportsRuScopedPriceRow[], priceMaps: SportsRuPositionMapRow[]) {
  const mappedPlayerIdsByPriceId = new Map(
    priceMaps
      .filter((row) => row.internalEntityId)
      .map((row) => [row.providerEntityId, row.internalEntityId as string])
  );
  const refsByScopedPlayer = new Map<string, SportsRuFantasyPriceRef>();

  for (const row of priceRows) {
    const playerId = mappedPlayerIdsByPriceId.get(row.id) ?? (row.playerId ? String(row.playerId) : null);
    if (!playerId) continue;

    for (const season of sportsRuSeasonAliases(row.season)) {
      const key = sportsRuFantasyPriceScopeKey(row.leagueId, season, playerId);
      if (refsByScopedPlayer.has(key)) continue;
      refsByScopedPlayer.set(key, {
        playerId,
        leagueId: String(row.leagueId),
        season,
        playerName: row.playerName,
        position: sportsRuPricePosition(row),
        price: row.price
      });
    }
  }

  return refsByScopedPlayer;
}

export function sportsRuFantasyPriceScopeKey(leagueId: string | number | bigint, season: string, playerId: string | number | bigint) {
  return `${leagueId}:${season}:${playerId}`;
}

export function sportsRuPricePosition(row: Pick<SportsRuPositionPriceRow, "position" | "positionLabel" | "sourceKind" | "sourceRowIndex">) {
  const directPosition = knownFantasyPosition(row.position);
  if (directPosition) return directPosition;

  const labelPosition = knownFantasyPosition(row.positionLabel);
  if (labelPosition) return labelPosition;

  if (row.sourceKind === "featured-field" && row.sourceRowIndex !== null && row.sourceRowIndex !== undefined) {
    return sportsRuFeaturedRowPosition(row.sourceRowIndex);
  }

  if (row.sourceKind === "featured-field-fallback" && row.sourceRowIndex !== null && row.sourceRowIndex !== undefined) {
    return sportsRuFeaturedIndexPosition(row.sourceRowIndex);
  }

  return null;
}

async function loadLegacyMacheteUpcomingRoundFixtures(prisma: PrismaClient, league: SharedLeagueSeasonOption, now: Date) {
  const macheteLeague = await prisma.macheteLeague.findFirst({
    where: {
      provider: "FOTMOB",
      providerLeagueId: String(league.leagueId),
      OR: [{ season: { in: sportsRuSeasonAliases(league.season) } }, { season: null }]
    }
  });
  if (!macheteLeague) return buildPlannerRoundFixtures([], now);

  const fixtures = await prisma.macheteFixture.findMany({
    where: {
      leagueId: macheteLeague.id,
      OR: [{ status: { notIn: ["FINISHED", "PLAYED", "CANCELLED", "POSTPONED"] } }, { kickoffAt: { gte: startOfTodayUtc(now) } }]
    },
    include: {
      homeTeam: { select: { providerTeamId: true, name: true, shortName: true } },
      awayTeam: { select: { providerTeamId: true, name: true, shortName: true } }
    },
    orderBy: [{ kickoffAt: "asc" }, { id: "asc" }],
    take: 180
  });

  return buildPlannerRoundFixtures(
    fixtures.map((fixture) => ({
      id: fixture.providerFixtureId ?? fixture.id,
      round: fixture.round ?? null,
      matchDate: fixture.kickoffAt,
      homeTeamId: fixture.homeTeam?.providerTeamId ?? null,
      awayTeamId: fixture.awayTeam?.providerTeamId ?? null,
      homeTeamName: fixture.homeTeam?.shortName ?? fixture.homeTeam?.name ?? null,
      awayTeamName: fixture.awayTeam?.shortName ?? fixture.awayTeam?.name ?? null,
      homeTeamFullName: fixture.homeTeam?.name ?? null,
      awayTeamFullName: fixture.awayTeam?.name ?? null,
      finished: fixture.status === "FINISHED" || fixture.status === "PLAYED",
      cancelled: fixture.status === "CANCELLED" || fixture.status === "POSTPONED"
    })),
    now
  );
}

function groupMatchesByRound<T extends {
  id: string;
  round: string | null;
  matchDate: Date | null;
  providerRoundId?: string | null;
  providerRoundLabel?: string | null;
  providerRoundOrdinal?: number | null;
}>(matches: T[]) {
  const groups = new Map<string, { id: string; label: string; startsAt: Date | null; rank: number; matches: T[] }>();
  for (const match of matches) {
    const roundLabel = normalizeRoundLabel(match.round);
    const dateKey = match.matchDate ? match.matchDate.toISOString().slice(0, 10) : `fixture-${match.id}`;
    const id = match.providerRoundId ?? (roundLabel ? `round:${roundLabel}` : `date:${dateKey}`);
    const label = match.providerRoundLabel ?? (roundLabel ? `Round ${roundLabel}` : formatDate(match.matchDate));
    const existing = groups.get(id);
    if (existing) {
      existing.matches.push(match);
      if (dateMs(match.matchDate) < dateMs(existing.startsAt)) existing.startsAt = match.matchDate;
      continue;
    }

    groups.set(id, {
      id,
      label,
      startsAt: match.matchDate,
      rank: match.providerRoundOrdinal ?? (roundLabel ? Number(roundLabel) || dateMs(match.matchDate) : dateMs(match.matchDate)),
      matches: [match]
    });
  }

  return [...groups.values()].sort((left, right) => left.rank - right.rank || dateMs(left.startsAt) - dateMs(right.startsAt));
}

function addTeamFixture(map: Map<string, Map<string, PlannerFixture[]>>, roundId: string, fixture: PlannerFixture) {
  const roundMap = map.get(roundId) ?? new Map<string, PlannerFixture[]>();
  const fixtures = roundMap.get(fixture.teamId) ?? [];
  fixtures.push(fixture);
  roundMap.set(fixture.teamId, fixtures);
  map.set(roundId, roundMap);
}

function findOpponentTeamStat(match: TeamStrengthMatchInput, stat: TeamStrengthMatchInput["teamStats"][number]) {
  const opponentTeamId =
    stat.opponentTeamId ??
    (stat.teamId === match.homeTeamId ? match.awayTeamId : stat.teamId === match.awayTeamId ? match.homeTeamId : null);

  return (
    match.teamStats.find((candidate) => opponentTeamId && candidate.teamId === opponentTeamId) ??
    match.teamStats.find((candidate) => candidate.teamId !== stat.teamId) ??
    null
  );
}

function teamStatSide(match: TeamStrengthMatchInput, stat: TeamStrengthMatchInput["teamStats"][number]): TeamStrengthSide | null {
  if (stat.isHome === true) return "home";
  if (stat.isHome === false) return "away";
  if (stat.teamId === match.homeTeamId) return "home";
  if (stat.teamId === match.awayTeamId) return "away";
  return null;
}

function profileFromSamples(samples: TeamStrengthSample[], leaguePrior?: TeamStrengthProfile): TeamStrengthProfile {
  if (!leaguePrior) {
    return {
      home: strengthBlock(samples.filter((sample) => sample.side === "home")),
      away: strengthBlock(samples.filter((sample) => sample.side === "away")),
      overall: strengthBlock(samples)
    };
  }

  const overall = strengthBlock(samples, leaguePrior.overall, teamStrengthOverallPriorMatches);
  return {
    home: strengthBlock(
      samples.filter((sample) => sample.side === "home"),
      venueAdjustedStrengthPrior(overall, leaguePrior.home, leaguePrior.overall),
      teamStrengthVenuePriorMatches
    ),
    away: strengthBlock(
      samples.filter((sample) => sample.side === "away"),
      venueAdjustedStrengthPrior(overall, leaguePrior.away, leaguePrior.overall),
      teamStrengthVenuePriorMatches
    ),
    overall
  };
}

function strengthBlock(samples: TeamStrengthSample[], prior?: TeamStrengthBlock, priorMatches = 0): TeamStrengthBlock {
  return {
    matches: samples.length,
    xgForPerMatch: weightedStrengthAverage(samples, "xgFor", prior?.xgForPerMatch ?? null, priorMatches),
    xgAgainstPerMatch: weightedStrengthAverage(samples, "xgAgainst", prior?.xgAgainstPerMatch ?? null, priorMatches)
  };
}

function weightedStrengthAverage(
  samples: TeamStrengthSample[],
  field: "xgFor" | "xgAgainst",
  prior: number | null,
  priorMatches: number
) {
  const known = samples.filter((sample) => sample[field] !== null);
  const sampleWeight = sum(known.map((sample) => sample.weight));
  const priorWeight = prior !== null ? priorMatches : 0;
  if (sampleWeight + priorWeight <= 0) return null;
  return (sum(known.map((sample) => (sample[field] ?? 0) * sample.weight)) + (prior ?? 0) * priorWeight) / (sampleWeight + priorWeight);
}

function venueAdjustedStrengthPrior(overall: TeamStrengthBlock, leagueVenue: TeamStrengthBlock, leagueOverall: TeamStrengthBlock): TeamStrengthBlock {
  return {
    matches: 0,
    xgForPerMatch: venueAdjustedMetric(overall.xgForPerMatch, leagueVenue.xgForPerMatch, leagueOverall.xgForPerMatch),
    xgAgainstPerMatch: venueAdjustedMetric(overall.xgAgainstPerMatch, leagueVenue.xgAgainstPerMatch, leagueOverall.xgAgainstPerMatch)
  };
}

function venueAdjustedMetric(teamOverall: number | null, leagueVenue: number | null, leagueOverall: number | null) {
  if (teamOverall === null) return leagueVenue ?? leagueOverall;
  if (leagueVenue === null || leagueOverall === null || leagueOverall <= 0) return teamOverall;
  return teamOverall * (leagueVenue / leagueOverall);
}

function teamStrengthRecencyWeight(value: Date | string | null | undefined, referenceDateMs: number | null) {
  const valueMs = teamStrengthMatchDateMs(value);
  if (valueMs === null || referenceDateMs === null) return 1;
  const ageDays = Math.max(0, (referenceDateMs - valueMs) / 86_400_000);
  return 0.5 ** (ageDays / teamStrengthHalfLifeDays);
}

function teamStrengthMatchDateMs(value: Date | string | null | undefined) {
  if (!value) return null;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

function knownFantasyPosition(position: string | null | undefined) {
  const positionGroup = normalizeFantasyPosition(position);
  return positionGroup === "UNK" ? null : positionGroup;
}

function sportsRuFeaturedRowPosition(rowIndex: number) {
  if (rowIndex === 0) return "GK";
  if (rowIndex === 1) return "DEF";
  if (rowIndex === 2) return "MID";
  return "FWD";
}

function sportsRuFeaturedIndexPosition(index: number) {
  if (index === 0) return "GK";
  if (index <= 4) return "DEF";
  if (index <= 8) return "MID";
  return "FWD";
}

function sportsRuPriceScopes(scopes: SharedPlayerRowsScope[]) {
  const seen = new Set<string>();
  const priceScopes: Array<{ leagueId: bigint; season: string }> = [];

  for (const scope of scopes) {
    if (!scope.leagueId || !scope.season) continue;
    for (const season of sportsRuSeasonAliases(scope.season)) {
      const key = `${scope.leagueId}:${season}`;
      if (seen.has(key)) continue;
      seen.add(key);
      priceScopes.push({ leagueId: scope.leagueId, season });
    }
  }

  return priceScopes;
}

export function sportsRuAuthoritativeRosterOverrides(
  priceRows: SportsRuRosterPriceRow[],
  priceMaps: SportsRuPositionMapRow[],
  league: Pick<SharedLeagueSeasonOption, "leagueId" | "season" | "name" | "country">,
  requestedPlayerIds?: bigint[],
  protectedPlayerIds: ReadonlySet<string> = new Set()
): SharedRosterOverride[] {
  const mappedPlayerIdsByPriceId = new Map(
    priceMaps
      .filter((row) => row.internalEntityId)
      .map((row) => [row.providerEntityId, row.internalEntityId as string])
  );
  const requested = requestedPlayerIds === undefined ? null : new Set(requestedPlayerIds.map(String));
  const acceptedSeasons = new Set(sportsRuSeasonAliases(league.season));
  const seenPlayerIds = new Set<string>();
  const overrides: SharedRosterOverride[] = [];

  for (const row of priceRows) {
    if (row.leagueId !== league.leagueId || !acceptedSeasons.has(row.season) || !row.teamId || !row.team || !row.player) continue;
    const mappedPlayerId = mappedPlayerIdsByPriceId.get(row.id) ?? null;
    if (
      !mappedPlayerId
      || String(row.player.id) !== mappedPlayerId
      || (requested && !requested.has(mappedPlayerId))
      || protectedPlayerIds.has(mappedPlayerId)
    ) continue;
    if (seenPlayerIds.has(mappedPlayerId)) continue;
    seenPlayerIds.add(mappedPlayerId);
    overrides.push({
      leagueId: league.leagueId,
      season: league.season,
      teamId: row.teamId,
      playerId: row.player.id,
      position: sportsRuPricePosition(row),
      playerName: row.player.name,
      playerCountry: row.player.country,
      teamName: row.team.name,
      leagueName: league.name,
      leagueCountry: league.country
    });
  }

  return overrides;
}

export async function loadSportsRuAuthoritativeRosterContext(
  prisma: PrismaClient,
  league: Pick<SharedLeagueSeasonOption, "leagueId" | "season" | "name" | "country">,
  requestedPlayerIds?: bigint[],
  contestId?: string | null
) {
  const resolvedContestId = contestId ?? (await fantasyContestClient(prisma).findFirst({
    where: {
      provider: "SPORTS_RU",
      leagueId: league.leagueId,
      season: { in: sportsRuSeasonAliases(league.season) }
    },
    orderBy: { lastSyncedAt: "desc" },
    select: { id: true }
  }))?.id ?? "__missing_sports_ru_contest__";
  const [priceRows, protectedMemberships] = await Promise.all([
    prisma.fantasyPlayerPrice.findMany({
      where: {
        provider: "SPORTS_RU",
        contestId: resolvedContestId,
        leagueId: league.leagueId,
        season: { in: sportsRuSeasonAliases(league.season) }
      },
      include: {
        player: true,
        team: true
      },
      orderBy: { lastSeenAt: "desc" }
    }),
    prisma.teamPlayerSeason.findMany({
      where: {
        leagueId: league.leagueId,
        season: league.season,
        active: true,
        source: OFFICIAL_TRANSFER_ROSTER_SOURCE,
        ...(requestedPlayerIds !== undefined ? { playerId: { in: requestedPlayerIds } } : {})
      },
      select: { playerId: true }
    })
  ]);
  const priceMaps = priceRows.length > 0
    ? await prisma.providerEntityMap.findMany({
        where: {
          provider: "SPORTS_RU",
          contestId: resolvedContestId,
          providerSeason: { in: sportsRuSeasonAliases(league.season) },
          providerEntityType: "FANTASY_PLAYER_PRICE",
          providerEntityId: { in: priceRows.map((row) => row.id) },
          internalEntityType: "PLAYER",
          internalEntityId: { not: null },
          status: "MATCHED"
        },
        select: {
          providerEntityId: true,
          internalEntityId: true
        }
      })
    : [];

  return {
    priceRows,
    priceMaps,
    rosterOverrides: sportsRuAuthoritativeRosterOverrides(
      priceRows,
      priceMaps,
      league,
      requestedPlayerIds,
      new Set(protectedMemberships.map((row) => String(row.playerId)))
    )
  };
}

export function applySportsRuRosterOverrides(
  rosterRows: FantasyPlannerRosterRow[],
  overrides: SharedRosterOverride[]
): FantasyPlannerRosterRow[] {
  if (overrides.length === 0) return rosterRows;

  const overridesByPlayer = new Map(
    overrides.map((override) => [playerScopeKey(override.leagueId, override.season, override.playerId), override])
  );
  const sourceByPlayer = new Map<string, FantasyPlannerRosterRow>();
  for (const row of rosterRows) {
    const key = playerScopeKey(row.leagueId, row.season, row.playerId);
    const override = overridesByPlayer.get(key);
    const current = sourceByPlayer.get(key);
    if (!current || (override && row.teamId === override.teamId)) sourceByPlayer.set(key, row);
  }

  const effectiveRows = rosterRows.filter((row) =>
    !overridesByPlayer.has(playerScopeKey(row.leagueId, row.season, row.playerId))
  );
  for (const [key, override] of overridesByPlayer) {
    const source = sourceByPlayer.get(key);
    effectiveRows.push({
      leagueId: override.leagueId,
      season: override.season,
      teamId: override.teamId,
      playerId: override.playerId,
      position: override.position ?? source?.position ?? null,
      age: source?.age ?? override.age ?? null,
      nationality: source?.nationality ?? override.nationality ?? override.playerCountry,
      photoUrl: source?.photoUrl ?? override.photoUrl ?? null,
      isStarter: source?.isStarter ?? override.isStarter ?? false,
      player: { name: override.playerName },
      team: { name: override.teamName }
    });
  }
  return effectiveRows;
}

function playerScopeKey(leagueId: bigint, season: string, playerId: bigint) {
  return `${leagueId}:${season}:${playerId}`;
}

function priceLookup(
  priceRows: Array<{
    id: string;
    playerId: bigint | null;
    providerPlayerId: string | null;
    playerName: string;
    normalizedName: string;
    teamName: string;
    position: string | null;
    positionLabel?: string | null;
    sourceKind?: string | null;
    sourceRowIndex?: number | null;
    price: number;
    selectedByPercent?: number | null;
  }>,
  priceMaps: Array<{
    providerEntityId: string;
    internalEntityId: string | null;
  }>
) {
  const mappedPlayerIdsByPriceId = new Map(
    priceMaps
      .filter((row) => row.internalEntityId)
      .map((row) => [row.providerEntityId, row.internalEntityId as string])
  );
  const byPlayerId = new Map<string, (typeof priceRows)[number]>();
  for (const row of priceRows) {
    const mappedPlayerId = mappedPlayerIdsByPriceId.get(row.id);
    if (mappedPlayerId) {
      if (!byPlayerId.has(mappedPlayerId)) byPlayerId.set(mappedPlayerId, row);
    } else if (row.playerId) {
      const playerId = String(row.playerId);
      if (!byPlayerId.has(playerId)) byPlayerId.set(playerId, row);
    }
  }
  return {
    byPlayerId
  };
}

export function resolveFantasyPlannerPrice(
  priceRow: { price: number } | null | undefined,
  score: number | null,
  positionGroup: FantasyPositionGroup,
  provider = "SPORTS_RU"
): Pick<FantasyPlannerPlayer, "price" | "priceSource"> {
  if (priceRow) return { price: priceRow.price, priceSource: provider === FPL_PROVIDER ? "FPL" : "SPORTS_RU" };

  return {
    price: estimateFantasyPrice(score, positionGroup),
    priceSource: "ESTIMATED"
  };
}

export function resolveFantasyPlannerOwnership(
  priceRow: { selectedByPercent?: number | null } | null | undefined,
  forecastRow: { selectedByPercent?: number | null } | null | undefined
) {
  return fantasyOwnershipPercent(priceRow?.selectedByPercent)
    ?? fantasyOwnershipPercent(forecastRow?.selectedByPercent);
}

function fantasyOwnershipPercent(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : null;
}

function estimateFantasyPrice(score: number | null, positionGroup: FantasyPositionGroup) {
  const safeScore = Math.max(0, score ?? 0);
  const base = positionGroup === "GK" ? 4.5 : positionGroup === "DEF" ? 4.5 : positionGroup === "MID" ? 5 : 5.5;
  const multiplier = positionGroup === "GK" ? 0.28 : positionGroup === "DEF" ? 0.38 : positionGroup === "MID" ? 0.48 : 0.55;
  return Math.min(13.5, Math.max(3.5, roundFantasyValue(base + safeScore * multiplier)));
}

function fixtureMultiplier(fixture: FantasyFixtureProjection, positionGroup: FantasyPositionGroup) {
  const attack = fixture.attackMultiplier ?? 1;
  const defense = fixture.defenseMultiplier ?? 1;
  const weights = fixtureSignalWeights(positionGroup);
  const positionBlend = 1 + (attack - 1) * weights.attack + (defense - 1) * weights.defense;

  return clamp(positionBlend, 0.68, 1.35);
}

export function fantasyTeamShortName(metadata: unknown, fallback: string) {
  return providerTeamShortName({ metadata }) ?? fallback;
}

export function fantasyTeamShortNamesByTeamId(
  selectedSeasonTeams: Array<{ teamId: bigint; metadata: unknown }>,
  fallbackSeasonTeams: Array<{ teamId: bigint; metadata: unknown }>
) {
  const result = new Map<string, string>();
  for (const row of [...selectedSeasonTeams, ...fallbackSeasonTeams]) {
    const teamId = String(row.teamId);
    if (result.has(teamId)) continue;
    const shortName = providerTeamShortName({ metadata: row.metadata });
    if (shortName) result.set(teamId, shortName);
  }
  return result;
}

export function compareFantasyPlannerPlayers(left: FantasyPlannerPlayer, right: FantasyPlannerPlayer) {
  return (
    (right.roundPoints[0] ?? right.predictedFp ?? 0) - (left.roundPoints[0] ?? left.predictedFp ?? 0) ||
    priceSourceRank(right.priceSource) - priceSourceRank(left.priceSource) ||
    right.valueScore - left.valueScore ||
    left.name.localeCompare(right.name)
  );
}

function priceSourceRank(source: FantasyPlannerPlayer["priceSource"]) {
  return source === "SPORTS_RU" || source === FPL_PROVIDER ? 1 : 0;
}

function playerTeamKey(playerId: string | number | bigint, teamId: string | number | bigint) {
  return `${playerId}:${teamId}`;
}

function normalizeRoundLabel(value: string | null) {
  if (!value) return null;
  const match = value.match(/\d+/);
  return match?.[0] ?? value.trim();
}

function stringifyBigInt(value: bigint | null | undefined) {
  return value === null || value === undefined ? null : String(value);
}

function dateMs(value: Date | null) {
  return value?.getTime() ?? Number.MAX_SAFE_INTEGER;
}

function startOfTodayUtc(now: Date) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export function sportsRuSeasonAliases(season: string) {
  const values = new Set([season]);
  const long = season.match(/^(\d{4})\/(\d{4})$/);
  if (long) values.add(`${long[1]}/${long[2].slice(-2)}`);
  const short = season.match(/^(\d{4})\/(\d{2})$/);
  if (short) values.add(`${short[1]}/20${short[2]}`);
  return [...values];
}

export function displayLeagueName(league: SharedLeagueSeasonOption) {
  return macheteLeagueDisplayName({
    id: league.providerLeagueId,
    name: league.name,
    country: league.country,
    providerLeagueId: league.providerLeagueId
  });
}

function sum(values: Array<number | null | undefined>): number {
  let total = 0;
  for (const value of values) {
    total += value ?? 0;
  }
  return total;
}

function averageKnown(values: Array<number | null | undefined>) {
  const known = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (known.length === 0) return null;
  return sum(known) / known.length;
}

function expectedFormulaUsesBookmaker(model: ActiveScoringModel, position: FantasyPositionGroup) {
  if (!model.customFormulaEnabled) return false;
  const positionFormula = position === "GK"
    ? model.customFormulaGk
    : position === "DEF"
      ? model.customFormulaDef
      : position === "MID"
        ? model.customFormulaMid
        : position === "FWD"
          ? model.customFormulaFwd
          : null;
  const formula = positionFormula?.trim() || model.customFormula?.trim() || "";
  const normalized = formula.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  return normalized.includes("fixture_team_over_1_5_probability") || normalized.includes("fixture_clean_sheet_probability");
}

function poissonCleanSheetProbability(projectedXga: number | null) {
  if (projectedXga === null || !Number.isFinite(projectedXga) || projectedXga < 0) return null;
  return Math.exp(-projectedXga);
}

function relativeProbabilitySignal(actual: number | null | undefined, baseline: number | null) {
  if (actual === null || actual === undefined || !Number.isFinite(actual) || baseline === null || baseline <= 0) return 1;
  return clamp(actual / baseline, 0.8, 1.2);
}

function bookmakerSignalWeights(position: FantasyPositionGroup) {
  if (position === "GK" || position === "DEF") return { attack: 0.1, defense: 0.55 };
  if (position === "MID") return { attack: 0.45, defense: 0.15 };
  if (position === "FWD") return { attack: 0.6, defense: 0.05 };
  return { attack: 0.25, defense: 0.25 };
}

function fixtureSignalWeights(position: FantasyPositionGroup) {
  if (position === "GK" || position === "DEF") return { attack: 0.12, defense: 0.42 };
  if (position === "MID") return { attack: 0.32, defense: 0.12 };
  if (position === "FWD") return { attack: 0.48, defense: 0 };
  return { attack: 0.24, defense: 0.12 };
}
