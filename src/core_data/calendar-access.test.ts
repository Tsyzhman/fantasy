/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import test from "node:test";
import assert from "node:assert/strict";
import { buildIncrementalScopes, CalendarAccessWindow, calendarHealth } from "./ingestion-jobs";
import { FotMobAccessError } from "@/providers/fotmob/client";

test("calendar cooldown requires independent scopes, is job-local and expires", () => {
  const guard = new CalendarAccessWindow();
  const error = new FotMobAccessError("/data/leagues", 403);
  for (const id of [1, 1, 2]) guard.observe(id, error, 0);
  assert.equal(guard.paused(0), false);
  guard.observe(3, new FotMobAccessError("/data/teams", 403), 0);
  for (const id of [3, 4]) guard.observe(id, error, 100);
  assert.equal(guard.paused(100), false);
  guard.observe(5, error, 100);
  assert.equal(guard.paused(101), true);
  assert.equal(new CalendarAccessWindow().paused(101), false);
  assert.equal(guard.paused(300100), false);
});
test("known match verification does not count as discovery", () => {
  const scopes = [{ error_stage: "discovering_fixtures", fixtures_discovered: 0, minimum_fixtures_required: 1,
    known_fixture_recovery: { verified: ["1"], detailed: [] } }] as unknown as Parameters<typeof calendarHealth>[0];
  assert.equal(calendarHealth(scopes).missing, 1);
  assert.equal(calendarHealth(scopes).knownVerified, 1);
});

test("queueing uses no network and the worker shares one cooldown across season, roster and fixture reads", async () => {
  const prisma = {
    coreLeague: { findMany: async () => [] },
    leagueSeason: { findMany: async () => [] }
  } as unknown as Parameters<typeof buildIncrementalScopes>[0];
  let calls = 0;
  const client = {
    getLeague: async () => { calls++; throw new FotMobAccessError("/data/leagues", 403); }
  } as unknown as Parameters<typeof buildIncrementalScopes>[1];
  const pending = await buildIncrementalScopes(prisma, client, undefined, null);
  assert.equal(calls, 0);
  const access = new CalendarAccessWindow();
  const actual = await buildIncrementalScopes(prisma, client, undefined, access);
  assert.deepEqual(actual, pending);
  assert.ok(actual.length > 3);
  assert.equal(calls, 3);
  assert.equal(access.paused(), true);
});
