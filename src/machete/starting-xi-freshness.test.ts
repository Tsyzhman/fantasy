/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#freshness */
import assert from "node:assert/strict";
import test from "node:test";
import { latestStartingXiRefresh, latestXiReceipt, startingXiFreshnessFromTeams } from "./starting-xi-freshness";

test("XI freshness uses the latest valid publication or verification, including legacy publications", () => {
  const first = "2026-12-09T15:06:30.692Z";
  const last = "2026-12-19T10:06:06.508Z";
  assert.equal(latestXiReceipt(last, null)?.toISOString(), last);
  assert.equal(latestXiReceipt(first, last)?.toISOString(), last);
  assert.equal(latestXiReceipt(last, first)?.toISOString(), last);
  assert.equal(latestXiReceipt("invalid", last)?.toISOString(), last);
  assert.equal(latestXiReceipt(null, "1234"), null);
  assert.equal(latestXiReceipt(null, null), null);
});

test("Squad shows the oldest and newest successes, preserving a missing team and empty leagues", () => {
  const early = new Date("2026-12-19T10:06:03.665Z");
  const late = new Date("2026-12-19T10:06:06.508Z");
  const clubs = [
    { teamId: 8302n, teamName: "Sevilla", startingXiRefreshedAt: late },
    { teamId: 8558n, teamName: "Espanyol", startingXiRefreshedAt: early }
  ];
  assert.deepEqual(startingXiFreshnessFromTeams(clubs), {
    startingXiOldest: { teamName: "Espanyol", at: early.toISOString() },
    startingXiNewest: { teamName: "Sevilla", at: late.toISOString() }
  });
  const unverified = { teamId: 1n, teamName: "Unverified", startingXiRefreshedAt: null };
  assert.deepEqual(startingXiFreshnessFromTeams([...clubs, unverified]), {
    startingXiOldest: { teamName: "Unverified", at: null },
    startingXiNewest: { teamName: "Sevilla", at: late.toISOString() }
  });
  assert.equal(latestStartingXiRefresh([unverified, ...clubs]), late);
  assert.equal(latestStartingXiRefresh([unverified]), null);
  assert.deepEqual(startingXiFreshnessFromTeams([]), { startingXiOldest: null, startingXiNewest: null });
});
