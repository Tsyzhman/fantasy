import { Prisma, type PrismaClient } from "@prisma/client";

import { calculateAlternativeScore, calculateFantasyScore, calculateScoringScore, getActiveScoringModelForSource, type ActiveScoringModel } from "@/lib/scoring";
import { getUserScoringModelForSource } from "@/lib/scoring/user-preferences";
import { historyRows, verifiedHistoryWithoutStats } from "@/providers/fotmob/verified-player-history";
import { compareNaturalText } from "@/lib/format";
import { leagueSeeds } from "@/lib/leagues/seed-data";
import { compareMacheteLeagues, macheteLeagueDisplayName } from "@/lib/leagues/display";
import { teamLogoUrlForSlug, validTeamLogoUrl } from "@/lib/teams/logo-assets";
import { providerTeamShortName } from "@/lib/teams/display";
import { normalizeName, slugify } from "@/lib/text";
import { compareFantasyPositions } from "@/lib/players/fantasy-position-order";
import { playingTimeWindows } from "./projection-formula-config";
import { daysAgo, matchWindowSeasonLabel, type MacheteMatchWindow } from "@/scoring/machete/match-window";
import { normalizeFantasyPosition, type FantasyPositionGroup } from "@/machete/squad_logic";
import {
  historicalOpponentAttackAdjustment,
  type HistoricalOpponentFactors,
  type OpponentAttackAdjustment
} from "./historical-opponent-strength";

export type SharedLeagueSeasonOption = {
  leagueId: bigint;
  season: string;
  name: string;
  displayName: string;
  country: string | null;
  providerLeagueId: string;
  isCurrent: boolean;
  updatedAt: Date;
};

export type SharedTeamCompetitionOption = SharedLeagueSeasonOption & {
  key: string;
  matchesCount: number;
  latestMatchDate: Date | null;
};

export type SharedTeamOption = {
  id: bigint;
  name: string;
  shortName: string | null;
  country: string | null;
  rawRef: string | null;
  logoUrl: string | null;
  startingXiChangedAt: Date | null;
};

export type SharedPlayerOption = {
  id: bigint;
  name: string;
  position: string | null;
  age: number | null;
  nationality: string | null;
};

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#player-identity */
export type SharedMachetePlayerRow = {
  id: string;
  playerId?: string;
  name: string;
  teamName?: string | null;
  teamShortName?: string | null;
  leagueName?: string | null;
  position: string | null;
  age: number | null;
  nationality: string | null;
  isStarter: boolean;
  matchesPlayed: number;
  minutesPlayed: number;
  goals: number;
  assists: number;
  shotsOnTarget: number;
  keyPasses: number;
  tackles: number;
  averageRating: number | null;
  averageRating10?: number | null;
  minuteHistoryProvenance?: SharedMinuteHistoryProvenance | null;
  opponentAttackAdjustment?: OpponentAttackAdjustment;
  fantasyScore: number | null;
  scoringScore: number | null;
  alternativeScore: number | null;
  recentFp: number[];
  expectedMinutes: number | null;
  minutesDeviation: number | null;
  startProbability: number | null;
  forecastConfidence: number | null;
  dataUpdatedAt: Date | null;
  hasBasicStats: boolean;
  rawMetrics?: Record<string, unknown>;
};

export type SharedMinuteHistoryProvenance = {
  source: "NONE" | "CURRENT_CLUB" | "PREVIOUS_CLUB_FALLBACK" | "MIXED";
  currentClubMatches: number;
  previousClubMatches: number;
  previousClubName: string | null;
  previousClubPenaltyFactor: number;
};

export type SharedPlayerRowsScope = {
  leagueId: bigint;
  season: string;
  teamId?: bigint | null;
};

export type SharedRosterOverride = {
  leagueId: bigint;
  season: string;
  teamId: bigint;
  playerId: bigint;
  position: string | null;
  playerName: string;
  playerCountry: string | null;
  teamName: string;
  leagueName: string;
  leagueCountry: string | null;
  age?: number | null;
  nationality?: string | null;
  photoUrl?: string | null;
  isStarter?: boolean;
  teamMetadata?: unknown;
};

export type SharedRosterRow = {
  leagueId: bigint;
  season: string;
  teamId: bigint;
  playerId: bigint;
  position: string | null;
  age: number | null;
  nationality: string | null;
  photoUrl: string | null;
  isStarter: boolean;
  player: {
    name: string;
    country: string | null;
  };
  team: {
    name: string;
  };
  seasonTeam: {
    metadata: unknown;
    leagueSeason: {
      name: string | null;
      country: string | null;
      league: {
        name: string;
        country: string | null;
      };
    };
  };
};

type SharedClubMembershipRow = {
  playerId: bigint;
  teamId: bigint;
  team: {
    name: string;
    country: string | null;
  };
  seasonTeam: {
    leagueSeason: {
      league: {
        name: string;
        country: string | null;
      };
    };
  };
};

export type SharedMacheteReadContext = {
  rosterRowsByKey: Map<string, Promise<SharedRosterRow[]>>;
  clubMembershipRowsByKey: Map<string, Promise<SharedClubMembershipRow[]>>;
  reportsByMatchSet: Map<string, Promise<Set<string>>>;
};

export function createSharedMacheteReadContext(): SharedMacheteReadContext {
  return {
    rosterRowsByKey: new Map(),
    clubMembershipRowsByKey: new Map(), reportsByMatchSet: new Map()
  };
}

export type SharedMatchWindowSummary = {
  officialMatches: number;
  matchesWithPlayerStats: number;
};

type MatchPlayerStatRecord = Awaited<ReturnType<typeof loadStatsForMatchIds>>[number] & {
  syntheticClubAbsence?: boolean;
  transferHistoryPenaltyFactor?: number;
};
type SharedPositionFilter = Exclude<FantasyPositionGroup, "UNK">;
type SharedTeamMatchRef = {
  id: bigint;
  matchDate: Date | null;
  season: string | null;
};

const AVERAGE_RATING_WINDOW = { kind: "last", matches: 10 } satisfies MacheteMatchWindow;

export async function loadSharedLeagueOptions(prisma: PrismaClient): Promise<SharedLeagueSeasonOption[]> {
  const options = await loadSharedLeagueSeasonOptions(prisma);
  return selectSharedLeagueOptions(options);
}

export function selectSharedLeagueOptions(options: SharedLeagueSeasonOption[]): SharedLeagueSeasonOption[] {
  const latestByLeagueId = new Map<string, SharedLeagueSeasonOption>();
  for (const option of options) {
    const key = String(option.leagueId);
    const current = latestByLeagueId.get(key);
    if (!current || preferSharedLeagueSeason(option, current)) {
      latestByLeagueId.set(key, option);
    }
  }

  return [...latestByLeagueId.values()].sort((left, right) =>
    compareMacheteLeagues(leagueDisplayInput(left), leagueDisplayInput(right)) || seasonRank(right.season) - seasonRank(left.season)
  );
}

export async function loadSharedLeagueSeasonOptions(prisma: PrismaClient): Promise<SharedLeagueSeasonOption[]> {
  const rows = await prisma.leagueSeason.findMany({
    where: {
      teams: {
        some: {
          active: true
        }
      }
    },
    include: {
      league: true
    },
    orderBy: [{ isCurrent: "desc" }, { updatedAt: "desc" }]
  });

  return rows
    .map((row) => {
      const providerLeagueId = String(row.leagueId);
      const name = row.name ?? row.league.name;
      const country = row.country ?? row.league.country;
      const displayName = macheteLeagueDisplayName({
        id: providerLeagueId,
        name,
        country,
        providerLeagueId
      });

      return {
        leagueId: row.leagueId,
        season: row.season,
        name,
        displayName,
        country,
        providerLeagueId,
        isCurrent: row.isCurrent,
        updatedAt: row.updatedAt
      };
    })
    .sort((left, right) =>
      compareMacheteLeagues(leagueDisplayInput(left), leagueDisplayInput(right)) || seasonRank(right.season) - seasonRank(left.season)
    );
}

export async function loadSharedLeagueSeason(prisma: PrismaClient, rawLeagueId: string | number | bigint, rawSeason?: string | null) {
  const leagueId = parseSharedBigInt(rawLeagueId);
  if (!leagueId) return null;
  const options = (await loadSharedLeagueSeasonOptions(prisma)).filter((option) => option.leagueId === leagueId);
  if (rawSeason) {
    const exactSeason = options.find((option) => option.season === rawSeason);
    if (exactSeason) return exactSeason;
  }
  return defaultSharedLeagueSeason(options);
}

export async function loadSharedTeamCompetitionOptions(prisma: PrismaClient, teamId: bigint): Promise<SharedTeamCompetitionOption[]> {
  const matches = await prisma.coreMatch.findMany({
    where: {
      finished: true,
      leagueId: { not: null },
      season: { not: null },
      OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }]
    },
    select: {
      leagueId: true,
      season: true,
      matchDate: true,
      league: {
        select: {
          name: true,
          country: true
        }
      }
    },
    orderBy: { matchDate: "desc" }
  });

  const grouped = new Map<
    string,
    {
      leagueId: bigint;
      season: string;
      matchesCount: number;
      latestMatchDate: Date | null;
      league: { name: string; country: string | null } | null;
    }
  >();

  for (const match of matches) {
    if (!match.leagueId || !match.season) continue;
    const key = sharedCompetitionKey(match.leagueId, match.season);
    const existing = grouped.get(key);
    if (existing) {
      existing.matchesCount += 1;
      if (dateMs(match.matchDate) > dateMs(existing.latestMatchDate)) existing.latestMatchDate = match.matchDate;
      continue;
    }

    grouped.set(key, {
      leagueId: match.leagueId,
      season: match.season,
      matchesCount: 1,
      latestMatchDate: match.matchDate,
      league: match.league
    });
  }

  if (grouped.size === 0) return [];

  const seasonRows = await prisma.leagueSeason.findMany({
    where: {
      OR: [...grouped.values()].map((group) => ({
        leagueId: group.leagueId,
        season: group.season
      }))
    },
    include: {
      league: true
    }
  });
  const seasonRowsByKey = new Map(seasonRows.map((row) => [sharedCompetitionKey(row.leagueId, row.season), row]));

  return [...grouped.values()]
    .map((group) => {
      const row = seasonRowsByKey.get(sharedCompetitionKey(group.leagueId, group.season));
      const providerLeagueId = String(group.leagueId);
      const name = row?.name ?? row?.league.name ?? group.league?.name ?? `League ${providerLeagueId}`;
      const country = row?.country ?? row?.league.country ?? group.league?.country ?? null;
      const displayName = macheteLeagueDisplayName({
        id: providerLeagueId,
        name,
        country,
        providerLeagueId
      });

      return {
        key: sharedCompetitionKey(group.leagueId, group.season),
        leagueId: group.leagueId,
        season: group.season,
        name,
        displayName,
        country,
        providerLeagueId,
        isCurrent: row?.isCurrent ?? false,
        updatedAt: row?.updatedAt ?? group.latestMatchDate ?? new Date(0),
        matchesCount: group.matchesCount,
        latestMatchDate: group.latestMatchDate
      };
    })
    .sort((left, right) => compareMacheteLeagues(leagueDisplayInput(left), leagueDisplayInput(right)) || seasonRank(right.season) - seasonRank(left.season));
}

export async function loadSharedLeagueTeams(prisma: PrismaClient, leagueId: bigint, season: string): Promise<SharedTeamOption[]> {
  const rows = await prisma.leagueSeasonTeam.findMany({
    where: {
      leagueId,
      season,
      active: true
    },
    include: {
      team: true
    },
    orderBy: {
      team: {
        name: "asc"
      }
    }
  });

  return rows.map((row) => ({
    id: row.team.id,
    name: row.team.name,
    shortName: providerTeamShortName({ metadata: row.metadata }),
    country: row.team.country,
    rawRef: row.team.rawRef,
    startingXiChangedAt: row.startingXiChangedAt,
    logoUrl: resolveSharedTeamLogoUrl({
      providerLeagueId: String(leagueId),
      teamName: row.team.name,
      rawRef: row.team.rawRef,
      metadata: row.metadata
    })
  }));
}

export function resolveSharedTeamLogoUrl(input: {
  providerLeagueId: string;
  teamName: string;
  rawRef: string | null | undefined;
  metadata: unknown;
}) {
  const metadataLogoUrl = metadataText(input.metadata, "logo_url");
  const shortName = metadataText(input.metadata, "short_name");

  return (
    localSharedTeamLogoUrl(input.providerLeagueId, input.teamName, shortName, metadataLogoUrl) ??
    renderableTeamLogoUrl(metadataLogoUrl) ??
    fotMobTeamLogoUrl(input.rawRef)
  );
}

export async function loadSharedTeamPlayers(prisma: PrismaClient, leagueId: bigint, season: string, teamId: bigint): Promise<SharedPlayerOption[]> {
  const rows = await prisma.teamPlayerSeason.findMany({
    where: {
      leagueId,
      season,
      teamId,
      active: true
    },
    include: {
      player: true
    },
    orderBy: {
      player: {
        name: "asc"
      }
    }
  });

  return rows.map((row) => ({
    id: row.playerId,
    name: row.player.name,
    position: row.position,
    age: row.age,
    nationality: row.nationality ?? row.player.country
  }));
}

async function loadSharedRosterRows(
  prisma: PrismaClient,
  rosterScopes: SharedPlayerRowsScope[],
  playerIds: bigint[] | undefined,
  readContext: SharedMacheteReadContext | undefined
) {
  const requestedPlayerIds = playerIds === undefined ? undefined : uniqueBigints(playerIds);
  const cacheKey = sharedRosterRowsCacheKey(rosterScopes, requestedPlayerIds);
  return loadFromReadContext(
    readContext?.rosterRowsByKey,
    cacheKey,
    () => prisma.teamPlayerSeason.findMany({
      where: {
        active: true,
        AND: [
          {
            OR: rosterScopes.map((scope) => ({
              leagueId: scope.leagueId,
              season: scope.season,
              ...(scope.teamId ? { teamId: scope.teamId } : {})
            }))
          },
          ...(requestedPlayerIds !== undefined
            ? [
                {
                  playerId: { in: requestedPlayerIds }
                }
              ]
            : [])
        ]
      },
      include: {
        player: true,
        team: true,
        seasonTeam: {
          include: {
            leagueSeason: {
              include: {
                league: true
              }
            }
          }
        }
      },
      orderBy: [{ team: { name: "asc" } }, { player: { name: "asc" } }]
    }) as Promise<SharedRosterRow[]>
  );
}

function sharedRosterRowsCacheKey(scopes: SharedPlayerRowsScope[], playerIds: bigint[] | undefined) {
  const scopeKey = [...new Set(scopes.map((scope) =>
    `${scope.leagueId}:${scope.season}:${scope.teamId ?? "*"}`
  ))].sort().join(",");
  const playerKey = playerIds === undefined
    ? "*"
    : [...new Set(playerIds.map(String))].sort().join(",");
  return `${scopeKey}|players=${playerKey}`;
}

async function loadFromReadContext<Key, Value>(
  cache: Map<Key, Promise<Value>> | undefined,
  key: Key,
  loader: () => Promise<Value>
) {
  if (!cache) return loader();
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = loader();
  cache.set(key, pending);
  try {
    return await pending;
  } catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  }
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
function rosterIdentity(row: SharedRosterRow) {
  return {
    id: `${row.leagueId}:${row.season}:${row.teamId}:${row.playerId}`,
    name: row.player.name,
    teamName: row.team.name,
    teamShortName: providerTeamShortName({ metadata: row.seasonTeam.metadata })
  };
}

export async function loadSharedMachetePlayerRows(
  prisma: PrismaClient,
  input: {
    scopes: SharedPlayerRowsScope[];
    rosterScopes?: SharedPlayerRowsScope[];
    position?: string;
    minMinutes?: string;
    matchWindow: MacheteMatchWindow;
    combineTeamCompetitions?: boolean;
    includeIdentity?: (row: ReturnType<typeof rosterIdentity>) => boolean;
    fallbackToRecentLeagueHistory?: boolean;
    fallbackToRecentPlayerHistory?: boolean;
    fallbackToRecentClubHistory?: boolean;
    fallbackLeagueIds?: bigint[];
    scoringModel?: ActiveScoringModel;
    userId?: string | null;
    playerIds?: bigint[];
    rosterOverrides?: SharedRosterOverride[];
    ignoreStarterFlags?: boolean;
    historicalOpponentFactors?: HistoricalOpponentFactors;
    readContext?: SharedMacheteReadContext;
  }
): Promise<SharedMachetePlayerRow[]> {
  const scopes = input.scopes.filter((scope) => scope.leagueId && scope.season);
  const rosterScopes = (input.rosterScopes ?? scopes).filter((scope) => scope.leagueId && scope.season);
  if (rosterScopes.length === 0) return [];

  const positionFilter = parseSharedPositionFilter(input.position);
  const rosterRowsFromDb = await loadSharedRosterRows(
    prisma,
    rosterScopes,
    input.playerIds,
    input.readContext
  );
  const requestedPlayerIds = input.playerIds === undefined
    ? null
    : new Set(uniqueBigints(input.playerIds).map(String));
  const rosterOverrides = (input.rosterOverrides ?? []).filter((override) =>
    (!requestedPlayerIds || requestedPlayerIds.has(String(override.playerId)))
    && rosterScopes.some((scope) =>
      scope.leagueId === override.leagueId
      && scope.season === override.season
      && (!scope.teamId || scope.teamId === override.teamId)
    )
  );
  const effectiveRosterRows = input.ignoreStarterFlags
    ? applySharedRosterOverrides(rosterRowsFromDb, rosterOverrides).map((row) => ({ ...row, isStarter: false }))
    : applySharedRosterOverrides(rosterRowsFromDb, rosterOverrides);
  const positioned = positionFilter
    ? effectiveRosterRows.filter((row) => normalizeFantasyPosition(row.position) === positionFilter)
    : effectiveRosterRows;
  // Combined rows derive their identity from multiple competitions after aggregation.
  const include = !input.combineTeamCompetitions && input.includeIdentity;
  const rosterRows = include ? positioned.filter(row => include(rosterIdentity(row))) : positioned;

  if (rosterRows.length === 0) return [];

  const teamScopes = new Map<string, SharedPlayerRowsScope>();
  for (const scope of scopes) {
    if (!scope.teamId) continue;
    const key = teamScopeKey(scope.leagueId, scope.season, scope.teamId);
    if (!teamScopes.has(key)) teamScopes.set(key, { leagueId: scope.leagueId, season: scope.season, teamId: scope.teamId });
  }

  if (!input.rosterScopes) {
    for (const row of rosterRows) {
      const key = teamScopeKey(row.leagueId, row.season, row.teamId);
      if (!teamScopes.has(key)) teamScopes.set(key, { leagueId: row.leagueId, season: row.season, teamId: row.teamId });
    }
  }

  const matchRefWindow = input.matchWindow.kind === "last" && input.matchWindow.matches < AVERAGE_RATING_WINDOW.matches
    ? AVERAGE_RATING_WINDOW
    : input.matchWindow;
  const loadedMatchRefsByTeamScope = await loadSharedTeamMatchRefsBatch(prisma, [...teamScopes.values()], matchRefWindow);
  const matchRefsByTeamScope = new Map(
    [...loadedMatchRefsByTeamScope.entries()].map(([key, refs]) => [
      key,
      input.matchWindow.kind === "last" ? refs.slice(0, input.matchWindow.matches) : refs
    ])
  );
  const ratingMatchRefsByTeamScope = new Map<string, SharedTeamMatchRef[]>();
  const selectedWindowAlreadyCoversRating =
    input.matchWindow.kind === "all" ||
    input.matchWindow.kind === "last";
  if (selectedWindowAlreadyCoversRating) {
    for (const [key, refs] of loadedMatchRefsByTeamScope) {
      ratingMatchRefsByTeamScope.set(
        key,
        uniqueMatchRefs(refs)
          .sort((left, right) => dateMs(right.matchDate) - dateMs(left.matchDate))
          .slice(0, AVERAGE_RATING_WINDOW.matches)
      );
    }
  } else {
    const loadedRatingRefs = await loadSharedTeamMatchRefsBatch(prisma, [...teamScopes.values()], AVERAGE_RATING_WINDOW);
    for (const [key, refs] of loadedRatingRefs) ratingMatchRefsByTeamScope.set(key, refs);
  }

  const matchIdsByTeamScope = new Map([...matchRefsByTeamScope.entries()].map(([key, matches]) => [key, matches.map((match) => match.id)]));
  const ratingMatchIdsByTeamScope = new Map([...ratingMatchRefsByTeamScope.entries()].map(([key, matches]) => [key, matches.map((match) => match.id)]));
  const matchDateById = new Map<string, Date | null>();
  for (const matches of [...matchRefsByTeamScope.values(), ...ratingMatchRefsByTeamScope.values()]) {
    for (const match of matches) matchDateById.set(String(match.id), match.matchDate);
  }
  const limitedMatchRefsByTeam = groupScopeMatchRefsByTeam(teamScopes.values(), matchRefsByTeamScope, input.matchWindow);
  const ratingMatchRefsByTeam = groupScopeMatchRefsByTeam(teamScopes.values(), ratingMatchRefsByTeamScope, AVERAGE_RATING_WINDOW);
  const limitedMatchIdsByTeam = matchIdsByTeam(limitedMatchRefsByTeam);
  const ratingMatchIdsByTeam = matchIdsByTeam(ratingMatchRefsByTeam);
  const allMatchIds = uniqueBigints([...matchIdsByTeamScope.values()].flat());
  const scopedMatchIds = input.combineTeamCompetitions && input.matchWindow.kind === "last" ? uniqueBigints([...limitedMatchIdsByTeam.values()].flat()) : allMatchIds;
  const ratingMatchIds = uniqueBigints([
    ...(input.combineTeamCompetitions ? ratingMatchIdsByTeam.values() : ratingMatchIdsByTeamScope.values())
  ].flat());
  const stats = await loadStatsForMatchIds(
    prisma,
    uniqueBigints([...scopedMatchIds, ...ratingMatchIds]),
    uniqueBigints(rosterRows.map((row) => row.teamId)),
    uniqueBigints(rosterRows.map((row) => row.playerId))
  );
  const statsByTeamPlayer = groupStatsByTeamPlayer(stats);
  const clubHistory = input.fallbackToRecentClubHistory && !input.fallbackToRecentPlayerHistory
    ? await loadRecentClubPlayerHistory(
        prisma,
        uniqueBigints(rosterRows.map((row) => row.playerId)),
        uniqueBigints(input.fallbackLeagueIds ?? []),
        currentTeamIdsByPlayer(rosterRows),
        input.readContext
      )
    : null;
  const fallbackStats = clubHistory?.stats ?? (input.fallbackToRecentLeagueHistory || input.fallbackToRecentPlayerHistory
    ? await loadRecentPlayerHistory(
        prisma,
        uniqueBigints(rosterRows.map((row) => row.playerId)),
        input.fallbackToRecentPlayerHistory ? [] : uniqueBigints(scopes.map((scope) => scope.leagueId))
      )
    : []);
  for (const row of fallbackStats) matchDateById.set(String(row.matchId), row.match.matchDate);
  for (const refs of clubHistory?.matchRefsByTeamId.values() ?? []) {
    for (const ref of refs) matchDateById.set(String(ref.id), ref.matchDate);
  }
  const fallbackStatsByPlayer = groupStatsByPlayer(fallbackStats);
  const reports = clubHistory
    ? await loadTeamReports(prisma, [
        ...scopedMatchIds,
        ...[...clubHistory.matchRefsByTeamId.values()].flatMap(refs => refs.map(ref => ref.id))
      ], input.readContext)
    : new Set<string>();
  const scoringModel = input.scoringModel ?? (input.userId
    ? await getUserScoringModelForSource(prisma, input.userId, "MACHETE")
    : await getActiveScoringModelForSource("MACHETE", prisma));
  const minimumMinutes = input.minMinutes ? Number(input.minMinutes) : null;

  if (input.combineTeamCompetitions) {
    const rosterRowsByTeamPlayer = new Map<string, typeof rosterRows>();
    for (const row of rosterRows) {
      const key = teamPlayerKey(row.teamId, row.playerId);
      const rows = rosterRowsByTeamPlayer.get(key) ?? [];
      rows.push(row);
      rosterRowsByTeamPlayer.set(key, rows);
    }

    return [...rosterRowsByTeamPlayer.values()]
      .map((rows) => {
        const first = rows[0];
        const allowedMatchIds = new Set((limitedMatchIdsByTeam.get(String(first.teamId)) ?? []).map(String));
        const allowedRatingMatchIds = new Set((ratingMatchIdsByTeam.get(String(first.teamId)) ?? []).map(String));

        const scopedStats = (statsByTeamPlayer.get(teamPlayerKey(first.teamId, first.playerId)) ?? []).filter((stat) => allowedMatchIds.has(String(stat.matchId)));
        const scopedRatingStats = (statsByTeamPlayer.get(teamPlayerKey(first.teamId, first.playerId)) ?? []).filter((stat) => allowedRatingMatchIds.has(String(stat.matchId)));
        const mergedHistory = clubHistory
          ? mergeTransferPlayerStats(
              scopedStats,
              fallbackStatsByPlayer.get(String(first.playerId)) ?? [],
              first.teamId,
              first.playerId,
              first.season,
              limitedMatchRefsByTeam.get(String(first.teamId)) ?? [],
              clubHistory.matchRefsByTeamId,
              clubHistory.teamNameById,
              reports,
              matchDateById,
              input.matchWindow
            )
          : {
              stats: mergeRecentPlayerStats(scopedStats, fallbackStatsByPlayer.get(String(first.playerId)) ?? [], matchDateById, input.matchWindow),
              provenance: minuteHistoryProvenance(scopedStats.length, 0, null)
            };
        const playerStats = mergedHistory.stats;
        const ratingStats = mergeRecentPlayerStats(scopedRatingStats, fallbackStatsByPlayer.get(String(first.playerId)) ?? [], matchDateById, AVERAGE_RATING_WINDOW);
        const position = inferSharedPosition(firstNonEmpty(rows.map((row) => row.position)), playerStats, matchDateById);
        const leagueNames = uniqueStrings(rows.map(leagueNameForRosterRow));
        const aggregate = aggregateSharedStats(
          playerStats, position, scoringModel, matchDateById, input.matchWindow, ratingStats,
          mergedHistory.provenance, input.historicalOpponentFactors
        );

        return {
          id: `combined:${first.teamId}:${first.playerId}:${rows.map((row) => `${row.leagueId}:${row.season}`).join("|")}`,
          playerId: String(first.playerId),
          name: first.player.name,
          teamName: first.team.name,
          teamShortName: firstNonEmpty(rows.map((row) => providerTeamShortName({ metadata: row.seasonTeam.metadata }))),
          leagueName: formatCombinedLeagueNames(leagueNames),
          position,
          age: rows.find((row) => row.age !== null)?.age ?? null,
          nationality: firstNonEmpty(rows.map((row) => row.nationality ?? row.player.country)),
          isStarter: rows.some((row) => row.isStarter),
          ...aggregate,
          hasBasicStats:
            aggregate.hasBasicStats ||
            (fallbackStatsByPlayer.get(String(first.playerId)) ?? []).some((stat) => isSharedBasicStatComplete(stat, position))
        };
      })
      .filter((row) => (minimumMinutes !== null && Number.isFinite(minimumMinutes) ? row.minutesPlayed >= minimumMinutes : true));
  }

  return rosterRows
    .map((row) => {
      const teamKey = teamScopeKey(row.leagueId, row.season, row.teamId);
      const allowedMatchIds = new Set((matchIdsByTeamScope.get(teamKey) ?? []).map(String));
      const allowedRatingMatchIds = new Set((ratingMatchIdsByTeamScope.get(teamKey) ?? []).map(String));
      const scopedStats = (statsByTeamPlayer.get(teamPlayerKey(row.teamId, row.playerId)) ?? []).filter((stat) => allowedMatchIds.has(String(stat.matchId)));
      const scopedRatingStats = (statsByTeamPlayer.get(teamPlayerKey(row.teamId, row.playerId)) ?? []).filter((stat) => allowedRatingMatchIds.has(String(stat.matchId)));
      const mergedHistory = clubHistory
        ? mergeTransferPlayerStats(
            scopedStats,
            fallbackStatsByPlayer.get(String(row.playerId)) ?? [],
            row.teamId,
            row.playerId,
            row.season,
            matchRefsByTeamScope.get(teamKey) ?? [],
            clubHistory.matchRefsByTeamId,
            clubHistory.teamNameById,
            reports,
            matchDateById,
            input.matchWindow
          )
        : {
            stats: mergeRecentPlayerStats(scopedStats, fallbackStatsByPlayer.get(String(row.playerId)) ?? [], matchDateById, input.matchWindow),
            provenance: minuteHistoryProvenance(scopedStats.length, 0, null)
          };
      const playerStats = mergedHistory.stats;
      const ratingStats = mergeRecentPlayerStats(scopedRatingStats, fallbackStatsByPlayer.get(String(row.playerId)) ?? [], matchDateById, AVERAGE_RATING_WINDOW);
      const position = inferSharedPosition(row.position, playerStats, matchDateById);
      const aggregate = aggregateSharedStats(
        playerStats, position, scoringModel, matchDateById, input.matchWindow, ratingStats,
        mergedHistory.provenance, input.historicalOpponentFactors
      );
      const leagueName = leagueNameForRosterRow(row);

      return {
        ...rosterIdentity(row),
        playerId: String(row.playerId),
        leagueName,
        position,
        age: row.age,
        nationality: row.nationality ?? row.player.country,
        isStarter: row.isStarter,
        ...aggregate,
        hasBasicStats:
          aggregate.hasBasicStats ||
          (fallbackStatsByPlayer.get(String(row.playerId)) ?? []).some((stat) => isSharedBasicStatComplete(stat, position))
      };
    })
    .filter((row) => (minimumMinutes !== null && Number.isFinite(minimumMinutes) ? row.minutesPlayed >= minimumMinutes : true));
}

export function applySharedRosterOverrides(
  rosterRows: SharedRosterRow[],
  overrides: SharedRosterOverride[]
): SharedRosterRow[] {
  if (overrides.length === 0) return rosterRows;

  const overrideByPlayerScope = new Map<string, SharedRosterOverride>();
  for (const override of overrides) {
    overrideByPlayerScope.set(rosterPlayerScopeKey(override.leagueId, override.season, override.playerId), override);
  }

  const sourceByPlayerScope = new Map<string, SharedRosterRow>();
  for (const row of rosterRows) {
    const key = rosterPlayerScopeKey(row.leagueId, row.season, row.playerId);
    const override = overrideByPlayerScope.get(key);
    const current = sourceByPlayerScope.get(key);
    if (!current || (override && row.teamId === override.teamId)) sourceByPlayerScope.set(key, row);
  }

  const result = rosterRows.filter((row) =>
    !overrideByPlayerScope.has(rosterPlayerScopeKey(row.leagueId, row.season, row.playerId))
  );
  for (const [key, override] of overrideByPlayerScope) {
    const source = sourceByPlayerScope.get(key);
    result.push({
      leagueId: override.leagueId,
      season: override.season,
      teamId: override.teamId,
      playerId: override.playerId,
      position: override.position ?? source?.position ?? null,
      age: source?.age ?? override.age ?? null,
      nationality: source?.nationality ?? override.nationality ?? override.playerCountry,
      photoUrl: source?.photoUrl ?? override.photoUrl ?? null,
      isStarter: source?.isStarter ?? override.isStarter ?? false,
      player: {
        name: override.playerName,
        country: override.playerCountry
      },
      team: {
        name: override.teamName
      },
      seasonTeam: {
        metadata: override.teamMetadata ?? null,
        leagueSeason: {
          name: override.leagueName,
          country: override.leagueCountry,
          league: {
            name: override.leagueName,
            country: override.leagueCountry
          }
        }
      }
    });
  }
  return result;
}

function rosterPlayerScopeKey(leagueId: bigint, season: string, playerId: bigint) {
  return `${leagueId}:${season}:${playerId}`;
}

export function sortSharedMacheteRows<T extends SharedMachetePlayerRow>(rows: T[], sort: string) {
  return [...rows].sort((left, right) => compareSharedMacheteRows(left, right, sort));
}

export async function loadSharedTeamMatchIds(
  prisma: PrismaClient,
  leagueId: bigint,
  season: string,
  teamId: bigint,
  window: MacheteMatchWindow
) {
  const matches = await loadSharedTeamMatchRefs(prisma, leagueId, season, teamId, window);
  return matches.map((match) => match.id);
}

export async function loadSharedMatchWindowSummary(
  prisma: PrismaClient,
  scopes: SharedPlayerRowsScope[],
  window: MacheteMatchWindow
): Promise<SharedMatchWindowSummary | null> {
  const teamScopes = new Map<string, SharedPlayerRowsScope>();
  for (const scope of scopes) {
    if (!scope.teamId) continue;
    const key = teamScopeKey(scope.leagueId, scope.season, scope.teamId);
    teamScopes.set(key, scope);
  }
  if (teamScopes.size === 0) return null;

  const matchRefsByTeamScope = await loadSharedTeamMatchRefsBatch(prisma, [...teamScopes.values()], window);

  const matchIdsByTeam = groupScopeMatchIdsByTeam(teamScopes.values(), matchRefsByTeamScope, window);
  const officialMatchIds = uniqueBigints([...matchIdsByTeam.values()].flat());
  if (officialMatchIds.length === 0) return { officialMatches: 0, matchesWithPlayerStats: 0 };

  const teamIds = uniqueBigints([...teamScopes.values()].map((scope) => scope.teamId).filter((teamId): teamId is bigint => Boolean(teamId)));
  const statMatches = await prisma.matchPlayerStat.findMany({
    where: {
      matchId: { in: officialMatchIds },
      teamId: { in: teamIds }
    },
    select: {
      matchId: true
    },
    distinct: ["matchId"]
  });

  return {
    officialMatches: officialMatchIds.length,
    matchesWithPlayerStats: statMatches.length
  };
}

async function loadSharedTeamMatchRefs(
  prisma: PrismaClient,
  leagueId: bigint,
  season: string,
  teamId: bigint,
  window: MacheteMatchWindow,
  options: { deferLastLimit?: boolean } = {}
) {
  const seasonFilter = window.kind === "season" ? matchWindowSeasonLabel(season, window.offset, String(leagueId)) : null;
  const dateFilter = window.kind === "days" ? { gte: daysAgo(window.days) } : undefined;
  const matches = await prisma.coreMatch.findMany({
    where: {
      finished: true,
      leagueId,
      ...(seasonFilter ? { season: seasonFilter } : {}),
      ...(dateFilter ? { matchDate: dateFilter } : {}),
      OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }]
    },
    orderBy: { matchDate: "desc" },
    take: window.kind === "last" && !options.deferLastLimit ? window.matches : undefined,
    select: { id: true, matchDate: true, season: true }
  });

  return matches;
}

async function loadSharedTeamMatchRefsBatch(
  prisma: PrismaClient,
  scopes: SharedPlayerRowsScope[],
  window: MacheteMatchWindow
) {
  const requestedScopes = scopes.filter((scope): scope is SharedPlayerRowsScope & { teamId: bigint } => Boolean(scope.teamId));
  if (requestedScopes.length === 0) return new Map<string, SharedTeamMatchRef[]>();

  const queriesByKey = new Map<string, { leagueId: bigint; season: string | null; teamId: bigint }>();
  const queryKeyByScopeKey = new Map<string, string>();
  for (const scope of requestedScopes) {
    const seasonFilter = window.kind === "season" ? matchWindowSeasonLabel(scope.season, window.offset, String(scope.leagueId)) : null;
    const queryKey = sharedTeamMatchQueryKey(scope.leagueId, seasonFilter, scope.teamId);
    queriesByKey.set(queryKey, { leagueId: scope.leagueId, season: seasonFilter, teamId: scope.teamId });
    queryKeyByScopeKey.set(teamScopeKey(scope.leagueId, scope.season, scope.teamId), queryKey);
  }
  const queries = [...queriesByKey.values()];
  const dateFilter = window.kind === "days" ? { gte: daysAgo(window.days) } : undefined;
  const queryWhere = (query: (typeof queries)[number]) => ({
    leagueId: query.leagueId,
    ...(query.season ? { season: query.season } : {}),
    OR: [{ homeTeamId: query.teamId }, { awayTeamId: query.teamId }]
  });
  const singleQuery = queries.length === 1 ? queries[0] : null;
  const matches = await prisma.coreMatch.findMany({
    where: {
      finished: true,
      ...(dateFilter ? { matchDate: dateFilter } : {}),
      ...(singleQuery ? queryWhere(singleQuery) : { OR: queries.map(queryWhere) })
    },
    orderBy: [{ matchDate: "desc" }, { id: "desc" }],
    ...(singleQuery && window.kind === "last" ? { take: window.matches } : {}),
    select: { id: true, matchDate: true, season: true, leagueId: true, homeTeamId: true, awayTeamId: true }
  });

  const refsByQueryKey = new Map<string, SharedTeamMatchRef[]>();
  for (const queryKey of queriesByKey.keys()) refsByQueryKey.set(queryKey, []);
  for (const match of matches) {
    const ref = { id: match.id, matchDate: match.matchDate, season: match.season };
    if (match.leagueId === undefined || (match.homeTeamId === undefined && match.awayTeamId === undefined)) {
      for (const [queryKey, query] of queriesByKey) {
        if (query.season && match.season && query.season !== match.season) continue;
        refsByQueryKey.get(queryKey)!.push(ref);
      }
      continue;
    }
    if (!match.leagueId) continue;
    for (const teamId of [match.homeTeamId, match.awayTeamId]) {
      if (!teamId) continue;
      for (const seasonFilter of [match.season, null]) {
        const queryKey = sharedTeamMatchQueryKey(match.leagueId, seasonFilter, teamId);
        refsByQueryKey.get(queryKey)?.push(ref);
      }
    }
  }

  for (const [queryKey, refs] of refsByQueryKey) {
    const ordered = uniqueMatchRefs(refs).sort((left, right) => compareMatchRefsAscending(right, left));
    refsByQueryKey.set(queryKey, window.kind === "last" ? ordered.slice(0, window.matches) : ordered);
  }
  const refsByScopeKey = new Map<string, SharedTeamMatchRef[]>();
  for (const [scopeKey, queryKey] of queryKeyByScopeKey) refsByScopeKey.set(scopeKey, refsByQueryKey.get(queryKey) ?? []);
  return refsByScopeKey;
}

function sharedTeamMatchQueryKey(leagueId: bigint, season: string | null, teamId: bigint) {
  return `${leagueId}:${season ?? "*"}:${teamId}`;
}

export async function loadSharedTeamFixtures(prisma: PrismaClient, leagueId: bigint, season: string, teamId: bigint, limit = 8) {
  return prisma.coreMatch.findMany({
    where: {
      leagueId,
      season,
      OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }]
    },
    include: {
      homeTeam: { select: { name: true } },
      awayTeam: { select: { name: true } }
    },
    orderBy: { matchDate: "desc" },
    take: limit
  });
}

export function parseSharedBigInt(value: string | number | bigint | null | undefined) {
  if (value === null || value === undefined || value === "") return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

export function sharedCompetitionKey(leagueId: string | number | bigint, season: string) {
  return `${leagueId}:${season}`;
}

export function parseSharedCompetitionKey(value: string | null | undefined) {
  const raw = value?.trim();
  if (!raw) return null;
  const separatorIndex = raw.indexOf(":");
  if (separatorIndex <= 0 || separatorIndex >= raw.length - 1) return null;
  const leagueId = parseSharedBigInt(raw.slice(0, separatorIndex));
  const season = raw.slice(separatorIndex + 1);
  if (!leagueId || !season) return null;
  return { leagueId, season };
}

export function seasonRank(season: string) {
  const parts = season.match(/\d{2,4}/g);
  if (!parts?.length) return Number.NEGATIVE_INFINITY;

  const startYear = Number(parts[0]);
  if (!Number.isFinite(startYear)) return Number.NEGATIVE_INFINITY;

  let endYear = startYear;
  if (parts[1]) {
    endYear = Number(parts[1]);
    if (parts[1].length === 2) {
      endYear = Math.floor(startYear / 100) * 100 + endYear;
      if (endYear < startYear) endYear += 100;
    }
  }

  return endYear * 10_000 + startYear;
}

function defaultSharedLeagueSeason(options: SharedLeagueSeasonOption[]) {
  return options.reduce<SharedLeagueSeasonOption | null>((current, option) => (!current || preferSharedLeagueSeason(option, current) ? option : current), null);
}

function parseSharedPositionFilter(position: string | null | undefined): SharedPositionFilter | null {
  const normalized = normalizeFantasyPosition(position);
  return normalized === "UNK" ? null : normalized;
}

function preferSharedLeagueSeason(candidate: SharedLeagueSeasonOption, current: SharedLeagueSeasonOption) {
  if (candidate.isCurrent !== current.isCurrent) return candidate.isCurrent;

  const candidateRank = seasonRank(candidate.season);
  const currentRank = seasonRank(current.season);
  if (candidateRank !== currentRank) return candidateRank > currentRank;

  return dateMs(candidate.updatedAt) > dateMs(current.updatedAt);
}

async function loadStatsForMatchIds(prisma: PrismaClient, matchIds: bigint[], teamIds: bigint[] = [], playerIds: bigint[] = []) {
  if (matchIds.length === 0) return [];

  return prisma.matchPlayerStat.findMany({
    where: {
      matchId: { in: matchIds },
      ...(teamIds.length > 0 ? { teamId: { in: teamIds } } : {}),
      ...(playerIds.length > 0 ? { playerId: { in: playerIds } } : {})
    }
  });
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
async function loadRecentPlayerHistory(prisma: PrismaClient, playerIds: bigint[], leagueIds: bigint[]) {
  if (playerIds.length === 0) return [];

  const rows = await prisma.matchPlayerStat.findMany({
    where: {
      playerId: { in: playerIds },
      match: {
        ...(leagueIds.length > 0 ? { leagueId: { in: leagueIds } } : {}),
        finished: true,
        cancelled: false,
        matchDate: { not: null }
      }
    },
    include: {
      match: {
        select: {
          matchDate: true,
          status: true
        }
      }
    },
    orderBy: [{ match: { matchDate: "asc" } }, { matchId: "asc" }]
  });

  const detailed = rows.filter((row) => row.match.status !== "SEASON_AGGREGATE");
  // Only the all-competitions history path may use player-level observations.
  // Never mix a profile game into a player with a detailed match history.
  if (leagueIds.length || !prisma.playerArchiveFetchState) return detailed;
  const seen = new Set(rows.map(row => row.playerId));
  const missing = playerIds.filter(playerId => !seen.has(playerId));
  if (!missing.length) return detailed;
  // @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness
  const evidence = await verifiedHistoryWithoutStats(prisma, missing);
  const now = new Date();
  for (const row of evidence) detailed.push(...historyRows(row.playerId, row.verifiedHistory, now));
  return detailed;
}

async function loadRecentClubPlayerHistory(
  prisma: PrismaClient,
  playerIds: bigint[],
  leagueIds: bigint[] = [],
  currentTeamsByPlayer = new Map<string, Set<string>>(),
  readContext?: SharedMacheteReadContext
) {
  if (playerIds.length === 0) {
    return {
      stats: [],
      teamNameById: new Map<string, string>(),
      matchRefsByTeamId: new Map<string, SharedTeamMatchRef[]>()
    };
  }

  const membershipKey = [...new Set(playerIds.map(String))].sort().join(",");
  const memberships = await loadFromReadContext(
    readContext?.clubMembershipRowsByKey,
    membershipKey,
    () => prisma.teamPlayerSeason.findMany({
      where: { playerId: { in: playerIds } },
      select: {
        playerId: true,
        teamId: true,
        team: { select: { name: true, country: true } },
        seasonTeam: {
          select: {
            leagueSeason: {
              select: {
                league: { select: { name: true, country: true } }
              }
            }
          }
        }
      }
    }) as Promise<SharedClubMembershipRow[]>
  );
  const clubMemberships = memberships.filter(isClubRosterMembership);
  const allowedPairs = new Set(clubMemberships.map(row => teamPlayerKey(row.teamId, row.playerId)));
  const teamNameById = new Map(clubMemberships.map(row => [String(row.teamId), row.team.name] as const));
  const clubTeamIds = uniqueBigints(clubMemberships.map((row) => row.teamId));
  if (supportsRawQueries(prisma)) {
    const bounded = await loadBoundedRecentClubHistory(
      prisma,
      clubMemberships,
      leagueIds,
      allowedPairs,
      currentTeamsByPlayer
    );
    return {
      stats: bounded.stats,
      teamNameById,
      matchRefsByTeamId: bounded.matchRefsByTeamId
    };
  }
  const [stats, clubMatches] = await Promise.all([
    loadRecentPlayerHistory(prisma, playerIds, leagueIds),
    clubTeamIds.length > 0
      ? prisma.coreMatch.findMany({
          where: {
            finished: true,
            cancelled: false,
            matchDate: { not: null },
            ...(leagueIds.length > 0 ? { leagueId: { in: leagueIds } } : {}),
            OR: [{ homeTeamId: { in: clubTeamIds } }, { awayTeamId: { in: clubTeamIds } }]
          },
          select: { id: true, matchDate: true, season: true, homeTeamId: true, awayTeamId: true },
          orderBy: [{ matchDate: "asc" }, { id: "asc" }]
        })
      : Promise.resolve([])
  ]);
  const matchRefsByTeamId = new Map<string, SharedTeamMatchRef[]>();
  const clubTeamIdSet = new Set(clubTeamIds.map(String));
  for (const match of clubMatches) {
    for (const teamId of [match.homeTeamId, match.awayTeamId]) {
      if (!teamId || !clubTeamIdSet.has(String(teamId))) continue;
      const key = String(teamId);
      const refs = matchRefsByTeamId.get(key) ?? [];
      refs.push({ id: match.id, matchDate: match.matchDate, season: match.season });
      matchRefsByTeamId.set(key, refs);
    }
  }
  return {
    stats: stats.filter((stat) => stat.teamId && allowedPairs.has(teamPlayerKey(stat.teamId, stat.playerId))),
    teamNameById,
    matchRefsByTeamId
  };
}

type RecentClubCandidate = {
  playerId: bigint;
  teamId: bigint;
  latestMatchDate: Date;
  season: string | null;
};

type RawRecentClubStat = Awaited<ReturnType<typeof loadStatsForMatchIds>>[number] & {
  matchDate: Date;
  matchStatus: string | null;
};

async function loadBoundedRecentClubHistory(
  prisma: PrismaClient,
  memberships: SharedClubMembershipRow[],
  leagueIds: bigint[],
  allowedPairs: Set<string>,
  currentTeamsByPlayer: Map<string, Set<string>>
) {
  const eligible = new Map(memberships
    .filter(row => !currentTeamsByPlayer.get(String(row.playerId))?.has(String(row.teamId)))
    .map(row => [teamPlayerKey(row.teamId, row.playerId), row]));
  if (!eligible.size) return { stats: [], matchRefsByTeamId: new Map<string, SharedTeamMatchRef[]>() };
  const pairs = Prisma.join([...eligible.values()].map(row =>
    Prisma.sql`(${row.playerId}::bigint, ${row.teamId}::bigint)`
  ));
  const leagueFilter = leagueIds.length > 0
    ? Prisma.sql`AND match_row."league_id" IN (${Prisma.join(leagueIds)})`
    : Prisma.sql``;
  const candidates = await prisma.$queryRaw<RecentClubCandidate[]>(Prisma.sql`
    SELECT DISTINCT ON (stats."player_id", stats."team_id")
      stats."player_id" AS "playerId",
      stats."team_id" AS "teamId",
      match_row."match_date" AS "latestMatchDate",
      match_row."season" AS "season"
    FROM (VALUES ${pairs}) AS eligible("player_id", "team_id")
    JOIN "match_player_stats" stats USING ("player_id", "team_id")
    INNER JOIN "matches" match_row ON match_row."id" = stats."match_id"
    WHERE match_row."finished" = TRUE
      AND match_row."cancelled" = FALSE
      AND match_row."match_date" IS NOT NULL
      AND match_row."status" IS DISTINCT FROM 'SEASON_AGGREGATE'
      ${leagueFilter}
    ORDER BY stats."player_id", stats."team_id", match_row."match_date" DESC, match_row."id" DESC
  `);
  const previousClubByPlayer = new Map<string, RecentClubCandidate>();
  for (const candidate of [...candidates].sort((left, right) =>
    dateMs(right.latestMatchDate) - dateMs(left.latestMatchDate) || compareBigints(right.teamId, left.teamId)
  )) {
    const playerKey = String(candidate.playerId);
    if (previousClubByPlayer.has(playerKey)) continue;
    if (!allowedPairs.has(teamPlayerKey(candidate.teamId, candidate.playerId))) continue;
    if (currentTeamsByPlayer.get(playerKey)?.has(String(candidate.teamId))) continue;
    previousClubByPlayer.set(playerKey, candidate);
  }
  const previousClubs = [...previousClubByPlayer.values()];
  if (previousClubs.length === 0) {
    return { stats: [] as Array<MatchPlayerStatRecord & { match: { matchDate: Date; status: string | null } }>, matchRefsByTeamId: new Map<string, SharedTeamMatchRef[]>() };
  }

  const requestedPlayerTeams = Prisma.join(previousClubs.map((candidate) =>
    Prisma.sql`(${candidate.playerId}, ${candidate.teamId})`
  ));
  const rawStats = await prisma.$queryRaw<RawRecentClubStat[]>(Prisma.sql`
    WITH requested("player_id", "team_id") AS (
      VALUES ${requestedPlayerTeams}
    ), ranked AS (
      SELECT
        stats.*,
        match_row."match_date" AS "history_match_date",
        match_row."status" AS "history_match_status",
        ROW_NUMBER() OVER (
          PARTITION BY stats."player_id", stats."team_id"
          ORDER BY match_row."match_date" DESC, match_row."id" DESC
        ) AS "history_rank"
      FROM requested
      INNER JOIN "match_player_stats" stats
        ON stats."player_id" = requested."player_id"
       AND stats."team_id" = requested."team_id"
      INNER JOIN "matches" match_row ON match_row."id" = stats."match_id"
      WHERE match_row."finished" = TRUE
        AND match_row."cancelled" = FALSE
        AND match_row."match_date" IS NOT NULL
        AND match_row."status" IS DISTINCT FROM 'SEASON_AGGREGATE'
        ${leagueFilter}
    )
    SELECT
      "match_id" AS "matchId",
      "player_id" AS "playerId",
      "team_id" AS "teamId",
      "opponent_team_id" AS "opponentTeamId",
      "is_home" AS "isHome",
      "started",
      "substituted_in" AS "substitutedIn",
      "substituted_out" AS "substitutedOut",
      "minutes",
      "position",
      "shirt_number" AS "shirtNumber",
      "goals",
      "assists",
      "yellow_cards" AS "yellowCards",
      "red_cards" AS "redCards",
      "saves",
      "goals_conceded" AS "goalsConceded",
      "clean_sheet" AS "cleanSheet",
      "xg",
      "xgot",
      "xa",
      "shots",
      "shots_on_target" AS "shotsOnTarget",
      "key_passes" AS "keyPasses",
      "chances_created" AS "chancesCreated",
      "tackles_won" AS "tacklesWon",
      "interceptions",
      "clearances",
      "duels_won" AS "duelsWon",
      "aerials_won" AS "aerialsWon",
      "recoveries",
      "touches_in_opp_box" AS "touchesInOppBox",
      "fouls_won" AS "foulsWon",
      "penalties_won" AS "penaltiesWon",
      "rating",
      "created_at" AS "createdAt",
      "updated_at" AS "updatedAt",
      "history_match_date" AS "matchDate",
      "history_match_status" AS "matchStatus"
    FROM ranked
    WHERE "history_rank" <= ${FORMULA_HISTORY_MATCHES}
    ORDER BY "history_match_date" ASC, "match_id" ASC
  `);
  const stats = rawStats.map(({ matchDate, matchStatus, ...stat }) => ({
    ...stat,
    match: { matchDate, status: matchStatus }
  }));

  const previousTeamSeasons = new Map<string, { teamId: bigint; season: string }>();
  for (const candidate of previousClubs) {
    if (!candidate.season) continue;
    previousTeamSeasons.set(`${candidate.teamId}:${candidate.season}`, { teamId: candidate.teamId, season: candidate.season });
  }
  const matchRefsByTeamId = new Map<string, SharedTeamMatchRef[]>();
  if (previousTeamSeasons.size === 0) return { stats, matchRefsByTeamId };
  const requestedTeamSeasons = Prisma.join([...previousTeamSeasons.values()].map((scope) =>
    Prisma.sql`(${scope.teamId}, ${scope.season})`
  ));
  const rawMatchRefs = await prisma.$queryRaw<Array<SharedTeamMatchRef & { teamId: bigint }>>(Prisma.sql`
    WITH requested("team_id", "season") AS (
      VALUES ${requestedTeamSeasons}
    ), ranked AS (
      SELECT
        requested."team_id" AS "requested_team_id",
        match_row."id",
        match_row."match_date",
        match_row."season",
        ROW_NUMBER() OVER (
          PARTITION BY requested."team_id", requested."season"
          ORDER BY match_row."match_date" DESC, match_row."id" DESC
        ) AS "history_rank"
      FROM requested
      INNER JOIN "matches" match_row
        ON match_row."season" = requested."season"
       AND (match_row."home_team_id" = requested."team_id" OR match_row."away_team_id" = requested."team_id")
      WHERE match_row."finished" = TRUE
        AND match_row."cancelled" = FALSE
        AND match_row."match_date" IS NOT NULL
        ${leagueFilter}
    )
    SELECT
      "requested_team_id" AS "teamId",
      "id",
      "match_date" AS "matchDate",
      "season"
    FROM ranked
    WHERE "history_rank" <= ${FORMULA_HISTORY_MATCHES}
    ORDER BY "match_date" ASC, "id" ASC
  `);
  for (const { teamId, ...ref } of rawMatchRefs) {
    const key = String(teamId);
    const refs = matchRefsByTeamId.get(key) ?? [];
    refs.push(ref);
    matchRefsByTeamId.set(key, refs);
  }
  return { stats, matchRefsByTeamId };
}

function supportsRawQueries(prisma: PrismaClient) {
  return typeof (prisma as unknown as { $queryRaw?: unknown }).$queryRaw === "function";
}

function currentTeamIdsByPlayer(rows: Array<Pick<SharedRosterRow, "playerId" | "teamId">>) {
  const grouped = new Map<string, Set<string>>();
  for (const row of rows) {
    const key = String(row.playerId);
    const teamIds = grouped.get(key) ?? new Set<string>();
    teamIds.add(String(row.teamId));
    grouped.set(key, teamIds);
  }
  return grouped;
}

function isClubRosterMembership(row: {
  team: { name: string; country: string | null };
  seasonTeam: { leagueSeason: { league: { name: string; country: string | null } } };
}) {
  const league = row.seasonTeam.leagueSeason.league;
  if (/(?:world cup|nations league|international friendly|euro(?:pean)? championship|qualification)/i.test(league.name)) return false;
  if (/(?:champions|europa|conference) league|libertadores|sudamericana/i.test(league.name)) return true;
  const leagueCountry = normalizeCountryName(league.country);
  if (!leagueCountry) return false;
  return normalizeCountryName(row.team.name) !== leagueCountry;
}

function normalizeCountryName(value: string | null | undefined) {
  return value?.trim().toLocaleLowerCase() || null;
}

function groupStatsByTeamPlayer(stats: MatchPlayerStatRecord[]) {
  const grouped = new Map<string, MatchPlayerStatRecord[]>();
  for (const stat of stats) {
    if (!stat.teamId) continue;
    const key = teamPlayerKey(stat.teamId, stat.playerId);
    const rows = grouped.get(key) ?? [];
    rows.push(stat);
    grouped.set(key, rows);
  }
  return grouped;
}

function groupStatsByPlayer(stats: MatchPlayerStatRecord[]) {
  const grouped = new Map<string, MatchPlayerStatRecord[]>();
  for (const stat of stats) {
    const key = String(stat.playerId);
    const rows = grouped.get(key) ?? [];
    rows.push(stat);
    grouped.set(key, rows);
  }
  return grouped;
}

function mergeRecentPlayerStats(
  scopedStats: MatchPlayerStatRecord[],
  fallbackStats: MatchPlayerStatRecord[],
  matchDateById: Map<string, Date | null>,
  matchWindow: MacheteMatchWindow
) {
  if ((matchWindow.kind !== "last" && matchWindow.kind !== "days") || fallbackStats.length === 0) return scopedStats;

  const byMatchId = new Map<string, MatchPlayerStatRecord>();
  for (const stat of [...fallbackStats, ...scopedStats]) byMatchId.set(String(stat.matchId), stat);
  const ordered = [...byMatchId.values()]
    .sort(
      (left, right) =>
        dateMs(matchDateById.get(String(left.matchId)) ?? null) - dateMs(matchDateById.get(String(right.matchId)) ?? null) ||
        compareBigints(left.matchId, right.matchId)
    );
  if (matchWindow.kind === "last") return ordered.slice(-matchWindow.matches);
  const cutoff = daysAgo(matchWindow.days).getTime();
  return ordered.filter((stat) => dateMs(matchDateById.get(String(stat.matchId)) ?? null) >= cutoff);
}

const TRANSFER_HISTORY_MATCHES = 5;
const FORMULA_HISTORY_MATCHES = Math.max(...playingTimeWindows.map(window => window.size));
const TRANSFER_HISTORY_PENALTY = 0.9;

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
async function loadTeamReports(prisma: PrismaClient, matchIds: bigint[], context?: SharedMacheteReadContext) {
  // A filtered roster (or a partial recomputation for one player) cannot
  // establish which teams have a report. Check the original match facts.
  const ids = uniqueBigints(matchIds).sort(compareBigints);
  return loadFromReadContext(context?.reportsByMatchSet, ids.join(","), async () => {
    const reports = new Set<string>();
    for (let start = 0; start < ids.length; start += 5000) {
      const teams = await prisma.matchPlayerStat.groupBy({
        by: ["matchId", "teamId"],
        where: { matchId: { in: ids.slice(start, start + 5000) }, teamId: { not: null }, started: true },
        _count: { playerId: true }
      });
      // (match_id, player_id) is the primary key. Do not infer a player's
      // absence from an incomplete XI or the opponent's protocol.
      for (const team of teams) {
        if (team.teamId && team._count.playerId === 11) reports.add(reportKey(team.matchId, team.teamId));
      }
    }
    return reports;
  });
}

function reportKey(matchId: bigint, teamId: bigint) {
  return `${matchId}:${teamId}`;
}

function mergeTransferPlayerStats(
  scopedStats: MatchPlayerStatRecord[],
  fallbackStats: MatchPlayerStatRecord[],
  currentTeamId: bigint,
  playerId: bigint,
  currentSeason: string,
  currentMatchRefs: SharedTeamMatchRef[],
  matchRefsByTeamId: Map<string, SharedTeamMatchRef[]>,
  teamNameById: Map<string, string>,
  reports: ReadonlySet<string>,
  matchDateById: Map<string, Date | null>,
  matchWindow: MacheteMatchWindow
) {
  const targetMatches = transferHistoryTargetMatches(matchWindow);
  const currentRawStats = uniquePlayerStats(scopedStats);
  const cutoff = matchWindow.kind === "days" ? daysAgo(matchWindow.days).getTime() : Number.NEGATIVE_INFINITY;
  const previousByTeam = new Map<string, MatchPlayerStatRecord[]>();
  for (const stat of fallbackStats) {
    if (!stat.teamId || stat.teamId === currentTeamId) continue;
    if (dateMs(matchDateById.get(String(stat.matchId)) ?? null) < cutoff) continue;
    const key = String(stat.teamId);
    const rows = previousByTeam.get(key) ?? [];
    rows.push(stat);
    previousByTeam.set(key, rows);
  }
  const previousTeam = [...previousByTeam.entries()]
    .sort((left, right) => latestStatDate(right[1], matchDateById) - latestStatDate(left[1], matchDateById))[0];
  const selectedCurrentRefs = selectCurrentClubMatchRefs(
    currentMatchRefs,
    currentRawStats,
    previousTeam?.[1] ?? [],
    currentSeason,
    matchDateById
  );
  const currentStats = selectedCurrentRefs.length > 0
    ? clubMatchObservations(currentRawStats, selectedCurrentRefs, playerId, currentTeamId, reports)
    : currentRawStats;

  // A gap consumes its official slot. It must not move the transfer boundary
  // or silently widen the selected window into the previous club's history.
  const currentSlots = Math.max(currentStats.length, selectedCurrentRefs.length);
  if (targetMatches === 0 || currentSlots >= targetMatches || fallbackStats.length === 0) {
    return {
      stats: currentStats,
      provenance: minuteHistoryProvenance(currentStats.length, 0, null)
    };
  }

  if (!previousTeam) {
    return {
      stats: currentStats,
      provenance: minuteHistoryProvenance(currentStats.length, 0, null)
    };
  }

  const missingMatches = targetMatches - currentSlots;
  const previousTeamId = BigInt(previousTeam[0]);
  const previousMatchRefs = selectPreviousClubMatchRefs(
    matchRefsByTeamId.get(previousTeam[0]) ?? [],
    previousTeam[1],
    selectedCurrentRefs,
    currentSeason,
    matchDateById,
    cutoff,
    missingMatches
  );
  const previousStats = (previousMatchRefs.length > 0
    ? clubMatchObservations(previousTeam[1], previousMatchRefs, playerId, previousTeamId, reports)
    : uniquePlayerStats(previousTeam[1])
        .sort((left, right) =>
          dateMs(matchDateById.get(String(right.matchId)) ?? null) - dateMs(matchDateById.get(String(left.matchId)) ?? null) ||
          compareBigints(right.matchId, left.matchId)
        )
        .slice(0, missingMatches)
  ).map(applyTransferHistoryPenalty);
  const byMatchId = new Map<string, MatchPlayerStatRecord>();
  for (const stat of [...previousStats, ...currentStats]) byMatchId.set(String(stat.matchId), stat);
  const stats = [...byMatchId.values()].sort((left, right) =>
    dateMs(matchDateById.get(String(left.matchId)) ?? null) - dateMs(matchDateById.get(String(right.matchId)) ?? null) ||
    compareBigints(left.matchId, right.matchId)
  );
  return {
    stats,
    provenance: minuteHistoryProvenance(
      currentStats.length,
      previousStats.length,
      teamNameById.get(previousTeam[0]) ?? null
    )
  };
}

function transferHistoryTargetMatches(matchWindow: MacheteMatchWindow) {
  if (matchWindow.kind === "last") return Math.min(matchWindow.matches, TRANSFER_HISTORY_MATCHES);
  if (matchWindow.kind === "days") return FORMULA_HISTORY_MATCHES;
  return 0;
}

function selectCurrentClubMatchRefs(
  refs: SharedTeamMatchRef[],
  currentStats: MatchPlayerStatRecord[],
  previousStats: MatchPlayerStatRecord[],
  currentSeason: string,
  matchDateById: Map<string, Date | null>
) {
  const ordered = uniqueMatchRefs(refs).sort(compareMatchRefsAscending);
  if (ordered.length === 0 || previousStats.length === 0) return ordered;

  const previousLatest = latestStatDate(previousStats, matchDateById);
  if (currentStats.length > 0) {
    return ordered.filter((ref) => dateMs(ref.matchDate) > previousLatest);
  }
  return ordered.filter((ref) => ref.season === currentSeason && dateMs(ref.matchDate) > previousLatest);
}

function selectPreviousClubMatchRefs(
  refs: SharedTeamMatchRef[],
  previousStats: MatchPlayerStatRecord[],
  currentRefs: SharedTeamMatchRef[],
  currentSeason: string,
  matchDateById: Map<string, Date | null>,
  cutoff: number,
  limit: number
) {
  if (limit <= 0) return [];
  const previousLatestStat = [...previousStats].sort((left, right) =>
    dateMs(matchDateById.get(String(right.matchId)) ?? null) - dateMs(matchDateById.get(String(left.matchId)) ?? null) ||
    compareBigints(right.matchId, left.matchId)
  )[0];
  const previousSeason = previousLatestStat
    ? refs.find((ref) => ref.id === previousLatestStat.matchId)?.season ?? null
    : null;
  const currentEvidenceDate = currentRefs.reduce(
    (earliest, ref) => Math.min(earliest, dateMs(ref.matchDate) || Number.POSITIVE_INFINITY),
    Number.POSITIVE_INFINITY
  );
  const seasonBoundary = autumnSpringSeasonStart(currentSeason)?.getTime() ?? Number.POSITIVE_INFINITY;
  const transferBoundary = Math.min(currentEvidenceDate, seasonBoundary);
  return uniqueMatchRefs(refs)
    .filter((ref) => {
      const matchDate = dateMs(ref.matchDate);
      return (!previousSeason || ref.season === previousSeason) && matchDate >= cutoff && matchDate < transferBoundary;
    })
    .sort((left, right) => compareMatchRefsAscending(right, left))
    .slice(0, limit)
    .sort(compareMatchRefsAscending);
}

function clubMatchObservations(
  stats: MatchPlayerStatRecord[],
  refs: SharedTeamMatchRef[],
  playerId: bigint,
  teamId: bigint,
  reports: ReadonlySet<string>
) {
  const statByMatchId = new Map(uniquePlayerStats(stats).map((stat) => [String(stat.matchId), stat]));
  return uniqueMatchRefs(refs)
    .sort(compareMatchRefsAscending)
    .flatMap(ref => {
      const actual = statByMatchId.get(String(ref.id));
      if (actual) return [actual];
      return reports.has(reportKey(ref.id, teamId)) ? [syntheticClubAbsence(ref, playerId, teamId)] : [];
    });
}

function syntheticClubAbsence(ref: SharedTeamMatchRef, playerId: bigint, teamId: bigint): MatchPlayerStatRecord {
  return {
    matchId: ref.id,
    playerId,
    teamId,
    opponentTeamId: null,
    isHome: null,
    started: false,
    substitutedIn: false,
    substitutedOut: false,
    minutes: 0,
    position: null,
    shirtNumber: null,
    goals: 0,
    assists: 0,
    yellowCards: 0,
    redCards: 0,
    saves: 0,
    goalsConceded: 0,
    cleanSheet: false,
    xg: 0,
    xgot: 0,
    xa: 0,
    shots: 0,
    shotsOnTarget: 0,
    keyPasses: 0,
    chancesCreated: 0,
    tacklesWon: 0,
    interceptions: 0,
    clearances: 0,
    duelsWon: 0,
    aerialsWon: 0,
    recoveries: 0,
    touchesInOppBox: 0,
    foulsWon: 0,
    penaltiesWon: 0,
    rating: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    syntheticClubAbsence: true
  };
}

function compareMatchRefsAscending(left: SharedTeamMatchRef, right: SharedTeamMatchRef) {
  return dateMs(left.matchDate) - dateMs(right.matchDate) || compareBigints(left.id, right.id);
}

function autumnSpringSeasonStart(season: string) {
  const match = season.match(/^(\d{4})\s*[/-]/);
  if (!match) return null;
  const year = Number(match[1]);
  return Number.isInteger(year) ? new Date(Date.UTC(year, 6, 1)) : null;
}

function uniquePlayerStats(stats: MatchPlayerStatRecord[]) {
  return [...new Map(stats.map((stat) => [String(stat.matchId), stat])).values()];
}

function latestStatDate(stats: MatchPlayerStatRecord[], matchDateById: Map<string, Date | null>) {
  return Math.max(...stats.map((stat) => dateMs(matchDateById.get(String(stat.matchId)) ?? null)), Number.NEGATIVE_INFINITY);
}

function applyTransferHistoryPenalty(stat: MatchPlayerStatRecord): MatchPlayerStatRecord {
  const penalized = <T extends number | null>(value: T) =>
    typeof value === "number" && Number.isFinite(value) ? value * TRANSFER_HISTORY_PENALTY : value;
  return {
    ...stat,
    transferHistoryPenaltyFactor: TRANSFER_HISTORY_PENALTY,
    minutes: penalized(stat.minutes),
    xg: penalized(stat.xg),
    xa: penalized(stat.xa),
    recoveries: penalized(stat.recoveries),
    saves: penalized(stat.saves),
    yellowCards: penalized(stat.yellowCards),
    redCards: penalized(stat.redCards)
  };
}

function minuteHistoryProvenance(
  currentClubMatches: number,
  previousClubMatches: number,
  previousClubName: string | null
): SharedMinuteHistoryProvenance {
  return {
    source: previousClubMatches > 0
      ? currentClubMatches > 0 ? "MIXED" : "PREVIOUS_CLUB_FALLBACK"
      : currentClubMatches > 0 ? "CURRENT_CLUB" : "NONE",
    currentClubMatches,
    previousClubMatches,
    previousClubName,
    previousClubPenaltyFactor: TRANSFER_HISTORY_PENALTY
  };
}

function minuteHistoryProvenanceForStats(stats: MatchPlayerStatRecord[]) {
  return minuteHistoryProvenance(stats.length, 0, null);
}

function inferSharedPosition(position: string | null | undefined, stats: MatchPlayerStatRecord[], matchDateById: Map<string, Date | null>) {
  if (normalizeFantasyPosition(position) !== "UNK") return position ?? null;

  const ordered = [...stats].sort(
    (left, right) =>
      dateMs(matchDateById.get(String(right.matchId)) ?? null) - dateMs(matchDateById.get(String(left.matchId)) ?? null) ||
      compareBigints(right.matchId, left.matchId)
  );
  return ordered.find((stat) => normalizeFantasyPosition(stat.position) !== "UNK")?.position ?? position ?? null;
}

const RECENT_FP_WINDOW = 5;

type FriendWindowStat = {
  matchId: bigint;
  minutes: number | null;
  started?: boolean | null;
  goals?: number | null;
  assists?: number | null;
  xg: number | null;
  xa: number | null;
  recoveries: number | null;
  saves: number | null;
  yellowCards: number | null;
  redCards: number | null;
  transferHistoryPenaltyFactor?: number;
};

/**
 * Builds the unrounded rolling inputs used by the friend-method Alt projection.
 * The caller is responsible for limiting the supplied history to 365 days.
 */
export function calculateFriendWindowMetrics(
  stats: FriendWindowStat[],
  matchDateById?: Map<string, Date | null>
): Record<string, number> {
  return friendWindowMetrics(orderedFriendHistory(stats, matchDateById));
}

function orderedFriendHistory<T extends FriendWindowStat>(stats: T[], matchDateById?: Map<string, Date | null>) {
  return [...stats].sort((left, right) => {
    const dateDifference = dateMs(matchDateById?.get(String(right.matchId)) ?? null) - dateMs(matchDateById?.get(String(left.matchId)) ?? null);
    return dateDifference || compareBigints(right.matchId, left.matchId);
  });
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes */
export function recentStartRate(ordered: readonly Pick<FriendWindowStat, "started">[]) {
  let score = 0;
  let total = 0;
  for (const { size, weight } of playingTimeWindows) {
    let known = 0;
    let starts = 0;
    for (let i = 0; i < Math.min(size, ordered.length); i++) {
      const { started } = ordered[i];
      if (typeof started !== "boolean") continue;
      known++;
      if (started) starts++;
    }
    if (!known) continue;
    score += weight * starts / known;
    total += weight;
  }
  return total ? score / total : null;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes */
function friendWindowMetrics(ordered: FriendWindowStat[]) {
  const annual = friendWindowAggregate(ordered);
  const last15 = friendWindowAggregate(ordered.slice(0, 15));
  const last10 = friendWindowAggregate(ordered.slice(0, 10));
  const last5 = friendWindowAggregate(ordered.slice(0, 5));
  const last1 = friendWindowAggregate(ordered.slice(0, 1));

  const effectiveWeights = [
    { sample: annual, weight: annual.minutes > 0 ? 0.4 : 0 },
    { sample: last10, weight: last10.minutes > 0 ? 0.35 * Math.min(last10.minutes / 900, 1) : 0 },
    { sample: last5, weight: last5.minutes > 0 ? 0.25 * Math.min(last5.minutes / 450, 1) : 0 }
  ];
  const totalWeight = sum(effectiveWeights.map((entry) => entry.weight));
  const weightedPer90 = (field: "xg" | "xa" | "recoveries" | "saves") =>
    totalWeight > 0
      ? sum(effectiveWeights.map(({ sample, weight }) => weight * per90(sample[field], sample.minutes))) / totalWeight
      : 0;

  return {
    ...friendWindowPrimitiveMetrics("l1", last1),
    ...friendWindowPrimitiveMetrics("l5", last5),
    ...friendWindowPrimitiveMetrics("l10", last10),
    ...friendWindowPrimitiveMetrics("l15", last15),
    ...friendWindowPrimitiveMetrics("365", annual),
    friend_expected_minutes: Math.max(last1.minutesPerMatch, last5.minutesPerMatch, last10.minutesPerMatch, annual.minutesPerMatch),
    friend_xg_per_90: weightedPer90("xg"),
    friend_xa_per_90: weightedPer90("xa"),
    friend_recoveries_per_90: weightedPer90("recoveries"),
    friend_saves_per_90: weightedPer90("saves"),
    friend_yellow_cards_per_90: per90(annual.yellowCards, annual.minutes),
    friend_red_cards_per_90: per90(annual.redCards, annual.minutes)
  };
}

function friendWindowAggregate(stats: FriendWindowStat[]) {
  const minutes = sum(stats.map((stat) => stat.minutes));
  const expectedOrObservedEvent = (
    expected: "xg" | "xa",
    observed: "goals" | "assists"
  ) => sum(stats.map((stat) => {
    const expectedValue = stat[expected];
    if (typeof expectedValue === "number" && Number.isFinite(expectedValue)) return expectedValue;
    const observedValue = stat[observed];
    const transferFactor = typeof stat.transferHistoryPenaltyFactor === "number"
      ? stat.transferHistoryPenaltyFactor
      : 1;
    return typeof observedValue === "number" && Number.isFinite(observedValue)
      ? observedValue * transferFactor
      : 0;
  }));
  const expectedCoverage = (expected: "xg" | "xa") => stats.filter((stat) =>
    typeof stat[expected] === "number" && Number.isFinite(stat[expected])
  ).length;
  const actualFallbackEvents = (
    expected: "xg" | "xa",
    observed: "goals" | "assists"
  ) => sum(stats.map((stat) => {
    if (typeof stat[expected] === "number" && Number.isFinite(stat[expected])) return 0;
    const observedValue = stat[observed];
    const transferFactor = typeof stat.transferHistoryPenaltyFactor === "number"
      ? stat.transferHistoryPenaltyFactor
      : 1;
    return typeof observedValue === "number" && Number.isFinite(observedValue)
      ? observedValue * transferFactor
      : 0;
  }));
  return {
    matches: stats.length,
    appearances: stats.filter((stat) => (stat.minutes ?? 0) > 0).length,
    sixtyAppearances: stats.filter((stat) => (stat.minutes ?? 0) >= 60).length,
    fullMatches: stats.filter((stat) => (stat.minutes ?? 0) >= 90).length,
    minutes,
    minutesPerMatch: stats.length > 0 ? minutes / stats.length : 0,
    // FotMob does not expose xG/xA for every competition (for example Eerste
    // Divisie). A missing expected-event cell is not a zero: use the matching
    // observed goal/assist only for that cell, while preserving an explicit
    // zero xG/xA as real source data.
    xg: expectedOrObservedEvent("xg", "goals"),
    xa: expectedOrObservedEvent("xa", "assists"),
    xgExpectedMatches: expectedCoverage("xg"),
    xaExpectedMatches: expectedCoverage("xa"),
    xgActualFallbackEvents: actualFallbackEvents("xg", "goals"),
    xaActualFallbackEvents: actualFallbackEvents("xa", "assists"),
    recoveries: sum(stats.map((stat) => stat.recoveries)),
    saves: sum(stats.map((stat) => stat.saves)),
    yellowCards: sum(stats.map((stat) => stat.yellowCards)),
    redCards: sum(stats.map((stat) => stat.redCards))
  };
}

function friendWindowPrimitiveMetrics(
  suffix: "l1" | "l5" | "l10" | "l15" | "365",
  sample: ReturnType<typeof friendWindowAggregate>
) {
  const rate = (value: number) => per90(value, sample.minutes);
  const matchRate = (value: number) => sample.matches > 0 ? value / sample.matches : 0;

  return {
    [`matches_${suffix}`]: sample.matches,
    [`minutes_${suffix}`]: sample.minutes,
    [`minutes_per_match_${suffix}`]: sample.minutesPerMatch,
    [`appearance_rate_${suffix}`]: matchRate(sample.appearances),
    [`sixty_rate_${suffix}`]: matchRate(sample.sixtyAppearances),
    [`full_match_rate_${suffix}`]: matchRate(sample.fullMatches),
    [`xg_per_90_${suffix}`]: rate(sample.xg),
    [`xa_per_90_${suffix}`]: rate(sample.xa),
    [`xg_expected_matches_${suffix}`]: sample.xgExpectedMatches,
    [`xa_expected_matches_${suffix}`]: sample.xaExpectedMatches,
    [`xg_actual_fallback_events_${suffix}`]: sample.xgActualFallbackEvents,
    [`xa_actual_fallback_events_${suffix}`]: sample.xaActualFallbackEvents,
    [`recoveries_per_90_${suffix}`]: rate(sample.recoveries),
    [`saves_per_90_${suffix}`]: rate(sample.saves),
    [`yellow_cards_per_90_${suffix}`]: rate(sample.yellowCards),
    [`red_cards_per_90_${suffix}`]: rate(sample.redCards),
    [`has_data_${suffix}`]: sample.minutes > 0 ? 1 : 0
  };
}

function per90(value: number, minutes: number) {
  return minutes > 0 ? (value * 90) / minutes : 0;
}

function aggregateSharedStats(
  stats: MatchPlayerStatRecord[],
  position: string | null | undefined,
  model: ActiveScoringModel,
  matchDateById?: Map<string, Date | null>,
  matchWindow?: MacheteMatchWindow,
  ratingStats: MatchPlayerStatRecord[] = stats,
  minuteHistoryProvenance: SharedMinuteHistoryProvenance = minuteHistoryProvenanceForStats(stats),
  historicalOpponentFactors?: HistoricalOpponentFactors
) {
  const matchesPlayed = stats.length;
  const appearances = stats.filter(isPlayerAppearance).length;
  const minutesPlayed = sum(stats.map((stat) => stat.minutes));
  const goals = sum(stats.map((stat) => stat.goals));
  const assists = sum(stats.map((stat) => stat.assists));
  const xg = sum(stats.map((stat) => stat.xg));
  const xa = sum(stats.map((stat) => stat.xa));
  const xgot = sum(stats.map((stat) => stat.xgot));
  const shots = sum(stats.map((stat) => stat.shots));
  const shotsOnTarget = sum(stats.map((stat) => stat.shotsOnTarget));
  const keyPasses = sum(stats.map((stat) => stat.keyPasses));
  const chancesCreated = sum(stats.map((stat) => stat.chancesCreated));
  const tackles = sum(stats.map((stat) => stat.tacklesWon));
  const interceptions = sum(stats.map((stat) => stat.interceptions));
  const clearances = sum(stats.map((stat) => stat.clearances));
  const duelsWon = sum(stats.map((stat) => stat.duelsWon));
  const aerialsWon = sum(stats.map((stat) => stat.aerialsWon));
  const saves = sum(stats.map((stat) => stat.saves));
  const goalsConceded = sum(stats.map((stat) => stat.goalsConceded));
  const yellowCards = sum(stats.map((stat) => stat.yellowCards));
  const redCards = sum(stats.map((stat) => stat.redCards));
  const cleanSheets = stats.filter((stat) => stat.cleanSheet === true).length;
  const recoveries = sum(stats.map((stat) => stat.recoveries));
  const touchesInOppBox = sum(stats.map((stat) => stat.touchesInOppBox));
  const foulsWon = sum(stats.map((stat) => stat.foulsWon));
  const penaltiesWon = sum(stats.map((stat) => stat.penaltiesWon));
  const ratings = stats.map((stat) => stat.rating).filter((rating): rating is number => typeof rating === "number" && Number.isFinite(rating));
  const ratings10 = ratingStats.map((stat) => stat.rating).filter((rating): rating is number => typeof rating === "number" && Number.isFinite(rating));
  const averageRating = ratings.length ? round(sum(ratings) / ratings.length) : null;
  const averageRating10 = ratings10.length ? round(sum(ratings10) / ratings10.length) : null;
  const expectedMinutes = matchesPlayed > 0 ? round(clamp(minutesPlayed / matchesPlayed, 0, 90)) : null;
  const knownStarts = stats.filter((stat) => stat.started !== null);
  const startProbability = knownStarts.length > 0 ? round(knownStarts.filter((stat) => stat.started).length / knownStarts.length) : null;
  const minuteValues = stats.map((stat) => stat.minutes ?? 0);
  const minuteDeviation = standardDeviation(minuteValues, expectedMinutes ?? 0);
  const sampleConfidence = Math.min(matchesPlayed / RECENT_FP_WINDOW, 1);
  const stabilityConfidence = 1 - Math.min(minuteDeviation / 45, 1);
  const startDataConfidence = matchesPlayed > 0 ? knownStarts.length / matchesPlayed : 0;
  const forecastConfidence = matchesPlayed > 0 ? round(clamp(sampleConfidence * 0.55 + stabilityConfidence * 0.3 + startDataConfidence * 0.15, 0, 1)) : null;
  const dataUpdatedAt = stats.reduce<Date | null>((latest, stat) => {
    if (stat.syntheticClubAbsence) return latest;
    if (!(stat.updatedAt instanceof Date)) return latest;
    return !latest || stat.updatedAt > latest ? stat.updatedAt : latest;
  }, null);

  const friendHistory = matchWindow?.kind === "days" && matchWindow.days === 365
    ? orderedFriendHistory(stats, matchDateById)
    : null;
  const rawMetrics = {
    matches_played: matchesPlayed,
    observed_rounds: matchesPlayed,
    appearance_probability: matchesPlayed > 0 ? appearances / matchesPlayed : 0,
    sixty_minute_probability: matchesPlayed > 0 ? stats.filter((stat) => (stat.minutes ?? 0) >= 60).length / matchesPlayed : 0,
    full_match_probability: matchesPlayed > 0 ? stats.filter((stat) => (stat.minutes ?? 0) >= 90).length / matchesPlayed : 0,
    minutes_played: minutesPlayed,
    appearances_60: stats.filter((stat) => (stat.minutes ?? 0) >= 60).length,
    full_matches: stats.filter((stat) => (stat.minutes ?? 0) >= 90).length,
    goals,
    assists,
    xg,
    xa,
    xgot,
    shots,
    shots_on_target: shotsOnTarget,
    key_passes: keyPasses,
    chances_created: chancesCreated,
    tackles,
    tackles_won: tackles,
    interceptions,
    clearances,
    duels_won: duelsWon,
    aerials_won: aerialsWon,
    recoveries,
    possession_recoveries: recoveries,
    saves,
    goals_conceded: goalsConceded,
    conceded_goals: goalsConceded,
    clean_sheets: cleanSheets,
    clean_sheet: cleanSheets,
    yellow_cards: yellowCards,
    red_cards: redCards,
    touches_in_opposition_box: touchesInOppBox,
    fouls_won: foulsWon,
    penalties_won: penaltiesWon,
    average_rating: averageRating ?? 0,
    average_rating_10_sample_size: ratings10.length,
    previous_club_fallback_matches: minuteHistoryProvenance.previousClubMatches,
    previous_club_penalty_factor: minuteHistoryProvenance.previousClubMatches > 0
      ? minuteHistoryProvenance.previousClubPenaltyFactor
      : 1,
    ...(friendHistory ? friendWindowMetrics(friendHistory) : {})
  };
  const positionGroup = machetePositionGroup(position);

  const recentFp = computeRecentFp(stats, positionGroup, model, matchDateById);

  return {
    matchesPlayed,
    minutesPlayed,
    goals,
    assists,
    shotsOnTarget,
    keyPasses,
    tackles,
    averageRating,
    averageRating10,
    minuteHistoryProvenance,
    opponentAttackAdjustment: historicalOpponentFactors && friendHistory
      ? historicalOpponentAttackAdjustment(friendHistory, historicalOpponentFactors)
      : undefined,
    fantasyScore: calculateFantasyScore(rawMetrics, positionGroup, model),
    scoringScore: calculateScoringScore(rawMetrics, positionGroup, model),
    alternativeScore: calculateAlternativeScore(rawMetrics, positionGroup, model),
    recentFp,
    expectedMinutes,
    minutesDeviation: matchesPlayed > 0 ? round(minuteDeviation) : null,
    startProbability: friendHistory ? recentStartRate(friendHistory) : startProbability,
    forecastConfidence,
    dataUpdatedAt,
    hasBasicStats: stats.some((stat) => isSharedBasicStatComplete(stat, position)),
    rawMetrics
  };
}

function isPlayerAppearance(stat: MatchPlayerStatRecord) {
  return (stat.minutes ?? 0) > 0 || stat.started === true || stat.substitutedIn === true || (stat.rating ?? 0) > 0;
}

function isSharedBasicStatComplete(stat: MatchPlayerStatRecord, fallbackPosition: string | null | undefined) {
  if (stat.syntheticClubAbsence) return false;
  if (normalizeFantasyPosition(stat.position ?? fallbackPosition) === "UNK") return false;
  if (stat.started === false && stat.substitutedIn !== true && (stat.minutes === null || stat.minutes === 0)) return true;
  if (typeof stat.minutes !== "number" || !Number.isFinite(stat.minutes)) return false;
  return [
    stat.rating,
    stat.goals,
    stat.assists,
    stat.xg,
    stat.xa,
    stat.shots,
    stat.shotsOnTarget,
    stat.keyPasses,
    stat.tacklesWon,
    stat.interceptions,
    stat.clearances,
    stat.recoveries,
    stat.saves,
    stat.goalsConceded
  ].some((value) => typeof value === "number" && Number.isFinite(value));
}

function computeRecentFp(
  stats: MatchPlayerStatRecord[],
  positionGroup: string | null,
  model: ActiveScoringModel,
  matchDateById?: Map<string, Date | null>
): number[] {
  if (stats.length === 0) return [];

  const ordered = matchDateById
    ? [...stats].sort((left, right) => dateMs(matchDateById.get(String(left.matchId)) ?? null) - dateMs(matchDateById.get(String(right.matchId)) ?? null))
    : stats;
  const recent = ordered.slice(-RECENT_FP_WINDOW);

  return recent
    .map((stat) => {
      const rawMetrics = perMatchRawMetrics(stat);
      const value = calculateScoringScore(rawMetrics, positionGroup, model);
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    })
    .filter((value): value is number => value !== null);
}

function perMatchRawMetrics(stat: MatchPlayerStatRecord) {
  const minutes = stat.minutes ?? 0;
  const recoveries = stat.recoveries ?? 0;
  const cleanSheet = stat.cleanSheet === true ? 1 : 0;

  return {
    matches_played: 1,
    minutes_played: minutes,
    appearances_60: minutes >= 60 ? 1 : 0,
    full_matches: minutes >= 90 ? 1 : 0,
    goals: stat.goals ?? 0,
    assists: stat.assists ?? 0,
    xg: stat.xg ?? 0,
    xa: stat.xa ?? 0,
    xgot: stat.xgot ?? 0,
    shots: stat.shots ?? 0,
    shots_on_target: stat.shotsOnTarget ?? 0,
    key_passes: stat.keyPasses ?? 0,
    chances_created: stat.chancesCreated ?? 0,
    tackles: stat.tacklesWon ?? 0,
    tackles_won: stat.tacklesWon ?? 0,
    interceptions: stat.interceptions ?? 0,
    clearances: stat.clearances ?? 0,
    recoveries,
    possession_recoveries: recoveries,
    saves: stat.saves ?? 0,
    goals_conceded: stat.goalsConceded ?? 0,
    conceded_goals: stat.goalsConceded ?? 0,
    clean_sheets: cleanSheet,
    clean_sheet: cleanSheet,
    yellow_cards: stat.yellowCards ?? 0,
    red_cards: stat.redCards ?? 0,
    average_rating: typeof stat.rating === "number" && Number.isFinite(stat.rating) ? stat.rating : 0
  };
}

const sharedMacheteSortColumns = {
  playerName: { field: "name", defaultDirection: "asc" },
  name: { field: "name", defaultDirection: "asc" },
  teamName: { field: "teamName", defaultDirection: "asc" },
  leagueName: { field: "leagueName", defaultDirection: "asc" },
  position: { field: "position", defaultDirection: "asc" },
  isStarter: { field: "isStarter", defaultDirection: "desc" },
  nationality: { field: "nationality", defaultDirection: "asc" },
  age: { field: "age", defaultDirection: "desc" },
  matchesPlayed: { field: "matchesPlayed", defaultDirection: "desc" },
  minutesPlayed: { field: "minutesPlayed", defaultDirection: "desc" },
  goals: { field: "goals", defaultDirection: "desc" },
  assists: { field: "assists", defaultDirection: "desc" },
  shotsOnTarget: { field: "shotsOnTarget", defaultDirection: "desc" },
  keyPasses: { field: "keyPasses", defaultDirection: "desc" },
  tackles: { field: "tackles", defaultDirection: "desc" },
  averageRating: { field: "averageRating", defaultDirection: "desc" },
  fantasyScore: { field: "fantasyScore", defaultDirection: "desc" },
  scoringScore: { field: "scoringScore", defaultDirection: "desc" },
  alternativeScore: { field: "alternativeScore", defaultDirection: "desc" }
} as const;

function compareSharedMacheteRows(left: SharedMachetePlayerRow, right: SharedMachetePlayerRow, sort: string) {
  const [rawKey, rawDirection] = sort.split(":");
  const key = rawKey in sharedMacheteSortColumns ? (rawKey as keyof typeof sharedMacheteSortColumns) : "fantasyScore";
  const column = sharedMacheteSortColumns[key];
  const direction = rawDirection === "asc" || rawDirection === "desc" ? rawDirection : column.defaultDirection;
  const result = key === "position"
    ? compareFantasyPositions(String(left.position ?? ""), String(right.position ?? ""), direction)
    : compareSharedMacheteValues(left[column.field], right[column.field], direction);
  return result || left.name.localeCompare(right.name);
}

function compareSharedMacheteValues(left: string | number | boolean | null | undefined, right: string | number | boolean | null | undefined, direction: "asc" | "desc") {
  const leftEmpty = left === null || left === undefined || left === "";
  const rightEmpty = right === null || right === undefined || right === "";

  if (leftEmpty && rightEmpty) return 0;
  if (leftEmpty) return 1;
  if (rightEmpty) return -1;

  const result =
    typeof left === "number" && typeof right === "number"
      ? left - right
      : typeof left === "boolean" && typeof right === "boolean"
        ? Number(left) - Number(right)
      : compareNaturalText(String(left), String(right));

  return direction === "asc" ? result : -result;
}

function leagueDisplayInput(league: SharedLeagueSeasonOption) {
  return {
    id: league.providerLeagueId,
    name: league.name,
    country: league.country,
    providerLeagueId: league.providerLeagueId
  };
}

function leagueNameForRosterRow(row: {
  leagueId: bigint;
  seasonTeam: {
    leagueSeason: {
      name: string | null;
      country: string | null;
      league: {
        name: string;
        country: string | null;
      };
    };
  };
}) {
  const leagueSeason = row.seasonTeam.leagueSeason;
  const providerLeagueId = String(row.leagueId);
  return macheteLeagueDisplayName({
    id: providerLeagueId,
    name: leagueSeason.name ?? leagueSeason.league.name,
    country: leagueSeason.country ?? leagueSeason.league.country,
    providerLeagueId
  });
}

function dateMs(value: Date | null) {
  return value?.getTime() ?? 0;
}

function teamScopeKey(leagueId: bigint, season: string, teamId: bigint) {
  return `${leagueId}:${season}:${teamId}`;
}

function teamPlayerKey(teamId: bigint, playerId: bigint) {
  return `${teamId}:${playerId}`;
}

function groupScopeMatchRefsByTeam(scopes: Iterable<SharedPlayerRowsScope>, matchRefsByTeamScope: Map<string, SharedTeamMatchRef[]>, window: MacheteMatchWindow) {
  const grouped = new Map<string, SharedTeamMatchRef[]>();
  const refsByTeam = new Map<string, SharedTeamMatchRef[]>();

  for (const scope of scopes) {
    if (!scope.teamId) continue;
    const teamKey = String(scope.teamId);
    const scopeKey = teamScopeKey(scope.leagueId, scope.season, scope.teamId);
    refsByTeam.set(teamKey, [...(refsByTeam.get(teamKey) ?? []), ...(matchRefsByTeamScope.get(scopeKey) ?? [])]);
  }

  for (const [teamKey, refs] of refsByTeam) {
    const sorted = uniqueMatchRefs(refs).sort((left, right) => dateMs(right.matchDate) - dateMs(left.matchDate));
    const limited = window.kind === "last" ? sorted.slice(0, window.matches) : sorted;
    grouped.set(teamKey, limited);
  }

  return grouped;
}

function groupScopeMatchIdsByTeam(scopes: Iterable<SharedPlayerRowsScope>, matchRefsByTeamScope: Map<string, SharedTeamMatchRef[]>, window: MacheteMatchWindow) {
  return matchIdsByTeam(groupScopeMatchRefsByTeam(scopes, matchRefsByTeamScope, window));
}

function matchIdsByTeam(refsByTeam: Map<string, SharedTeamMatchRef[]>) {
  return new Map([...refsByTeam].map(([teamId, refs]) => [teamId, refs.map((match) => match.id)]));
}

function uniqueMatchRefs(values: SharedTeamMatchRef[]) {
  const seen = new Set<string>();
  const result: SharedTeamMatchRef[] = [];
  for (const value of values) {
    const key = String(value.id);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

function localSharedTeamLogoUrl(providerLeagueId: string, teamName: string, shortName: string | null, metadataLogoUrl: string | null) {
  const preferredLogoUrl = validTeamLogoUrl(metadataLogoUrl);
  if (preferredLogoUrl) return preferredLogoUrl;

  const leagueSeed = leagueSeeds.find((league) => league.fotMobLeagueId === providerLeagueId);
  if (!leagueSeed) return null;

  const normalizedTeamNames = [teamName, shortName].filter((value): value is string => Boolean(value)).map(normalizeName);
  const seedTeam = leagueSeed.teams.find((candidate) => {
    const candidateNames = [candidate.name, ...(candidate.aliases ?? [])].map(normalizeName);
    return normalizedTeamNames.some((name) => candidateNames.includes(name));
  });

  const logoCandidates = [
    seedTeam?.name,
    ...(seedTeam?.aliases ?? []),
    teamName,
    shortName
  ].filter((value): value is string => Boolean(value));

  for (const candidate of logoCandidates) {
    const logoUrl = teamLogoUrlForSlug(leagueSeed.id, slugify(candidate));
    if (logoUrl) return logoUrl;
  }

  return null;
}

function renderableTeamLogoUrl(value: string | null) {
  if (!value) return null;
  const logoUrl = value.trim();
  if (!logoUrl) return null;
  if (logoUrl.startsWith("/")) return validTeamLogoUrl(logoUrl);
  if (logoUrl.startsWith("https://images.fotmob.com/")) return logoUrl;
  return null;
}

function fotMobTeamLogoUrl(rawRef: string | null | undefined) {
  const teamId = rawRef?.trim();
  if (!teamId || !/^\d+$/.test(teamId)) return null;
  return `https://images.fotmob.com/image_resources/logo/teamlogo/${teamId}.png`;
}

function metadataText(metadata: unknown, key: string) {
  const record = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : {};
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function uniqueBigints(values: bigint[]) {
  const seen = new Set<string>();
  const result: bigint[] = [];
  for (const value of values) {
    const key = String(value);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

function compareBigints(left: bigint, right: bigint) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function uniqueStrings(values: string[]) {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function firstNonEmpty(values: Array<string | null | undefined>) {
  return values.find((value) => value?.trim())?.trim() ?? null;
}

function formatCombinedLeagueNames(names: string[]) {
  if (names.length <= 2) return names.join(" + ");
  return `${names.slice(0, 2).join(" + ")} +${names.length - 2}`;
}

function machetePositionGroup(position: string | null | undefined) {
  const normalized = normalizeFantasyPosition(position);
  return normalized === "UNK" ? "UNKNOWN" : normalized;
}

function sum(values: Array<number | null | undefined>): number {
  let total = 0;
  for (const value of values) {
    total += value ?? 0;
  }
  return total;
}

function standardDeviation(values: number[], average: number) {
  if (values.length === 0) return 0;
  return Math.sqrt(values.reduce((total, value) => total + (value - average) ** 2, 0) / values.length);
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}
