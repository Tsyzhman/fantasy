/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import type { FonbetFixtureOdds } from "@/providers/fonbet/odds";
import { writeFixtureOdds } from "./fixture-odds-sync";

function fixture(overrides: Partial<FonbetFixtureOdds> = {}): FonbetFixtureOdds {
  return {
    eventId: "66039251",
    sportId: "11935",
    sportName: "Россия. Премьер-Лига. Сезон 26/27",
    homeTeamName: "ЦСКА",
    awayTeamName: "Балтика",
    startsAt: "2026-07-24T17:00:00.000Z",
    home: { teamOver15Probability: 0.43, cleanSheetProbability: 0.41 },
    away: { teamOver15Probability: 0.26, cleanSheetProbability: 0.24 },
    markets: {
      home: { teamTotal05: { over: 1.22, under: 3.85 }, teamTotal15: { over: 2.18, under: 1.65 } },
      away: { teamTotal05: { over: 1.58, under: 2.3 }, teamTotal15: { over: 3.6, under: 1.25 } }
    },
    source: { provider: "FONBET", feed: "PUBLIC_LIST_BASE", fetchedAt: "2026-07-20T15:00:00.000Z", sourceUrl: "https://example.test" },
    ...overrides
  };
}

const isolated = process.env.DATABASE_URL?.includes("127.0.0.1:55439/fantasy_scout_test_");
test("football odds write a whole feed atomically, retaining precision, lock order and latest observation", { skip: !isolated }, async () => {
  const prisma = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  let writes = 0;
  prisma.$on("query", e => { if (e.query.includes("INSERT INTO fixture_odds_snapshots")) writes++; });
  const first = 9100000000000000n + BigInt(randomInt(100000000));
  const ids = Array.from({ length: 128 }, (_, i) => first + BigInt(i));
  const batch = ids.map((id, i) => ({ match: { id }, event: fixture({ eventId: String(i) }) }));
  try {
    await prisma.coreMatch.createMany({ data: ids.map(id => ({ id })) });
    assert.equal(await writeFixtureOdds(prisma, []), 0);
    assert.equal(await writeFixtureOdds(prisma, batch), ids.length);
    assert.equal(writes, 1);
    const read = () => prisma.fixtureOddsSnapshot.findMany({
      where: { provider: "FONBET", matchId: { in: ids } }, orderBy: { matchId: "asc" }
    });
    const inserted = await read();
    assert.equal(inserted.length, ids.length);
    for (const [i, row] of inserted.entries()) {
      const { createdAt, updatedAt, ...rest } = row;
      assert.ok(createdAt && updatedAt);
      assert.deepEqual(rest, {
        id: "fonbet:" + ids[i], matchId: ids[i], provider: "FONBET", providerEventId: String(i), status: "AVAILABLE",
        homeOver15Odds: 2.18, homeUnder15Odds: 1.65, awayOver15Odds: 3.6, awayUnder15Odds: 1.25,
        homeOver15Probability: 0.43, awayOver15Probability: 0.26,
        homeCleanSheetProbability: 0.41, awayCleanSheetProbability: 0.24,
        fetchedAt: new Date(batch[i].event.source.fetchedAt)
      });
    }
    const later = batch.map(({ match, event }) => ({
      match, event: { ...event, source: { ...event.source, fetchedAt: "2026-07-20T16:00:00.123Z" },
        home: { teamOver15Probability: 0, cleanSheetProbability: null } }
    })).reverse();
    await Promise.all([writeFixtureOdds(prisma, later), writeFixtureOdds(prisma, batch)]);
    assert.equal(await writeFixtureOdds(prisma, batch), 0);
    const final = await read();
    assert.deepEqual(final.map(r => r.matchId), ids);
    assert.ok(final.every(r => r.homeCleanSheetProbability === null && r.homeOver15Probability === 0 &&
      r.fetchedAt.toISOString() === later[0].event.source.fetchedAt));
    await assert.rejects(writeFixtureOdds(prisma, [later[0], later[0]]));
    assert.deepEqual(await read(), final);
  } finally {
    await prisma.coreMatch.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  }
});
