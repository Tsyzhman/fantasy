/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import { jsonByteLength, loadOrderCacheMetrics } from "./squad-price-roster";
import { type PrismaClient } from "@prisma/client";
import { ExpiringPromiseCache } from "@/lib/expiring-promise-cache";
import { FPL_PROVIDER } from "@/lib/providers/fpl";
import { defaultFantasyHistorySettings, fantasyHistorySettingsKey, type FantasyHistorySettings } from "./squad-history";
import { type SharedLeagueSeasonOption } from "./shared_read_model";
import { type FantasyPlannerPlayer } from "./squad_logic";
import { loadFantasySquadPlannerData } from "./squad-planner-data";
import { fantasyContestCacheMetadata } from "./squad-fixtures";
import { loadSportsRuAuthoritativeRosterContext, type ScopeContest } from "./squad-roster";
import { fantasyPlayerPoolTeamRefreshPlayerIds } from "./fantasy-player-pool-team-roster";
import { loadLatestFplOfficialScoreRevision } from "./squad-fpl-forecast";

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

export async function loadCachedFantasySquadPlayerPool(
  prisma: PrismaClient,
  userId: string,
  league: SharedLeagueSeasonOption,
  historySettings: FantasyHistorySettings = defaultFantasyHistorySettings,
  provider = "SPORTS_RU",
  contestId?: string | null,
  scope?: { contest: ScopeContest; rosterRevision?: string } | { searchTeams: readonly bigint[] }
) {
  const search = scope && "searchTeams" in scope && provider === "SPORTS_RU" ? scope.searchTeams : undefined;
  const resolved = scope && "contest" in scope ? scope : undefined;
  const contestMetadata = await fantasyContestCacheMetadata(prisma, league, provider, contestId, resolved?.contest);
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
    resolved?.rosterRevision ? `${contestMetadata.revision}:roster:${resolved.rosterRevision}` : contestMetadata.revision,
    provider,
    resolvedContestId,
    search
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
  contestId?: string | null,
  searchTeams?: readonly bigint[]
) {
  const search = contestId && searchTeams?.length && searchTeams.length <= 3
    ? [...new Set(searchTeams)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0) : undefined;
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
  const teams = search
    && !(fantasyPlayerFeaturePoolCache.hasFreshValue(fantasyPlayerFeaturePoolCacheKey(cacheKeyInput))
      && fantasyPlayerScoringOverlayCache.hasFreshValue(fantasyPlayerPoolCacheKey(cacheKeyInput)))
    ? search : undefined;
  const scoped = { ...cacheKeyInput, searchTeams: teams };
  const featureKey = fantasyPlayerFeaturePoolCacheKey(scoped);
  const overlayKey = fantasyPlayerPoolCacheKey(scoped);
  let fullPoolPromise: Promise<FantasyPlannerPlayer[]> | null = null;
  const loadFullPool = () => {
    fullPoolPromise ??= (async () => {
      // @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
      // An individual name still needs the entire effective club for team allocation.
      let playerIds: bigint[] | undefined;
      if (teams && contestId) {
        const [memberships, roster] = await Promise.all([
          prisma.teamPlayerSeason.findMany({
            where: { leagueId: league.leagueId, season: league.season, teamId: { in: teams }, active: true },
            select: { playerId: true, teamId: true }
          }),
          loadSportsRuAuthoritativeRosterContext(prisma, league, undefined, contestId)
        ]);
        const ids = fantasyPlayerPoolTeamRefreshPlayerIds(teams, memberships, roster.rosterOverrides);
        if (ids.length) playerIds = ids;
      }
      const data = await loadFantasySquadPlannerData(prisma, userId, league, null, {
        historySettings, skipSavedSquads: true, provider, contestId, playerIds
      });
      return data.players;
    })();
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
  searchTeams?: readonly bigint[];
}) {
  const scope = input.searchTeams?.length ? `:search-teams:${input.searchTeams.join(",")}` : "";
  return `${input.provider}:${input.contestId ?? "no-contest"}:${input.leagueId}:${input.season}:${input.leagueUpdatedAt.toISOString()}:${input.startingXiRevision}:${input.foontasyRevision}:${input.contestRevision}:${input.preferenceKey}:${input.historySettingsKey}${scope}`;
}

export function fantasyPlayerFeaturePoolCacheKey(
  input: Parameters<typeof fantasyPlayerPoolCacheKey>[0]
) {
  return `features:${fantasyPlayerPoolCacheKey({ ...input, preferenceKey: "shared" })}`;
}

export function fantasyPlayerPoolCacheMetrics() {
  return {
    loadOrder: loadOrderCacheMetrics(),
    featurePool: fantasyPlayerFeaturePoolCache.getMetrics(),
    scoringOverlay: fantasyPlayerScoringOverlayCache.getMetrics()
  };
}
