/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import {
  insertSnapshotPlayers, loadFantasyPlayerPoolSnapshotPlayers, loadSnapshotProjectionDetails
} from "./fantasy-player-pool-snapshots";
import { defaultFantasyHistorySettings, fantasyHistorySettingsKey } from "./squad-history-settings";
import { fantasyPlayerProjectionDetails, toFantasyPlayerPoolListItem } from "./squad-player-dto";
import type { FantasyPlannerPlayer } from "./squad_logic";

const db = new PrismaClient();
const skip = !process.env.DATABASE_URL?.includes("127.0.0.1:55439/fantasy_scout_test_ci");
after(() => db.$disconnect());

function sample(id: number, points: number) {
  const player = {
    playerId: String(id), teamId: id === 1 ? "A" : "B",
    projectionFormula: { formula: "points", total: points, terms: [] },
    alternativeProjectionComponents: { total: 0 }
  } as unknown as FantasyPlannerPlayer;
  return { payload: toFantasyPlayerPoolListItem(player), details: fantasyPlayerProjectionDetails(player) };
}

test("single-player details follow the pinned revision without bloating list reads, including team refreshes", { skip }, async () => {
  const leagueId = BigInt(randomInt(100_000_000, 900_000_000));
  const historySettingsKey = fantasyHistorySettingsKey(defaultFantasyHistorySettings);
  const season = "2026/2027", userId = randomUUID();
  await db.coreLeague.create({ data: { id: leagueId, name: "Snapshot integration test" } });
  try {
    const contest = await db.fantasyContest.create({ data: { leagueId, season, name: "Test" } });
    const create = (revision: string) => db.fantasyPlayerPoolSnapshot.create({ data: {
      leagueId, season, contestId: contest.id, historySettingsKey, revision, variant: "CURRENT_XI",
      calculatedAt: new Date(), metadata: {}, playersCount: 65
    } });
    const before = await create("before");
    const after = await create("after");
    await db.$transaction(async tx => {
      await insertSnapshotPlayers(tx, before.id, Array.from({ length: 65 }, (_, i) => sample(i + 1, i + 1)));
      await insertSnapshotPlayers(tx, after.id, [sample(1, 0)], { previousSnapshotId: before.id, teamIds: ["A"] });
    });
    const input = {
      provider: "SPORTS_RU", contestId: contest.id, userId, historySettingsKey, snapshotId: after.id, playerId: "1"
    };
    const get = (overrides: Partial<typeof input> = {}) => loadSnapshotProjectionDetails(db, { ...input, ...overrides });
    assert.equal((await get())?.projectionFormula?.total, 0);
    assert.equal((await get({ snapshotId: before.id }))?.projectionFormula?.total, 1);
    assert.equal((await get({ playerId: "65" }))?.projectionFormula?.total, 65);
    assert.equal(await get({ contestId: "other" }), null);
    assert.equal(await get({ provider: "FPL" }), null);
    assert.equal(await get({ historySettingsKey: "personal" }), null);
    assert.equal(await get({ snapshotId: "missing" }), null);
    const page = await loadFantasyPlayerPoolSnapshotPlayers(db, {
      contestId: contest.id, snapshotId: after.id, playerIds: ["1", "65", "1"]
    });
    assert.deepEqual(page.players.map(p => p.playerId), ["1", "65"]);
    assert.ok(page.players.every(p => !("projectionFormula" in p) && !("projectionDetails" in p)));
    const expectedRoster = Array.from({ length: 65 }, (_, i) => String(i + 1));
    for (const roster of [expectedRoster.slice(1), [...expectedRoster.slice(1), "different"]]) {
      const skipped = await loadFantasyPlayerPoolSnapshotPlayers(db, {
        contestId: contest.id, snapshotId: after.id, playerIds: ["1"], expectedRoster: roster
      });
      assert.deepEqual(skipped, { snapshot: null, players: [], mismatch: true, skippedSnapshotId: after.id });
    }
    const absent = await loadFantasyPlayerPoolSnapshotPlayers(db, {
      contestId: contest.id, snapshotId: "unknown", playerIds: ["1"], expectedRoster
    });
    assert.deepEqual(absent, { snapshot: null, players: [] });
    await db.fantasyPlayerPoolSnapshotPlayer.create({ data: { snapshotId: after.id, playerId: "legacy", payload: {} } });
    assert.equal(await get({ playerId: "legacy" }), null);
    await db.fantasyPlayerPoolSnapshot.update({ where: { id: after.id }, data: { status: "NOT_READY" } });
    assert.equal(await get(), null);
  } finally {
    await db.coreLeague.delete({ where: { id: leagueId } });
  }
});
