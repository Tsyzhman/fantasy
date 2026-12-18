import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";

import {
  assertFoontasyMappingReadiness,
  assertFoontasyProviderOverlap,
  assertFoontasyUefaVariant,
  importFoontasyForecasts,
  parseFoontasyForecastPage,
  parseFoontasyRound,
  resolveFoontasySportsRound,
  responseCookieHeader
} from "@/machete/foontasy_forecasts";

test("Foontasy source contract keeps the 0.3.19 rollback writer compatible", () => {
  const root = process.cwd();
  const expandMigration = readFileSync(path.join(root, "prisma/migrations/000029_foontasy_source_variants/migration.sql"), "utf8");
  const keyMigration = readFileSync(path.join(root, "prisma/migrations/000030_foontasy_source_unique/migration.sql"), "utf8");
  const contractMigration = readFileSync(path.join(root, "prisma/migrations/000031_foontasy_source_contract/migration.sql"), "utf8");
  const schema = readFileSync(path.join(root, "prisma/schema.prisma"), "utf8");
  const importer = readFileSync(path.join(root, "src/machete/foontasy_forecasts.ts"), "utf8");

  assert.doesNotMatch(expandMigration, /DROP INDEX/);
  assert.doesNotMatch(keyMigration, /DROP INDEX/);
  assert.match(keyMigration, /CREATE UNIQUE INDEX "foontasy_forecasts_source_round_player_key"/);
  assert.match(keyMigration, /CREATE UNIQUE INDEX "foontasy_forecast_samples_source_round_player_key"/);
  assert.match(contractMigration, /DROP INDEX "foontasy_forecasts_league_id_season_round_number_source_player_"/);
  assert.match(contractMigration, /DROP INDEX "foontasy_forecast_samples_league_id_season_round_number_source_"/);
  assert.doesNotMatch(schema, /@@unique\(\[leagueId, season, roundNumber, sourcePlayerId\]/);
  assert.match(schema, /@@unique\(\[leagueId, season, sourceVariant, sourceSeasonId, sourceRoundNumber, sourcePlayerId\]/);
  assert.match(importer, /leagueId_season_sourceVariant_sourceSeasonId_sourceRoundNumber_sourcePlayerId/);
  assert.match(importer, /sourceVariant: input\.sourceVariant/);
  assert.match(importer, /sourceRoundNumber: phase\.sourceRoundNumber/);
  assert.doesNotMatch(importer, /storage is prepared but remains disabled/);
});

test("Foontasy round parser recognizes the Russian tour heading without source-encoding ambiguity", () => {
  assert.equal(parseFoontasyRound("<h3>3 тур</h3>"), 3);
});

test("new Foontasy session cookies replace pre-login values", () => {
  const signin = new Response(null, { headers: { "set-cookie": "session=old; Path=/" } });
  const login = new Response(null, { headers: { "set-cookie": "session=new; Path=/" } });
  assert.equal(responseCookieHeader(signin, login), "session=new");
});

test("Foontasy parser rejects a structurally populated but uncalculated all-zero draft", () => {
  const rows = Array.from({ length: 150 }, (_, index) => foontasyRow(index, 0));
  assert.throws(() => parseFoontasyForecastPage(foontasyHtml(rows)), /only 0 calculated forecast rows/);
});

test("Foontasy parser requires at least 100 calculated player forecasts", () => {
  const rows = Array.from({ length: 150 }, (_, index) => foontasyRow(index, index < 100 ? 1 : 0));
  assert.equal(parseFoontasyForecastPage(foontasyHtml(rows)).length, 150);
  rows[99]!.points = 0;
  assert.throws(() => parseFoontasyForecastPage(foontasyHtml(rows)), /only 99 calculated forecast rows/);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#ffo-current-round */
test("FFO rejects duplicate source player IDs before import", () => {
  const rows = Array.from({ length: 101 }, (_, index) => foontasyRow(index, 1));
  rows[100].external_id = rows[0].external_id;
  assert.throws(() => parseFoontasyForecastPage(foontasyHtml(rows)), /duplicate player IDs/);
});

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#ffo-current-round */
test("scheduled FFO rejects a different Sports.ru tour before resolving prices or writing forecasts", async () => {
  const db = { fantasyContest: { findUnique: async () => ({ id: "contest", rules: {
    sportsRuSeasonId: "81", sportsRuSeasons: [{ seasonId: "81", tours: [
      { id: "2513", name: "15 тур" }, { id: "2514", name: "16 тур" }
    ] }]
  } }) } } as unknown as PrismaClient;
  const input = { leagueId: 47n, season: "2026/2027", sourceVariant: "sports" as const, sourceRoundLabel: "15 тур",
    sourceRoundNumber: 15, rows: [foontasyRow(1, 4)] };
  const expectedTour = { tourId: "2514", sourceSeasonId: "81", sourceRoundNumber: 2, roundNumber: 2, closesAt: new Date(Date.now() + 60_000) };
  await assert.rejects(() => importFoontasyForecasts(db, input, expectedTour), /scheduled open Sports.ru tour/);

  const publishedTour = { ...input, sourceRoundLabel: "16 тур", sourceRoundNumber: 16 };
  await assert.rejects(() => importFoontasyForecasts(db, publishedTour, { ...expectedTour, tourId: "2513" }), /scheduled open Sports.ru tour/);
  await assert.rejects(() => importFoontasyForecasts(db, publishedTour, { ...expectedTour, sourceSeasonId: "80" }), /scheduled open Sports.ru tour/);
  await assert.rejects(() => importFoontasyForecasts(db, publishedTour, { ...expectedTour, closesAt: new Date(0) }), /scheduled open Sports.ru tour/);
});

test("Foontasy cup gate accepts a calculated final-sized squad pool but still rejects all-zero rows", () => {
  const finalRows = Array.from({ length: 50 }, (_, index) => foontasyRow(index, index < 40 ? 1 : 0));
  assert.equal(parseFoontasyForecastPage(foontasyHtml(finalRows), 42n).length, 50);
  assert.throws(
    () => parseFoontasyForecastPage(foontasyHtml(finalRows.map((row) => ({ ...row, points: 0 }))), 42n),
    /only 0 calculated forecast rows/
  );
  assert.doesNotThrow(() => assertFoontasyProviderOverlap(45, 50, 42n));
  assert.doesNotThrow(() => assertFoontasyMappingReadiness(45, 50, 42n));
});

test("Foontasy UEFA import requires a distinct payload and a preserved source marker", () => {
  const sportsRows = Array.from({ length: 50 }, (_, index) => foontasyRow(index, 1));
  const uefaRows = sportsRows.map((row, index) => ({ ...row, points: index === 0 ? 2 : row.points }));

  assert.doesNotThrow(() => assertFoontasyUefaVariant(
    "https://foontasy.ru/assistant/champions-league?game=uefa",
    "https://foontasy.ru/assistant/champions-league?game=uefa",
    uefaRows,
    sportsRows
  ));
  assert.throws(
    () => assertFoontasyUefaVariant(
      "https://foontasy.ru/assistant/champions-league?game=uefa",
      "https://foontasy.ru/assistant/champions-league",
      uefaRows,
      sportsRows
    ),
    /did not positively identify/
  );
  assert.throws(
    () => assertFoontasyUefaVariant(
      "https://foontasy.ru/assistant/champions-league?game=uefa",
      "https://foontasy.ru/assistant/champions-league?game=uefa",
      sportsRows,
      [...sportsRows].reverse()
    ),
    /Sports payload/
  );
  assert.throws(
    () => assertFoontasyUefaVariant(
      "https://foontasy.ru/assistant/champions-league?game=uefa",
      "https://foontasy.ru/assistant/europa-league?game=uefa",
      uefaRows,
      sportsRows
    ),
    /did not positively identify/
  );
  assert.throws(
    () => parseFoontasyForecastPage(foontasyHtml(sportsRows.map((row) => ({ ...row, points: 0 }))), 42n),
    /only 0 calculated forecast rows/
  );
});

test("Foontasy round parser understands domestic ordinals and cup stages", () => {
  assert.equal(parseFoontasyRound("<h3>1-й тур</h3>"), 1);
  assert.equal(parseFoontasyRound("<h3>1/16 финала</h3>", 77n), 4);
  assert.equal(parseFoontasyRound("<h3>Полуфинал</h3>", 77n), 7);
  assert.equal(parseFoontasyRound("<h3>1/16 первые матчи</h3>", 42n), 1);
  assert.equal(parseFoontasyRound("<h3>1/16 ответные матчи</h3>", 42n), 2);
  assert.equal(parseFoontasyRound("<h3>1/8 первые матчи</h3>", 73n), 3);
  assert.equal(parseFoontasyRound("<h3>1/8 ответные матчи</h3>", 73n), 4);
  assert.equal(parseFoontasyRound("<h3>1/4 ответные матчи</h3>", 42n), 6);
  assert.equal(parseFoontasyRound("<h3>Финал</h3>", 73n), 9);
});

test("Foontasy import gates reject the wrong provider phase and an unmapped player universe", () => {
  assert.doesNotThrow(() => assertFoontasyProviderOverlap(100, 110));
  assert.throws(() => assertFoontasyProviderOverlap(100, 120), /do not match the current Sports.ru phase/);
  assert.throws(() => assertFoontasyMappingReadiness(99, 500), /player mapping is not ready/);
  assert.throws(() => assertFoontasyMappingReadiness(100, 500), /player mapping is not ready/);
});

test("Foontasy cup rounds keep the Sports phase ID and continue canonical numbering", () => {
  const rules = {
    sportsRuSeasonId: "72",
    sportsRuSeasons: [
      { seasonId: "70", canonicalOffset: 0, tours: Array.from({ length: 8 }, (_, index) => ({ id: `g${index + 1}`, name: `${index + 1} тур` })) },
      { seasonId: "72", canonicalOffset: 8, tours: [
        "1 тур", "2 тур", "3 тур", "4 тур", "1/4 первые матчи", "1/4 ответные матчи",
        "Полуфинал первые матчи", "Полуфинал ответные матчи", "Финал"
      ].map((name, index) => ({ id: `p${index + 1}`, name })) }
    ]
  };

  assert.deepEqual(resolveFoontasySportsRound(rules, {
    leagueId: 42n,
    season: "2026/2027",
    sourceVariant: "sports",
    sourceRoundLabel: "1/4 ответные матчи",
    sourceRoundNumber: 6
  }), { sourceSeasonId: "72", sourceRoundNumber: 6, roundNumber: 14 });

  assert.deepEqual(resolveFoontasySportsRound(rules, {
    leagueId: 42n,
    season: "2026/2027",
    sourceVariant: "uefa",
    sourceRoundLabel: "9 тур",
    sourceRoundNumber: 9
  }), { sourceSeasonId: "72", sourceRoundNumber: 1, roundNumber: 9 });
  assert.deepEqual(resolveFoontasySportsRound(rules, {
    leagueId: 42n,
    season: "2026/2027",
    sourceVariant: "uefa",
    sourceRoundLabel: "17 тур",
    sourceRoundNumber: 17
  }), { sourceSeasonId: "72", sourceRoundNumber: 9, roundNumber: 17 });
});

function foontasyRow(index: number, points: number) {
  return {
    id: index,
    external_id: String(10_000 + index),
    name: `Player ${index}`,
    team_name: `Team ${index % 20}`,
    role: index % 4,
    points,
    attacking_points: 0,
    desc: ""
  };
}

function foontasyHtml(rows: ReturnType<typeof foontasyRow>[]) {
  return `<script>let data = ${JSON.stringify(rows)}; let filters = {};</script>`;
}
