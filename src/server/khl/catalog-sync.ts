/** @spec spec://modules/khl/INFRA-001-khl-data-ingestion#operations */
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { HockeyCatalogRow } from "@/providers/sports-ru-hockey/catalog";
import { appendRevisions, contentHash } from "@/khl/repositories/revisions";
import { lockValidLease, type KhlLease } from "./lease";

type CatalogChange = HockeyCatalogRow & { priceRevision: number };

/** @spec spec://modules/khl/INFRA-002-khl-storage-and-api#schema */
async function persistCatalogChanges(
  tx: Prisma.TransactionClient, contestId: string, changes: CatalogChange[], batchId: string, observedAt: Date
) {
  if (!changes.length) return;
  const identities = changes.map(row => ({
    row,
    providerScope: row.providerTagId ? "global" : contestId,
    externalId: row.providerTagId ?? row.providerPlayerId
  }));
  const mapped = await tx.khlExternalEntityMap.findMany({
    where: {
      provider: "SPORTS_RU", entityType: "player",
      OR: ["global", contestId].map(providerScope => ({
        providerScope, externalId: { in: identities.filter(id => id.providerScope === providerScope).map(id => id.externalId) }
      }))
    },
    select: { providerScope: true, externalId: true, playerId: true }
  });
  const key = (scope: string, id: string) => JSON.stringify([scope, id]);
  const byIdentity = new Map(mapped.map(m => [key(m.providerScope, m.externalId), m]));
  const players: Prisma.KhlPlayerCreateManyInput[] = [];
  const links: Prisma.KhlExternalEntityMapCreateManyInput[] = [];
  const catalog = identities.map(({ row, providerScope, externalId }) => {
    const link = byIdentity.get(key(providerScope, externalId));
    if (link && !link.playerId) throw new Error("EXTERNAL_MAPPING_CONFLICT");
    const playerId = link?.playerId ?? randomUUID();
    if (!link) {
      players.push({ id: playerId, name: row.name });
      links.push({
        provider: "SPORTS_RU", entityType: "player", providerScope, externalId, playerId,
        verifiedAt: observedAt, evidence: `catalog:${batchId}`
      });
    }
    return { ...row, id: randomUUID(), playerId };
  });
  if (players.length) {
    await tx.khlPlayer.createMany({ data: players });
    // Conflicting links must roll back the entire import, including the new players.
    await tx.khlExternalEntityMap.createMany({ data: links.sort((a, b) => a.externalId.localeCompare(b.externalId)) });
  }
  // Existing squad references and ownership percentages survive a price update.
  await tx.$executeRaw`
    INSERT INTO khl_fantasy_players (
      id, "contestId", "providerPlayerId", "providerTagId", "playerId", name, "clubId", "clubName",
      position, "currentPriceUnits", "priceDelta", "providerLock", "observedAt", "priceRevision", active
    )
    SELECT id, ${contestId}, "providerPlayerId", "providerTagId", "playerId", name, "clubId", "clubName",
      position, "currentPriceUnits", "priceDelta", "providerLock", ${observedAt.toISOString()}::timestamp,
      "priceRevision", true
    FROM jsonb_populate_recordset(NULL::khl_fantasy_players, ${JSON.stringify(catalog)}::jsonb)
    ON CONFLICT ("contestId", "providerPlayerId") DO UPDATE SET
      "providerTagId" = EXCLUDED."providerTagId", "playerId" = EXCLUDED."playerId", name = EXCLUDED.name,
      "clubId" = EXCLUDED."clubId", "clubName" = EXCLUDED."clubName", position = EXCLUDED.position,
      "currentPriceUnits" = EXCLUDED."currentPriceUnits", "priceDelta" = EXCLUDED."priceDelta",
      "providerLock" = EXCLUDED."providerLock", "observedAt" = EXCLUDED."observedAt",
      "priceRevision" = EXCLUDED."priceRevision", active = true`;
}

export async function importCatalog(db: PrismaClient, contestId: string, rows: HockeyCatalogRow[], batchId: string, observedAt: Date, complete = false, lease?: KhlLease) {
  if (!rows.length || rows.length > 2000 || new Set(rows.map(p => p.providerPlayerId)).size !== rows.length) throw new Error("INCOMPLETE_CATALOG");
  const tags = rows.flatMap(p => p.providerTagId ? [p.providerTagId] : []);
  if (new Set(tags).size !== tags.length) throw new Error("DUPLICATE_PROVIDER_IDENTITY");
  return db.$transaction(async tx => {
    await lockValidLease(tx, lease);
    await tx.$queryRaw`SELECT id FROM khl_contests WHERE id = ${contestId} FOR UPDATE`;
    const contest = await tx.khlContest.findUniqueOrThrow({ where: { id: contestId } });
    if ((contest.publishedAt && observedAt < contest.publishedAt)
      || (contest.catalogCheckedAt && observedAt < contest.catalogCheckedAt)) throw new Error("STALE_BATCH");
    const revisions = await appendRevisions(tx, { transitionKey: batchId, observedAt }, rows.map(row => ({
      streamId: `SPORTS_RU:catalog:${contestId}:${row.providerPlayerId}`, value: { ...row }
    })));
    const changes: CatalogChange[] = [];
    const unchangedIds: string[] = [];
    for (const [index, row] of rows.entries()) {
      const revision = revisions[index];
      if (revision.replayed) continue;
      if (revision.changed) changes.push({ ...row, priceRevision: revision.sequence });
      else unchangedIds.push(row.providerPlayerId);
    }
    const observations = changes.length + unchangedIds.length;
    let changed = changes.length;
    await persistCatalogChanges(tx, contestId, changes, batchId, observedAt);
    if (unchangedIds.length) {
      const reactivated = await tx.khlFantasyPlayer.updateMany({
        where: { contestId, providerPlayerId: { in: unchangedIds }, active: false }, data: { active: true, observedAt }
      });
      changed += reactivated.count;
    }
    const unchanged = rows.length - changed;
    if (complete && observations) {
      const retired = await tx.khlFantasyPlayer.updateMany({ where: { contestId, active: true, providerPlayerId: { notIn: rows.map(p => p.providerPlayerId) } }, data: { active: false } });
      changed += retired.count;
    }
    if (observations) await tx.khlContest.update({ where: { id: contestId }, data: {
      catalogComplete: complete || contest.catalogComplete, revision: { increment: changed ? 1 : 0 },
      ...(changed ? { publishedAt: observedAt } : {}),
      catalogCheckedAt: observedAt,
      catalogHash: contentHash([...rows].sort((a, b) => a.providerPlayerId.localeCompare(b.providerPlayerId)))
    } });
    return { changed, unchanged, fingerprint: contentHash(rows) };
  }, { timeout: 30000 });
}
