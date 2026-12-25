/**
 * @spec spec://modules/khl/INFRA-002-khl-storage-and-api#protocol-aggregates
 * @spec spec://modules/khl/FEAT-013-khl-projections-and-optimizer#rolling-beta
 */
import { Prisma, type KhlOfficialFantasyScore, type KhlPlayerMatchStat } from "@prisma/client";
import type { KhlHistoricalStats, SeasonStatField } from "@/khl/contracts";

export function groupHistory<T>(rows: readonly T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

export function previousSeasonKey(season: string) {
  const years = /^(\d{4})\/(\d{4})$/.exec(season);
  return years ? `${Number(years[1]) - 1}/${years[1]}` : "unavailable";
}

export function archivedStats(archive?: { aggregates: Prisma.JsonValue; observedAt: Date }): KhlHistoricalStats | undefined {
  return archive && { ...archive.aggregates as unknown as KhlHistoricalStats, asOf: archive.observedAt.toISOString() };
}

type Scope = { seasonId: string; playerIds: string[]; now: Date };
type Stat = Pick<KhlPlayerMatchStat, "playerId" | "matchId" | "participationStatus" | SeasonStatField>;
type PlayedStat = Stat & Pick<KhlPlayerMatchStat, "observedAt" | "sources">;
type Official = Pick<KhlOfficialFantasyScore, "fantasyPlayerId" | "points" | "observedAt" | "source">;

// Sort narrow keys, never the entire season's source JSON. Filter as-of and
// participation before ranking. A missed match consumes a model slot only.
function recentStatIds(scope: Scope, model: boolean) {
  return Prisma.sql`
    SELECT s.id, row_number() OVER (
      PARTITION BY s."playerId" ORDER BY m."startsAt" DESC, s."matchId" ASC
    ) AS n
    FROM khl_player_match_stats s
    JOIN khl_matches m ON m.id = s."matchId"
    WHERE s."playerId" = ANY(${scope.playerIds}::text[])
      AND m."seasonId" = ${scope.seasonId} AND m.status = 'FINAL'
      AND s."availableAt" <= (${scope.now}::timestamptz AT TIME ZONE 'UTC')
      AND ${model
        ? Prisma.sql`s."participationStatus" IN ('PLAYED', 'DNP') AND m."startsAt" < (${scope.now}::timestamptz AT TIME ZONE 'UTC')`
        : Prisma.sql`s."participationStatus" = 'PLAYED' AND m."startsAt" <= (${scope.now}::timestamptz AT TIME ZONE 'UTC')`}
  `;
}

const statColumns = Prisma.sql`
  s."playerId", s."matchId", s."participationStatus", s."toiSeconds", s."ppToiSeconds",
  s."pkToiSeconds", s."attackZoneSeconds", s.goals, s.assists, s."shotsOnGoal",
  s."blockedShots", s."pimMinutes", s."plusMinus", s.saves, s."goalsAgainst"`;

/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#protocol-aggregates */
export async function recentPlayedStats(db: Prisma.TransactionClient, scope: Scope, window: 5 | 10 | 20) {
  // Match plus the full field map is the grouping key. Keep the row number
  // from the narrow ranking query, irrespective of how PostgreSQL groups it.
  type Fact = Omit<PlayedStat, "sources" | "observedAt"> & { observedAt: string | null; n: number };
  const batches = await db.$queryRaw<{ sources: PlayedStat["sources"]; facts: Fact[] }[]>`
    SELECT s.sources, json_agg(fact) AS facts
    FROM (${recentStatIds(scope, false)}) ranked
    JOIN khl_player_match_stats s ON s.id = ranked.id
    CROSS JOIN LATERAL (
      SELECT ${statColumns}, s."observedAt" AT TIME ZONE 'UTC' AS "observedAt", ranked.n
    ) fact
    WHERE ranked.n <= ${window}
    GROUP BY s."matchId", s.sources`;
  // Every game retains its own source field map, even across mid-game corrections.
  const groups = new Map<string, PlayedStat[]>();
  for (const { sources, facts } of batches) {
    for (const { n, observedAt, ...stats } of facts) {
      let games = groups.get(stats.playerId);
      if (!games) {
        games = [];
        groups.set(stats.playerId, games);
      }
      games[n - 1] = { ...stats, observedAt: observedAt === null ? null : new Date(observedAt), sources };
    }
  }
  return groups;
}

/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api */
export async function recentOfficialScores(
  db: Prisma.TransactionClient, contestId: string, ids: string[], now: Date, window: 5 | 10 | 20
) {
  const scores = await db.$queryRaw<Official[]>`
    SELECT "fantasyPlayerId", points, "observedAt", source
    FROM (
      SELECT f."fantasyPlayerId", f.points, f."observedAt", f.source,
        row_number() OVER (PARTITION BY f."fantasyPlayerId" ORDER BY m."startsAt" DESC, f."matchId") AS n
      FROM khl_official_fantasy_scores f
      JOIN khl_matches m ON m.id = f."matchId"
      WHERE f."contestId" = ${contestId} AND f."fantasyPlayerId" = ANY(${ids}::text[])
        AND f."availableAt" <= (${now}::timestamptz AT TIME ZONE 'UTC') AND m.status = 'FINAL'
    ) ranked WHERE n <= ${window}
    ORDER BY "fantasyPlayerId", n`;
  return groupHistory(scores, row => row.fantasyPlayerId);
}

/** @spec spec://modules/khl/FEAT-013-khl-projections-and-optimizer#rolling-beta */
export async function forecastHistory(db: Prisma.TransactionClient, scope: Scope, contestId: string) {
  // At most ten facts per canonical player. The unique contest/player and
  // fantasy-player/match keys make this join one-to-one, including missing FP.
  const facts = await db.$queryRaw<(Stat & { points: number | null })[]>`
    SELECT ${statColumns}, f.points
    FROM (${recentStatIds(scope, true)}) ranked
    JOIN khl_player_match_stats s ON s.id = ranked.id
    JOIN khl_fantasy_players p ON p."playerId" = s."playerId" AND p."contestId" = ${contestId}
    LEFT JOIN khl_official_fantasy_scores f ON f."fantasyPlayerId" = p.id AND f."matchId" = s."matchId"
      AND f."contestId" = p."contestId" AND f."availableAt" <= (${scope.now}::timestamptz AT TIME ZONE 'UTC')
    WHERE ranked.n <= 10
    ORDER BY s."playerId", ranked.n`;
  return groupHistory(facts, row => row.playerId);
}
