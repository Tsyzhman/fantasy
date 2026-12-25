/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#projection-precision */
import { type PlannerFixture, numericOrNull, poissonOver15Probability, clamp } from "./squad-team-strength";
import {
  type ComponentProjectionIndex, buildFormulaProjectionIndex, comparePlannerFixtures,
  fixturePlayerProjectionKey
} from "./squad-projection";
import { calculateAlternativeScore, calculateFantasyScore, type ActiveScoringModel } from "@/lib/scoring";
import { calculateCustomFormulaScore, calculateCustomFormulaScoreWithBreakdown } from "@/lib/scoring/formula";
import { friendAlternativeFormulaDefaults } from "@/lib/scoring/formula-display";
import { type UserScoringFormulaPreference } from "@/lib/scoring/user-preferences";
import {
  expectedProjectionFormulaConfig, friendAltProjectionFormulaConfig, parseProjectionFormulaConfig,
  type ProjectionFormulaConfig
} from "./projection-formula-config";
import { withPlayerAttackEvents, type PlayerFixtureProjection, type PlayerFantasyPointComponents } from "./deterministic_fantasy_projection";
import { type OpponentAttackAdjustment } from "./historical-opponent-strength";
import type { FantasyBacktestSample } from "./fantasy_backtest";
import { predictCalibratedFantasyPoints, type FantasyProjectionCalibrationModel } from "./fantasy_projection_calibration";
import { calibratedSquadFixturePoints, type SquadPointCalibration } from "./squad-point-calibration";
import { type SharedMachetePlayerRow } from "./shared_read_model";
import { normalizeFantasyPosition, roundFantasyValue, roundForecastPoints, type FantasyPositionGroup } from "./squad_logic";

export type FantasyFixtureProjection = Pick<PlannerFixture, "side" | "attackMultiplier" | "defenseMultiplier">;

export type FantasyProjectionEngine = "COMPONENT_XFP_V1" | "LEGACY_RIDGE19_V1";

export function friendAlternativeScoringModel(
  baseModel: ActiveScoringModel,
  preference: UserScoringFormulaPreference | null | undefined
): ActiveScoringModel {
  const personalEnabled = Boolean(
    preference?.alternativeFormulaEnabled &&
    [
      preference.alternativeFormulaGk,
      preference.alternativeFormulaDef,
      preference.alternativeFormulaMid,
      preference.alternativeFormulaFwd
    ].some((formula) => formula?.trim())
  );
  const formula = (personal: string | null | undefined, fallback: string) =>
    personalEnabled ? personal?.trim() || fallback : fallback;

  return {
    ...baseModel,
    alternativeFormulaGk: formula(preference?.alternativeFormulaGk, friendAlternativeFormulaDefaults.alternativeFormulaGk),
    alternativeFormulaDef: formula(preference?.alternativeFormulaDef, friendAlternativeFormulaDefaults.alternativeFormulaDef),
    alternativeFormulaMid: formula(preference?.alternativeFormulaMid, friendAlternativeFormulaDefaults.alternativeFormulaMid),
    alternativeFormulaFwd: formula(preference?.alternativeFormulaFwd, friendAlternativeFormulaDefaults.alternativeFormulaFwd),
    alternativeFormulaEnabled: true
  };
}

export function resolvedExpectedProjectionConfig(model: ActiveScoringModel) {
  const parsed = parseProjectionFormulaConfig(model.projectionFormulaConfig, expectedProjectionFormulaConfig).config;
  if (model.projectionFormulaConfig || !model.customFormulaEnabled) return parsed;

  return {
    ...parsed,
    scoreByPosition: {
      GK: model.customFormulaGk?.trim() || model.customFormula?.trim() || parsed.scoreByPosition.GK,
      DEF: model.customFormulaDef?.trim() || model.customFormula?.trim() || parsed.scoreByPosition.DEF,
      MID: model.customFormulaMid?.trim() || model.customFormula?.trim() || parsed.scoreByPosition.MID,
      FWD: model.customFormulaFwd?.trim() || model.customFormula?.trim() || parsed.scoreByPosition.FWD
    }
  };
}

export function resolvedAlternativeProjectionConfig(preference: UserScoringFormulaPreference | null | undefined) {
  const parsed = parseProjectionFormulaConfig(
    preference?.alternativeProjectionFormulaConfig,
    friendAltProjectionFormulaConfig
  ).config;
  if (preference?.alternativeProjectionFormulaConfig || !preference?.alternativeFormulaEnabled) return parsed;

  return {
    ...parsed,
    scoreByPosition: {
      GK: preference.alternativeFormulaGk?.trim() || parsed.scoreByPosition.GK,
      DEF: preference.alternativeFormulaDef?.trim() || parsed.scoreByPosition.DEF,
      MID: preference.alternativeFormulaMid?.trim() || parsed.scoreByPosition.MID,
      FWD: preference.alternativeFormulaFwd?.trim() || parsed.scoreByPosition.FWD
    }
  };
}

export function configuredFantasyProjectionEngine(envValue = process.env.FANTASY_PROJECTION_ENGINE): FantasyProjectionEngine {
  return envValue?.trim().toLowerCase() === "legacy" ? "LEGACY_RIDGE19_V1" : "COMPONENT_XFP_V1";
}

export function emptyComponentProjectionIndex(): ComponentProjectionIndex {
  return {
    byFixturePlayer: new Map(),
    formulaMetricsByFixturePlayer: new Map(),
    errorsByFixtureTeam: new Map()
  };
}

export function nearestPlannerFixture(fixtures: PlannerFixture[]) {
  return fixtures.reduce<PlannerFixture | null>(
    (nearest, fixture) => !nearest || comparePlannerFixtures(fixture, nearest) < 0 ? fixture : nearest,
    null
  );
}

export function fixtureFormulaMetrics(
  rawMetrics: Record<string, unknown> | undefined,
  fixture: PlannerFixture | null,
  now = new Date()
): Record<string, unknown> {
  return assignFixtureFormulaMetrics({ ...(rawMetrics ?? {}) }, fixture, now);
}

function assignFixtureFormulaMetrics(
  metrics: Record<string, unknown>,
  fixture: PlannerFixture | null,
  now = new Date()
) {
  const oddsAgeHours = fixture?.oddsFetchedAt
    ? Math.max(0, (now.getTime() - fixture.oddsFetchedAt.getTime()) / (60 * 60 * 1_000))
    : 0;
  const oddsAvailable = fixture?.teamOver15Probability !== null && fixture?.teamOver15Probability !== undefined &&
    fixture.cleanSheetProbability !== null && fixture.cleanSheetProbability !== undefined;

  return Object.assign(metrics, {
    fixture_team_over_1_5_probability: fixture?.teamOver15Probability ?? 0,
    fixture_clean_sheet_probability: fixture?.cleanSheetProbability ?? 0,
    fixture_bookmaker_odds_available: oddsAvailable ? 1 : 0,
    fixture_bookmaker_odds_age_hours: oddsAvailable ? oddsAgeHours : 0,
    fixture_projected_xg: fixture?.projectedXg ?? 0,
    fixture_projected_xga: fixture?.projectedXga ?? 0,
    next_projected_xg: fixture?.projectedXg ?? 0,
    next_projected_xga: fixture?.projectedXga ?? 0,
    next_fixture_count: fixture ? 1 : 0,
    next_is_home: fixture?.side === "H" ? 1 : 0,
    next_is_away: fixture?.side === "A" ? 1 : 0
  });
}

type CachedComponentFormulaMetrics = {
  projection: PlayerFixtureProjection;
  fixture: PlannerFixture | null;
  metrics: Record<string, unknown>;
};

type CachedComponentFormulaMetricsWithoutExtra = {
  byFixture: WeakMap<PlannerFixture, Record<string, unknown>>;
  withoutFixture?: Record<string, unknown>;
};

const componentFormulaMetricsByExtraMetrics = new WeakMap<Record<string, unknown>, CachedComponentFormulaMetrics>();
const componentFormulaMetricsWithoutExtra = new WeakMap<PlayerFixtureProjection, CachedComponentFormulaMetricsWithoutExtra>();
const materializedComponentFormulaMetrics = new WeakSet<Record<string, unknown>>();

export function componentProjectionFormulaMetrics(
  projection: PlayerFixtureProjection,
  fixture: PlannerFixture | null,
  extraMetrics?: Record<string, unknown>
): Record<string, unknown> {
  if (extraMetrics && materializedComponentFormulaMetrics.has(extraMetrics)) return extraMetrics;
  if (extraMetrics) {
    const cached = componentFormulaMetricsByExtraMetrics.get(extraMetrics);
    if (cached?.projection === projection && cached.fixture === fixture) return cached.metrics;
  } else {
    const cached = componentFormulaMetricsWithoutExtra.get(projection);
    const metrics = fixture ? cached?.byFixture.get(fixture) : cached?.withoutFixture;
    if (metrics) return metrics;
  }

  const metrics = materializeComponentProjectionFormulaMetrics(
    projection,
    fixture,
    extraMetrics ? Object.create(extraMetrics) as Record<string, unknown> : {}
  );

  if (extraMetrics) {
    componentFormulaMetricsByExtraMetrics.set(extraMetrics, { projection, fixture, metrics });
  } else {
    const cached: CachedComponentFormulaMetricsWithoutExtra = componentFormulaMetricsWithoutExtra.get(projection) ?? {
      byFixture: new WeakMap<PlannerFixture, Record<string, unknown>>()
    };
    if (fixture) cached.byFixture.set(fixture, metrics);
    else cached.withoutFixture = metrics;
    componentFormulaMetricsWithoutExtra.set(projection, cached);
  }
  return metrics;
}

function materializeComponentProjectionFormulaMetrics(
  projection: PlayerFixtureProjection,
  fixture: PlannerFixture | null,
  metrics: Record<string, unknown>
) {
  const { components, expectedEvents, probabilities } = projection;
  Object.assign(metrics, {
    matches_played: 1,
    minutes_played: projection.expectedMinutes,
    appearance_probability: probabilities.appearance,
    sixty_minute_probability: probabilities.sixtyMinutes,
    full_match_probability: probabilities.fullMatch,
    xg: expectedEvents.goals,
    xa: expectedEvents.assists,
    recoveries: expectedEvents.recoveries,
    saves: expectedEvents.saves,
    goals_conceded: expectedEvents.goalsConceded,
    clean_sheets: expectedEvents.cleanSheets,
    yellow_cards: expectedEvents.yellowCards,
    red_cards: expectedEvents.redCards,
    expected_goals: expectedEvents.goals,
    expected_assists: expectedEvents.assists,
    expected_recoveries: expectedEvents.recoveries,
    expected_saves: expectedEvents.saves,
    expected_goals_conceded: expectedEvents.goalsConceded,
    expected_clean_sheets: expectedEvents.cleanSheets,
    expected_yellow_cards: expectedEvents.yellowCards,
    expected_red_cards: expectedEvents.redCards,
    appearance_fp: components.appearance,
    "60_minutes_fp": components.sixtyMinutes,
    full_match_fp: components.fullMatch,
    goal_fp: components.goals,
    assist_fp: components.assists,
    clean_sheet_fp: components.cleanSheet,
    save_fp: components.saves,
    recovery_fp: components.recoveries,
    goals_conceded_fp: components.goalsConceded,
    yellow_card_fp: components.yellowCards,
    red_card_fp: components.redCards
  });
  assignFixtureFormulaMetrics(metrics, fixture);
  materializedComponentFormulaMetrics.add(metrics);
  return metrics;
}

export function aggregatePlayerFantasyPointComponents(
  components: readonly PlayerFantasyPointComponents[]
): PlayerFantasyPointComponents | null {
  if (components.length === 0) return null;
  const keys = [
    "appearance",
    "sixtyMinutes",
    "fullMatch",
    "goals",
    "assists",
    "cleanSheet",
    "saves",
    "recoveries",
    "goalsConceded",
    "yellowCards",
    "redCards",
    "total"
  ] as const satisfies readonly (keyof PlayerFantasyPointComponents)[];
  return Object.fromEntries(keys.map((key) => [
    key,
    roundFantasyValue(components.reduce((total, component) => total + component[key], 0))
  ])) as PlayerFantasyPointComponents;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#projection-precision */
/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#research-forecasts */
export function projectionFormulaFantasyPoints(
  projection: PlayerFixtureProjection,
  fixture: PlannerFixture | null,
  config: ProjectionFormulaConfig,
  extraMetrics?: Record<string, unknown>,
  calibration?: SquadPointCalibration
) {
  const points = calculateCustomFormulaScore(
    config.scoreByPosition[projection.position],
    componentProjectionFormulaMetrics(projection, fixture, extraMetrics)
  );
  return calibratedSquadFixturePoints(points, fixture?.side === "H", calibration);
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#historical-opponent-forecast */
export function opponentAdjustedRoundForecast(
  fixtures: readonly PlannerFixture[],
  playerId: string,
  index: ComponentProjectionIndex,
  config: ProjectionFormulaConfig,
  adjustment: OpponentAttackAdjustment,
  calibration?: SquadPointCalibration
) {
  let points = 0;
  for (const fixture of fixtures) {
    const key = fixturePlayerProjectionKey(fixture.id, playerId);
    const projection = index.byFixturePlayer.get(key);
    const metrics = index.formulaMetricsByFixturePlayer.get(key);
    const teamGoals = numericOrNull(metrics?.expected_goals);
    const assistsPerGoal = numericOrNull(metrics?.assists_per_goal);
    if (!projection || teamGoals === null || assistsPerGoal === null) return null;
    const adjusted = withPlayerAttackEvents(
      projection,
      Math.min(teamGoals, projection.expectedEvents.goals * adjustment.goalFactor),
      Math.min(teamGoals * assistsPerGoal, projection.expectedEvents.assists * adjustment.assistFactor)
    );
    points += projectionFormulaFantasyPoints(adjusted, fixture, config, metrics, calibration);
  }
  return roundForecastPoints(points);
}

function projectionFormulaWithBreakdown(
  projection: PlayerFixtureProjection,
  fixture: PlannerFixture | null,
  config: ProjectionFormulaConfig,
  extraMetrics?: Record<string, unknown>,
  calibration?: SquadPointCalibration
) {
  const formula = config.scoreByPosition[projection.position];
  const breakdown = calculateCustomFormulaScoreWithBreakdown(
    formula,
    componentProjectionFormulaMetrics(projection, fixture, extraMetrics)
  );
  const total = calibratedSquadFixturePoints(breakdown.value, fixture?.side === "H", calibration);
  if (calibration) {
    const delta = total - breakdown.value;
    const term = "{Sports.ru points adjustment}";
    return {
      formula: `${formula} + ${term}`,
      total,
      terms: [...breakdown.terms, {
        expression: term, resolvedExpression: `Sports.ru Δ (${total.toFixed(4)} − ${breakdown.value.toFixed(4)})`,
        sign: 1 as const, value: delta
      }]
    };
  }
  return {
    formula,
    total: breakdown.value,
    terms: breakdown.terms
  };
}

export function projectionRoundFormulaWithBreakdown(
  fixtures: PlannerFixture[],
  playerId: string,
  index: ReturnType<typeof buildFormulaProjectionIndex>,
  config: ProjectionFormulaConfig,
  calibration?: SquadPointCalibration
) {
  if (fixtures.length === 0) return null;
  const fixtureBreakdowns = fixtures.map((fixture) => {
    const key = fixturePlayerProjectionKey(fixture.id, playerId);
    const projection = index.byFixturePlayer.get(key);
    if (!projection) return null;
    const breakdown = projectionFormulaWithBreakdown(
      projection,
      fixture,
      config,
      index.formulaMetricsByFixturePlayer.get(key),
      calibration
    );
    return { fixture, breakdown };
  });
  if (!fixtureBreakdowns.every((item): item is NonNullable<typeof item> => item !== null)) return null;

  const hasMultipleFixtures = fixtureBreakdowns.length > 1;
  return {
    formula: fixtureBreakdowns[0].breakdown.formula,
    total: roundForecastPoints(fixtureBreakdowns.reduce((total, item) => total + item.breakdown.total, 0)),
    terms: fixtureBreakdowns.flatMap(({ fixture, breakdown }) => breakdown.terms.map((term) => ({
      ...term,
      fixtureLabel: hasMultipleFixtures ? `${fixture.side} ${fixture.opponentName}` : undefined
    })))
  };
}

export function componentProjectionFantasyPoints(
  projection: PlayerFixtureProjection,
  fixture: PlannerFixture | null,
  scoringModel: ActiveScoringModel
) {
  const positionFormula =
    projection.position === "GK"
      ? scoringModel.customFormulaGk
      : projection.position === "DEF"
        ? scoringModel.customFormulaDef
        : projection.position === "MID"
          ? scoringModel.customFormulaMid
          : scoringModel.customFormulaFwd;
  const formula = positionFormula?.trim() || scoringModel.customFormula?.trim();

  if (!scoringModel.customFormulaEnabled || !formula) return projection.components.total;
  return calculateFantasyScore(componentProjectionFormulaMetrics(projection, fixture), projection.position, scoringModel);
}

export function friendAlternativeProjectionFantasyPoints(
  projection: PlayerFixtureProjection,
  fixture: PlannerFixture | null,
  scoringModel: ActiveScoringModel
) {
  return calculateAlternativeScore(
    componentProjectionFormulaMetrics(projection, fixture),
    projection.position,
    scoringModel
  );
}

export function bookmakerFixtureMultiplier(
  fixture: Pick<PlannerFixture, "projectedXg" | "projectedXga" | "teamOver15Probability" | "cleanSheetProbability"> | null,
  positionGroup: FantasyPositionGroup
) {
  if (!fixture) return 1;
  const attackSignal = relativeProbabilitySignal(
    fixture.teamOver15Probability,
    poissonOver15Probability(fixture.projectedXg)
  );
  const defenseSignal = relativeProbabilitySignal(
    fixture.cleanSheetProbability,
    poissonCleanSheetProbability(fixture.projectedXga)
  );
  const weights = bookmakerSignalWeights(positionGroup);
  return clamp(1 + (attackSignal - 1) * weights.attack + (defenseSignal - 1) * weights.defense, 0.85, 1.15);
}

export function calibratedPlayerFixturePoints(
  row: SharedMachetePlayerRow & { teamId: string; playerId: string },
  fixture: PlannerFixture | null,
  calibration: FantasyProjectionCalibrationModel | null,
  scoringModel?: ActiveScoringModel
) {
  const rawFixtureScore = scoringModel
    ? calculateFantasyScore(fixtureFormulaMetrics(row.rawMetrics, fixture), row.position, scoringModel)
    : row.fantasyScore;
  if (typeof rawFixtureScore !== "number" || !Number.isFinite(rawFixtureScore)) return null;
  const position = normalizeFantasyPosition(row.position);
  const fixtureScore = rawFixtureScore * (
    scoringModel && expectedFormulaUsesBookmaker(scoringModel, position)
      ? 1
      : bookmakerFixtureMultiplier(fixture, position)
  );
  if (!calibration) return fixtureScore;

  if (position === "UNK") return fixtureScore;
  const recentPoints = row.recentFp.filter(Number.isFinite);
  const baselinePoints = recentPoints.length > 0 ? average(recentPoints) : fixtureScore;
  const expectedMinutes = row.expectedMinutes ?? 0;
  const startRate = row.startProbability ?? 0;
  const minutesDeviation = row.minutesDeviation ?? 0;
  const sample: FantasyBacktestSample = {
    matchId: fixture?.id ?? `upcoming:${row.teamId}:${row.playerId}`,
    playerId: row.playerId,
    teamId: row.teamId,
    opponentTeamId: fixture?.opponentTeamId ?? null,
    isHome: fixture ? fixture.side === "H" : null,
    homeTeamId: fixture?.side === "A" ? fixture.opponentTeamId : row.teamId,
    awayTeamId: fixture?.side === "H" ? fixture.opponentTeamId : row.teamId,
    homeScore: null,
    awayScore: null,
    homeXg: null,
    awayXg: null,
    matchDate: fixture?.kickoffAt?.toISOString() ?? new Date().toISOString(),
    position,
    playingTimeGroup:
      startRate >= 0.8 && expectedMinutes >= 60
        ? "STABLE_STARTER"
        : (startRate >= 0.2 && startRate < 0.8) || minutesDeviation >= 25
          ? "UNCERTAIN_MINUTES"
          : "OTHER",
    historyMatchIds: recentPoints.map((_, index) => `history:${index}`),
    historyFeatures: {
      expectedMinutes,
      startRate,
      minutesDeviation,
      averageRating: row.averageRating ?? 0,
      recentPointsDeviation: standardDeviation(recentPoints, baselinePoints),
      recentPointsTrend: recentTrend(recentPoints)
    },
    predictedPoints: fixtureScore,
    baselinePoints,
    seasonBaselinePoints: baselinePoints,
    actualPoints: 0
  };

  return predictCalibratedFantasyPoints(calibration, sample);
}

export function buildFantasyForecastExplanation(input: {
  matchesPlayed: number;
  expectedMinutes: number | null;
  forecastConfidence: number | null;
  recentFp: number[];
  fixtureDifficulties: Array<number | null>;
  isStarter: boolean | null;
}) {
  const factors: string[] = [];
  const risks: string[] = [];

  if (input.isStarter === true) factors.push("Active-roster starter flag");
  if (input.matchesPlayed >= 5) factors.push("Five-match historical sample");
  if ((input.expectedMinutes ?? 0) >= 70) factors.push(`Expected minutes ${Math.round(input.expectedMinutes ?? 0)}`);
  if (recentTrend(input.recentFp) > 0.5) factors.push("Recent fantasy-points trend is positive");
  if (input.fixtureDifficulties.some((difficulty) => difficulty !== null && difficulty <= 2)) factors.push("Favourable upcoming fixture");

  if (input.matchesPlayed === 0) risks.push("No prior match statistics");
  if (input.expectedMinutes !== null && input.expectedMinutes < 60) risks.push(`Expected minutes only ${Math.round(input.expectedMinutes)}`);
  if (input.forecastConfidence === null || input.forecastConfidence < 0.6) risks.push("Low forecast confidence");
  if (input.fixtureDifficulties.length === 0 || input.fixtureDifficulties.every((difficulty) => difficulty === null)) risks.push("Upcoming fixture strength is unavailable");
  if (input.fixtureDifficulties.some((difficulty) => difficulty !== null && difficulty >= 4)) risks.push("Difficult upcoming fixture");

  if (factors.length === 0) factors.push("Historical per-match event rates");
  return { factors, risks };
}

function recentTrend(values: number[]) {
  if (values.length < 3) return 0;
  const recent = values.slice(-2);
  const earlier = values.slice(0, -2);
  return average(recent) - average(earlier);
}

function average(values: number[]) {
  return values.length > 0 ? values.reduce((total, value) => total + value, 0) / values.length : 0;
}

function standardDeviation(values: number[], mean: number) {
  return values.length > 0 ? Math.sqrt(average(values.map((value) => (value - mean) ** 2))) : 0;
}

export function fixtureMultiplier(fixture: FantasyFixtureProjection, positionGroup: FantasyPositionGroup) {
  const attack = fixture.attackMultiplier ?? 1;
  const defense = fixture.defenseMultiplier ?? 1;
  const weights = fixtureSignalWeights(positionGroup);
  const positionBlend = 1 + (attack - 1) * weights.attack + (defense - 1) * weights.defense;

  return clamp(positionBlend, 0.68, 1.35);
}

export function sum(values: Array<number | null | undefined>): number {
  let total = 0;
  for (const value of values) {
    total += value ?? 0;
  }
  return total;
}

export function averageKnown(values: Array<number | null | undefined>) {
  const known = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (known.length === 0) return null;
  return sum(known) / known.length;
}

function expectedFormulaUsesBookmaker(model: ActiveScoringModel, position: FantasyPositionGroup) {
  if (!model.customFormulaEnabled) return false;
  const positionFormula = position === "GK"
    ? model.customFormulaGk
    : position === "DEF"
      ? model.customFormulaDef
      : position === "MID"
        ? model.customFormulaMid
        : position === "FWD"
          ? model.customFormulaFwd
          : null;
  const formula = positionFormula?.trim() || model.customFormula?.trim() || "";
  const normalized = formula.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  return normalized.includes("fixture_team_over_1_5_probability") || normalized.includes("fixture_clean_sheet_probability");
}

function poissonCleanSheetProbability(projectedXga: number | null) {
  if (projectedXga === null || !Number.isFinite(projectedXga) || projectedXga < 0) return null;
  return Math.exp(-projectedXga);
}

function relativeProbabilitySignal(actual: number | null | undefined, baseline: number | null) {
  if (actual === null || actual === undefined || !Number.isFinite(actual) || baseline === null || baseline <= 0) return 1;
  return clamp(actual / baseline, 0.8, 1.2);
}

function bookmakerSignalWeights(position: FantasyPositionGroup) {
  if (position === "GK" || position === "DEF") return { attack: 0.1, defense: 0.55 };
  if (position === "MID") return { attack: 0.45, defense: 0.15 };
  if (position === "FWD") return { attack: 0.6, defense: 0.05 };
  return { attack: 0.25, defense: 0.25 };
}

export function fixtureSignalWeights(position: FantasyPositionGroup) {
  if (position === "GK" || position === "DEF") return { attack: 0.12, defense: 0.42 };
  if (position === "MID") return { attack: 0.32, defense: 0.12 };
  if (position === "FWD") return { attack: 0.48, defense: 0 };
  return { attack: 0.24, defense: 0.12 };
}
