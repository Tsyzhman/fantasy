import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { nextFootballRun, runDailyStages } from "./machete-daily-sync";
import { footballWindowMs, orderUpcomingLeagues } from "./fantasy-source-registry";
import { dailyForecastWindow } from "@/khl/daily-forecast";

test("one daily slot in Moscow, no startup catch-up or extra hourly refresh", () => {
  for (const [at, next] of [
    ["2026-07-12T03:59:59Z", "2026-07-12"],
    ["2026-12-31T04:00:00Z", "2027-01-01"],
    ["2026-12-20T08:00:01Z", "2026-12-21"]
  ]) assert.equal(nextFootballRun(new Date(at)).runAt.toISOString(), next + "T04:00:00.000Z");
  const source = readFileSync(new URL("../instrumentation.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /start(FantasyPlayerPoolSnapshot|Khl\w*|DataQualityAudit|FantasyModelForecastSync)Scheduler/);
  assert.match(source, /startMacheteDailyFotMobSyncScheduler\(\)/);
  assert.match(source, /startSorareInsideScheduler\(\)/);
  assert.match(source, /startProbableLineupScheduler\(\)/);
  const khl = readFileSync(new URL("../../ops/fantasy-khl-statistics.timer", import.meta.url), "utf8");
  assert.match(khl, /OnCalendar=\*-\*-\* 05:00:00 Europe\/Moscow/);
  assert.match(khl, /Persistent=false/);
  const now = new Date();
  const window = dailyForecastWindow(now);
  assert.equal(+window.lte, +now);
  assert.equal(+now - +window.gte, (24 * 60 + 36) * 60_000);
});

test("each stage awaits completion, reports failures and releases the next stage", async () => {
  const events: string[] = [];
  const failed = await runDailyStages([
    ["model", async () => { events.push("start"); await Promise.resolve(); events.push("done"); }],
    ["pool", async () => { events.push("pool"); return false; }],
    ["quality", async () => events.push("quality")]
  ]);
  assert.deepEqual(failed, ["pool"]);
  assert.deepEqual(events, ["start", "done", "pool", "quality"]);
});

test("14-day calendar includes the boundary, rejects expired, cancelled, postponed and duplicate fixtures and prioritizes kickoff", () => {
  const now = new Date("2026-12-20T04:00:00Z");
  const season = "2026/2027";
  const scopes = [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 9n, 1n].map(leagueId => ({ leagueId, season }));
  const match = (leagueId: bigint, delta: number, status: string | null = null) =>
    ({ leagueId, season, kickoff: new Date(+now + delta), status });
  const fixtures = [
    match(1n, footballWindowMs), match(2n, 0), match(2n, 1), match(3n, -1), match(4n, footballWindowMs + 1),
    match(5n, 5, "Postponed"), match(6n, 5, "FINISHED"), { ...match(7n, 10), cancelled: true },
    { ...match(8n, 2), season: "2025/2026" }, { ...match(9n, 20), kickoff: null }, match(10n, 5)
  ];
  assert.deepEqual(orderUpcomingLeagues(scopes, fixtures, now).map(s => s.leagueId), [2n, 1n]);
  assert.deepEqual(orderUpcomingLeagues(scopes, [], now), []);
  assert.equal(footballWindowMs, 1_209_600_000);
});
