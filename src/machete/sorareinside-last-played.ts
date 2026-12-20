/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
import type { PrismaClient } from "@prisma/client";
import { enqueueCurrentXiTeamsSnapshotRefresh } from "./fantasy-player-pool-refresh-queue";
import { applyProbableLineupTeamPlan, type ProbableLineupTeamPlan } from "./probable-lineup-sync";
import { activeForecast } from "./sorareinside-protection";
import { normalizeFantasyPosition } from "./squad_logic";

const XI_SIZE = 11;
const SOURCE = "FOTMOB_LAST_PLAYED";

export function loadLastPlayedClubMatch(db: Pick<PrismaClient, "coreMatch">, teamId: bigint, asOf: Date,
  scope?: { leagueId: bigint; season: string }) {
  return db.coreMatch.findFirst({
    where: {
      ...(scope && { leagueId: scope.leagueId, season: scope.season }),
      finished: true,
      cancelled: false,
      matchDate: { lt: asOf },
      OR: [{ homeTeamId: teamId }, { awayTeamId: teamId }]
    },
    orderBy: [{ matchDate: "desc" }, { id: "desc" }],
    select: {
      id: true,
      leagueId: true,
      season: true,
      matchDate: true,
      homeTeamId: true,
      playerStats: {
        where: { teamId, started: true },
        orderBy: { playerId: "asc" },
        take: XI_SIZE + 1,
        select: { playerId: true, position: true, shirtNumber: true, player: { select: { name: true } } }
      }
    }
  });
}

type LastPlayedClubMatch = Awaited<ReturnType<typeof loadLastPlayedClubMatch>>;

export type LastPlayedXiReport = {
  status: "APPLIED" | "UNCHANGED" | "READY" | "UPCOMING_PREDICTION" | "NEWER_COMPLETED_MATCH" |
    "NO_COMPLETED_MATCH" | "INCOMPLETE_XI" | "ROSTER_MISMATCH" | "APPLY_ERROR";
  matchId?: string;
  kickoff?: string;
  problem?: string;
  basis?: "CLUB" | "COMPETITION";
  rejectedMatchId?: string;
  rejectedReason?: "INCOMPLETE_XI" | "ROSTER_MISMATCH";
};

type LastPlayedInput = {
  leagueId: bigint;
  leagueName: string;
  season: string;
  teamId: bigint;
  teamName: string;
  metadata: unknown;
  roster: ReadonlyArray<{ player: { id: bigint }; active: boolean; isStarter: boolean; position: string | null }>;
  match: LastPlayedClubMatch;
  checkedAt: Date;
  apply: boolean;
};

function eligibleStarters(match: NonNullable<LastPlayedClubMatch>, roster: LastPlayedInput["roster"]) {
  const goalkeepers = match.playerStats.filter((player) => normalizeFantasyPosition(player.position) === "GK");
  if (match.playerStats.length !== XI_SIZE ||
      new Set(match.playerStats.map((player) => player.playerId)).size !== XI_SIZE || goalkeepers.length !== 1) {
    return "INCOMPLETE_XI" as const;
  }
  const [keeper] = goalkeepers;
  const starters = [keeper, ...match.playerStats.filter((player) => player !== keeper)];
  const targetPlayerIds = starters.map((player) => player.playerId);
  const active = new Map(roster.filter((row) => row.active).map((row) => [row.player.id, row]));
  if (targetPlayerIds.some((id) => !active.has(id)) ||
      normalizeFantasyPosition(active.get(keeper.playerId)?.position) !== "GK" ||
      targetPlayerIds.slice(1).some((id) => normalizeFantasyPosition(active.get(id)?.position) === "GK")) {
    return "ROSTER_MISMATCH" as const;
  }
  return starters;
}

function sameMatch(a: LastPlayedClubMatch, b: NonNullable<LastPlayedClubMatch>) {
  return a?.id === b.id && a.matchDate?.getTime() === b.matchDate?.getTime() &&
    a.leagueId === b.leagueId && a.season === b.season && a.homeTeamId === b.homeTeamId &&
    a.playerStats.length === b.playerStats.length && a.playerStats.every((row, i) =>
      row.playerId === b.playerStats[i].playerId && row.position === b.playerStats[i].position);
}

/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#apply */
export async function refreshLastPlayedClubXi(db: PrismaClient, input: LastPlayedInput): Promise<LastPlayedXiReport> {
  const { match: club, leagueId, season, teamId, teamName, checkedAt } = input;
  if (await activeForecast(db, input.metadata, input, checkedAt)) return { status: "UPCOMING_PREDICTION" };
  if (!club?.matchDate) return { status: "NO_COMPLETED_MATCH" };
  // Select at most one alternative, never search backwards for a convenient XI.
  const primary = eligibleStarters(club, input.roster);
  const scoped = typeof primary === "string" && (club.leagueId !== leagueId || club.season !== season)
    ? await loadLastPlayedClubMatch(db, teamId, checkedAt, { leagueId, season }) : null;
  const match = scoped?.matchDate ? scoped : club;
  const provenance = {
    matchId: String(match.id), kickoff: match.matchDate!.toISOString(),
    basis: scoped ? "COMPETITION" as const : "CLUB" as const,
    ...(scoped && typeof primary === "string" ? { rejectedMatchId: String(club.id), rejectedReason: primary } : {})
  };
  const starters = scoped ? eligibleStarters(match, input.roster) : primary;
  if (typeof starters === "string") return { ...provenance, status: starters };
  const targetPlayerIds = starters.map(p => p.playerId);
  const currentStarterIds = input.roster.filter((row) => row.isStarter).map((row) => row.player.id);
  const current = new Set(currentStarterIds);
  const startersToSet = targetPlayerIds.filter((id) => !current.has(id)).length;
  const target = new Set(targetPlayerIds);
  const startersToClear = currentStarterIds.filter((id) => !target.has(id)).length;
  const status = startersToSet || startersToClear ? "READY" : "UNCHANGED";
  if (!input.apply) return { ...provenance, status };

  const sourceUrl = `https://www.fotmob.com/match/${match.id}`;
  const plan: ProbableLineupTeamPlan = {
    source: SOURCE, sourceUrl, leagueId, leagueName: input.leagueName, season, fetchedAt: checkedAt,
    sourceLineup: {
      source: SOURCE, sourceUrl, sourceTeamCode: String(teamId), sourceFixtureId: provenance.matchId,
      sourceKickoff: provenance.kickoff, teamName, opponentName: null,
      venue: match.homeTeamId === teamId ? "HOME" : "AWAY", formation: null, sourceUpdatedText: null,
      players: starters.map((row) => ({
        name: row.player.name, fullName: null, providerCode: String(row.playerId), shirtNumber: row.shirtNumber
      }))
    },
    teamId, databaseTeamName: teamName, teamMatchedBy: "PROVIDER_CODE", teamConfidence: 1, status,
    playerResolutions: [], currentStarterIds, targetPlayerIds, startersToSet, startersToClear, problems: [],
    lastPlayedMatch: { id: match.id, date: match.matchDate!, ...(scoped && { rejectedMatchId: club.id }) }
  };
  const appliedAt = new Date();
  try {
    const outcome = await applyProbableLineupTeamPlan(db, plan, appliedAt,
      (change, tx) => enqueueCurrentXiTeamsSnapshotRefresh(tx, change),
      async (tx) => {
        const latest = await loadLastPlayedClubMatch(tx, teamId, appliedAt);
        if (!sameMatch(latest, club) || (scoped &&
            !sameMatch(await loadLastPlayedClubMatch(tx, teamId, appliedAt, { leagueId, season }), match))) {
          throw new Error("SorareInside: last played lineup changed during validation");
        }
        if (scoped && primary === "ROSTER_MISMATCH") {
          const current = await tx.teamPlayerSeason.findMany({
            where: { leagueId, season, teamId, playerId: { in: club.playerStats.map(p => p.playerId) } },
            select: { playerId: true, active: true, position: true, isStarter: true }
          });
          if (typeof eligibleStarters(club, current.map(r => ({ ...r, player: { id: r.playerId } }))) !== "string")
            throw new Error("SorareInside: club roster changed during validation");
        }
        const conflictingClub = await tx.teamPlayerSeason.findFirst({
          where: { leagueId, season, teamId: { not: teamId }, active: true, playerId: { in: targetPlayerIds } },
          select: { playerId: true }
        });
        if (conflictingClub) throw new Error("SorareInside: last played XI includes a player active for another club");
      });
    return { ...provenance, status: outcome.skippedReason ?? outcome.status };
  } catch (error) {
    const problem = error instanceof Error && error.message.startsWith("SorareInside: ")
      ? error.message
      : "Last played XI failed roster validation or publication";
    return { ...provenance, status: "APPLY_ERROR", problem };
  }
}
