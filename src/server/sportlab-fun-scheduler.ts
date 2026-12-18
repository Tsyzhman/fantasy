/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#sportlab-fun */
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { sportLabFunSession, sportLabLeagueKeys } from "@/lib/providers/sportlab-fun";
import { publishSportLabFunForecast } from "@/machete/sportlab-fun";
import { loadActiveFantasySourceScopes } from "./fantasy-source-registry";

const logger = createLogger("sportlab-fun:scheduler");
const refreshIntervalMs = 60 * 60 * 1000;
const globalForScheduler = globalThis as typeof globalThis & { sportLabFunScheduler?: boolean };

export function startSportLabFunScheduler() {
  if (process.env.SPORTLAB_FUN_SYNC_ENABLED !== "true" || globalForScheduler.sportLabFunScheduler) return;
  const email = process.env.SPORTLAB_EMAIL?.trim();
  const password = process.env.SPORTLAB_PASSWORD;
  if (!email || !password) {
    logger.warn("SportLab FUN is enabled without its worker credentials.");
    return;
  }
  const credentials = { email, password };
  globalForScheduler.sportLabFunScheduler = true;

  async function run() {
    try {
      const activeScopes = await loadActiveFantasySourceScopes(prisma);
      const scopes = activeScopes.flatMap((scope) => {
        const leagueKey = sportLabLeagueKeys.get(scope.leagueId);
        return leagueKey ? [{ leagueKey, leagueId: scope.leagueId, season: scope.season }] : [];
      });
      if (!scopes.length) return;
      const getForecast = await sportLabFunSession(credentials);
      let updated = 0;
      let failed = 0;
      let unavailable = 0;
      for (const { leagueKey, ...scope } of scopes) {
        const observedAt = new Date();
        try {
          const forecast = await getForecast(leagueKey);
          const result = await publishSportLabFunForecast(prisma, scope, forecast, observedAt);
          if (result.rounds.length) updated++;
          else unavailable++;
          logger.info("SportLab FUN scope checked.", { leagueKey, ...result });
        } catch (error) {
          failed++;
          logger.warn("SportLab FUN scope failed.", { leagueKey, error });
        }
      }
      logger.info("SportLab FUN pass finished.", { updated, unavailable, failed, scopes: scopes.length });
    } catch (error) {
      logger.warn("SportLab FUN pass failed.", { error });
    } finally {
      setTimeout(run, refreshIntervalMs).unref();
    }
  }

  setTimeout(run, 10_000).unref();
}
