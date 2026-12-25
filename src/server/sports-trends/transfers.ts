import type { PrismaClient } from "@prisma/client";
import { sportsRuGraphqlRequest } from "@/lib/providers/sports-ru-fantasy";
import { SPORTS_TRENDS_MAX_CANDIDATE_CONTESTS } from "./config";

/**
 * @spec spec://modules/machete/FEAT-006-sports-popularity#sources
 * @spec spec://modules/machete/FEAT-006-sports-popularity#scenarios
 */
const GRAPHQL_ENDPOINT = "https://www.sports.ru/gql/graphql/";
const PAGE_SIZE = 200;
const MAX_PAGES = 6;
const TOP_ENTRIES = 10;
const TRANSFER_STATUS_REASON = "Изменение доли выбора за тур (chartSelectedBy), не точное число трансферов.";
const OFFICIAL_STATUS_REASON = "Официальный topTransferPlayers Sports: порядок Sports, значение — очки игрока за сезон.";

export interface TransferTrendEntry {
  rank: number;
  providerPlayerId: string;
  name: string;
  team: string | null;
  price: number | null;
  value: number | null;
  valueText: string | null;
}

export interface TransferTrends {
  official: TransferTrendEntry[];
  gainers: TransferTrendEntry[];
  losers: TransferTrendEntry[];
  tourId: string | null;
  tourLabel: string | null;
  chartedPlayers: number;
}

interface GraphqlChart {
  selectedBy?: number | null;
  tour?: { id?: string | null; name?: string | null } | null;
}

interface GraphqlPlayer {
  id?: string | null;
  name?: string | null;
  price?: number | null;
  team?: { name?: string | null } | null;
  status?: { selectedBy?: number | null; chartSelectedBy?: GraphqlChart[] | null } | null;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function roundPp(value: number): number {
  return Math.round(value * 100) / 100;
}

function formatPp(value: number): string {
  const rounded = roundPp(value);
  return `${rounded > 0 ? "+" : ""}${rounded.toFixed(2)} п.п.`;
}

/**
 * @spec spec://modules/machete/FEAT-006-sports-popularity#sources
 */
export function computeTransferDeltas(players: GraphqlPlayer[], targetTourId?: string | null): {
  gainers: TransferTrendEntry[];
  losers: TransferTrendEntry[];
  tourId: string | null;
  tourLabel: string | null;
  chartedPlayers: number;
} {
  const charted = players.filter((player) => (player.status?.chartSelectedBy ?? []).length > 0);
  let tourId = targetTourId ?? null;
  let tourLabel: string | null = null;
  const targetEntry = tourId
    ? charted.find((player) => player.status?.chartSelectedBy?.some((chart) => chart.tour?.id === tourId))?.status?.chartSelectedBy?.find((chart) => chart.tour?.id === tourId)
    : null;
  if (targetEntry) {
    tourLabel = targetEntry.tour?.name ?? null;
  } else {
    // The upcoming tour has no published ownership chart yet; fall back to the newest charted tour.
    const newest = charted[0]?.status?.chartSelectedBy?.[0];
    tourId = newest?.tour?.id ?? null;
    tourLabel = newest?.tour?.name ?? null;
  }
  if (!tourId) return { gainers: [], losers: [], tourId: null, tourLabel: null, chartedPlayers: charted.length };

  const withDelta = charted
    .map((player) => {
      const chart = player.status?.chartSelectedBy ?? [];
      const index = chart.findIndex((entry) => entry.tour?.id === tourId);
      if (index < 0) return null;
      const current = finiteOrNull(chart[index]?.selectedBy);
      const previous = finiteOrNull(chart[index + 1]?.selectedBy);
      if (current == null || previous == null) return null;
      const delta = roundPp(current - previous);
      if (delta === 0) return null;
      const playerId = player.id?.trim();
      const name = player.name?.trim();
      if (!playerId || !name) return null;
      return {
        providerPlayerId: playerId,
        name,
        team: player.team?.name ?? null,
        price: finiteOrNull(player.price),
        value: delta,
        valueText: formatPp(delta)
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry != null);

  const ranked = (direction: "gain" | "loss") =>
    withDelta
      .filter((entry) => (direction === "gain" ? entry.value > 0 : entry.value < 0))
      .sort((left, right) => (direction === "gain" ? right.value - left.value : left.value - right.value))
      .slice(0, TOP_ENTRIES)
      .map((entry, index) => ({ ...entry, rank: index + 1 }));

  return { gainers: ranked("gain"), losers: ranked("loss"), tourId, tourLabel, chartedPlayers: charted.length };
}

/**
 * @spec spec://modules/machete/FEAT-006-sports-popularity#sources
 */
export async function fetchSportsRuTransferTrends(input: {
  seasonId: string;
  targetTourId?: string | null;
  squadId?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<TransferTrends> {
  const fetchImpl = input.fetchImpl ?? fetch;
  let official: TransferTrendEntry[] = [];
  if (input.squadId && input.targetTourId) {
    try {
      const response = await sportsRuGraphqlRequest<{ fantasyQueries?: { squadTourInfo?: { topTransferPlayers?: GraphqlPlayer[] | null } | null } | null }>(
        GRAPHQL_ENDPOINT,
        `{ fantasyQueries { squadTourInfo(input: { squadID: ${JSON.stringify(input.squadId)}, tourID: ${JSON.stringify(input.targetTourId)} }) { topTransferPlayers { id name price team { name } gameStat { points } } } } }`,
        fetchImpl
      );
      const list = response.fantasyQueries?.squadTourInfo?.topTransferPlayers ?? [];
      official = list
        .filter((player) => player.id && player.name)
        .slice(0, TOP_ENTRIES)
        .map((player, index) => {
          const points = finiteOrNull((player as { gameStat?: { points?: number | null } | null }).gameStat?.points);
          return {
            rank: index + 1,
            providerPlayerId: player.id!,
            name: player.name!,
            team: player.team?.name ?? null,
            price: finiteOrNull(player.price),
            value: points,
            valueText: points == null ? null : `${points} очков`
          };
        });
    } catch {
      official = [];
    }
  }

  const players: GraphqlPlayer[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const response = await sportsRuGraphqlRequest<{ fantasyQueries?: { players?: { list?: GraphqlPlayer[] | null } | null } | null }>(
      GRAPHQL_ENDPOINT,
      `{ fantasyQueries { players(input: { seasonID: ${JSON.stringify(input.seasonId)}, pageSize: ${PAGE_SIZE}, pageNum: ${page}, sortOrder: DESC, sortType: BY_PRICE }) { list { id name price team { name } status { selectedBy chartSelectedBy { tour { id name } selectedBy } } } } } }`,
      fetchImpl
    );
    const list = response.fantasyQueries?.players?.list ?? [];
    players.push(...list);
    if (list.length < PAGE_SIZE) break;
  }

  return { official, ...computeTransferDeltas(players, input.targetTourId) };
}

export interface TransferTrendsCaptureResult {
  contests: number;
  snapshots: number;
  entries: number;
  skipped: number;
}

const sectionKeys = ["TRANSFERS_OFFICIAL", "TRANSFERS_GAIN", "TRANSFERS_DROP"] as const;

/** @spec spec://modules/machete/FEAT-006-sports-popularity#data
 * Insert all available sections together. On retry, only sections won by
 * this transaction get child rows. RETURNING order is deliberately ignored. */
export async function persistTransferSections(
  prisma: PrismaClient,
  scope: {
    contestId: string; season: string; providerRoundId: string | null;
    roundOrdinal: number | null; observedAt: Date;
  },
  trends: TransferTrends
) {
  const suffix = trends.tourLabel ? ` Тур: ${trends.tourLabel}.` : "";
  const sections = [
    { sectionKey: sectionKeys[0], category: "BUYS", metricKind: "reported_points", unit: "points", statusReason: OFFICIAL_STATUS_REASON, entries: trends.official },
    { sectionKey: sectionKeys[1], category: "BUYS", metricKind: "ownership_delta_pp", unit: "pp", statusReason: TRANSFER_STATUS_REASON, entries: trends.gainers },
    { sectionKey: sectionKeys[2], category: "SELLS", metricKind: "ownership_delta_pp", unit: "pp", statusReason: TRANSFER_STATUS_REASON, entries: trends.losers }
  ].filter(section => section.entries.length);
  if (!sections.length) return { snapshots: 0, entries: 0 };
  return prisma.$transaction(async tx => {
    const created = await tx.sportsTrendSnapshot.createManyAndReturn({
      data: sections.map(({ entries, ...section }) => ({
        ...scope, ...section, statusReason: section.statusReason + suffix,
        populationScope: "ALL_MANAGERS", revision: 1, status: "READY", sourceEntryCount: entries.length
      })),
      skipDuplicates: true,
      select: { id: true, sectionKey: true }
    });
    const ids = new Map(created.map(row => [row.sectionKey, row.id]));
    const rows = sections.flatMap(section => {
      const snapshotId = ids.get(section.sectionKey);
      if (!snapshotId) return [];
      return section.entries.map(entry => ({
        snapshotId, sourceRank: entry.rank, providerPlayerId: entry.providerPlayerId,
        sourceName: entry.name, sourceTeam: entry.team, value: entry.value, valueText: entry.valueText
      }));
    });
    if (rows.length) await tx.sportsTrendEntry.createMany({ data: rows });
    return { snapshots: created.length, entries: rows.length };
  });
}

/**
 * @spec spec://modules/machete/FEAT-006-sports-popularity#scenarios
 * @spec spec://modules/machete/FEAT-006-sports-popularity#data
 */
export async function captureSportsTransferTrends(
  prisma: PrismaClient,
  options: { now?: Date; contestIds?: string[]; fetchImpl?: typeof fetch; maxContests?: number } = {}
): Promise<TransferTrendsCaptureResult> {
  const now = options.now ?? new Date();
  const bucket = new Date(Math.floor(now.getTime() / (60 * 60 * 1000)) * 60 * 60 * 1000);
  const contests = await prisma.fantasyContest.findMany({
    where: {
      scheduleSyncedAt: { not: null },
      ...(options.contestIds && options.contestIds.length > 0
        ? { id: { in: options.contestIds } }
        : { providerRounds: { some: { deadlineAt: { gt: now } } } })
    },
    select: {
      id: true, season: true, leagueId: true, rules: true,
      providerRounds: {
        where: { deadlineAt: { gte: now } },
        orderBy: [{ deadlineAt: "asc" }, { providerRoundId: "asc" }],
        take: 1, select: { providerRoundId: true, ordinal: true }
      }
    },
    take: options.maxContests ?? SPORTS_TRENDS_MAX_CANDIDATE_CONTESTS
  });
  const result: TransferTrendsCaptureResult = { contests: 0, snapshots: 0, entries: 0, skipped: 0 };
  if (!contests.length) return result;
  const seen = await prisma.sportsTrendSnapshot.findMany({
    where: {
      contestId: { in: contests.map(c => c.id) }, sectionKey: { in: [...sectionKeys] },
      observedAt: bucket, populationScope: "ALL_MANAGERS", sourceId: null
    },
    select: { contestId: true, sectionKey: true }
  });
  const captured = new Set(seen.map(s => s.contestId + ":" + s.sectionKey));
  for (const contest of contests) {
    result.contests += 1;
    const rules = contest.rules && typeof contest.rules === "object" ? (contest.rules as Record<string, unknown>) : {};
    const seasonId = typeof rules.sportsRuSeasonId === "string" || typeof rules.sportsRuSeasonId === "number" ? String(rules.sportsRuSeasonId) : null;
    if (!seasonId) {
      result.skipped += 1;
      continue;
    }
    const round = contest.providerRounds[0];
    if (!round || captured.has(contest.id + ":TRANSFERS_GAIN")) {
      result.skipped += 1;
      continue;
    }
    const squad = captured.has(contest.id + ":TRANSFERS_OFFICIAL") ? null : await prisma.sportsRuSquadSnapshot.findFirst({
      where: { leagueId: contest.leagueId, season: contest.season, providerSquadId: { not: null } },
      orderBy: { completedAt: "desc" },
      select: { providerSquadId: true }
    });
    let trends: TransferTrends;
    try {
      trends = await fetchSportsRuTransferTrends({
        seasonId,
        targetTourId: round.providerRoundId,
        squadId: squad?.providerSquadId ?? null,
        fetchImpl: options.fetchImpl
      });
    } catch {
      result.skipped += 1;
      continue;
    }
    const roundMatches = trends.tourId != null && trends.tourId === round.providerRoundId;
    const providerRoundId = roundMatches ? round.providerRoundId : null;
    const roundOrdinal = roundMatches ? round.ordinal : null;
    try {
      const persisted = await persistTransferSections(prisma, {
        contestId: contest.id, season: contest.season, providerRoundId, roundOrdinal, observedAt: bucket
      }, trends);
      result.entries += persisted.entries;
      result.snapshots += persisted.snapshots;
      if (!persisted.snapshots) result.skipped++;
    } catch {
      result.skipped++;
    }
  }
  return result;
}
