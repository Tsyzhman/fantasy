/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#ffo-current-round */
import assert from "node:assert/strict";
import test from "node:test";

import type { FoontasySyncScope } from "@/machete/fantasy-source-sync-config";
import { activeScheduledFoontasyScopes, foontasyImportDue, selectFoontasyScheduledTour } from "./foontasy-forecast-scheduler";

const now = new Date("2026-12-18T11:30:00Z");
const rules = {
  sportsRuSeasonId: "78",
  sportsRuSeasons: [{ seasonId: "78", canonicalOffset: 3, tours: [
    { id: "2401", name: "21 тур" }, { id: "2402", name: "22 тур" }, { id: "2403", name: "23 тур" }
  ] }]
};

function round(providerRoundId: string, status: string, startsAt: string | null, deadlineAt = startsAt) {
  return {
    providerRoundId,
    status,
    startsAt: startsAt ? new Date(startsAt) : null,
    deadlineAt: deadlineAt ? new Date(deadlineAt) : null
  };
}

test("FFO uses the open tour in the active Sports.ru phase, even when the displayed number differs", () => {
  assert.deepEqual(selectFoontasyScheduledTour(rules, [
    round("2401", "FINISHED", "2026-12-17T20:00:00Z"),
    round("2403", "NOT_STARTED", "2026-12-18T09:00:00Z", "2026-12-26T17:00:00Z"),
    round("other-phase", "OPENED", "2026-12-18T16:00:00Z"),
    round("2402", "OPENED", "2026-12-18T20:00:00Z", "2026-12-18T19:30:00Z")
  ], now), {
    tourId: "2402", sourceSeasonId: "78", sourceRoundNumber: 2, roundNumber: 5,
    closesAt: new Date("2026-12-18T19:30:00Z"), refreshAt: new Date("2026-12-18T10:00:00Z")
  });
});

test("FFO leaves a tour alone after its deadline or first kickoff and awaits an open tour with dates", () => {
  assert.equal(selectFoontasyScheduledTour(rules, [
    round("2402", "OPENED", "2026-12-18T12:00:00Z", "2026-12-18T11:30:00Z"),
    round("2403", "OPENED", "2026-12-18T11:20:00Z", "2026-12-18T12:00:00Z")
  ], now), null);
  assert.equal(selectFoontasyScheduledTour(rules, [round("2402", "OPENED", null)], now), null);
  assert.equal(selectFoontasyScheduledTour(rules, [round("2402", "NOT_STARTED", "2026-12-18T20:00:00Z")], now), null);
});

test("FFO checks a missing tour immediately and refreshes an early batch once at the cutoff", () => {
  const tour = { refreshAt: new Date("2026-12-18T10:00:00Z") };
  const early = new Date("2026-12-18T09:20:00Z");
  assert.equal(foontasyImportDue(tour, null, early), true);
  assert.equal(foontasyImportDue(tour, early, early), false);
  assert.equal(foontasyImportDue(tour, early, now), true);
  assert.equal(foontasyImportDue(tour, tour.refreshAt, now), false);
});

function scope(leagueId: bigint, sourceKey: string, sourceVariant: FoontasySyncScope["sourceVariant"] = "sports", season = "2026/2027"): FoontasySyncScope {
  return { leagueId, season, sourceKey, sourceVariant, assistantSlug: sourceKey, url: "https://foontasy.ru/assistant/" + sourceKey };
}

test("automated FFO includes all configured active Sports.ru leagues once", () => {
  const epl = scope(47n, "epl");
  const bundesliga = scope(54n, "bundesliga");
  const rpl = scope(63n, "rpl");
  const championsLeague = scope(42n, "champions-league-sports");
  assert.deepEqual(activeScheduledFoontasyScopes([
    epl, bundesliga, rpl, championsLeague, scope(42n, "champions-league-uefa", "uefa"),
    scope(47n, "england"), scope(77n, "world-cup", "sports", "2026"), scope(55n, "serie-a", "sports", "2025/2026")
  ], now), [epl, bundesliga, rpl, championsLeague]);
});
