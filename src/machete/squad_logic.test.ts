import assert from "node:assert/strict";
import test from "node:test";

import {
  buildTransferSuggestions,
  buildTransferPlanSuggestions,
  canAddFantasyPlayer,
  consensusHorizonFantasyPoints,
  consensusNextFantasyPoints,
  countFantasySquadTransfers,
  createFantasyAddEvaluator,
  createFantasyFitEvaluator,
  defaultFantasySquadRules,
  fantasyAddBlockReason,
  fantasyFitBlockReason,
  fantasyProviderPlaceholderPlannerPlayer,
  fantasyProviderPlaceholderPlayerId,
  fantasySquadStrategyPlayerScore,
  fantasyTransferLimitForHorizon,
  availableTransfersByRound,
  fantasyTransferBudget,
  nextBankedTransfers,
  openingAvailableTransfers,
  sportsRuMaxBankedTransfers,
  sportsRuTransferRules,
  nextAlternativeFantasyPoints,
  nextFantasyPoints,
  normalizeFantasyHorizon,
  normalizeFantasyPosition,
  optimizeFantasySquad,
  optimizeFantasyStarters,
  parseFantasyProviderPlaceholders,
  playerAlternativeHorizonPoints,
  selectionForPlayer,
  summarizeFantasySquad,
  createFantasySquadRoundPlans,
  updateFantasySquadRoundPlan,
  validateFantasySquadForSave,
  type FantasyPlannerPlayer
} from "./squad_logic";

import { sportsRuMaxPlayersPerTeamForLeague } from "./sports_ru_team_limits";
import { calculateRotationRisk } from "./rotation-risk";
import { fantasyTransferRankingFactors, fantasyTransferStart } from "./squad-transfer-ranking";

const transferTestNow = Date.now();
const transferKickoff = new Date(transferTestNow + 86_400_000).toISOString();
const transferRotationRisk = calculateRotationRisk({
  history: [], lastPlayedAt: null, kickoffAt: transferKickoff, observedAt: new Date(transferTestNow)
});

test("provider placeholders retain source price without becoming real database players", () => {
  const playerId = fantasyProviderPlaceholderPlayerId("SPORTS_RU", "new-2");
  const placeholders = parseFantasyProviderPlaceholders([
    {
      playerId,
      provider: "SPORTS_RU",
      providerPlayerId: "new-2",
      name: "Новый игрок",
      teamId: "502",
      teamName: "Севилья",
      position: "MIDFIELDER",
      price: 8.4
    },
    {
      playerId: "provider-placeholder:SPORTS_RU:forged",
      provider: "SPORTS_RU",
      providerPlayerId: "new-2",
      name: "Подмена",
      teamId: "502",
      teamName: "Севилья",
      position: "MIDFIELDER",
      price: 0
    }
  ], "SPORTS_RU");

  assert.equal(placeholders.length, 1);
  const placeholderPlayer = fantasyProviderPlaceholderPlannerPlayer(placeholders[0], "La Liga", 5);
  assert.equal(placeholderPlayer.playerId, playerId);
  assert.equal(placeholderPlayer.isProviderPlaceholder, true);
  assert.equal(placeholderPlayer.price, 8.4);
  assert.equal(placeholderPlayer.priceSource, "SPORTS_RU");
  assert.deepEqual(placeholderPlayer.roundPoints, [0, 0, 0, 0, 0]);
});

test("squad summary enforces budget and max players per team", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 20, maxPlayersPerTeam: 2 };
  const pool = [
    player("1", "GK A", "10", "GK", 6, [3]),
    player("2", "DEF A", "10", "DEF", 7, [4]),
    player("3", "MID A", "10", "MID", 8, [5])
  ];
  const selections = pool.map((item, index) => selectionForPlayer(item, index));
  const summary = summarizeFantasySquad(pool, selections, rules, 1);

  assert.equal(summary.spent, 21);
  assert.equal(summary.violations.some((violation) => violation.includes("Budget exceeded")), true);
  assert.equal(summary.violations.some((violation) => violation.includes("Team 10")), true);
});

test("round plans inherit forward until a later round has its own changes", () => {
  const first = { playerId: "1", isStarter: true, isLocked: false, isCaptain: false, isViceCaptain: false, slotIndex: 0, purchasePrice: 5 };
  const second = { ...first, playerId: "2" };
  const third = { ...first, playerId: "3" };
  const initial = createFantasySquadRoundPlans([first]);
  const detachedRoundTwo = updateFantasySquadRoundPlan(initial, 2, [second]);
  assert.equal(detachedRoundTwo[1].selections[0].playerId, "1");
  assert.equal(detachedRoundTwo[2].linkedToPrevious, false);
  assert.equal(detachedRoundTwo[4].selections[0].playerId, "2");

  const changedCurrent = updateFantasySquadRoundPlan(detachedRoundTwo, 0, [third]);
  assert.equal(changedCurrent[1].selections[0].playerId, "3");
  assert.equal(changedCurrent[2].selections[0].playerId, "2");
  assert.equal(changedCurrent[4].selections[0].playerId, "2");

  const relinkedRoundTwo = updateFantasySquadRoundPlan(changedCurrent, 2, changedCurrent[1].selections, true);
  assert.equal(relinkedRoundTwo[2].linkedToPrevious, true);
  assert.equal(relinkedRoundTwo[4].selections[0].playerId, "3");
});

test("UCL allows a third same-club player and rejects a fourth", () => {
  const rules = { ...defaultFantasySquadRules, maxPlayersPerTeam: sportsRuMaxPlayersPerTeamForLeague(42) };
  const pool = [
    player("1", "GK A", "10", "GK", 5, [2]),
    player("2", "DEF A", "10", "DEF", 5, [2]),
    player("3", "MID A", "10", "MID", 5, [2]),
    player("4", "FWD A", "10", "FWD", 5, [2])
  ];
  const selections = pool.map((item, index) => selectionForPlayer(item, index));
  assert.equal(canAddFantasyPlayer(pool[2], pool, selections.slice(0, 2), rules), true);
  assert.equal(canAddFantasyPlayer(pool[3], pool, selections.slice(0, 3), rules), false);
  assert.equal(summarizeFantasySquad(pool, selections.slice(0, 3), rules, 1).violations.some((v) => v.includes("Team 10")), false);
  assert.equal(summarizeFantasySquad(pool, selections, rules, 1).violations.some((v) => v.includes("4/3")), true);
});

test("Europa League allows a third same-club player and rejects a fourth", () => {
  const rules = { ...defaultFantasySquadRules, maxPlayersPerTeam: sportsRuMaxPlayersPerTeamForLeague(73) };
  const pool = [
    player("1", "GK A", "10", "GK", 5, [2]),
    player("2", "DEF A", "10", "DEF", 5, [2]),
    player("3", "MID A", "10", "MID", 5, [2]),
    player("4", "FWD A", "10", "FWD", 5, [2])
  ];
  const selections = pool.map((item, index) => selectionForPlayer(item, index));
  assert.equal(canAddFantasyPlayer(pool[2], pool, selections.slice(0, 2), rules), true);
  assert.equal(canAddFantasyPlayer(pool[3], pool, selections.slice(0, 3), rules), false);
  assert.equal(summarizeFantasySquad(pool, selections.slice(0, 3), rules, 1).violations.some((v) => v.includes("Team 10")), false);
  assert.equal(summarizeFantasySquad(pool, selections, rules, 1).violations.some((v) => v.includes("4/3")), true);
});

test("can add rejects players that break a team cap", () => {
  const rules = { ...defaultFantasySquadRules, maxPlayersPerTeam: 1 };
  const pool = [player("1", "GK A", "10", "GK", 5, [2]), player("2", "DEF A", "10", "DEF", 5, [2])];
  const selections = [selectionForPlayer(pool[0], 0)];

  assert.equal(canAddFantasyPlayer(pool[1], pool, selections, rules), false);
});

test("squad summary counts projected points from starters only", () => {
  const rules = { ...defaultFantasySquadRules, maxPlayersPerTeam: 3 };
  const starter = player("1", "Starter", "10", "GK", 5, [4, 5]);
  const bench = player("2", "Bench", "11", "MID", 5, [20, 20]);
  const summary = summarizeFantasySquad(
    [starter, bench],
    [selectionForPlayer(starter, 0, true), selectionForPlayer(bench, 1, false)],
    rules,
    2
  );

  assert.equal(summary.projectedNext, 4);
  assert.equal(summary.projectedHorizon, 9);
  assert.deepEqual(summary.starterPlayers.map((item) => item.playerId), ["1"]);
  assert.deepEqual(summary.benchPlayers.map((item) => item.playerId), ["2"]);
});

test("squad summary doubles the starting captain in next-round and horizon totals", () => {
  const rules = { ...defaultFantasySquadRules, maxPlayersPerTeam: 3 };
  const captain = player("1", "Captain", "10", "MID", 5, [4, 5]);
  const teammate = player("2", "Starter", "11", "FWD", 5, [3, 2]);
  const bench = player("3", "Bench captain flag", "12", "DEF", 5, [20, 20]);
  const captainSelection = { ...selectionForPlayer(captain, 0, true), isCaptain: true };
  const summary = summarizeFantasySquad(
    [captain, teammate, bench],
    [captainSelection, selectionForPlayer(teammate, 1, true), { ...selectionForPlayer(bench, 2, false), isCaptain: true }],
    rules,
    2
  );

  assert.equal(summary.projectedNext, 11);
  assert.equal(summary.projectedHorizon, 23);
});

test("full squad enforces roster shape and starting formation", () => {
  const rules = { ...defaultFantasySquadRules, maxPlayersPerTeam: 3 };
  const pool = [
    ...rangePlayers("GK", 2, 1),
    ...rangePlayers("DEF", 5, 10),
    ...rangePlayers("MID", 5, 20),
    ...rangePlayers("FWD", 3, 30)
  ];
  const validStarterIds = new Set(["1", "10", "11", "12", "13", "20", "21", "22", "23", "30", "31"]);
  const validSummary = summarizeFantasySquad(
    pool,
    pool.map((item, index) => selectionForPlayer(item, index, validStarterIds.has(item.playerId))),
    rules,
    1
  );
  const invalidStarterIds = new Set(["1", "2", "10", "11", "12", "20", "21", "22", "23", "30", "31"]);
  const invalidSummary = summarizeFantasySquad(
    pool,
    pool.map((item, index) => selectionForPlayer(item, index, invalidStarterIds.has(item.playerId))),
    rules,
    1
  );

  assert.deepEqual(validSummary.violations, []);
  assert.equal(validSummary.starterPlayers.length, 11);
  assert.equal(validSummary.benchPlayers.length, 4);
  assert.equal(validSummary.benchByPosition.GK, 1);
  assert.equal(invalidSummary.violations.some((violation) => violation.includes("GK starters exceeded")), true);
  assert.equal(invalidSummary.violations.some((violation) => violation.includes("Bench GK must be 1")), true);
});

test("optimizer picks the best valid starting XI while respecting locks", () => {
  const rules = { ...defaultFantasySquadRules, maxPlayersPerTeam: 20 };
  const pool = [
    player("1", "Weak GK", "1", "GK", 5, [1]),
    player("2", "Strong GK", "2", "GK", 5, [9]),
    player("10", "DEF 8", "10", "DEF", 5, [8]),
    player("11", "DEF 7", "11", "DEF", 5, [7]),
    player("12", "DEF 6", "12", "DEF", 5, [6]),
    player("13", "DEF 1", "13", "DEF", 5, [1]),
    player("14", "Locked DEF", "14", "DEF", 5, [1]),
    player("20", "MID 9", "20", "MID", 5, [9]),
    player("21", "MID 8", "21", "MID", 5, [8]),
    player("22", "MID 7", "22", "MID", 5, [7]),
    player("23", "MID 6", "23", "MID", 5, [6]),
    player("24", "MID 1", "24", "MID", 5, [1]),
    player("30", "Locked Bench FWD", "30", "FWD", 5, [10]),
    player("31", "FWD 5", "31", "FWD", 5, [5]),
    player("32", "FWD 1", "32", "FWD", 5, [1])
  ];
  const startingIds = new Set(["1", "10", "13", "14", "20", "21", "22", "23", "24", "31", "32"]);
  const selections = pool.map((item, index) => ({
    ...selectionForPlayer(item, index, startingIds.has(item.playerId)),
    isLocked: item.playerId === "14" || item.playerId === "30"
  }));

  const optimized = optimizeFantasyStarters({ pool, selections, rules, horizon: 1 });
  assert.ok(optimized);

  const optimizedSummary = summarizeFantasySquad(pool, optimized, rules, 1);
  assert.deepEqual(optimizedSummary.violations, []);
  assert.equal(optimized.find((selection) => selection.playerId === "2")?.isStarter, true);
  assert.equal(optimized.find((selection) => selection.playerId === "14")?.isStarter, true);
  assert.equal(optimized.find((selection) => selection.playerId === "30")?.isStarter, false);
  assert.equal(optimizedSummary.projectedHorizon > summarizeFantasySquad(pool, selections, rules, 1).projectedHorizon, true);
});

test("full-squad optimizer returns a legal squad within budget and respects locks and exclusions", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 82, maxPlayersPerTeam: 3 };
  const positions = ["GK", "DEF", "MID", "FWD"] as const;
  const pool = positions.flatMap((position, positionIndex) =>
    Array.from({ length: 20 }, (_, index) =>
      player(
        `${positionIndex + 1}${String(index).padStart(2, "0")}`,
        `${position} candidate ${index}`,
        String((index + positionIndex * 3) % 20),
        position,
        4 + (index % 5) * 0.5,
        [2 + index * 0.35, 2 + index * 0.3, 2 + index * 0.25]
      )
    )
  );
  const lockedPlayer = pool.find((candidate) => candidate.positionGroup === "DEF" && candidate.name.endsWith("0"));
  const excludedPlayer = pool.find((candidate) => candidate.positionGroup === "MID" && candidate.name.endsWith("19"));
  assert.ok(lockedPlayer);
  assert.ok(excludedPlayer);

  const optimized = optimizeFantasySquad({
    pool,
    selections: [{ ...selectionForPlayer(lockedPlayer, 0, false), isLocked: true }],
    rules,
    horizon: 3,
    excludedPlayerIds: [excludedPlayer.playerId]
  });
  assert.ok(optimized);

  const summary = summarizeFantasySquad(pool, optimized, rules, 3);
  assert.equal(optimized.length, rules.squadSize);
  assert.deepEqual(summary.violations, []);
  assert.equal(summary.spent <= rules.budgetLimit, true);
  assert.equal(optimized.some((selection) => selection.playerId === lockedPlayer.playerId && selection.isLocked), true);
  assert.equal(optimized.some((selection) => selection.playerId === excludedPlayer.playerId), false);
  assert.equal(optimized.filter((selection) => selection.isCaptain).length, 1);
  assert.equal(optimized.filter((selection) => selection.isViceCaptain).length, 1);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
test("budget index and sparse search agree on ties, forced bench, ordering and repeat picks", () => {
  const pool = (["GK", "DEF", "MID", "FWD"] as const).flatMap((pos, p) =>
    Array.from({ length: 10 }, (_, n) =>
      player(`${p}-${n}`, `${pos} ${n}`, String(n), pos, 4 + (n % 3) * 0.1, [1 + n % 2, 1, 0.1])
    ));
  const selections = [{ ...selectionForPlayer(pool[0], 0, false), isLocked: true }];
  const solve = (budgetLimit: number) => optimizeFantasySquad({
    pool: pool.concat(pool[0]), selections, excludedPlayerIds: [pool[3].playerId],
    rules: { ...defaultFantasySquadRules, budgetLimit, maxPlayersPerTeam: 3 }, horizon: 3
  });
  const result = solve(80);
  assert.ok(result);
  assert.equal(result.find(row => row.playerId === pool[0].playerId)?.isStarter, false);
  assert.ok(!result.some(row => row.playerId === pool[3].playerId));
  assert.deepEqual(solve(10000), result);
  assert.equal(solve(59), null);
  assert.deepEqual(solve(80), result);
});

test("alternative forecasts steer the optimizer through bounded consensus weights", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 82, maxPlayersPerTeam: 3 };
  const positions = ["GK", "DEF", "MID", "FWD"] as const;
  const pool = positions.flatMap((position, positionIndex) =>
    Array.from({ length: 20 }, (_, index) =>
      player(
        `${positionIndex + 1}${String(index).padStart(2, "0")}`,
        `${position} candidate ${index}`,
        String((index + positionIndex * 3) % 20),
        position,
        4 + (index % 5) * 0.5,
        [2 + index * 0.35, 2 + index * 0.3, 2 + index * 0.25]
      )
    )
  );

  const baseline = optimizeFantasySquad({ pool, rules, horizon: 3 });
  assert.ok(baseline);
  assert.equal(baseline.some((selection) => selection.playerId === "203"), false);

  // The user's own formula rates this mid-range candidate far higher than the
  // primary model does; consensus must pull him into the squad.
  const boostedPool = pool.map((candidate) =>
    candidate.playerId === "203"
      ? { ...candidate, alternativePredictedFp: 60, alternativeRoundPoints: [60, 60, 60] }
      : candidate
  );
  const boosted = optimizeFantasySquad({ pool: boostedPool, rules, horizon: 3 });
  assert.ok(boosted);
  assert.equal(boosted.some((selection) => selection.playerId === "203"), true);
  assert.deepEqual(summarizeFantasySquad(boostedPool, boosted, rules, 3).violations, []);

  // Even absurd alternative noise cannot break legality: consensus is a
  // weighted mean over available sources, so output stays a valid full squad.
  const extremePool = pool.map((candidate, index) => ({
    ...candidate,
    alternativePredictedFp: index % 2 === 0 ? 10_000 - index : -10_000 + index,
    alternativeRoundPoints: [index % 2 === 0 ? 10_000 : -10_000, index % 2 === 0 ? 10_000 : -10_000, index % 2 === 0 ? 10_000 : -10_000]
  }));
  const extreme = optimizeFantasySquad({ pool: extremePool, rules, horizon: 3 });
  assert.ok(extreme);
  assert.deepEqual(summarizeFantasySquad(extremePool, extreme, rules, 3).violations, []);
});

test("full-squad optimizer spends available budget on a higher forecast without selecting an unaffordable star", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 76, maxPlayersPerTeam: 20 };
  const basePool = [
    ...rangePlayers("GK", 2, 1),
    ...rangePlayers("DEF", 5, 10),
    ...rangePlayers("MID", 5, 20),
    ...rangePlayers("FWD", 3, 30)
  ];
  const upgrade = player("upgrade", "Affordable upgrade", "90", "MID", 6, [10]);
  const unaffordable = player("unaffordable", "Unaffordable star", "91", "MID", 30, [100]);
  const pool = [...basePool, upgrade, unaffordable];

  const optimized = optimizeFantasySquad({ pool, rules, horizon: 1 });
  assert.ok(optimized);
  assert.equal(optimized.some((selection) => selection.playerId === upgrade.playerId), true);
  assert.equal(optimized.some((selection) => selection.playerId === unaffordable.playerId), false);
  assert.deepEqual(summarizeFantasySquad(pool, optimized, rules, 1).violations, []);
});

test("auto-pick strategies produce distinct legal squads when risk profiles differ", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 100, maxPlayersPerTeam: 20 };
  const fixedPlayers = [
    ...rangePlayers("GK", 2, 1),
    ...rangePlayers("DEF", 5, 10),
    ...rangePlayers("MID", 1, 20),
    ...rangePlayers("FWD", 3, 30)
  ].map((candidate) => ({ ...candidate, roundPoints: [20, 20, 20], predictedFp: 20 }));
  const extraMids = [
    player("mid-fill-a", "Fill Mid A", "80", "MID", 3, [4, 4, 4]),
    player("mid-fill-b", "Fill Mid B", "81", "MID", 3, [3.8, 3.8, 3.8]),
    player("mid-fill-c", "Fill Mid C", "82", "MID", 3, [3.6, 3.6, 3.6])
  ];
  const balancedMid = {
    ...player("balanced-mid", "Balanced Mid", "90", "MID", 5, [7, 7, 7]),
    priceSource: "SPORTS_RU" as const,
    expectedMinutes: 18,
    startProbability: 0.1,
    forecastConfidence: 0.1,
    forecastRisks: ["Rotation", "Low minutes", "Low confidence"]
  };
  const reliableMid = {
    ...player("reliable-mid", "Reliable Mid", "91", "MID", 5, [6.8, 6.8, 6.8]),
    priceSource: "SPORTS_RU" as const,
    expectedMinutes: 90,
    startProbability: 1,
    forecastConfidence: 1,
    forecastRisks: []
  };
  const upsideMid = {
    ...player("upside-mid", "Upside Mid", "92", "MID", 5, [12, 3, 3]),
    priceSource: "SPORTS_RU" as const,
    expectedMinutes: 55,
    startProbability: 0.55,
    forecastConfidence: 0.55,
    forecastRisks: ["Volatile output"]
  };
  const pool = [...fixedPlayers, ...extraMids, balancedMid, reliableMid, upsideMid];

  const variants = (["balanced", "reliable", "upside"] as const).map((strategy) => {
    const selections = optimizeFantasySquad({ pool, rules, horizon: 3, strategy });
    assert.ok(selections);
    assert.deepEqual(summarizeFantasySquad(pool, selections, rules, 3).violations, []);
    return { strategy, selections, ids: new Set(selections.map((selection) => selection.playerId)) };
  });

  assert.equal(variants[0].ids.has("balanced-mid"), true);
  assert.equal(variants[1].ids.has("reliable-mid"), true);
  assert.equal(variants[2].ids.has("upside-mid"), true);
  assert.equal(new Set(variants.map((variant) => [...variant.ids].sort().join(":"))).size, 3);
});

test("every auto-pick strategy stays below the five-second beta limit for a 640-player pool", { timeout: 16_000 }, () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 100, maxPlayersPerTeam: 3 };
  const positions = ["GK", "DEF", "MID", "FWD"] as const;
  const pool = positions.flatMap((position, positionIndex) =>
    Array.from({ length: 160 }, (_, index) =>
      player(
        `load-${positionIndex}-${index}`,
        `${position} load candidate ${index}`,
        String(index % 20),
        position,
        4 + (index % 20) * 0.25,
        [2 + (index % 30) * 0.2, 2 + (index % 30) * 0.18, 2 + (index % 30) * 0.16]
      )
    )
  );

  for (const strategy of ["balanced", "reliable", "upside"] as const) {
    const startedAt = Date.now();
    const optimized = optimizeFantasySquad({ pool, rules, horizon: 3, strategy });
    const elapsedMs = Date.now() - startedAt;

    assert.ok(optimized);
    assert.equal(optimized.length, rules.squadSize);
    assert.ok(elapsedMs < 5_000, `Expected ${strategy} optimizer under 5000 ms, got ${elapsedMs} ms`);
  }
});

test("save validation ignores client prices and enforces the authoritative budget", () => {
  const authoritative = player("1", "Authoritative price", "10", "MID", 9, [5]);
  const forgedSelection = { ...selectionForPlayer(authoritative, 0), purchasePrice: 0.1 };
  const rejected = validateFantasySquadForSave({
    pool: [authoritative],
    selections: [forgedSelection],
    rules: { ...defaultFantasySquadRules, budgetLimit: 8 },
    horizon: 1
  });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.match(rejected.error, /Budget exceeded/);

  const accepted = validateFantasySquadForSave({
    pool: [authoritative],
    selections: [forgedSelection],
    rules: { ...defaultFantasySquadRules, budgetLimit: 10 },
    horizon: 1
  });
  assert.equal(accepted.ok, false);
  if (!accepted.ok) assert.match(accepted.error, /exactly 15 players/);
});

test("save validation requires an exact full squad and canonicalizes server prices", () => {
  const pool = [
    ...rangePlayers("GK", 2, 1),
    ...rangePlayers("DEF", 5, 10),
    ...rangePlayers("MID", 5, 20),
    ...rangePlayers("FWD", 3, 30)
  ];
  const starterIds = new Set(["1", "10", "11", "12", "13", "20", "21", "22", "23", "30", "31"]);
  const validSelections = pool.map((candidate, index) => ({
    ...selectionForPlayer(candidate, index, starterIds.has(candidate.playerId)),
    purchasePrice: 0.1
  }));

  const empty = validateFantasySquadForSave({ pool, selections: [], rules: defaultFantasySquadRules, horizon: 1 });
  const partial = validateFantasySquadForSave({
    pool,
    selections: validSelections.slice(0, 14),
    rules: defaultFantasySquadRules,
    horizon: 1
  });
  const valid = validateFantasySquadForSave({ pool, selections: validSelections, rules: defaultFantasySquadRules, horizon: 1 });

  assert.equal(empty.ok, false);
  if (!empty.ok) assert.match(empty.error, /exactly 15 players/);
  assert.equal(partial.ok, false);
  if (!partial.ok) assert.match(partial.error, /exactly 15 players/);
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.selections.every((selection) => selection.purchasePrice === 5), true);
});

test("save validation rejects players outside the active league-season pool", () => {
  const available = player("1", "Available", "10", "MID", 5, [5]);
  const unavailable = player("2", "Unavailable", "11", "MID", 5, [5]);
  const validation = validateFantasySquadForSave({
    pool: [available],
    selections: [selectionForPlayer(unavailable, 0)],
    rules: defaultFantasySquadRules,
    horizon: 1
  });

  assert.equal(validation.ok, false);
  if (!validation.ok) assert.match(validation.error, /not active/);
});

test("player additions are blocked when position or team slots are full", () => {
  const rules = { ...defaultFantasySquadRules, maxPlayersPerTeam: 2 };
  const gks = rangePlayers("GK", 3, 1);
  const teamMids = [
    player("10", "Team Mid 1", "90", "MID", 5, [1]),
    player("11", "Team Mid 2", "90", "MID", 5, [1]),
    player("12", "Team Mid 3", "90", "MID", 5, [1])
  ];

  assert.equal(fantasyAddBlockReason(gks[2], gks, [selectionForPlayer(gks[0], 0), selectionForPlayer(gks[1], 1)], rules), "GK limit reached");
  assert.equal(
    fantasyAddBlockReason(teamMids[2], teamMids, [selectionForPlayer(teamMids[0], 0), selectionForPlayer(teamMids[1], 1)], rules),
    "Team 90 limit reached"
  );
});

test("add evaluator preserves validation and reuses equivalent candidate work", () => {
  const pool = [
    ...rangePlayers("GK", 2, 1),
    ...rangePlayers("DEF", 5, 10),
    player("90", "Equivalent A", "90", "MID", 7, [5]),
    player("91", "Equivalent B", "90", "MID", 7, [5])
  ];
  const evaluator = createFantasyAddEvaluator(pool, [], defaultFantasySquadRules);

  assert.equal(evaluator.reason(pool.at(-2)!), fantasyAddBlockReason(pool.at(-2)!, pool, [], defaultFantasySquadRules));
  assert.equal(evaluator.reason(pool.at(-1)!), evaluator.reason(pool.at(-2)!));
  assert.equal(evaluator.evaluatedGroups(), 1);
});

test("Fits reserves enough budget to complete every remaining position", () => {
  const pool = [
    ...rangePlayers("GK", 2, 1),
    ...rangePlayers("DEF", 5, 10),
    ...rangePlayers("MID", 5, 20),
    ...rangePlayers("FWD", 3, 30),
    player("90", "Too expensive", "90", "MID", 31, [10]),
    player("91", "Exactly affordable", "91", "MID", 30, [9])
  ];

  assert.equal(fantasyFitBlockReason(pool.at(-2)!, pool, [], defaultFantasySquadRules), "Budget cannot be completed");
  assert.equal(fantasyFitBlockReason(pool.at(-1)!, pool, [], defaultFantasySquadRules), null);
});

test("Fits includes team limits when pricing the remaining squad", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 86, maxPlayersPerTeam: 2 };
  const cheap = [
    ...rangePlayers("GK", 2, 1),
    ...rangePlayers("DEF", 5, 10),
    ...rangePlayers("MID", 5, 20),
    ...rangePlayers("FWD", 3, 30)
  ].map((candidate) => ({ ...candidate, teamId: "cheap", teamName: "Cheap FC" }));
  const alternatives = [
    ...rangePlayers("GK", 2, 101),
    ...rangePlayers("DEF", 5, 110),
    ...rangePlayers("MID", 5, 120),
    ...rangePlayers("FWD", 3, 130)
  ].map((candidate) => ({ ...candidate, price: 6 }));
  const pool = [...cheap, ...alternatives, player("180", "Candidate", "180", "MID", 5, [9])];

  assert.equal(fantasyFitBlockReason(pool.at(-1)!, pool, [], rules), "Budget cannot be completed");
});

test("Fits evaluator reuses the result for equivalent candidates", () => {
  const pool = [
    ...rangePlayers("GK", 2, 1),
    ...rangePlayers("DEF", 5, 10),
    ...rangePlayers("MID", 5, 20),
    ...rangePlayers("FWD", 3, 30),
    player("90", "Equivalent A", "90", "MID", 7, [5]),
    player("91", "Equivalent B", "90", "MID", 7, [5])
  ];
  const evaluator = createFantasyFitEvaluator(pool, [], defaultFantasySquadRules);

  assert.equal(evaluator.reason(pool.at(-2)!), evaluator.reason(pool.at(-1)!));
  assert.equal(evaluator.evaluatedGroups(), 1);
});

test("transfer suggestions improve next round and stay non-negative over horizon", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 100, maxPlayersPerTeam: 3 };
  const out = player("1", "Old Mid", "10", "MID", 6, [4, 4, 4]);
  const goodIn = player("2", "New Mid", "11", "MID", 6, [6, 4, 4]);
  const trapIn = player("3", "Trap Mid", "12", "MID", 6, [7, 1, 1]);
  const suggestions = buildTransferSuggestions({
    pool: [out, goodIn, trapIn],
    selections: [selectionForPlayer(out, 0)],
    rules,
    horizon: 3,
    transferCount: 3
  });

  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].inPlayerId, "2");
  assert.equal(suggestions[0].nextDelta, 2);
  assert.equal(suggestions[0].horizonDelta, 2);
  assert.deepEqual(
    buildTransferSuggestions({
      pool: [out, goodIn, trapIn],
      selections: [selectionForPlayer(out, 0)],
      rules,
      horizon: 3,
      transferCount: 0
    }),
    []
  );
});

test("transfer plans return at least three alternatives when three valid upgrades exist", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 20, maxPlayersPerTeam: 3 };
  const out = player("1", "Old Mid", "10", "MID", 5, [2, 2, 2, 2, 2]);
  const alternatives = [
    player("2", "New Mid A", "11", "MID", 5, [4, 4, 4, 4, 4]),
    player("3", "New Mid B", "12", "MID", 5, [3.8, 3.8, 3.8, 3.8, 3.8]),
    player("4", "New Mid C", "13", "MID", 5, [3.5, 3.5, 3.5, 3.5, 3.5])
  ];

  const plans = buildTransferPlanSuggestions({
    pool: [out, ...alternatives],
    selections: [selectionForPlayer(out, 0)],
    rules,
    horizon: 5,
    transferCount: 1,
    maximumPlans: 3
  });

  assert.equal(plans.length, 3);
  assert.equal(plans.every((plan) => plan.transferCount === 1 && (plan.round1Delta ?? 0) > 0 && (plan.round5Delta ?? 0) > 0), true);
});

test("transfer plans use the selected FO, ALT, or FFO forecast without treating FFO as a multi-round source", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 20, maxPlayersPerTeam: 3 };
  const out = {
    ...player("1", "Current Mid", "10", "MID", 5, [3, 3, 3]),
    alternativeRoundPoints: [7, 7, 7],
    foontasyPoints: 9
  };
  const foUpgrade = {
    ...player("2", "FO Upgrade", "11", "MID", 5, [6, 6, 6]),
    alternativeRoundPoints: [1, 1, 1],
    foontasyPoints: 1
  };
  const altUpgrade = {
    ...player("3", "ALT Upgrade", "12", "MID", 5, [4, 4, 4]),
    alternativeRoundPoints: [10, 10, 10],
    foontasyPoints: 2
  };
  const ffoUpgrade = {
    ...player("4", "FFO Upgrade", "13", "MID", 5, [5, 5, 5]),
    alternativeRoundPoints: [2, 2, 2],
    foontasyPoints: 15
  };
  const base = {
    pool: [out, foUpgrade, altUpgrade, ffoUpgrade],
    selections: [selectionForPlayer(out, 0)],
    rules,
    transferCount: 1,
    maximumPlans: 3
  };

  const foPlans = buildTransferPlanSuggestions({ ...base, forecastSource: "FO", horizon: 3 });
  const altPlans = buildTransferPlanSuggestions({ ...base, forecastSource: "ALT", horizon: 3 });
  const ffoPlans = buildTransferPlanSuggestions({ ...base, forecastSource: "FFO", horizon: 1 });

  assert.equal(foPlans[0]?.forecastSource, "FO");
  assert.equal(foPlans[0]?.moves[0]?.inPlayerId, foUpgrade.playerId);
  assert.equal(foPlans[0]?.captainPlayerId, foUpgrade.playerId);
  assert.equal(altPlans[0]?.forecastSource, "ALT");
  assert.equal(altPlans[0]?.moves[0]?.inPlayerId, altUpgrade.playerId);
  assert.equal(altPlans[0]?.captainPlayerId, altUpgrade.playerId);
  assert.equal(ffoPlans[0]?.forecastSource, "FFO");
  assert.equal(ffoPlans[0]?.moves[0]?.inPlayerId, ffoUpgrade.playerId);
  assert.equal(ffoPlans[0]?.captainPlayerId, ffoUpgrade.playerId);
  assert.equal(ffoPlans[0]?.round3Delta, null);
  assert.equal(ffoPlans[0]?.risks.includes("Foontasy covers only the current round"), true);
  assert.deepEqual(buildTransferPlanSuggestions({ ...base, forecastSource: "FFO", horizon: 3 }), []);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
test("ALT transfer comparisons use available FO for gaps on the existing roster", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 12, maxPlayersPerTeam: 2 };
  const outgoing = { ...player("1", "Current Mid", "10", "MID", 5, [3, 7, 9]), alternativeRoundPoints: [null, 2, 0] };
  const retained = { ...player("2", "Current Def", "20", "DEF", 5, [2, 4, 6]), alternativeRoundPoints: [null, 4, 6] };
  const upgrade = { ...player("3", "Projected starter", "30", "MID", 6, [5, 5, 5]), alternativeRoundPoints: [6, 4, 2] };
  const noAlt = { ...player("4", "FO only", "40", "MID", 5, [20, 20, 20]), alternativeRoundPoints: [null, 20, 20] };
  const noLaterAlt = { ...noAlt, playerId: "5", alternativeRoundPoints: [20, 20, null] };
  const noStart = { ...upgrade, playerId: "6", alternativeRoundPoints: [10, 10, 10], sorareStartChance: null, rotationRisk: null };
  const noBudget = { ...upgrade, playerId: "7", price: 8, alternativeRoundPoints: [9, 9, 9] };
  const pool = [outgoing, retained, upgrade, noAlt, noLaterAlt, noStart, noBudget];
  const input = {
    pool,
    selections: [selectionForPlayer(outgoing, 0), { ...selectionForPlayer(retained, 1), isLocked: true }],
    rules,
    forecastSource: "ALT" as const,
    horizon: 3,
    transferCount: 1,
    freeTransfers: 1,
    paidTransferPointCost: 0
  };
  const plans = buildTransferPlanSuggestions(input, transferTestNow);
  assert.equal(plans.length, 1);
  const [plan] = plans;
  assert.equal(plan.forecastSource, "ALT");
  assert.equal(plan.usesFoForMissingAlt, true);
  assert.deepEqual(plan.moves.map(move => [move.outPlayerId, move.inPlayerId]), [["1", "3"]]);
  assert.equal(plan.round1Delta, 3);
  assert.equal(plan.horizonDelta, 7);
  assert.equal(plan.moves[0].round3Delta, 7);
  assert.equal(plan.bankAfter, 1);
  assert.equal(nextAlternativeFantasyPoints(outgoing), null);
  assert.deepEqual(outgoing.alternativeRoundPoints, [null, 2, 0]);

  const noComparison = pool.map(item => item === retained ? { ...retained, roundPoints: [], predictedFp: null } : item);
  assert.deepEqual(buildTransferPlanSuggestions({ ...input, pool: noComparison }, transferTestNow), []);
});

test("linked transfer plan can fund an upgrade that is invalid as a single move", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 10, maxPlayersPerTeam: 3 };
  const expensiveOut = player("1", "Old Forward", "10", "FWD", 8, [2, 2, 2, 2, 2]);
  const cheapOut = player("2", "Old Mid", "20", "MID", 2, [1, 1, 1, 1, 1]);
  const expensiveIn = player("3", "Premium Forward", "30", "FWD", 9, [5, 5, 5, 5, 5]);
  const cheapIn = player("4", "Budget Mid", "40", "MID", 1, [1.5, 1.5, 1.5, 1.5, 1.5]);

  const plans = buildTransferPlanSuggestions({
    pool: [expensiveOut, cheapOut, expensiveIn, cheapIn],
    selections: [selectionForPlayer(expensiveOut, 0), selectionForPlayer(cheapOut, 1)],
    rules,
    horizon: 5,
    transferCount: 2,
    maximumPlans: 6,
    freeTransfers: 1,
    paidTransferPointCost: 4
  });
  const linked = plans.find((plan) => plan.transferCount === 2);

  assert.ok(linked);
  assert.equal(linked.priceDelta, 0);
  assert.equal(linked.round5Delta, 17.5);
  assert.equal(linked.paidTransferLoss, 4);
  assert.equal(linked.netHorizonDelta, 13.5);
  assert.equal(linked.squadCostAfter, 10);
  assert.equal(linked.bankAfter, 0);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
test("transfer cards compare different packages with the leading transfer count and a budget trade-off", () => {
  const outgoingMid = player("old-mid", "Current mid", "1", "MID", 5, [2, 2, 2]);
  const outgoingFwd = player("old-fwd", "Current forward", "2", "FWD", 5, [2, 2, 2]);
  const premiumMid = player("premium-mid", "Premium mid", "3", "MID", 8, [10, 10, 10]);
  const budgetMid = player("budget-mid", "Budget mid", "4", "MID", 6, [8, 8, 8]);
  const fundingFwd = player("funding-fwd", "Funding forward", "5", "FWD", 2, [4, 4, 4]);
  const input = {
    pool: [outgoingMid, outgoingFwd, premiumMid, budgetMid, fundingFwd],
    selections: [selectionForPlayer(outgoingMid, 0), selectionForPlayer(outgoingFwd, 1)],
    rules: { ...defaultFantasySquadRules, budgetLimit: 11 },
    horizon: 3, transferCount: 2, freeTransfers: 2, paidTransferPointCost: 0
  };
  const plans = buildTransferPlanSuggestions({ ...input, maximumPlans: 2 }, transferTestNow);
  assert.deepEqual(plans.map((plan) => plan.transferCount), [2, 2]);
  assert.deepEqual(plans.map((plan) => plan.moves[0].inPlayerId), [premiumMid.playerId, budgetMid.playerId]);
  assert.deepEqual(plans.map((plan) => plan.bankAfter), [1, 3]);
  assert.deepEqual(plans.map((plan) => plan.round1Delta), [10, 8]);
  assert.equal(buildTransferPlanSuggestions({ ...input, maximumPlans: 1 }, transferTestNow)[0].id, plans[0].id);
});

test("transfer plans put zero-FP starting outfield players ahead of higher raw gains", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 40, maxPlayersPerTeam: 3 };
  const zeroStarter = player("1", "Zero Def", "10", "DEF", 5, [0, 0, 0]);
  const projectedStarter = player("2", "Projected Mid", "20", "MID", 5, [4, 4, 4]);
  const defUpgrade = player("3", "Def Upgrade", "30", "DEF", 5, [4, 4, 4]);
  const midUpgrade = player("4", "Mid Upgrade", "40", "MID", 5, [20, 20, 20]);

  const plans = buildTransferPlanSuggestions({
    pool: [zeroStarter, projectedStarter, defUpgrade, midUpgrade],
    selections: [selectionForPlayer(zeroStarter, 0, true), selectionForPlayer(projectedStarter, 1, true)],
    rules,
    forecastSource: "FO",
    horizon: 3,
    transferCount: 1,
    maximumPlans: 1,
    freeTransfers: 3,
    paidTransferPointCost: 0
  });

  assert.equal(plans.length > 0, true);
  assert.equal(plans[0]?.moves[0]?.outPlayerId, zeroStarter.playerId);
  assert.equal(plans[0]?.priorityReplacementCount, 1);
});

test("partial-roster transfer plans consider only a zero-FP starting goalkeeper", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 30, maxPlayersPerTeam: 3 };
  const zeroStartingGk = player("1", "Zero Starting GK", "10", "GK", 5, [0, 0, 0]);
  const benchGk = player("2", "Bench GK", "20", "GK", 5, [0, 0, 0]);
  const gkUpgrade = player("3", "GK Upgrade", "30", "GK", 5, [5, 5, 5]);
  const zeroPlans = buildTransferPlanSuggestions({
    pool: [zeroStartingGk, benchGk, gkUpgrade],
    selections: [selectionForPlayer(zeroStartingGk, 0, true), selectionForPlayer(benchGk, 1, false)],
    rules,
    forecastSource: "FO",
    horizon: 3,
    transferCount: 1,
    maximumPlans: 3
  });

  assert.equal(zeroPlans.length > 0, true);
  assert.equal(zeroPlans.every((plan) => plan.moves.every((move) => move.outPlayerId === zeroStartingGk.playerId)), true);

  const nonZeroStartingGk = { ...zeroStartingGk, roundPoints: [2, 2, 2], predictedFp: 2 };
  const nonZeroPlans = buildTransferPlanSuggestions({
    pool: [nonZeroStartingGk, benchGk, gkUpgrade],
    selections: [selectionForPlayer(nonZeroStartingGk, 0, true), selectionForPlayer(benchGk, 1, false)],
    rules,
    forecastSource: "FO",
    horizon: 3,
    transferCount: 1,
    maximumPlans: 3
  });

  assert.deepEqual(nonZeroPlans, []);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
test("full-squad plans reserve a place for a projected starter at every provider minimum", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 80 };
  for (const position of ["GK", "DEF", "MID", "FWD"] as const) {
    const minimum = rules.starterPositionLimits[position].min;
    let remainingStarters = minimum - 1;
    const squad = maxFoXiSquad().map((member) => member.positionGroup === position && remainingStarters-- <= 0
      ? { ...member, sorareStartChance: { ...member.sorareStartChance!, percent: 5 } }
      : member);
    const selections = maxFoXiSelections(squad);
    const repair = player("repair", "Projected starter", "repair", position, 5, [0.5, 0.5, 0.5]);
    const majorUpgrade = player("luxury", "Points upgrade", "luxury", position === "MID" ? "FWD" : "MID", 5, [30, 30, 30]);
    const pool = [...squad, repair, majorUpgrade];
    const plans = buildTransferPlanSuggestions({ pool, selections, rules, horizon: 3, transferCount: 1, freeTransfers: 1, paidTransferPointCost: 0 }, transferTestNow);
    const plan = plans[0];
    assert.ok(plan?.selections, position);
    assert.ok(plans.every((entry) => entry.projectedStartingSlotsGained === 1), position);
    assert.deepEqual(plan.startingPositionRepairs, [{ position, before: minimum - 1, after: minimum, minimum }]);
    assert.equal(plan.moves[0].inPlayerId, repair.playerId);
    assert.ok(plan.selections.some((selection) => selection.playerId === repair.playerId && selection.isStarter));
    assert.deepEqual(summarizeFantasySquad(pool, plan.selections, rules, 3).violations, []);
    if (position === "DEF") {
      const cheaper = player("cheaper", "Budget midfielder", "budget", "MID", 4, [24, 24, 24]);
      const options = buildTransferPlanSuggestions({ pool: [...pool, cheaper], selections, rules, horizon: 3, transferCount: 2, maximumPlans: 2,
        freeTransfers: 2, paidTransferPointCost: 0 }, transferTestNow);
      assert.deepEqual(options.map((option) => option.transferCount), [2, 2]);
      assert.ok(options.every((option) => option.projectedStartingSlotsGained === 1));
      assert.ok(options[1].bankAfter > options[0].bankAfter);
      assert.ok(options[1].moves.some((move) => move.inPlayerId === cheaper.playerId));
    }
  }
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
test("an eligible substitute or a different provider minimum can avoid a defender transfer", () => {
  const squad = maxFoXiSquad().map((member) => ["d2", "d3"].includes(member.playerId)
    ? { ...member, sorareStartChance: { ...member.sorareStartChance!, percent: 5 } }
    : member);
  const selections = maxFoXiSelections(squad);
  const repair = player("repair", "Projected defender", "repair", "DEF", 5, [0.5, 0.5, 0.5]);
  const upgrade = player("mid-upgrade", "Points upgrade", "mid-upgrade", "MID", 5, [30, 30, 30]);
  const pool = [...squad, repair, upgrade];
  const rules = { ...defaultFantasySquadRules, budgetLimit: 80 };
  const input = { pool, selections, rules, horizon: 3, transferCount: 1, freeTransfers: 1, paidTransferPointCost: 0 };
  const [withBench] = buildTransferPlanSuggestions(input, transferTestNow);
  assert.equal(withBench.moves[0].inPlayerId, upgrade.playerId);
  assert.ok(withBench.selections?.some((selection) => selection.playerId === "d4" && selection.isStarter));
  assert.equal(withBench.projectedStartingSlotsGained, undefined);
  const lockedBench = selections.map((selection) => selection.playerId === "d4" ? { ...selection, isLocked: true } : selection);
  const [withLock] = buildTransferPlanSuggestions({ ...input, selections: lockedBench }, transferTestNow);
  assert.equal(withLock.moves[0].inPlayerId, repair.playerId);
  assert.ok(withLock.selections?.some((selection) => selection.playerId === "d4" && !selection.isStarter && selection.isLocked));
  const twoDefenders = { ...rules, starterPositionLimits: { ...rules.starterPositionLimits, DEF: { min: 2, max: 5 } } };
  const [withProviderMinimum] = buildTransferPlanSuggestions({ ...input, rules: twoDefenders, selections: lockedBench }, transferTestNow);
  assert.equal(withProviderMinimum.moves[0].inPlayerId, upgrade.playerId);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
test("a free repair can replace a player missing both forecasts, and auto-pick keeps that legal XI", () => {
  const squad = maxFoXiSquad().map((member) => {
    if (member.playerId === "d2") return { ...member, roundPoints: [], predictedFp: null, sorareStartChance: null, rotationRisk: null };
    if (["d3", "d4"].includes(member.playerId)) return { ...member, sorareStartChance: { ...member.sorareStartChance!, percent: 5 } };
    return member;
  });
  const selections = maxFoXiSelections(squad).map((selection) => selection.playerId === "d3" || selection.playerId === "d4"
    ? { ...selection, isLocked: true } : selection);
  const rules = { ...defaultFantasySquadRules, budgetLimit: 80 };
  const repair = player("repair", "Projected defender", "repair", "DEF", 5, [3, 3, 3]);
  const pool = [...squad, repair];
  const transferRound = { offset: 0, kickoffsByTeam: new Map(pool.map((member) => [member.teamId!, [Date.parse(transferKickoff)]])) };
  const input = { pool, selections, rules, horizon: 3, transferRound, freeTransfers: 1, paidTransferPointCost: 4 };
  const [plan] = buildTransferPlanSuggestions({ ...input, transferCount: 1 }, transferTestNow);
  assert.equal(plan.moves[0].outPlayerId, "d2");
  assert.equal(plan.moves[0].round1Delta, null);
  assert.deepEqual(plan.startingPositionRepairs, [{ position: "DEF", before: 2, after: 3, minimum: 3 }]);
  const [paidRepair] = buildTransferPlanSuggestions({ ...input, transferCount: 1, freeTransfers: 0 }, transferTestNow);
  assert.ok((paidRepair.netHorizonDelta ?? 0) > 0);
  assert.deepEqual(buildTransferPlanSuggestions({ ...input, transferCount: 1, freeTransfers: 0, paidTransferPointCost: 10 }, transferTestNow), []);
  const optimized = optimizeFantasySquad({ ...input, maximumTransfers: 1 });
  assert.ok(optimized?.some((selection) => selection.playerId === repair.playerId && selection.isStarter));
  assert.deepEqual(summarizeFantasySquad(pool, optimized!, rules, 3).violations, []);
  assert.equal(countFantasySquadTransfers(selections, optimized!), 1);
});

test("an eligible zero-FP starting goalkeeper stays below field-player transfers", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 40, maxPlayersPerTeam: 3 };
  const zeroStartingGk = player("1", "Zero Starting GK", "10", "GK", 5, [0, 0, 0]);
  const benchGk = player("2", "Bench GK", "20", "GK", 5, [0, 0, 0]);
  const fieldStarter = player("3", "Current Mid", "30", "MID", 5, [3, 3, 3]);
  const gkUpgrade = player("4", "GK Upgrade", "40", "GK", 5, [12, 12, 12]);
  const fieldUpgrade = player("5", "Mid Upgrade", "50", "MID", 5, [4, 4, 4]);
  const plans = buildTransferPlanSuggestions({
    pool: [zeroStartingGk, benchGk, fieldStarter, gkUpgrade, fieldUpgrade],
    selections: [
      selectionForPlayer(zeroStartingGk, 0, true),
      selectionForPlayer(benchGk, 1, false),
      selectionForPlayer(fieldStarter, 2, true)
    ],
    rules,
    forecastSource: "FO",
    horizon: 3,
    transferCount: 1,
    maximumPlans: 3
  });

  assert.equal(plans[0]?.moves[0]?.outPlayerId, fieldStarter.playerId);
});

test("transfer plans ignore bench-only FO upgrades that do not enter the max-FO XI", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 80, maxPlayersPerTeam: 3 };
  const squad = maxFoXiSquad();
  const benchMid = squad.find((item) => item.playerId === "m4")!;
  const luxuryBenchMid = player("luxury-mid", "Luxury Bench Mid", "90", "MID", 5, [3, 3, 3]);
  const starterUpgrade = player("starter-mid", "Starter Mid", "91", "MID", 5, [12, 12, 12]);

  const benchOnlyPlans = buildTransferPlanSuggestions({
    pool: [...squad, luxuryBenchMid],
    selections: maxFoXiSelections(squad),
    rules,
    forecastSource: "FO",
    horizon: 3,
    transferCount: 1,
    maximumPlans: 6,
    freeTransfers: 3,
    paidTransferPointCost: 0
  });
  assert.equal(benchOnlyPlans.some((plan) => plan.moves.some((move) => move.inPlayerId === luxuryBenchMid.playerId)), false);

  const starterPlans = buildTransferPlanSuggestions({
    pool: [...squad, starterUpgrade],
    selections: maxFoXiSelections(squad),
    rules,
    forecastSource: "FO",
    horizon: 3,
    transferCount: 1,
    maximumPlans: 6,
    freeTransfers: 3,
    paidTransferPointCost: 0
  });
  assert.equal(starterPlans.some((plan) => plan.moves.some((move) => move.outPlayerId === benchMid.playerId && move.inPlayerId === starterUpgrade.playerId)), true);
  assert.ok((starterPlans[0]?.round1Delta ?? 0) > 0);
});

test("full-squad optimizer spends leftover budget on the XI, not a luxury bench", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 100, maxPlayersPerTeam: 20 };
  const xi = [
    player("gk-start", "Start GK", "1", "GK", 7, [20, 20, 20]),
    ...Array.from({ length: 4 }, (_, index) => player(`def-${index}`, `Start DEF ${index}`, `1${index}`, "DEF", 7, [20, 20, 20])),
    ...Array.from({ length: 4 }, (_, index) => player(`mid-${index}`, `Start MID ${index}`, `2${index}`, "MID", 7, [20, 20, 20])),
    ...Array.from({ length: 2 }, (_, index) => player(`fwd-${index}`, `Start FWD ${index}`, `3${index}`, "FWD", 7, [20, 20, 20]))
  ];
  const cheapBench = [
    player("gk-bench", "Bench GK", "40", "GK", 2, [1, 1, 1]),
    player("def-bench", "Bench DEF", "41", "DEF", 2, [1, 1, 1]),
    player("mid-bench", "Bench MID", "42", "MID", 2, [1, 1, 1]),
    player("fwd-bench", "Bench FWD", "43", "FWD", 2, [1, 1, 1])
  ];
  const luxuryBenchMid = player("luxury-bench", "Luxury Bench MID", "50", "MID", 8, [12, 12, 12]);
  const optimized = optimizeFantasySquad({
    pool: [...xi, ...cheapBench, luxuryBenchMid],
    rules,
    horizon: 3
  });

  assert.ok(optimized);
  assert.equal(optimized.some((selection) => selection.playerId === luxuryBenchMid.playerId), false);
  assert.equal(optimized.some((selection) => selection.playerId === "mid-bench"), true);
  assert.deepEqual(summarizeFantasySquad([...xi, ...cheapBench, luxuryBenchMid], optimized, rules, 3).violations, []);
});

test("transfer plan recommends the best projected starter as captain after transfers", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 30, maxPlayersPerTeam: 3 };
  const zeroStarter = player("1", "Zero Def", "10", "DEF", 5, [0, 0, 0]);
  const captainCandidate = player("2", "Existing Forward", "20", "FWD", 5, [9, 9, 9]);
  const defUpgrade = player("3", "Def Upgrade", "30", "DEF", 5, [4, 4, 4]);
  const plans = buildTransferPlanSuggestions({
    pool: [zeroStarter, captainCandidate, defUpgrade],
    selections: [selectionForPlayer(zeroStarter, 0, true), selectionForPlayer(captainCandidate, 1, true)],
    rules,
    forecastSource: "FO",
    horizon: 3,
    transferCount: 1,
    maximumPlans: 1
  });

  assert.equal(plans[0]?.captainPlayerId, captainCandidate.playerId);
});

test("transfer plans reject fast-path candidates that break the budget or team cap", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 7, maxPlayersPerTeam: 2 };
  const out = player("1", "Old Mid", "10", "MID", 5, [1, 1, 1, 1, 1]);
  const sameTeamDef = player("2", "Team Def", "20", "DEF", 1, [1, 1, 1, 1, 1]);
  const sameTeamFwd = player("3", "Team Fwd", "20", "FWD", 1, [1, 1, 1, 1, 1]);
  const overBudget = player("4", "Too Expensive", "30", "MID", 8, [9, 9, 9, 9, 9]);
  const overTeamCap = player("5", "Third Team Player", "20", "MID", 5, [8, 8, 8, 8, 8]);
  const valid = player("6", "Valid Upgrade", "40", "MID", 5, [3, 3, 3, 3, 3]);

  const plans = buildTransferPlanSuggestions({
    pool: [out, sameTeamDef, sameTeamFwd, overBudget, overTeamCap, valid],
    selections: [selectionForPlayer(out, 0), selectionForPlayer(sameTeamDef, 1), selectionForPlayer(sameTeamFwd, 2)],
    rules,
    horizon: 5,
    transferCount: 1,
    maximumPlans: 6
  });

  assert.equal(plans.length, 1);
  assert.equal(plans[0].moves[0].inPlayerId, valid.playerId);
});

test("linked transfer recommendations stay below the ten-second beta limit for a 500-player pool", () => {
  const selected = [
    ...rangePlayers("GK", 2, 1),
    ...rangePlayers("DEF", 5, 20),
    ...rangePlayers("MID", 5, 50),
    ...rangePlayers("FWD", 3, 80)
  ].map((value) => ({ ...value, roundPoints: [2, 2, 2, 2, 2], predictedFp: 2 }));
  const extra = Array.from({ length: 485 }, (_, index) => {
    const positions: Array<FantasyPlannerPlayer["positionGroup"]> = ["GK", "DEF", "MID", "FWD"];
    const position = positions[index % positions.length];
    return player(String(1_000 + index), `Candidate ${index}`, String(2_000 + index), position, 5, [3 + (index % 7) / 10, 3, 3, 3, 3]);
  });
  const selections = selected.map((value, index) => {
    const positionIndex = selected.slice(0, index + 1).filter((playerRow) => playerRow.positionGroup === value.positionGroup).length - 1;
    const starter =
      (value.positionGroup === "GK" && positionIndex === 0) ||
      (value.positionGroup === "DEF" && positionIndex < 4) ||
      (value.positionGroup === "MID" && positionIndex < 3) ||
      value.positionGroup === "FWD";
    return selectionForPlayer(value, index, starter);
  });
  const startedAt = performance.now();
  const plans = buildTransferPlanSuggestions({
    pool: [...selected, ...extra],
    selections,
    rules: { ...defaultFantasySquadRules, budgetLimit: 100, maxPlayersPerTeam: 3 },
    horizon: 5,
    transferCount: 3,
    maximumPlans: 6
  });
  const elapsed = performance.now() - startedAt;

  assert.equal(plans.length >= 3, true);
  assert.equal(elapsed < 10_000, true, `transfer recommendations took ${Math.round(elapsed)} ms`);
});

test("transfer limit scales with forecast horizon", () => {
  assert.equal(fantasyTransferLimitForHorizon(1), 3);
  assert.equal(fantasyTransferLimitForHorizon(5), 15);
  assert.equal(fantasyTransferLimitForHorizon(0), 3);
});

test("configured RPL transfer limit remains three regardless of forecast horizon", () => {
  assert.equal(fantasyTransferLimitForHorizon(1, 3), 3);
  assert.equal(fantasyTransferLimitForHorizon(5, 3), 3);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
test("Sports.ru grants three transfers each round while FPL banks unused transfers", () => {
  const sports = fantasyTransferBudget({ transferLimitPerRound: 3, maxBankedTransfers: sportsRuMaxBankedTransfers, paidTransferPointCost: 0 });
  const fpl = fantasyTransferBudget({ transferLimitPerRound: 1, maxBankedTransfers: 5, paidTransferPointCost: 4 });
  assert.deepEqual(sports, { perRound: 3, maxBanked: 3, paidPointCost: 0 });
  assert.equal(openingAvailableTransfers(sports, 6), 3);
  for (const used of [0, 1, 2, 3]) {
    assert.equal(nextBankedTransfers(3, used, sports), 3);
  }
  assert.equal(nextBankedTransfers(2, 0, fpl), 3);
  const baseline = [{ playerId: "a" }, { playerId: "b" }, { playerId: "c" }];
  const rows = availableTransfersByRound({
    baselineSelections: baseline,
    budget: sports,
    openingAvailable: 6,
    roundPlans: [
      { selections: [{ playerId: "a" }, { playerId: "b" }, { playerId: "d" }] },
      { selections: [{ playerId: "a" }, { playerId: "b" }, { playerId: "d" }] },
      { selections: [{ playerId: "e" }, { playerId: "f" }, { playerId: "g" }] },
      { selections: [{ playerId: "e" }, { playerId: "f" }, { playerId: "g" }] }
    ]
  });
  assert.deepEqual(rows, [
    { used: 1, available: 3 },
    { used: 0, available: 3 },
    { used: 3, available: 3 },
    { used: 0, available: 3 }
  ]);
  assert.deepEqual(availableTransfersByRound({
    baselineSelections: baseline,
    budget: fpl,
    openingAvailable: 5,
    roundPlans: [
      { selections: baseline },
      { selections: [{ playerId: "a" }, { playerId: "b" }, { playerId: "d" }] },
      { selections: [{ playerId: "e" }, { playerId: "f" }, { playerId: "g" }] },
      { selections: [{ playerId: "e" }, { playerId: "f" }, { playerId: "g" }] }
    ]
  }), [
    { used: 0, available: 5 },
    { used: 1, available: 5 },
    { used: 3, available: 5 },
    { used: 0, available: 3 }
  ]);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
test("Championship tour 2391 allows six transfers, rejects seven and returns to three without banking", () => {
  const current = { id: "sports-ru:tour:10:2391", startsAt: "2026-10-16T19:00:00.000Z" };
  const next = { id: "sports-ru:tour:11:2392", startsAt: "2026-10-23T19:00:00.000Z" };
  const rules = sportsRuTransferRules(defaultFantasySquadRules, [current, next]);
  const budget = fantasyTransferBudget(rules);
  const baseline = Array.from({ length: 15 }, (_, index) => ({ playerId: String(index) }));
  const changed = (count: number) => baseline.map((selection, index) => index < count ? { playerId: `new-${index}` } : selection);
  assert.equal(openingAvailableTransfers(budget, 3), 6, "legacy opening allowance must not hide the exceptional quota");
  for (const used of [0, 3, 6, 7]) {
    const rows = availableTransfersByRound({ baselineSelections: baseline, budget, roundPlans: [
      { selections: changed(used) }, { selections: baseline }
    ] });
    assert.equal(rows[0].available, 6);
    assert.equal(rows[0].used <= rows[0].available, used <= 6);
    assert.equal(rows[1].available, 3);
  }
  for (const other of [next, { ...current, id: "sports-ru:tour:11:2469" }, { ...current, startsAt: "2027-10-16T19:00:00Z" }]) {
    const normalized = sportsRuTransferRules(rules, [other]);
    assert.equal(openingAvailableTransfers(fantasyTransferBudget(normalized), 6), 3);
    assert.equal(normalized.transferLimitsByRound, undefined, "shifted cached offsets must be discarded");
  }
  const later = fantasyTransferBudget(sportsRuTransferRules(defaultFantasySquadRules, [next, { ...current, id: "sports-ru:tour:11:2391" }]));
  assert.deepEqual(availableTransfersByRound({ baselineSelections: baseline, budget: later, roundPlans: [
    { selections: baseline }, { selections: changed(6) }, { selections: changed(6) }
  ] }).map((row) => row.available), [3, 6, 3]);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
test("Champions League tour 2755 allows six only on its exact deadline and never banks the exception", () => {
  // Sports.ru omits tour two, so the third tour currently has local ordinal two.
  const current = { id: "sports-ru:tour:2:2755", startsAt: "2026-10-20T16:45:00.000Z" };
  const next = { id: "sports-ru:tour:3:2756", startsAt: "2026-11-03T17:45:00.000Z" };
  const rules = sportsRuTransferRules(defaultFantasySquadRules, [current, next]);
  const budget = fantasyTransferBudget(rules);
  const baseline = Array.from({ length: 15 }, (_, index) => ({ playerId: String(index) }));
  const changed = (count: number) => baseline.map((selection, index) => index < count ? { playerId: `new-${index}` } : selection);
  assert.equal(openingAvailableTransfers(budget, 3), 6);
  for (const used of [0, 3, 6, 7]) {
    const rows = availableTransfersByRound({ baselineSelections: baseline, budget, roundPlans: [
      { selections: changed(used) }, { selections: changed(used) }
    ] });
    assert.equal(rows[0].available, 6);
    assert.equal(rows[0].used <= rows[0].available, used <= 6);
    assert.equal(rows[1].available, 3);
  }
  for (const other of [next, { ...current, id: "sports-ru:tour:2:2754" }, { ...current, startsAt: "2027-10-20T16:45:00Z" }]) {
    const normalized = sportsRuTransferRules(rules, [other]);
    assert.equal(openingAvailableTransfers(fantasyTransferBudget(normalized), 6), 3);
    assert.equal(normalized.transferLimitsByRound, undefined);
  }
  const later = fantasyTransferBudget(sportsRuTransferRules(defaultFantasySquadRules, [
    { ...current, id: "sports-ru:tour:1:2753" }, { ...current, id: "sports-ru:tour:3:2755" }, next
  ]));
  assert.deepEqual(availableTransfersByRound({ baselineSelections: baseline, budget: later, roundPlans: [
    { selections: baseline }, { selections: changed(6) }, { selections: changed(6) }
  ] }).map((row) => row.available), [3, 6, 3]);
});

test("forecast horizon accepts only configured options", () => {
  assert.equal(normalizeFantasyHorizon(3, [1, 3, 5, 10]), 3);
  assert.equal(normalizeFantasyHorizon("10", [1, 3, 5, 10]), 10);
  assert.equal(normalizeFantasyHorizon(999, [1, 3, 5, 10]), 5);
  assert.equal(normalizeFantasyHorizon(0, [1, 3, 5, 10]), 5);
  assert.equal(normalizeFantasyHorizon(5, [1, 3], 3), 3);
});

test("transfer counter treats a paired out and in as one move", () => {
  const saved = [{ playerId: "1" }, { playerId: "2" }, { playerId: "3" }];

  assert.equal(countFantasySquadTransfers(saved, [{ playerId: "1" }, { playerId: "2" }, { playerId: "4" }]), 1);
  assert.equal(countFantasySquadTransfers(saved, [{ playerId: "1" }]), 2);
  assert.equal(countFantasySquadTransfers([{ playerId: "1" }], saved), 2);
});

test("next fantasy points fall back to predicted FP when no fixture rounds are loaded", () => {
  assert.equal(nextFantasyPoints(player("1", "No Fixtures", "10", "MID", 5, [])), 0);
  assert.equal(nextFantasyPoints({ ...player("2", "Projected", "10", "MID", 5, []), predictedFp: 6.4 }), 6.4);
});

test("alternative forecasts preserve missing values and sum only available round projections", () => {
  assert.equal(nextAlternativeFantasyPoints({ alternativePredictedFp: null, alternativeRoundPoints: [] }), null);
  assert.equal(nextAlternativeFantasyPoints({ alternativePredictedFp: 4.2, alternativeRoundPoints: [null] }), null);
  assert.equal(nextAlternativeFantasyPoints({ alternativePredictedFp: null, alternativeRoundPoints: [3.1] }), 3.1);
  assert.equal(playerAlternativeHorizonPoints({ alternativePredictedFp: null, alternativeRoundPoints: [3.1, null, 4.2] }, 3), null);
  assert.equal(playerAlternativeHorizonPoints({ alternativePredictedFp: null, alternativeRoundPoints: [] }, 5), null);
});

test("consensus blends primary, alternative and external forecasts", () => {
  const blended = player("1", "Blended Mid", "10", "MID", 8, [6]);
  blended.alternativeRoundPoints = [2];
  blended.foontasyPoints = 10;
  assert.equal(consensusNextFantasyPoints(blended), 5.2);
  assert.equal(consensusNextFantasyPoints(player("2", "Solo Mid", "11", "MID", 8, [4])), 4);

  const mixed = player("3", "Mixed Mid", "12", "MID", 8, [5, 5, 5]);
  mixed.foontasyPoints = 9;
  assert.equal(consensusHorizonFantasyPoints(mixed, 3), 17.4);
  assert.equal(consensusHorizonFantasyPoints(player("4", "Plain Mid", "13", "MID", 8, [2, 3, 4]), 3), 9);
});

test("reliable strategy caps rotation-risk fringe players below safe scorers", () => {
  const safe = player("1", "Safe Mid", "10", "MID", 8, [6]);
  safe.expectedMinutes = 85;
  safe.startProbability = 0.95;
  const fringe = player("2", "Fringe Mid", "11", "MID", 8, [6]);
  fringe.expectedMinutes = 25;
  fringe.startProbability = 0.35;
  assert.ok(fantasySquadStrategyPlayerScore(safe, 3, "reliable") > fantasySquadStrategyPlayerScore(fringe, 3, "reliable"));
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
test("the worker algorithms favour an easy matchup over a higher raw forecast and gate a projected bench player", () => {
  const outgoing = player("1", "Outgoing", "10", "MID", 5, [3]);
  const easy = { ...player("2", "Easy", "20", "MID", 5, [6.1]), priceSource: "SPORTS_RU" as const, fixtureDifficulties: [1], historicalOwnershipPercent: 30 };
  const hard = { ...player("3", "Hard", "30", "MID", 5, [7.2]), priceSource: "SPORTS_RU" as const, fixtureDifficulties: [5] };
  const benched = { ...player("4", "Benched", "40", "MID", 5, [12]), sorareStartChance: { percent: 30, kickoff: transferKickoff, opponent: "Opponent" } };
  const unknown = { ...player("5", "Unknown", "50", "MID", 5, [11]), sorareStartChance: null };
  const positions = ["GK", "DEF", "DEF", "DEF", "DEF", "MID", "MID", "MID", "FWD", "FWD", "GK", "DEF", "MID", "FWD"] as const;
  const incumbents = positions.map((position, index) => player(String(100 + index), position, String(100 + index), position, 5, [index < 10 ? 3 : 1]));
  const pool = [outgoing, ...incumbents, hard, easy, benched, unknown];
  const selections = [outgoing, ...incumbents].map((entry, index) => ({
    ...selectionForPlayer(entry, index, index < 11), isLocked: index !== 0
  }));
  const rules = defaultFantasySquadRules;
  const transferRound = { offset: 0, kickoffsByTeam: null };
  const plans = buildTransferPlanSuggestions({ pool, selections, rules, horizon: 1, transferCount: 1, transferRound });
  assert.deepEqual(plans.map((plan) => plan.moves[0].inPlayerId), ["2", "3"]);
  assert.equal(plans[0].horizonDelta, 3.1);
  assert.equal(plans[1].horizonDelta, 4.2);
  const automatic = optimizeFantasySquad({ pool, selections, rules, horizon: 1, transferRound, maximumTransfers: 1 });
  assert.ok(automatic?.some(({ playerId }) => playerId === "2"));
  const noTransfers = optimizeFantasySquad({ pool, selections, rules, horizon: 1, transferRound, maximumTransfers: 0 });
  assert.ok(noTransfers?.some(({ playerId }) => playerId === "1"));
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
test("the first match after a long RPL break can use club history while an explicit bench forecast wins", () => {
  const day = 86_400_000;
  const kickoff = transferTestNow + 82 * day;
  const lastMatchAt = new Date(transferTestNow - 3 * day);
  const history = Array.from({ length: 10 }, (_, index) => ({
    matchId: String(index + 1), matchDate: new Date(+lastMatchAt - index * 6 * day), started: index < 8
  }));
  const rotationRisk = calculateRotationRisk({ history, lastPlayedAt: lastMatchAt, kickoffAt: new Date(kickoff),
    observedAt: new Date(transferTestNow) });
  const candidate = {
    ...player("150", "Regular", "10", "MID", 5, [6, 6]), priceSource: "SPORTS_RU" as const, expectedMinutes: 71,
    rotationRisk, sorareStartChance: null, clubStartHistory: { lastMatchAt: lastMatchAt.toISOString(), startsLastTen: 8 }
  };
  const first = { offset: 0, kickoffsByTeam: new Map([["10", [kickoff]]]) };
  const later = { offset: 1, kickoffsByTeam: new Map([["10", [kickoff + 7 * day]]]) };
  assert.deepEqual(fantasyTransferStart(candidate, first, transferTestNow), { source: "CLUB_HISTORY", startsLastTen: 8 });
  assert.equal(fantasyTransferStart(candidate, later, transferTestNow), null);
  assert.equal(fantasyTransferStart({ ...candidate, expectedMinutes: 45 }, first, transferTestNow), null);
  assert.equal(fantasyTransferStart({ ...candidate, clubStartHistory: null }, first, transferTestNow), null);
  const published = { kickoff: new Date(kickoff).toISOString(), opponent: "Opponent" };
  assert.equal(fantasyTransferStart({ ...candidate, sorareStartChance: { ...published, percent: 45 } }, first, transferTestNow), null);
  assert.deepEqual(fantasyTransferStart({ ...candidate, sorareStartChance: { ...published, percent: 80 } }, first, transferTestNow),
    { source: "SORAREINSIDE", percent: 80 });
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
test("start evidence is fixture-specific and missing ranking inputs are neutral", () => {
  const candidate = player("11", "Candidate", "10", "MID", 5, [5, 5]);
  const history = Array.from({ length: 5 }, (_, i) => ({
    matchId: String(i + 1), matchDate: new Date(transferTestNow - (i + 5) * 86_400_000), started: i !== 4
  }));
  const rotationRisk = calculateRotationRisk({ history, lastPlayedAt: history[0].matchDate,
    kickoffAt: transferKickoff, observedAt: new Date(transferTestNow) });
  const fresh = { ...candidate, rotationRisk, expectedMinutes: 65,
    sorareStartChance: { percent: 40, kickoff: transferKickoff, opponent: "Opponent" } };
  const first = { offset: 0, kickoffsByTeam: new Map([["10", [+new Date(transferKickoff)]]]) };
  const following = { offset: 1, kickoffsByTeam: new Map([["10", [+new Date(transferKickoff) + 86_400_000]]]) };
  assert.equal(fantasyTransferStart(fresh, first, transferTestNow), null);
  assert.deepEqual(fantasyTransferStart(fresh, following, transferTestNow), { source: "HISTORY", starts: 4, observedLineups: 5 });
  assert.equal(fantasyTransferStart(fresh, { ...following, kickoffsByTeam: new Map() }, transferTestNow), null);
  assert.equal(fantasyTransferStart({ ...fresh, rotationRisk: null }, following, transferTestNow), null);
  assert.equal(fantasyTransferStart(fresh, following, Date.parse(rotationRisk.expiresAt)), null);
  assert.deepEqual(fantasyTransferRankingFactors(candidate, 2), { ownership: 1, historicalOwnership: 1, matchup: 1 });
  const rated = fantasyTransferRankingFactors({ ...candidate, ownershipPercent: 0, forecastConfidence: 1,
    historicalOwnershipPercent: 100, fixtureDifficulties: [1, 5] }, 2);
  assert.deepEqual(rated, { ownership: 1.03, historicalOwnership: 1.02, matchup: 1.04 });
  const measuredInputs = { ...candidate, priceSource: "SPORTS_RU" as const, ownershipPercent: 0, forecastConfidence: 1,
    historicalOwnershipPercent: 100, fixtureDifficulties: [1, 5] };
  assert.deepEqual(fantasyTransferRankingFactors(measuredInputs, 2), { ownership: 1.02, historicalOwnership: 1, matchup: 1.1 });
  assert.equal(fantasyTransferRankingFactors(measuredInputs, 1).matchup, 1.2);
  assert.equal(fantasyTransferRankingFactors({ ...measuredInputs, fixtureDifficulties: [5] }, 1).matchup, 0.8);
  assert.deepEqual(fantasyTransferRankingFactors({ ...measuredInputs, priceSource: "FPL" }, 2), rated);
});

test("upside strategy prefers the same-total option with the higher ceiling", () => {
  const steady = player("1", "Steady Fwd", "10", "FWD", 9, [8, 8, 8]);
  const spiky = player("2", "Spiky Fwd", "11", "FWD", 9, [16, 4, 4]);
  assert.equal(fantasySquadStrategyPlayerScore(steady, 3, "balanced"), fantasySquadStrategyPlayerScore(spiky, 3, "balanced"));
  assert.ok(fantasySquadStrategyPlayerScore(spiky, 3, "upside") > fantasySquadStrategyPlayerScore(steady, 3, "upside"));
});

test("transfer candidates break score ties toward confident low-owned differentials", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 40, maxPlayersPerTeam: 3 };
  const outgoingMid = player("1", "Current Mid", "10", "MID", 5, [2, 2, 2]);
  const templatePick = { ...player("2", "Template Mid", "20", "MID", 5, [6, 6, 6]), forecastConfidence: 0.9, ownershipPercent: 60 };
  const differentialPick = { ...player("3", "Differential Mid", "30", "MID", 5, [6, 6, 6]), forecastConfidence: 0.9, ownershipPercent: 6 };

  const plans = buildTransferPlanSuggestions({
    pool: [outgoingMid, templatePick, differentialPick],
    selections: [selectionForPlayer(outgoingMid, 0, true)],
    rules,
    forecastSource: "FO",
    horizon: 3,
    transferCount: 1,
    maximumPlans: 1
  });

  assert.equal(plans[0]?.moves[0]?.inPlayerId, differentialPick.playerId);
  assert.equal(plans[0]?.reason.includes("low-owned differential pick"), true);
});

test("captain suggestion breaks next-round ties by ceiling volatility", () => {
  const rules = { ...defaultFantasySquadRules, budgetLimit: 40, maxPlayersPerTeam: 3 };
  const zeroStarter = player("1", "Zero Def", "10", "DEF", 5, [0, 0, 0]);
  const flatForward = player("2", "Flat Fwd", "20", "FWD", 5, [8, 8, 8]);
  const spikyForward = player("3", "Spiky Fwd", "30", "FWD", 5, [16, 4, 4]);
  const defUpgrade = player("4", "Def Upgrade", "40", "DEF", 5, [4, 4, 4]);

  const plans = buildTransferPlanSuggestions({
    pool: [zeroStarter, flatForward, spikyForward, defUpgrade],
    selections: [
      selectionForPlayer(zeroStarter, 0, true),
      selectionForPlayer(flatForward, 1, true),
      selectionForPlayer(spikyForward, 2, true)
    ],
    rules,
    forecastSource: "FO",
    horizon: 3,
    transferCount: 1,
    maximumPlans: 1
  });

  assert.equal(plans[0]?.captainPlayerId, spikyForward.playerId);
});

test("position normalizer accepts Sports.ru labels", () => {  assert.equal(normalizeFantasyPosition("\u0432\u0440"), "GK");
  assert.equal(normalizeFantasyPosition("\u0412\u0420\u0422"), "GK");
  assert.equal(normalizeFantasyPosition("\u0412\u0440\u0430\u0442\u0430\u0440\u0438"), "GK");
  assert.equal(normalizeFantasyPosition("\u0437\u0430\u0449"), "DEF");
  assert.equal(normalizeFantasyPosition("\u0417\u0429"), "DEF");
  assert.equal(normalizeFantasyPosition("\u043f\u0437"), "MID");
  assert.equal(normalizeFantasyPosition("\u041f"), "MID");
  assert.equal(normalizeFantasyPosition("\u043d\u0430\u043f"), "FWD");
  assert.equal(normalizeFantasyPosition("\u041d\u0430\u043f\u0430\u0434\u0430\u044e\u0449\u0438\u0435"), "FWD");
  assert.equal(normalizeFantasyPosition("CB,LB"), "DEF");
  assert.equal(normalizeFantasyPosition("CDM,CM,CAM"), "MID");
  assert.equal(normalizeFantasyPosition("ST,CAM"), "FWD");
  assert.equal(normalizeFantasyPosition("GK"), "GK");
});

function player(
  id: string,
  name: string,
  teamId: string,
  positionGroup: FantasyPlannerPlayer["positionGroup"],
  price: number,
  roundPoints: number[]
): FantasyPlannerPlayer {
  return {
    id,
    playerId: id,
    teamId,
    name,
    teamName: `Team ${teamId}`,
    leagueName: "League",
    position: positionGroup,
    positionGroup,
    price,
    priceSource: "ESTIMATED",
    predictedFp: roundPoints[0] ?? null,
    valueScore: 1,
    roundPoints,
    fixtures: roundPoints.map(() => "H Opponent"),
    rotationRisk: transferRotationRisk,
    sorareStartChance: { percent: 85, kickoff: transferKickoff, opponent: "Opponent" },
    fixtureDifficulties: []
  };
}

function rangePlayers(positionGroup: FantasyPlannerPlayer["positionGroup"], count: number, startId: number) {
  return Array.from({ length: count }, (_, index) => {
    const id = String(startId + index);
    return player(id, `${positionGroup} ${index + 1}`, id, positionGroup, 5, [1]);
  });
}

function maxFoXiSquad() {
  return [
    player("g0", "Start GK", "g0", "GK", 5, [6, 6, 6]),
    player("g1", "Bench GK", "g1", "GK", 5, [1, 1, 1]),
    player("d0", "DEF 0", "d0", "DEF", 5, [8, 8, 8]),
    player("d1", "DEF 1", "d1", "DEF", 5, [8, 8, 8]),
    player("d2", "DEF 2", "d2", "DEF", 5, [8, 8, 8]),
    player("d3", "DEF 3", "d3", "DEF", 5, [8, 8, 8]),
    player("d4", "DEF 4", "d4", "DEF", 5, [1, 1, 1]),
    player("m0", "MID 0", "m0", "MID", 5, [8, 8, 8]),
    player("m1", "MID 1", "m1", "MID", 5, [8, 8, 8]),
    player("m2", "MID 2", "m2", "MID", 5, [8, 8, 8]),
    player("m3", "MID 3", "m3", "MID", 5, [8, 8, 8]),
    player("m4", "MID 4", "m4", "MID", 5, [1, 1, 1]),
    player("f0", "FWD 0", "f0", "FWD", 5, [8, 8, 8]),
    player("f1", "FWD 1", "f1", "FWD", 5, [8, 8, 8]),
    player("f2", "FWD 2", "f2", "FWD", 5, [1, 1, 1])
  ];
}

function maxFoXiSelections(squad: FantasyPlannerPlayer[]) {
  const starterIds = new Set(["g0", "d0", "d1", "d2", "d3", "m0", "m1", "m2", "m3", "f0", "f1"]);
  return squad.map((item, index) => selectionForPlayer(item, index, starterIds.has(item.playerId)));
}
