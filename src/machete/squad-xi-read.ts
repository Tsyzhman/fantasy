/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#starting-chances */
import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { ExpiringPromiseCache } from "@/lib/expiring-promise-cache";
import { readSorareStartChances } from "./sorareinside-start-chances";
import { hasUpcomingLineup } from "./sorareinside-protection";
import type { SquadXi } from "./squad-xi";

const cache = new ExpiringPromiseCache<string, SquadXi>({
  name: "lineup",
  maxEntries: 16, maxBytes: 4 * 1024 * 1024,
  estimateBytes: value => Buffer.byteLength(JSON.stringify(value)) * 3
});

// Both flags and probabilities come from the same statement snapshot.
export function loadSquadXi(db: PrismaClient, scope: { leagueId: bigint; season: string }) {
  return cache.getOrCreate(String(scope.leagueId) + ":" + scope.season, 10_000, () => readSquadXi(db, scope));
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes */
export async function readSquadXi(db: Pick<PrismaClient, "$queryRaw">, scope: { leagueId: bigint; season: string }) {
  const rows = await db.$queryRaw<{
    teamId: bigint; roster: Record<string, boolean>; lineup: { sourceKickoff?: string; source?: string } | null;
  }[]>`
    SELECT club.team_id AS "teamId", (club.metadata -> 'probableLineup') - 'players' AS lineup,
      (SELECT jsonb_object_agg(member.player_id::text, member.is_starter)
       FROM team_player_seasons member
       WHERE (member.league_id, member.season, member.team_id) = (club.league_id, club.season, club.team_id)
         AND member.active) AS roster
    FROM league_season_teams club
    WHERE club.active AND club.league_id = ${scope.leagueId} AND club.season = ${scope.season}
    ORDER BY club.team_id`;
  const teams: SquadXi["teams"] = {};
  const now = new Date();
  for (const { teamId, roster, lineup } of rows) {
    if (!roster) continue;
    const kickoff = lineup?.sourceKickoff ?? null;
    const chances: SquadXi["teams"][string]["chances"] = {};
    for (const [id, chance] of readSorareStartChances(lineup, now)) {
      if (typeof roster[id] === "boolean") chances[id] = { ...chance, clubStarter: roster[id] };
    }
    teams[String(teamId)] = {
      roster, kickoff, chances,
      complete: Object.values(roster).filter(Boolean).length === 11 &&
        (lineup?.source ? hasUpcomingLineup({ probableLineup: lineup }, now) : !kickoff || Date.parse(kickoff) > +now)
    };
  }
  const revision = createHash("sha256").update(JSON.stringify(teams)).digest("hex").slice(0, 24);
  return { revision, teams };
}
