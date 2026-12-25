/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api */
import test from "node:test";
import assert from "node:assert/strict";
import { playerStatFields, unknown, type KhlPlayer } from "./contracts";
import { packKhlPool, unpackKhlPool, parseInitialPool, serializeInitialPool } from "./player-pool-wire";
import { expandWindow, packWindowChanges } from "./player-windows";

const empty = unknown<number>("Нет данных");
const base: KhlPlayer = {
  contestId: "c", id: "p", playerId: null, name: "Player", position: "G", clubId: "t", clubName: "Team",
  price: empty, priceDelta: null, priceRevision: 1, providerLock: unknown("Нет"), injury: unknown("Нет"),
  toiSeconds: empty, ppToiSeconds: empty, pkToiSeconds: empty, officialFp: empty, ep: empty, ixg: empty,
  saves: empty, goalsAgainst: empty, fixtures: [{
    id: "m", weekId: "w", startsAt: "2026-01-02T10:00:00Z", status: "CANCELLED", opponent: "Other", startProbability: empty
  }]
};

// @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api
test("history changes retain observations and reject torn snapshots", () => {
  const recent = { ...base, officialFp: { ...empty, value: 0, knownGames: 3, totalGames: 5 } };
  const older = { ...base, officialFp: { ...empty, source: "KHL", value: 0, knownGames: 5, totalGames: 10 } };
  const changes = JSON.parse(JSON.stringify(packWindowChanges([recent], 5, { 5: [], 10: [older], 20: [base] }, "c", 2)));
  const [restored] = expandWindow([recent], 10, changes, "c", 2);
  assert.deepEqual(restored, older);
  assert.equal(restored.fixtures, recent.fixtures);
  assert.deepEqual(expandWindow([recent], 20, changes, "c", 2), [base]);
  assert.throws(() => expandWindow([recent], 10, changes, "c", 3), /INVALID/);
  assert.throws(() => expandWindow([recent], 10, changes, "other", 2), /INVALID/);
  assert.throws(() => expandWindow([{ ...recent, id: "other" }], 10, changes, "c", 2), /SCOPE/);
  changes.windows[10][0][0][1] = -1;
  assert.throws(() => expandWindow([recent], 10, changes, "c", 2), /REFERENCE/);
});

test("KHL packing retains null, zero, coverage, provenance, match changes and absent optional stats", () => {
  const fact = { value: 0, quality: "FACT" as const, source: "KHL", asOf: "2026-01-01", knownGames: 0 };
  const rows = [base, { ...base, id: "other", goals: fact, saves: { ...fact, knownGames: 1 },
    assists: { ...fact, source: "OTHER" }, ep: { ...fact, asOf: "2026-01-02" },
    fixtures: [...base.fixtures, { ...base.fixtures[0], id: "m2", expectedPoints: fact }] }];
  const packed = packKhlPool(rows);
  assert.equal(packed.fixtures.length, 2);
  assert.deepEqual(unpackKhlPool(JSON.parse(JSON.stringify(packed)), "c"), rows);
  assert.deepEqual(unpackKhlPool(packKhlPool([]), "c"), []);
});

test("dictionaries are response-local and bounded when each fact is different", () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    ...base, id: String(i), price: unknown<number>("p" + i), saves: unknown<number>("s" + i), ep: unknown<number>("e" + i)
  }));
  const packed = packKhlPool(rows);
  assert.equal(packed.facts.length, 2048);
  assert.deepEqual(unpackKhlPool(packed, "c"), rows);
  assert.ok(packKhlPool([base]).facts.length < 10);
});

test("invalid references, a mixed contest or repeated IDs cannot replace the pool", () => {
  assert.throws(() => unpackKhlPool(packKhlPool([base, base]), "c"), /SCOPE/);
  assert.throws(() => unpackKhlPool(packKhlPool([base]), "another"), /SCOPE/);
  const packed = packKhlPool([base]);
  packed.rows[0].fixtures = [-1];
  assert.throws(() => unpackKhlPool(packed, "c"), /REFERENCE/);
});

// @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api
test("initial markup is lossless with mixed seasons, zeros, unknown totals and optional columns", () => {
  const totals = Object.fromEntries(playerStatFields.map((k, i) =>
    [k, { value: i === 3 ? null : i, knownGames: i === 3 ? 0 : 1 }])) as NonNullable<KhlPlayer["seasonStats"]>["totals"];
  const pool = [base, { ...base, id: "b", seasonStats: { games: 1, asOf: null, totals }, goals: empty }];
  const encoded = serializeInitialPool(pool);
  assert.deepEqual(parseInitialPool(encoded, "c"), pool);
  assert.deepEqual(parseInitialPool(serializeInitialPool([]), "c"), []);
  assert.throws(() => parseInitialPool(encoded, "d"), /SCOPE/);
  const data = JSON.parse(encoded);
  data.rows.rows[0].pop();
  assert.throws(() => parseInitialPool(JSON.stringify(data), "c"), /COLUMNS/);
});

// @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api
test("selected-window columns preserve optional values, source order and zeroes across JSON", () => {
  for (const size of [5, 10, 20] as const) {
    const observation = { value: 0, quality: "FACT" as const, source: "first,second",
      knownGames: 2, totalGames: 4, asOf: "2026-03-15T12:34:56.789Z" };
    const players = [base, { ...base, id: "p2", goals: observation, blockedShots: { ...empty, knownGames: 0, totalGames: 4 } }];
    const scope = { contestId: "c", size, revision: 5 };
    const packed = JSON.parse(JSON.stringify(packKhlPool(players, scope)));
    assert.deepEqual(unpackKhlPool(packed, "c", scope), players);
    assert.deepEqual(unpackKhlPool(packKhlPool(players), "c", scope), players);
    assert.throws(() => unpackKhlPool(packed, "c", { ...scope, revision: 6 }), /KHL_WINDOW/);
    assert.throws(() => unpackKhlPool(packed, "c", { ...scope, size: size === 5 ? 10 : 5 }), /KHL_WINDOW/);
    packed.history.changes.ids.reverse();
    assert.throws(() => unpackKhlPool(packed, "c", scope), /KHL_WINDOW/);
  }
});
