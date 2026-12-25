// @spec spec://modules/machete/FEAT-011-sports-live#source
import { measureJob } from "@/server/job-diagnostics";
import { SportsRuGraphqlHttpError } from "@/lib/providers/sports-ru-fantasy";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { collectNextProfile, registerLinkedProfiles } from "./collector";

const log = createLogger("sports-live:scheduler");
const runtime = globalThis as typeof globalThis & { sportsLiveWorkerStarted?: boolean };
export function startSportsLiveScheduler() {
  if (runtime.sportsLiveWorkerStarted || process.env.SPORTS_RU_FANTASY_SYNC_ENABLED === "false") return;
  runtime.sportsLiveWorkerStarted = true;
  let nextDiscovery = 0;
  async function tick() {
    let delay = 5_000;
    try {
      if (Date.now() >= nextDiscovery) {
        await measureJob("live-discovery", () => registerLinkedProfiles(prisma));
        nextDiscovery = Date.now() + 60_000;
      }
      if (await measureJob("live-profile", () => collectNextProfile(prisma))) delay = 100;
    } catch (error) {
      if (error instanceof SportsRuGraphqlHttpError && error.status === 429) {
        const value = error.retryAfter ?? "";
        const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
        delay = Math.max(60_000, Number.isFinite(ms) ? ms : 0);
      }
      log.error("Sports Live collection will retry.", { error, delay });
    } finally { setTimeout(tick, delay).unref(); }
  }
  setTimeout(tick, 1_000).unref();
}
