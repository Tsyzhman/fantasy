/** @spec spec://common/INFRA-006-continuous-deployment#observability */
import assert from "node:assert/strict";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { measureJob, observeJobDatabase, recordProcessStatement } from "./job-diagnostics";

const local = /^postgresql:\/\/[^/]+@127\.0\.0\.1:(55439|45439)\/(fantasy_scout_test|khl_test)/;
test("parallel scheduled jobs isolate logical queries and label shared physical SQL", {
  skip: !local.test(process.env.DATABASE_URL ?? "")
}, async () => {
  const prior = process.env.FANTASY_JOB_DIAGNOSTICS;
  process.env.FANTASY_JOB_DIAGNOSTICS = "true";
  const db = observeJobDatabase(new PrismaClient({ log: [{ level: "query", emit: "event" }] }));
  db.$on("query", e => recordProcessStatement(e.duration));
  const rows: string[] = [];
  const capture = (line: string) => rows.push(line);
  try {
    assert.equal(observeJobDatabase(db), db);
    const secret = "private-test-value";
    await Promise.all([
      measureJob("live-profile", () => db.$transaction(async tx => {
        await tx.$queryRaw`SELECT ${secret}::text`;
        await tx.khlContest.count();
      }), capture),
      measureJob("ingestion", async () => {
        await db.$queryRaw`SELECT 42`;
      }, capture)
    ]);
    const results = rows.map(line => JSON.parse(line)).sort((a,b) => a.job.localeCompare(b.job));
    assert.deepEqual(results.map(r => [r.job, r.orm.calls, r.orm.errors, r.processWindow.peakConcurrent]),
      [["ingestion", 1, 0, 2], ["live-profile", 2, 0, 2]]);
    assert.ok(results.some(r => r.processWindow.statements >= 5));
    assert.doesNotMatch(rows.join(""), /private-test|SELECT|khlContest/);
    await assert.rejects(measureJob("lineups", async () => {
      await db.$queryRaw`SELECT 1 / 0`;
    }, capture));
    assert.equal(JSON.parse(rows[2]).orm.errors, 1);
    assert.equal(JSON.parse(rows[2]).processWindow.peakConcurrent, 1);
    process.env.FANTASY_JOB_DIAGNOSTICS = "false";
    assert.equal(await measureJob("deadlines", async () => 55, capture), 55);
    assert.equal(rows.length, 3);
  } finally {
    await db.$disconnect();
    if (prior === undefined) delete process.env.FANTASY_JOB_DIAGNOSTICS;
    else process.env.FANTASY_JOB_DIAGNOSTICS = prior;
  }
});
