import assert from "node:assert/strict";
import test from "node:test";

import { nextFplPriceSyncAt } from "./fpl-price-sync-scheduler";
import { fplSnapshotKey } from "./fpl-price-sync";

test("FPL prices refresh at 07:00 Moscow once per day in both seasons", () => {
  for (const month of ["07", "12"]) {
    const day = "2026-" + month + "-12";
    assert.equal(nextFplPriceSyncAt(new Date(day + "T03:59:59Z")).slotKey, day + "-0700");
    assert.equal(nextFplPriceSyncAt(new Date(day + "T04:00:00Z")).runAt.toISOString(), "2026-" + month + "-13T04:00:00.000Z");
  }
});

test("FPL snapshot keys are idempotent for a London wall-clock slot", () => {
  assert.equal(fplSnapshotKey(new Date("2026-08-12T10:30:00Z")), "2026-08-12-0001");
  assert.equal(fplSnapshotKey(new Date("2026-08-12T11:00:00Z")), "2026-08-12-0001");
  assert.equal(fplSnapshotKey(new Date("2026-08-12T11:01:00Z")), "2026-08-12-1201");
  assert.equal(fplSnapshotKey(new Date("2026-08-12T22:59:00Z")), "2026-08-12-1201");
  assert.equal(fplSnapshotKey(new Date("2026-08-12T22:00:00Z")), "2026-08-12-1201");
  assert.equal(fplSnapshotKey(new Date("2026-08-12T23:00:00Z")), "2026-08-12-1201");
  assert.equal(fplSnapshotKey(new Date("2026-08-12T23:01:00Z")), "2026-08-13-0001");
});
