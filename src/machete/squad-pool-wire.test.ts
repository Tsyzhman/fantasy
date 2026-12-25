/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import assert from "node:assert/strict";
import test from "node:test";
import { encodePool, decodePool } from "./squad-pool-wire";
import { sameSnapshotMembers } from "./squad-snapshot-read";

test("column layout preserves nulls, missing fields, nested values, types and order", () => {
  const players = Array.from({ length: 240 }, (_, i) => ({ playerId: String(i), name: "Игрок",
    price: i % 2 ? 0 : null, valid: false, forecast: { data: [1, null] }, ...(i % 3 === 0 ? { role: "MID" } : {}) }));
  const encoded = JSON.stringify(encodePool(players as unknown as Parameters<typeof encodePool>[0]));
  assert.deepEqual(decodePool(JSON.parse(encoded)), players);
  assert.ok(encoded.length < 0.75 * JSON.stringify(players).length);
  assert.throws(() => decodePool({ columns: [], rows: [[1]] }), /INVALID/);
});

test("snapshot identity checks both sides including duplicate IDs and RPL additions", () => {
  const set = new Set(["1", "2"]);
  assert.equal(sameSnapshotMembers(set, ["2", "1"]), true);
  assert.equal(sameSnapshotMembers(set, ["2", "2"]), false);
  assert.equal(sameSnapshotMembers(set, ["1", "3"]), false);
  assert.equal(sameSnapshotMembers(set, ["1", "2", "2506256", "2506259", "2506261"]), false);
});

test("v2 dictionaries preserve partial metrics and differing fixture arrays without retaining a previous response", () => {
  const players = Array.from({ length: 240 }, (_, i) => ({
    playerId: String(i), fixtures: ["A", i % 2 ? "B" : "C"], fixtureKickoffsByRound: [[null, "2026"], []],
    historicalStats: { xa: i, saves: null, xgot: undefined }, forecastRisks: [],
    rotationRisk: i % 4 ? { value: 0, reasons: ["a"], windows: { past: [] } } : null,
    projectionListMetrics: i % 5 ? { expectedGoals: i, minutes: null } : {},
    opponentAttackAdjustment: null, roundPoints: [i, null]
  })) as unknown as Parameters<typeof encodePool>[0];
  const v1 = encodePool(players);
  const wire = JSON.stringify(encodePool(players, true));
  assert.deepEqual(decodePool(JSON.parse(wire)), JSON.parse(JSON.stringify(players)));
  assert.ok(wire.length < JSON.stringify(v1).length * 0.6);
  assert.equal(encodePool([], true).nested?.arrays.length, 0);
  assert.equal(v1.nested, undefined);
  const malformed = JSON.parse(wire);
  malformed.nested.arrays = [];
  assert.throws(() => decodePool(malformed), /INVALID_POOL_ARRAY/);
  const badShape = JSON.parse(wire);
  badShape.nested.columns = [];
  assert.throws(() => decodePool(badShape), /INVALID_POOL_ROW/);
});
