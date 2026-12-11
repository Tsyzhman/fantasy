/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#mapping */
import { Prisma, type PrismaClient } from '@prisma/client';
import type { SourcePlayer } from '../providers/sorareinside/client';
import { REVIEWED_SORARE_PLAYER_IDS } from '../providers/sorareinside/reviewed-player-ids';
import { resolveSourcePlayerByName, type IdentityPlayer } from './sorareinside-identity';

const MAX_PRICE_AGE_MS = 48 * 60 * 60_000;
const MAX_APPEARANCE_AGE_MS = 30 * 24 * 60 * 60_000;
const priceSelect = { id: true, provider: true, contestId: true, leagueId: true, season: true,
  teamId: true, playerId: true, fotmobPlayerName: true, providerBirthDate: true, lastSeenAt: true } as const;
const mappingSelect = { provider: true, contestId: true, providerSeason: true, providerEntityType: true,
  providerEntityId: true, internalEntityType: true, internalEntityId: true, status: true } as const;
type Price = Prisma.FantasyPlayerPriceGetPayload<{ select: typeof priceSelect }>;
type Mapping = Prisma.ProviderEntityMapGetPayload<{ select: typeof mappingSelect }>;
export type SorareRosterEvidence = Price & { teamId: bigint; playerId: bigint; providerBirthDate: Date; fotmobPlayerName: string };
type Scope = { leagueId: bigint; season: string; teamId: bigint };
export type SorareRosterMember = { player: IdentityPlayer; active: boolean; position: string | null };
export type SorareRosterRepair = { source: SourcePlayer; playerId: bigint };

function priceKey(row: Pick<Price, 'contestId' | 'season' | 'id'>) { return `${row.contestId}:${row.season}:${row.id}`; }
function day(date: Date) { return date.toISOString().slice(0, 10); }

export function verifiedSorareRosterEvidence(prices: Price[], maps: Mapping[], now: Date): SorareRosterEvidence[] {
  const mapped = new Map<string, Mapping[]>();
  for (const row of maps) {
    if (row.provider !== 'SPORTS_RU' || row.providerEntityType !== 'FANTASY_PLAYER_PRICE' || row.internalEntityType !== 'PLAYER') continue;
    const key = `${row.contestId}:${row.providerSeason}:${row.providerEntityId}`;
    mapped.set(key, [...(mapped.get(key) ?? []), row]);
  }
  const verified = prices.filter((row): row is SorareRosterEvidence => {
    const bindings = mapped.get(priceKey(row)) ?? [];
    return row.provider === 'SPORTS_RU' && row.teamId !== null && row.playerId !== null
      && row.providerBirthDate !== null && Boolean(row.fotmobPlayerName?.trim())
      && row.lastSeenAt.getTime() <= now.getTime() && now.getTime() - row.lastSeenAt.getTime() <= MAX_PRICE_AGE_MS
      && bindings.length === 1 && bindings[0].status === 'MATCHED' && bindings[0].internalEntityId === String(row.playerId);
  });
  // Multiple fantasy scopes may repeat a player, but cannot disagree on identity
  // or current club. A conflicting row contributes no alias or membership proof.
  const identities = new Map<string, Set<string>>();
  for (const row of verified) {
    const key = `${row.season}:${row.playerId}`;
    const values = identities.get(key) ?? new Set<string>();
    values.add(`${row.teamId}:${day(row.providerBirthDate)}`);
    identities.set(key, values);
  }
  return verified.filter(row => identities.get(`${row.season}:${row.playerId}`)?.size === 1);
}

export async function loadSorareRosterEvidence(db: PrismaClient, scopes: Array<{ leagueId: bigint; season: string }>, now: Date) {
  const prices = await db.fantasyPlayerPrice.findMany({ where: { provider: 'SPORTS_RU', OR: scopes,
    lastSeenAt: { gte: new Date(now.getTime() - MAX_PRICE_AGE_MS) }, playerId: { not: null }, providerBirthDate: { not: null } }, select: priceSelect });
  const maps = prices.length === 0 ? [] : await db.providerEntityMap.findMany({ where: { provider: 'SPORTS_RU',
    providerEntityType: 'FANTASY_PLAYER_PRICE', internalEntityType: 'PLAYER', providerEntityId: { in: prices.map(row => row.id) } }, select: mappingSelect });
  return verifiedSorareRosterEvidence(prices, maps, now);
}

export function sorareRosterIdentity(player: IdentityPlayer, evidence: readonly SorareRosterEvidence[]): IdentityPlayer {
  const rows = evidence.filter(row => row.playerId === player.id);
  if (rows.length === 0 || new Set(rows.map(row => day(row.providerBirthDate))).size !== 1
    || (player.birthDate && rows.some(row => day(row.providerBirthDate) !== day(player.birthDate!)))) return player;
  return { ...player, birthDate: player.birthDate ?? rows[0].providerBirthDate,
    aliases: [...new Set(rows.map(row => row.fotmobPlayerName))] };
}

export function matchesInactiveSorareStarter(source: SourcePlayer, member: SorareRosterMember, scope: Scope,
  evidence: readonly SorareRosterEvidence[]): boolean {
  if (member.active || !member.position || !source.birthDate) return false;
  const rows = evidence.filter(row => row.season === scope.season && row.teamId === scope.teamId && row.playerId === member.player.id);
  const identity = sorareRosterIdentity(member.player, rows);
  const reviewed = REVIEWED_SORARE_PLAYER_IDS[source.id];
  const birthDate = identity.birthDate ? day(identity.birthDate)
    : reviewed?.teamId === scope.teamId && reviewed.playerId === member.player.id ? reviewed.birthDate : null;
  return birthDate === source.birthDate && resolveSourcePlayerByName(source, [identity]).player?.id === member.player.id;
}

export async function latestSorareAppearanceClubs(db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  playerIds: readonly bigint[], now: Date): Promise<Map<bigint, bigint>> {
  if (playerIds.length === 0) return new Map();
  const from = new Date(now.getTime() - MAX_APPEARANCE_AGE_MS);
  const appearances = await db.$queryRaw<{ playerId: bigint; teamId: bigint }[]>`
    SELECT DISTINCT ON (stats.player_id) stats.player_id AS "playerId", stats.team_id AS "teamId"
    FROM match_player_stats stats
    JOIN matches match ON match.id = stats.match_id
    WHERE stats.player_id IN (${Prisma.join(playerIds)}) AND stats.minutes > 0
      AND stats.team_id IN (match.home_team_id, match.away_team_id)
      AND match.finished AND NOT match.cancelled AND match.match_date >= ${from} AND match.match_date < ${now}
    ORDER BY stats.player_id, match.match_date DESC, match.id DESC`;
  return new Map(appearances.map(({ playerId, teamId }) => [playerId, teamId]));
}

export function corroboratedSorareRosterRepair(source: SourcePlayer, member: SorareRosterMember, scope: Scope,
  evidence: readonly SorareRosterEvidence[], activeOtherClub: boolean, latestClub?: bigint): SorareRosterRepair | null {
  if (activeOtherClub || (latestClub !== undefined && latestClub !== scope.teamId)
    || !matchesInactiveSorareStarter(source, member, scope, evidence)) return null;
  const playerId = member.player.id;
  const hasVerifiedPrice = evidence.some(row => row.season === scope.season && row.teamId === scope.teamId
    && row.playerId === playerId && day(row.providerBirthDate) === source.birthDate);
  return hasVerifiedPrice || latestClub === scope.teamId ? { source, playerId } : null;
}

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
export async function restoreSorareRosterMembers(tx: Prisma.TransactionClient, scope: Scope, repairs: SorareRosterRepair[],
  clubLeagueIds: bigint[] = [scope.leagueId]): Promise<boolean> {
  if (repairs.length === 0) return false;
  const now = new Date();
  const ids = repairs.map(repair => repair.playerId);
  const currentLeagues = await tx.leagueSeason.findMany({ where: { season: scope.season, isCurrent: true,
    leagueId: { in: clubLeagueIds } }, select: { leagueId: true } });
  const leagueId = { in: currentLeagues.map(row => row.leagueId) };
  const prices = await tx.fantasyPlayerPrice.findMany({ where: { provider: 'SPORTS_RU', leagueId, season: scope.season,
    playerId: { in: ids }, lastSeenAt: { gte: new Date(now.getTime() - MAX_PRICE_AGE_MS) } }, select: priceSelect });
  const maps = await tx.providerEntityMap.findMany({ where: { provider: 'SPORTS_RU', providerEntityType: 'FANTASY_PLAYER_PRICE',
    internalEntityType: 'PLAYER', providerEntityId: { in: prices.map(row => row.id) } }, select: mappingSelect });
  const evidence = verifiedSorareRosterEvidence(prices, maps, now);
  const members = await tx.teamPlayerSeason.findMany({ where: { leagueId, season: scope.season, playerId: { in: ids },
    seasonTeam: { active: true } }, select: { leagueId: true, teamId: true, playerId: true, active: true, position: true,
    player: { select: { id: true, name: true, birthDate: true } } } });
  const appearances = await latestSorareAppearanceClubs(tx, ids, now);
  let restored = false;
  for (const repair of repairs) {
    const member = members.find(row => row.leagueId === scope.leagueId && row.teamId === scope.teamId && row.playerId === repair.playerId);
    const activeElsewhere = members.some(row => row.playerId === repair.playerId && row.teamId !== scope.teamId && row.active);
    if (!member || activeElsewhere || (!member.active
      && !corroboratedSorareRosterRepair(repair.source, member, scope, evidence, false, appearances.get(repair.playerId)))) {
      throw new Error('SorareInside: roster corroboration changed while applying');
    }
    if (member.active) continue;
    const result = await tx.teamPlayerSeason.updateMany({ where: { ...scope, playerId: member.playerId, active: false }, data: { active: true } });
    if (result.count !== 1) throw new Error('SorareInside: roster membership changed while applying');
    restored = true;
  }
  return restored;
}
