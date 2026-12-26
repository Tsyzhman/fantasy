/** @spec spec://common/INFRA-006-continuous-deployment#observability */
import { snapshotJobActivity } from "./job-diagnostics";
import { snapshotCacheMetrics } from "@/lib/expiring-promise-cache";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
type SqlSummary = { count: number; totalMs: number; maxMs: number };
type DiagnosticState = { queries: Map<string, SqlSummary>; windowStart: number; started: boolean };
// Instrumentation and route chunks can contain separate copies of this module.
const diagnosticsGlobal = globalThis as typeof globalThis & { __fantasyRuntimeDiagnosticsV1?: DiagnosticState };
const state = diagnosticsGlobal.__fantasyRuntimeDiagnosticsV1 ??= { queries: new Map(), windowStart: Date.now(), started: false };
const queries = state.queries;
export function recordSqlQuery(query: string, durationMs: number) {
  const template = query.replace(/\$\d+(?:\s*,\s*\$\d+)+/g, "?list");
  const fingerprint = createHash("sha256").update(template).digest("hex").slice(0, 16);
  const key = queries.has(fingerprint) || queries.size < 127 ? fingerprint : "other";
  const old = queries.get(key) ?? { count: 0, totalMs: 0, maxMs: 0 };
  old.count++; old.totalMs += durationMs; old.maxMs = Math.max(old.maxMs, durationMs); queries.set(key, old);
  if (durationMs >= 500) console.warn(JSON.stringify({ scope: "sql-slow", timestamp: new Date().toISOString(), pid: process.pid, commit: process.env.APP_RELEASE_COMMIT, fingerprint, durationMs }));
}
export function diagnosticSqlWindow() {
  const sorted = [...queries].sort((a, b) => b[1].totalMs - a[1].totalMs);
  const sum = (start: number) => sorted.slice(start).reduce((acc, [, row]) => ({
    count: acc.count + row.count, totalMs: acc.totalMs + row.totalMs, maxMs: Math.max(acc.maxMs, row.maxMs)
  }), { count: 0, totalMs: 0, maxMs: 0 });
  return { windowStart: state.windowStart, fingerprints: queries.size, totals: sum(0), outsideTop: sum(20),
    top: sorted.slice(0, 20).map(([fingerprint, metrics]) => ({ fingerprint, ...metrics })) };
}

// Only completed windows are additive. Keep the synchronous swap before any await.
export function finishSqlWindow(now: number) {
  if (now - state.windowStart < 300_000) return null;
  const snapshot = { ...diagnosticSqlWindow(), windowEnd: now, complete: true };
  queries.clear();
  state.windowStart = now;
  return snapshot;
}

export function startRuntimeDiagnostics() {
  if (state.started || process.env.NODE_ENV !== "production") return; state.started = true;
  const lag = monitorEventLoopDelay({ resolution: 20 }); lag.enable();
  let priorCpu = process.cpuUsage(), priorTime = Date.now();
  let nextStorageAt = 0;
  let priorDb: { at: number; bytes: bigint; files: bigint } | null = null;
  const timer = setInterval(async () => {
    const now = Date.now(), cpu = process.cpuUsage(), memory = process.memoryUsage();
    console.info(JSON.stringify({ scope: "runtime-diagnostics", timestamp: new Date(now).toISOString(), pid: process.pid, commit: process.env.APP_RELEASE_COMMIT,
      role: process.env.INGESTION_WORKER_IN_PROCESS === "true" ? "worker" : "web", memory,
      caches: snapshotCacheMetrics(), jobs: snapshotJobActivity(),
      cpuPercent: ((cpu.user + cpu.system - priorCpu.user - priorCpu.system) / ((now - priorTime) * 1000)) * 100,
      eventLoopMs: { p95: lag.percentile(95) / 1e6, max: lag.max / 1e6 }, sql: finishSqlWindow(now) }));
    priorCpu = cpu; priorTime = now; lag.reset();
    if (process.env.INGESTION_WORKER_IN_PROCESS !== "true") return;
    try {
      const { prisma } = await import("@/lib/db");
      if (now >= nextStorageAt) {
        nextStorageAt = now + 86_400_000;
        const storage = await prisma.$queryRaw<Array<{ name: string; bytes: string; indexes: string }>>`
          SELECT relname::text AS name, pg_total_relation_size(relid)::text AS bytes, pg_indexes_size(relid)::text AS indexes
          FROM pg_stat_user_tables WHERE schemaname = 'public'
          UNION ALL SELECT 'DATABASE', pg_database_size(current_database())::text, '0'`;
        // Cross-competition evidence is valid even without a Sports contest.
        // Never drop requests based on this classification.
        const queue = await prisma.$queryRaw<Array<{ kind: string; entries: number; attempted: number; oldest: Date }>>`
          SELECT CASE WHEN EXISTS (
            SELECT 1 FROM sports_ru_fantasy_contests c WHERE c.provider = 'SPORTS_RU'
              AND c.league_id = q.league_id AND c.season = q.season
          ) THEN 'direct' ELSE 'cross-competition' END AS kind,
            count(*)::int AS entries, count(*) FILTER (WHERE attempts > 0)::int AS attempted,
            min(requested_at) AS oldest
          FROM fantasy_player_pool_refresh_requests q GROUP BY 1`;
        console.info(JSON.stringify({ scope: "database-storage", timestamp: new Date(now).toISOString(), storage, queue }));
      }
      const [row] = await prisma.$queryRaw<Array<{ bytes: bigint; files: bigint }>>`SELECT temp_bytes AS bytes, temp_files AS files FROM pg_stat_database WHERE datname = current_database()`;
      if (row && priorDb && row.bytes >= priorDb.bytes && row.files >= priorDb.files) console.info(JSON.stringify({ scope: "database-window", timestamp: new Date(now).toISOString(), start: new Date(priorDb.at).toISOString(), seconds: (now - priorDb.at) / 1000, tempBytes: String(row.bytes - priorDb.bytes), tempFiles: String(row.files - priorDb.files) }));
      if (row) priorDb = { ...row, at: now };
    } catch { console.error("Database diagnostic interval unavailable"); }
  }, 60000); timer.unref();
}

// No SQL text, parameters, user IDs, environment or process arguments.
export async function workerResources() {
  if (process.platform !== "linux") return {};
  const files = ["memory.current", "memory.stat", "memory.events", "cpu.stat", "memory.pressure", "io.pressure", "cpu.pressure"];
  const values = await Promise.all(files.map(name => readFile("/sys/fs/cgroup/" + name, "utf8").catch(() => "")));
  const [current, memory, events, cpu, ...pressure] = values;
  const counters = (value: string, keys: string[]) => Object.fromEntries(value.split("\n").flatMap(line => {
    const [key, count] = line.split(" ");
    return keys.includes(key) && Number.isFinite(Number(count)) ? [[key, Number(count)]] : [];
  }));
  return {
    bytes: current ? Number(current) : null,
    ...counters(memory, ["anon", "file"]),
    ...counters(events, ["high", "max", "oom", "oom_kill"]),
    ...counters(cpu, ["usage_usec", "throttled_usec"]),
    psiTotalUs: pressure.map(value => [...value.matchAll(/total=(\d+)/g)].map(match => Number(match[1])))
  };
}

export function observeHeavyJob(job: string) {
  let reading = false;
  async function sample() {
    if (reading) return;
    reading = true;
    try {
      console.info(JSON.stringify({ scope: "heavy-job", job, pid: process.pid, at: new Date().toISOString(),
        rss: process.memoryUsage.rss(), cpu: process.cpuUsage(), group: await workerResources() }));
    } finally { reading = false; }
  }
  void sample();
  const timer = setInterval(() => void sample(), 10_000);
  timer.unref();
  return () => clearInterval(timer);
}
