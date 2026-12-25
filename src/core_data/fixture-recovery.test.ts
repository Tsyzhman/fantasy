/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";

import { FotMobAccessError, type FotMobClient } from "@/providers/fotmob/client";
import { syncMissingFotMobPlayerSeasonArchives } from "@/providers/fotmob/sync-player-season-archives";
import { disputedKickoff, protocolCounts, verifyKnownFixture, verifyReplacement, type KnownFixture } from "./fixture-recovery";
import { buildIncrementalScopes } from "./ingestion-jobs";
import { parse_payload, parse_shots } from "./parsers";
import { persist_match_payload, supersededLiveShots } from "./ingestion";

const utcTime = new Date("2026-12-12T19:00Z");
const row: KnownFixture = {
  id: 12n, leagueId: 57n, homeTeamId: 101n, awayTeamId: 102n, season: "2026/2027", round: "16",
  finished: false, homeScore: null, awayScore: null, updatedAt: utcTime, utcTime, rawPayload: null
};
const page = {
  general: { matchId: "12", parentLeagueId: 57, leagueId: 937276, homeTeam: { id: 101 }, awayTeam: { id: 102 } },
  header: { teams: [{ id: 101, score: 0 }, { id: 102, score: 0 }],
    status: { started: false, finished: false, utcTime: "2027-02-06T19:00:00.000Z", matchDateTbd: true } }
};

test("verified team sheets remain separate from player statistics and suppress ambiguous IDs", () => {
  const team = (id: number) => ({
    id, starters: Array.from({ length: 11 }, (_, i) => ({ id: id * 100 + i })), subs: [{ id: 0, optaId: "789" }]
  });
  const sheet = { lineupType: "standard", matchId: 12, homeTeam: team(101), awayTeam: team(102) };
  const inspect = (lineup: typeof sheet) => protocolCounts({ ...page, header: { ...page.header, status: { finished: true } }, content: { lineup } });
  const actual = inspect(sheet);
  assert.equal(actual.players, 0);
  assert.deepEqual(actual.lineup_without_stats?.[0].substitutes, [null]);
  assert.equal(actual.lineup_without_stats?.[1].starters[2], 10202);
  assert.equal(inspect({ ...sheet, lineupType: "simple" }).lineup_without_stats?.[0].starters.length, 11);
  assert.equal(protocolCounts({ ...page, content: { lineup: sheet } }).lineup_without_stats, null);
  assert.equal(inspect({ ...sheet, lineupType: "predicted" }).lineup_without_stats, null);
  assert.equal(inspect({ ...sheet, matchId: 88 }).lineup_without_stats, null);
  assert.equal(inspect({ ...sheet, awayTeam: team(101) }).lineup_without_stats, null);
  const parseTeam = (teamId: number) => parse_payload({ ...page,
    header: { ...page.header, status: { started: true, finished: true } },
    content: { lineup: sheet, playerStats: { "10100": { id: 10100, name: "Player", teamId, minutes: 81 } } }
  }).playerStats[0];
  assert.equal(parseTeam(0).teamId, 101n);
  assert.equal(parseTeam(0).opponentTeamId, 102n);
  assert.equal(parseTeam(5906).teamId, 5906n);
  sheet.awayTeam.starters[0].id = sheet.homeTeam.starters[0].id;
  assert.equal(inspect(sheet).lineup_without_stats, null);
  assert.equal(parseTeam(0).teamId, null);
});

test("linked calendars trigger a recheck for a different date even if the hour is unknown", () => {
  const fixture = { homeTeamId: 101n, awayTeamId: 102n, match: row, kickoffAt: new Date("2027-01-03T19:00Z") };
  assert.equal(disputedKickoff(fixture), true);
  assert.equal(disputedKickoff({ ...fixture, kickoffAt: utcTime }), false);
  assert.equal(disputedKickoff({ ...fixture, homeTeamId: 303n }), false);
  assert.equal(disputedKickoff({ ...fixture, kickoffAt: new Date("2027-01-03T00:00Z") }), true);
  assert.equal(disputedKickoff({ ...fixture, kickoffAt: new Date("2026-12-12T00:00Z") }), false);
  assert.equal(disputedKickoff({ ...fixture, kickoffAt: new Date("2026-12-12T19:30Z") }), true);
  assert.equal(disputedKickoff({ ...fixture, kickoffAt: new Date(NaN) }), false);
});

test("a future reschedule keeps the round, drops placeholder scores and records provisional time", () => {
  const match = verifyKnownFixture(row, page);
  assert.equal(match.utcTime.toISOString(), page.header.status.utcTime);
  assert.equal(match.round, "16");
  assert.equal(match.provisional, true);
  assert.equal(match.homeScore, null);
  assert.equal(match.status, "SCHEDULED");
  const status = { ...page.header.status, cancelled: true, reason: { long: "Postponed" } };
  const postponed = verifyKnownFixture(row, { ...page, header: { ...page.header, status } });
  assert.equal(postponed.status, "POSTPONED");
  assert.equal(postponed.cancelled, true);
});

test("reject wrong ID, orientation, competition, season, kickoff and final regression", () => {
  for (const change of [{ id: 13n }, { homeTeamId: 102n, awayTeamId: 101n }, { leagueId: 937276n },
    { finished: true }, { utcTime: null }]) assert.throws(() => verifyKnownFixture({ ...row, ...change }, page));
  assert.throws(() => verifyKnownFixture(row, { ...page, general: { ...page.general, season: "2024/2025" } }));
});

test("standalone EFL qualification uses its canonical tournament only for a consistent league identity", () => {
  const match = { ...row, leagueId: 133n };
  const general = { ...page.general, leagueId: 12889, parentLeagueId: 12889,
    leagueName: "EFL Cup Qualification", countryCode: "ENG" };
  assert.equal(verifyKnownFixture(match, { ...page, general }).status, "SCHEDULED");
  for (const mismatch of [{ countryCode: "IRL" }, { countryCode: null }, { parentLeagueId: 87 },
    { leagueName: "EFL Cup Women Qualification" }, { leagueName: "FA Cup" }]) {
    assert.throws(() => verifyKnownFixture(match, { ...page, general: { ...general, ...mismatch } }), /competition/);
  }
});

test("final protocols match by UTC date even after a delayed kickoff, never across dates", () => {
  const final = { ...row, finished: true, homeScore: 4, awayScore: 0,
    utcTime: new Date("2026-12-10T20:00:00Z"),
    rawPayload: { source: "sports-ru-match", payloadHash: "evidence" } };
  const delayed = (utcTime: string) => ({ ...page,
    general: { ...page.general, matchTimeUTCDate: utcTime },
    header: { teams: [{ id: 101, score: 4 }, { id: 102, score: 0 }],
      status: { started: true, finished: true, utcTime } } });
  const actual = delayed("2026-12-10T20:15:00Z");
  assert.equal(verifyKnownFixture(final, actual).utcTime.toISOString(), "2026-12-10T20:15:00.000Z");
  assert.equal(verifyKnownFixture(final, delayed("2026-12-11T00:15:00+04:00")).finished, true);
  assert.throws(() => verifyKnownFixture(final, delayed("2026-12-11T00:00:00Z")), /calendar date/);
  assert.throws(() => verifyKnownFixture(final, delayed("2026-12-09T23:59:59Z")), /calendar date/);
  assert.throws(() => verifyKnownFixture({ ...final, homeScore: 3 }, actual), /score/);
  assert.throws(() => verifyKnownFixture({ ...final, finished: false }, actual), /status/);
  assert.throws(() => verifyKnownFixture({ ...final, homeTeamId: 102n, awayTeamId: 101n }, actual), /teams/);
});

test("match imports reject a third club in player statistics before any write", async () => {
  const payload = { ...page, content: { playerStats: {
    "4901": { id: 4901, name: "Away player", teamId: 5906, minutes: 90 }
  } } };
  assert.equal(parse_payload(payload).playerStats[0].teamId, 5906n);
  for (const expectedFixture of [undefined, row]) {
    await assert.rejects(persist_match_payload({} as PrismaClient, payload, { expectedFixture }),
      /contains statistics for unrelated team 5906/);
  }
});

test("a finished but shallow page cannot displace Sports.ru", () => {
  const final = { ...row, finished: true, homeScore: 0, awayScore: 0,
    rawPayload: { source: "sports-ru-match", payloadHash: "evidence" } };
  const finishedPage = { ...page, header: { ...page.header,
    status: { ...page.header.status, started: true, finished: true, utcTime: utcTime.toISOString() } } };
  assert.throws(() => verifyKnownFixture({ ...final, homeScore: 1 }, finishedPage), /conflicts/);
  const match = verifyKnownFixture(final, finishedPage);
  const parsed = parse_payload(finishedPage);
  Object.assign(parsed.match, match, { leagueId: row.leagueId, season: row.season });
  assert.throws(() => verifyReplacement(final, parsed), /Incomplete FotMob/);
});

test("historical gaps protect the final score, kickoff and player statistics", () => {
  const final: KnownFixture = { ...row, historicalGap: true, finished: true, homeScore: 0, awayScore: 0 };
  const actual = { ...page, header: { ...page.header,
    status: { started: true, finished: true, utcTime: utcTime.toISOString() } } };
  const match = verifyKnownFixture(final, actual);
  assert.throws(() => verifyKnownFixture({ ...final, homeScore: 1 }, actual), /Historical result/);
  assert.throws(() => verifyKnownFixture({ ...final, utcTime: new Date(+utcTime + 1) }, actual), /kickoff/);
  const parsed = parse_payload(actual);
  Object.assign(parsed.match, match, { leagueId: row.leagueId, season: row.season });
  assert.throws(() => verifyReplacement(final, parsed), /Incomplete FotMob/);
});

test("negative shot IDs preserve separate shots without inventing a shared player or club", () => {
  const fake = { playerId: -1, teamId: -1, min: 35, x: 98, y: 33, eventType: "Miss" };
  const shots = [{ ...fake, id: 12, playerName: "A" }, { ...fake, id: 13, playerName: "B" }];
  const parsed = parse_payload({ ...page, content: { shotmap: { shots } } });
  assert.equal(parsed.shots.length, 2);
  assert.notEqual(parsed.shots[0].sourceFingerprint, parsed.shots[1].sourceFingerprint);
  assert.ok(parsed.shots.every(s => s.teamId === null && s.playerId === null));
  assert.ok(parsed.players.every(p => p.rawRef !== "-1"));
});

test("final shots replace only an earlier observation of the same provider event", () => {
  const shot = { id: 2949687655, playerId: 123, teamId: 101, min: 2, x: 94.38, y: 28.03, eventType: "Miss" };
  const corrected = { ...shot, playerId: 456, x: 91.4, y: 31.1 };
  const data = (shots: unknown[]) => ({ ...page, content: { shotmap: { shots } } });
  const live = data([shot, { ...shot, id: 25 }]);
  const result = (p: unknown) => supersededLiveShots(12n, live, p, parse_shots(p), parse_shots(live));
  assert.deepEqual(result(data([corrected])), [parse_shots(live)[0].sourceFingerprint]);
  assert.deepEqual(result(data([shot])), []);
  assert.deepEqual(result(data([{ ...corrected, id: 2 }])), []);
  assert.deepEqual(result(data([corrected, corrected])), []);
  assert.deepEqual(result(data([])), []);
  assert.deepEqual(result({ ...data([corrected]), general: { matchId: 20 } }), []);
  const single = data([shot]);
  const final = data([corrected]);
  const persisted = { ...parse_shots(single)[0], x: 94.38000000000001, sourceFingerprint: "original" };
  const reconcile = (rows: ReturnType<typeof parse_shots>) => supersededLiveShots(12n, single, final, parse_shots(final), rows);
  assert.deepEqual(reconcile([persisted]), ["original"]);
  assert.deepEqual(reconcile([persisted, { ...persisted, sourceFingerprint: "also" }]), []);
  assert.deepEqual(reconcile([{ ...persisted, x: 94.39 }]), []);
  assert.deepEqual(reconcile([{ ...persisted, playerId: 987n }]), []);
  assert.deepEqual(reconcile(parse_shots(final)), []);
});

test("multiple tournament windows resolving to the same season run once", async () => {
  const db = { leagueSeason: { findMany: async () => [{ leagueId: 132n, season: "2030/2031" }] },
    coreLeague: { findMany: async () => [] } } as unknown as PrismaClient;
  const client = { getLeague: async () => ({ id: "132", season: "2030/2031" }) } as unknown as FotMobClient;
  const scopes = await buildIncrementalScopes(db, client, [132]);
  // Summer intentionally excludes cups during the national-only window.
  const today = new Date();
  const monthDay = (today.getUTCMonth() + 1) * 100 + today.getUTCDate();
  assert.equal(scopes.length, monthDay >= 605 && monthDay <= 901 ? 0 : 1);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
test("archive denial defers the rest without clearing a successful state", async () => {
  const writes: {update: Record<string, unknown>}[] = [];
  const db = {
    teamPlayerSeason: { findMany: async () => [1n, 2n, 3n].map(playerId => ({ playerId, player: {rawRef: String(playerId)} })) },
    matchPlayerStat: { groupBy: async (query: { where: { minutes: unknown } }) => {
      assert.deepEqual(query.where.minutes, { gt: 0 });
      return [{ playerId: 3n, _sum: { minutes: 900 } }];
    } },
    playerArchiveFetchState: { findMany: async () => [{playerId: 1n, lastSuccessAt: new Date(0)}],
      upsert: async (data: typeof writes[number]) => { writes.push(data); } }
  } as unknown as PrismaClient;
  const client = { getPlayerSeasonAggregates: async () => { throw new FotMobAccessError("/data/playerData", 403); } } as unknown as FotMobClient;
  const result = await syncMissingFotMobPlayerSeasonArchives(db, { leagueId: 47n, season: "2026/2027", batchSize: 2, client });
  assert.equal(result.failed, 1);
  assert.equal(result.fetched, 0);
  assert.equal(result.deferred, 1);
  assert.equal(result.skipped, 1);
  assert.equal(writes.length, 1);
  assert.equal("lastSuccessAt" in writes[0].update, false);
});
