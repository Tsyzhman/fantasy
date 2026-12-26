/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#contracts
 * @spec spec://modules/khl/INFRA-002-khl-storage-and-api#schema */
import { Prisma, type PrismaClient } from "@prisma/client";
import { fetchHockeyHistory, parseHockeyHistory, hockeyHistorySeasonId, previousHockeySeason } from "@/providers/sports-ru-hockey/history";
import { summarizeHockeyHistory } from "@/khl/history-projection";
import { contentHash } from "@/khl/repositories/revisions";
import { seasonStatFields, type KhlHistoricalStats, type KhlPosition } from "@/khl/contracts";
import { validateProtocolArchive } from "@/khl/protocol-archive";
import { fetchSportsBirthDate } from "@/providers/sports-ru-hockey/identity";

export async function importHistoricalSeason(db: PrismaClient, input: { playerId: string; providerSeasonId: string; aggregates: KhlHistoricalStats; observedAt: Date; protocolOnly?: boolean }) {
  const { aggregates, observedAt } = input;
  if (aggregates.protocolStats) validateProtocolArchive(aggregates.protocolStats);
  const protocolBase = aggregates.sourceKind === 'KHL_PROTOCOL';
  const validSource = protocolBase
    ? aggregates.protocolStats && aggregates.source === aggregates.protocolStats.source && input.providerSeasonId === aggregates.protocolStats.officialSeasonId
      && aggregates.games === aggregates.protocolStats.games && aggregates.dnp === 0 && aggregates.officialFp.count === 0 && aggregates.officialFp.sum === 0 && aggregates.otherPoints.count === 0 && aggregates.otherPoints.sum === 0
      && contentHash(aggregates.totals) === contentHash(aggregates.protocolStats.totals)
    : aggregates.sourceKind === undefined && /^https:\/\/www\.sports\.ru\/fantasy\/hockey\/player\/info\/\d+\/\d+\.html\?s=\d+$/.test(aggregates.source) && aggregates.source.endsWith(`?s=${input.providerSeasonId}`);
  if (!Number.isFinite(observedAt.getTime()) || !/^\d{4}\/\d{4}$/.test(aggregates.seasonKey) || !/^\d{1,12}$/.test(input.providerSeasonId)
    || !validSource || !Number.isInteger(aggregates.games) || aggregates.games < 0 || aggregates.games > 100 || !Number.isInteger(aggregates.dnp) || aggregates.dnp < 0 || aggregates.games + aggregates.dnp > 100
    || seasonStatFields.some(field => { const s = aggregates.totals[field]; return !s || !Number.isInteger(s.knownGames) || s.knownGames < 0 || s.knownGames > aggregates.games || (s.knownGames === 0) !== (s.value === null) || s.value !== null && (!Number.isFinite(s.value) || field !== "plusMinus" && s.value < 0); })
    || [aggregates.officialFp, aggregates.otherPoints].some(s => !s || !Number.isFinite(s.sum) || !Number.isInteger(s.count) || s.count < 0 || s.count > aggregates.games)) throw new Error("HISTORY_AGGREGATES_INVALID");
  return db.$transaction(async tx => {
    const contests = await tx.khlFantasyPlayer.findMany({ where: { playerId: input.playerId }, select: { contestId: true } });
    const contestIds = [...new Set(contests.map(c => c.contestId))].sort();
    // Match the normal history import lock order: contest first, canonical player second.
    if (contestIds.length) await tx.$queryRaw(Prisma.sql`SELECT id FROM khl_contests WHERE id IN (${Prisma.join(contestIds)}) ORDER BY id FOR UPDATE`);
    await tx.$queryRaw`SELECT id FROM khl_players WHERE id = ${input.playerId} FOR UPDATE`;
    const key = { playerId: input.playerId, seasonKey: aggregates.seasonKey };
    const old = await tx.khlHistoricalSeason.findUnique({ where: { playerId_seasonKey: key } });
    const oldProtocol = (old?.aggregates as unknown as KhlHistoricalStats | undefined)?.protocolStats;
    const protocolStats = aggregates.protocolStats ?? oldProtocol;
    if (oldProtocol && protocolStats && oldProtocol.matchIds.some(id => !protocolStats.matchIds.includes(id))) throw new Error("ARCHIVE_PROTOCOL_COVERAGE_REGRESSION");
    if (protocolStats) {
      const identity = await tx.khlExternalEntityMap.findUnique({ where: { provider_entityType_providerScope_externalId: { provider: "KHL", entityType: "player", providerScope: "global", externalId: protocolStats.officialPlayerId } } });
      if (identity?.playerId !== input.playerId || Date.parse(protocolStats.asOf!) > observedAt.getTime()) throw new Error("ARCHIVE_PROTOCOL_IDENTITY_INVALID");
    }
    if (input.protocolOnly && !old && !protocolBase) throw new Error("ARCHIVE_SPORTS_HISTORY_REQUIRED");
    const oldBase = old?.aggregates as unknown as KhlHistoricalStats | undefined;
    const keepSports = (input.protocolOnly || protocolBase) && oldBase && oldBase.sourceKind !== 'KHL_PROTOCOL';
    const base = keepSports ? oldBase : aggregates;
    const value = { ...base, asOf: null, ...(protocolStats ? { protocolStats } : {}) };
    const hash = contentHash({ ...value, ...(protocolStats ? { protocolStats: { ...protocolStats, asOf: null } } : {}) });
    if (old?.contentHash === hash) { await tx.khlHistoricalSeason.update({ where: { id: old.id }, data: { observedAt } }); return false; }
    const data = { providerSeasonId: keepSports ? old!.providerSeasonId : input.providerSeasonId, source: base.source, contentHash: hash, aggregates: value as unknown as Prisma.InputJsonValue, observedAt, availableAt: observedAt };
    await tx.khlHistoricalSeason.upsert({ where: { playerId_seasonKey: key }, create: { ...key, ...data }, update: data });
    await tx.khlContest.updateMany({ where: { id: { in: contestIds } }, data: { revision: { increment: 1 } } });
    const stale = await tx.khlHistoricalSeason.findMany({ where: { playerId: input.playerId }, orderBy: { seasonKey: "desc" }, skip: 2, select: { id: true } });
    if (stale.length) await tx.khlHistoricalSeason.deleteMany({ where: { id: { in: stale.map(r => r.id) } } });
    return true;
  }, { timeout: 30000 });
}

const archiveBatchSize = 20;
const archiveRetryMs = 3_600_000;
const archiveRecheckMs = 7 * 86_400_000;
const sourceRefusal = /HTTP_(401|403|429)\b/;

function archiveEvidence(cursor: Prisma.JsonValue | undefined, seasonKey: string, player: { playerId: string | null; providerTagId: string | null }) {
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor) || cursor.seasonKey !== seasonKey) return {};
  // Older checkpoints predate the explicit player and tag fields.
  if (cursor.playerId !== undefined && cursor.playerId !== player.playerId
    || cursor.providerTagId !== undefined && cursor.providerTagId !== player.providerTagId) return {};
  const { providerSeasonId, games, error } = cursor;
  if (error !== undefined && (typeof error !== "string" || !error)) return {};
  const verified = typeof games === "number" && Number.isInteger(games) && games >= 0 && games <= 100
    && (providerSeasonId === null ? games === 0 : typeof providerSeasonId === "string" && /^\d{1,12}$/.test(providerSeasonId))
    ? { providerSeasonId, games } : undefined;
  return { verified, error };
}

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations
 * A completed season stays covered after a successful check, including a confirmed
 * absence. Seven days is the earliest rotation date, not the lifetime of that fact.
 */
export async function refreshHistoricalSeason(db: PrismaClient, contestId: string, fetchSource = fetchHockeyHistory,
  options: { providerPlayerIds?: string[]; retrySelected?: boolean; deadline?: number } = {}) {
  const contest = await db.khlContest.findUniqueOrThrow({ where: { id: contestId }, include: { season: true } });
  const seasonKey = previousHockeySeason(contest.season.seasonKey), jobType = `PREVIOUS:${seasonKey}`;
  const pool = await db.khlFantasyPlayer.findMany({
    where: { contestId, active: true, playerId: { not: null } }, orderBy: { id: "asc" }, take: 1001,
    select: { id: true, providerPlayerId: true, providerTagId: true, playerId: true, position: true },
  });
  if (pool.length > 1000) throw new Error("HISTORY_POOL_LIMIT");
  const selected = options.providerPlayerIds;
  if (selected && (selected.length > archiveBatchSize || new Set(selected).size !== selected.length || selected.some(id => !pool.some(player => player.providerPlayerId === id)))) throw new Error("HISTORY_RETRY_SCOPE_INVALID");
  const scope = selected ? pool.filter(p => selected.includes(p.providerPlayerId)) : pool;
  const checks = await db.khlProviderCheckpoint.findMany({
    where: { provider: "SPORTS_RU_ARCHIVE", jobType, scope: { in: scope.map(p => p.id) } }, take: 1000,
    select: { scope: true, completedAt: true, cursor: true },
  });
  const byId = new Map(checks.map(c => [c.scope, c]));
  const now = Date.now(), deadline = options.deadline ?? Infinity;
  const unresolved = new Map<string, string>();
  let remaining = 0, rechecksRemaining = 0, paused = false;
  const due = scope.flatMap(player => {
    const check = byId.get(player.id);
    const checkedAt = check?.completedAt.getTime() ?? 0;
    const { verified, error } = archiveEvidence(check?.cursor, seasonKey, player);
    const covered = !!verified && !error;
    if (!covered) remaining++;
    if (error) {
      unresolved.set(player.providerPlayerId, error);
      if (now - checkedAt < archiveRetryMs) {
        if (sourceRefusal.test(error)) paused = true;
        if (!options.retrySelected) return [];
      }
    }
    if (covered) {
      if (!options.retrySelected && now - checkedAt < archiveRecheckMs) return [];
      rechecksRemaining++;
    }
    return [{ player, checkedAt, covered, verified }];
  }).sort((a, b) => Number(a.covered) - Number(b.covered) || a.checkedAt - b.checkedAt || a.player.id.localeCompare(b.player.id));

  let imported = 0, absent = 0, changed = 0; const errors: { player: string; message: string }[] = [];
  const budgetMs = deadline - Date.now();
  const signal = !paused && due.length && Number.isFinite(budgetMs) && budgetMs > 0 ? AbortSignal.timeout(budgetMs) : undefined;
  const outOfTime = () => Date.now() >= deadline || signal?.aborted === true;
  for (const { player, covered, verified } of due.slice(0, archiveBatchSize)) {
    if (paused || outOfTime()) break;
    const key = { provider: "SPORTS_RU_ARCHIVE", scope: player.id, jobType };
    const identity = { seasonKey, playerId: player.playerId!, providerTagId: player.providerTagId };
    try {
      const source = await fetchSource(contest.providerContestId, player.providerPlayerId, signal);
      const current = parseHockeyHistory(source.html, { tagId: player.providerTagId ?? "", season: contest.season.seasonKey, position: player.position as KhlPosition });
      if (outOfTime()) break;
      const tagProfile = current.tagId === null ? { tagId: player.providerTagId ?? "", ...(await fetchSportsBirthDate(player.providerTagId ?? "", signal)) } : undefined;
      const providerSeasonId = hockeyHistorySeasonId(source.html, seasonKey);
      let games = 0;
      if (providerSeasonId) {
        if (outOfTime()) break;
        const archive = await fetchSource(contest.providerContestId, player.providerPlayerId, signal, providerSeasonId);
        if (hockeyHistorySeasonId(archive.html, seasonKey) !== providerSeasonId || !archive.html.includes(`value="${providerSeasonId}" selected`)) throw new Error("HISTORY_ARCHIVE_SEASON_MISMATCH");
        const profile = parseHockeyHistory(archive.html, { tagId: player.providerTagId ?? "", season: seasonKey, position: player.position as KhlPosition,
          historyOnly: true, verifiedArchiveIdentity: { current, currentUrl: source.url, archiveUrl: archive.url, providerSeasonId, tagProfile } });
        if (profile.name !== current.name) throw new Error("HISTORY_ARCHIVE_IDENTITY_MISMATCH");
        const aggregates = summarizeHockeyHistory(profile.rows.map(r => ({ ...r, participationStatus: r.toiSeconds === null ? "UNKNOWN" : r.toiSeconds > 0 ? "PLAYED" : "DNP" })), seasonKey, archive.url);
        games = aggregates.games;
        if (await importHistoricalSeason(db, { playerId: player.playerId!, providerSeasonId, aggregates, observedAt: new Date() })) changed++;
      }
      const data = { completedAt: new Date(), cursor: { ...identity, providerSeasonId, games } };
      await db.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: key }, create: { ...key, ...data }, update: data });
      if (providerSeasonId) imported++; else absent++;
      if (covered) rechecksRemaining--; else remaining--;
      unresolved.delete(player.providerPlayerId);
    } catch (error) {
      // An interrupted read leaves the previous checkpoint and retry priority intact.
      if (signal?.aborted && (error === signal.reason || error instanceof Error && error.name === "AbortError")) break;
      const message = error instanceof Error && error.message ? error.message : "HISTORY_FAILED";
      errors.push({ player: player.providerPlayerId, message });
      unresolved.delete(player.providerPlayerId);
      if (covered) { rechecksRemaining--; remaining++; }
      const data = { completedAt: new Date(), cursor: { ...identity, ...verified, error: message } };
      await db.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: key }, create: { ...key, ...data }, update: data });
      if (sourceRefusal.test(message)) break;
    }
    if (deadline - Date.now() <= 300) break;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  const deferredErrors = Array.from(unresolved, ([player, message]) => ({ player, message }));
  return { seasonKey, pool: pool.length, imported, absent, changed, errors, deferredErrors, remaining, rechecksRemaining };
}

type ArchiveBundle = { version: 1; seasonKey: string; entries: { providerPlayerId: string; providerTagId: string | null; providerSeasonId: string; observedAt: string; aggregates: KhlHistoricalStats }[] };
/** Transfer already validated public statistics from the local rehearsal to production. */
export async function exportHistoricalBundle(db: PrismaClient, contestId: string): Promise<ArchiveBundle> {
  const contest = await db.khlContest.findUniqueOrThrow({ where: { id: contestId }, include: { season: true } });
  const seasonKey = previousHockeySeason(contest.season.seasonKey);
  const pool = await db.khlFantasyPlayer.findMany({ where: { contestId, active: true }, include: { player: { include: { historicalSeasons: { where: { seasonKey }, take: 1 } } } }, take: 1001 });
  if (pool.length > 1000) throw new Error("HISTORY_POOL_LIMIT");
  return { version: 1, seasonKey, entries: pool.flatMap(p => {
    const archive = p.player?.historicalSeasons[0];
    // This transfer bundle belongs to Sports; official-only facts use ProtocolArchiveBundle.
    return archive && (archive.aggregates as unknown as KhlHistoricalStats).sourceKind !== 'KHL_PROTOCOL' ? [{ providerPlayerId: p.providerPlayerId, providerTagId: p.providerTagId, providerSeasonId: archive.providerSeasonId, observedAt: archive.observedAt.toISOString(), aggregates: archive.aggregates as unknown as KhlHistoricalStats }] : [];
  }) };
}
export async function importHistoricalBundle(db: PrismaClient, contestId: string, bundle: ArchiveBundle) {
  const contest = await db.khlContest.findUniqueOrThrow({ where: { id: contestId }, include: { season: true } });
  if (bundle.version !== 1 || bundle.seasonKey !== previousHockeySeason(contest.season.seasonKey) || !Array.isArray(bundle.entries) || bundle.entries.length > 1000 || new Set(bundle.entries.map(e => e.providerPlayerId)).size !== bundle.entries.length) throw new Error("HISTORY_BUNDLE_INVALID");
  const pool = await db.khlFantasyPlayer.findMany({ where: { contestId, providerPlayerId: { in: bundle.entries.map(e => e.providerPlayerId) } }, take: 1000 });
  // Validate every identity before writing anything; never fall back to a name match.
  for (const entry of bundle.entries) {
    const player = pool.find(p => p.providerPlayerId === entry.providerPlayerId);
    if (!Number.isFinite(Date.parse(entry.observedAt)) || Date.parse(entry.observedAt) > Date.now() || entry.aggregates.seasonKey !== bundle.seasonKey || entry.aggregates.source !== `https://www.sports.ru/fantasy/hockey/player/info/${contest.providerContestId}/${entry.providerPlayerId}.html?s=${entry.providerSeasonId}` || player && player.providerTagId !== entry.providerTagId) throw new Error("HISTORY_BUNDLE_IDENTITY_INVALID");
  }
  let imported = 0, changed = 0;
  for (const entry of bundle.entries) {
    const player = pool.find(p => p.providerPlayerId === entry.providerPlayerId);
    if (!player?.playerId) continue;
    if (await importHistoricalSeason(db, { playerId: player.playerId, providerSeasonId: entry.providerSeasonId, aggregates: entry.aggregates, observedAt: new Date(entry.observedAt) })) changed++;
    imported++;
  }
  return { imported, changed, unmapped: bundle.entries.length - imported, seasonKey: bundle.seasonKey };
}
