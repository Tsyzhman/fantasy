/** @spec spec://modules/khl/INFRA-003-khl-fonbet-odds#snapshots */
import { Prisma, type PrismaClient } from "@prisma/client";
import { appendRevisions } from "@/khl/repositories/revisions";
import { hockeyMarketKey, noVig, reconcileMarkets, type HockeyMarket } from "@/providers/fonbet/hockey-markets";
export async function storeHockeyOdds(db: PrismaClient, input: { eventId: string; dictionaryVersion: string; markets: HockeyMarket[]; complete: boolean; success: boolean; batchId: string; observedAt: Date }) {
  if (input.markets.length > 500 || new Set(input.markets.map(hockeyMarketKey)).size !== input.markets.length) throw new Error("ODDS_BATCH_INVALID");
  for (const m of input.markets) if (!["REGULATION_60", "INCLUDING_OT_SO"].includes(m.scope) || !["1X2", "WINNER", "TOTAL"].includes(m.type) || !Number.isInteger(m.period) || m.period < 0 || m.period > 3 || m.odds !== null && (!Number.isFinite(m.odds) || m.odds <= 1) || m.line !== null && !Number.isFinite(m.line)) throw new Error("ODDS_MARKET_INVALID");
  return db.$transaction(async tx => {
    const [event] = await tx.$queryRaw<{ id: string; dictionaryVersion: string }[]>`
      SELECT id, "dictionaryVersion" FROM khl_odds_event_maps WHERE id = ${input.eventId} FOR UPDATE`;
    if (!event || event.dictionaryVersion !== input.dictionaryVersion || input.dictionaryVersion === "unverified") throw new Error("HOCKEY_DICTIONARY_UNVERIFIED");
    const previous = await tx.$queryRaw<{ observedAt: Date; prices: HockeyMarket }[]>`
      SELECT "observedAt", prices FROM (
        SELECT DISTINCT ON ("marketKey") "marketKey", "observedAt", revision, prices
        FROM khl_odds_snapshots WHERE "eventId" = ${event.id}
        ORDER BY "marketKey", "observedAt" DESC, revision DESC
      ) latest ORDER BY "observedAt" DESC, revision DESC, "marketKey" LIMIT 500`;
    if (previous.some(s => s.observedAt > input.observedAt)) return { changed: 0, stale: true };
    if (!input.success) return { changed: 0, stale: true };
    const { markets } = reconcileMarkets(previous.map(s => s.prices), input.markets, input.complete, input.success);
    const revisions = await appendRevisions(tx, { transitionKey: input.batchId, observedAt: input.observedAt },
      markets.map(m => ({ streamId: `odds:${event.id}:${hockeyMarketKey(m)}`, value: { ...m } })));
    if (!revisions.some(r => r.changed)) return { changed: 0, stale: false };
    const familyKey = (m: HockeyMarket) => JSON.stringify([m.type, m.scope, m.period, m.line]);
    const families = new Map<string, HockeyMarket[]>();
    for (const market of markets) {
      const key = familyKey(market);
      const family = families.get(key) ?? [];
      family.push(market);
      families.set(key, family);
    }
    const probabilities = new Map(Array.from(families, ([key, family]) => [key, noVig(family)] as const));
    const snapshots: Prisma.KhlOddsSnapshotCreateManyInput[] = [];
    for (const [index, market] of markets.entries()) {
      const revision = revisions[index];
      if (!revision.changed) continue;
      snapshots.push({ eventId: event.id, marketKey: hockeyMarketKey(market), revision: revision.sequence,
        status: market.status, prices: { ...market }, probabilities: probabilities.get(familyKey(market)) ?? Prisma.DbNull, observedAt: input.observedAt });
    }
    if (snapshots.length) await tx.khlOddsSnapshot.createMany({ data: snapshots });
    return { changed: snapshots.length, stale: false };
  });
}
