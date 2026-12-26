/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#protocols */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { PrismaClient } from "@prisma/client";
import type { KhlProtocolRow } from "@/providers/khl-mobile/protocol";
import { archiveCalendarManifest, archiveMatchCursor, archiveSchedule, refreshOfficialArchive } from "./archive-protocol-sync";

const enabled = process.env.KHL_TEST_DATABASE === "true" && Boolean(process.env.DATABASE_URL?.match(/127\.0\.0\.1:(55439|45439)\/khl_test/));

async function archiveContest(t: TestContext) {
  const db = new PrismaClient();
  const provider = "KHL_PROTOCOL_ARCHIVE", id = randomUUID();
  const competition = await db.khlCompetition.create({ data: { code: id } });
  const season = await db.khlSeason.create({ data: { competitionId: competition.id, seasonKey: "2026/2027", label: id } });
  await db.khlContest.create({ data: { id, seasonId: season.id, providerContestId: id, name: id } });
  t.after(async () => {
    await db.khlRawPayload.deleteMany({ where: { provider, scope: { startsWith: id } } });
    await db.khlProviderCheckpoint.deleteMany({ where: { provider, scope: { startsWith: id } } });
    await db.khlFantasyPlayer.deleteMany({ where: { contestId: id } });
    await db.khlContest.delete({ where: { id } });
    await db.khlSeason.delete({ where: { id: season.id } });
    await db.khlCompetition.delete({ where: { id: competition.id } });
    await db.$disconnect();
  });
  return { db, provider, id };
}

test("archive replays 748 persisted matches without raw HTML or network on a new roster", { skip: !enabled }, async t => {
  const { db, provider, id } = await archiveContest(t);
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("UNEXPECTED_NETWORK"); });
  const ids = Array.from({ length: 748 }, (_, i) => String(i + 1000));
  const matches = ids.map(officialMatchId => ({ officialMatchId, startsAt: "2026-02-01T10:00:00Z" }));
  const verifiedAt = new Date(Date.now() - 86400000).toISOString();
  const completedAt = new Date(verifiedAt);
  const scope = id, key = { provider, scope, jobType: "2025/2026" };
  await db.khlProviderCheckpoint.createMany({ data: [
    { ...key, cursor: { hash: "old", matches: ids.length, parser: "khl-protocol-v2", verifiedAt }, completedAt },
    { provider, scope, jobType: "CALENDAR:1369", completedAt, cursor: {
      ...archiveCalendarManifest(ids, 0), ...archiveSchedule(matches, "370", "1369")
    } },
    ...ids.map((match, i) => ({
      provider, scope: id + ":2025/2026:" + match, jobType: "PARSED:khl-protocol-v2:1369",
      completedAt: new Date(Date.now() - (76 - Math.floor(i / 10)) * 86400000),
      cursor: archiveMatchCursor(match, [{
        officialPlayerId: String(80000 + (i % 11)), participationStatus: "DNP", name: "Test", position: "F"
      } as KhlProtocolRow])
    }))
  ] });
  // An expired network budget makes any attempted protocol fetch leave remaining > 0.
  const replay = () => refreshOfficialArchive(db, id, { deadline: Date.now() - 1 });
  assert.equal((await replay()).remaining, 0);
  assert.equal("cached" in (await replay()), true);
  await db.khlFantasyPlayer.create({ data: { contestId: id, providerPlayerId: "123", name: "Added", clubId: "x", clubName: "X", position: "F", observedAt: new Date() } });
  const result = await replay();
  assert.ok("matches" in result && result.matches === 748 && result.unmapped === 11);
  const state = await db.khlProviderCheckpoint.findUniqueOrThrow({ where: { provider_scope_jobType: key } });
  assert.equal((state.cursor as { verifiedAt: string }).verifiedAt, verifiedAt);
  assert.equal(network.mock.callCount(), 0);
});

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
test("concurrent archive restarts share the last attempt left after 107 legacy checkpoints", { skip: !enabled }, async t => {
  const { db, provider, id } = await archiveContest(t);
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("UNEXPECTED_NETWORK"); });
  const ids = Array.from({ length: 109 }, (_, i) => String(i + 1000));
  const matches = ids.map(officialMatchId => ({ officialMatchId, startsAt: "2026-02-01T10:00:00Z" }));
  const scope = (match: string) => id + ":2025/2026:" + match;
  const completedAt = new Date();
  await db.khlProviderCheckpoint.createMany({ data: [
    { provider, scope: id, jobType: "CALENDAR:1369", completedAt, cursor: {
      ...archiveCalendarManifest(ids, 0), ...archiveSchedule(matches, "370", "1369")
    } },
    ...ids.slice(0, 107).map(match => ({
      provider, scope: scope(match), jobType: "PARSED:khl-protocol-v2:1369", completedAt, cursor: {}
    }))
  ] });
  await db.khlRawPayload.createMany({ data: ids.slice(107).map(match => ({
    provider, scope: scope(match), contentHash: "fixture", parserVersion: "khl-protocol-v2",
    compressed: gzipSync("{}"), expiresAt: new Date(Date.now() + 60_000)
  })) });
  const runs = await Promise.all([refreshOfficialArchive(db, id), refreshOfficialArchive(db, id)]);
  assert.equal(runs.every(result => result.remaining === 2), true);
  assert.equal(runs.reduce((n, result) => n + (result.attempts ?? 0), 0), 1);
  const budget = await db.khlProviderCheckpoint.findUniqueOrThrow({ where: { provider_scope_jobType: { provider, scope: id, jobType: "ATTEMPTS:2025/2026" } } });
  assert.deepEqual(budget.cursor, { attempts: 108 });
  assert.equal(await db.khlProviderCheckpoint.count({ where: { provider, jobType: "INVALID:khl-protocol-v2:1369", scope: { startsWith: id } } }), 1);
  assert.equal(network.mock.callCount(), 0);
});
