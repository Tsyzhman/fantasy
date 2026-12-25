/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import assert from "node:assert/strict";
import test from "node:test";
import {
  calendarByteLimit, fetchSportsCalendar, parseSportsCalendar, sportsCalendarSlugs, sportsCalendarUrl
} from "@/lib/providers/sports-ru-calendar";
import { enabledLeagueIngestionConfigs } from "./league-season-policy";
import { calendarChanges, collectSportsPage, reviewSportsGames } from "./public-sports-calendar";

const season = "2026/2027", slug = "efl-championship";
const now = new Date("2026-12-25T18:00:00Z");
const base = sportsCalendarUrl(slug);
const selected = '<a href="' + base + '?s=23" selected="selected">' + season + '</a>';
const month = base + "?s=23&m=1";
const classic = (date: string) => selected + '<table class="stat-table"><tbody><tr>' +
  '<td class="name-td">' + date + '</td>' +
  '<td class="owner-td"><a class="player" href="https://www.sports.ru/tags/814/">One</a></td>' +
  '<td class="score-td"><a class="score" href="/football/match/28419/"><b>- : -</b></a></td>' +
  '<td class="guests-td"><a class="player" href="/football/club/two/">Two</a></td></tr></tbody></table>';
const modern = '<title>League ' + season + '</title><article class="calendar-card" data-match-sports-id="64" ' +
  'id="981234" data-match-status="NOT_STARTED"><time datetime="2027-01-02T00:00:00Z"></time>' +
  '<a class="calendar-card__home" href="/football/club/one/">One</a>' +
  '<a class="calendar-card__away" href="/football/club/two/">Two</a>' +
  '<a class="calendar-card__match-link" href="/football/match/one-vs-two/"></a></article>';
const read = (html: string) => parseSportsCalendar(html, slug, season, now);
const [game] = read(modern).games;
const ref = { leagueId: 48n, season, id: "981234", home: "One", away: "Two", kickoff: new Date("2027-01-02T16:30:00Z") };

test("Sports.ru slug coverage matches every enabled league and all paths stay on the publication", () => {
  assert.deepEqual(Object.keys(sportsCalendarSlugs).map(Number), enabledLeagueIngestionConfigs().map(c => c.league_id).sort((a,b) => a-b));
  assert.equal(new Set(Object.values(sportsCalendarSlugs)).size, Object.keys(sportsCalendarSlugs).length);
  for (const value of Object.values(sportsCalendarSlugs)) assert.match(value, /^[a-z0-9-]+$/);
});

test("modern cards preserve the fantasy id, unknown times and previously verified sides", () => {
  assert.equal(game.id, ref.id);
  assert.equal(game.at, "2027-01-02");
  assert.equal(read(modern.replace("NOT_STARTED", "CLOSED")).games.length, 0);
  assert.equal(read(modern.replace("NOT_STARTED", "POSTPONED")).games[0].at, null);
  const review = (at: string | null) => reviewSportsGames([{ ...game, at }], [ref], now)[0];
  assert.equal(review(game.at).result, "agrees");
  assert.equal(review(null).result, "postponed");
  assert.equal(review("2027-01-01").result, "day");
  assert.equal(review("2027-01-02T18:00:00Z").result, "time");
  assert.equal(reviewSportsGames([game], [{ ...ref, home: "Other" }], now)[0].result, "unlinked");
  assert.equal(reviewSportsGames([game], [ref, ref], now)[0].result, "unlinked");
  assert.throws(() => read(modern.replace(season, "2024/2025")), /SEASON/);
  assert.throws(() => read("<html>login</html>"), /FORMAT/);
});

test("old tables keep Moscow times, day precision, postponed games and tag identities distinct", () => {
  const match = read(classic('29.12.2026<span>|</span>15:30')).games[0];
  assert.equal(match.id, null);
  assert.equal(match.homeSlug, "tag:814");
  assert.equal(match.at, "2026-12-29T12:30:00Z");
  assert.equal(read(classic("29.12.2026")).games[0].at, "2026-12-29");
  assert.equal(read(classic("перенесен")).games[0].at, null);
  assert.equal(read(classic("29.12.2026").replace("- : -", "1 : 0")).games.length, 0);
  assert.equal(read(classic("15.12.2026")).games.length, 0);
  assert.equal(read(classic("31.02.2027")).rejected, 1);
  assert.equal(read(classic("29.12.2026").replace("/football/match/", "//off.example/")).rejected, 1);
  assert.equal(reviewSportsGames([match], [ref, { ...ref, id: "12" }], now)[0].result, "unlinked");
});

test("only one same-season month is followed and duplicated rows do not become transfers", async () => {
  const seen: string[] = [];
  const page = await collectSportsPage(slug, season, now, async url => {
    seen.push(url);
    return url === base ? classic("26.12.2026") + '<a href="' + month + '">Jan</a>' :
      classic("26.12.2026") + '<a href="' + base + '?s=23&m=2">Feb</a>';
  });
  assert.deepEqual(seen, [base, month]);
  assert.equal(calendarChanges(page.games, []).length, 1);
  assert.equal(read(selected + '<a href="https://bad.example/?s=23&m=1">Jan</a>').next, null);
  assert.equal(read(selected + '<a href="' + base + '?s=35&m=1">Jan</a>').next, null);
});

test("new observations and unique moves are distinguished from the initial baseline and ambiguous links", () => {
  assert.equal(calendarChanges([game], undefined)[0].change, undefined);
  assert.equal(calendarChanges([game], [])[0].change, "added");
  const old = { ...game, at: "2027-01-11" };
  assert.deepEqual(calendarChanges([game], [old])[0], { ...game, change: "changed", previousAt: old.at });
  assert.equal(calendarChanges([game], [game, old])[0].change, undefined);
  assert.equal(calendarChanges([game, old], [old])[0].change, undefined);
  assert.equal(calendarChanges([game], [{ ...old, homeSlug: "other" }])[0].change, undefined);
});

test("stop on access refusal, block redirects and enforce a limit on the decoded body", async t => {
  let response = new Response(null, { status: 403 });
  const spy = t.mock.method(globalThis, "fetch", async () => response);
  const readPage = () => fetchSportsCalendar(base, AbortSignal.timeout(3000));
  await assert.rejects(readPage, /DENIED/);
  assert.equal(spy.mock.calls.length, 1);
  assert.equal(spy.mock.calls[0].arguments[1]?.redirect, "error");
  let cancelled = false;
  response = new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(calendarByteLimit)); c.enqueue(new Uint8Array(1)); },
    cancel() { cancelled = true; }
  }), { headers: { "content-type": "text/html", "content-length": "500" } });
  await assert.rejects(readPage, /SIZE/);
  assert.equal(cancelled, true);
});
