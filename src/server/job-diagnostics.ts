/** @spec spec://common/INFRA-006-continuous-deployment#observability */
import { AsyncLocalStorage } from "node:async_hooks";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { PrismaClient } from "@prisma/client";

const jobs = [
  "statistics", "public-calendar", "sports-prices", "foontasy", "sportlab", "squads", "trends", "player-history-gaps",
  "model", "pool", "quality", "plans", "ingestion", "football-odds", "khl-odds", "sorare",
  "session-retention", "season-retention", "deadlines", "telegram", "live-discovery", "live-profile",
  "fpl", "lineups", "khl-runner", "franchise-import", "model-child", "pool-child"
] as const;
type Job = typeof jobs[number];
type Counts = { calls: number; errors: number; elapsedMs: number };
type Run = { job: Job; startedAt: number; counts: Counts; peakConcurrent: number };
type JobTotals = { started: number; finished: number; overlaps: number };
type JobSnapshot = JobTotals & { running: number; oldestMs?: number };
type State = {
  local: AsyncLocalStorage<Run>;
  active: Set<Run>;
  totals: Map<Job, JobTotals>;
  idleMonitors: ReturnType<typeof monitorEventLoopDelay>[];
  statements: number;
  sqlMs: number;
  clients: WeakSet<PrismaClient>;
};
const shared = globalThis as typeof globalThis & { __fantasyJobsV2?: State };
const state: State = shared.__fantasyJobsV2 ??= {
  local: new AsyncLocalStorage<Run>(), active: new Set<Run>(), totals: new Map(), idleMonitors: [],
  statements: 0, sqlMs: 0, clients: new WeakSet<PrismaClient>()
};

export function dailyJob(name: string): Job {
  const part = name.split("/").at(-1) as Job;
  return jobs.includes(part) ? part : "statistics";
}

function enabled() {
  return process.env.FANTASY_JOB_DIAGNOSTICS !== "false" &&
    (process.env.NODE_ENV === "production" || process.env.FANTASY_JOB_DIAGNOSTICS === "true");
}

/** Cumulative since process start. Count live slots independently from completed runs. */
export function snapshotJobActivity() {
  if (!enabled()) return undefined;
  const snapshot: Partial<Record<Job, JobSnapshot>> = {};
  for (const [job, totals] of state.totals) snapshot[job] = { ...totals, running: 0 };
  const now = performance.now();
  for (const run of state.active) {
    const row = snapshot[run.job]!;
    row.running++;
    row.oldestMs = Math.max(row.oldestMs ?? 0, Math.round(now - run.startedAt));
  }
  return snapshot;
}

// Prisma 5 emits physical SQL events outside the originating async context.
// Count logical calls in context (including raw and transactional calls).
// Physical statements, CPU and RSS describe the whole process in this interval.
export function recordProcessStatement(duration: number) {
  state.statements++;
  state.sqlMs += duration;
}

export function observeJobDatabase<T extends PrismaClient>(db: T): T {
  if (!enabled() || state.clients.has(db)) return db;
  state.clients.add(db);
  db.$use((params, next) => {
    const run = state.local.getStore();
    if (!run || !state.active.has(run)) return next(params);
    const start = performance.now();
    run.counts.calls++;
    return next(params).catch(error => {
      run.counts.errors++;
      throw error;
    }).finally(() => { run.counts.elapsedMs += performance.now() - start; });
  });
  return db;
}

export async function measureJob<T>(job: Job, run: () => Promise<T>,
  log: (msg: string) => void = console.info): Promise<T> {
  if (!enabled() || !jobs.includes(job)) return run();
  const started = performance.now(), cpu = process.cpuUsage(), rss = process.memoryUsage.rss();
  const { statements, sqlMs } = state;
  // A histogram owns native memory. Never share a live window between concurrent jobs.
  const lag = state.idleMonitors.pop() ?? monitorEventLoopDelay({ resolution: 20 });
  lag.reset();
  lag.enable();
  const totals = state.totals.get(job) ?? { started: 0, finished: 0, overlaps: 0 };
  if (!totals.started) state.totals.set(job, totals);
  if (totals.started > totals.finished) totals.overlaps++;
  totals.started++;
  const slot: Run = { job, startedAt: started, counts: { calls: 0, elapsedMs: 0, errors: 0 }, peakConcurrent: 1 };
  state.active.add(slot);
  for (const other of state.active) other.peakConcurrent = Math.max(other.peakConcurrent, state.active.size);
  let status = "threw";
  try {
    const value = await state.local.run(slot, run);
    status = value === false || value === null ? "negative" : "returned";
    return value;
  } finally {
    state.active.delete(slot);
    totals.finished++;
    lag.disable();
    const used = process.cpuUsage(cpu);
    const processWindow = {
      peakConcurrent: slot.peakConcurrent, statements: state.statements - statements, sqlMs: state.sqlMs - sqlMs,
      rssBefore: rss, rssAfter: process.memoryUsage.rss(), cpuMs: Math.round((used.user + used.system) / 1000),
      maxLagMs: lag.count ? Math.round(lag.max / 1e4) / 100 : null
    };
    if (state.idleMonitors.length < 4) state.idleMonitors.push(lag);
    try {
      log(JSON.stringify({ scope: "job-diagnostics", job, pid: process.pid, commit: process.env.APP_RELEASE_COMMIT,
        timestamp: new Date().toISOString(), status, elapsedMs: Math.round(performance.now() - started),
        orm: { ...slot.counts, elapsedMs: Math.round(slot.counts.elapsedMs) }, processWindow }));
    } catch { /* A closed output stream must not change job completion. */ }
  }
}
