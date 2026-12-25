/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#api */
import test from "node:test";
import assert from "node:assert/strict";
import { unknown, type KhlPlayer } from "./contracts";
import { packKhlPool, unpackKhlPool } from "./player-pool-wire";

const empty = unknown<number>("Нет данных");
const base: KhlPlayer = {
  contestId: "c", id: "p", playerId: null, name: "Player", position: "G", clubId: "t", clubName: "Team",
  price: empty, priceDelta: null, priceRevision: 1, providerLock: unknown("Нет"), injury: unknown("Нет"),
  toiSeconds: empty, ppToiSeconds: empty, pkToiSeconds: empty, officialFp: empty, ep: empty, ixg: empty,
  saves: empty, goalsAgainst: empty, fixtures: [{
    id: "m", weekId: "w", startsAt: "2026-01-02T10:00:00Z", status: "CANCELLED", opponent: "Other", startProbability: empty
  }]
};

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
