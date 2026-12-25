/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
import type { PrismaClient } from "@prisma/client";

import { ExpiringPromiseCache } from "@/lib/expiring-promise-cache";
import { createLogger } from "@/lib/logger";
import type { SharedPlayerRowsScope } from "./shared_read_model";
import { applySquadXi } from "./squad-xi";
import { loadSquadXi } from "./squad-xi-read";
import { withSquadSorareStartChances } from "./sorareinside-start-chances";
import type { FantasyPlannerPlayer } from "./squad_logic";

export type SquadClubStartHistory = { lastMatchAt: string; startsLastTen: number };

const logger = createLogger("squad-start-evidence");
const clubStartHistoryCache = new ExpiringPromiseCache<string, Map<string, SquadClubStartHistory>>({
  name: "startHistory",
  maxEntries: 8,
  maxBytes: 256 * 1024,
  estimateBytes: history => history.size * 128
});

export async function withSquadStartEvidence(db: PrismaClient, scope: SharedPlayerRowsScope, players: FantasyPlannerPlayer[]) {
  const hasRplPlayers = scope.leagueId === 63n && players.some(player => player.priceSource === "SPORTS_RU" && !player.isProviderPlaceholder);
  const [withSorare, history] = await Promise.all([
    players.some(p => p.priceSource === "SPORTS_RU" && !p.isProviderPlaceholder)
      ? loadSquadXi(db, scope).then(update => applySquadXi(players, update))
      : withSquadSorareStartChances(db, scope, players),
    hasRplPlayers
      ? clubStartHistoryCache.getOrCreate(scope.season, 5 * 60_000, () => readClubStartHistory(db, scope).catch(error => {
          logger.warn("Club start history could not be loaded.", { ...scope, error });
          return new Map();
        }))
      : null
  ]);
  if (!history) return withSorare;
  return withSorare.map(player => {
    const clubStartHistory = player.priceSource === "SPORTS_RU" && !player.isProviderPlaceholder
      ? history.get(player.teamId + ":" + player.playerId)
      : undefined;
    return clubStartHistory || player.clubStartHistory
      ? { ...player, clubStartHistory: clubStartHistory ?? null }
      : player;
  });
}

async function readClubStartHistory(db: PrismaClient, scope: SharedPlayerRowsScope) {
  const rows = await db.$queryRaw<{ teamId: bigint; playerId: bigint; lastMatchAt: Date; startsLastTen: number }[]>`
    WITH recent AS (
      SELECT t.team_id, m.id, m.match_date,
        ROW_NUMBER() OVER (PARTITION BY t.team_id ORDER BY m.match_date DESC, m.id DESC) AS recency
      FROM league_season_teams t
      CROSS JOIN LATERAL (
        SELECT m.id, m.match_date FROM matches m
        WHERE m.league_id = t.league_id AND m.season = t.season
          AND (m.home_team_id = t.team_id OR m.away_team_id = t.team_id)
          AND m.finished AND NOT m.cancelled AND m.match_date < NOW()
        ORDER BY m.match_date DESC, m.id DESC LIMIT 10
      ) m
      WHERE t.league_id = ${scope.leagueId} AND t.season = ${scope.season} AND t.active
    ), complete_matches AS (
      SELECT r.team_id, r.id
      FROM recent r JOIN match_player_stats p ON p.match_id = r.id AND p.team_id = r.team_id
        AND p.started AND p.minutes > 0
      GROUP BY r.team_id, r.id HAVING COUNT(*) = 11
    ), complete_clubs AS (
      SELECT team_id FROM complete_matches GROUP BY team_id HAVING COUNT(*) = 10
    )
    SELECT r.team_id AS "teamId", p.player_id AS "playerId",
      MAX(r.match_date) AS "lastMatchAt", COUNT(*)::int AS "startsLastTen"
    FROM recent r JOIN complete_clubs t ON t.team_id = r.team_id
    JOIN match_player_stats p ON p.match_id = r.id AND p.team_id = r.team_id AND p.started AND p.minutes > 0
    GROUP BY r.team_id, p.player_id
    HAVING COUNT(*) FILTER (WHERE r.recency <= 5) = 5 AND COUNT(*) >= 8
  `;
  return new Map(rows.map(row => [String(row.teamId) + ":" + String(row.playerId), {
    lastMatchAt: row.lastMatchAt.toISOString(), startsLastTen: row.startsLastTen
  }]));
}
