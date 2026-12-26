import { createHash } from "node:crypto";
import type { SquadXi } from "./squad-xi";

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes */
export function projectionXiState(xi: SquadXi) {
  // Percent-only changes do not affect playing time. A new fixture with
  // the same eleven does. Last-played XIs cannot trigger an uplift.
  const teams = Object.entries(xi.teams).sort(([a], [b]) => a.localeCompare(b));
  const teamRevisions = Object.fromEntries(teams.map(([teamId, team]) => [
    teamId,
    hash(JSON.stringify([
      team.complete ? team.kickoff ?? "manual" : null,
      Object.keys(team.roster).sort().map(id => team.complete && team.roster[id] ? "+" + id : id)
    ]))
  ]));
  return { revision: hash(JSON.stringify(teamRevisions)), teamRevisions, xi };
}

export type FantasyStartingXiState = {
  revision: string;
  teamRevisions: Record<string, string>;
};

export function buildFantasyStartingXiState(
  rows: readonly { teamId: bigint; playerId: bigint; isStarter: boolean }[]
): FantasyStartingXiState {
  const teams = new Map<string, string[]>();
  for (const row of rows) {
    const teamId = String(row.teamId);
    const member = `${row.playerId}:${Number(row.isStarter)}`;
    const roster = teams.get(teamId);
    if (roster) roster.push(member);
    else teams.set(teamId, [member]);
  }
  const teamRevisions = Object.fromEntries([...teams]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([teamId, roster]) => [teamId, hash([...new Set(roster)].sort().join("|"))]));
  return { revision: hash(JSON.stringify(teamRevisions)), teamRevisions };
}

export function changedFantasyStartingXiTeams(
  previous: Record<string, string>,
  current: Record<string, string>
) {
  return [...new Set([...Object.keys(previous), ...Object.keys(current)])]
    .filter((teamId) => previous[teamId] !== current[teamId])
    .sort()
    .map(BigInt);
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
