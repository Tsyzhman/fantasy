/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#schema
 * @spec spec://modules/khl/FEAT-013-khl-projections-and-optimizer#rolling-beta */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { summarizeHockeyHistory } from "./history-projection";
import { importHistoricalSeason, exportHistoricalBundle, importHistoricalBundle } from "@/server/khl/historical-season";
import { hydratePlayers } from "@/server/khl/read-model";
import { publishRollingForecast } from "@/server/khl/rolling-forecast";
import { importProtocolArchive, type ProtocolArchiveBundle } from "@/server/khl/protocol-archive-import";
const db = new PrismaClient();
const enabled = process.env.KHL_TEST_DATABASE === "true" && Boolean(process.env.DATABASE_URL?.match(/127\.0\.0\.1:(55439|45439)\/khl_test/));
after(() => db.$disconnect());
test("historical import is deduplicated, bounded, as-of safe and supplies a forecast before current games", { skip: !enabled }, async () => {
  const key = randomUUID(), now = new Date("2026-09-13T12:00:00Z");
  const competition = await db.khlCompetition.create({ data: { code: key } });
  const season = await db.khlSeason.create({ data: { competitionId: competition.id, seasonKey: "2026/2027", label: key } });
  const contest = await db.khlContest.create({ data: { seasonId: season.id, providerContestId: "107", name: key, calendarComplete: true, calendarFrom: now, calendarTo: new Date("2026-10-01T00:00:00Z") } });
  const player = await db.khlPlayer.create({ data: { name: key } });
  const fantasy = await db.khlFantasyPlayer.create({ data: { contestId: contest.id, playerId: player.id, providerPlayerId: "2167467", name: key, clubId: "test", clubName: key, position: "F", observedAt: now } });
  const home = await db.khlTeam.create({ data: { name: key + "home" } }), away = await db.khlTeam.create({ data: { name: key + "away" } });
  await db.khlRosterMembership.create({ data: { playerId: player.id, seasonId: season.id, teamId: home.id, startsAt: now, source: "test", observedAt: now } });
  const match = await db.khlMatch.create({ data: { seasonId: season.id, homeId: home.id, awayId: away.id, startsAt: new Date("2026-09-14T12:00:00Z"), status: "SCHEDULED" } });
  const aggregates = summarizeHockeyHistory(Array.from({ length: 68 }, () => ({ participationStatus: "PLAYED", toiSeconds: 1200, points: 10, goals: 1, assists: 0, plusMinus: 0, pimMinutes: 2 })), "2025/2026", "https://www.sports.ru/fantasy/hockey/player/info/107/2167467.html?s=1317639");
  const input = { playerId: player.id, providerSeasonId: "1317639", aggregates, observedAt: now };
  try {
    await importHistoricalSeason(db, { ...input, observedAt: new Date(now.getTime() + 1000) });
    assert.equal((await hydratePlayers(db, [fantasy], { now }))[0].previousSeasonStats, undefined);
    await assert.rejects(publishRollingForecast(db, contest.id, now), /HISTORY_NOT_READY/);
    await db.khlHistoricalSeason.deleteMany({ where: { playerId: player.id } });
    const results = await Promise.all([importHistoricalSeason(db, input), importHistoricalSeason(db, input)]);
    assert.equal(results.filter(Boolean).length, 1);
    const revision = (await db.khlContest.findUniqueOrThrow({ where: { id: contest.id } })).revision;
    assert.equal(await importHistoricalSeason(db, input), false);
    assert.equal((await db.khlContest.findUniqueOrThrow({ where: { id: contest.id } })).revision, revision);

    // The contest row can be held by the current-history importer for over the
    // Prisma default of five seconds. The archive import must wait, not fail.
    let releaseLock!: () => void;
    let reportLocked!: () => void;
    const locked = new Promise<void>(resolve => { reportLocked = resolve; });
    const release = new Promise<void>(resolve => { releaseLock = resolve; });
    const holder = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM khl_contests WHERE id = ${contest.id} FOR UPDATE`;
      reportLocked();
      await release;
    }, { timeout: 20000 });
    await locked;
    const waiting = importHistoricalSeason(db, input).then(value => ({ value, error: null }), error => ({ value: null, error }));
    try { await new Promise(resolve => setTimeout(resolve, 6000)); }
    finally { releaseLock(); await holder; }
    const waited = await waiting;
    assert.equal(waited.error, null);
    assert.equal(waited.value, false);

    const forecast = await publishRollingForecast(db, contest.id, now);
    assert.equal((await publishRollingForecast(db, contest.id, now)).id, forecast.id);
    const dto = (await hydratePlayers(db, [fantasy], { now }))[0];
    assert.equal(dto.previousSeasonStats?.games, 68); assert.equal(dto.seasonStats, undefined);
    assert.equal(dto.ep.value, 10); assert.equal(dto.officialFp.value, null);
    assert.equal(dto.forecastExplanation?.previousGames, 68); assert.equal(dto.forecastExplanation?.currentGames, 0);
    const bundle = await exportHistoricalBundle(db, contest.id);
    assert.equal(bundle.entries.length, 1);
    assert.equal((await importHistoricalBundle(db, contest.id, bundle)).changed, 0);
    const wrongIdentity = structuredClone(bundle); wrongIdentity.entries[0].providerTagId = "foreign";
    await assert.rejects(importHistoricalBundle(db, contest.id, wrongIdentity), /IDENTITY_INVALID/);
    await assert.rejects(importHistoricalBundle(db, contest.id, { ...bundle, entries: [...bundle.entries, ...bundle.entries] }), /BUNDLE_INVALID/);
    assert.equal(await db.khlPlayerMatchStat.count({ where: { playerId: player.id } }), 0);
    const broken = structuredClone(aggregates); broken.totals.goals.knownGames = 999;
    await assert.rejects(importHistoricalSeason(db, { ...input, aggregates: broken }), /AGGREGATES_INVALID/);
    const externalId=String(Date.now()).slice(-11);
    await db.khlExternalEntityMap.create({data:{provider:"KHL",entityType:"player",providerScope:"global",externalId,playerId:player.id,evidence:"Isolated contract test",verifiedAt:now}});
    const protocolStats={games:68,totals:structuredClone(aggregates.totals),asOf:now.toISOString(),officialPlayerId:externalId,officialSeasonId:"1369",source:`https://www.khl.ru/players/${externalId}/`,matchIds:Array.from({length:68},(_,i)=>String(897000+i)),pairedGoals:68,pairedShots:340,pairedGames:68};
    protocolStats.totals.shotsOnGoal={value:340,knownGames:68};protocolStats.totals.ppToiSeconds={value:6800,knownGames:68};protocolStats.totals.attackZoneSeconds={value:3400,knownGames:68};
    const officialBundle:ProtocolArchiveBundle={version:1,seasonKey:"2025/2026",officialSeasonId:"1369",observedAt:now.toISOString(),matches:protocolStats.matchIds.map(id=>({id,startsAt:"2026-02-01T12:00:00Z"})),entries:[protocolStats]};
    assert.equal((await importProtocolArchive(db,contest.id,officialBundle)).changed,1);
    assert.equal((await importProtocolArchive(db,contest.id,officialBundle)).changed,0);
    assert.equal(await importHistoricalSeason(db,input),false);
    const preserved=(await hydratePlayers(db,[fantasy],{now}))[0].previousSeasonStats!;
    assert.equal(preserved.protocolStats?.totals.shotsOnGoal.value,340);assert.deepEqual(preserved.officialFp,aggregates.officialFp);
    const reduced=structuredClone(officialBundle);reduced.entries[0].matchIds[0]="1";reduced.matches[0].id="1";
    await assert.rejects(importProtocolArchive(db,contest.id,reduced),/COVERAGE_REGRESSION/);
    const wrong=structuredClone(officialBundle);wrong.entries[0].officialPlayerId="2";wrong.entries[0].source="https://www.khl.ru/players/2/";
    assert.equal((await importProtocolArchive(db,contest.id,wrong)).changed,0);
    await assert.rejects(importProtocolArchive(db,contest.id,{...officialBundle,seasonKey:"2024/2025"}),/BUNDLE_INVALID/);
    for (const seasonKey of ["2024/2025", "2023/2024"]) await importHistoricalSeason(db, { ...input, aggregates: { ...aggregates, seasonKey } });
    assert.equal(await db.khlHistoricalSeason.count({ where: { playerId: player.id } }), 2);
  } finally {
    await db.khlPlayerMatchForecast.deleteMany({ where: { playerId: player.id } });
    await db.khlForecastRevision.deleteMany({ where: { contestId: contest.id } });
    await db.khlHistoricalSeason.deleteMany({ where: { playerId: player.id } });
    await db.khlExternalEntityMap.deleteMany({where:{playerId:player.id}});
    await db.khlRosterMembership.deleteMany({ where: { playerId: player.id } });
    await db.khlFantasyPlayer.delete({ where: { id: fantasy.id } });
    await db.khlMatch.delete({ where: { id: match.id } });
    await db.khlTeam.deleteMany({ where: { id: { in: [home.id, away.id] } } });
    await db.khlPlayer.delete({ where: { id: player.id } });
    await db.khlContest.delete({ where: { id: contest.id } });
    await db.khlSeason.delete({ where: { id: season.id } });
    await db.khlCompetition.delete({ where: { id: competition.id } });
  }
});
