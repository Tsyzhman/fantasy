/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#sportlab-fun */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

import { prisma } from "@/lib/db";
import type { SportLabFunForecast } from "@/lib/providers/sportlab-fun";
import { loadSportLabFunForecast, publishSportLabFunForecast } from "./sportlab-fun";

const skip = process.env.DATABASE_URL ? false : "DATABASE_URL is required for DB integration tests.";
after(() => prisma.$disconnect());

test("FUN publishes by exact contest, phase, tour and player IDs and preserves newer data", { skip }, async () => {
  const leagueId = BigInt(`0x${randomUUID().replaceAll("-", "").slice(0, 14)}`);
  const scope = { leagueId, season: "2026/2027" };
  const phaseRules = {
    sportsRuSeasonId: "81",
    sportsRuSeasons: [{ seasonId: "81", tours: [{ id: "2514", name: "16 тур" }, { id: "2515", name: "17 тур" }] }]
  };
  const firstSeen = new Date("2026-12-18T08:00:00Z");
  const newer = new Date("2026-12-18T09:00:00Z");
  await prisma.coreLeague.create({ data: { id: leagueId, name: "SportLab FUN verification", source: "test" } });
  try {
    const contest = await prisma.fantasyContest.create({ data: { ...scope, name: "FUN fixture", rules: phaseRules } });
    await prisma.fantasyPlayerPrice.create({
      data: { ...scope, contestId: contest.id, providerPlayerId: "71390", playerName: "Haaland", normalizedName: "haaland", price: 11 }
    });

    const forecast: SportLabFunForecast = { providerSeasonId: "81", tours: [
      { tourId: "2514", pointsByProviderPlayerId: { "71390": 6.42, "100": 99 } },
      { tourId: "2515", pointsByProviderPlayerId: { "71390": 7.02 } },
      { tourId: "9999", pointsByProviderPlayerId: { "71390": 98 } }
    ] };
    assert.deepEqual(await publishSportLabFunForecast(prisma, scope, forecast, firstSeen), {
      rounds: [{ tourId: "2514", players: 1 }, { tourId: "2515", players: 1 }], unavailableTours: 1
    });
    await assert.rejects(() => publishSportLabFunForecast(prisma, scope, { ...forecast, providerSeasonId: "80" }, newer), /season does not match/);
    await publishSportLabFunForecast(prisma, scope, {
      providerSeasonId: "81", tours: [
        { tourId: "2514", pointsByProviderPlayerId: { "71390": 0 } },
        { tourId: "2515", pointsByProviderPlayerId: {} }
      ]
    }, newer);
    await publishSportLabFunForecast(prisma, scope, forecast, firstSeen);

    assert.deepEqual(await loadSportLabFunForecast(prisma, scope, "sports-ru:tour:16:2514"), {
      points: { "71390": 0 }, fetchedAt: newer
    });
    assert.deepEqual(await loadSportLabFunForecast(prisma, scope, "sports-ru:tour:17:2515"), {
      points: { "71390": 7.02 }, fetchedAt: firstSeen
    });
    assert.equal(await loadSportLabFunForecast(prisma, scope, "sports-ru:tour:16:9999"), null);
    assert.equal(await loadSportLabFunForecast(prisma, scope, "fpl:event:16"), null);
    assert.equal(await prisma.sportLabFunSnapshot.count({ where: { contestId: contest.id } }), 2);
  } finally {
    await prisma.coreLeague.delete({ where: { id: leagueId } });
  }
});
