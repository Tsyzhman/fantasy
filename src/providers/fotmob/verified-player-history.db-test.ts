/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { missingPlayerHistory, verifiedHistoryWithoutStats } from "./verified-player-history";
import { syncMissingFotMobPlayerSeasonArchives } from "./sync-player-season-archives";
import type { FotMobClient } from "./client";

const db = new PrismaClient();
const skip = !process.env.DATABASE_URL?.includes("127.0.0.1:55439/fantasy_scout_test_ci");
after(() => db.$disconnect());

test("history gaps respect every competition, while archive minutes only count positive values in scope", { skip }, async () => {
  const leagueId = BigInt(randomInt(100_000_000, 900_000_000));
  const season = "2026/2027", scope = { leagueId, season };
  const ids = Array.from({ length: 6 }, (_, i) => leagueId + BigInt(i + 1));
  const [missing, otherSeason, complete, partial, inactive, foreign] = ids;
  const teamId = leagueId;
  const matches = ids.slice(0, 5);
  const history = { player: String(missing), games: [] };
  try {
    await db.coreLeague.create({ data: { id: leagueId, name: "Gap test" } });
    await db.leagueSeason.create({ data: scope });
    await db.coreTeam.create({ data: { id: teamId, name: "Gap test" } });
    await db.leagueSeasonTeam.create({ data: { ...scope, teamId } });
    await db.corePlayer.createMany({ data: ids.map(id => ({
      id, source: id === foreign ? "other" : "fotmob", name: String(id)
    })) });
    await db.teamPlayerSeason.createMany({ data: ids.map(playerId => ({
      ...scope, teamId, playerId, active: playerId !== inactive
    })) });
    await db.playerArchiveFetchState.createMany({ data: [missing, otherSeason].map(playerId => ({
      playerId, providerPlayerId: String(playerId), verifiedHistory: history, lastAttemptAt: new Date(0)
    })) });
    await db.coreMatch.createMany({ data: matches.map((id, i) => ({
      id, leagueId, season: i ? season : "2025/2026"
    })) });
    await db.matchPlayerStat.createMany({ data: [
      { matchId: matches[0], playerId: otherSeason, minutes: 910 },
      ...[450, 450, -5, null].map((minutes, i) => ({ matchId: matches[i + 1], playerId: complete, minutes })),
      { matchId: matches[1], playerId: partial, minutes: 899 }
    ] });
    assert.deepEqual(await missingPlayerHistory(db, []), []);
    assert.deepEqual(await missingPlayerHistory(db, [scope, scope]), [{ leagueId, playerId: missing, verifiedHistory: history }]);
    assert.deepEqual(await verifiedHistoryWithoutStats(db, ids), [{ playerId: missing, verifiedHistory: history }]);
    assert.deepEqual(await verifiedHistoryWithoutStats(db, []), []);
    const fetched: string[] = [];
    const client = { getPlayerSeasonAggregates: async (id: string) => { fetched.push(id); return []; } } as unknown as FotMobClient;
    await syncMissingFotMobPlayerSeasonArchives(db, { ...scope, client });
    assert.equal(fetched.at(-1), String(partial));
    assert.deepEqual(fetched.sort(), [missing, otherSeason, partial, foreign].map(String).sort());
  } finally {
    await db.coreMatch.deleteMany({ where: { id: { in: matches } } });
    await db.coreLeague.deleteMany({ where: { id: leagueId } });
    await db.coreTeam.deleteMany({ where: { id: teamId } });
    await db.corePlayer.deleteMany({ where: { id: { in: ids } } });
  }
});
