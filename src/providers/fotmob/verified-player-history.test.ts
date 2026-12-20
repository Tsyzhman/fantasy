/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import assert from "node:assert/strict";
import test from "node:test";
import { parsePublicPlayerPage } from "./public-player-page";
import { confirmedHistory, historyRows, profileHistory } from "./verified-player-history";

const now = new Date("2026-12-20T08:00:00Z");
const match = { id: 901, teamId: 37, opponentTeamId: 42, isHomeTeam: false, leagueId: 185,
  matchDate: { utcTime: "2026-11-03T19:00:00Z" }, goals: 1, assists: 0, minutesPlayed: 60, playedInMatch: true,
  onBench: false, ratingProps: { rating: 7.2 } };
const player = { id: 55, name: "Test", recentMatches: [match] };

test("public player pages must match the requested ID", () => {
  const page = '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({ props: { pageProps: { data: player } } }) + "</script>";
  assert.deepEqual(parsePublicPlayerPage(page, 55n), player);
  assert.throws(() => parsePublicPlayerPage(page, 54n));
  assert.throws(() => parsePublicPlayerPage("<html/>", 55n));
});

test("profile history uses distinct real games and preserves missing metrics", async () => {
  const bench = { ...match, id: 902, minutesPlayed: 0, playedInMatch: false, onBench: true, goals: 0, ratingProps: { rating: 0 } };
  const games = await confirmedHistory({ ...player, recentMatches: [match, match, bench] }, now,
    async () => { throw Error("No protocol lookup needed"); });
  const payload = { player: "55", checkedAt: now.toISOString(), games };
  const rows = historyRows(55n, payload, now);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].goals, 1);
  assert.equal(rows[0].minutes, 60);
  assert.equal(rows[0].started, null);
  assert.equal(rows[0].xg, null);
  assert.equal(rows[1].started, false);
  assert.equal(rows[1].rating, null);
  assert.equal(rows[1].minutes, 0);
  assert.equal(historyRows(56n, payload, now).length, 0);
  assert.equal(historyRows(55n, payload, new Date("2031-01-01")).length, 0);
});

test("reject conflicting duplicates, incomplete appearances, friendlies and unplayed fixtures", async () => {
  for (const change of [{ minutesPlayed: null }, { playedInMatch: false }, { opponentTeamId: 37 }, { cancelled: true },
    { finished: false }, { leagueId: 114 }, { matchDate: { utcTime: "2027-01-02" } }]) {
    assert.equal(profileHistory({ ...player, recentMatches: [{ ...match, ...change }] }, now).length, 0);
  }
  assert.throws(() => profileHistory({ ...player, recentMatches: [match, { ...match, minutesPlayed: 80 }] }, now));
  const shot = { playerId: 55, matchId: 901, teamId: 37, matchDate: match.matchDate.utcTime };
  assert.deepEqual(await confirmedHistory({ ...player, recentMatches: [], firstSeasonStats: { shotmap: [shot] } }, now,
    async () => ({ id: 901, status: "SCHEDULED" })), []);
});

test("retain only ten latest games", () => {
  const games = profileHistory({ ...player, recentMatches: Array.from({ length: 42 }, (_, i) =>
    ({ ...match, id: i + 1, matchDate: { utcTime: new Date(+now - (i+1) * 86400000).toISOString() } })) }, now);
  assert.equal(games.length, 10);
  assert.equal(games[9].id, 10);
});
