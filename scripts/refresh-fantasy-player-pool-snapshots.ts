/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import { measureJob, observeJobDatabase, recordProcessStatement } from "../src/server/job-diagnostics";
import { recordSqlQuery, diagnosticSqlWindow, observeHeavyJob } from "../src/server/runtime-diagnostics";
import { PrismaClient } from "@prisma/client";

import { refreshFantasyPlayerPoolSnapshots } from "../src/machete/fantasy-player-pool-snapshots";

async function main() {
  const onlyMissing = process.argv.includes("--only-missing");
  const lineupsOnly = process.argv.includes("--lineups-only");
  if (lineupsOnly && onlyMissing) throw new Error("Choose one refresh mode.");
  const args = process.argv.slice(2).filter((arg) => arg !== "--only-missing" && arg !== "--lineups-only");
  for (let index = 0; index < args.length; index += 2) {
    if (!["--league-id", "--season"].includes(args[index])) throw new Error(`Unknown argument: ${args[index]}`);
    if (args.indexOf(args[index]) !== index) throw new Error(`Duplicate argument: ${args[index]}`);
  }
  const value = (flag: string) => {
    const index = args.indexOf(flag);
    if (index < 0) return undefined;
    const result = args[index + 1];
    if (!result || result.startsWith("--")) throw new Error(`${flag} requires a value`);
    return result;
  };
  const leagueId = value("--league-id");
  const season = value("--season");
  if (season && !leagueId) throw new Error("--season requires --league-id");
  const prisma = new PrismaClient({ log: [{ level: "query", emit: "event" }] });
  observeJobDatabase(prisma);
  prisma.$on("query", event => {
    recordSqlQuery(event.query, event.duration);
    recordProcessStatement(event.duration);
  });
  const stop = observeHeavyJob("pool");
  const startedAt = performance.now();
  try {
    const result = await refreshFantasyPlayerPoolSnapshots(prisma, {
      onlyMissing,
      lineupsOnly,
      ...(leagueId ? { leagueId: BigInt(leagueId) } : {}),
      ...(season ? { season } : {})
    });
    console.log(JSON.stringify({ ...result, elapsedMs: Math.round(performance.now() - startedAt), memory: process.memoryUsage() }, null, 2));
    if (process.send) {
      await new Promise<void>((resolve, reject) => process.send!({ type: "player-pool-result", result }, (error) => error ? reject(error) : resolve()));
    } else if (result.failed.length > 0 || result.scopes === 0) process.exitCode = 1;
  } finally {
    stop();
    console.log(JSON.stringify({ scope: "pool-sql", leagueId, ...diagnosticSqlWindow() }));
    await prisma.$disconnect();
    if (process.connected) process.disconnect?.();
  }
}

// A stopped worker must not leave an orphan that overlaps its replacement.
if (process.send) process.once("disconnect", () => process.exit(process.exitCode ?? 0));

void measureJob("pool-child", main, console.error).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
