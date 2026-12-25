/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#ffo-current-round
 * @spec spec://modules/machete/INFRA-004-sorareinside-starters#freshness */
import type { PrismaClient } from "@prisma/client";

type Check = {
  source: string;
  leagueId: bigint;
  season?: string;
  status: "PUBLISHED" | "CURRENT" | "NO_OPEN_ROUND" | "NOT_PUBLISHED" | "PARTIAL" | "FAILED";
  lastGoodAt?: Date | null;
  reason?: "SOURCE_UNAVAILABLE" | "INCOMPLETE" | "PARSER" | "FETCH_OR_APPLY";
  checkedAt?: Date;
};

// Keep exactly one row per source, league and season. No URLs, response content,
// individual IDs or exception text. A diagnostic failure cannot change publication.
export async function recordFootballSourceCheck(db: PrismaClient, check: Check) {
  try {
    const season = check.season ?? (await db.leagueSeason.findFirst({
      where: { leagueId: check.leagueId, isCurrent: true }, orderBy: { updatedAt: "desc" }, select: { season: true }
    }))?.season;
    if (!season) return;
    const at = (check.checkedAt ?? new Date()).toISOString();
    const cursor = JSON.stringify({ status: check.status, reason: check.reason ?? null });
    await db.$executeRaw`
      INSERT INTO ingestion_checkpoints AS stored (source,job_type,league_id,season,cursor,last_processed_date,updated_at)
      VALUES (${check.source}, 'FOOTBALL_SOURCE_CHECK', ${check.leagueId}, ${season}, ${cursor}::jsonb,
        ${check.lastGoodAt?.toISOString() ?? null}::timestamp, ${at}::timestamp)
      ON CONFLICT (source, job_type, league_id, season) DO UPDATE SET
        cursor = CASE WHEN excluded.updated_at >= stored.updated_at THEN excluded.cursor ELSE stored.cursor END,
        updated_at = greatest(stored.updated_at, excluded.updated_at),
        last_processed_date = greatest(stored.last_processed_date, excluded.last_processed_date)`;
  } catch {
    console.warn("Football source diagnostics unavailable", { source: check.source, league: String(check.leagueId) });
  }
}
