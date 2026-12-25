/** @spec spec://modules/khl/FEAT-012-khl-squad#table
 * @spec spec://common/INFRA-006-continuous-deployment#heavy-jobs */
import { PrismaClient } from "@prisma/client";
import { buildKhlWorkbook, loadKhlExport } from "../src/server/khl/player-export";
import type { ExportFile, ExportSelection } from "../src/server/khl/export-process";

async function generate({ contestId, historyWindow }: ExportSelection): Promise<ExportFile> {
  const started = performance.now(), initialCpu = process.cpuUsage();
  const db = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  let queries = 0, sqlMs = 0;
  db.$on("query", event => { queries++; sqlMs += event.duration; });
  const result = await loadKhlExport(db, contestId, historyWindow).finally(() => db.$disconnect());
  const hydrated = performance.now();
  const bytes = await buildKhlWorkbook(result);
  const cpu = process.cpuUsage(initialCpu);
  console.info(JSON.stringify({
    scope: "khl-export", players: result.players.length, bytes: bytes.length, queries, sqlMs,
    loadMs: Math.round(hydrated - started), workbookMs: Math.round(performance.now() - hydrated),
    rss: process.memoryUsage.rss(), peakKiB: process.resourceUsage().maxRSS,
    cpuMs: Math.round((cpu.system + cpu.user) / 1000)
  }));
  return { bytes, asOf: result.asOf, revision: result.revision, count: result.players.length };
}

if (!process.send) throw new Error("KHL_EXPORT_REQUIRES_IPC");
process.on("disconnect", () => process.exit(0));
process.on("message", async (selection: ExportSelection) => {
  const output = await generate(selection).then(file => ({ file, rss: process.memoryUsage.rss() })).catch((e: unknown) =>
    ({ error: e instanceof Error && e.message === "EXPORT_POOL_LIMIT" ? e.message : "EXPORT_FAILED" }));
  process.send!(output, (error: Error | null) => {
    if (error) process.exit(1);
  });
});
