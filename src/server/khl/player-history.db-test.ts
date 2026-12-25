/**
 * @spec spec://modules/khl/FEAT-013-khl-projections-and-optimizer#rolling-beta
 * @spec spec://modules/khl/INFRA-002-khl-storage-and-api#protocol-aggregates
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { forecastHistory, recentOfficialScores, recentPlayedStats } from "./player-history";

const db = new PrismaClient();
const skip = !(process.env.KHL_TEST_DATABASE === "true" && process.env.DATABASE_URL?.includes("127.0.0.1:55439/khl_test"));
after(() => db.$disconnect());

test("KHL filters availability before ranking, separates played and model windows and joins exact FP", { skip }, async () => {
  const rollback = new Error("rollback fixture");
  await assert.rejects(db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL TIME ZONE 'Europe/Moscow'`;
    const now = new Date("2026-12-01T10:00:00Z");
    const later = new Date(+now + 1);
    const competition = await tx.khlCompetition.create({ data: { code: randomUUID() } });
    const season = await tx.khlSeason.create({ data: { competitionId: competition.id, seasonKey: "2026/2027", label: "Test" } });
    const contest = await tx.khlContest.create({ data: { seasonId: season.id, providerContestId: randomUUID(), name: "Test" } });
    const home = await tx.khlTeam.create({ data: { name: "Home" } });
    const away = await tx.khlTeam.create({ data: { name: "Away" } });
    const playerIds = [randomUUID(), randomUUID()];
    const fantasyIds = [randomUUID(), randomUUID()];
    await tx.khlPlayer.createMany({ data: playerIds.map(id => ({ id, name: id })) });
    await tx.khlFantasyPlayer.createMany({ data: playerIds.map((playerId, i) => ({
      id: fantasyIds[i], playerId, contestId: contest.id, providerPlayerId: playerId, observedAt: now,
      name: playerId, position: "D", clubId: home.id, clubName: home.name
    })) });
    const matches = Array.from({ length: 14 }, (_, i) => ({
      id: randomUUID(), homeId: home.id, awayId: away.id, seasonId: season.id,
      status: i === 1 ? "LIVE" : "FINAL", startsAt: new Date(+now - (i + 1) * 60_000)
    }));
    await tx.khlMatch.createMany({ data: matches });
    await tx.khlPlayerMatchStat.createMany({ data: playerIds.flatMap(playerId => matches.map((m, i) => ({
      playerId, matchId: m.id, goals: i, availableAt: i === 0 ? later : now,
      participationStatus: i === 2 ? "DNP" : "PLAYED", observedAt: i === 3 ? null : now,
      sources: { goals: i === 3 ? playerId : "shared" }
    }))) });
    await tx.khlOfficialFantasyScore.createMany({ data: fantasyIds.flatMap((fantasyPlayerId, index) =>
      matches.slice(3).map((m, i) => ({
        fantasyPlayerId, matchId: m.id, contestId: contest.id, points: 100 * index + i, revision: 1,
        observedAt: now, availableAt: i === 1 ? later : now, source: "TEST"
      }))) });
    const scope = { playerIds, seasonId: season.id, now };
    const recent = await recentPlayedStats(tx, scope, 5);
    const scores = await recentOfficialScores(tx, contest.id, fantasyIds, now, 5);
    const model = await forecastHistory(tx, scope, contest.id);
    for (const [i, id] of playerIds.entries()) {
      assert.deepEqual(recent.get(id)?.map(s => s.goals), [3, 4, 5, 6, 7]);
      assert.deepEqual(recent.get(id)?.[0].sources, { goals: id });
      assert.equal(recent.get(id)?.[0].observedAt, null);
      assert.deepEqual(recent.get(id)?.[1].sources, { goals: "shared" });
      assert.deepEqual(recent.get(id)?.[1].observedAt, now);
      assert.deepEqual(scores.get(fantasyIds[i])?.map(s => s.points), [0, 2, 3, 4, 5].map(n => n + 100 * i));
      assert.deepEqual(model.get(id)?.map(s => s.goals), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      assert.deepEqual(model.get(id)?.slice(0, 4).map(s => s.points), [null, 100 * i, null, 100 * i + 2]);
    }
    assert.equal((await forecastHistory(tx, scope, "other")).size, 0);
    assert.equal((await recentPlayedStats(tx, { ...scope, playerIds: [] }, 10)).size, 0);
    throw rollback;
  }), error => error === rollback);
});
