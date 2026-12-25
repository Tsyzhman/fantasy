/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import { clamp } from "./squad-team-strength";
import { type PrismaClient } from "@prisma/client";
import { FPL_PROVIDER } from "@/lib/providers/fpl";
import { fpl202627Rules } from "@/lib/providers/fpl-rules";
import { type FplForecastAdjustments } from "@/lib/providers/fpl-scoring";
import { type FantasyPositionGroup } from "./squad_logic";
import { averageKnown } from "./squad-formulas";

export function buildFplRecentOfficialPoints(
  rows: ReadonlyArray<{ playerId: bigint | null; gameweek: number; points: number; status: string }>,
  limit = 5
) {
  const pointsByPlayerId = new Map<string, number[]>();
  for (const row of rows) {
    if (row.status !== "OFFICIAL" || !row.playerId || !Number.isFinite(row.points)) continue;
    const key = String(row.playerId);
    const points = pointsByPlayerId.get(key) ?? [];
    if (points.length < limit) points.push(row.points);
    pointsByPlayerId.set(key, points);
  }
  return pointsByPlayerId;
}

export async function loadLatestFplOfficialScoreRevision(prisma: PrismaClient, contestId: string) {
  const latest = await prisma.fantasyProviderPlayerMatchScore.aggregate({
    where: { contestId, provider: FPL_PROVIDER, status: "OFFICIAL" },
    _max: { fetchedAt: true }
  });
  return latest._max.fetchedAt?.toISOString() ?? "no-fpl-official-scores";
}

type FplOfficialForecastHistoryRow = {
  playerId: bigint | null;
  gameweek: number;
  points: number;
  breakdown?: unknown;
  status: string;
};

type FplOfficialAppearanceSample = {
  bonus: number;
  /** Raw contribution count, retained only for legacy aggregate rows. */
  defensiveContribution: number | null;
  /** Official awarded points from a per-fixture explanation row. */
  defensiveContributionPoints: number | null;
};

/**
 * Builds leakage-safe forecast adjustments from finalized official FPL rows.
 * Per-fixture explanation values take precedence, so double gameweeks remain
 * separate samples; older aggregate-only rows retain a conservative fallback.
 * Bonus is a match-level rank award, so it is learned from the official bonus
 * outcome rather than reconstructed from incomplete third-party BPS inputs.
 * For current per-fixture rows, both bonus and defensive-contribution points
 * come from the official awarded-points explanation. A missing scoring
 * identifier means zero awarded points for that fixture, not missing data.
 * Legacy aggregate rows convert the official raw contribution count using
 * the position-specific 10-CBIT/12-CBIRT threshold. Generic ball recoveries
 * are deliberately ignored in both paths.
 */
export function buildFplOfficialForecastAdjustments(
  rows: ReadonlyArray<FplOfficialForecastHistoryRow>,
  positionsByPlayerId: ReadonlyMap<string, Exclude<FantasyPositionGroup, "UNK">>,
  limit = 5
) {
  const historyLimit = Math.max(1, Math.floor(limit));
  const historyByPlayerId = new Map<string, FplOfficialAppearanceSample[]>();
  for (const row of rows) {
    if (row.status !== "OFFICIAL" || !row.playerId) continue;
    const breakdown = numericRecord(row.breakdown);
    if (!breakdown) continue;
    const key = String(row.playerId);
    const history = historyByPlayerId.get(key) ?? [];
    for (const sample of fplOfficialAppearanceSamples(breakdown)) {
      if (history.length >= historyLimit) break;
      history.push(sample);
    }
    historyByPlayerId.set(key, history);
  }

  const adjustmentsByPlayerId = new Map<string, FplForecastAdjustments>();
  for (const [playerId, history] of historyByPlayerId) {
    const position = positionsByPlayerId.get(playerId);
    const defensiveRule = position === "DEF" || position === "MID" || position === "FWD"
      ? fpl202627Rules.scoring.defensiveContributions[position]
      : null;
    const defensiveRows = defensiveRule
      ? history.filter((row) => row.defensiveContributionPoints !== null || row.defensiveContribution !== null)
      : [];
    adjustmentsByPlayerId.set(playerId, {
      expectedBonusPerAppearance: averageKnown(history.map((row) => row.bonus)),
      expectedDefensiveContributionPointsPerAppearance: defensiveRule ? averageKnown(defensiveRows.map((row) =>
        row.defensiveContributionPoints
          ?? ((row.defensiveContribution ?? 0) >= defensiveRule.threshold ? defensiveRule.points : 0)
      )) : null,
      bonusCoverage: history.length / historyLimit,
      defensiveContributionCoverage: defensiveRule ? defensiveRows.length / historyLimit : position === "GK" ? 1 : 0
    });
  }
  return adjustmentsByPlayerId;
}

function fplOfficialAppearanceSamples(breakdown: Record<string, unknown>): FplOfficialAppearanceSample[] {
  const fixtureBreakdowns = Array.isArray(breakdown.fixture_breakdowns)
    ? breakdown.fixture_breakdowns.flatMap((value) => {
        const fixture = numericRecord(value);
        const stats = numericRecord(fixture?.stats);
        if (!stats) return [];
        const minutes = fplFixtureStatValue(stats.minutes);
        if (minutes === null || minutes <= 0) return [];
        return [{
          bonus: clamp(fplFixtureStatPoints(stats.bonus) ?? 0, 0, fpl202627Rules.scoring.bonus.max),
          defensiveContribution: null,
          defensiveContributionPoints: clamp(
            fplFixtureStatPoints(stats.defensive_contribution) ?? 0,
            0,
            fpl202627Rules.scoring.defensiveContributions.DEF.points
          )
        }];
      })
    : [];
  if (fixtureBreakdowns.length > 0) return fixtureBreakdowns;

  const minutes = finiteNumber(breakdown.minutes);
  const bonus = finiteNumber(breakdown.bonus);
  if (minutes === null || minutes <= 0 || bonus === null) return [];
  return [{
    bonus: clamp(bonus, 0, fpl202627Rules.scoring.bonus.max),
    defensiveContribution: finiteNumber(breakdown.defensive_contribution),
    defensiveContributionPoints: null
  }];
}

function fplFixtureStatValue(value: unknown) {
  const stat = numericRecord(value);
  return finiteNumber(stat?.value);
}

function fplFixtureStatPoints(value: unknown) {
  const stat = numericRecord(value);
  return finiteNumber(stat?.points);
}

function numericRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function numericHistoricalStats(metrics: Record<string, unknown> | undefined) {
  if (!metrics) return {};
  return Object.fromEntries(Object.entries(metrics).flatMap(([key, value]) =>
    typeof value === "number" && Number.isFinite(value) ? [[key, value]] : []
  ));
}
