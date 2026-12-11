/** @spec spec://modules/machete/INFRA-004-sorareinside-starters#mapping */
import { normalizeLineupIdentity } from "./probable-lineup-parsers";
import { probableLineupTeamScore } from "./probable-lineup-sync";
import type { SourcePlayer, SourceTeam } from "../providers/sorareinside/client";
import { SORARE_TEAM_ALIASES } from "../providers/sorareinside/team-aliases";
import { REVIEWED_SORARE_BIRTH_DATE_CONFLICTS, REVIEWED_SORARE_PLAYER_IDS } from "../providers/sorareinside/reviewed-player-ids";

export type IdentityPlayer = { id: bigint; name: string; birthDate: Date | null; aliases?: readonly string[] };
export type IdentityTeam = { id: bigint; name: string; country: string | null };
const COUNTRIES: Record<string,string> = { ENG:"gb-eng", SCO:"gb-sct", FRA:"fr", GER:"de", ESP:"es", ITA:"it", POR:"pt", NED:"nl", RUS:"ru", TUR:"tr", BEL:"be", AUT:"at", GRE:"gr", DEN:"dk", SUI:"ch", NOR:"no", CRO:"hr", CZE:"cz", CYP:"cy", ISR:"il", SRB:"rs", UKR:"ua", POL:"pl", SWE:"se" };

/** Applicability only: a positive result never authorizes an identity mapping.
 * @spec spec://modules/machete/INFRA-004-sorareinside-starters#source
 */
export function isSourceTeamInScope(source: Partial<SourceTeam>, teams: IdentityTeam[], savedId?: bigint): boolean {
  if (source.national) return false;
  if (savedId !== undefined) return teams.some(team => team.id === savedId);
  if (!source.name) return false;
  if (source.country) return resolveSourceTeam({ id: source.id ?? "", slug: source.slug ?? "", national: false,
    name: source.name, country: source.country }, teams) !== null;
  // Preserve potentially relevant sparse/malformed identities for strict parsing.
  // This name-only check cannot hydrate country or persist a provider binding.
  return teams.some(team => probableLineupTeamScore(source.name!, team.name) >= 0.98)
    || Object.entries(SORARE_TEAM_ALIASES).some(([key, target]) => key.slice(key.indexOf("|") + 1) === source.name
      && teams.some(team => team.name === target));
}

export function resolveSourceTeam(source: SourceTeam, teams: IdentityTeam[], savedId?: bigint): IdentityTeam | null {
  if (savedId !== undefined) return teams.find(t=>t.id===savedId) ?? null;
  const alias=SORARE_TEAM_ALIASES[`${source.country}|${source.name}`];
  if(alias) {const matches=teams.filter(t=>t.name===alias);return matches.length===1?matches[0]:null;}
  const candidates = teams.filter(t => {
    const country = t.country === "WAL" ? "gb-wls" : t.country ? COUNTRIES[t.country.toUpperCase()] ?? t.country.toLowerCase() : null;
    return country === source.country && probableLineupTeamScore(source.name,t.name)>=0.98;
  });
  return candidates.length===1 ? candidates[0] : null;
}

export function resolveSourcePlayer(source: SourcePlayer, roster: IdentityPlayer[], savedId?: bigint, teamId?: bigint): { player: IdentityPlayer | null; reason: string } {
  const reviewed=REVIEWED_SORARE_PLAYER_IDS[source.id];
  const conflict = REVIEWED_SORARE_BIRTH_DATE_CONFLICTS[source.id];
  const reviewedId = reviewed && (reviewed.teamId === undefined || reviewed.teamId === teamId) ? reviewed.playerId : undefined;
  const knownId=savedId??reviewedId;
  if (knownId !== undefined) {
    if(savedId===undefined && source.birthDate!==reviewed.birthDate) return {player:null,reason:"REVIEWED_ID_BIRTH_DATE_CONFLICT"};
    const player=roster.find(p=>p.id===knownId);
    if (!player) return { player:null, reason:"ID_NOT_IN_ACTIVE_ROSTER" };
    const canonicalBirthDate = player.birthDate?.toISOString().slice(0, 10);
    if (source.birthDate && canonicalBirthDate && source.birthDate !== canonicalBirthDate) {
      if (conflict && conflict.playerId === savedId && conflict.teamId === teamId &&
          conflict.sourceBirthDate === source.birthDate && conflict.canonicalBirthDate === canonicalBirthDate) {
        return { player, reason: "MANUAL_VERIFIED_ID" };
      }
      return { player: null, reason: "BIRTH_DATE_CONFLICT" };
    }
    return {player,reason:savedId===undefined?"REVIEWED_UUID":"PROVIDER_ID"};
  }
  if (conflict?.allowFirstBinding && conflict.teamId === teamId && conflict.sourceBirthDate === source.birthDate) {
    const { player } = resolveSourcePlayerByName({ ...source, birthDate: null }, roster);
    if (player?.id === conflict.playerId && player.birthDate?.toISOString().slice(0, 10) === conflict.canonicalBirthDate) {
      return { player, reason: "MANUAL_VERIFIED_ID" };
    }
  }
  return resolveSourcePlayerByName(source,roster);
}

export function resolveSourcePlayerByName(source: Pick<SourcePlayer,"name"|"slug"|"birthDate">, roster: IdentityPlayer[]): { player: IdentityPlayer | null; reason: string } {
  const names = [source.name,source.slug.replace(/-\d{4}-\d{2}-\d{2}$/,"").replaceAll("-"," ")].map(normalizeLineupIdentity);
  const playerNames=(p:IdentityPlayer)=>[p.name,...(p.aliases??[])].map(normalizeLineupIdentity);
  const candidates=roster.filter(p=>playerNames(p).some(name=>names.includes(name)));
  const compatible=candidates.filter(p=>!source.birthDate || !p.birthDate || source.birthDate===p.birthDate.toISOString().slice(0,10));
  if (compatible.length===1) return {player:compatible[0],reason:"EXACT_NAME_IN_TEAM"};
  if(candidates.length>0) return {player:null,reason:compatible.length===0?"BIRTH_DATE_CONFLICT":"AMBIGUOUS"};
  // Birthday alone is insufficient: two different players can share a birthday.
  // Require a meaningful common name token as independent corroboration.
  const ignored=new Set(["de","del","dos","da","van","der","den","di","the","junior"]);
  const tokens=new Set(names.flatMap(n=>n.split(" ")).filter(n=>n.length>=3&&!ignored.has(n)));
  const birthdayCandidates=roster.filter(p=>source.birthDate && p.birthDate?.toISOString().slice(0,10)===source.birthDate);
  const corroborated=birthdayCandidates.filter(p=>playerNames(p).some(name=>name.split(" ").some(t=>tokens.has(t))));
  if(corroborated.length===1) return {player:corroborated[0],reason:"BIRTH_DATE_AND_NAME_IN_TEAM"};
  if(corroborated.length>1) return {player:null,reason:"AMBIGUOUS"};
  return {player:null,reason:candidates.length>0 && compatible.length===0 ? "BIRTH_DATE_CONFLICT" : compatible.length>1 ? "AMBIGUOUS" : "UNMAPPED"};
}

export { hasUpcomingSorareLineup } from "./sorareinside-protection";
