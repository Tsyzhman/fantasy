/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
import type { PrismaClient } from "@prisma/client";
import { normalizeName } from "@/lib/text";

// Each identity was cross-checked against the national association or league
// and the FotMob player page. These are existing club-season roster entries.
const reviewedPlayers = [
  // https://www.uefa.com/uefaeuropaleague/match/2050158/lineups/
  // https://www.fotmob.com/en-GB/players/1789699/harold-william
  { leagueId: 73n, teamId: 8678n, playerId: 1789699n, name: "Harold William", statId: "harold_william", birthDate: "2007-05-31" },
  // https://datencenter.dfb.de/datencenter/personen/noah-codjo-evora/spieler
  { leagueId: 54n, teamId: 9823n, playerId: 1845066n, name: "Noah Codjo-Evora", statId: "noah_codjo_evora", birthDate: "2007-08-16" },
  // https://www.ligaportugal.pt/backoffice/assets/Estoril_Praia_Vitoria_SC_Jornada_13_6d4c8e7a08.pdf
  { leagueId: 61n, teamId: 7844n, playerId: 1876835n, name: "Tomas Rodrigues", statId: "tomas_ferreira_rodrigues", birthDate: "2008-09-19" },
  // https://www.laliga.com/en-ES/player/alejandro-santiago
  { leagueId: 87n, teamId: 8558n, playerId: 1813700n, name: "Alejandro Santiago", statId: "alejandro_santiago_vargas", birthDate: "2007-05-26" }
] as const;

export async function loadReviewedSportsRuMatchPlayers(
  db: Pick<PrismaClient, "teamPlayerSeason">,
  scope: { leagueId: bigint; season: string }
) {
  const identities = scope.season === "2026/2027" ? reviewedPlayers.filter(player => player.leagueId === scope.leagueId) : [];
  if (!identities.length) return [];
  const members = await db.teamPlayerSeason.findMany({
    where: { leagueId: scope.leagueId, season: scope.season, OR: identities.map(({ teamId, playerId }) => ({ teamId, playerId })) },
    select: { playerId: true, teamId: true, position: true, player: { select: { name: true, birthDate: true } } }
  });
  return identities.flatMap(identity => {
    const member = members.find(row => row.playerId === identity.playerId && row.teamId === identity.teamId);
    if (!member || normalizeName(member.player.name) !== normalizeName(identity.name)
        || (member.player.birthDate && member.player.birthDate.toISOString().slice(0, 10) !== identity.birthDate)) return [];
    return [{ ...identity, position: member.position }];
  });
}
