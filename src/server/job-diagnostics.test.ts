/** @spec spec://common/INFRA-006-continuous-deployment#observability */
import assert from "node:assert/strict";
import test from "node:test";
import { dailyJob, measureJob } from "./job-diagnostics";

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
