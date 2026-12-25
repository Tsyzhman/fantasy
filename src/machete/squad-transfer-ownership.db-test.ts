/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db";
import { withSquadTransferOwnership } from "./squad-transfer-ownership";
import type { FantasyPlannerPlayer } from "./squad_logic";

test("transfer ownership uses current contest prices and one observation per player and completed kickoff", { skip: !process.env.DATABASE_URL }, async (t) => {
  const token = randomUUID();
  const leagueId = BigInt("0x" + token.slice(0, 8));
  const playerId = leagueId + 1n;
  const season = "2026/2027";
  // Engine events may arrive after the promises resolve. Count each operation
  // before dispatch, including raw SQL, and keep the real PostgreSQL reads.
  const operations: string[] = [];
  const reader = new PrismaClient().$extends({
    query: {
      $allOperations({ operation, args, query }) {
        operations.push(operation);
        return query(args);
      }
    }
  });
  t.after(() => reader.$disconnect());
  await prisma.coreLeague.create({ data: { id: leagueId, name: token, source: "test" } });
  t.after(() => prisma.coreLeague.delete({ where: { id: leagueId } }));
  await prisma.corePlayer.create({ data: { id: playerId, name: token, source: "test" } });
  t.after(() => prisma.corePlayer.delete({ where: { id: playerId } }));
  const sports = await prisma.fantasyContest.create({ data: { leagueId, name: token, season, provider: "SPORTS_RU" } });
  const fpl = await prisma.fantasyContest.create({ data: { leagueId, name: token, season, provider: "FPL" } });
  const id = String(playerId);
  const candidate: FantasyPlannerPlayer = {
    id, playerId: id, providerPlayerId: "101", name: token, teamId: "1", teamName: "Team", leagueName: token, position: "MID",
    positionGroup: "MID", price: 5, priceSource: "SPORTS_RU", ownershipPercent: 99, predictedFp: 3, valueScore: 0.6,
    roundPoints: [3], fixtures: ["H Opponent"], fixtureDifficulties: [3]
  };
  await prisma.fantasyPlayerPrice.createMany({
    data: [
      { contestId: sports.id, provider: "SPORTS_RU", selectedByPercent: 0 },
      { contestId: fpl.id, provider: "FPL", selectedByPercent: 90 }
    ].map((entry) => ({ ...entry, leagueId, season, playerId, providerPlayerId: "101", playerName: token, normalizedName: token, price: 5 }))
  });
  const now = Date.now();
  for (const [ordinal, days, percent, captureDelta, status] of [
    [6, 1, 100, -60_000, "IN_PROGRESS"],
    [5, 2, 100, 60_000, "FINISHED"],
    [4, 3, 10, -60_000, "FINISHED"],
    [3, 3, 80, -120_000, "FINISHED"],
    [2, 4, 30, -60_000, "FINISHED"]
  ] as const) {
    const firstKickoffAt = new Date(now - days * 86_400_000);
    await prisma.fantasyProviderRound.create({
      data: { contestId: sports.id, provider: "SPORTS_RU", providerRoundId: String(ordinal), ordinal, name: String(ordinal),
        status, startsAt: firstKickoffAt, fetchedAt: firstKickoffAt }
    });
    await prisma.squadPlanningSnapshot.create({
      data: { provider: "SPORTS_RU", contestId: sports.id, leagueId, season, roundKey: `sports-ru:tour:${ordinal}:${ordinal}`,
        firstKickoffAt, dueAt: new Date(+firstKickoffAt - 60_000), capturedAt: new Date(+firstKickoffAt + captureDelta),
        status: "READY", playersCount: 2, players: [{ ...candidate, ownershipPercent: percent }, { ...candidate, ownershipPercent: percent }] }
    });
  }
  const read = (contestId: string, provider: "SPORTS_RU" | "FPL") =>
    withSquadTransferOwnership(reader, { leagueId, season, provider, contestId }, [{ ...candidate, priceSource: provider }]);
  const [results, parallel, other] = await Promise.all([read(sports.id, "SPORTS_RU"), read(sports.id, "SPORTS_RU"), read(fpl.id, "FPL")]);
  assert.equal(results[0].ownershipPercent, 0);
  assert.equal(results[0].historicalOwnershipPercent, 20);
  assert.deepEqual(parallel, results);
  assert.equal(other[0].ownershipPercent, 90);
  assert.equal(other[0].historicalOwnershipPercent, null);
  assert.deepEqual(operations, ["$queryRaw", "$queryRaw"]);
  assert.deepEqual(await read(sports.id, "SPORTS_RU"), results);
  assert.deepEqual(await read(fpl.id, "FPL"), other);
  assert.equal(operations.length, 2);
});
