/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
import type { Prisma, PrismaClient } from '@prisma/client';
import { gunzipSync } from 'node:zlib';
import { fetchMobileRange } from '@/providers/khl-mobile/transport';
import type { MobileMatch } from '@/providers/khl-mobile/calendar';
import { fetchKhlProtocol } from '@/providers/khl-mobile/protocol-transport';
import { parseKhlProtocol, type KhlProtocolRow } from '@/providers/khl-mobile/protocol';
import { previousHockeySeason } from '@/providers/sports-ru-hockey/history';
import { summarizeProtocolArchive } from '@/khl/protocol-archive';
import { contentHash } from '@/khl/repositories/revisions';
import { storeKhlRaw } from './retention';
import { importProtocolArchive } from './protocol-archive-import';
import { officialRequest } from './official-request';
import { isProtocolValidationError } from './protocol-scheduler';
import { hockeyTeamLinks } from '@/providers/sports-ru-hockey/teams';

// One pass through a 748-game season per seven successful daily windows.
export const archiveDailyLimit = 108;
const week = 7 * 86400000;
const parserVersion = 'khl-protocol-v2';
const matchRetryDelay = 50 * 60_000;
type ArchiveGame = Pick<MobileMatch, "officialMatchId" | "startsAt">;
type ArchiveState = {
  hash?: string; matches?: number; previousSuccessAt?: string; verifiedAt?: string;
  retryAfter?: string; error?: string; transportVersion?: number; parser?: string;
};

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations
 * Reserve before I/O, including retries. The transaction must not span HTTP.
 * The first reservation accounts for matches saved before this counter existed. */
async function reserveArchiveAttempt(db: PrismaClient, season: { provider: string; scope: string; jobType: string }) {
  const key = { ...season, jobType: 'ATTEMPTS:' + season.jobType };
  const scopePrefix = `${season.scope}:${season.jobType}:`;
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'khl-archive:' + scopePrefix}, 0))::text`;
    const saved = await tx.khlProviderCheckpoint.findUnique({ where: { provider_scope_jobType: key } });
    const now = new Date(), offset = 3 * 3_600_000; // Moscow midnight, UTC+03:00
    const midnight = new Date(Math.floor((+now + offset) / 86_400_000) * 86_400_000 - offset);
    let used = 0;
    if (!saved) {
      used = await tx.khlProviderCheckpoint.count({ where: {
        provider: key.provider, scope: { startsWith: scopePrefix }, jobType: { startsWith: 'PARSED:' }, completedAt: { gte: midnight }
      } });
    } else if (saved.completedAt >= midnight) {
      const attempts = (saved.cursor as { attempts?: number } | null)?.attempts;
      if (saved.completedAt > now || typeof attempts !== 'number' || !Number.isSafeInteger(attempts) || attempts < 0 || attempts > archiveDailyLimit)
        throw new Error('ARCHIVE_ATTEMPTS_INVALID');
      used = attempts;
      if (used === archiveDailyLimit) return false;
    }
    const data = { completedAt: now, cursor: { attempts: Math.min(used + 1, archiveDailyLimit) } };
    await tx.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: key }, create: { ...key, ...data }, update: data });
    return used < archiveDailyLimit;
  });
}

/** Only parser rejections belong to a match. Keep transport and storage outside this boundary. */
function parseArchiveMatch(html: string, id: string, season: string) {
  try {
    return parseKhlProtocol(html, id, season);
  } catch (error) {
    if (error instanceof SyntaxError && html.trimStart().startsWith('{')) return { error: 'PROTOCOL_RESPONSE_INVALID' };
    if (error instanceof Error && isProtocolValidationError(error.message)) return { error: error.message };
    throw error;
  }
}

/** A cached response still uses a parsing slot. A host-wide refusal uses none. */
async function readArchiveMatch(
  db: PrismaClient, key: { provider: string; scope: string; jobType: string }, raw: { compressed: Uint8Array } | null,
  season: string, id: string, deadline = Infinity
): Promise<{ html: string } | { error: string } | undefined> {
  if (raw) {
    if (!await reserveArchiveAttempt(db, key)) return;
    try {
      return { html: gunzipSync(raw.compressed, { maxOutputLength: 5 * 1024 * 1024 }).toString("utf8") };
    } catch (error) {
      if (!["Z_DATA_ERROR", "Z_BUF_ERROR", "ERR_BUFFER_TOO_LARGE"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      return { error: "ARCHIVE_GZIP_INVALID" };
    }
  }
  return officialRequest(db, async () => {
    if (!await reserveArchiveAttempt(db, key)) return;
    const timeout = Math.min(55000, deadline - Date.now());
    if (timeout < 1000) return;
    try {
      return await fetchKhlProtocol(season, id, AbortSignal.timeout(timeout));
    } catch (error) {
      if (error instanceof Error && error.message === "PROTOCOL_RESPONSE_INVALID") return { error: error.message };
      throw error;
    }
  });
}

/** A new link needs fresh aggregates, but cannot move the source verification deadline. */
export function archiveSweep(old: ArchiveState | null, completedAt: Date | undefined, now: number) {
  const prior = old?.verifiedAt ?? old?.previousSuccessAt ?? (old?.hash ? completedAt?.toISOString() : undefined);
  const verified = prior ? Date.parse(prior) : 0;
  if (!Number.isFinite(verified) || verified > now) throw new Error("ARCHIVE_TIMESTAMP_INVALID");
  const reusable = verified > 0 && now - verified < week && old?.parser === parserVersion;
  return { verified, reusable, start: reusable ? 0 : verified };
}

export function archiveSchedule(matches: ArchiveGame[], stageId: string, officialSeasonId: string) {
  const games = matches.map(({ officialMatchId, startsAt }) => ({ officialMatchId, startsAt }));
  return { games, digest: contentHash([stageId, officialSeasonId, games]) };
}

export function cachedSchedule(cursor: unknown, checkedAt: Date | undefined, stageId: string, officialSeasonId: string, now: number) {
  const schedule = cursor as { games?: ArchiveGame[]; digest?: string } | null;
  if (!checkedAt || +checkedAt > now || now - +checkedAt >= week || !Array.isArray(schedule?.games)
    || !schedule.games.length || schedule.games.length > 1000
    || schedule.digest !== contentHash([stageId, officialSeasonId, schedule.games])) return;
  return schedule.games;
}

const leagueClubs = new Set<string>(hockeyTeamLinks.map(t => t[1]));
export function archiveCoverageHash(pool: { id: string; playerId: string | null }[], identities: { externalId: string; playerId: string | null }[], seasonKey: string, stageId: string) {
  return contentHash({ version: 3, pool: [...pool].sort((a, b) => a.id.localeCompare(b.id)), identities: [...identities].sort((a, b) => a.externalId.localeCompare(b.externalId)), seasonKey, stageId });
}
export function isArchiveLeagueGame(match: MobileMatch) {
  // The same mobile stage also contains the 2026 All-Star mini-tournament.
  return leagueClubs.has(match.home.officialId) && leagueClubs.has(match.away.officialId);
}

export async function refreshOfficialArchive(db: PrismaClient, contestId: string, cycle: { calendar?: MobileMatch[]; deadline?: number } = {}) {
  const contest = await db.khlContest.findUniqueOrThrow({ where: { id: contestId }, include: { season: true } });
  const seasonKey = previousHockeySeason(contest.season.seasonKey);
  // This pair was verified from the public KHL season calendar, never extrapolated.
  const stageId = seasonKey === '2025/2026' ? '370' : process.env.KHL_PREVIOUS_MOBILE_STAGE_ID;
  const officialSeasonId = seasonKey === '2025/2026' ? '1369' : process.env.KHL_PREVIOUS_OFFICIAL_SEASON_ID;
  if (!stageId || !officialSeasonId) throw new Error('ARCHIVE_SEASON_MAPPING_UNAVAILABLE');
  const provider = 'KHL_PROTOCOL_ARCHIVE', key = { provider, scope: contestId, jobType: seasonKey };
  const checkpoint = await db.khlProviderCheckpoint.findUnique({ where: { provider_scope_jobType: key } });
  const old = (checkpoint?.cursor ?? null) as ArchiveState | null;
  if (old?.transportVersion === 2 && old.retryAfter && Date.parse(old.retryAfter) > Date.now()) throw new Error(old.error ?? 'ARCHIVE_SOURCE_BACKOFF');
  const pool = await db.khlFantasyPlayer.findMany({ where: { contestId, active: true }, select: { id: true, playerId: true }, orderBy: { id: 'asc' }, take: 1001 });
  if (pool.length > 1000) throw new Error('ARCHIVE_POOL_LIMIT');
  const identities = await db.khlExternalEntityMap.findMany({ where: { provider: 'KHL', entityType: 'player', providerScope: 'global', playerId: { in: pool.flatMap(p => p.playerId ? [p.playerId] : []) } }, select: { externalId: true, playerId: true }, take: 1001 });
  if (identities.length > 1000) throw new Error('ARCHIVE_IDENTITY_LIMIT');
  const hash = archiveCoverageHash(pool, identities, seasonKey, stageId);
  const sweep = archiveSweep(old, checkpoint?.completedAt, Date.now());
  if (old?.hash === hash && sweep.reusable) return { remaining: 0, cached: true };
  try {
    const manifestKey = { ...key, jobType: 'CALENDAR:' + officialSeasonId };
    const manifest = await db.khlProviderCheckpoint.findUnique({ where: { provider_scope_jobType: manifestKey } });
    const cached = !cycle.calendar && cachedSchedule(manifest?.cursor, manifest?.completedAt, stageId, officialSeasonId, Date.now());
    let calendar: ArchiveGame[];
    if (cached) calendar = cached;
    else {
      const year = Number(seasonKey.slice(0, 4)), fetched = cycle.calendar ?? [];
      for (let time = Date.UTC(year, 8, 1); !cycle.calendar && time < Date.UTC(year + 1, 3, 1); time += 35 * 86400000) {
        if (cycle.deadline && Date.now() >= cycle.deadline) return { remaining: old?.matches || 1, deferred: "DAILY_BUDGET" };
        const signal = cycle.deadline ? AbortSignal.timeout(Math.max(1, cycle.deadline - Date.now())) : undefined;
        const batch = await fetchMobileRange({ stageId, signal, from: new Date(time), to: new Date(Math.min(time + 35 * 86400000, Date.UTC(year + 1, 3, 1))) });
        fetched.push(...batch.matches.filter(m => m.status === 'FINAL' && isArchiveLeagueGame(m)));
      }
      if (!fetched.length || fetched.length > 1000 || fetched.some(m => m.officialSeasonId !== officialSeasonId || m.stageId !== stageId
        || !/^\d{1,12}$/.test(m.officialMatchId) || !Number.isFinite(Date.parse(m.startsAt)))) throw new Error('ARCHIVE_CALENDAR_INVALID');
      cycle.calendar = fetched;
      calendar = fetched;
    }
    const scopePrefix = `${contestId}:${seasonKey}:`;
    const ids = calendar.map(m => m.officialMatchId);
    // Keep an independent manifest through interruptions and provider backoff.
    const expected = archiveCalendarManifest(ids, old?.matches ?? 0, manifest?.cursor);
    if (!cached) {
      const data = { completedAt: new Date(), cursor: { ...expected, ...archiveSchedule(calendar, stageId, officialSeasonId) } };
      await db.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: manifestKey }, create: { ...manifestKey, ...data }, update: data });
    }
    const start = sweep.start;
    const jobType = 'PARSED:' + parserVersion + ':' + officialSeasonId;
    const scopeFor = (id: string) => scopePrefix + id;
    const parsedKeys = { provider, jobType, scope: { in: ids.map(scopeFor) } };
    const seen = await db.khlProviderCheckpoint.findMany({
      where: { ...parsedKeys, completedAt: { gt: new Date(start) } }, select: { scope: true }, take: 1001
    });
    const pending = archivePending(ids, new Set(seen.map(r => r.scope.slice(scopePrefix.length))));
    const invalidJob = 'INVALID:' + parserVersion + ':' + officialSeasonId;
    const failures = pending.length ? await db.khlProviderCheckpoint.findMany({
      where: { provider, jobType: invalidJob, scope: { in: pending.map(scopeFor) } },
      select: { scope: true, completedAt: true }, take: 1000
    }) : [];
    const failed = new Map(failures.map(f => [f.scope.slice(scopePrefix.length), +f.completedAt]));
    // Visit unseen matches before rechecking failures. Rotate repeated failures oldest first.
    const retryBefore = Date.now() - matchRetryDelay;
    const ready = pending.filter(id => (failed.get(id) ?? 0) <= retryBefore)
      .sort((a, b) => (failed.get(a) ?? 0) - (failed.get(b) ?? 0));
    let collected = 0, attempts = 0;
    for (const id of ready.slice(0, cycle.deadline ? archiveDailyLimit : 10)) {
      if (cycle.deadline !== undefined && cycle.deadline - Date.now() < 1000) break;
      const scope = scopeFor(id);
      const raw = failed.has(id) ? null : await db.khlRawPayload.findFirst({
        where: { provider, scope, expiresAt: { gt: new Date(Math.max(Date.now(), start + week)) } },
        orderBy: { expiresAt: 'desc' }, select: { compressed: true }
      });
      const response = await readArchiveMatch(db, key, raw, officialSeasonId, id, cycle.deadline);
      if (!response) break;
      attempts++;
      const parsed = 'error' in response ? response : parseArchiveMatch(response.html, id, officialSeasonId);
      const observed = new Date();
      const invalid = { provider, jobType: invalidJob, scope };
      if ('error' in parsed) {
        const data = { completedAt: observed, cursor: parsed };
        await db.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: invalid }, create: { ...invalid, ...data }, update: data });
        failed.set(id, +observed);
      } else {
        if (!raw && "html" in response) await storeKhlRaw(db, { provider, scope, parserVersion, raw: Buffer.from(response.html), now: observed });
        const matchKey = { provider, jobType, scope };
        const data = { completedAt: observed, cursor: archiveMatchCursor(id, parsed.rows) };
        await db.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: matchKey }, create: { ...matchKey, ...data }, update: data });
        const previousFailure = failed.get(id);
        if (previousFailure !== undefined) {
          await db.khlProviderCheckpoint.deleteMany({ where: { ...invalid, completedAt: new Date(previousFailure) } });
          failed.delete(id);
        }
        collected++;
      }
      if (!raw && cycle.deadline) await new Promise(resolve => setTimeout(resolve, 400));
    }
    if (collected < pending.length) return { remaining: pending.length - collected, imported: collected, attempts, deferredMatches: failed.size };
    let newestObservation = 0;
    const players = new Map<string, { matchId: string; row: KhlProtocolRow }[]>();
    for (let i = 0; i < ids.length; i += 40) {
      const page = ids.slice(i, i + 40);
      const saved = await db.khlProviderCheckpoint.findMany({
        where: { provider, jobType, scope: { in: page.map(scopeFor) }, completedAt: { gt: new Date(start) } },
        select: { scope: true, cursor: true, completedAt: true }, take: page.length
      });
      const byId = new Map(saved.map(c => [c.scope, c]));
      for (const id of page) {
        const item = byId.get(scopeFor(id));
        if (!item) throw new Error("ARCHIVE_PARSED_MATCH_MISSING");
        newestObservation = Math.max(newestObservation, +item.completedAt);
        let rows: KhlProtocolRow[];
        try {
          rows = archiveMatchRows(id, item.cursor);
        } catch (error) {
          // Quarantine just this version for the next pass. Preserve a concurrent repair.
          await db.khlProviderCheckpoint.updateMany({
            where: { provider, jobType, scope: item.scope, completedAt: item.completedAt },
            data: { completedAt: new Date(0) }
          });
          throw error;
        }
        for (const row of rows) {
          const list = players.get(row.officialPlayerId) ?? [];
          list.push({ matchId: id, row });
          players.set(row.officialPlayerId, list);
        }
      }
    }
    const observedAt = new Date(newestObservation).toISOString();
    const entries = [...players].map(([officialPlayerId, rows]) => ({ ...summarizeProtocolArchive({ officialPlayerId, officialSeasonId, rows, observedAt }), name: rows[0].row.name, position: rows[0].row.position }));
    const result = await importProtocolArchive(db, contestId, { version: 1, seasonKey, officialSeasonId, observedAt: new Date().toISOString(), matches: calendar.map(m => ({ id: m.officialMatchId, startsAt: m.startsAt })), entries });
    const completedAt = new Date();
    const verifiedAt = sweep.reusable ? new Date(sweep.verified).toISOString() : completedAt.toISOString();
    const data = { cursor: { hash, parser: parserVersion, verifiedAt, ...result }, completedAt };
    await db.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: key }, create: { ...key, ...data }, update: data });
    return { remaining: 0, ...result };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'ARCHIVE_FAILED';
    if (message === 'KHL_OFFICIAL_SOURCE_BACKOFF' || old?.retryAfter && Date.parse(old.retryAfter) > Date.now() && message === old.error) throw error;
    const previousSuccessAt = sweep.verified ? new Date(sweep.verified).toISOString() : undefined;
    const data = { cursor: { ...(previousSuccessAt ? { previousSuccessAt } : {}), ...(old?.parser ? { parser: old.parser } : {}), ...(old?.matches ? { matches: old.matches } : {}), transportVersion: 2, error: message, retryAfter: new Date(Date.now() + (/HTTP_40[13]|HTTP_429/.test(message) ? 86400000 : 50 * 60000)).toISOString() }, completedAt: new Date() };
    await db.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: key }, create: { ...key, ...data }, update: data });
    throw error;
  }
}

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#protocols */
export function archivePending(ids: string[], seen: ReadonlySet<string>) {
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error("ARCHIVE_CALENDAR_INVALID");
  return ids.filter(id => !seen.has(id));
}

export function archiveMatchCursor(matchId: string, rows: KhlProtocolRow[]) {
  // JSON removes optional undefined values, matching the persisted representation.
  const value = JSON.parse(JSON.stringify(rows)) as Prisma.InputJsonArray;
  return { matchId, rows: value, checksum: contentHash([matchId, value]) };
}

export function archiveMatchRows(matchId: string, cursor: unknown): KhlProtocolRow[] {
  const part = cursor as { matchId?: string; rows?: KhlProtocolRow[]; checksum?: string } | null;
  if (part?.matchId !== matchId || !Array.isArray(part.rows) || !part.rows.length ||
      part.rows.length > 100 || part.checksum !== contentHash([matchId, part.rows])) throw new Error("ARCHIVE_PARSED_MATCH_INVALID");
  return part.rows;
}

/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#protocols */
export function archiveCalendarManifest(ids: string[], minimum: number, cursor?: unknown) {
  const members = new Set(ids);
  if (!members.size || members.size !== ids.length || members.has("")) throw new Error("ARCHIVE_CALENDAR_INVALID");
  if (members.size < minimum) throw new Error("ARCHIVE_CALENDAR_INCOMPLETE");
  if (cursor !== undefined) {
    const saved = cursor as { ids?: string[]; checksum?: string } | null;
    if (!Array.isArray(saved?.ids) || saved.checksum !== contentHash(saved.ids)) throw new Error("ARCHIVE_MANIFEST_INVALID");
    if (saved.ids.some(id => !members.has(id))) throw new Error("ARCHIVE_CALENDAR_INCOMPLETE");
  }
  const sorted = [...members].sort();
  return { ids: sorted, checksum: contentHash(sorted) };
}
