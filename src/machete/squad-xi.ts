/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import type { FantasyPlannerPlayer } from "./squad_logic";
import type { SorareStartChance } from "./sorareinside-start-chances";

export type ClubXi = {
  roster: Record<string, boolean>;
  complete: boolean;
  kickoff: string | null;
  chances: Record<string, SorareStartChance>;
};
export type SquadXi = { revision: string; teams: Record<string, ClubXi> };

// Alt has always been unavailable outside the nearest XI. Store the original
// slot on the view so an in-page change can restore it without another model run.
export function applySquadXi(players: FantasyPlannerPlayer[], update: SquadXi, now = Date.now()) {
  return players.map(player => {
    if (player.isProviderPlaceholder || !player.teamId || player.priceSource !== "SPORTS_RU") return player;
    const team = update.teams[player.teamId];
    const flag = team?.roster[player.playerId];
    const old = player.xiMask;
    const view = { ...player, isStarter: flag, sorareStartChance: team?.chances[player.playerId] ?? null };
    if (old) {
      view.alternativePredictedFp = old.predicted;
      view.alternativeRoundPoints = view.alternativeRoundPoints?.map((value, index) => index === old.round ? old.points : value);
      if (old.adjusted !== undefined) view.alternativeOpponentAdjustedRoundPoints =
        view.alternativeOpponentAdjustedRoundPoints?.map((value, index) => index === old.round ? old.adjusted ?? null : value);
      delete view.xiMask;
    }
    const round = player.nextFixtureRoundIndex ?? -1;
    const fixture = Date.parse(player.nextFixtureKickoff ?? "");
    if (flag === false && team.complete && round >= 0 && fixture > now &&
        (!team.kickoff || Date.parse(team.kickoff) === fixture) &&
        view.alternativeRoundPoints && round < view.alternativeRoundPoints.length) {
      const adjusted = view.alternativeOpponentAdjustedRoundPoints?.[round];
      view.xiMask = { round, points: view.alternativeRoundPoints[round], predicted: view.alternativePredictedFp, adjusted };
      if (round === 0) view.alternativePredictedFp = null;
      view.alternativeRoundPoints = view.alternativeRoundPoints.map((value, index) => index === round ? null : value);
      if (adjusted !== undefined) view.alternativeOpponentAdjustedRoundPoints =
        view.alternativeOpponentAdjustedRoundPoints?.map((value, index) => index === round ? null : value);
    }
    return view;
  });
}
