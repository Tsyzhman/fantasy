/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
import { currentRotationRisk } from "./rotation-risk";
import type { FantasyFixtureCalendar } from "./squad-fixture-calendar";
import type { FantasyPlannerPlayer, TransferPlanSuggestion } from "./squad_logic";

export type FantasyTransferRound = {
  offset: number;
  kickoffsByTeam: ReadonlyMap<string, readonly number[]> | null;
};

export function fantasyTransferRound(
  calendar: FantasyFixtureCalendar | null,
  roundId: string | undefined,
  offset: number
): FantasyTransferRound {
  const round = calendar?.rounds.find((entry) => entry.id === roundId);
  if (!round) return { offset, kickoffsByTeam: null };
  const kickoffsByTeam = new Map<string, number[]>();
  for (const fixture of round.fixtures) {
    if (fixture.finished || !fixture.kickoffAt) continue;
    const kickoff = Date.parse(fixture.kickoffAt);
    if (!Number.isFinite(kickoff)) continue;
    for (const teamId of [fixture.homeTeamId, fixture.awayTeamId]) {
      if (!teamId) continue;
      const kickoffs = kickoffsByTeam.get(teamId) ?? [];
      kickoffs.push(kickoff);
      kickoffsByTeam.set(teamId, kickoffs);
    }
  }
  return { offset, kickoffsByTeam };
}

export type FantasyTransferStart =
  | { source: "SORAREINSIDE"; percent: number }
  | { source: "HISTORY"; starts: number; observedLineups: number }
  | { source: "CLUB_HISTORY"; startsLastTen: number };

export function fantasyTransferStart(
  player: FantasyPlannerPlayer,
  round: FantasyTransferRound | undefined,
  now: number
): FantasyTransferStart | null {
  if (player.isProviderPlaceholder || !player.teamId || player.roundFixtureCounts?.[0] === 0) return null;
  const risk = player.rotationRisk;
  const calendar = round?.kickoffsByTeam;
  const nearestKickoff = Date.parse(risk?.kickoffAt ?? "");
  const kickoffs = calendar?.get(player.teamId)?.filter((kickoff) => kickoff > now);
  if (calendar ? !kickoffs?.length : !(player.roundFixtureCounts?.[0] || player.fixtures[0])) return null;
  if (!calendar && (round?.offset ?? 0) === 0 && Number.isFinite(nearestKickoff) && nearestKickoff <= now) return null;

  let projectedBenchKickoff: number | undefined;
  const chance = player.sorareStartChance;
  if (chance) {
    const kickoff = Date.parse(chance.kickoff);
    const matchesRound = kickoffs
      ? kickoffs.includes(kickoff)
      : (round?.offset ?? 0) === 0 && kickoff === nearestKickoff;
    if (matchesRound && kickoff > now && validFantasyOwnership(chance.percent)) {
      // In a double round, a known bench projection only excludes the player
      // when this is their sole remaining fixture.
      if (chance.percent >= 70) return { source: "SORAREINSIDE", percent: chance.percent };
      if ((kickoffs?.length ?? player.roundFixtureCounts?.[0] ?? 1) < 2) return null;
      projectedBenchKickoff = kickoff;
    }
  }

  const currentRisk = currentRotationRisk(risk, now);
  if (currentRisk === null || currentRisk > 0.40 || risk?.restDays == null
      || (player.expectedMinutes != null && player.expectedMinutes < 50)) return null;

  if (risk.restDays > 28) {
    const history = player.clubStartHistory;
    const lastMatchAt = Date.parse(history?.lastMatchAt ?? "");
    const daysBetweenMatches = (nearestKickoff - lastMatchAt) / 86_400_000;
    const isNextMatch = nearestKickoff > now && nearestKickoff !== projectedBenchKickoff
      && (kickoffs ? kickoffs.includes(nearestKickoff) : (round?.offset ?? 0) === 0);
    if (history && player.priceSource === "SPORTS_RU" && isNextMatch && lastMatchAt < now
        && daysBetweenMatches >= 56 && daysBetweenMatches <= 100
        && Number.isInteger(history.startsLastTen) && history.startsLastTen >= 8 && history.startsLastTen <= 10
        && (player.expectedMinutes ?? 0) >= 50) {
      return { source: "CLUB_HISTORY", startsLastTen: history.startsLastTen };
    }
    return null;
  }
  const recent = risk.windows.find((entry) => entry.window === 5);
  return recent && recent.starts >= 4 ? { source: "HISTORY", starts: recent.starts, observedLineups: recent.starts + recent.bench } : null;
}

export function fantasyProjectedStarterIds(pool: readonly FantasyPlannerPlayer[], round: FantasyTransferRound | undefined, now: number) {
  return new Set(pool.filter((player) => fantasyTransferStart(player, round, now) !== null).map((player) => player.playerId));
}

export function validFantasyOwnership(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function fixtureSignal(difficulty: number | null | undefined) {
  return typeof difficulty === "number" && Number.isFinite(difficulty) && difficulty >= 1 && difficulty <= 5
    ? (3 - difficulty) / 2
    : 0;
}

const sportsRuTransferWeights = { ownership: 0.02, historicalOwnership: 0, matchup: 0.20 };
const defaultTransferWeights = { ownership: 0.03, historicalOwnership: 0.02, matchup: 0.08 };

export function fantasyTransferRankingFactors(player: FantasyPlannerPlayer, horizon: number) {
  const weights = player.priceSource === "SPORTS_RU" ? sportsRuTransferWeights : defaultTransferWeights;
  const current = player.ownershipPercent;
  const historical = player.historicalOwnershipPercent;
  const confidence = Number.isFinite(player.forecastConfidence)
    ? Math.max(0, Math.min(1, player.forecastConfidence!)) : 0.5;
  const ownership = validFantasyOwnership(current) ? 1 + weights.ownership * Math.max(0, 1 - current / 22) * confidence : 1;
  const historicalOwnership = validFantasyOwnership(historical) ? 1 + weights.historicalOwnership * Math.min(1, historical / 25) : 1;
  const first = fixtureSignal(player.fixtureDifficulties[0]);
  const later = player.fixtureDifficulties.slice(1, horizon);
  const laterRounds = Math.max(0, horizon - 1);
  const signal = laterRounds > 0
    ? 0.75 * first + 0.25 * later.reduce<number>((sum, difficulty) => sum + fixtureSignal(difficulty), 0) / laterRounds
    : first;
  return { ownership, historicalOwnership, matchup: 1 + weights.matchup * signal };
}

export function fantasyTransferRankingMultiplier(player: FantasyPlannerPlayer, horizon: number) {
  const factors = fantasyTransferRankingFactors(player, horizon);
  return factors.ownership * factors.historicalOwnership * factors.matchup;
}

export function transferPlanIncomingKey(plan: TransferPlanSuggestion) {
  return plan.moves.map((move) => move.inPlayerId).sort().join("|");
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
export function selectTransferPlanAlternatives(ranked: TransferPlanSuggestion[], maximumPlans: number): TransferPlanSuggestion[] {
  const primary = ranked[0];
  if (!primary || maximumPlans < 1) return [];
  if (maximumPlans === 1) return [primary];

  const arrivals = transferPlanIncomingKey(primary);
  const departures = primary.moves.map((move) => move.outPlayerId).sort().join("|");
  const comparable = ranked.slice(1).filter((plan) => plan.transferCount === primary.transferCount
    && (plan.projectedStartingSlotsGained ?? 0) === (primary.projectedStartingSlotsGained ?? 0));
  const differentArrivals = comparable.filter((plan) => transferPlanIncomingKey(plan) !== arrivals);
  const moreBank = differentArrivals.find((plan) => plan.bankAfter > primary.bankAfter);
  const result = [primary];
  const seen = new Set([arrivals + ":" + departures]);
  for (const plan of [...(moreBank ? [moreBank] : []), ...differentArrivals, ...comparable]) {
    const incoming = transferPlanIncomingKey(plan);
    if (incoming === arrivals && plan.bankAfter === primary.bankAfter
      && plan.round1Delta === primary.round1Delta && plan.horizonDelta === primary.horizonDelta) continue;
    const key = incoming + ":" + plan.moves.map((move) => move.outPlayerId).sort().join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(plan);
    if (result.length >= maximumPlans) break;
  }
  return result;
}
