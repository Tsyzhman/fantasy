/** @spec spec://common/structure#root */
import assert from "node:assert/strict";
import test from "node:test";
import { isFplSnapshotFresh, fplRequiredSnapshotAt } from "./fpl-schedule";

test("FPL uses the last due Moscow slot through evening and midnight, even across a year", () => {
  const at = new Date("2026-12-31T04:00:00Z");
  for (const time of ["2026-12-31T04:00Z", "2026-12-31T16:16Z", "2026-12-31T20:59Z", "2027-01-01T04:00Z", "2027-01-01T05:59:59Z"]) {
    assert.equal(isFplSnapshotFresh(at, new Date(time)), true, time);
  }
  const now = new Date("2027-01-01T06:00:00Z");
  assert.equal(fplRequiredSnapshotAt(now).toISOString(), "2027-01-01T04:00:00.000Z");
  assert.equal(isFplSnapshotFresh(new Date("2027-01-01T03:59Z"), now), false);
  assert.equal(isFplSnapshotFresh(new Date("2027-01-01T04:00Z"), now), true);
  assert.equal(isFplSnapshotFresh(new Date(+now + 1), now), false);
  assert.equal(isFplSnapshotFresh(null, now), false);
});
