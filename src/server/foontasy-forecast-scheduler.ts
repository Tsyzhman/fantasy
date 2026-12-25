/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#ffo-current-round */
import { recordFootballSourceCheck } from "./football-source-health";
/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#ffo-current-round */
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { loadFoontasySyncScopes, type FoontasySyncScope } from "@/machete/fantasy-source-sync-config";
import {
  FoontasySourceUnavailableError,
  currentSportsRuPhase,
  foontasySyncConfigFromEnv,
  openFoontasySession,
  syncFoontasyForecasts,
  type FoontasyExpectedTour,
  type FoontasySyncConfig
} from "@/machete/foontasy_forecasts";
import { activeFantasyScope } from "./fantasy-source-registry";

const SYNC_LEAD_TIME_MS = 10 * 60 * 60 * 1_000;
const logger = createLogger("foontasy:scheduler");

type SchedulerState = {
  running: boolean;
  started: boolean;
};

type FoontasyScheduleRound = {
  providerRoundId: string;
  status: string | null;
  startsAt: Date | null;
  deadlineAt: Date | null;
};

type FoontasyScheduledTour = FoontasyExpectedTour & {
  refreshAt: Date;
};

const globalForScheduler = globalThis as unknown as {
  foontasyForecastScheduler?: SchedulerState;
};

export async function runDailyFoontasyForecasts() {
  if (process.env.FOONTASY_SYNC_ENABLED !== "true") return;
  let credentials: FoontasySyncConfig;
  try {
    credentials = foontasySyncConfigFromEnv();
  } catch (error) {
    logger.warn("Scheduled Foontasy sync is not configured.", {
      requiredEnvironment: ["FOONTASY_EMAIL", "FOONTASY_PASSWORD"],
      error
    });
    return;
  }

  const state = globalForScheduler.foontasyForecastScheduler ?? { running: false, started: false };
  globalForScheduler.foontasyForecastScheduler = state;
  await runScheduledFoontasyPass(state, credentials);
}

export function activeScheduledFoontasyScopes(scopes: readonly FoontasySyncScope[], now: Date) {
  const seen = new Set<bigint>();
  return scopes.filter((scope) => {
    if (scope.sourceVariant !== "sports" || seen.has(scope.leagueId) || !activeFantasyScope(scope.leagueId, scope.season, now)) return false;
    seen.add(scope.leagueId);
    return true;
  });
}

async function runScheduledFoontasyPass(state: SchedulerState, credentials: FoontasySyncConfig) {
  if (state.running) return;
  state.running = true;
  try {
    const now = new Date();
    const scopes = activeScheduledFoontasyScopes(await loadFoontasySyncScopes(prisma, process.env, now), now);
    let session: ReturnType<typeof openFoontasySession> | undefined;
    const counts = { scopes: scopes.length, imported: 0, current: 0, unavailable: 0, failed: 0 };
    for (const scope of scopes) {
      const { sourceKey, season } = scope;
      const fields = { leagueId: String(scope.leagueId), sourceKey, season };
      const key = { source: "FOONTASY_SPORTS", leagueId: scope.leagueId, season };
      let lastGoodAt: Date | null = null;
      try {
        const target = await loadFoontasyScheduledTour(scope, now);
        lastGoodAt = target?.fetchedAt ?? null;
        if (!target) {
          await recordFootballSourceCheck(prisma, { ...key, status: "NO_OPEN_ROUND" });
          counts.unavailable++;
          logger.info("Foontasy has no open Sports.ru tour to import.", fields);
          continue;
        }
        const slot = new Date(now);
        slot.setUTCHours(4, 0, 0, 0);
        if (target.fetchedAt && target.fetchedAt >= slot && !foontasyImportDue(target.tour, target.fetchedAt, now)) {
          await recordFootballSourceCheck(prisma, { ...key, status: "CURRENT", lastGoodAt });
          counts.current++;
          logger.info("Foontasy already has a forecast for the open Sports.ru tour.", { ...fields, tourId: target.tour.tourId });
          continue;
        }

        const config = { ...credentials, ...scope };
        session ??= openFoontasySession(config);
        const result = await syncFoontasyForecasts(prisma, config, { readPage: await session, expectedTour: target.tour });
        await recordFootballSourceCheck(prisma, { ...key, status: "PUBLISHED", lastGoodAt: new Date() });
        counts.imported++;
        logger.info("Scheduled Foontasy forecasts synchronized.", { ...fields, tourId: target.tour.tourId, ...result });
      } catch (error) {
        const unavailable = error instanceof FoontasySourceUnavailableError;
        await recordFootballSourceCheck(prisma, { ...key, status: unavailable ? "PARTIAL" : "FAILED", lastGoodAt,
          reason: unavailable ? "SOURCE_UNAVAILABLE" : "FETCH_OR_APPLY" });
        if (unavailable) counts.unavailable++;
        else counts.failed++;
        logger.warn("Foontasy scheduled scope could not publish a forecast.", { ...fields, error });
      }
    }
    logger.info("Foontasy scheduled pass finished.", counts);
  } catch (error) {
    logger.error("Foontasy schedule planning failed; existing forecasts were preserved.", { error });
  } finally {
    state.running = false;
  }
}

export async function runSelectedFoontasyForecastSyncNow(configs: readonly FoontasySyncConfig[]) {
  const state = globalForScheduler.foontasyForecastScheduler ?? { running: false, started: false };
  globalForScheduler.foontasyForecastScheduler = state;
  if (state.running) return { started: false, succeeded: 0, failed: 0, unavailable: 0, scopes: [] };
  state.running = true;
  let succeeded = 0;
  let failed = 0;
  let unavailable = 0;
  const scopes: Array<Record<string, unknown>> = [];
  try {
    for (const config of configs) {
      const fields = {
        leagueId: String(config.leagueId),
        season: config.season,
        sourceKey: config.sourceKey,
        sourceVariant: config.sourceVariant,
        assistantLocation: safeAssistantLocation(config.url)
      };
      try {
        const result = await syncFoontasyForecasts(prisma, config);
        succeeded += 1;
        scopes.push({ ...fields, status: "SYNCED", ...result });
        logger.info("Manually selected Foontasy forecasts synchronized.", { ...fields, ...result });
      } catch (error) {
        if (error instanceof FoontasySourceUnavailableError) {
          unavailable += 1;
          scopes.push({ ...fields, status: "UNAVAILABLE", error: error.message });
          logger.warn("Selected Foontasy scope is not ready; other selected leagues will continue.", { ...fields, error });
          continue;
        }
        failed += 1;
        scopes.push({
          ...fields,
          status: "FAILED",
          error: error instanceof Error ? error.message : "Unknown Foontasy sync error"
        });
        logger.error("Selected Foontasy scope failed; other selected leagues will continue.", { ...fields, error });
      }
    }
  } finally {
    state.running = false;
  }
  return { started: true, succeeded, failed, unavailable, scopes };
}

async function loadFoontasyScheduledTour(scope: FoontasySyncScope, now: Date) {
  const contest = await prisma.fantasyContest.findUnique({
    where: { provider_leagueId_season: { provider: "SPORTS_RU", leagueId: scope.leagueId, season: scope.season } },
    select: {
      rules: true,
      providerRounds: {
        where: { provider: "SPORTS_RU", status: "OPENED" },
        select: { providerRoundId: true, status: true, startsAt: true, deadlineAt: true }
      }
    }
  });
  const tour = contest ? selectFoontasyScheduledTour(contest.rules, contest.providerRounds, now) : null;
  if (!tour) return null;

  const forecast = await prisma.foontasyForecast.aggregate({
    where: {
      leagueId: scope.leagueId, season: scope.season, sourceVariant: scope.sourceVariant,
      sourceSeasonId: tour.sourceSeasonId, sourceRoundNumber: tour.sourceRoundNumber, roundNumber: tour.roundNumber
    },
    _max: { fetchedAt: true }
  });
  return { tour, fetchedAt: forecast._max.fetchedAt };
}

export function selectFoontasyScheduledTour(rules: unknown, rounds: readonly FoontasyScheduleRound[], now: Date): FoontasyScheduledTour | null {
  const phase = currentSportsRuPhase(rules);
  if (!phase) return null;
  const roundsById = new Map(rounds.map((round) => [round.providerRoundId, round]));
  for (const [index, tour] of phase.tours.entries()) {
    const round = roundsById.get(tour.id);
    if (round?.status !== "OPENED") continue;
    const startsAt = round.startsAt ?? round.deadlineAt;
    if (!startsAt) continue;
    const closesAt = round.deadlineAt && round.deadlineAt < startsAt ? round.deadlineAt : startsAt;
    if (closesAt <= now) continue;
    return {
      tourId: tour.id,
      sourceSeasonId: phase.seasonId,
      sourceRoundNumber: index + 1,
      roundNumber: phase.canonicalOffset + index + 1,
      closesAt,
      refreshAt: new Date(startsAt.getTime() - SYNC_LEAD_TIME_MS)
    };
  }
  return null;
}

export function foontasyImportDue(tour: Pick<FoontasyScheduledTour, "refreshAt">, fetchedAt: Date | null, now: Date) {
  return fetchedAt === null || (fetchedAt < tour.refreshAt && now >= tour.refreshAt);
}

function safeAssistantLocation(url: string) {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return "invalid";
  }
}
