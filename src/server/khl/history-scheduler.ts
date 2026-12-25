/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { fetchMobileRange } from "@/providers/khl-mobile/transport";
import { fetchHockeyHistory, parseHockeyHistory } from "@/providers/sports-ru-hockey/history";
import { importCalendar } from "./data-layer";
import { importHockeyHistory } from "./history-import";
import { enqueueKhl } from "./jobs";
import { runNextKhl } from "./coordinator";
import { lockValidLease } from "./lease";
import { hockeyTeamLinks } from "@/providers/sports-ru-hockey/teams";

/** Retry isolated profile failures on the next scheduled pass without repeating them in one cycle. */
export function historyProfileRetryState(cursor: { error?: string; quarantined?: string[] } | undefined, completedAt: Date | undefined, now: Date) {
  if (!cursor?.error && !cursor?.quarantined?.some(q => q.startsWith('HISTORY_DNP_CONFLICT:'))) return 'NONE';
  return completedAt && now.getTime() - completedAt.getTime() < 50 * 60000 ? 'WAIT' : 'DUE';
}

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations
 * Checkpoints are the durable cursor. When a club plays again before the
 * backlog clears, reserve every fifth slot for the oldest overdue card.
 * Never reinsert a card already served in the same batch.
 */
export function orderHistoryProfiles<T>(rows: { player: T; urgent: boolean; checkedAt: number }[], now: number) {
  const oldest = rows.filter(row => row.checkedAt <= now - 48 * 3_600_000)
    .sort((a, b) => a.checkedAt - b.checkedAt);
  const primary = rows.slice().sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.checkedAt - b.checkedAt);
  const selected = new Set<typeof rows[number]>();
  let regular = 0, reserved = 0;
  while (selected.size < Math.min(rows.length, 20)) {
    while (selected.has(primary[regular])) regular++;
    while (reserved < oldest.length && selected.has(oldest[reserved])) reserved++;
    const useOldest = selected.size % 5 === 4 && reserved < oldest.length;
    selected.add(useOldest ? oldest[reserved++] : primary[regular++]);
  }
  return [...selected].map(row => row.player);
}

export async function refreshKhlHistory(db: PrismaClient, contestId: string, refreshSince?: Date, deadline = Infinity) {
  const contest = await db.khlContest.findUniqueOrThrow({ where: { id: contestId }, include: { season: true } });
  const job = await enqueueKhl(db, "SPORTS_RU_STATS", contestId, "HISTORY");
  return runNextKhl(db, { "SPORTS_RU_STATS:HISTORY": async (job, signal) => {
    const lease = { id: job.id, token: job.leaseToken }, now = new Date();
    if (!contest.calendarObservedAt || now.getTime() - contest.calendarObservedAt.getTime() > 3600000) {
      const maps = await db.khlExternalEntityMap.findMany({ where: { seasonId: contest.seasonId, entityType: "season", providerScope: "global" } });
      const stageId = maps.find(m => m.provider === "KHL_MOBILE")?.externalId, officialSeasonId = maps.find(m => m.provider === "KHL")?.externalId;
      if (!stageId || !officialSeasonId) throw new Error("SEASON_MAPPING_UNAVAILABLE");
      const from = new Date(now.getTime() - 13 * 86400000), to = new Date(now.getTime() + 28 * 86400000);
      const calendar = await fetchMobileRange({ stageId, from, to, signal });
      await importCalendar(db, { contestId, stageId, officialSeasonId, ...calendar, from, to, batchId: randomUUID(), observedAt: now, lease });
    }
    const pool = await db.khlFantasyPlayer.findMany({ where: { contestId, active: true }, orderBy: { id: "asc" }, take: 1000 });
    const checkpoints = await db.khlProviderCheckpoint.findMany({ where: { provider: "SPORTS_RU_STATS", jobType: "PLAYER", scope: { in: pool.map(p => p.id) } }, take: 1000 });
    const checkMap = new Map(checkpoints.map(c => [c.scope, c]));
    const coverage = new Map(checkpoints.map(c => [c.scope, c.cursor as { played?: number; dnp?: number; quarantined?: string[]; error?: string }]));
    const teamMaps = await db.khlExternalEntityMap.findMany({ where: { provider: "KHL", entityType: "team", providerScope: "global", externalId: { in: hockeyTeamLinks.map(t => t[1]) } } });
    const finished = await db.khlMatch.findMany({ where: { seasonId: contest.seasonId, status: "FINAL" }, orderBy: { startsAt: "desc" }, take: 1000 });
    // The calendar is ordered newest first. Resolve each club once per job.
    const finalByTeam = new Map<string, typeof finished[number]>();
    for (const match of finished) {
      if (!finalByTeam.has(match.homeId)) finalByTeam.set(match.homeId, match);
      if (!finalByTeam.has(match.awayId)) finalByTeam.set(match.awayId, match);
    }
    const finalByClub = new Map(hockeyTeamLinks.map(([clubId, officialId]) => {
      const team = teamMaps.find(m => m.externalId === officialId)?.teamId;
      return [String(clubId), team ? finalByTeam.get(team) : undefined] as const;
    }));
    const latestFinal = (clubId: string) => {
      const match = finalByClub.get(clubId);
      return match ? `${match.id}:${match.revision}` : null;
    };
    const due = pool.flatMap(p => {
      const c = checkMap.get(p.id), cursor = c?.cursor as { identityVersion?: number; priceRevision?: number; latestFinal?: string | null; quarantined?: string[]; matchingVersion?: number; error?: string } | undefined;
      const retry = historyProfileRetryState(cursor, c?.completedAt, now);
      if (retry === 'WAIT') return [];
      const historicalRetry = cursor?.matchingVersion !== 1 && cursor?.quarantined?.some(q => /^\d{4}-\d{2}-\d{2}:/.test(q));
      const recentMatch = finalByClub.get(p.clubId);
      const correctionDue = recentMatch && c && [4, 26, 74].some(hours => {
        const boundary = recentMatch.startsAt.getTime() + hours * 3600000;
        return boundary <= now.getTime() && c.completedAt.getTime() < boundary;
      });
      const urgent = !c || cursor?.latestFinal !== latestFinal(p.clubId);
      const checkedAt = c?.completedAt.getTime() ?? 0;
      const needsUpdate = urgent || retry === 'DUE' || historicalRetry || correctionDue
        || (refreshSince && checkedAt < refreshSince.getTime()) || cursor?.identityVersion !== 2
        || cursor?.priceRevision !== p.priceRevision || now.getTime() - checkedAt > 86400000;
      return needsUpdate ? [{ player: p, urgent, checkedAt }] : [];
    });
    let imported = 0, changed = 0, processed = 0;
    for (const player of orderHistoryProfiles(due, now.getTime())) {
      if (Date.now() >= deadline) break;
      if (signal.aborted) throw new Error("LEASE_LOST");
      processed++;
      try {
      const source = await fetchHockeyHistory(contest.providerContestId, player.providerPlayerId, signal);
      const profile = parseHockeyHistory(source.html, { tagId: player.providerTagId ?? "", season: contest.season.seasonKey, position: player.position as "G" | "D" | "F" });
      const observedAt = new Date();
      const result = await importHockeyHistory(db, { contestId, fantasyPlayerId: player.id, profile, source: source.url, observedAt, lease });
      await db.$transaction(async tx => {
        await lockValidLease(tx, lease);
        const key = { provider: "SPORTS_RU_STATS", scope: player.id, jobType: "PLAYER" };
        const cursor = { identityVersion: 2, matchingVersion: 1, priceRevision: player.priceRevision, latestFinal: latestFinal(player.clubId), played: result.played, dnp: result.dnp, quarantined: result.quarantined };
        await tx.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: key }, create: { ...key, cursor, completedAt: observedAt }, update: { cursor, completedAt: observedAt } });
      });
      imported++; changed += result.changed; coverage.set(player.id, result);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'HISTORY_FAILED';
        if (signal.aborted || /HTTP_40[13]|HTTP_429|LEASE|CONFLICT/.test(message)) throw error;
        const cursor = { identityVersion: 2, matchingVersion: 1, priceRevision: player.priceRevision, latestFinal: latestFinal(player.clubId), error: message, quarantined: [message] };
        await db.$transaction(async tx => {
          await lockValidLease(tx, lease);
          const key = { provider: 'SPORTS_RU_STATS', scope: player.id, jobType: 'PLAYER' };
          const data = { cursor, completedAt: new Date() };
          await tx.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: key }, create: { ...key, ...data }, update: data });
        });
        coverage.set(player.id, cursor);
      }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    const observations = [...coverage.values()];
    const quarantined = pool.flatMap(p => (coverage.get(p.id)?.quarantined ?? []).map(r => `${p.providerPlayerId}:${r}`));
    const summary = { catalog: pool.length, profiles: pool.length - due.length + processed, imported, remaining: Math.max(0, due.length - processed), failedProfiles: observations.filter(c => c.error).length, incompleteProfiles: observations.filter(c => c.quarantined?.some(q => q.startsWith('HISTORY_DNP_CONFLICT:'))).length, played: observations.reduce((n, c) => n + (c.played ?? 0), 0), dnp: observations.reduce((n, c) => n + (c.dnp ?? 0), 0), changed, quarantineCount: quarantined.length, quarantined: quarantined.slice(0, 100) };
    await db.$transaction(async tx => {
      await lockValidLease(tx, lease);
      const data = { capabilities: ["official_fp", "toi", "goals", "assists", "plus_minus", "pim", "saves", "goals_against"], permissionStatus: "PUBLIC_READ", evidence: "User-authorized bounded reads of anonymous Sports.ru player pages; public mobile calendar. No claim of a licensed full-protocol/xG feed.", definitionVersion: "sports-ru-hockey-history-v1", verifiedAt: now, health: "HEALTHY", lastSuccessAt: new Date(), coverage: summary };
      await tx.khlSourceContract.upsert({ where: { provider: "SPORTS_RU_STATS" }, create: { provider: "SPORTS_RU_STATS", ...data }, update: data });
    });
    return summary;
  } }, job.id);
}
