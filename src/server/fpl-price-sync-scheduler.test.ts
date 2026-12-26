import assert from "node:assert/strict";
import test from "node:test";

import { FplPublicClient } from "@/lib/providers/fpl";
import { nextFplPriceSyncAt, runFplPriceSyncNow, startFplPriceSyncScheduler } from "./fpl-price-sync-scheduler";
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

/** @spec spec://modules/telegram/INFRA-005-deadline-pipeline#pipeline
 * @spec spec://common/INFRA-006-continuous-deployment#runtime */
test("the 07:00 Moscow FPL pass survives a manual refresh crossing its slot", async t => {
  const keys = ["FPL_ENABLED", "FPL_PRICE_SYNC_ENABLED", "WEB_SCHEDULER_ACTIVATION_PATH"];
  const env = keys.map(key => [key, process.env[key]] as const);
  const runtime = globalThis as typeof globalThis & { fplPriceSyncScheduler?: unknown };
  const prior = runtime.fplPriceSyncScheduler;
  t.after(() => {
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (prior === undefined) delete runtime.fplPriceSyncScheduler; else runtime.fplPriceSyncScheduler = prior;
  });
  for (const key of keys) delete process.env[key];
  delete runtime.fplPriceSyncScheduler;
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-27T03:59:59.600Z") });
  const timers: { callback: () => Promise<void>; delay: number }[] = [];
  t.mock.method(globalThis, "setTimeout", (callback: () => Promise<void>, delay: number) => {
    timers.push({ callback, delay });
    return { unref() {} };
  });
  let release!: () => void;
  const manual = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  t.mock.method(FplPublicClient.prototype, "getBootstrap", async () => {
    if (++requests === 1) await manual;
    throw Error("offline test");
  });
  t.mock.method(console, "error", () => undefined);
  startFplPriceSyncScheduler();
  startFplPriceSyncScheduler();
  assert.deepEqual(timers.map(timer => timer.delay), [400]);
  const first = runFplPriceSyncNow("MANUAL");
  t.mock.timers.tick(400);
  const scheduled = timers[0].callback();
  assert.equal((await runFplPriceSyncNow("MANUAL")).started, false);
  assert.equal(requests, 1);
  release();
  assert.equal((await first).started, true);
  await scheduled;
  assert.equal(requests, 2);
  assert.deepEqual(timers.map(timer => timer.delay), [400, 86_400_000]);
});
