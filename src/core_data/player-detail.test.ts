/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
import assert from "node:assert/strict";
import test from "node:test";
import { extractPlayerDetail, verifiedHistoricDetail } from "./player-detail";
import { sheetTeamValues } from "@/server/football-stats/metrics";

const match = {
  id: 331n, leagueId: 47n, season: "2026/2027", homeTeamId: 100n, awayTeamId: 101n, finished: true,
  homeScore: 2, awayScore: 1, round: "5", updatedAt: new Date(), utcTime: new Date("2026-09-10T12:00Z"), rawPayload: null
};
const participants = [{ playerId: 35n, teamId: 100n }, { playerId: 36n, teamId: 100n }];
const stats = [{ stats: {
  xG: { key: "expected_goals", stat: { value: 0.1 } },
  passes: { key: "accurate_passes", stat: { total: 70, type: "fractionWithPercentage" } }
} }, { stats: { repeat: { key: "expected_goals", stat: { value: 0.1 } } } }];
const player = { id: 35, teamId: 100, optaId: "123", stats };
const page = {
  general: { matchId: "331", leagueId: 47, homeTeam: { id: 100 }, awayTeam: { id: 101 }, matchRound: 5 },
  header: { teams: [{ id: 100, score: 2 }, { id: 101, score: 1 }],
    status: { started: true, finished: true, utcTime: match.utcTime.toISOString() } },
  content: { playerStats: [player, { ...player, id: -1 }, { id: 36, teamId: 100, stats }] }
};

test("protocol stores original metric keys once, preserves missing fractions and separates Opta", () => {
  const d = verifiedHistoricDetail(match, participants, page)!;
  assert.equal(d.round, "5");
  assert.deepEqual(Object.keys(d.players), ["35", "36"]);
  assert.equal(d.players["35"].optaId, "123");
  assert.equal(d.players["36"].optaId, null);
  assert.deepEqual(d.players["35"].stats.accurate_passes, { value: null, total: 70, type: "fractionWithPercentage" });
  assert.deepEqual(sheetTeamValues(d.players).get("100"), { xg: 0.2, xa: null });
});

test("historic recovery rejects wrong match, date, score, team, duplicated players and empty protocols", () => {
  for (const override of [{ id: 330n }, { homeScore: 3 }, { utcTime: new Date("2026-10-10") }, { leagueId: 46n }]) {
    assert.throws(() => verifiedHistoricDetail({ ...match, ...override }, participants, page));
  }
  for (const rows of [[player, player], [{ ...player, teamId: 103 }], [{ ...player, teamId: 101 }],
    [{ ...player, id: -1 }], [{ ...player, stats: [] }]]) {
    assert.equal(extractPlayerDetail(match, participants, { ...page, content: { playerStats: rows } }), null);
  }
});
