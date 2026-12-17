/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
import type { MatchPlayerDetail, Prisma } from "@prisma/client";
import { createFotMobClient } from "@/core_data/fotmob_client";
import { type KnownFixture } from "@/core_data/fixture-recovery";
import { verifiedHistoricDetail } from "@/core_data/player-detail";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";

type HistoryInput = KnownFixture & { playerStats: { playerId: bigint; teamId: bigint | null }[] };
const logger = createLogger("football-stats");
const client = createFotMobClient();
const failures = new Map<bigint, number>();
let active: { id: bigint; request: Promise<MatchPlayerDetail | null> } | undefined;

async function recover(match: HistoryInput) {
  const page = await client.getKnownMatchPage!(String(match.id));
  const detail = verifiedHistoricDetail(match, match.playerStats, page);
  if (!detail) return null;
  return prisma.$transaction(tx => storeHistoricDetail(tx, match, detail));
}

/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
export async function storeHistoricDetail(tx: Prisma.TransactionClient, match: Pick<KnownFixture, "id" | "updatedAt">,
  detail: NonNullable<ReturnType<typeof verifiedHistoricDetail>>) {
  // Prisma binds Date as timestamptz, while updated_at stores UTC without
  // a zone. Compare the exact revision after the network request.
  if (detail.matchId !== match.id || !detail.finished) return null;
  const locked = await tx.$queryRaw<{ id: bigint }[]>`
    SELECT id FROM matches WHERE id = ${match.id} AND updated_at = (${match.updatedAt} AT TIME ZONE 'UTC')
      AND finished AND NOT cancelled FOR SHARE`;
  if (!locked.length) return null;
  // Never replace a final that ingestion published while the request ran.
  await tx.matchPlayerDetail.updateMany({
    where: { matchId: match.id, finished: false }, data: { ...detail, fetchedAt: new Date() }
  });
  await tx.matchPlayerDetail.createMany({ data: [detail], skipDuplicates: true });
  return tx.matchPlayerDetail.findUnique({ where: { matchId: match.id } });
}

// Only the individual match endpoint may repair a previously retired final.
// Bound network concurrency across requests and coalesce concurrent reads.
export async function restoreDetail(match: HistoryInput): Promise<MatchPlayerDetail | null> {
  if (!client.getKnownMatchPage || !match.finished || !match.playerStats.length || match.rawPayload ||
      (process.env.MACHETE_FOTMOB_SKIP_FIXTURE_IDS ?? "").split(/[\s,;]+/).includes(String(match.id))) return null;
  if (active) return active.id === match.id ? active.request : null;
  if ((failures.get(match.id) ?? 0) > Date.now()) return null;

  const request = recover(match).catch(() => {
    logger.warn("Historical football detail unavailable.", { matchId: String(match.id) });
    return null;
  }).then(detail => {
    if (!detail) {
      if (failures.size >= 256) failures.delete(failures.keys().next().value!);
      failures.set(match.id, Date.now() + 60_000);
    } else failures.delete(match.id);
    return detail;
  }).finally(() => { active = undefined; });
  active = { id: match.id, request };
  return request;
}
