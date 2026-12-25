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
