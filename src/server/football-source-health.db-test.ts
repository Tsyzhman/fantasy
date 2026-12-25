/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#ffo-current-round */
import test from "node:test";
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { recordFootballSourceCheck } from "./football-source-health";

const url = process.env.DATABASE_URL && new URL(process.env.DATABASE_URL);
const isolated = url && url.hostname === "127.0.0.1" && url.pathname === "/fantasy_scout_test_ci";

test("a missing round does not erase the last usable forecast and older results cannot overwrite newer checks", { skip: !isolated }, async () => {
  const db = new PrismaClient();
  const key = { source: "FOONTASY_SPORTS", leagueId: BigInt(randomInt(100_000_000,900_000_000)), season: "2026/2027" };
  const where = { ...key, jobType: "FOOTBALL_SOURCE_CHECK" };
  try {
    await recordFootballSourceCheck(db, { ...key, status: "PUBLISHED", lastGoodAt: new Date(101), checkedAt: new Date(102) });
    await recordFootballSourceCheck(db, { ...key, status: "NO_OPEN_ROUND", checkedAt: new Date(200) });
    await recordFootballSourceCheck(db, { ...key, status: "PARTIAL", reason: "INCOMPLETE", checkedAt: new Date(105) });
    const row = await db.ingestionCheckpoint.findFirstOrThrow({ where });
    assert.equal(+row.updatedAt, 200);
    assert.equal(row.lastProcessedDate?.getTime(), 101);
    assert.deepEqual(row.cursor, { status: "NO_OPEN_ROUND", reason: null });
    assert.equal(await db.ingestionCheckpoint.count({ where }), 1);
  } finally {
    await db.ingestionCheckpoint.deleteMany({ where });
    await db.$disconnect();
  }
});
