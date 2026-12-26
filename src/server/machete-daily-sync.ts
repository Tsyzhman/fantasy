/** @spec spec://common/INFRA-006-continuous-deployment#heavy-jobs */
import { dailyJob, measureJob } from "@/server/job-diagnostics";
import { observeHeavyJob } from "./runtime-diagnostics";
import { leagueKey, loadActiveFantasySourceScopes, upcomingFootballLeagues } from "./fantasy-source-registry";
import { run_incremental_update } from "@/core_data/ingestion-jobs";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { runSportsRuFantasySyncNow } from "@/server/sports-ru-fantasy-sync-scheduler";
import { syncMissingFotMobPlayerSeasonArchives } from "@/providers/fotmob/sync-player-season-archives";

const INGESTION_POLL_INTERVAL_MS = 30_000;
const INGESTION_MAX_WAIT_MS = 12 * 60 * 60 * 1000;
const logger = createLogger("ingestion");

const runtime = globalThis as typeof globalThis & { dailyFootballStarted?: boolean };

/** @spec spec://common/INFRA-006-continuous-deployment#heavy-jobs */
export function startMacheteDailyFotMobSyncScheduler() {
  if (runtime.dailyFootballStarted) return;
  runtime.dailyFootballStarted = true;
  function schedule() {
    const { delayMs, label } = nextFootballRun(new Date());
    const timer = setTimeout(async () => {
      try {
        const stop = observeHeavyJob("football");
        try { await runDailyFootball(label); } finally { stop(); }
      } catch (error) {
        logger.error("Daily football pipeline failed.", { error });
      } finally {
        schedule();
      }
    }, delayMs);
    timer.unref();
    logger.info("Scheduled shared FotMob incremental update.", { scheduledFor: label });
  }
  schedule();
}

async function ingestDailyStats(scheduledFor: string) {
  if (process.env.MACHETE_DAILY_SYNC_ENABLED === "false") return;
  logger.info("Queueing scheduled shared FotMob incremental update.", { scheduledFor });
  const queued = await run_incremental_update(prisma, { startedByUserId: null });
  logger.info("Scheduled shared FotMob incremental update queued for the ingestion worker loop.", { jobId: queued.job.id });
  const terminalStatus = await waitForIngestionJobTerminal(prisma, queued.job.id);
  if (terminalStatus === "completed" || terminalStatus === "completed_with_errors") {
    try {
      const archiveResult = await syncMissingFotMobPlayerSeasonArchives(prisma);
      logger.info("Post-FotMob gap-only player archive sync finished.", archiveResult);
    } catch (error) {
      logger.error("Post-FotMob player archive sync failed; continuing with Sports.ru sync.", { error });
    }
  } else {
    throw new Error("Incomplete FotMob job: " + terminalStatus);
  }
}

export async function waitForIngestionJobTerminal(
  database: Pick<typeof prisma, "ingestionJob">,
  jobId: string,
  options: { pollIntervalMs?: number; maximumWaitMs?: number; wait?: (delayMs: number) => Promise<void> } = {}
) {
  const pollIntervalMs = options.pollIntervalMs ?? INGESTION_POLL_INTERVAL_MS;
  const maximumWaitMs = options.maximumWaitMs ?? INGESTION_MAX_WAIT_MS;
  const wait = options.wait ?? ((delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  const startedAt = Date.now();

  while (Date.now() - startedAt <= maximumWaitMs) {
    const job = await database.ingestionJob.findUnique({ where: { id: jobId }, select: { status: true } });
    if (!job) return "missing";
    if (["completed", "completed_with_errors", "failed", "cancelled"].includes(job.status)) return job.status;
    await wait(pollIntervalMs);
  }

  return "timeout";
}

/** Moscow uses UTC+03 year-round. No startup catch-up on a release or restart. */
export function nextFootballRun(now: Date) {
  const runAt = new Date(now);
  runAt.setUTCHours(4, 0, 0, 0);
  if (+runAt <= +now) runAt.setUTCDate(runAt.getUTCDate() + 1);
  return { runAt, delayMs: +runAt - +now, label: runAt.toISOString().slice(0, 10) + " 07:00 Europe/Moscow" };
}

export type DailyStage = readonly [name: string, run: () => Promise<unknown>];
export async function runDailyStages(stages: readonly DailyStage[]) {
  const failed: string[] = [];
  for (const [name, run] of stages) {
    const start = performance.now();
    const cpu = process.cpuUsage();
    const rss = process.memoryUsage.rss();
    try {
      const result = await measureJob(dailyJob(name), run);
      if (result === false || result === null) throw new Error("Stage did not complete");
    } catch (error) {
      failed.push(name);
      logger.error("Daily football stage failed.", { name, error });
    } finally {
      logger.info("Daily football stage ended.", {
        name, durationMs: Math.round(performance.now() - start), cpuDeltaUs: process.cpuUsage(cpu),
        rssBefore: rss, rss: process.memoryUsage.rss(), failed: failed.includes(name)
      });
    }
  }
  return failed;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
async function runDailyFootball(label: string) {
  try {
    await runForecastPipeline(label);
  } finally {
    if (process.env.MACHETE_DAILY_SYNC_ENABLED !== "false" && process.env.SPORTS_RU_PUBLIC_CALENDAR_ENABLED !== "false") {
      await runDailyStages([["public-calendar", async () => {
        const { refreshSportsCalendars } = await import("@/core_data/public-sports-calendar");
        const summary = await refreshSportsCalendars(prisma);
        logger.info("Public Sports.ru calendars checked.", summary);
        return !summary.circuit;
      }]]);
    }
  }
}

async function runForecastPipeline(label: string) {
  const env = process.env;
  const stages: DailyStage[] = [["statistics", () => ingestDailyStats(label)]];
  // Never publish prices for an unfinished or failed statistical import.
  const statistics = await runDailyStages(stages);
  if (statistics.length) return;
  stages.length = 0;
  if (env.SPORTS_RU_FANTASY_SYNC_ENABLED !== "false") {
    stages.push(["sports-prices", async () => {
      const result = await runSportsRuFantasySyncNow("post-fotmob");
      return result.started && !result.failed;
    }]);
  }
  stages.push(
    ["foontasy", async () => (await import("./foontasy-forecast-scheduler")).runDailyFoontasyForecasts()],
    ["sportlab", async () => (await import("./sportlab-fun-scheduler")).runDailySportLabFun()]
  );
  if (env.SPORTS_RU_FANTASY_SYNC_ENABLED !== "false" && env.SPORTS_RU_SQUAD_SYNC_ENABLED !== "false")
    stages.push(["squads", async () => (await import("./sports-ru-squad-snapshot-scheduler")).runSportsRuSquadSnapshotSyncNow("interval")]);
  if ((await import("./sports-trends/config")).sportsTrendsEnabled())
    stages.push(["trends", async () => (await import("./sports-trends/scheduler")).runSportsTrendsNow("interval")]);
  const failed = await runDailyStages(stages);
  // Read calendars after both imports. Freeze the window once, including across midnight.
  const scopes = await loadActiveFantasySourceScopes(prisma);
  const leagues = await upcomingFootballLeagues(prisma, scopes);
  const selected = new Set(leagues.map(leagueKey));
  if (selected.size && env.MACHETE_DAILY_SYNC_ENABLED !== "false") {
    failed.push(...await runDailyStages([["player-history-gaps", async () => {
      const { recoverMissingPlayerHistory } = await import("@/providers/fotmob/verified-player-history");
      // Only unspent history slots can service a first check during a league break.
      // Models, pools, quality audits and saved plans still follow the same 14-day window.
      const spareScopes = scopes.filter(scope => !selected.has(leagueKey(scope)) &&
        leagues.some(league => league.season === scope.season));
      const summary = await recoverMissingPlayerHistory(prisma, leagues, true, { spareScopes });
      logger.info("Daily player history gaps checked.", summary);
      return !summary.errors;
    }]]));
  }
  logger.info("Daily football schedule.", { selected: [...selected], skipped: scopes.map(leagueKey).filter(key => !selected.has(key)) });
  for (const league of leagues) {
    const key = leagueKey(league);
    const tasks: DailyStage[] = [];
    if (env.FANTASY_MODEL_FORECAST_SYNC_ENABLED !== "false") tasks.push([key + "/model", async () =>
      (await import("./fantasy-model-forecast-scheduler")).runFantasyModelForecastSyncNow(key)]);
    if (env.FANTASY_PLAYER_POOL_SNAPSHOT_ENABLED !== "false") tasks.push([key + "/pool", async () =>
      (await import("./fantasy-player-pool-snapshot-scheduler")).runFantasyPlayerPoolSnapshotRefreshNow("SCHEDULED", league)]);
    tasks.push([key + "/quality", async () => (await import("./data-quality-audit-scheduler")).runDailyQualityAudit(label, league)]);
    failed.push(...await runDailyStages(tasks));
  }
  if (env.SQUAD_PLANNING_SNAPSHOT_ENABLED !== "false" && selected.size)
    failed.push(...await runDailyStages([["plans", async () =>
      (await import("./squad-planning-snapshot-scheduler")).runSquadPlanningSnapshotSyncNow("scheduled", selected)]]));
  logger.info("Daily football pipeline ended.", { label, failed });
}
