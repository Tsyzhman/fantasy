/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
import type { PrismaClient } from "@prisma/client";
import { ExpiringPromiseCache } from "@/lib/expiring-promise-cache";
import type { FantasyPlannerPlayer } from "./squad_logic";

type OwnershipScope = { contestId: string; leagueId: bigint; season: string; provider: string };
type TransferOwnership = { current: number | null; historical: number | null };
const ownershipCache = new ExpiringPromiseCache<string, Map<string, TransferOwnership>>({
  name: "ownership",
  maxEntries: 16,
  maxBytes: 1024 * 1024,
  estimateBytes: (values) => values.size * 128
});
const ownershipCacheTtlMs = 10 * 60 * 1000;

async function loadTransferOwnership(db: Pick<PrismaClient, "$queryRaw">, scope: OwnershipScope) {
  const rows = await db.$queryRaw<({ providerPlayerId: string } & TransferOwnership)[]>`
    WITH snapshots AS (
      SELECT DISTINCT ON (s.first_kickoff_at) s.id, s.first_kickoff_at, s.players
      FROM squad_planning_snapshots s
      JOIN fantasy_provider_rounds r ON r.contest_id = s.contest_id AND r.provider = s.provider
        AND s.round_key = CASE WHEN s.provider = 'FPL' THEN 'fpl:event:' || r.ordinal
          ELSE 'sports-ru:tour:' || r.ordinal || ':' || r.provider_round_id END
      WHERE s.contest_id = ${scope.contestId} AND s.league_id = ${scope.leagueId}
        AND s.provider = ${scope.provider} AND s.season = ${scope.season} AND s.status = 'READY'
        AND r.status IN ('FINISHED', 'COMPLETED', 'PLAYED')
        AND s.first_kickoff_at < NOW() AND s.captured_at < s.first_kickoff_at
        AND jsonb_typeof(s.players) = 'array'
      ORDER BY s.first_kickoff_at DESC, s.captured_at DESC, s.id
      LIMIT 4
    ), observations AS (
      SELECT snapshot.id, player->>'providerPlayerId' AS player_id,
        CASE WHEN jsonb_typeof(player->'ownershipPercent') = 'number'
          THEN (player->>'ownershipPercent')::double precision END AS percent
      FROM snapshots snapshot, LATERAL jsonb_array_elements(snapshot.players) AS player
      WHERE NULLIF(player->>'providerPlayerId', '') IS NOT NULL AND player->>'priceSource' = ${scope.provider}
        AND COALESCE(player->>'isProviderPlaceholder', 'false') <> 'true'
    ), per_round AS (
      SELECT player_id, MIN(percent) AS percent FROM observations
      WHERE percent BETWEEN 0 AND 100
      GROUP BY id, player_id HAVING MIN(percent) = MAX(percent)
    ), history AS (
      SELECT player_id, percentile_cont(0.5) WITHIN GROUP (ORDER BY percent) AS percent
      FROM per_round GROUP BY player_id HAVING COUNT(*) >= 2
    )
    SELECT price.provider_player_id AS "providerPlayerId", history.percent AS historical,
      CASE WHEN price.selected_by_percent BETWEEN 0 AND 100 THEN price.selected_by_percent END AS current
    FROM fantasy_player_prices price
    LEFT JOIN history ON history.player_id = price.provider_player_id
    WHERE price.contest_id = ${scope.contestId} AND price.provider = ${scope.provider}
      AND price.player_id IS NOT NULL AND price.provider_player_id IS NOT NULL`;
  return new Map(rows.map(({ providerPlayerId, current, historical }) => [providerPlayerId, { current, historical }]));
}

export async function withSquadTransferOwnership(db: Pick<PrismaClient, "$queryRaw">, scope: OwnershipScope, players: FantasyPlannerPlayer[]) {
  if (players.length === 0 || !["SPORTS_RU", "FPL"].includes(scope.provider)) return players;
  const key = JSON.stringify([scope.provider, scope.contestId, String(scope.leagueId), scope.season]);
  const ownership = await ownershipCache.getOrCreate(key, ownershipCacheTtlMs, () => loadTransferOwnership(db, scope)).catch(() => null);
  return players.map((player) => {
    const data = player.priceSource === scope.provider && !player.isProviderPlaceholder && player.providerPlayerId
      ? ownership?.get(player.providerPlayerId)
      : undefined;
    if (data) return { ...player, ownershipPercent: data.current, historicalOwnershipPercent: data.historical };
    return player.historicalOwnershipPercent === undefined ? player : { ...player, historicalOwnershipPercent: null };
  });
}
