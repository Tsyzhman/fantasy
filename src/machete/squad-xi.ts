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

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes */
export function matchesSquadXi(team: ClubXi | undefined, kickoff: number, now: number): team is ClubXi {
  return !!team?.complete && Number.isFinite(kickoff) && kickoff > now &&
    (!team.kickoff || Date.parse(team.kickoff) === kickoff);
}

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
    // A round may contain a completed game or a double. Pick the next
    // unplayed fixture, preserving other rounds after the current XI expires.
    // @spec spec://modules/machete/FEAT-001-global-ranking-strategy#starter-event-minutes
    // A live change can precede the next atomic team publication. Always
    // recompute from the unpromoted value, including on repeated poll cycles.
    if (player.minutesBeforeStart !== undefined) {
      view.expectedMinutes = player.minutesBeforeStart;
      delete view.minutesBeforeStart;
    }
    if (flag === undefined || !team?.complete) return view;
    let round = -1;
    let fixture = Infinity;
    player.fixtureKickoffsByRound?.forEach((dates, index) => {
      for (const date of dates) {
        const time = Date.parse(date);
        if (time > now && time < fixture) { round = index; fixture = time; }
      }
    });
    if (!matchesSquadXi(team, fixture, now)) return view;
    if (flag) {
      const floor = view.positionGroup === "GK" ? 90 : 60;
      if ((view.expectedMinutes ?? 0) < floor) {
        view.minutesBeforeStart = view.expectedMinutes ?? null;
        view.expectedMinutes = floor;
      }
      return view;
    }
    if (round >= 0 && view.alternativeRoundPoints && round < view.alternativeRoundPoints.length) {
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
