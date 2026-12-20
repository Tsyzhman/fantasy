/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
import type { Prisma } from "@prisma/client";

export function hasUpcomingSorareLineup(metadata: unknown, now = new Date()): boolean {
  if (!metadata || typeof metadata!=="object" || !("probableLineup" in metadata)) return false;
  const value=metadata.probableLineup;
  return Boolean(value && typeof value==="object" && "source" in value && value.source==="SORAREINSIDE" && "sourceKickoff" in value && typeof value.sourceKickoff==="string" && Date.parse(value.sourceKickoff)>now.getTime());
}

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
export function hasUpcomingLineup(metadata: unknown, now = new Date()): boolean {
  if (hasUpcomingSorareLineup(metadata, now)) return true;
  if (!metadata || typeof metadata !== "object" || !("probableLineup" in metadata)) return false;
  const row = metadata.probableLineup;
  return !!row && typeof row === "object" && "source" in row &&
    ["FANTASY_FOOTBALL_SCOUT", "FANTASY_COACH_LIGUE_1", "GAZZETTA", "LIGAINSIDER"].includes(String(row.source)) &&
    "verifiedMatchId" in row && typeof row.verifiedMatchId === "string" && /^[1-9]\d{0,17}$/.test(row.verifiedMatchId) &&
    "sourceKickoff" in row && typeof row.sourceKickoff === "string" && Date.parse(row.sourceKickoff) > +now;
}

export async function activeForecast(
  db: Pick<Prisma.TransactionClient, "coreMatch">, metadata: unknown,
  scope: { leagueId: bigint; season: string; teamId: bigint }, now: Date
) {
  if (hasUpcomingSorareLineup(metadata, now)) return true;
  if (!hasUpcomingLineup(metadata, now)) return false;
  const { probableLineup: line } = metadata as { probableLineup: { verifiedMatchId: string; sourceKickoff: string } };
  const fixture = await db.coreMatch.findFirst({
    where: nextFixtureWhere(scope, now), orderBy: [{ matchDate: "asc" }, { id: "asc" }],
    select: { id: true, matchDate: true }
  });
  return String(fixture?.id) === line.verifiedMatchId && fixture?.matchDate?.toISOString() === line.sourceKickoff;
}

export function nextFixtureWhere(scope: { leagueId: bigint; season: string; teamId: bigint }, now: Date): Prisma.CoreMatchWhereInput {
  return {
    leagueId: scope.leagueId, season: scope.season, matchDate: { gt: now },
    started: false, finished: false, cancelled: false,
    OR: [{ homeTeamId: scope.teamId }, { awayTeamId: scope.teamId }],
    AND: [{ OR: [{ status: null }, { status: { not: "POSTPONED" } }] }]
  };
}
