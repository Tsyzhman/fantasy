/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#schema */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { appendRevision, appendRevisions } from "@/khl/repositories/revisions";
import type { HockeyMarket } from "@/providers/fonbet/hockey-markets";
import { storeHockeyOdds } from "./odds-storage";

const skip = !(process.env.KHL_TEST_DATABASE === "true" && process.env.DATABASE_URL?.includes("127.0.0.1:55439/khl_test"));
const db = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
let queries = 0;
db.$on("query", () => { queries++; });
after(() => db.$disconnect());

test("a concurrent reversed batch preserves order, UTC, replay receipts and atomic errors", { skip }, async () => {
  const prefix = randomUUID();
  const a = { streamId: prefix + ":A", value: { x: 1 } };
  const b = { streamId: prefix + ":B", value: { x: 2 } };
  const c = { streamId: prefix + ":C", value: { x: 3 } };
  const observedAt = new Date("2026-03-08T01:59:59.987Z");
  const next = new Date(+observedAt + 1);
  const write = (rows: typeof a[], key: string, time = observedAt) => db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL TIME ZONE 'Europe/Moscow'`;
    return appendRevisions(tx, { transitionKey: key, observedAt: time }, rows);
  });
  const first = await Promise.all([write([a, b], "v1"), write([b, a], "v1")]);
  assert.equal(first.flat().filter(x => x.changed).length, 2);
  assert.equal(first.flat().filter(x => x.replayed).length, 2);
  assert.equal((await db.khlRevisionStream.findUniqueOrThrow({ where: { id: a.streamId } })).lastSeenAt.toISOString(), observedAt.toISOString());
  const changed = { ...a, value: { x: 99 } };
  assert.deepEqual(await write([b, changed], "v2", next), [
    { changed: false, replayed: false, sequence: 1 },
    { changed: true, replayed: false, sequence: 2 }
  ]);
  assert.deepEqual(await db.$transaction(tx => appendRevision(tx, { ...a, transitionKey: "v1", observedAt })),
    { changed: false, replayed: true, sequence: 1 });
  await assert.rejects(write([c, a], "v2", next), /IDEMPOTENCY_CONFLICT/);
  await assert.rejects(write([c, b], "v3"), /STALE_OBSERVATION/);
  await assert.rejects(write([a, a], "v3", next), /DUPLICATE_REVISION_STREAM/);
  assert.equal(await db.khlRevisionStream.count({ where: { id: c.streamId } }), 0);
  const where = { streamId: { startsWith: prefix } };
  assert.equal(await db.khlObservationReceipt.count({ where }), 4);
  assert.equal(await db.khlObservationRevision.count({ where }), 3);
});

/** @spec spec://modules/khl/INFRA-003-khl-fonbet-odds#snapshots */
test("three markets use a bounded transaction and retain unchanged, withdrawn and stale semantics", { skip }, async () => {
  const key = randomUUID();
  const competition = await db.khlCompetition.create({ data: { code: key } });
  const season = await db.khlSeason.create({ data: { competitionId: competition.id, seasonKey: key, label: "Test" } });
  const home = await db.khlTeam.create({ data: { name: "Home" } });
  const away = await db.khlTeam.create({ data: { name: "Away" } });
  const match = await db.khlMatch.create({ data: {
    seasonId: season.id, homeId: home.id, awayId: away.id, startsAt: new Date(), status: "SCHEDULED"
  } });
  const event = await db.khlOddsEventMap.create({ data: {
    provider: "test", externalId: key, matchId: match.id, dictionaryVersion: "test", verifiedAt: new Date()
  } });
  const trio: HockeyMarket[] = ["HOME", "DRAW", "AWAY"].map((selection, i) => ({
    type: "1X2", selection, scope: "REGULATION_60", period: 0, line: null, status: "AVAILABLE", odds: 2 + i
  }));
  const time = Date.now();
  const store = (n: number, markets = trio, complete = true, success = true) => storeHockeyOdds(db, {
    eventId: event.id, dictionaryVersion: "test", markets, complete, success, batchId: String(n), observedAt: new Date(time + n)
  });
  assert.equal((await store(0)).changed, 3);
  queries = 0;
  assert.equal((await store(1)).changed, 0);
  assert.ok(queries <= 11, `Unexpected SQL count for unchanged triplet: ${queries}`);
  assert.equal((await store(2, trio.slice(1), false)).changed, 0);
  assert.equal((await store(3, trio.slice(1))).changed, 1);
  assert.equal((await store(2)).stale, true);
  assert.equal((await store(4, [], true, false)).stale, true);
  assert.equal((await store(5)).changed, 1);
  const rows = await db.khlOddsSnapshot.findMany({ where: { eventId: event.id }, orderBy: { revision: "asc" } });
  assert.deepEqual(rows.map(row => row.status), ["AVAILABLE", "AVAILABLE", "AVAILABLE", "WITHDRAWN", "AVAILABLE"]);
  assert.ok(Array.isArray(rows[4].probabilities));
  assert.equal(rows[3].probabilities, null);
});
