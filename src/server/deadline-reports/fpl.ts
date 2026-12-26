/** @spec spec://modules/telegram/FEAT-007-deadline-assistant#squad-source
 * @spec spec://modules/telegram/INFRA-005-deadline-pipeline#pipeline
 */
import type { PrismaClient } from "@prisma/client";
import { FPL_LEAGUE_ID, FPL_PROVIDER, FPL_SEASON, FplProviderError, type FplPublicClient } from "@/lib/providers/fpl";
import { resolvePublishedFplSelections } from "@/machete/fpl-squad-import";

type PublishedPlayer = { playerId: string; isStarter: boolean; isCaptain: boolean; isViceCaptain: boolean };
const pool = { provider: FPL_PROVIDER, leagueId: FPL_LEAGUE_ID, season: FPL_SEASON };
const maxSubscriptions = 500;

// The old form used SPORTS_PUBLISHED for every contest. Resolve the
// publication within its own provider. A saved plan is a separate choice.
export function fplDeadlineSelections(input: unknown): PublishedPlayer[] | null {
  if (!Array.isArray(input) || input.length !== 15) return null;
  const players: PublishedPlayer[] = [];
  for (const row of input) {
    if (!row || typeof row.playerId !== "string" || !/^[1-9]\d{0,18}$/.test(row.playerId)
      || BigInt(row.playerId) > 9223372036854775807n || typeof row.isStarter !== "boolean"
      || typeof row.isCaptain !== "boolean" || typeof row.isViceCaptain !== "boolean"
      || (row.isCaptain && row.isViceCaptain)) return null;
    players.push({ playerId: row.playerId, isStarter: row.isStarter, isCaptain: row.isCaptain, isViceCaptain: row.isViceCaptain });
  }
  return new Set(players.map(p => p.playerId)).size === 15 && players.filter(p => p.isStarter).length === 11
    && players.filter(p => p.isCaptain).length === 1 && players.filter(p => p.isViceCaptain).length === 1 ? players : null;
}

export async function fplDeadlineInputs(db: PrismaClient, contestId: string, now: Date) {
  const [contest, round] = await Promise.all([
    db.fantasyContest.findFirst({ where: { id: contestId, ...pool }, select: { id: true } }),
    db.fantasyProviderRound.findFirst({
      where: { contestId, provider: FPL_PROVIDER, status: "FINISHED", deadlineAt: { lte: now } },
      orderBy: { ordinal: "desc" }, select: { ordinal: true, deadlineAt: true }
    })
  ]);
  if (!contest) throw new Error("FPL contest identity mismatch");
  const eligible = await db.$queryRaw<{ id: string; userId: string; entry: string | null; updatedAt: Date }[]>`
    SELECT t.id, t.user_id AS "userId", t.updated_at AS "updatedAt",
      CASE WHEN s.id IS NOT NULL AND p.provider_user_id ~ '^[1-9][0-9]{0,11}$'
        AND (t.provider_squad_id IS NULL OR t.provider_squad_id=p.provider_user_id)
        AND (s.filters #>> '{globalStrategyBinding,providerSquadId}' IS NULL
          OR s.filters #>> '{globalStrategyBinding,providerSquadId}'=p.provider_user_id)
        THEN p.provider_user_id END AS entry
    FROM telegram_subscriptions t JOIN telegram_links l ON l.id=t.link_id AND l.user_id=t.user_id
    JOIN "User" u ON u.id=t.user_id AND u."isActive"
    LEFT JOIN user_external_profiles p ON p.user_id=t.user_id AND p.provider='FPL'
    LEFT JOIN user_fantasy_squads s ON s.id=t.squad_id AND s.user_id=t.user_id AND s.contest_id=t.contest_id
      AND s.season=t.season AND s.league_id=t.league_id AND s.provider='FPL'
    WHERE t.contest_id=${contestId} AND t.season=${FPL_SEASON} AND t.league_id=${FPL_LEAGUE_ID}
      AND t.enabled AND t.source_preference IN ('SPORTS_PUBLISHED','FPL_PUBLISHED')
      AND l.state='ACTIVE' AND l.consent_at IS NOT NULL
    ORDER BY t.id LIMIT ${maxSubscriptions + 1}
  `;
  const gameweek = round?.ordinal ?? null;
  const targets = eligible.flatMap(row => row.entry ? [{ userId: row.userId, providerSquadId: row.entry }] : []);
  const snapshots = gameweek && targets.length ? await db.fantasyProviderSquadSnapshot.findMany({
    where: { ...pool, contestId, gameweek, status: "IMPORTED", playersCount: 15, mappedPlayersCount: 15,
      importedAt: { gte: round?.deadlineAt ?? undefined, lte: now }, publishedAt: round?.deadlineAt,
      OR: targets },
    select: { userId: true, providerSquadId: true, importedAt: true, selections: true }
  }) : [];
  const ready = new Map<string, { entry: string; players: PublishedPlayer[]; importedAt: Date; gameweek: number }>();
  const byUser = new Map(snapshots.map(s => [s.userId, s]));
  for (const row of eligible) {
    const data = byUser.get(row.userId);
    if (!gameweek || !data?.importedAt || row.entry !== data.providerSquadId) continue;
    const players = fplDeadlineSelections(data.selections);
    if (players) ready.set(row.id, { entry: row.entry, players, importedAt: data.importedAt, gameweek });
  }
  const last = Math.max(0, ...[...ready.values()].map(s => +s.importedAt));
  const result = { source: "FPL", gameweek, expected: eligible.length, complete: ready.size,
    observedAt: last ? new Date(last).toISOString() : null };
  return { round, eligible, ready, result, complete: eligible.length <= maxSubscriptions && eligible.length === ready.size };
}

// Reuse the scheduled FPL price client's connection and official round.
// Only import missing final selections. Never invoke the manual squad writer.
export async function refreshFplDeadlineInputs(db: PrismaClient, client: Pick<FplPublicClient, "getPublishedPicks">,
  contestId: string, finalized: number, now: Date) {
  const { round, eligible, ready } = await fplDeadlineInputs(db, contestId, now);
  const counters = { expected: eligible.length, existing: ready.size, requested: 0, added: 0, failed: 0 };
  if (!round?.deadlineAt || round.ordinal !== finalized) return counters;
  const deadlineAt = round.deadlineAt;
  const until = performance.now() + 45_000;
  for (const row of eligible) {
    if (counters.requested >= 24 || performance.now() >= until) break;
    if (!row.entry || ready.has(row.id)) continue;
    const entry = row.entry;
    try {
      counters.requested++;
      const published = await client.getPublishedPicks(entry, finalized);
      if (published.gameweek !== finalized) throw new Error("Wrong gameweek");
      const { contest, selections } = await resolvePublishedFplSelections(db, published);
      if (contest.id !== contestId || !fplDeadlineSelections(selections)) throw new Error("Invalid FPL publication");
      const saved = await db.$transaction(async tx => {
        const current = await tx.telegramSubscription.findFirst({
          where: { id: row.id, updatedAt: row.updatedAt, enabled: true, userId: row.userId, contestId,
            link: { state: "ACTIVE", consentAt: { not: null }, userId: row.userId },
            user: { isActive: true, externalProfiles: { some: { provider: FPL_PROVIDER, providerUserId: entry } } } },
          select: { id: true }
        });
        if (!current) return false;
        const key = { userId: row.userId, contestId, gameweek: finalized, providerSquadId: entry };
        const data = { ...pool, publishedAt: deadlineAt, importedAt: now, status: "IMPORTED", playersCount: 15,
          mappedPlayersCount: 15, selections, lastError: null };
        await tx.fantasyProviderSquadSnapshot.upsert({
          where: { userId_contestId_gameweek_providerSquadId: key }, create: { ...key, ...data }, update: data
        });
        return true;
      });
      if (saved) counters.added++;
    } catch (error) {
      counters.failed++;
      if ((error instanceof FplProviderError && [401, 403, 429].includes(error.status ?? 0)) || counters.failed >= 3) break;
    }
  }
  return counters;
}
