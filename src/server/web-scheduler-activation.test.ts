/** @spec spec://common/INFRA-006-continuous-deployment#runtime */
import assert from "node:assert/strict";
import test from "node:test";

import {
  runManualWebSync, runWebSync, scheduleWebSync, startWebSchedulersWhenActivated, type WebSyncState
} from "./web-scheduler-activation";

function pendingChecks() {
  const callbacks: Array<() => void> = [];
  let unreferenced = 0;
  const timer = { unref: () => { unreferenced += 1; } } as unknown as ReturnType<typeof setTimeout>;
  return {
    callbacks,
    timer,
    schedule: (callback: () => void) => { callbacks.push(callback); return timer; },
    unreferenced: () => unreferenced
  };
}

test("candidate web defers its schedules until its exact commit is activated, then starts once", () => {
  const pending = pendingChecks();
  let activeCommit = "previous-release";
  let starts = 0;
  startWebSchedulersWhenActivated(async () => { starts += 1; }, {
    path: "/run/activation", commit: "candidate-release", read: () => activeCommit, schedule: pending.schedule
  });
  assert.equal(starts, 0);
  assert.equal(pending.unreferenced(), 1);
  activeCommit = "candidate-release\n";
  pending.callbacks[0]();
  pending.callbacks[0]();
  assert.equal(starts, 1);
  assert.equal(pending.callbacks.length, 1);
});

test("missing activation file keeps candidate schedules idle until the file appears", () => {
  const pending = pendingChecks();
  let fileExists = false;
  let starts = 0;
  startWebSchedulersWhenActivated(async () => { starts += 1; }, {
    path: "/run/activation", commit: "candidate-release", schedule: pending.schedule,
    read: () => { if (!fileExists) throw new Error("ENOENT"); return "candidate-release"; }
  });
  assert.equal(starts, 0);
  fileExists = true;
  pending.callbacks[0]();
  assert.equal(starts, 1);
});

test("cancelling an idle candidate clears its timer and prevents late activation", () => {
  const pending = pendingChecks();
  let activeCommit = "";
  let starts = 0;
  let cleared = false;
  const cancel = startWebSchedulersWhenActivated(async () => { starts += 1; }, {
    path: "/run/activation", commit: "candidate-release", read: () => activeCommit, schedule: pending.schedule,
    clear: (timer) => { assert.equal(timer, pending.timer); cleared = true; }
  });
  cancel();
  activeCommit = "candidate-release";
  pending.callbacks[0]();
  assert.equal(cleared, true);
  assert.equal(starts, 0);
});

test("web without a rollout activation file retains immediate schedule startup", () => {
  let starts = 0;
  startWebSchedulersWhenActivated(async () => { starts += 1; }, { path: "" });
  assert.equal(starts, 1);
});

test("manual web sync never starts during drain and rechecks ownership on every request", async () => {
  let calls = 0;
  const result = { started: true, rows: 11 };
  const run = async () => { calls += 1; return result; };
  let content = "";
  const gate = { path: "/run/activation", commit: "candidate-release", read: () => content };
  for (content of ["", "previous-release", "candidate-release-extra"]) {
    assert.deepEqual(await runManualWebSync(run, gate), { started: false });
  }
  content = "candidate-release\n";
  assert.deepEqual(await runManualWebSync(run, { ...gate, commit: "" }), { started: false });
  assert.deepEqual(await runManualWebSync(run, { ...gate, read: () => { throw new Error("EACCES"); } }), { started: false });
  assert.equal(calls, 0);
  assert.equal(await runManualWebSync(run, gate), result);
  content = "";
  assert.deepEqual(await runManualWebSync(run, gate), { started: false });
  assert.equal(calls, 1);
});

test("manual sync without an activation path preserves the scheduler result and errors", async () => {
  const options = { path: "", read: () => assert.fail("no file is configured") };
  const busy = { started: false };
  assert.equal(await runManualWebSync(async () => busy, options), busy);
  await assert.rejects(runManualWebSync(async () => { throw new Error("sync failed"); }, options), /sync failed/);
});

test("failed scheduler initialization retries only on the active release, then starts once", async () => {
  const pending = pendingChecks();
  let active = "release";
  let calls = 0, errors = 0;
  startWebSchedulersWhenActivated(async () => {
    if (++calls === 1) throw Error("module load");
  }, { path: "activation", commit: "release", read: () => active, schedule: pending.schedule,
    onError: () => { errors++; } });
  await Promise.resolve();
  assert.equal(errors, 1);
  assert.equal(pending.unreferenced(), 1);
  active = "";
  pending.callbacks[0]();
  assert.equal(calls, 1);
  active = "release";
  pending.callbacks[1]();
  pending.callbacks[1]();
  assert.equal(calls, 2);
  assert.equal(pending.callbacks.length, 2);
});

/** @spec spec://common/INFRA-006-continuous-deployment#runtime */
test("one scheduled pass waits for manual work, blocks late requests and releases even on failure", async () => {
  const state: WebSyncState = { started: true };
  const gate = { path: "" };
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const events: string[] = [];
  const manual = runWebSync(state, "lineups", "MANUAL", async () => {
    events.push("one source");
    await wait;
    throw new Error("manual failure");
  }, gate);
  const scheduled = runWebSync(state, "lineups", "SCHEDULED", async () => {
    events.push("all sources");
    assert.equal(await runWebSync(state, "lineups", "SCHEDULED", async () => "duplicate", gate), undefined);
    throw new Error("scheduled failure");
  }, gate);
  for (const trigger of ["MANUAL", "STARTUP", "SCHEDULED"] as const) {
    assert.equal(await runWebSync(state, "lineups", trigger, async () => "duplicate", gate), undefined);
  }
  assert.deepEqual(events, ["one source"]);
  const finished = Promise.all([assert.rejects(manual, /manual failure/), assert.rejects(scheduled, /scheduled failure/)]);
  release();
  await finished;
  assert.deepEqual(events, ["one source", "all sources"]);
  assert.equal(await runWebSync(state, "lineups", "MANUAL", async () => "available", gate), "available");
});

test("drain invalidates the waiting slot, while the new owner has an independent schedule", async () => {
  const old: WebSyncState = { started: true }, next: WebSyncState = { started: true };
  let owner = "old";
  const activation = { path: "activation", commit: "old", read: () => owner };
  let finish!: () => void;
  const manual = runWebSync(old, "fpl", "MANUAL", () => new Promise<void>(resolve => { finish = resolve; }), activation);
  let runs = 0;
  const run = async () => ++runs;
  const scheduled = runWebSync(old, "fpl", "SCHEDULED", run, activation);
  owner = "";
  finish();
  await manual;
  assert.equal(await scheduled, undefined);
  owner = "next";
  assert.equal(await runWebSync(old, "fpl", "SCHEDULED", run, activation), undefined);
  assert.equal(await runWebSync(next, "fpl", "SCHEDULED", run, { ...activation, commit: "next" }), 1);
  assert.equal(old.running, undefined);
  assert.equal(old.scheduled, false);
});

test("a daily timer can fire only once, reschedules after a failure and skips cancelled work", async t => {
  const state: WebSyncState = { started: true };
  const due = new Date("2026-12-27T14:30:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: +due - 400 });
  const callbacks: (() => Promise<void>)[] = [];
  t.mock.method(globalThis, "setTimeout", (callback: () => Promise<void>) => {
    callbacks.push(callback);
    return { unref() {} };
  });
  const events: string[] = [];
  const arm = () => scheduleWebSync(state, due, async () => { events.push("run"); throw Error("failed"); },
    () => events.push("next"), () => events.push("error"));
  arm();
  arm();
  assert.equal(callbacks.length, 1);
  await callbacks[0]();
  assert.equal(callbacks.length, 2);
  assert.deepEqual(events, []);
  t.mock.timers.tick(400);
  await Promise.all([callbacks[0](), callbacks[1](), callbacks[1]()]);
  assert.deepEqual(events, ["run", "error", "next"]);
  arm();
  state.started = false;
  await callbacks[2]();
  assert.equal(events.length, 3);
});
