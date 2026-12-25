/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { defaultFantasySquadRules, optimizeFantasySquad, type FantasyPlannerPlayer } from "../src/machete/squad_logic";
import { fonbetSportNameToFotMobLeagueId, matchFonbetOddsToMatches } from "../src/machete/fixture-odds-sync";
import type { FonbetFixtureOdds } from "../src/providers/fonbet/odds";

// Deterministic generated input. No database or provider requests.
const titles = ["Англия. Премьер Лига", "Англия. Чемпионшип", "Германия. Бундеслига", "Испания. Примера", "Франция. Лига 1", "Италия. Серия А"];
const start = Date.UTC(2026, 11, 25, 18);
const events: FonbetFixtureOdds[] = Array.from({ length: 618 }, (_, i) => ({
  eventId: String(i), sportId: String(i % 6), sportName: titles[i % 6],
  startsAt: new Date(start + i * 3600000).toISOString(),
  homeTeamName: "North " + i, awayTeamName: "City " + i,
  home: { teamOver15Probability: 0.43, cleanSheetProbability: 0.41 },
  away: { teamOver15Probability: 0.26, cleanSheetProbability: 0.24 },
  markets: {
    home: { teamTotal05: { over: 1.22, under: 3.85 }, teamTotal15: { over: 2.18, under: 1.65 } },
    away: { teamTotal05: { over: 1.58, under: 2.3 }, teamTotal15: { over: 3.6, under: 1.25 } }
  },
  source: { provider: "FONBET", feed: "PUBLIC_LIST_BASE", fetchedAt: new Date(start).toISOString(), sourceUrl: "https://example.test" }
}));
const matches = events.slice(0, 603).map((event, i) => ({
  id: BigInt(i), leagueId: BigInt(fonbetSportNameToFotMobLeagueId(event.sportName)!),
  matchDate: new Date(start + (i < 128 ? i : i + 900) * 3600000),
  homeTeam: { name: event.homeTeamName }, awayTeam: { name: event.awayTeamName }
}));
for (let run = 1; run <= 3; run++) {
  const at = performance.now();
  const result = matchFonbetOddsToMatches(matches, events);
  const ms = performance.now() - at;
  assert.deepEqual(result.map(item => item.event.eventId), events.slice(0, 128).map(event => event.eventId));
  console.log({ run, oddsMs: ms, matched: result.length });
}

const pool = (["GK", "DEF", "MID", "FWD"] as const).flatMap((position, group) =>
  Array.from({ length: 160 }, (_, i): FantasyPlannerPlayer => {
    const id = group + "-" + i;
    const points = [0.2, 0.18, 0.16].map(weight => 2 + i % 30 * weight);
    return {
      id, playerId: id, teamId: String(i % 20), name: position + " " + i, teamName: "Team " + i,
      leagueName: "League", position, positionGroup: position, price: 4 + i % 20 * 0.25,
      priceSource: "ESTIMATED", predictedFp: points[0], valueScore: 1, roundPoints: points,
      fixtures: points.map(() => "H Opponent"), fixtureDifficulties: []
    };
  })
);
const rules = { ...defaultFantasySquadRules, budgetLimit: 100, maxPlayersPerTeam: 3 };
for (const strategy of ["balanced", "upside", "reliable"] as const) {
  const at = performance.now();
  const picks = optimizeFantasySquad({ pool, rules, strategy, horizon: 3 });
  const ms = performance.now() - at;
  assert.ok(picks);
  assert.equal(picks.length, 15);
  assert.equal(new Set(picks.map(row => row.playerId)).size, 15);
  const digest = createHash("sha256").update(JSON.stringify(picks)).digest("hex");
  console.log({ strategy, optimizerMs: ms, digest, maxRssKiB: process.resourceUsage().maxRSS });
}
