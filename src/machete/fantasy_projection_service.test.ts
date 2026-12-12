/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";
import { loadFantasyProjectionCalibration } from "./fantasy_projection_service";

test("calibration skips short seasons, defers the current season and retries when data is missing", async () => {
  let queries = 0;
  const seasons: string[] = [];
  const db = { coreMatch: {
    async groupBy() {
      queries++;
      return [
        { season: "current", _count: { _all: 101 } },
        { season: "too-short", _count: { _all: 99 } },
        { season: "previous", _count: { _all: 100 } }
      ];
    },
    async findMany({ where }: { where: { season: string } }) {
      seasons.push(where.season);
      return Array.from({ length: 100 }, () => ({ status: "SEASON_AGGREGATE" }));
    }
  } } as unknown as PrismaClient;
  const load = () => loadFantasyProjectionCalibration(db, {
    leagueId: 1n, currentSeason: "current", modelCacheKey: "test",
    scoringModel: {} as Parameters<typeof loadFantasyProjectionCalibration>[1]["scoringModel"]
  });
  assert.deepEqual(await Promise.all([load(), load()]), [null, null]);
  assert.equal(queries, 1);
  assert.deepEqual(seasons, ["previous", "current"]);
  assert.equal(await load(), null);
  assert.equal(queries, 2);
});
