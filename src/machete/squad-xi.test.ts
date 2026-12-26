/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import test from "node:test";
import assert from "node:assert/strict";
import { applySquadXi, type SquadXi } from "./squad-xi";
import type { FantasyPlannerPlayer } from "./squad_logic";
import { evaluateFantasyDataQuality, StatCoverage } from "./data_quality";

const kickoff = "2026-12-20T14:00:00Z";
const now = Date.parse(kickoff) - 60_000;
const player = {
  playerId: "1", teamId: "47", priceSource: "SPORTS_RU", fixtureKickoffsByRound: [[kickoff], ["2026-12-27T14:00:00Z"]],
  roundPoints: [2, 4], alternativeRoundPoints: [3, 5], alternativePredictedFp: 3,
  alternativeOpponentAdjustedRoundPoints: [4, 6], foontasyPoints: 7
} as FantasyPlannerPlayer;
function xi(starter: boolean, complete = true, at = kickoff): SquadXi {
  return { revision: "x", teams: { "47": { roster: { "1": starter }, complete, kickoff: at, chances: {} } } };
}

test("XI view masks nearest Alt only, restores the exact source and leaves FO, FFO and later rounds intact", () => {
  const [outside] = applySquadXi([player], xi(false), now);
  assert.deepEqual(outside.alternativeRoundPoints, [null, 5]);
  assert.deepEqual(outside.alternativeOpponentAdjustedRoundPoints, [null, 6]);
  assert.equal(outside.alternativePredictedFp, null);
  assert.equal(outside.roundPoints, player.roundPoints);
  assert.equal(outside.foontasyPoints, 7);
  const [again] = applySquadXi([outside], xi(false), now);
  const [back] = applySquadXi([again], xi(true), now);
  assert.deepEqual(back.alternativeRoundPoints, [3, 5]);
  assert.equal(back.alternativePredictedFp, 3);
  assert.deepEqual(back.alternativeOpponentAdjustedRoundPoints, [4, 6]);
  assert.equal(back.isStarter, true);
  assert.deepEqual(player.alternativeRoundPoints, [3, 5]);
  assert.equal(player.xiMask, undefined);
});

test("incomplete or unrelated XI, a past kickoff and FPL never suppress the projection", () => {
  for (const update of [xi(false, false), xi(false, true, "2026-12-21T14:00:00Z"), { revision: "", teams: {} }])
    assert.equal(applySquadXi([player], update, now)[0].alternativePredictedFp, 3);
  assert.equal(applySquadXi([player], xi(false), now + 60_000)[0].alternativePredictedFp, 3);
  const moved = applySquadXi([player], xi(false, true, "2026-12-27T14:00:00Z"), now + 60_000)[0];
  assert.deepEqual(moved.alternativeRoundPoints, [3, null]);
  const other = { ...player, priceSource: "FPL" as const };
  assert.equal(applySquadXi([other], xi(false), now)[0], other);
  const blank = { ...player, fixtureKickoffsByRound: [[], [kickoff]], alternativeRoundPoints: [0, 5], alternativePredictedFp: 0 };
  assert.deepEqual(applySquadXi([blank], xi(false), now)[0].alternativeRoundPoints, [0, null]);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes */
test("a live XI can promote and demote a player without carrying minutes to another game", () => {
  const low = { ...player, expectedMinutes: 21 };
  const [starter] = applySquadXi([low], xi(true), now);
  assert.equal(starter.expectedMinutes, 60);
  assert.equal(low.expectedMinutes, 21);
  const [again] = applySquadXi([starter], xi(true), now);
  assert.equal(again.minutesBeforeStart, 21);
  assert.equal(applySquadXi([again], xi(false), now)[0].expectedMinutes, 21);
  assert.equal(applySquadXi([again], xi(true, false), now)[0].expectedMinutes, 21);
  assert.equal(applySquadXi([again], xi(true), now + 60_000)[0].expectedMinutes, 21);
  assert.equal(applySquadXi([low], xi(true, true, "2026-12-27T14:00:00Z"), now)[0].expectedMinutes, 21);
  assert.equal(applySquadXi([{ ...low, expectedMinutes: 82 }], xi(true), now)[0].expectedMinutes, 82);
  assert.equal(applySquadXi([{ ...low, positionGroup: "GK" }], xi(true), now)[0].expectedMinutes, 90);
});

test("streamed audit retains complete, missing and zero-valued field coverage", () => {
  const rows = [{ position: "GK", minutes: 90, rating: 7, saves: 0, goalsConceded: 1 }, { minutes: null, saves: null }, { assists: 0 }];
  const streamed = new StatCoverage();
  for (const row of rows) streamed.add(row);
  const report = evaluateFantasyDataQuality([], [], streamed);
  assert.deepEqual(report, evaluateFantasyDataQuality([], [], rows));
  assert.equal(report.statRows.fieldAvailabilityPercent.saves, 33.333);
  assert.equal(report.statRows.total, 3);
});
