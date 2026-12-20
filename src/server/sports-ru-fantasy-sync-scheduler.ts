import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import type { SportsRuFantasySyncScope } from "@/machete/sports_ru_fantasy_config";
import { recoverSportsRuMatchStats } from "@/machete/sports-ru-match-recovery";
import { syncSportsRuFantasy } from "@/machete/sports_ru_fantasy_sync";
import { loadActiveFantasySourceScopes } from "./fantasy-source-registry";

const logger = createLogger("sports-ru-fantasy:scheduler");
const POST_FOTMOB_BUSY_WAIT_MS = 5_000;
const POST_FOTMOB_BUSY_MAX_WAIT_MS = 30 * 60 * 1000;

type SchedulerState = {
  running: boolean;
};

const globalForScheduler = globalThis as unknown as {
  sportsRuFantasySyncScheduler?: SchedulerState;
};

/** @spec spec://common/INFRA-006-continuous-deployment#heavy-jobs */
export async function runSportsRuFantasySyncNow(
  trigger: "post-fotmob" | "manual",
  requestedScopes?: readonly SportsRuFantasySyncScope[]
) {
  if (trigger !== "manual" && process.env.SPORTS_RU_FANTASY_SYNC_ENABLED === "false") {
    return { started: false, succeeded: 0, failed: 0, unavailable: 0, scopes: [] };
  }
  const state = sportsRuFantasySchedulerState();
  if (state.running && trigger === "post-fotmob") {
    logger.info("Waiting for the active Sports.ru sync before the required post-FotMob refresh.");
    const deadline = Date.now() + POST_FOTMOB_BUSY_MAX_WAIT_MS;
    while (state.running && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, POST_FOTMOB_BUSY_WAIT_MS));
    }
  }
  if (state.running) {
    logger.info("Sports.ru fantasy price sync is already running; the trigger was skipped.", { trigger });
    return { started: false, succeeded: 0, failed: 0, unavailable: 0, scopes: [] };
  }
  state.running = true;
  let succeeded = 0;
  let failed = 0;
  let unavailable = 0;
  const scopeResults: Array<Record<string, unknown>> = [];
  try {
    const scopes = requestedScopes
      ? [...requestedScopes]
      : await loadActiveFantasySourceScopes(prisma);
    for (const scope of scopes) {
      try {
        const result = await syncSportsRuFantasy(prisma, scope);
        const fields = {
          leagueId: String(scope.leagueId),
          season: scope.season,
          tournamentHru: scope.tournamentHru,
          sportsRuSeasonId: result.seasonId,
          prices: result.prices
        };
        if (result.status === "UNAVAILABLE") {
          unavailable += 1;
          scopeResults.push({ ...fields, status: result.status });
          logger.warn("Sports.ru current fantasy season is not available; existing prices were preserved.", fields);
        } else {
          succeeded += 1;
          scopeResults.push({
            ...fields,
            status: result.status,
            mapping: result.mapping,
            deletedStalePrices: result.deletedStalePrices
          });
          logger.info("Sports.ru fantasy prices synchronized.", {
            ...fields, trigger, mapping: result.mapping, deletedStalePrices: result.deletedStalePrices, schedule: result.schedule
          });
          if (result.status === "SYNCED") {
            try {
              const recovery = await recoverSportsRuMatchStats(prisma, scope, result.seasonId);
              if (recovery.attempted > 0) logger.info("Sports.ru missing match protocols checked.", { ...fields, ...recovery });
            } catch (error) {
              logger.warn("Sports.ru match recovery failed after the successful calendar sync.", { ...fields, error });
            }
          }
        }
      } catch (error) {
        failed += 1;
        scopeResults.push({
          leagueId: String(scope.leagueId),
          season: scope.season,
          tournamentHru: scope.tournamentHru,
          status: "FAILED",
          error: error instanceof Error ? error.message : "Unknown Sports.ru sync error"
        });
        logger.error("Scheduled Sports.ru fantasy price scope failed; existing prices were preserved.", { ...scope, trigger, error });
      }
    }
  } finally {
    state.running = false;
  }
  return { started: true, succeeded, failed, unavailable, scopes: scopeResults };
}

function sportsRuFantasySchedulerState() {
  return globalForScheduler.sportsRuFantasySyncScheduler ??
    (globalForScheduler.sportsRuFantasySyncScheduler = { running: false });
}
