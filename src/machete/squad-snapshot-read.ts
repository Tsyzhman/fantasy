/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import { ExpiringPromiseCache } from "@/lib/expiring-promise-cache";
import type { PrismaClient } from "@prisma/client";
import { usesPersonalSquadAlt } from "@/lib/scoring/user-preferences";
import { withoutRetiredFantasyForecasts } from "./retired-fantasy-forecasts";
import { defaultFantasyHistorySettings, fantasyHistorySettingsKey } from "./squad-history-settings";
import type { FantasyPlayerPoolListItem } from "./squad-player-dto";

export async function userCanUseCurrentXiFantasyPlayerPoolSnapshot(
  prisma: PrismaClient,
  userId: string,
  historySettingsKey: string
) {
  if (historySettingsKey !== fantasyHistorySettingsKey(defaultFantasyHistorySettings)) return false;
  const preference = await prisma.userScoringPreference.findUnique({
    where: { userId_modelSource: { userId, modelSource: "MACHETE" } },
    select: {
      alternativeFormulaEnabled: true,
      alternativeFormulaGk: true,
      alternativeFormulaDef: true,
      alternativeFormulaMid: true,
      alternativeFormulaFwd: true,
      alternativeProjectionFormulaConfig: true
    }
  });
  return !usesPersonalSquadAlt(preference);
}

/** Use only after the caller has resolved an eligible READY snapshot for this contest.
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts
 */
export async function readSnapshotListPlayers(
  prisma: PrismaClient, snapshotId: string, requestedIds: readonly string[]
): Promise<FantasyPlayerPoolListItem[]> {
  const playerIds = [...new Set(requestedIds.filter(Boolean))];
  if (!playerIds.length) return [];
  const rows = await prisma.fantasyPlayerPoolSnapshotPlayer.findMany({
    where: { snapshotId, playerId: { in: playerIds } },
    select: { playerId: true, payload: true }
  });
  const byPlayerId = new Map<string, FantasyPlayerPoolListItem>();
  for (const row of rows) {
    if (!row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)) continue;
    const payload = row.payload as unknown as FantasyPlayerPoolListItem;
    if (payload.playerId !== row.playerId) continue;
    byPlayerId.set(row.playerId, withoutRetiredFantasyForecasts(payload));
  }
  return playerIds.flatMap(id => {
    const player = byPlayerId.get(id);
    return player ? [player] : [];
  });
}

const snapshotMembership = new ExpiringPromiseCache<string, Set<string>>({
  name: "snapshotMembership",
  maxEntries: 24, maxBytes: 2 * 1024 * 1024,
  estimateBytes: ids => Array.from(ids).reduce((n, id) => n + 64 + id.length * 2, 64)
});

export function sameSnapshotMembers(actual: ReadonlySet<string>, expected: readonly string[]) {
  return actual.size === expected.length && new Set(expected).size === expected.length && expected.every(id => actual.has(id));
}

/** Immutable READY snapshots are keyed by ID. Personal placeholders never enter this cache.
 * @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
export async function snapshotMembershipMatches(prisma: PrismaClient, snapshot: { id: string; playersCount: number }, ids: readonly string[]) {
  if (snapshot.playersCount !== ids.length) return false;
  const members = await snapshotMembership.getOrCreate(snapshot.id, 60000, async () => {
    const entries = await prisma.fantasyPlayerPoolSnapshotPlayer.findMany({
      where: { snapshotId: snapshot.id }, select: { playerId: true }
    });
    return new Set(entries.map(row => row.playerId));
  });
  return sameSnapshotMembers(members, ids);
}
