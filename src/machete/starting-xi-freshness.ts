/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#freshness */
import type { Prisma, PrismaClient } from "@prisma/client";

type Scope = { leagueId: bigint; season: string };
type TeamRefresh = { teamId: bigint; teamName: string; startingXiRefreshedAt: Date | null };

// Called under the team's XI lock when the publication itself stays intact.
export async function recordVerifiedXi(tx: Prisma.TransactionClient, scope: Scope & { teamId: bigint }, at: Date) {
  await tx.$executeRaw`
    UPDATE league_season_teams
    SET metadata = jsonb_set(
      CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END,
      '{startingXiVerifiedAt}', to_jsonb(${at.toISOString()}::text)
    )
    WHERE league_id = ${scope.leagueId} AND season = ${scope.season} AND team_id = ${scope.teamId}
  `;
}

export function latestXiReceipt(applied: string | null, verified: string | null): Date | null {
  let latest: Date | null = null;
  for (const value of [applied, verified]) {
    if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) continue;
    const date = new Date(value);
    if (Number.isFinite(date.getTime()) && (!latest || date > latest)) latest = date;
  }
  return latest;
}

// Only fetch the two successful timestamps. Never use a roster update or a manual flag as a receipt.
export async function loadStartingXiRefreshes(db: Pick<PrismaClient, "$queryRaw">, scope: Scope): Promise<TeamRefresh[]> {
  const rows = await db.$queryRaw<{ teamId: bigint; teamName: string; applied: string | null; verified: string | null }[]>`
    SELECT club.team_id AS "teamId", team.name AS "teamName",
           club.metadata #>> '{probableLineup,appliedAt}' AS applied,
           club.metadata ->> 'startingXiVerifiedAt' AS verified
    FROM league_season_teams club JOIN teams team ON team.id = club.team_id
    WHERE club.league_id = ${scope.leagueId} AND club.season = ${scope.season} AND club.active
    ORDER BY club.team_id
  `;
  return rows.map(({ teamId, teamName, applied, verified }) => ({
    teamId, teamName, startingXiRefreshedAt: latestXiReceipt(applied, verified)
  }));
}

export function latestStartingXiRefresh(teams: Pick<TeamRefresh, "startingXiRefreshedAt">[]) {
  return teams.reduce<Date | null>((latest, { startingXiRefreshedAt: at }) =>
    at && (!latest || at > latest) ? at : latest, null);
}

export function startingXiFreshnessFromTeams(teams: TeamRefresh[]) {
  let oldest: TeamRefresh | undefined;
  let newest: TeamRefresh | undefined;
  for (const team of teams) {
    const at = team.startingXiRefreshedAt;
    if (!oldest || (oldest.startingXiRefreshedAt && (!at || at < oldest.startingXiRefreshedAt))) oldest = team;
    if (at && (!newest?.startingXiRefreshedAt || at > newest.startingXiRefreshedAt)) newest = team;
  }
  const label = (team?: TeamRefresh) => team
    ? { teamName: team.teamName, at: team.startingXiRefreshedAt?.toISOString() ?? null }
    : null;
  return { startingXiOldest: label(oldest), startingXiNewest: label(newest) };
}
