/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#league-translation */
import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";
import { addArchivedPlayerSeasonMetrics } from "./squad-player-history";
import type { SharedLeagueSeasonOption, SharedMachetePlayerRow } from "./shared_read_model";

test("a team-only calculation sums season rates in precisely the same order as the whole league", async () => {
  const league = { leagueId: 42n, season: "2026/2027" } as SharedLeagueSeasonOption;
  const player = { id: "combined:10:123" } as SharedMachetePlayerRow;
  const other = { id: "combined:11:456" } as SharedMachetePlayerRow;
  const stats = [0.1, 0.2, 0.3].map((xg, i) => ({
    matchId: BigInt(i + 1), teamId: 10n, playerId: 123n, minutes: 90, xg, xa: xg
  }));
  const sum = (values: typeof stats) => values.reduce((n, row) => n + row.xg, 0);
  assert.notEqual(sum(stats), sum([...stats].reverse()));
  const db = {
    playerSeasonArchive: {
      findMany({ orderBy }: { orderBy: unknown }) {
        assert.deepEqual(orderBy, [{ season: "desc" }, { fetchedAt: "desc" }, { id: "asc" }]);
        return [{ teamId: 10n, playerId: 123n, leagueId: 42n, season: "2025/2026", appearances: 10 }];
      }
    },
    matchPlayerStat: {
      findMany({ orderBy, where }: { orderBy: unknown; where: { playerId?: { in: bigint[] } } }) {
        if (!where.playerId) return stats.map(({ matchId, teamId }) => ({ matchId, teamId }));
        const natural = where.playerId.in.length === 1 ? [...stats].reverse() : [...stats];
        if (!orderBy) return natural;
        assert.deepEqual(orderBy, [{ playerId: "asc" }, { matchId: "asc" }]);
        return natural.sort((a, b) => Number(a.matchId - b.matchId));
      }
    }
  } as unknown as PrismaClient;
  const [whole] = await addArchivedPlayerSeasonMetrics(db, [player, other], league);
  const [subset] = await addArchivedPlayerSeasonMetrics(db, [player], league);
  assert.equal(whole.rawMetrics?.current_season_xg, sum(stats));
  assert.equal(subset.rawMetrics?.current_season_xa, sum(stats));
  assert.deepEqual(whole, subset);
});
