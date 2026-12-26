/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#protocols */
import { officialRequest } from "./official-request";
import type { PrismaClient } from "@prisma/client";
import { fetchKhlProtocol } from "@/providers/khl-mobile/protocol-transport";
import { importKhlProtocolHtml } from "./protocol-import";
import { enqueueKhl } from "./jobs";
import { runNextKhl } from "./coordinator";
import { lockValidLease } from "./lease";

/** Source validation errors belong to one match; access/lease/storage failures do not. */
export function isProtocolValidationError(message: string) {
  return message === 'DNP_STATS_CONFLICT' || /^PROTOCOL_/.test(message) && /INVALID|MISMATCH|DUPLICATE|NOT_SINGLE_MATCH/.test(message);
}

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
export const dailyProtocolWindowMs = 13 * 60_000;
type ProtocolMode = "manual" | "daily";

/** A daily queue is built before its last match commits. Without the window
 * allowance that match would always miss its next weekly run by seconds. */
export function protocolRefreshDue(startsAt: Date, completedAt: Date | undefined, now: Date, failed = false, mode: ProtocolMode = "manual") {
  if (!completedAt) return true;
  const age = now.getTime() - startsAt.getTime();
  const weeklyTtl = 7 * 86400000 - (mode === "daily" ? dailyProtocolWindowMs : 0);
  const ttl = failed || age < 3 * 86400000 ? 50 * 60000 : age < 7 * 86400000 ? 23 * 3600000 : weeklyTtl;
  return now.getTime() - completedAt.getTime() >= ttl;
}

/** Unseen and previously incomplete matches must not wait behind weekly corrections. */
export function protocolRefreshPriority(startsAt: Date, completedAt: Date | undefined, now: Date, failed = false) {
  if (!completedAt) return 0;
  if (failed) return 1;
  const age = now.getTime() - startsAt.getTime();
  return age < 3 * 86400000 ? 2 : age < 7 * 86400000 ? 3 : 4;
}

export function protocolQueueOrder<T extends { externalId: string; match: { startsAt: Date } | null }>(
  matches: T[], contestId: string, now: Date, seen: ReadonlyMap<string, Date>, errors: ReadonlyMap<string, string>, mode: ProtocolMode = "manual"
) {
  return matches.filter(m => m.match && protocolRefreshDue(m.match.startsAt, seen.get(`${contestId}:${m.externalId}`), now, errors.has(`${contestId}:${m.externalId}`), mode)).sort((a, b) => {
    const keyA = `${contestId}:${a.externalId}`, keyB = `${contestId}:${b.externalId}`;
    const seenA = seen.get(keyA), seenB = seen.get(keyB);
    return protocolRefreshPriority(a.match!.startsAt, seenA, now, errors.has(keyA)) - protocolRefreshPriority(b.match!.startsAt, seenB, now, errors.has(keyB))
      || (seenA?.getTime() ?? 0) - (seenB?.getTime() ?? 0);
  });
}

/** Reserve a seventh of settled fixtures *in addition* to the recent games.
 * No extra concurrency, no splitting a lease, and no work after the time budget. */
export function dailyProtocolBatches(urgent: number, settled: number) {
  return Math.min(100, Math.max(40, Math.ceil((urgent + Math.ceil(settled / 7)) / 2)));
}

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations
 * One daily pass owns this queue. Never keep it between invocations. */
async function prepareProtocolQueue(db: PrismaClient, contestId: string, mode: ProtocolMode) {
  const now = new Date(), provider = "KHL_PROTOCOL";
  const source = await db.khlSourceContract.findUnique({ where: { provider } });
  const priorCoverage = source?.coverage as { retryAfter?: string; accessError?: string } | null;
  const retryAfter = priorCoverage?.retryAfter;
  if (source?.definitionVersion === "khl-protocol-v2" && retryAfter && new Date(retryAfter) > now && !isProtocolValidationError(priorCoverage?.accessError ?? '')) {
    return { blocked: priorCoverage?.accessError ?? "PROTOCOL_SOURCE_BACKOFF" } as const;
  }
  const contest = await db.khlContest.findUniqueOrThrow({ where: { id: contestId }, select: { seasonId: true } });
  const matches = await db.khlExternalEntityMap.findMany({ where: { provider: "KHL", entityType: "match", match: { seasonId: contest.seasonId, status: "FINAL", startsAt: { lte: now } } }, select: { externalId: true, providerScope: true, match: { select: { startsAt: true } } }, orderBy: { match: { startsAt: "desc" } }, take: 1000 });
  const checkpoints = await db.khlProviderCheckpoint.findMany({ where: { provider, jobType: "MATCH", scope: { startsWith: `${contestId}:` } }, select: { scope: true, completedAt: true, cursor: true }, take: 1000 });
  const seen = new Map(checkpoints.map(c => [c.scope, c.completedAt]));
  const isolated = new Map(checkpoints.map(c => [c.scope, (c.cursor as { quarantinedRows?: number }).quarantinedRows ?? 0]));
  const errors = new Map(checkpoints.flatMap(c => {
    const error = (c.cursor as { error?: string }).error;
    return error ? [[c.scope, error] as const] : [];
  }));
  const due = protocolQueueOrder(matches, contestId, now, seen, errors, mode);
  const priority = (row: typeof matches[number]) => {
    const key = contestId + ":" + row.externalId;
    return protocolRefreshPriority(row.match!.startsAt, seen.get(key), now, errors.has(key));
  };
  const urgent = due.filter(m => priority(m) < 4).length;
  const settled = matches.filter(m => m.match && priority(m) === 4).length;
  const queue = { provider, contestId, due, errors, isolated, urgent, settled };
  if (!due.length) return queue;
  const data = { capabilities: ["player_match_protocol", "attack_time", "pp_pk_time"], permissionStatus: "PUBLIC_READ", evidence: "User-authorized anonymous public protocol REST reads via curl_cffi; no browser or user session", definitionVersion: "khl-protocol-v2" };
  await db.khlSourceContract.upsert({ where: { provider }, create: { provider, ...data, coverage: {} }, update: data });
  return queue;
}
type ProtocolQueue = Exclude<Awaited<ReturnType<typeof prepareProtocolQueue>>, { blocked: string }>;

/** The CLI still runs one leased batch. Each subsequent batch in a daily pass
 * gets a new lease and commits its own per-match recovery checkpoints. */
export async function refreshKhlProtocols(db: PrismaClient, contestId: string) {
  const queue = await prepareProtocolQueue(db, contestId, "manual");
  if ("blocked" in queue || !queue.due.length) return;
  return runProtocolBatch(db, queue);
}

async function runProtocolBatch(db: PrismaClient, queue: ProtocolQueue) {
  const { provider, contestId, due, errors, isolated } = queue;
  const job = await enqueueKhl(db, provider, contestId, "PROTOCOLS");
  const result = await runNextKhl(db, { "KHL_PROTOCOL:PROTOCOLS": async (job, signal) => {
    let imported = 0, processed = 0;
    for (const match of due.slice(0, 2)) {
      const scope = `${contestId}:${match.externalId}`, lease = { id: job.id, token: job.leaseToken };
      try {
        const { html } = await officialRequest(db, () => fetchKhlProtocol(match.providerScope, match.externalId, signal));
        if (signal.aborted) throw new Error("LEASE_LOST");
        const report = await importKhlProtocolHtml(db, { contestId, officialMatchId: match.externalId, html, observedAt: new Date(), lease });
        isolated.set(scope, report.quarantinedRows);
        errors.delete(scope);
        imported++;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'PROTOCOL_FAILED';
        if (signal.aborted || !isProtocolValidationError(message)) throw error;
        await db.$transaction(async tx => {
          await lockValidLease(tx, lease);
          const key = { provider, scope, jobType: 'MATCH' };
          const value = { cursor: { error: message }, completedAt: new Date() };
          await tx.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: key }, create: { ...key, ...value }, update: value });
        });
        errors.set(scope, message);
      }
      processed++;
    }
    const coverage = { imported, remaining: due.length - processed, deferredMatches: errors.size,
      quarantinedRows: [...isolated.values()].reduce((total, count) => total + count, 0),
      errors: [...errors].slice(0, 100).map(([scope, error]) => ({ scope, error })), accessError: null };
    await db.khlSourceContract.update({ where: { provider }, data: { coverage, ...(imported ? { lastSuccessAt: new Date() } : {}) } });
    return coverage;
  } }, job.id);
  if (result?.status === 'DONE' && errors.size) await db.khlSourceContract.update({ where: { provider }, data: { health: 'DEGRADED' } });
  if (result && "error" in result && result.error && result.error !== "KHL_OFFICIAL_SOURCE_BACKOFF") await db.khlSourceContract.update({ where: { provider }, data: { health: "DEGRADED", coverage: { accessError: result.error, retryAfter: new Date(Date.now() + (/HTTP_40[13]|HTTP_429/.test(result.error!) ? 86400000 : 50 * 60000)).toISOString() } } });
  return result;
}

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
export async function refreshDailyProtocols(db: PrismaClient, contestId: string, deadline: number) {
  const queue = await prepareProtocolQueue(db, contestId, "daily");
  if ("blocked" in queue) throw new Error(queue.blocked);
  const { urgent, settled } = queue;
  const maxBatches = dailyProtocolBatches(urgent, settled);
  const result = await drainProtocolQueue(queue, deadline, () => runProtocolBatch(db, queue), maxBatches);
  return { ...result, urgent, urgentRemaining: Math.max(0, urgent - 2 * result.batches), settled, maxBatches };
}

export async function drainProtocolQueue<T>(
  queue: { due: T[]; errors: ReadonlyMap<string, string> },
  deadline: number,
  next: () => Promise<{ status: string; error?: string } | null>,
  maxBatches = 40
) {
  const { due, errors } = queue;
  let batches = 0;
  while (due.length && batches < maxBatches && Date.now() < deadline) {
    const result = await next();
    if (!result) return { remaining: due.length, deferred: "LEASE_BUSY", batches, deferredMatches: errors.size };
    if (result.status !== "DONE") throw new Error(result.error ?? result.status);
    due.splice(0, 2);
    batches++;
  }
  if (due.length) return { remaining: due.length, deferred: "DAILY_BUDGET", batches, deferredMatches: errors.size };
  if (errors.size) throw new Error(`PROTOCOL_MATCHES_DEFERRED:${errors.size}`);
  return { remaining: 0, batches };
}
