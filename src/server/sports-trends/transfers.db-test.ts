/** @spec spec://modules/machete/FEAT-006-sports-popularity#data */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { persistTransferSections, type TransferTrendEntry } from "./transfers";

const skip = !(process.env.CI === "true" && process.env.DATABASE_URL?.includes("127.0.0.1:55439/fantasy_scout_test_ci"));

test("parallel trend capture attaches entries only to new sections and repairs an incomplete hour", { skip }, async () => {
  const db = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  const commands: string[] = [];
  db.$on("query", e => commands.push(e.query.split(" ", 1)[0]));
  const contestId = randomUUID();
  const scope = { contestId, season: "test", observedAt: new Date(), providerRoundId: "2", roundOrdinal: 2 };
  const entry = (id: string, value: number): TransferTrendEntry => ({
    rank: 1, providerPlayerId: id, name: "Player " + id, team: null, price: null, value, valueText: String(value)
  });
  const trends = {
    official: [entry("official", 42)], gainers: [entry("gain", 2)], losers: [entry("drop", -3)],
    tourId: "2", tourLabel: null, chartedPlayers: 123
  };
  try {
    assert.deepEqual(await persistTransferSections(db, scope, { ...trends, gainers: [], losers: [] }), { snapshots: 1, entries: 1 });
    const results = await Promise.all([persistTransferSections(db, scope, trends), persistTransferSections(db, scope, trends)]);
    assert.deepEqual(results.map(r => r.snapshots).sort(), [0, 2]);
    assert.deepEqual(results.map(r => r.entries).sort(), [0, 2]);
    const sections = await db.sportsTrendSnapshot.findMany({
      where: { contestId }, include: { entries: true }, orderBy: { sectionKey: "asc" }
    });
    assert.deepEqual(sections.map(s => [s.sectionKey, s.category, s.sourceEntryCount, s.entries.map(e => e.providerPlayerId)]), [
      ["TRANSFERS_DROP", "SELLS", 1, ["drop"]],
      ["TRANSFERS_GAIN", "BUYS", 1, ["gain"]],
      ["TRANSFERS_OFFICIAL", "BUYS", 1, ["official"]]
    ]);
    commands.length = 0;
    const later = { ...scope, observedAt: new Date(+scope.observedAt + 3600000) };
    assert.deepEqual(await persistTransferSections(db, later, trends), { snapshots: 3, entries: 3 });
    assert.equal(commands.filter(cmd => cmd === "INSERT").length, 2);
    assert.equal(commands.filter(cmd => cmd === "COMMIT").length, 1);
  } finally {
    await db.sportsTrendSnapshot.deleteMany({ where: { contestId } });
    await db.$disconnect();
  }
});
