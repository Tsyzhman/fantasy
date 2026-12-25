/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import type { Prisma, PrismaClient } from "@prisma/client";
import { ExpiringPromiseCache } from "@/lib/expiring-promise-cache";
import type { SharedLeagueSeasonOption } from "./shared_read_model";
import { normalizeFantasyPosition, type FantasyPlannerPlayer } from "./squad_logic";
import { playerPhotoPublicUrl } from "./player-photo-cache";

export type SportsRuPositionPriceRow = {
  id: string;
  playerId: bigint | null;
  position: string | null;
  positionLabel?: string | null;
  sourceKind?: string | null;
  sourceRowIndex?: number | null;
};

export function sportsRuSeasonAliases(season: string) {
  const values = new Set([season]);
  const long = season.match(/^(\d{4})\/(\d{4})$/);
  if (long) values.add(`${long[1]}/${long[2].slice(-2)}`);
  const short = season.match(/^(\d{4})\/(\d{2})$/);
  if (short) values.add(`${short[1]}/20${short[2]}`);
  return [...values];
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

export function jsonByteLength(value: unknown) {
  const json = JSON.stringify(value);
  return json ? Buffer.byteLength(json, "utf8") : 0;
}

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

export function loadOrderCacheMetrics() {
  return fantasyPlayerLoadOrderCache.getMetrics();
}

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

export type SportsRuPositionMapRow = {
  providerEntityId: string;
  internalEntityId: string | null;
};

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
