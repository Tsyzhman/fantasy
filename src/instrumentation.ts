import { schedulerRuntimePlan } from "./server/scheduler-runtime-role";
import type { Instrumentation } from "next";
import { createHash } from "node:crypto";

/** @spec spec://common/INFRA-006-continuous-deployment#observability */
export const onRequestError: Instrumentation.onRequestError = (error, request, context) => {
  const message = error instanceof Error ? error.message : String(error);
  const detail = error && typeof error === "object" ? error as { digest?: string; code?: string; name?: string } : {};
  console.error(JSON.stringify({ scope: "request-error", timestamp: new Date().toISOString(), pid: process.pid,
    commit: process.env.APP_RELEASE_COMMIT, requestId: request.headers["x-request-id"], method: request.method,
    route: context.routePath, routeType: context.routeType, errorName: detail.name, code: detail.code, digest: detail.digest,
    errorFingerprint: createHash("sha256").update(message).digest("hex").slice(0, 16) }));
};

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { startRuntimeDiagnostics, observeHeavyJob } = await import("./server/runtime-diagnostics");
  startRuntimeDiagnostics();

  if (process.env.FANTASY_MODEL_FORECAST_CHILD === "true") {
    const stop = observeHeavyJob("model");
    let exitCode = 1;
    try {
      const { runFantasyModelForecastSyncNow } = await import("./server/fantasy-model-forecast-scheduler");
      const { measureJob } = await import("./server/job-diagnostics");
      exitCode = await measureJob("model-child", () => runFantasyModelForecastSyncNow()) ? 0 : 1;
    } catch (error) {
      console.error("Isolated fantasy model forecast recalculation crashed.", error);
    } finally {
      stop();
      const { prisma } = await import("./lib/db");
      await prisma.$disconnect().catch((error) => console.error("Could not disconnect isolated forecast database client.", error));
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    process.exit(exitCode);
  }

  const plan = schedulerRuntimePlan();

  if (plan.worker) {
    const { startSessionRetention } = await import("./server/session-retention");
    startSessionRetention();
    // @spec spec://modules/machete/INFRA-004-sorareinside-starters#runtime
    const { startSorareInsideScheduler } = await import("./server/sorareinside-scheduler");
    startSorareInsideScheduler();
    // @spec spec://modules/machete/FEAT-011-sports-live#source
    const { startSportsLiveScheduler } = await import("./server/sports-live/scheduler");
    startSportsLiveScheduler();
    const { startFixtureOddsScheduler } = await import("./server/fixture-odds-scheduler");
    startFixtureOddsScheduler();
    // KHL statistics and forecasts share the 05:00 job. Only odds keep their cadence.
    const { startHockeyOddsScheduler } = await import("./server/khl/odds-sync");
    startHockeyOddsScheduler();
    const { startMacheteDailyFotMobSyncScheduler } = await import("./server/machete-daily-sync");
    const { startIngestionWorkerLoop } = await import("./server/ingestion-worker-loop");
    const { startLeagueSeasonRetentionScheduler } = await import("./server/league-season-retention-scheduler");
    // @spec spec://modules/telegram/INFRA-005-deadline-pipeline#pipeline
    const { startDeadlineReportScheduler } = await import("./server/deadline-reports/scheduler");
    // @spec spec://modules/telegram/FEAT-007-deadline-assistant#actors
    const { startTelegramPollingScheduler } = await import("./server/telegram/polling");

    startMacheteDailyFotMobSyncScheduler();
    startLeagueSeasonRetentionScheduler();
    startDeadlineReportScheduler();
    startTelegramPollingScheduler();
    startIngestionWorkerLoop();
  }

  // @spec spec://common/INFRA-006-continuous-deployment#runtime
  if (plan.fpl || plan.probableLineups || (!plan.worker && process.env.WEB_SCHEDULER_ACTIVATION_PATH)) {
    const { startWebSchedulersWhenActivated } = await import("./server/web-scheduler-activation");
    startWebSchedulersWhenActivated(async () => {
      if (plan.fpl) {
        const { startFplPriceSyncScheduler } = await import("./server/fpl-price-sync-scheduler");
        startFplPriceSyncScheduler();
      }
      if (plan.probableLineups) {
        const { startProbableLineupScheduler } = await import("./server/probable-lineup-scheduler");
        startProbableLineupScheduler();
      }
      if (process.env.WEB_SCHEDULER_ACTIVATION_PATH) {
        console.info(`WEB_SCHEDULERS_READY=${process.env.APP_RELEASE_COMMIT}`);
      }
    }, { onError: (error) => console.error("Web scheduler activation failed.", error) });
  }
}
