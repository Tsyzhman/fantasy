/** @spec spec://common/INFRA-006-continuous-deployment#observability */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Prisma, PrismaClient } from "@prisma/client";

const url = process.env.DATABASE_URL && new URL(process.env.DATABASE_URL);
const isolated = url && url.hostname === "127.0.0.1" && url.pathname === "/fantasy_scout_test_ci";
const hourly = readFileSync("ops/monitoring/storage-report.sh", "utf8");
const audit = readFileSync("scripts/audit-runtime.sql", "utf8");

function deadlines(source: string) {
  const statement = source.match(/SELECT [^;]*?\bFROM deadline_stage_jobs\b[^;]*/i)?.[0];
  assert.ok(statement);
  return Prisma.raw(statement);
}

test("the runtime audit and hourly sample agree after rescheduling, retry and the five-minute grace period", { skip: !isolated }, async () => {
  const db = new PrismaClient();
  try {
    // The local CTE shadows the real queue. Both queries share one exact clock.
    const rows = await db.$queryRaw`
      WITH deadline_stage_jobs AS (
        SELECT status, (now() AT TIME ZONE 'UTC') + due * interval '1 minute' AS due_at,
          (now() AT TIME ZONE 'UTC') + retry * interval '1 minute' AS next_attempt_at, now() AS updated_at
        FROM (VALUES ('QUEUED', 60,-30), ('QUEUED',-30, 60), ('QUEUED',-5,-10),
                     ('QUEUED',-10,-5), ('QUEUED',-6,-6), ('DONE',-60,-60)) AS v(status,due,retry)
      )
      SELECT a.status, a.overdue AS audit, h.overdue AS hourly
      FROM (${deadlines(audit)}) AS a
      FULL JOIN (${deadlines(hourly)}) AS h(kind,status,total,overdue,updated) USING (status)
      ORDER BY a.status`;
    assert.deepEqual(rows, [{ status: "DONE", audit: 0n, hourly: 0n }, { status: "QUEUED", audit: 1n, hourly: 1n }]);
  } finally {
    await db.$disconnect();
  }
});

test("both complete reports read the migrated schema and collect a consistent statistics snapshot", { skip: !isolated }, async () => {
  const db = new PrismaClient();
  try {
    for (const source of [hourly, audit]) {
      const body = source.match(/BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;([\s\S]+?)ROLLBACK;/)?.[1];
      assert.ok(body);
      // These scripts contain only simple, semicolon-delimited read statements.
      const statements = body.replace(/^--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
      await db.$transaction(async tx => {
        await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
        for (const sql of statements) {
          assert.match(sql, /^(SET LOCAL|SELECT|WITH) /);
          await tx.$executeRaw(Prisma.raw(sql));
        }
        assert.deepEqual(await tx.$queryRaw`
          SELECT current_setting('stats_fetch_consistency') AS mode, pg_stat_get_snapshot_timestamp() IS NOT NULL AS captured
        `, [{ mode: "snapshot", captured: true }]);
      }, { timeout: 15_000 });
    }
  } finally {
    await db.$disconnect();
  }
});
