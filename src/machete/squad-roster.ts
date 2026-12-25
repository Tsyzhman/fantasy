/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#player-identity */
import {
  sportsRuPricePosition, sportsRuSeasonAliases, type SportsRuPositionPriceRow,
  type SportsRuPositionMapRow
} from "./squad-price-roster";
import { ImportStatus, Prisma, type PrismaClient } from "@prisma/client";
import { OFFICIAL_TRANSFER_ROSTER_SOURCE } from "@/core_data/models";
import { normalizeSportsRuPlayerName } from "@/lib/providers/sports-ru-fantasy";
import { FPL_PROVIDER, FPL_SEASON } from "@/lib/providers/fpl";
import { providerTeamShortName } from "@/lib/teams/display";
import { type SharedLeagueSeasonOption, type SharedPlayerRowsScope, type SharedRosterOverride } from "./shared_read_model";
import { roundFantasyValue, type FantasyPlannerPlayer, type FantasyPositionGroup } from "./squad_logic";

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

export type ScopeContest = Pick<Prisma.FantasyContestGetPayload<object>,
  "id" | "provider" | "leagueId" | "season" | "lastSyncedAt" | "updatedAt" | "scheduleRevision">;

type FantasyContestDelegate = PrismaClient["fantasyContest"];

export function fantasyContestClient(prisma: PrismaClient): FantasyContestDelegate {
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

export async function hasCompletedCoreLeagueMatch(prisma: PrismaClient, league: Pick<SharedLeagueSeasonOption, "leagueId" | "season">) {
  const completed = await prisma.coreMatch.findFirst({
    where: { leagueId: league.leagueId, season: league.season, finished: true, cancelled: false },
    select: { id: true }
  });
  return Boolean(completed);
}

export async function loadBaltikaPlayerMetricsByName(prisma: PrismaClient, seasonNames: string[]) {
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

export function priceLookup(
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

function estimateFantasyPrice(score: number | null, positionGroup: FantasyPositionGroup) {
  const safeScore = Math.max(0, score ?? 0);
  const base = positionGroup === "GK" ? 4.5 : positionGroup === "DEF" ? 4.5 : positionGroup === "MID" ? 5 : 5.5;
  const multiplier = positionGroup === "GK" ? 0.28 : positionGroup === "DEF" ? 0.38 : positionGroup === "MID" ? 0.48 : 0.55;
  return Math.min(13.5, Math.max(3.5, roundFantasyValue(base + safeScore * multiplier)));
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

export function playerTeamKey(playerId: string | number | bigint, teamId: string | number | bigint) {
  return `${playerId}:${teamId}`;
}
