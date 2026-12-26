/** @spec spec://common/structure#root */
import { telegramDeadlineEnabled } from "@/server/telegram/config";
import { runWebSync, scheduleWebSync, type WebSyncState, type WebSyncTrigger } from "./web-scheduler-activation";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { FplPublicClient } from "@/lib/providers/fpl";

import { syncFplPrices, type FplPriceSyncResult } from "./fpl-price-sync";
import { syncRecentFplOfficialScores } from "./fpl-official-score-sync";

import { nextFplPriceSyncAt } from "@/lib/providers/fpl-schedule";
export { FPL_SCHEDULE_TIME_ZONE, FPL_SCHEDULE_HOURS, FPL_SCHEDULE_MINUTE, nextFplPriceSyncAt } from "@/lib/providers/fpl-schedule";

const logger = createLogger("fpl:price-scheduler");

const globalForScheduler = globalThis as unknown as {
  fplPriceSyncScheduler?: WebSyncState;
};

export function startFplPriceSyncScheduler() {
  if (process.env.FPL_ENABLED === "false" || process.env.FPL_PRICE_SYNC_ENABLED === "false") return;
  const state = fplSchedulerState();
  if (state.started) return;
  state.started = true;
  globalForScheduler.fplPriceSyncScheduler = state;
  scheduleNextFplPriceSync(state);
}

/** @spec spec://common/INFRA-006-continuous-deployment#runtime */
export async function runFplPriceSyncNow(trigger: WebSyncTrigger): Promise<{
  started: boolean;
  result?: FplPriceSyncResult;
  error?: string;
  officialScoreError?: string;
}> {
  if (trigger !== "MANUAL" && (process.env.FPL_ENABLED === "false" || process.env.FPL_PRICE_SYNC_ENABLED === "false")) {
    return { started: false };
  }
  return await runWebSync(fplSchedulerState(), "fpl", trigger, () => syncPrices(trigger)) ?? { started: false };
}

async function syncPrices(trigger: WebSyncTrigger) {
  try {
    const client = new FplPublicClient();
    const now = new Date();
    const bootstrap = await client.getBootstrap();
    const result = await syncFplPrices(prisma, { client, trigger, now, bootstrap });
    let officialScoreError: string | undefined;
    let officialScoreGameweeks: number[] = [];
    if (result.latestFinalizedGameweek !== null) {
      try {
        const history = await syncRecentFplOfficialScores(prisma, {
          client, contestId: result.contestId, events: bootstrap.events, now, trigger
        });
        officialScoreGameweeks = history.gameweeks;
        if (history.errors.length) officialScoreError = history.errors.join(" | ");
      } catch (error) {
        officialScoreError = error instanceof Error ? error.message : String(error);
      }
    }
    // @spec spec://modules/telegram/INFRA-005-deadline-pipeline#pipeline
    if (trigger === "SCHEDULED" && result.latestFinalizedGameweek != null && telegramDeadlineEnabled()) {
      try {
        const { refreshFplDeadlineInputs } = await import("./deadline-reports/fpl");
        const summary = await refreshFplDeadlineInputs(prisma, client, result.contestId, result.latestFinalizedGameweek, now);
        logger.info("FPL deadline publications checked.", summary);
      } catch {
        logger.warn("FPL deadline publications unavailable. Previous inputs retained.");
      }
    }
    if (officialScoreError) logger.warn("FPL could not refresh all recent official scores.", { trigger, officialScoreGameweeks, error: officialScoreError });
    logger.info("FPL price snapshot synchronized.", { trigger, ...result, officialScoreGameweeks, officialScoreError: officialScoreError ?? null });
    return { started: true, result, ...(officialScoreError ? { officialScoreError } : {}) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("FPL price synchronization failed; previous snapshot was preserved when available.", { trigger, error: message });
    return { started: true, error: message };
  }
}

function scheduleNextFplPriceSync(state: WebSyncState) {
  if (!state.started) return;
  const schedule = nextFplPriceSyncAt(new Date());
  scheduleWebSync(state, schedule.runAt, () => runFplPriceSyncNow("SCHEDULED"),
    () => scheduleNextFplPriceSync(state), error => logger.error("FPL price scheduler failed.", { error }));
  logger.info("Scheduled next FPL price snapshot.", { scheduledFor: schedule.label, slotKey: schedule.slotKey });
}

function fplSchedulerState() {
  return globalForScheduler.fplPriceSyncScheduler ??
    (globalForScheduler.fplPriceSyncScheduler = { started: false });
}
