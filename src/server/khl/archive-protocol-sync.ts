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
import { hockeyTeamLinks } from '@/providers/sports-ru-hockey/teams';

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
  const old = checkpoint?.cursor as { hash?: string; matches?: number; previousSuccessAt?: string; retryAfter?: string; error?: string; transportVersion?: number } | null;
  if (old?.transportVersion === 2 && old.retryAfter && Date.parse(old.retryAfter) > Date.now()) throw new Error(old.error ?? 'ARCHIVE_SOURCE_BACKOFF');
  const pool = await db.khlFantasyPlayer.findMany({ where: { contestId, active: true }, select: { id: true, playerId: true }, orderBy: { id: 'asc' }, take: 1001 });
  if (pool.length > 1000) throw new Error('ARCHIVE_POOL_LIMIT');
  const identities = await db.khlExternalEntityMap.findMany({ where: { provider: 'KHL', entityType: 'player', providerScope: 'global', playerId: { in: pool.flatMap(p => p.playerId ? [p.playerId] : []) } }, select: { externalId: true, playerId: true }, take: 1001 });
  if (identities.length > 1000) throw new Error('ARCHIVE_IDENTITY_LIMIT');
  const hash = archiveCoverageHash(pool, identities, seasonKey, stageId);
  if (old?.hash === hash && checkpoint && Date.now() - checkpoint.completedAt.getTime() < 7 * 86400000) return { remaining: 0, cached: true };
  try {
    const year = Number(seasonKey.slice(0, 4)), calendar = cycle.calendar ?? [];
    for (let time = Date.UTC(year, 8, 1); !cycle.calendar && time < Date.UTC(year + 1, 3, 1); time += 35 * 86400000) {
      const batch = await fetchMobileRange({ stageId, from: new Date(time), to: new Date(Math.min(time + 35 * 86400000, Date.UTC(year + 1, 3, 1))) });
      calendar.push(...batch.matches.filter(m => m.status === 'FINAL' && isArchiveLeagueGame(m)));
    }
    if (!calendar.length || calendar.length > 1000 || calendar.some(m => m.officialSeasonId !== officialSeasonId) || new Set(calendar.map(m => m.officialMatchId)).size !== calendar.length) throw new Error('ARCHIVE_CALENDAR_INVALID');
    cycle.calendar = calendar;
    const scopePrefix = `${contestId}:${seasonKey}:`;
    const ids = calendar.map(m => m.officialMatchId);
    // Keep an independent manifest through interruptions and provider backoff.
    const manifestKey = { ...key, jobType: 'CALENDAR:' + officialSeasonId };
    const manifest = await db.khlProviderCheckpoint.findUnique({ where: { provider_scope_jobType: manifestKey } });
    const expected = archiveCalendarManifest(ids, old?.matches ?? 0, manifest?.cursor);
    if (!manifest || (manifest.cursor as { checksum?: string } | null)?.checksum !== expected.checksum) {
      const data = { completedAt: new Date(), cursor: expected };
      await db.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: manifestKey }, create: { ...manifestKey, ...data }, update: data });
    }
    // Keep normalized rows for each match independently of the seven-day HTML TTL.
    // A sweep is delimited by the last successful publication, never by a failed attempt.
    const start = old?.previousSuccessAt ? Date.parse(old.previousSuccessAt) : old?.hash && checkpoint ? +checkpoint.completedAt : 0;
    const jobType = 'PARSED:khl-protocol-v2:' + officialSeasonId;
    const scopeFor = (id: string) => scopePrefix + id;
    const parsedKeys = { provider, jobType, scope: { in: ids.map(scopeFor) } };
    const seen = await db.khlProviderCheckpoint.findMany({
      where: { ...parsedKeys, completedAt: { gt: new Date(start) } }, select: { scope: true }, take: 1001
    });
    const pending = archivePending(ids, new Set(seen.map(r => r.scope.slice(scopePrefix.length))));
    let collected = 0;
    for (const id of pending.slice(0, 10)) {
      if (cycle.deadline && Date.now() >= cycle.deadline) break;
      const scope = scopeFor(id);
      const raw = await db.khlRawPayload.findFirst({
        where: { provider, scope, expiresAt: { gt: new Date(Math.max(Date.now(), start + 7 * 86400000)) } },
        orderBy: { expiresAt: 'desc' }, select: { compressed: true }
      });
      const timeout = Math.min(55000, (cycle.deadline ?? Infinity) - Date.now());
      if (timeout < 1000) break;
      const html = raw ? gunzipSync(raw.compressed, { maxOutputLength: 5 * 1024 * 1024 }).toString('utf8')
        : (await fetchKhlProtocol(officialSeasonId, id, AbortSignal.timeout(timeout))).html;
      const parsed = parseKhlProtocol(html, id, officialSeasonId);
      const observed = new Date();
      if (!raw) await storeKhlRaw(db, { provider, scope, parserVersion: 'khl-protocol-v2', raw: Buffer.from(html), now: observed });
      const key = { provider, jobType, scope };
      const data = { completedAt: observed, cursor: archiveMatchCursor(id, parsed.rows) };
      await db.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: key }, create: { ...key, ...data }, update: data });
      collected++;
    }
    if (collected < pending.length) return { remaining: pending.length - collected, imported: collected };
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
    const observedAt = new Date().toISOString();
    const entries = [...players].map(([officialPlayerId, rows]) => ({ ...summarizeProtocolArchive({ officialPlayerId, officialSeasonId, rows, observedAt }), name: rows[0].row.name, position: rows[0].row.position }));
    const result = await importProtocolArchive(db, contestId, { version: 1, seasonKey, officialSeasonId, observedAt, matches: calendar.map(m => ({ id: m.officialMatchId, startsAt: m.startsAt })), entries });
    await db.khlProviderCheckpoint.upsert({ where: { provider_scope_jobType: key }, create: { ...key, cursor: { hash, ...result }, completedAt: new Date() }, update: { cursor: { hash, ...result }, completedAt: new Date() } });
    return { remaining: 0, ...result };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'ARCHIVE_FAILED';
    if (old?.retryAfter && Date.parse(old.retryAfter) > Date.now() && message === old.error) throw error;
    const previousSuccessAt = old?.previousSuccessAt ?? (old?.hash ? checkpoint?.completedAt.toISOString() : undefined);
    const data = { cursor: { ...(previousSuccessAt ? { previousSuccessAt } : {}), ...(old?.matches ? { matches: old.matches } : {}), transportVersion: 2, error: message, retryAfter: new Date(Date.now() + (/HTTP_40[13]|HTTP_429/.test(message) ? 86400000 : 50 * 60000)).toISOString() }, completedAt: new Date() };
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
