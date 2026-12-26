/** @spec spec://common/INFRA-006-continuous-deployment#observability */
import assert from "node:assert/strict";
import test from "node:test";
import { dailyJob, measureJob, snapshotJobActivity } from "./job-diagnostics";

test("jobs do not log arguments, exception text or the user portion of a stage name", async () => {
  const prior = process.env.FANTASY_JOB_DIAGNOSTICS;
  process.env.FANTASY_JOB_DIAGNOSTICS = "true";
  try {
    const rows: string[] = [];
    const capture = (row: string) => rows.push(row);
    await assert.rejects(measureJob(dailyJob("private-stage/model"), async () => {
      throw Error("private-exception");
    }, capture), /private-exception/);
    const result = await measureJob("lineups", async () => "private-result", capture);
    assert.equal(result, "private-result");
    assert.doesNotMatch(rows.join(""), /private/);
    assert.deepEqual(rows.map(r => JSON.parse(r).status), ["threw", "returned"]);
    assert.equal(JSON.parse(rows[0]).job, "model");
    assert.equal(await measureJob("session-retention", async () => 1, () => { throw Error("closed"); }), 1);
  } finally {
    if (prior === undefined) delete process.env.FANTASY_JOB_DIAGNOSTICS;
    else process.env.FANTASY_JOB_DIAGNOSTICS = prior;
  }
});

test("minute snapshots reconcile live jobs across sibling calls, thrown work and a failed logger", async () => {
  const prior = process.env.FANTASY_JOB_DIAGNOSTICS;
  process.env.FANTASY_JOB_DIAGNOSTICS = "true";
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const messages: string[] = [];
  const first = measureJob("deadlines", () => wait, message => messages.push(message));
  try {
    await measureJob("ingestion", async () => false, message => messages.push(message));
    const during = snapshotJobActivity()!;
    assert.equal(during.deadlines?.running, 1);
    assert.ok((during.deadlines?.oldestMs ?? -1) >= 0);
    assert.equal(during.ingestion?.overlaps, 0);
    await assert.rejects(measureJob("deadlines", async () => { throw Error("not-for-logs"); },
      () => { throw Error("closed"); }), /not-for-logs/);
    const after = snapshotJobActivity()!;
    assert.equal(during.deadlines?.started, 1);
    assert.equal(after.deadlines?.started, 2);
    assert.equal(after.deadlines?.finished, 1);
    assert.equal(after.deadlines?.overlaps, 1);
    assert.equal(after.deadlines?.running, 1);
    release();
    await first;
    const final = snapshotJobActivity()!;
    assert.deepEqual(final.deadlines, { started: 2, finished: 2, running: 0, overlaps: 1 });
    assert.equal(messages.length, 2);
    assert.doesNotMatch(JSON.stringify(final), /not-for-logs|closed/);
    for (const row of Object.values(final)) assert.equal(row.started - row.finished, row.running);
    process.env.FANTASY_JOB_DIAGNOSTICS = "false";
    assert.equal(snapshotJobActivity(), undefined);
    await measureJob("deadlines", async () => true, message => messages.push(message));
    process.env.FANTASY_JOB_DIAGNOSTICS = "true";
    await measureJob("private-user" as never, async () => true, message => messages.push(message));
    assert.deepEqual(snapshotJobActivity(), final);
    assert.equal(messages.length, 2);
  } finally {
    release();
    await first;
    if (prior === undefined) delete process.env.FANTASY_JOB_DIAGNOSTICS;
    else process.env.FANTASY_JOB_DIAGNOSTICS = prior;
  }
});

test("reused delay histograms are idle between jobs and never mix concurrent windows", async () => {
  const prior = process.env.FANTASY_JOB_DIAGNOSTICS;
  process.env.FANTASY_JOB_DIAGNOSTICS = "true";
  try {
    const windows: Array<{ maxLagMs: number | null; peakConcurrent: number }> = [];
    const capture = (message: string) => windows.push(JSON.parse(message).processWindow);
    const sleep = () => new Promise(resolve => setTimeout(resolve, 85));
    await measureJob("pool", sleep, capture);
    assert.ok((windows[0].maxLagMs ?? 0) > 0);
    await measureJob("model", async () => {
      await sleep();
      await measureJob("pool", async () => true, capture);
    }, capture);
    assert.equal(windows[1].maxLagMs, null);
    assert.equal(windows[1].peakConcurrent, 2);
    assert.ok((windows[2].maxLagMs ?? 0) > 0);
    await measureJob("pool", async () => false, capture);
    assert.equal(windows[3].maxLagMs, null);
    assert.equal(windows[3].peakConcurrent, 1);
  } finally {
    if (prior === undefined) delete process.env.FANTASY_JOB_DIAGNOSTICS;
    else process.env.FANTASY_JOB_DIAGNOSTICS = prior;
  }
});
