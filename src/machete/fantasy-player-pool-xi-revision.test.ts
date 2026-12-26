import assert from "node:assert/strict";
import test from "node:test";

import { buildFantasyStartingXiState, changedFantasyStartingXiTeams, projectionXiState } from "./fantasy-player-pool-xi-revision";

const roster = [
  { teamId: 10n, playerId: 1n, isStarter: true },
  { teamId: 10n, playerId: 2n, isStarter: false },
  { teamId: 20n, playerId: 3n, isStarter: true },
  { teamId: 20n, playerId: 4n, isStarter: false },
  { teamId: 30n, playerId: 5n, isStarter: true }
];

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes */
test("only effective starters, roster membership and fixture change the playing time revision", () => {
  const team = { roster: { "1": true, "2": false }, complete: true, kickoff: "2026-12-26T12:30:00Z", chances: {} };
  const state = (changes: Partial<typeof team>) => projectionXiState({
    revision: "source", teams: { "10": { ...team, ...changes }, "20": team }
  }).teamRevisions;
  assert.deepEqual(state({}), state({ chances: { "1": { percent: 80 } } }));
  for (const change of [{ complete: false }, { kickoff: "2026-12-29T15:00:00Z" }, { roster: { "1": false, "2": true } }]) {
    assert.deepEqual(changedFantasyStartingXiTeams(state({}), state(change)), [10n]);
  }
});

test("XI vectors are independent of query order and repeated identical memberships", () => {
  const expected = buildFantasyStartingXiState(roster);
  assert.deepEqual(buildFantasyStartingXiState(roster.slice().reverse()), expected);
  assert.deepEqual(buildFantasyStartingXiState([...roster, roster[0]]), expected);
  assert.deepEqual(changedFantasyStartingXiTeams(expected.teamRevisions, expected.teamRevisions), []);
});

test("a flag edit changes only its team's revision, including removal of the last starter", () => {
  const before = buildFantasyStartingXiState(roster);
  const after = buildFantasyStartingXiState(roster.map((row) => row.playerId === 1n ? { ...row, isStarter: false } : row));
  assert.notEqual(before.revision, after.revision);
  assert.deepEqual(changedFantasyStartingXiTeams(before.teamRevisions, after.teamRevisions), [10n]);
});

test("a second team changed before queue pickup cannot disappear behind a global revision", () => {
  const before = buildFantasyStartingXiState(roster);
  const after = buildFantasyStartingXiState(roster.map((row) => row.teamId !== 30n ? { ...row, isStarter: !row.isStarter } : row));
  assert.deepEqual(changedFantasyStartingXiTeams(before.teamRevisions, after.teamRevisions), [10n, 20n]);
});

test("a nonstarter transfer refreshes both old and new teams even without changing starter IDs", () => {
  const before = buildFantasyStartingXiState(roster);
  const after = buildFantasyStartingXiState(roster.map((row) => row.playerId === 2n ? { ...row, teamId: 20n } : row));
  assert.deepEqual(changedFantasyStartingXiTeams(before.teamRevisions, after.teamRevisions), [10n, 20n]);
  const removedTeam = buildFantasyStartingXiState(roster.filter((row) => row.teamId !== 30n));
  assert.deepEqual(changedFantasyStartingXiTeams(before.teamRevisions, removedTeam.teamRevisions), [30n]);
});
