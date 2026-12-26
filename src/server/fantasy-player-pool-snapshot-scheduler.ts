/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import { leagueKey, type DailyLeague } from "./fantasy-source-registry";
import { spawnHeavyJob } from "@/server/heavy-job-process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";
import { refreshFantasyPlayerPoolSnapshots, type FantasyPlayerPoolSnapshotRefreshResult } from "@/machete/fantasy-player-pool-snapshots";
const logger = createLogger("fantasy-player-pool-snapshots:scheduler");
let activeRefresh: { key: string; work: Promise<FantasyPlayerPoolSnapshotRefreshResult> } | undefined;

// Coalesce duplicates only for the same scope. Different leagues wait their turn.
export async function runFantasyPlayerPoolSnapshotRefreshNow(trigger: "SCHEDULED" | "MANUAL" = "MANUAL", scope?: DailyLeague) {
  const key = scope ? leagueKey(scope) : "all";
  while (activeRefresh) {
    if (activeRefresh.key === key) return activeRefresh.work;
    await activeRefresh.work.catch(() => undefined);
  }
  const work = refreshPool(trigger, scope).finally(() => { activeRefresh = undefined; });
  activeRefresh = { key, work };
  return work;
}

async function refreshPool(trigger: "SCHEDULED" | "MANUAL", scope?: DailyLeague) {
  const script = join(process.cwd(), "scripts", "player-pool-refresh.cjs");
  const work = existsSync(script)
    ? runPlayerPoolRefreshProcess(script, false, scope)
    : refreshFantasyPlayerPoolSnapshots(prisma, scope ?? {});
  const result = await work;
  logger.info("Fantasy player-pool snapshot cycle finished.", { trigger, ...result });
  if (!result.snapshots || result.failed.length) throw new Error("Some leagues kept their previous READY snapshot");
  return result;
}

/** Full refresh keeps the scheduler's running lock until the child has exited. */
export function runPlayerPoolRefreshProcess(script: string, onlyMissing: boolean, scope?: DailyLeague, lineupsOnly = false) {
  return new Promise<FantasyPlayerPoolSnapshotRefreshResult>((resolve, reject) => {
    const flags = scope ? ["--league-id", String(scope.leagueId), "--season", scope.season] : [];
    const child = spawnHeavyJob([script, ...flags, ...(onlyMissing ? ["--only-missing"] : []), ...(lineupsOnly ? ["--lineups-only"] : [])], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    let result: FantasyPlayerPoolSnapshotRefreshResult | undefined;
    child.on("message", (message: unknown) => {
      if (!message || typeof message !== "object" || !("type" in message) || message.type !== "player-pool-result" || !("result" in message)) return;
      const value = message.result as FantasyPlayerPoolSnapshotRefreshResult | undefined;
      if (value && Number.isInteger(value.scopes) && Number.isInteger(value.snapshots) && Number.isInteger(value.players) && Array.isArray(value.failed)) result = value;
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0 && result) resolve(result);
      else reject(new Error(`Isolated player-pool refresh failed (code=${code}, signal=${signal}, result=${Boolean(result)}).`));
    });
  });
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes */
export async function refreshChangedLineupTeams() {
  const script = join(process.cwd(), "scripts", "player-pool-refresh.cjs");
  const result = existsSync(script)
    ? await runPlayerPoolRefreshProcess(script, false, undefined, true)
    : await refreshFantasyPlayerPoolSnapshots(prisma, { lineupsOnly: true });
  logger.info("Finished checking forecast lineups for changed teams.", { ...result });
  if (result.failed.length) throw new Error("Some changed teams kept the previous forecast.");
}
