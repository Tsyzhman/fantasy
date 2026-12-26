import { createHash, randomUUID } from "node:crypto";
import { readSquadXi } from "./squad-xi-read";
import { loadStartingXiRefreshes, startingXiFreshnessFromTeams } from "./starting-xi-freshness";
import { ROTATION_RISK_VERSION, ROTATION_RISK_TTL_MS } from "./rotation-risk";

import { Prisma, type PrismaClient } from "@prisma/client";

import { SPORTS_RU_MATCH_SOURCE } from "@/core_data/models";
import { isFantasySquadLeague, macheteLeagueDisplayName } from "@/lib/leagues/display";
import { createLogger } from "@/lib/logger";
import { readSnapshotListPlayers, snapshotMembershipMatches, userCanUseCurrentXiFantasyPlayerPoolSnapshot } from "./squad-snapshot-read";
import { fantasyPlayerPoolTeamRefreshPlayerIds } from "@/machete/fantasy-player-pool-team-roster";
import {
  buildFantasyStartingXiState,
  projectionXiState,
  changedFantasyStartingXiTeams
} from "@/machete/fantasy-player-pool-xi-revision";
import { defaultFantasyHistorySettings, fantasyHistorySettingsKey } from "@/machete/squad-history";
import { parseFantasyFixtureCalendar } from "@/machete/squad-fixture-calendar";
import { COMPONENT_PROJECTION_VERSION } from "@/machete/squad-projection";
import {
  fantasyPlayerProjectionDetails, toFantasyPlayerPoolListItem,
  type FantasyPlayerPoolListItem, type FantasyPlayerProjectionDetails
} from "@/machete/squad-player-dto";
import { sportsRuTransferRules } from "@/machete/squad_logic";
import {
  loadFantasySquadPlannerData,
  loadPricedSportsRoster,
  loadFantasySquadPlayerPoolBaseBatch,
  loadSportsRuAuthoritativeRosterContext,
  type FantasySquadPlannerData
} from "@/machete/squad_planner";
import type { SharedLeagueSeasonOption } from "@/machete/shared_read_model";

export const FANTASY_PLAYER_POOL_SNAPSHOT_CURRENT_XI = "CURRENT_XI";
export const FANTASY_PLAYER_POOL_SNAPSHOT_STATUS_READY = "READY";
export const FANTASY_PLAYER_POOL_SNAPSHOT_METADATA_VERSION = 1;
export const FANTASY_PLAYER_POOL_SNAPSHOT_SYSTEM_USER_ID = "fantasy-player-pool-snapshot";

export type FantasyPlayerPoolSnapshotVariant = typeof FANTASY_PLAYER_POOL_SNAPSHOT_CURRENT_XI;

export type FantasyPlayerPoolSnapshotMetadata = {
  version: typeof FANTASY_PLAYER_POOL_SNAPSHOT_METADATA_VERSION;
  providerIdentityVersion?: 1;
  providerScheduleRevision?: string | null;
  componentProjectionVersion?: number;
  rotationRiskVersion?: typeof ROTATION_RISK_VERSION;
  rotationRiskExpiresAt?: string;
  readiness: FantasySquadPlannerData["readiness"];
  rules: FantasySquadPlannerData["rules"];
  rounds: FantasySquadPlannerData["rounds"];
  bookmakerFavorites: FantasySquadPlannerData["bookmakerFavorites"];
  fixtureCalendar?: FantasySquadPlannerData["fixtureCalendar"];
  priceStatus: FantasySquadPlannerData["priceStatus"];
  historySeasonOptions: string[];
  startingXiTeamRevisions?: Record<string, string>;
  dataFreshness: {
    fotmobStatsAt: string | null;
    bookmakerOddsAt: string | null;
    startingXiOldest?: { teamName: string; at: string | null } | null;
    startingXiNewest?: { teamName: string; at: string | null } | null;
  };
};

export type FantasyPlayerPoolSnapshotRefreshResult = {
  scopes: number;
  snapshots: number;
  players: number;
  failed: Array<{ scope: string; variant: FantasyPlayerPoolSnapshotVariant; error: string }>;
};

type SnapshotScope = {
  contestId: string;
  scheduleRevision: string | null;
  league: SharedLeagueSeasonOption;
};

const logger = createLogger("fantasy-player-pool-snapshots");
const retainedSnapshotRevisions = 3;
const publishTransactionTimeoutMs = 120_000;

export async function refreshFantasyPlayerPoolSnapshots(
  prisma: PrismaClient,
  options: {
    leagueId?: bigint;
    season?: string;
    variants?: FantasyPlayerPoolSnapshotVariant[];
    onlyMissing?: boolean;
    lineupsOnly?: boolean;
  } = {}
): Promise<FantasyPlayerPoolSnapshotRefreshResult> {
  const scopes = await loadFantasyPlayerPoolSnapshotScopes(prisma, options);
  const variants = options.variants ?? [FANTASY_PLAYER_POOL_SNAPSHOT_CURRENT_XI];
  const result: FantasyPlayerPoolSnapshotRefreshResult = {
    scopes: scopes.length,
    snapshots: 0,
    players: 0,
    failed: []
  };

  // Build sequentially: each league pool is several megabytes and parallel
  // builds multiply transient heap and database connections without helping
  // the user-facing path.
  for (const scope of scopes) {
    for (const variant of variants) {
      try {
        // @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes
        // Never start a full forecast for a lineup change. Compare the full XI
        // vector so a different kickoff with the same eleven is also noticed.
        if (options.lineupsOnly) {
          const previous = await latestFantasyPlayerPoolSnapshot(prisma, { contestId: scope.contestId, variant });
          const metadata = parseFantasyPlayerPoolSnapshotMetadata(previous?.metadata);
          if (!previous || metadata?.componentProjectionVersion !== COMPONENT_PROJECTION_VERSION ||
              !metadata.startingXiTeamRevisions || !snapshotUsesProviderSchedule(metadata, scope.scheduleRevision)) continue;
          const current = await loadFantasyStartingXiState(prisma, scope.league);
          const teamIds = changedFantasyStartingXiTeams(metadata.startingXiTeamRevisions, current.teamRevisions);
          if (!teamIds.length) continue;
          const updated = await withFantasyPlayerPoolScopeLock(snapshotScopeKey(scope.league), () =>
            refreshCurrentXiTeamsSnapshotUnlocked(prisma, {
              leagueId: scope.league.leagueId, season: scope.league.season, teamIds, incrementalOnly: true
            })
          );
          if (updated && updated.id !== previous.id) {
            result.snapshots++;
            result.players += updated.playersCount;
          }
          continue;
        }
        if (options.onlyMissing) {
          const existing = await latestFantasyPlayerPoolSnapshot(prisma, { contestId: scope.contestId, variant });
          const metadata = parseFantasyPlayerPoolSnapshotMetadata(existing?.metadata);
          // @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes
          // @spec spec://modules/machete/FEAT-001-global-ranking-strategy#projection-precision
          // Upgrade old projections in the sequential worker.
          if (fantasyPlayerPoolSnapshotHasFixtureCalendar(existing?.metadata)
            && metadata?.providerIdentityVersion === 1
            && snapshotUsesProviderSchedule(metadata, scope.scheduleRevision)
            && metadata.componentProjectionVersion === COMPONENT_PROJECTION_VERSION
            && fantasyPlayerPoolSnapshotHasCurrentRotationRisk(existing?.metadata)
            && existing && await snapshotMatchesPrices(prisma, scope, existing)) continue;
        }
        const snapshot = await withFantasyPlayerPoolScopeLock(
          snapshotScopeKey(scope.league),
          () => buildAndPublishFantasyPlayerPoolSnapshot(prisma, scope, variant)
        );
        result.snapshots += 1;
        result.players += snapshot.playersCount;
      } catch (error) {
        const failure = {
          scope: `${scope.league.leagueId}:${scope.league.season}`,
          variant,
          error: errorMessage(error)
        };
        result.failed.push(failure);
        logger.error("Fantasy player-pool snapshot refresh failed; the prior READY revision was preserved.", failure);
      }
    }
  }

  return result;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
async function snapshotMatchesPrices(
  prisma: PrismaClient, scope: SnapshotScope, snapshot: { id: string; playersCount: number }
) {
  const ids = await loadPricedSportsRoster(prisma, scope.league, scope.contestId);
  return snapshotMembershipMatches(prisma, snapshot, ids);
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
export async function buildAndPublishFantasyPlayerPoolSnapshot(
  prisma: PrismaClient,
  scope: SnapshotScope,
  variant: FantasyPlayerPoolSnapshotVariant
) {
  const startedAt = new Date();
  // Pin the calculation and its revision to the same fixture and roster.
  const xiAfter = await loadFantasyStartingXiState(prisma, scope.league);
  const data = await loadFantasySquadPlannerData(
    prisma,
    FANTASY_PLAYER_POOL_SNAPSHOT_SYSTEM_USER_ID,
    scope.league,
    null,
    {
      readiness: undefined,
      projectionXi: xiAfter.xi,
      historySettings: defaultFantasyHistorySettings,
      skipSavedSquads: true,
      provider: "SPORTS_RU",
      contestId: scope.contestId
    }
  );
  if (!data.players.length) throw new Error("The planner returned an empty player pool.");
  const roster = await loadPricedSportsRoster(prisma, scope.league, scope.contestId);
  const known = new Set(data.players.map(player => player.playerId));
  const missing = roster.filter(id => !known.has(id));
  const additions = missing.length
    ? await loadFantasySquadPlayerPoolBaseBatch(prisma, scope.league, scope.contestId, missing)
    : [];
  const players = [...data.players, ...additions].map(snapshotPlayer);
  const complete = new Set(players.map(player => player.payload.playerId));
  if (players.length !== complete.size || complete.size !== roster.length || !roster.every(id => complete.has(id))) {
    throw new Error("Price roster changed or could not be resolved before snapshot publication.");
  }
  if (additions.length) {
    data.priceStatus = {
      ...data.priceStatus,
      sportsRuPrices: players.length,
      estimatedPrices: Math.max(0, data.priceStatus.estimatedPrices - additions.length)
    };
  }
  const dataFreshness = await loadFantasyPlayerPoolDataFreshness(prisma, scope.league);
  return publishFullFantasyPlayerPoolSnapshot(prisma, {
    scope,
    startedAt,
    variant,
    sourceXiRevision: xiAfter.revision,
    players,
    metadata: {
      ...fantasyPlayerPoolSnapshotMetadata(data, dataFreshness),
      providerScheduleRevision: scope.scheduleRevision,
      startingXiTeamRevisions: xiAfter.teamRevisions
    }
  });
}

export async function refreshCurrentXiTeamSnapshot(
  prisma: PrismaClient,
  input: { leagueId: bigint; season: string; teamId: bigint }
) {
  return refreshCurrentXiTeamsSnapshot(prisma, {
    leagueId: input.leagueId,
    season: input.season,
    teamIds: [input.teamId]
  });
}

export async function refreshCurrentXiTeamsSnapshot(
  prisma: PrismaClient,
  input: { leagueId: bigint; season: string; teamIds: bigint[] }
) {
  const teamIds = [...new Set(input.teamIds.map(String))].map(BigInt);
  if (teamIds.length === 0) return null;
  return withFantasyPlayerPoolScopeLock(teamRefreshScopeKey(input), () =>
    refreshCurrentXiTeamsSnapshotUnlocked(prisma, { ...input, teamIds })
  );
}

async function refreshCurrentXiTeamsSnapshotUnlocked(
  prisma: PrismaClient,
  input: { leagueId: bigint; season: string; teamIds: bigint[]; incrementalOnly?: boolean }
) {
  const scope = (await loadFantasyPlayerPoolSnapshotScopes(prisma, {
    leagueId: input.leagueId,
    season: input.season
  }))[0];
  if (!scope) return null;
  const previous = await latestFantasyPlayerPoolSnapshot(prisma, {
    contestId: scope.contestId,
    variant: FANTASY_PLAYER_POOL_SNAPSHOT_CURRENT_XI
  });
  if (!previous) {
    if (input.incrementalOnly) return null;
    return buildAndPublishFantasyPlayerPoolSnapshot(prisma, scope, FANTASY_PLAYER_POOL_SNAPSHOT_CURRENT_XI);
  }

  const previousMetadata = parseFantasyPlayerPoolSnapshotMetadata(previous.metadata);
  if (
    !previousMetadata?.startingXiTeamRevisions ||
    previousMetadata.providerIdentityVersion !== 1 ||
    !snapshotUsesProviderSchedule(previousMetadata, scope.scheduleRevision) ||
    previousMetadata.componentProjectionVersion !== COMPONENT_PROJECTION_VERSION ||
    (!input.incrementalOnly && !fantasyPlayerPoolSnapshotHasCurrentRotationRisk(previous.metadata)) ||
    !await snapshotMatchesPrices(prisma, scope, previous)
  ) {
    if (input.incrementalOnly) return null;
    return buildAndPublishFantasyPlayerPoolSnapshot(prisma, scope, FANTASY_PLAYER_POOL_SNAPSHOT_CURRENT_XI);
  }
  // @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
  // Recovered match history also changes league-wide comparisons in the pool.
  const previousStatsAt = Date.parse(previousMetadata.readiness.sportsRuInputs?.matchStatsAt
    ?? previousMetadata.dataFreshness.fotmobStatsAt ?? "");
  const statisticsAt = Number.isFinite(previousStatsAt) ? new Date(previousStatsAt) : previous.calculatedAt;
  const recoveredMatch = statisticsAt ? await prisma.rawMatchPayload.findFirst({
    where: {
      source: SPORTS_RU_MATCH_SOURCE,
      fetchedAt: { gt: statisticsAt },
      match: { leagueId: scope.league.leagueId, season: scope.league.season }
    },
    select: { matchId: true }
  }) : null;
  if (recoveredMatch) return input.incrementalOnly ? null
    : buildAndPublishFantasyPlayerPoolSnapshot(prisma, scope, FANTASY_PLAYER_POOL_SNAPSHOT_CURRENT_XI);

  const xiBefore = await loadFantasyStartingXiState(prisma, scope.league);
  // Compare the complete stored team vector, not merely the current global XI
  // hash. A second team's edit can arrive before the queue picked its request.
  const changedTeamIds = changedFantasyStartingXiTeams(previousMetadata.startingXiTeamRevisions, xiBefore.teamRevisions);
  if (changedTeamIds.length === 0) return previous;
  const [teamMemberships, authoritativeRoster] = await Promise.all([
    prisma.teamPlayerSeason.findMany({
      where: {
        leagueId: input.leagueId,
        season: input.season,
        teamId: { in: changedTeamIds },
        active: true
      },
      select: { playerId: true, teamId: true }
    }),
    loadSportsRuAuthoritativeRosterContext(prisma, scope.league, undefined, scope.contestId)
  ]);
  // The full pool also contains mapped Sports.ru players without an active
  // FotMob membership. Replacing a team from memberships alone drops those
  // players and changes the team-wide allocation used by its formulas.
  const playerIds = fantasyPlayerPoolTeamRefreshPlayerIds(
    changedTeamIds,
    teamMemberships,
    authoritativeRoster.rosterOverrides
  );
  if (playerIds.length === 0) {
    if (input.incrementalOnly) return null;
    return buildAndPublishFantasyPlayerPoolSnapshot(prisma, scope, FANTASY_PLAYER_POOL_SNAPSHOT_CURRENT_XI);
  }
  const data = await loadFantasySquadPlannerData(
    prisma,
    FANTASY_PLAYER_POOL_SNAPSHOT_SYSTEM_USER_ID,
    scope.league,
    null,
    {
      playerIds,
      projectionXi: xiBefore.xi,
      historySettings: defaultFantasyHistorySettings,
      skipSavedSquads: true,
      provider: "SPORTS_RU",
      contestId: scope.contestId
    }
  );
  const xiAfter = await loadFantasyStartingXiState(prisma, scope.league);
  if (xiBefore.revision !== xiAfter.revision) {
    throw new Error("Starting XI changed during a team refresh; the stale team revision was not published.");
  }
  const teamIds = new Set(changedTeamIds.map(String));
  const players = data.players
    .filter((player) => Boolean(player.teamId && teamIds.has(player.teamId)))
    .map(snapshotPlayer);
  if (players.length === 0) {
    throw new Error(`The planner returned no players for teams ${[...teamIds].join(", ")}.`);
  }
  const metadata = { ...previousMetadata, startingXiTeamRevisions: xiAfter.teamRevisions };

  return publishIncrementalTeamsFantasyPlayerPoolSnapshot(prisma, {
    scope,
    previousSnapshotId: previous.id,
    variant: FANTASY_PLAYER_POOL_SNAPSHOT_CURRENT_XI,
    sourceXiRevision: xiAfter.revision,
    teamIds: [...teamIds],
    players,
    metadata
  });
}

export async function latestFantasyPlayerPoolSnapshot(
  prisma: PrismaClient,
  input: {
    contestId: string;
    variant: FantasyPlayerPoolSnapshotVariant;
    snapshotId?: string | null;
  }
) {
  return prisma.fantasyPlayerPoolSnapshot.findFirst({
    where: {
      ...(input.snapshotId ? { id: input.snapshotId } : {}),
      provider: "SPORTS_RU",
      contestId: input.contestId,
      variant: input.variant,
      status: FANTASY_PLAYER_POOL_SNAPSHOT_STATUS_READY,
      historySettingsKey: fantasyHistorySettingsKey(defaultFantasyHistorySettings)
    },
    orderBy: [{ calculatedAt: "desc" }, { createdAt: "desc" }, { id: "asc" }]
  });
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
export async function loadFantasyPlayerPoolSnapshotPlayers(
  prisma: PrismaClient,
  input: {
    contestId: string;
    playerIds: readonly string[];
    expectedRoster?: readonly string[];
    fullRead?: { scheduleRevision: string | null };
    snapshotId?: string | null;
  }
) {
  const snapshot = await latestFantasyPlayerPoolSnapshot(prisma, {
    contestId: input.contestId,
    variant: FANTASY_PLAYER_POOL_SNAPSHOT_CURRENT_XI,
    snapshotId: input.snapshotId
  });
  const missing = { snapshot: null, players: [] as FantasyPlayerPoolListItem[] };
  if (!snapshot) return missing;
  if (input.fullRead) {
    const metadata = parseFantasyPlayerPoolSnapshotMetadata(snapshot.metadata);
    if (metadata?.providerIdentityVersion !== 1 || metadata.componentProjectionVersion !== COMPONENT_PROJECTION_VERSION ||
        !snapshotUsesProviderSchedule(metadata, input.fullRead.scheduleRevision) ||
        !fantasyPlayerPoolSnapshotHasCurrentRotationRisk(snapshot.metadata)) return missing;
  }
  if (input.expectedRoster && !await snapshotMembershipMatches(prisma, snapshot, input.expectedRoster)) {
    return { ...missing, mismatch: true, skippedSnapshotId: snapshot.id };
  }
  const players = await readSnapshotListPlayers(prisma, snapshot.id, input.playerIds);
  if (input.expectedRoster && players.length !== input.playerIds.length) return { ...missing, mismatch: true, skippedSnapshotId: snapshot.id };
  return { snapshot, players };
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
export async function loadSnapshotProjectionDetails(
  prisma: PrismaClient,
  input: {
    userId: string; provider: string; contestId: string; historySettingsKey: string;
    snapshotId: string | null; playerId: string;
  }
): Promise<FantasyPlayerProjectionDetails | null> {
  if (input.provider !== "SPORTS_RU" || !input.snapshotId || input.snapshotId.length > 128) return null;
  if (!await userCanUseCurrentXiFantasyPlayerPoolSnapshot(prisma, input.userId, input.historySettingsKey)) return null;
  const row = await prisma.fantasyPlayerPoolSnapshotPlayer.findUnique({
    where: {
      snapshotId_playerId: { snapshotId: input.snapshotId, playerId: input.playerId },
      snapshot: {
        provider: input.provider, contestId: input.contestId, historySettingsKey: input.historySettingsKey,
        variant: FANTASY_PLAYER_POOL_SNAPSHOT_CURRENT_XI, status: FANTASY_PLAYER_POOL_SNAPSHOT_STATUS_READY
      }
    },
    select: { projectionDetails: true }
  });
  const details = row?.projectionDetails;
  if (!details || typeof details !== "object" || Array.isArray(details) || details.playerId !== input.playerId) return null;
  return fantasyPlayerProjectionDetails(details as unknown as FantasyPlayerProjectionDetails);
}

export { userCanUseCurrentXiFantasyPlayerPoolSnapshot };

export async function loadFantasyStartingXiRevision(
  prisma: Pick<Prisma.TransactionClient, "teamPlayerSeason" | "$queryRaw">,
  league: Pick<SharedLeagueSeasonOption, "leagueId" | "season">
) {
  return (await loadFantasyStartingXiState(prisma, league)).revision;
}

async function loadFantasyStartingXiState(
  prisma: Pick<Prisma.TransactionClient, "teamPlayerSeason" | "$queryRaw">,
  league: Pick<SharedLeagueSeasonOption, "leagueId" | "season">
) {
  if (typeof prisma.$queryRaw === "function") return projectionXiState(await readSquadXi(prisma, league));
  const roster = await prisma.teamPlayerSeason.findMany({
    where: {
      leagueId: league.leagueId,
      season: league.season,
      active: true
    },
    select: { teamId: true, playerId: true, isStarter: true },
    orderBy: [{ teamId: "asc" }, { playerId: "asc" }]
  });
  return { ...buildFantasyStartingXiState(roster), xi: undefined };
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
export function parseFantasyPlayerPoolSnapshotMetadata(value: unknown): FantasyPlayerPoolSnapshotMetadata | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const metadata = value as Partial<FantasyPlayerPoolSnapshotMetadata>;
  if (metadata.version !== FANTASY_PLAYER_POOL_SNAPSHOT_METADATA_VERSION) return null;
  if (!metadata.readiness || !metadata.rules || !Array.isArray(metadata.rounds)) return null;
  if (!Array.isArray(metadata.bookmakerFavorites) || !metadata.priceStatus || !Array.isArray(metadata.historySeasonOptions)) return null;
  if (!metadata.dataFreshness || typeof metadata.dataFreshness !== "object") return null;
  return {
    ...(metadata as FantasyPlayerPoolSnapshotMetadata),
    rules: sportsRuTransferRules(metadata.rules, metadata.rounds)
  };
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
function snapshotUsesProviderSchedule(metadata: FantasyPlayerPoolSnapshotMetadata, revision: string | null) {
  const published = metadata.providerScheduleRevision === undefined
    ? metadata.readiness.sportsRuInputs?.scheduleRevision ?? null
    : metadata.providerScheduleRevision;
  return published === revision;
}

export function fantasyPlayerPoolSnapshotHasFixtureCalendar(value: unknown): boolean {
  const metadata = parseFantasyPlayerPoolSnapshotMetadata(value);
  const calendar = parseFantasyFixtureCalendar(metadata?.fixtureCalendar);
  if (!calendar) return false;
  const kickoffs = calendar.rounds.flatMap(round => {
    const kickoff = Date.parse(round.startsAt ?? "");
    return Number.isFinite(kickoff) ? [kickoff] : [];
  });
  return kickoffs.every((kickoff, index) => index === 0 || kickoff >= kickoffs[index - 1]);
}

/** @spec spec://modules/machete/FEAT-004-rotation-risk#contracts */
export function fantasyPlayerPoolSnapshotHasCurrentRotationRisk(value: unknown, now = Date.now()): boolean {
  const metadata = parseFantasyPlayerPoolSnapshotMetadata(value);
  return metadata?.rotationRiskVersion === ROTATION_RISK_VERSION && now < Date.parse(metadata.rotationRiskExpiresAt ?? "");
}

/** @spec spec://modules/machete/FEAT-004-rotation-risk#contracts */
function fantasyPlayerPoolSnapshotMetadata(
  data: FantasySquadPlannerData,
  dataFreshness: FantasyPlayerPoolSnapshotMetadata["dataFreshness"]
): FantasyPlayerPoolSnapshotMetadata {
  return {
    version: FANTASY_PLAYER_POOL_SNAPSHOT_METADATA_VERSION,
    // @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts
    // Rebuild legacy pools in the sequential worker; retain their ordinary UI until ready.
    providerIdentityVersion: 1,
    componentProjectionVersion: COMPONENT_PROJECTION_VERSION,
    rotationRiskVersion: ROTATION_RISK_VERSION,
    rotationRiskExpiresAt: new Date(data.players.reduce((expires, player) => Math.min(expires, Date.parse(player.rotationRisk?.expiresAt ?? "") || expires), Date.now() + ROTATION_RISK_TTL_MS)).toISOString(),
    readiness: data.readiness,
    rules: data.rules,
    rounds: data.rounds,
    bookmakerFavorites: data.bookmakerFavorites,
    fixtureCalendar: data.fixtureCalendar ?? null,
    priceStatus: data.priceStatus,
    historySeasonOptions: data.historySeasonOptions,
    dataFreshness
  };
}

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#freshness */
export async function loadFantasyPlayerPoolDataFreshness(
  prisma: PrismaClient,
  league: Pick<SharedLeagueSeasonOption, "leagueId" | "season">
) {
  const [fotmobStats, bookmakerOdds, startingXiTeams] = await Promise.all([
    prisma.matchPlayerStat.aggregate({
      where: {
        player: {
          seasonRosterEntries: {
            some: {
              leagueId: league.leagueId,
              season: league.season,
              active: true
            }
          }
        }
      },
      _max: { updatedAt: true }
    }),
    prisma.fixtureOddsSnapshot.aggregate({
      where: { match: { leagueId: league.leagueId, season: league.season } },
      _max: { fetchedAt: true }
    }),
    loadStartingXiRefreshes(prisma, league)
  ]);
  return {
    fotmobStatsAt: fotmobStats._max.updatedAt?.toISOString() ?? null,
    bookmakerOddsAt: bookmakerOdds._max.fetchedAt?.toISOString() ?? null,
    ...startingXiFreshnessFromTeams(startingXiTeams)
  };
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
async function requireCurrentProviderSchedule(tx: Prisma.TransactionClient, scope: SnapshotScope) {
  const [contest] = await tx.$queryRaw<Array<{ scheduleRevision: string | null }>>`
    SELECT schedule_revision AS "scheduleRevision"
    FROM sports_ru_fantasy_contests
    WHERE id = ${scope.contestId}
    FOR SHARE
  `;
  if (!contest || contest.scheduleRevision !== scope.scheduleRevision) {
    throw new Error("Provider calendar advanced before snapshot publication.");
  }
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
function snapshotPlayer(player: FantasySquadPlannerData["players"][number]) {
  return { payload: toFantasyPlayerPoolListItem(player), details: fantasyPlayerProjectionDetails(player) };
}

type SnapshotPlayer = ReturnType<typeof snapshotPlayer>;

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
export async function insertSnapshotPlayers(
  tx: Prisma.TransactionClient,
  snapshotId: string,
  players: readonly SnapshotPlayer[],
  copy?: { previousSnapshotId: string; teamIds: string[] }
) {
  if (copy) {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "fantasy_player_pool_snapshot_players" ("id", "snapshot_id", "player_id", "payload", "projection_details", "created_at")
      SELECT ${snapshotId} || ':' || previous."player_id", ${snapshotId}, previous."player_id", previous."payload", previous."projection_details", NOW()
      FROM "fantasy_player_pool_snapshot_players" AS previous
      WHERE previous."snapshot_id" = ${copy.previousSnapshotId}
        AND COALESCE(previous."payload"->>'teamId', '') NOT IN (${Prisma.join(copy.teamIds)})
    `);
  }
  // Keep the temporary serialized copy bounded during full and team refreshes.
  const batchSize = 64;
  for (let i = 0; i < players.length; i += batchSize) {
    await tx.fantasyPlayerPoolSnapshotPlayer.createMany({
      data: players.slice(i, i + batchSize).map(({ payload, details }) => ({
        id: `${snapshotId}:${payload.playerId}`, snapshotId, playerId: payload.playerId,
        payload: jsonInput(payload), projectionDetails: jsonInput(details)
      }))
    });
  }
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
async function publishFullFantasyPlayerPoolSnapshot(
  prisma: PrismaClient,
  input: {
    scope: SnapshotScope;
    variant: FantasyPlayerPoolSnapshotVariant;
    sourceXiRevision: string | null;
    startedAt: Date;
    players: SnapshotPlayer[];
    metadata: FantasyPlayerPoolSnapshotMetadata;
  }
) {
  const calculatedAt = new Date();
  // Preserve the hash of the compact JSON array without a full-pool string.
  const digest = createHash("sha256").update("[");
  input.players.forEach(({ payload }, index) => {
    if (index) digest.update(",");
    digest.update(JSON.stringify(payload));
  });
  const payloadHash = digest.update("]").digest("hex");
  const snapshotId = randomUUID();
  const revision = `${calculatedAt.toISOString()}:${payloadHash.slice(0, 16)}`;
  const snapshot = await prisma.$transaction(async (tx) => {
    const lockKey = `fantasy-player-pool-snapshot:${input.scope.contestId}:${input.variant}`;
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
    await requireCurrentProviderSchedule(tx, input.scope);
    const created = await tx.fantasyPlayerPoolSnapshot.create({
      data: {
        id: snapshotId,
        provider: "SPORTS_RU",
        contestId: input.scope.contestId,
        leagueId: input.scope.league.leagueId,
        season: input.scope.league.season,
        variant: input.variant,
        revision,
        sourceXiRevision: input.sourceXiRevision,
        historySettingsKey: fantasyHistorySettingsKey(defaultFantasyHistorySettings),
        status: FANTASY_PLAYER_POOL_SNAPSHOT_STATUS_READY,
        playersCount: input.players.length,
        payloadHash,
        metadata: jsonInput(input.metadata),
        calculatedAt
      }
    });
    await insertSnapshotPlayers(tx, snapshotId, input.players);
    // Keep requests submitted during calculation for the next pass.
    await tx.fantasyPlayerPoolRefreshRequest.deleteMany({
      where: { leagueId: input.scope.league.leagueId, season: input.scope.league.season, requestedAt: { lte: input.startedAt } }
    });
    await pruneFantasyPlayerPoolSnapshotRevisions(tx, input.scope.contestId, input.variant);
    return created;
  }, { maxWait: 10_000, timeout: publishTransactionTimeoutMs });
  return snapshot;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
async function publishIncrementalTeamsFantasyPlayerPoolSnapshot(
  prisma: PrismaClient,
  input: {
    scope: SnapshotScope;
    previousSnapshotId: string;
    variant: typeof FANTASY_PLAYER_POOL_SNAPSHOT_CURRENT_XI;
    sourceXiRevision: string;
    teamIds: string[];
    players: SnapshotPlayer[];
    metadata: FantasyPlayerPoolSnapshotMetadata;
  }
) {
  const calculatedAt = new Date();
  const snapshotId = randomUUID();
  const teamRevision = createHash("sha256").update(input.teamIds.slice().sort().join(",")).digest("hex").slice(0, 12);
  const revision = `${calculatedAt.toISOString()}:teams-${teamRevision}:${input.sourceXiRevision.slice(0, 16)}`;
  const snapshot = await prisma.$transaction(async (tx) => {
    const lockKey = `fantasy-player-pool-snapshot:${input.scope.contestId}:${input.variant}`;
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
    const latest = await tx.fantasyPlayerPoolSnapshot.findFirst({
      where: {
        provider: "SPORTS_RU",
        contestId: input.scope.contestId,
        variant: input.variant,
        status: FANTASY_PLAYER_POOL_SNAPSHOT_STATUS_READY
      },
      orderBy: [{ calculatedAt: "desc" }, { createdAt: "desc" }],
      select: { id: true }
    });
    if (latest?.id !== input.previousSnapshotId) {
      throw new Error("Fantasy player-pool snapshot advanced during an incremental refresh; retry from the latest revision.");
    }
    if (await loadFantasyStartingXiRevision(tx, input.scope.league) !== input.sourceXiRevision) {
      throw new Error("Starting XI advanced before team snapshot publication; stale revision was not published.");
    }
    await requireCurrentProviderSchedule(tx, input.scope);
    await tx.fantasyPlayerPoolSnapshot.create({
      data: {
        id: snapshotId,
        provider: "SPORTS_RU",
        contestId: input.scope.contestId,
        leagueId: input.scope.league.leagueId,
        season: input.scope.league.season,
        variant: input.variant,
        revision,
        sourceXiRevision: input.sourceXiRevision,
        historySettingsKey: fantasyHistorySettingsKey(defaultFantasyHistorySettings),
        status: FANTASY_PLAYER_POOL_SNAPSHOT_STATUS_READY,
        playersCount: 0,
        payloadHash: null,
        metadata: jsonInput(input.metadata),
        calculatedAt
      }
    });
    await insertSnapshotPlayers(tx, snapshotId, input.players, {
      previousSnapshotId: input.previousSnapshotId, teamIds: input.teamIds
    });
    const playersCount = await tx.fantasyPlayerPoolSnapshotPlayer.count({ where: { snapshotId } });
    const updated = await tx.fantasyPlayerPoolSnapshot.update({
      where: { id: snapshotId },
      data: { playersCount }
    });
    await pruneFantasyPlayerPoolSnapshotRevisions(tx, input.scope.contestId, input.variant);
    return updated;
  }, { maxWait: 10_000, timeout: publishTransactionTimeoutMs });
  return snapshot;
}

async function pruneFantasyPlayerPoolSnapshotRevisions(
  prisma: Prisma.TransactionClient,
  contestId: string,
  variant: FantasyPlayerPoolSnapshotVariant
) {
  const retained = await prisma.fantasyPlayerPoolSnapshot.findMany({
    where: {
      provider: "SPORTS_RU",
      contestId,
      variant,
      status: FANTASY_PLAYER_POOL_SNAPSHOT_STATUS_READY
    },
    orderBy: [{ calculatedAt: "desc" }, { createdAt: "desc" }],
    take: retainedSnapshotRevisions,
    select: { id: true }
  });
  await prisma.fantasyPlayerPoolSnapshot.deleteMany({
    where: {
      provider: "SPORTS_RU",
      contestId,
      variant,
      status: FANTASY_PLAYER_POOL_SNAPSHOT_STATUS_READY,
      id: { notIn: retained.map((row) => row.id) }
    }
  });
}

async function loadFantasyPlayerPoolSnapshotScopes(
  prisma: PrismaClient,
  options: { leagueId?: bigint; season?: string }
): Promise<SnapshotScope[]> {
  const seasons = await prisma.leagueSeason.findMany({
    where: {
      ...(options.leagueId ? { leagueId: options.leagueId } : {}),
      ...(options.season ? { season: options.season } : { isCurrent: true }),
      teams: { some: { active: true } }
    },
    include: { league: true },
    orderBy: [{ leagueId: "asc" }, { season: "desc" }]
  });
  const fantasySeasons = seasons.filter((row) => isFantasySquadLeague({ providerLeagueId: String(row.leagueId) }));
  if (fantasySeasons.length === 0) return [];
  const contests = await prisma.fantasyContest.findMany({
    where: {
      provider: "SPORTS_RU",
      OR: fantasySeasons.map((row) => ({ leagueId: row.leagueId, season: row.season }))
    },
    select: { id: true, leagueId: true, season: true, scheduleRevision: true }
  });
  const contestByScope = new Map(contests.map((contest) => [`${contest.leagueId}:${contest.season}`, contest]));
  return fantasySeasons.flatMap((row): SnapshotScope[] => {
    const contest = contestByScope.get(`${row.leagueId}:${row.season}`);
    if (!contest) return [];
    const name = row.name ?? row.league.name;
    const country = row.country ?? row.league.country;
    return [{
      contestId: contest.id,
      scheduleRevision: contest.scheduleRevision,
      league: {
        leagueId: row.leagueId,
        season: row.season,
        name,
        displayName: macheteLeagueDisplayName({
          id: String(row.leagueId),
          name,
          country,
          providerLeagueId: String(row.leagueId)
        }),
        country,
        providerLeagueId: String(row.leagueId),
        isCurrent: row.isCurrent,
        updatedAt: row.updatedAt
      }
    }];
  });
}

function jsonInput<T>(value: T): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

const globalForSnapshotScopeLocks = globalThis as unknown as {
  fantasyPlayerPoolSnapshotScopeLocks?: Map<string, Promise<void>>;
};

async function withFantasyPlayerPoolScopeLock<T>(scopeKey: string, work: () => Promise<T>): Promise<T> {
  const locks = globalForSnapshotScopeLocks.fantasyPlayerPoolSnapshotScopeLocks ??
    (globalForSnapshotScopeLocks.fantasyPlayerPoolSnapshotScopeLocks = new Map());
  const previous = locks.get(scopeKey) ?? Promise.resolve();
  let release: () => void = () => {};
  const current = new Promise<void>((resolve) => {
    release = () => resolve();
  });
  const queued = previous.then(() => current);
  locks.set(scopeKey, queued);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (locks.get(scopeKey) === queued) locks.delete(scopeKey);
  }
}

function snapshotScopeKey(scope: Pick<SharedLeagueSeasonOption, "leagueId" | "season">) {
  return `${scope.leagueId}:${scope.season}`;
}

function teamRefreshScopeKey(input: { leagueId: bigint; season: string }) {
  return `${input.leagueId}:${input.season}`;
}
