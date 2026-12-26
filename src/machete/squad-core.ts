/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
import { fantasyPositionRank } from "@/lib/players/fantasy-position-order";
import { currentRotationRisk, type RotationRisk } from "./rotation-risk";
import type { GlobalStrategyRequestContext } from "./global-strategy";
import type { SquadResearchRounds } from "./squad-research-columns";
import type { OpponentAttackAdjustment } from "./historical-opponent-strength";
import {
  fantasyTransferRankingMultiplier,
  fantasyTransferRankingFactors,
  fantasyProjectedStarterIds,
  validFantasyOwnership,
  selectTransferPlanAlternatives,
  transferPlanIncomingKey,
  type FantasyTransferRound
} from "./squad-transfer-ranking";

export type FantasyPositionGroup = "GK" | "DEF" | "MID" | "FWD" | "UNK";

const fantasyProviderPlaceholderPrefix = "provider-placeholder:";

export type FantasyProviderPlaceholder = {
  playerId: string;
  provider: string;
  providerPlayerId: string;
  name: string;
  teamId: string | null;
  teamName: string;
  position: string;
  price: number;
};

export const transferSuggestionForecastSources = ["FO", "ALT", "FFO"] as const;
export type TransferSuggestionForecastSource = typeof transferSuggestionForecastSources[number];

export type FantasySquadRules = {
  budgetLimit: number;
  squadSize: number;
  starterSize: number;
  benchSize: number;
  maxPlayersPerTeam: number;
  transferLimitPerRound?: number | null;
  /** Explicit allowances aligned with the planner's current ordered rounds. */
  transferLimitsByRound?: number[];
  maxBankedTransfers?: number | null;
  paidTransferPointCost?: number | null;
  positionLimits: Record<Exclude<FantasyPositionGroup, "UNK">, number>;
  starterPositionLimits: Record<Exclude<FantasyPositionGroup, "UNK">, { min: number; max: number }>;
  horizonOptions: number[];
  sourceLabel: string;
  supportsBenchBoost?: boolean;
  supportsTripleCaptain?: boolean;
};

export type FantasyRoundProjection = {
  id: string;
  label: string;
  startsAt: string | null;
  fixtureCount: number;
};

export type FantasyProjectionFixtureInputs = {
  expectedMinutes: number | null;
  baseExpectedMinutes?: number | null;
  rosterStarter?: boolean | null;
  rosterStarterMinuteFloor?: number | null;
  rosterStarterMinutesUplift?: number | null;
  starterEventExposureFloor?: number | null;
  eventExposureMinutes?: number | null;
  per90SampleMinutes?: number | null;
  per90SampleReliability?: number | null;
  starterRoleReliability?: number | null;
  starterBaseMinuteReliability?: number | null;
  historicalStartProbability?: number | null;
  per90UpliftReliability?: number | null;
  preRoleXgRatePer90?: number | null;
  preRoleXaRatePer90?: number | null;
  positionXgPriorPer90?: number | null;
  positionXaPriorPer90?: number | null;
  roleAdjustedXgRatePer90?: number | null;
  roleAdjustedXaRatePer90?: number | null;
  transferRatePenalty?: number | null;
  sparseTeamAttackAllocationGuard?: boolean | null;
  teamAttackAllocationCandidates?: number | null;
  teamAttackMeaningfulPlayers?: number | null;
  teamAttackEventExposureMinutes?: number | null;
  teamAttackMinuteCoverage?: number | null;
  teamAttackGoalReferenceWeight?: number | null;
  teamAttackAssistReferenceWeight?: number | null;
  teamAttackGoalReserveWeight?: number | null;
  teamAttackAssistReserveWeight?: number | null;
  minuteHistorySource?: "NONE" | "CURRENT_CLUB" | "PREVIOUS_CLUB_FALLBACK" | "MIXED" | null;
  currentClubHistoryMatches?: number | null;
  previousClubHistoryMatches?: number | null;
  previousClubHistoryTeam?: string | null;
  previousClubPenaltyFactor?: number | null;
  appearanceProbability: number | null;
  sixtyMinutesProbability: number | null;
  fullMatchProbability: number | null;
  expectedGoals: number | null;
  expectedAssists: number | null;
  expectedRecoveries: number | null;
  expectedSaves: number | null;
  expectedYellowCards: number | null;
  expectedRedCards: number | null;
  expectedGoalsConceded: number | null;
  expectedCleanSheets: number | null;
};

export type FantasyProjectionListMetrics = Pick<
  FantasyProjectionFixtureInputs,
  | "sixtyMinutesProbability"
  | "fullMatchProbability"
  | "expectedGoals"
  | "expectedAssists"
  | "expectedRecoveries"
  | "expectedSaves"
  | "expectedYellowCards"
  | "expectedRedCards"
  | "expectedGoalsConceded"
  | "expectedCleanSheets"
>;

export type FantasyPlannerPlayer = {
  sorareStartChance?: import("./sorareinside-start-chances").SorareStartChance | null;
  clubStartHistory?: import("./squad-start-evidence").SquadClubStartHistory | null;
  // Raw per-match decomposition used only for transparent user-facing tooltips.
  // These values come from the component projection pipeline and are optional to
  // keep backward compatibility with legacy data flows.
  projectedFixtureComponents?: FantasyProjectionFixtureInputs | null;
  projectionListMetrics?: FantasyProjectionListMetrics | null;
  id: string;
  playerId: string;
  isProviderPlaceholder?: boolean;
  providerPlayerId?: string | null;
  teamId: string | null;
  name: string;
  fotmobName?: string | null;
  teamName: string;
  teamShortName?: string | null;
  photoUrl?: string | null;
  leagueName: string;
  position: string | null;
  positionGroup: FantasyPositionGroup;
  age?: number | null;
  nationality?: string | null;
  isStarter?: boolean;
  price: number;
  priceSource: "SPORTS_RU" | "FPL" | "ESTIMATED";
  predictedFp: number | null;
  legacyPredictedFp?: number | null;
  componentPredictedFp?: number | null;
  projectionEngine?: "COMPONENT_XFP_V1" | "LEGACY_RIDGE19_V1";
  projectionComponents?: {
    appearance: number;
    sixtyMinutes: number;
    fullMatch: number;
    goals: number;
    assists: number;
    cleanSheet: number;
    saves: number;
    recoveries: number;
    goalsConceded: number;
    yellowCards: number;
    redCards: number;
    total: number;
  } | null;
  fplForecastBreakdown?: {
    appearance: number;
    goals: number;
    assists: number;
    cleanSheets: number;
    saves: number;
    goalsConceded: number;
    yellowCards: number;
    redCards: number;
    penaltySaves: number;
    penaltyMisses: number;
    ownGoals: number;
    bonus: number;
    defensiveContributions: number;
    total: number;
    fixtureCount?: number;
  } | null;
  fplForecastStatus?: string | null;
  projectionFormula?: {
    formula: string;
    total: number;
    terms: {
      expression: string;
      resolvedExpression: string;
      sign: 1 | -1;
      value: number;
      fixtureLabel?: string;
    }[];
  } | null;
  alternativeProjectedFixtureComponents?: FantasyProjectionFixtureInputs | null;
  alternativeProjectionComponents?: {
    appearance: number;
    sixtyMinutes: number;
    fullMatch: number;
    goals: number;
    assists: number;
    cleanSheet: number;
    saves: number;
    recoveries: number;
    goalsConceded: number;
    yellowCards: number;
    redCards: number;
    total: number;
  } | null;
  alternativeFplForecastBreakdown?: FantasyPlannerPlayer["fplForecastBreakdown"];
  alternativeProjectionFormula?: {
    formula: string;
    total: number;
    terms: {
      expression: string;
      resolvedExpression: string;
      sign: 1 | -1;
      value: number;
      fixtureLabel?: string;
    }[];
  } | null;
  alternativePredictedFp?: number | null;
  alternativeRoundPoints?: Array<number | null>;
  opponentAdjustedRoundPoints?: Array<number | null>;
  alternativeOpponentAdjustedRoundPoints?: Array<number | null>;
  researchRoundPoints?: SquadResearchRounds;
  researchRoundFivePlus?: SquadResearchRounds;
  opponentAttackAdjustment?: OpponentAttackAdjustment;
  foontasyPoints?: number | null;
  foontasyHorizonPoints?: number | null;
  foontasyFetchedAt?: string | null;
  funPoints?: number;
  /** Provider-reported ownership share, percent of managers (0-100) or null. */
  ownershipPercent?: number | null;
  historicalOwnershipPercent?: number | null;
  modelRoundPoints?: Array<number | null>;
  modelT3Points?: number | null;
  modelT5Points?: number | null;
  modelT3Status?: string | null;
  modelT5Status?: string | null;
  modelForecastCalculatedAt?: string | null;
  expectedMinutes?: number | null;
  rotationRisk?: RotationRisk | null;
  historicalStartProbability?: number | null;
  /** Minutes before a fixture-specific promotion. Present only for an uplift. */
  minutesBeforeStart?: number | null;
  startProbability?: number | null;
  forecastConfidence?: number | null;
  forecastFactors?: string[];
  forecastRisks?: string[];
  forecastCalculatedAt?: string | null;
  forecastDataUpdatedAt?: string | null;
  forecastModelVersion?: string | null;
  recentFp?: number[];
  historicalStats?: Record<string, number | null>;
  valueScore: number;
  roundPoints: number[];
  roundFixtureCounts?: number[];
  fixtureKickoffsByRound?: string[][];
  // A reversible view over daily Alt data. Never stored in the daily snapshot.
  xiMask?: { round: number; points: number | null; predicted: number | null | undefined; adjusted?: number | null };
  fixtures: string[];
  fixtureFullNames?: string[];
  fixtureDifficulties: (number | null)[];
  baltikaXg?: number | null;
  baltikaXa?: number | null;
  baltikaMatchesPlayed?: number | null;
  baltikaTeamName?: string | null;
};

export type FantasySquadSelection = {
  playerId: string;
  isStarter: boolean;
  isLocked: boolean;
  isCaptain: boolean;
  isViceCaptain: boolean;
  slotIndex: number;
  purchasePrice: number | null;
};

export type FantasySquadRoundPlan = {
  roundOffset: number;
  linkedToPrevious: boolean;
  selections: FantasySquadSelection[];
};

export const fantasySquadPlanningRounds = 5;

export function fantasyProviderPlaceholderPlayerId(provider: string, providerPlayerId: string) {
  const normalizedProvider = provider.trim().toUpperCase();
  const normalizedPlayerId = providerPlayerId.trim();
  if (!/^[A-Z][A-Z0-9_]{1,31}$/.test(normalizedProvider) || !normalizedPlayerId || normalizedPlayerId.length > 256) {
    throw new Error("Invalid fantasy provider placeholder identity.");
  }
  const playerId = `${fantasyProviderPlaceholderPrefix}${normalizedProvider}:${encodeURIComponent(normalizedPlayerId)}`;
  if (playerId.length > 384) throw new Error("Invalid fantasy provider placeholder identity.");
  return playerId;
}

export function isFantasyProviderPlaceholderPlayerId(value: string) {
  if (!value.startsWith(fantasyProviderPlaceholderPrefix) || value.length > 384) return false;
  const suffix = value.slice(fantasyProviderPlaceholderPrefix.length);
  const separator = suffix.indexOf(":");
  if (separator <= 0 || separator === suffix.length - 1) return false;
  return /^[A-Z][A-Z0-9_]{1,31}$/.test(suffix.slice(0, separator))
    && /^[A-Za-z0-9.!'()*_~%-]+$/.test(suffix.slice(separator + 1));
}

export function isFantasySquadPlayerId(value: string) {
  return /^\d+$/.test(value) || isFantasyProviderPlaceholderPlayerId(value);
}

export function parseFantasyProviderPlaceholders(value: unknown, expectedProvider?: string) {
  if (!Array.isArray(value)) return [];
  const providerScope = expectedProvider?.trim().toUpperCase() ?? null;
  const seen = new Set<string>();
  const placeholders: FantasyProviderPlaceholder[] = [];

  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const provider = typeof record.provider === "string" ? record.provider.trim().toUpperCase() : "";
    const providerPlayerId = typeof record.providerPlayerId === "string" ? record.providerPlayerId.trim() : "";
    const name = typeof record.name === "string" ? record.name.trim().slice(0, 200) : "";
    const teamId = typeof record.teamId === "string" && record.teamId.trim() ? record.teamId.trim().slice(0, 384) : null;
    const teamName = typeof record.teamName === "string" ? record.teamName.trim().slice(0, 200) : "";
    const position = typeof record.position === "string" ? record.position.trim().slice(0, 64) : "";
    const price = typeof record.price === "number" ? record.price : Number.NaN;
    if (!provider || (providerScope && provider !== providerScope) || !providerPlayerId || !name || !teamName || !position) continue;
    if (!Number.isFinite(price) || price < 0 || price > 1_000) continue;

    let playerId: string;
    try {
      playerId = fantasyProviderPlaceholderPlayerId(provider, providerPlayerId);
    } catch {
      continue;
    }
    if (record.playerId !== playerId || seen.has(playerId) || normalizeFantasyPosition(position) === "UNK") continue;
    seen.add(playerId);
    placeholders.push({ playerId, provider, providerPlayerId, name, teamId, teamName, position, price });
  }
  return placeholders;
}

export function fantasyProviderPlaceholdersFromFilters(filters: unknown, expectedProvider?: string) {
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return [];
  return parseFantasyProviderPlaceholders(
    (filters as { providerPlaceholders?: unknown }).providerPlaceholders,
    expectedProvider
  );
}

export function fantasyProviderPlaceholderPlannerPlayer(
  placeholder: FantasyProviderPlaceholder,
  leagueName: string,
  roundCount = fantasySquadPlanningRounds
): FantasyPlannerPlayer {
  const rounds = Math.max(0, Math.floor(roundCount));
  return {
    id: placeholder.playerId,
    playerId: placeholder.playerId,
    isProviderPlaceholder: true,
    providerPlayerId: placeholder.providerPlayerId,
    teamId: placeholder.teamId,
    name: placeholder.name,
    teamName: placeholder.teamName,
    leagueName,
    position: placeholder.position,
    positionGroup: normalizeFantasyPosition(placeholder.position),
    photoUrl: null,
    price: placeholder.price,
    priceSource: placeholder.provider === "FPL" ? "FPL" : "SPORTS_RU",
    predictedFp: null,
    alternativePredictedFp: null,
    foontasyPoints: null,
    valueScore: 0,
    roundPoints: Array.from({ length: rounds }, () => 0),
    roundFixtureCounts: Array.from({ length: rounds }, () => 0),
    alternativeRoundPoints: Array.from({ length: rounds }, () => null),
    fixtures: Array.from({ length: rounds }, () => ""),
    fixtureFullNames: Array.from({ length: rounds }, () => ""),
    fixtureDifficulties: Array.from({ length: rounds }, () => null),
    forecastRisks: ["Provider player is not mapped to the internal player database"]
  };
}

export function createFantasySquadRoundPlans(selections: FantasySquadSelection[]): FantasySquadRoundPlan[] {
  return Array.from({ length: fantasySquadPlanningRounds }, (_, roundOffset) => ({
    roundOffset,
    linkedToPrevious: roundOffset > 0,
    selections: selections.map((selection) => ({ ...selection }))
  }));
}

export function updateFantasySquadRoundPlan(
  plans: FantasySquadRoundPlan[],
  roundOffset: number,
  selections: FantasySquadSelection[],
  linkedToPrevious = false
) {
  if (!plans[roundOffset]) return plans;
  const next = plans.map((plan) => ({
    ...plan,
    selections: plan.selections.map((selection) => ({ ...selection }))
  }));
  next[roundOffset] = {
    roundOffset,
    linkedToPrevious: roundOffset > 0 && linkedToPrevious,
    selections: selections.map((selection) => ({ ...selection }))
  };
  for (let offset = roundOffset + 1; offset < next.length; offset += 1) {
    if (!next[offset].linkedToPrevious) break;
    next[offset].selections = next[offset - 1].selections.map((selection) => ({ ...selection }));
  }
  return next;
}

export type FantasySquadSummary = {
  selectedPlayers: FantasyPlannerPlayer[];
  starterPlayers: FantasyPlannerPlayer[];
  benchPlayers: FantasyPlannerPlayer[];
  spent: number;
  bank: number;
  projectedNext: number;
  projectedHorizon: number;
  byPosition: Record<FantasyPositionGroup, number>;
  startersByPosition: Record<FantasyPositionGroup, number>;
  benchByPosition: Record<FantasyPositionGroup, number>;
  byTeam: Record<string, number>;
  violations: string[];
  warnings: string[];
};

export type TransferSuggestion = {
  outPlayerId: string;
  inPlayerId: string;
  outName: string;
  inName: string;
  positionGroup: FantasyPositionGroup;
  outTeamName: string;
  inTeamName: string;
  priceDelta: number;
  nextDelta: number;
  horizonDelta: number;
  score: number;
};

export type TransferPlanMove = {
  outPlayerId: string;
  inPlayerId: string;
  outName: string;
  inName: string;
  positionGroup: FantasyPositionGroup;
  outTeamName: string;
  inTeamName: string;
  priceDelta: number;
  round1Delta: number | null;
  round3Delta: number | null;
  round5Delta: number | null;
};

export type TransferPlanSuggestion = {
  globalStrategy?: import("./global-strategy-analysis").GlobalStrategyAnalysis;
  selections?: FantasySquadSelection[];
  id: string;
  forecastSource: TransferSuggestionForecastSource;
  usesFoForMissingAlt?: true;
  moves: TransferPlanMove[];
  transferCount: number;
  priorityReplacementCount: number;
  projectedStartingSlotsGained?: number;
  startingPositionRepairs?: { position: keyof StartingXiFormation; before: number; after: number; minimum: number }[];
  captainPlayerId: string | null;
  priceDelta: number;
  squadCostAfter: number;
  bankAfter: number;
  round1Delta: number | null;
  round3Delta: number | null;
  round5Delta: number | null;
  horizonDelta: number | null;
  paidTransferLoss: number | null;
  netHorizonDelta: number | null;
  reason: string;
  risks: string[];
  score: number;
};

export type FantasyStarterOptimizationBasis = "next" | "horizon";
export type FantasySquadStrategy = "balanced" | "reliable" | "upside" | "GLOBAL_AUTO";

export type FantasySquadSaveValidation =
  | {
      ok: true;
      selections: FantasySquadSelection[];
      summary: FantasySquadSummary;
    }
  | {
      ok: false;
      error: string;
    };

export const transfersPerFantasyRound = 3;
/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
export const sportsRuMaxBankedTransfers = transfersPerFantasyRound;

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
export function sportsRuTransferRules(
  rules: FantasySquadRules,
  rounds: ReadonlyArray<Pick<FantasyRoundProjection, "id" | "startsAt">> = []
): FantasySquadRules {
  // Sports.ru tour IDs are globally unique. The local ordinal can differ when a
  // postponed/missing tour is absent, so it must not identify these exceptions.
  const exceptionalRound = rounds.findIndex((round) =>
    (/^sports-ru:tour:\d+:2391$/.test(round.id) &&
      Date.parse(round.startsAt ?? "") === Date.UTC(2026, 9, 16, 19)) ||
    (/^sports-ru:tour:\d+:2755$/.test(round.id) &&
      Date.parse(round.startsAt ?? "") === Date.UTC(2026, 9, 20, 16, 45))
  );
  return {
    ...rules,
    transferLimitPerRound: transfersPerFantasyRound,
    // Recompute from tour identities on every read; never retain shifted cache offsets.
    transferLimitsByRound: exceptionalRound < 0 ? undefined : rounds.map((_, offset) => offset === exceptionalRound ? 6 : transfersPerFantasyRound),
    maxBankedTransfers: sportsRuMaxBankedTransfers,
    paidTransferPointCost: 0
  };
}
const fantasyOptimizerBudgetFrontierLimit = 32;
const fantasyOptimizerTeamBudgetFrontierLimit = 8;

export const defaultFantasySquadRules: FantasySquadRules = {
  budgetLimit: 100,
  squadSize: 15,
  starterSize: 11,
  benchSize: 4,
  maxPlayersPerTeam: 2,
  positionLimits: {
    GK: 2,
    DEF: 5,
    MID: 5,
    FWD: 3
  },
  starterPositionLimits: {
    GK: { min: 1, max: 1 },
    DEF: { min: 3, max: 5 },
    MID: { min: 2, max: 5 },
    FWD: { min: 1, max: 3 }
  },
  horizonOptions: [1, 3, 5, 10],
  sourceLabel: "Machete default",
  supportsBenchBoost: false,
  supportsTripleCaptain: false
};

export function normalizeFantasyPosition(position: string | null | undefined): FantasyPositionGroup {
  const value = position?.trim().toLowerCase() ?? "";
  const compact = value.replace(/[\s._/-]+/g, "");
  const primaryCode = value.split(/[,;|]+/)[0]?.trim().toUpperCase() ?? "";
  if (primaryCode === "GK" || ["gk", "\u0432", "\u0432\u0440", "\u0432\u0440\u0442", "\u0432\u0440\u0430\u0442\u0430\u0440\u044c", "\u0432\u0440\u0430\u0442\u0430\u0440\u0438"].includes(compact) || value.includes("keeper")) return "GK";
  if (
    ["CB", "LB", "RB", "LWB", "RWB", "SW"].includes(primaryCode) ||
    ["def", "\u0437", "\u0437\u0449", "\u0437\u0430\u0449", "\u0437\u0430\u0449\u0438\u0442\u043d\u0438\u043a", "\u0437\u0430\u0449\u0438\u0442\u043d\u0438\u043a\u0438"].includes(compact) ||
    value.includes("defender") ||
    value.includes("back")
  ) {
    return "DEF";
  }
  if (
    ["CM", "CDM", "CAM", "LM", "RM", "DM", "AM"].includes(primaryCode) ||
    ["mid", "\u043f", "\u043f\u0437", "\u043f\u043e\u043b\u0443\u0437\u0430\u0449\u0438\u0442\u043d\u0438\u043a", "\u043f\u043e\u043b\u0443\u0437\u0430\u0449\u0438\u0442\u043d\u0438\u043a\u0438"].includes(compact) ||
    value.includes("midfielder")
  ) {
    return "MID";
  }
  if (
    ["ST", "CF", "LW", "RW", "SS"].includes(primaryCode) ||
    ["fw", "fwd", "\u043d", "\u043d\u043f", "\u043d\u0430\u043f", "\u0444\u043e\u0440\u0432\u0430\u0440\u0434", "\u043d\u0430\u043f\u0430\u0434\u0430\u044e\u0449\u0438\u0439", "\u043d\u0430\u043f\u0430\u0434\u0430\u044e\u0449\u0438\u0435"].includes(compact) ||
    value.includes("forward") ||
    value.includes("attacker") ||
    value.includes("striker") ||
    value.includes("winger")
  ) {
    return "FWD";
  }
  return "UNK";
}

export function roundFantasyValue(value: number) {
  return Math.round(value * 10) / 10;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#projection-precision */
export function roundForecastPoints(value: number) {
  return Math.round(value * 100) / 100;
}

export function fantasyTransferLimitForHorizon(horizon: number, transferLimitPerRound?: number | null) {
  if (typeof transferLimitPerRound === "number" && Number.isInteger(transferLimitPerRound) && transferLimitPerRound > 0) {
    return transferLimitPerRound;
  }
  const safeHorizon = Number.isFinite(horizon) ? Math.max(1, Math.floor(horizon)) : 1;
  return safeHorizon * transfersPerFantasyRound;
}

export type FantasyTransferBudget = {
  perRound: number;
  maxBanked: number;
  paidPointCost: number;
  byRound?: number[];
};

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
export function fantasyTransferBudget(
  rules: Pick<FantasySquadRules, "transferLimitPerRound" | "transferLimitsByRound" | "maxBankedTransfers" | "paidTransferPointCost">
): FantasyTransferBudget {
  const perRound = Number.isInteger(rules.transferLimitPerRound) && (rules.transferLimitPerRound ?? 0) > 0
    ? rules.transferLimitPerRound!
    : transfersPerFantasyRound;
  const maxBanked = Number.isInteger(rules.maxBankedTransfers) && (rules.maxBankedTransfers ?? 0) > 0
    ? rules.maxBankedTransfers!
    : perRound;
  const paidPointCost = typeof rules.paidTransferPointCost === "number" && Number.isFinite(rules.paidTransferPointCost)
    ? Math.max(0, rules.paidTransferPointCost)
    : 0;
  const byRound = rules.transferLimitsByRound?.map((limit) => Number.isInteger(limit) && limit > 0 ? limit : perRound);
  return { perRound, maxBanked, paidPointCost, ...(byRound?.length ? { byRound } : {}) };
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
export function openingAvailableTransfers(
  budget: FantasyTransferBudget,
  storedOpening?: number | null
) {
  if (budget.byRound?.[0] !== undefined) return budget.byRound[0];
  if (Number.isInteger(storedOpening) && (storedOpening ?? 0) > 0) {
    return Math.min(budget.maxBanked, storedOpening!);
  }
  return Math.min(budget.maxBanked, budget.perRound);
}

export function nextBankedTransfers(available: number, used: number, budget: FantasyTransferBudget) {
  const unused = Math.max(0, available - Math.max(0, used));
  return Math.min(budget.maxBanked, unused + budget.perRound);
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-rules */
export function availableTransfersByRound(input: {
  roundPlans: Array<{ selections: Array<Pick<FantasySquadSelection, "playerId">> }>;
  baselineSelections: Array<Pick<FantasySquadSelection, "playerId">>;
  budget: FantasyTransferBudget;
  openingAvailable?: number | null;
}): Array<{ used: number; available: number }> {
  const rows: Array<{ used: number; available: number }> = [];
  let available = openingAvailableTransfers(input.budget, input.openingAvailable);
  for (let offset = 0; offset < input.roundPlans.length; offset += 1) {
    available = input.budget.byRound?.[offset] ?? available;
    const previous = offset === 0 ? input.baselineSelections : input.roundPlans[offset - 1].selections;
    const used = countFantasySquadTransfers(previous, input.roundPlans[offset].selections);
    rows.push({ used, available });
    available = nextBankedTransfers(available, used, input.budget);
  }
  return rows;
}

export function normalizeFantasyHorizon(value: unknown, options: readonly number[], fallback = 5) {
  const safeOptions = options.filter((option) => Number.isInteger(option) && option > 0);
  const fallbackHorizon = safeOptions.includes(fallback) ? fallback : (safeOptions[0] ?? Math.max(1, Math.floor(Number(fallback) || 1)));
  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed <= 0) return fallbackHorizon;
  return safeOptions.includes(parsed) ? parsed : fallbackHorizon;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#calendar-forecast-horizon */
export function calendarForecastHorizon(requestedRounds: number, availableRounds: number) {
  return Math.max(0, Math.min(requestedRounds, availableRounds));
}

export function countFantasySquadTransfers(
  savedSelections: Array<Pick<FantasySquadSelection, "playerId">>,
  currentSelections: Array<Pick<FantasySquadSelection, "playerId">>
) {
  const savedIds = new Set(savedSelections.map((selection) => selection.playerId));
  const currentIds = new Set(currentSelections.map((selection) => selection.playerId));
  let added = 0;
  let removed = 0;

  for (const playerId of currentIds) {
    if (!savedIds.has(playerId)) added += 1;
  }
  for (const playerId of savedIds) {
    if (!currentIds.has(playerId)) removed += 1;
  }

  return Math.max(added, removed);
}

export function playerHorizonPoints(player: Pick<FantasyPlannerPlayer, "roundPoints">, horizon: number) {
  return roundForecastPoints(player.roundPoints.slice(0, horizon).reduce((total, value) => total + value, 0));
}

export function summarizeFantasySquad(
  pool: FantasyPlannerPlayer[],
  selections: FantasySquadSelection[],
  rules: FantasySquadRules,
  horizon: number
): FantasySquadSummary {
  const playersById = new Map(pool.map((player) => [player.playerId, player]));
  const selectedPairs = selections
    .map((selection) => {
      const player = playersById.get(selection.playerId);
      return player ? { selection, player } : null;
    })
    .filter((pair): pair is { selection: FantasySquadSelection; player: FantasyPlannerPlayer } => Boolean(pair));
  const selectedPlayers = selectedPairs.map((pair) => pair.player);
  const starterPairs = selectedPairs.filter((pair) => pair.selection.isStarter);
  const starterPlayers = starterPairs.map((pair) => pair.player);
  const benchPlayers = selectedPairs.filter((pair) => !pair.selection.isStarter).map((pair) => pair.player);
  const spent = roundFantasyValue(selectedPlayers.reduce((total, player) => total + player.price, 0));
  const bank = roundFantasyValue(rules.budgetLimit - spent);
  const byPosition: FantasySquadSummary["byPosition"] = { GK: 0, DEF: 0, MID: 0, FWD: 0, UNK: 0 };
  const startersByPosition: FantasySquadSummary["startersByPosition"] = { GK: 0, DEF: 0, MID: 0, FWD: 0, UNK: 0 };
  const benchByPosition: FantasySquadSummary["benchByPosition"] = { GK: 0, DEF: 0, MID: 0, FWD: 0, UNK: 0 };
  const byTeam: Record<string, number> = {};

  for (const player of selectedPlayers) {
    byPosition[player.positionGroup] += 1;
    if (player.teamId) byTeam[player.teamId] = (byTeam[player.teamId] ?? 0) + 1;
  }
  for (const player of starterPlayers) {
    startersByPosition[player.positionGroup] += 1;
  }
  for (const player of benchPlayers) {
    benchByPosition[player.positionGroup] += 1;
  }

  const violations: string[] = [];
  const warnings: string[] = [];
  const captainPairs = selectedPairs.filter((pair) => pair.selection.isCaptain);
  const viceCaptainPairs = selectedPairs.filter((pair) => pair.selection.isViceCaptain);
  if (captainPairs.length > 1) violations.push("Squad can contain only one captain");
  if (viceCaptainPairs.length > 1) violations.push("Squad can contain only one vice-captain");
  if (selectedPairs.some((pair) => pair.selection.isCaptain && pair.selection.isViceCaptain)) {
    violations.push("Captain and vice-captain must be different players");
  }
  if (captainPairs.some((pair) => !pair.selection.isStarter)) violations.push("Captain must be in the starting XI");
  if (viceCaptainPairs.some((pair) => !pair.selection.isStarter)) violations.push("Vice-captain must be in the starting XI");
  if (spent > rules.budgetLimit) violations.push(`Budget exceeded by ${roundFantasyValue(spent - rules.budgetLimit)}`);
  if (selectedPlayers.length > rules.squadSize) violations.push(`Squad has ${selectedPlayers.length}/${rules.squadSize} players`);
  if (starterPlayers.length > rules.starterSize) violations.push(`Starting XI has ${starterPlayers.length}/${rules.starterSize} players`);
  if (starterPlayers.length === rules.starterSize) {
    const starterFieldPlayers = starterPlayers.length - startersByPosition.GK;
    if (startersByPosition.GK !== 1) violations.push(`Starting XI GK must be 1: ${startersByPosition.GK}/1`);
    if (starterFieldPlayers !== 10) violations.push(`Starting XI field players must be 10: ${starterFieldPlayers}/10`);
  }
  if (selectedPlayers.length === rules.squadSize && benchPlayers.length !== rules.benchSize) {
    violations.push(`Bench has ${benchPlayers.length}/${rules.benchSize} players`);
  }
  if (selectedPlayers.length === rules.squadSize) {
    const benchFieldPlayers = benchPlayers.length - benchByPosition.GK;
    const requiredBenchFieldPlayers = rules.benchSize - 1;
    if (benchByPosition.GK !== 1) violations.push(`Bench GK must be 1: ${benchByPosition.GK}/1`);
    if (benchFieldPlayers !== requiredBenchFieldPlayers) {
      violations.push(`Bench field players must be ${requiredBenchFieldPlayers}: ${benchFieldPlayers}/${requiredBenchFieldPlayers}`);
    }
  }

  for (const [position, maxCount] of Object.entries(rules.positionLimits)) {
    const positionGroup = position as keyof typeof rules.positionLimits;
    if (byPosition[positionGroup] > maxCount) violations.push(`${position} limit exceeded: ${byPosition[positionGroup]}/${maxCount}`);
    if (selectedPlayers.length === rules.squadSize && byPosition[positionGroup] !== maxCount) {
      violations.push(`${position} slots incomplete: ${byPosition[positionGroup]}/${maxCount}`);
    }
  }
  for (const [position, limit] of Object.entries(rules.starterPositionLimits)) {
    const positionGroup = position as keyof typeof rules.starterPositionLimits;
    if (startersByPosition[positionGroup] > limit.max) {
      violations.push(`${position} starters exceeded: ${startersByPosition[positionGroup]}/${limit.max}`);
    }
    if (starterPlayers.length === rules.starterSize && startersByPosition[positionGroup] < limit.min) {
      violations.push(`${position} starters incomplete: ${startersByPosition[positionGroup]}/${limit.min}`);
    } else if (starterPlayers.length < rules.starterSize && startersByPosition[positionGroup] < limit.min) {
      warnings.push(`${position} starters needed: ${startersByPosition[positionGroup]}/${limit.min}`);
    }
  }

  for (const [teamId, count] of Object.entries(byTeam)) {
    if (count > rules.maxPlayersPerTeam) {
      const teamName = selectedPlayers.find((player) => player.teamId === teamId)?.teamName ?? "Team";
      violations.push(`${teamName} limit exceeded: ${count}/${rules.maxPlayersPerTeam}`);
    }
  }

  return {
    selectedPlayers,
    starterPlayers,
    benchPlayers,
    spent,
    bank,
    projectedNext: roundForecastPoints(starterPairs.reduce(
      (total, pair) => total + nextFantasyPoints(pair.player) * fantasyCaptainMultiplier(pair.selection),
      0
    )),
    projectedHorizon: roundForecastPoints(starterPairs.reduce(
      (total, pair) => total + playerHorizonPoints(pair.player, horizon) * fantasyCaptainMultiplier(pair.selection),
      0
    )),
    byPosition,
    startersByPosition,
    benchByPosition,
    byTeam,
    violations,
    warnings
  };
}

export function canAddFantasyPlayer(
  player: FantasyPlannerPlayer,
  pool: FantasyPlannerPlayer[],
  selections: FantasySquadSelection[],
  rules: FantasySquadRules
) {
  return fantasyAddBlockReason(player, pool, selections, rules) === null;
}

export function fantasyAddBlockReason(
  player: FantasyPlannerPlayer,
  pool: FantasyPlannerPlayer[],
  selections: FantasySquadSelection[],
  rules: FantasySquadRules
) {
  return createFantasyAddEvaluator(pool, selections, rules).reason(player);
}

export type FantasyAddEvaluator = {
  reason: (player: FantasyPlannerPlayer) => string | null;
  evaluatedGroups: () => number;
};

/**
 * Reuses the current squad summary and equivalent-candidate results while the
 * player pool is rendered. This keeps add-button validation exact without
 * rebuilding the whole squad two times for every visible table/card row.
 */
export function createFantasyAddEvaluator(
  pool: FantasyPlannerPlayer[],
  selections: FantasySquadSelection[],
  rules: FantasySquadRules
): FantasyAddEvaluator {
  const selectedIds = new Set(selections.map((selection) => selection.playerId));
  const summary = summarizeFantasySquad(pool, selections, rules, 1);
  const reasons = new Map<string, string | null>();

  return {
    reason(player) {
      if (selectedIds.has(player.playerId)) return "Already in squad";
      const key = `${player.teamId ?? player.playerId}:${player.positionGroup}:${player.price}`;
      if (reasons.has(key)) return reasons.get(key) ?? null;

      let reason: string | null = null;
      if (summary.selectedPlayers.length >= rules.squadSize) reason = "Squad is full";
      else {
        const positionLimit = player.positionGroup === "UNK" ? 0 : rules.positionLimits[player.positionGroup];
        if (player.positionGroup === "UNK" || summary.byPosition[player.positionGroup] >= positionLimit) {
          reason = `${player.positionGroup} limit reached`;
        } else if (player.teamId && (summary.byTeam[player.teamId] ?? 0) >= rules.maxPlayersPerTeam) {
          reason = `${player.teamName} limit reached`;
        } else if (roundFantasyValue(summary.spent + player.price) > rules.budgetLimit) {
          reason = "Budget limit";
        }
      }

      if (reason === null) {
        const nextSelections = [...selections, selectionForNewPlayer(player, pool, selections, rules)];
        reason = summarizeFantasySquad(pool, nextSelections, rules, 1).violations[0] ?? null;
      }
      reasons.set(key, reason);
      return reason;
    },
    evaluatedGroups: () => reasons.size
  };
}

/**
 * Applies the stricter meaning used by the "Fits" pool filter: the candidate
 * must be legal now and still leave at least one legal, affordable way to fill
 * every remaining position. Team caps are included in the minimum-cost fill.
 */
export function fantasyFitBlockReason(
  player: FantasyPlannerPlayer,
  pool: FantasyPlannerPlayer[],
  selections: FantasySquadSelection[],
  rules: FantasySquadRules
) {
  return createFantasyFitEvaluator(pool, selections, rules).reason(player);
}

export type FantasyFitEvaluator = {
  reason: (player: FantasyPlannerPlayer) => string | null;
  evaluatedGroups: () => number;
};

/**
 * Reuses the current squad summary and equivalent-candidate results while the
 * pool is filtered. Players with the same team, position and price have the
 * same effect on the completion problem, so the expensive DP only runs once.
 */
export function createFantasyFitEvaluator(
  pool: FantasyPlannerPlayer[],
  selections: FantasySquadSelection[],
  rules: FantasySquadRules
): FantasyFitEvaluator {
  const selectedIds = new Set(selections.map((selection) => selection.playerId));
  const summary = summarizeFantasySquad(pool, selections, rules, 1);
  const reasons = new Map<string, string | null>();

  return {
    reason(player) {
      if (selectedIds.has(player.playerId)) return null;
      const key = `${player.teamId ?? player.playerId}:${player.positionGroup}:${player.price}`;
      if (reasons.has(key)) return reasons.get(key) ?? null;

      let reason: string | null = null;
      if (summary.selectedPlayers.length >= rules.squadSize) reason = "Squad is full";
      else {
        const positionLimit = player.positionGroup === "UNK" ? 0 : rules.positionLimits[player.positionGroup];
        if (player.positionGroup === "UNK" || summary.byPosition[player.positionGroup] >= positionLimit) {
          reason = `${player.positionGroup} limit reached`;
        } else if (player.teamId && (summary.byTeam[player.teamId] ?? 0) >= rules.maxPlayersPerTeam) {
          reason = `${player.teamName} limit reached`;
        } else if (roundFantasyValue(summary.spent + player.price) > rules.budgetLimit) {
          reason = "Budget limit";
        }
      }

      if (reason === null) {
        const nextSelections = [...selections, selectionForNewPlayer(player, pool, selections, rules)];
        const nextSummary = summarizeFantasySquad(pool, nextSelections, rules, 1);
        reason = nextSummary.violations[0] ?? null;
        if (reason === null) {
          const completion = minimumFantasySquadCompletionCostFromSummary(pool, nextSelections, rules, nextSummary);
          if (completion === null) reason = "No valid squad completion";
          else if (roundFantasyValue(nextSummary.spent + completion) > rules.budgetLimit) reason = "Budget cannot be completed";
        }
      }

      reasons.set(key, reason);
      return reason;
    },
    evaluatedGroups: () => reasons.size
  };
}

export function minimumFantasySquadCompletionCost(
  pool: FantasyPlannerPlayer[],
  selections: FantasySquadSelection[],
  rules: FantasySquadRules
) {
  const summary = summarizeFantasySquad(pool, selections, rules, 1);
  return minimumFantasySquadCompletionCostFromSummary(pool, selections, rules, summary);
}

function minimumFantasySquadCompletionCostFromSummary(
  pool: FantasyPlannerPlayer[],
  selections: FantasySquadSelection[],
  rules: FantasySquadRules,
  summary: FantasySquadSummary
) {
  if (summary.violations.length > 0) return null;

  const positions = ["GK", "DEF", "MID", "FWD"] as const;
  const required = positions.map((position) => rules.positionLimits[position] - summary.byPosition[position]);
  if (required.some((count) => count < 0)) return null;
  if (required.reduce((total, count) => total + count, 0) !== rules.squadSize - summary.selectedPlayers.length) return null;
  if (required.every((count) => count === 0)) return 0;

  const selectedIds = new Set(selections.map((selection) => selection.playerId));
  const candidatesByTeam = new Map<string, FantasyPlannerPlayer[]>();
  for (const candidate of pool) {
    if (selectedIds.has(candidate.playerId) || candidate.positionGroup === "UNK") continue;
    const positionIndex = positions.indexOf(candidate.positionGroup);
    if (positionIndex < 0 || required[positionIndex] === 0) continue;
    const teamKey = candidate.teamId ? `team:${candidate.teamId}` : `player:${candidate.playerId}`;
    const candidates = candidatesByTeam.get(teamKey) ?? [];
    candidates.push(candidate);
    candidatesByTeam.set(teamKey, candidates);
  }

  const selectedByTeam = summary.byTeam;
  let states = new Map<string, number>([[completionStateKey([0, 0, 0, 0]), 0]]);
  for (const [teamKey, teamCandidates] of candidatesByTeam) {
    const teamId = teamKey.startsWith("team:") ? teamKey.slice(5) : null;
    const capacity = teamId ? rules.maxPlayersPerTeam - (selectedByTeam[teamId] ?? 0) : 1;
    if (capacity <= 0) continue;
    const options = fantasyTeamCompletionOptions(teamCandidates, positions, required, capacity);
    const nextStates = new Map(states);
    for (const [stateKey, stateCost] of states) {
      const state = parseCompletionStateKey(stateKey);
      for (const option of options) {
        const counts = state.map((count, index) => count + option.counts[index]) as [number, number, number, number];
        if (counts.some((count, index) => count > required[index])) continue;
        const key = completionStateKey(counts);
        const cost = stateCost + option.cost;
        if (cost < (nextStates.get(key) ?? Number.POSITIVE_INFINITY)) nextStates.set(key, cost);
      }
    }
    states = nextStates;
  }

  return states.get(completionStateKey(required as [number, number, number, number])) ?? null;
}

function fantasyTeamCompletionOptions(
  players: FantasyPlannerPlayer[],
  positions: readonly ["GK", "DEF", "MID", "FWD"],
  required: number[],
  capacity: number
) {
  const pricesByPosition = positions.map((position, index) => players
    .filter((player) => player.positionGroup === position)
    .map((player) => player.price)
    .sort((left, right) => left - right)
    .slice(0, Math.min(capacity, required[index])));
  const options = new Map<string, { counts: [number, number, number, number]; cost: number }>();

  function visit(index: number, remaining: number, counts: [number, number, number, number], cost: number) {
    if (index === positions.length) {
      const key = completionStateKey(counts);
      const existing = options.get(key);
      if (!existing || cost < existing.cost) options.set(key, { counts: [...counts], cost });
      return;
    }
    const prices = pricesByPosition[index];
    const maximum = Math.min(remaining, prices.length, required[index]);
    let positionCost = 0;
    for (let count = 0; count <= maximum; count += 1) {
      if (count > 0) positionCost += prices[count - 1];
      counts[index] = count;
      visit(index + 1, remaining - count, counts, cost + positionCost);
    }
    counts[index] = 0;
  }

  visit(0, capacity, [0, 0, 0, 0], 0);
  options.delete("0:0:0:0");
  return [...options.values()];
}

function completionStateKey(counts: readonly number[]) {
  return counts.join(":");
}

function parseCompletionStateKey(value: string) {
  return value.split(":").map(Number) as [number, number, number, number];
}

export function selectionForNewPlayer(
  player: FantasyPlannerPlayer,
  pool: FantasyPlannerPlayer[],
  selections: FantasySquadSelection[],
  rules: FantasySquadRules
): FantasySquadSelection {
  return selectionForPlayer(player, selections.length, canStartFantasyPlayer(player, pool, selections, rules));
}

export function selectionForPlayer(player: FantasyPlannerPlayer, slotIndex: number, isStarter = true): FantasySquadSelection {
  return {
    playerId: player.playerId,
    isStarter,
    isLocked: false,
    isCaptain: false,
    isViceCaptain: false,
    slotIndex,
    purchasePrice: player.price
  };
}

export function canStartFantasyPlayer(
  player: FantasyPlannerPlayer,
  pool: FantasyPlannerPlayer[],
  selections: FantasySquadSelection[],
  rules: FantasySquadRules
) {
  const nextSelections = selections.map((selection) =>
    selection.playerId === player.playerId ? { ...selection, isStarter: true } : selection
  );
  if (!nextSelections.some((selection) => selection.playerId === player.playerId)) {
    nextSelections.push(selectionForPlayer(player, selections.length, true));
  }
  return summarizeFantasySquad(pool, nextSelections, rules, 1).violations.length === 0;
}

export function validateFantasySquadForSave(input: {
  pool: FantasyPlannerPlayer[];
  selections: FantasySquadSelection[];
  rules: FantasySquadRules;
  horizon: number;
}): FantasySquadSaveValidation {
  const { pool, selections, rules, horizon } = input;
  const playersById = new Map(pool.map((player) => [player.playerId, player]));
  const seen = new Set<string>();
  const canonicalSelections: FantasySquadSelection[] = [];

  for (const selection of selections) {
    if (seen.has(selection.playerId)) {
      return { ok: false, error: `Player ${selection.playerId} is selected more than once.` };
    }
    seen.add(selection.playerId);

    const player = playersById.get(selection.playerId);
    if (!player) {
      return { ok: false, error: `Player ${selection.playerId} is not active in the selected league and season.` };
    }
    if (player.positionGroup === "UNK") {
      return { ok: false, error: `${player.name} has no valid fantasy position.` };
    }
    if (!player.teamId) {
      return { ok: false, error: `${player.name} has no active fantasy team.` };
    }

    canonicalSelections.push({
      ...selection,
      purchasePrice: player.price
    });
  }

  const summary = summarizeFantasySquad(pool, canonicalSelections, rules, horizon);
  if (summary.violations.length > 0) {
    return { ok: false, error: summary.violations[0] };
  }
  if (summary.selectedPlayers.length !== rules.squadSize) {
    return { ok: false, error: `Squad must contain exactly ${rules.squadSize} players.` };
  }
  if (summary.starterPlayers.length !== rules.starterSize) {
    return { ok: false, error: `Starting XI must contain exactly ${rules.starterSize} players.` };
  }
  if (summary.benchPlayers.length !== rules.benchSize) {
    return { ok: false, error: `Bench must contain exactly ${rules.benchSize} players.` };
  }

  return { ok: true, selections: canonicalSelections, summary };
}

/** @spec spec://modules/agents/FEAT-017-squad-workflows#squads */
type FantasyPlanTransferScope = {
  rules: FantasySquadRules;
  storedBaseline?: string[] | null;
  previousSelections: FantasySquadSelection[];
  openingAvailable?: number | null;
};

export function fantasyPlanTransferRows(scope: FantasyPlanTransferScope, plans: Array<{ selections: FantasySquadSelection[] }>) {
  const baseline = scope.storedBaseline?.length === scope.rules.squadSize
    ? scope.storedBaseline.map(playerId => ({ playerId }))
    : scope.previousSelections;
  return baseline.length === scope.rules.squadSize
    ? availableTransfersByRound({
        roundPlans: plans, baselineSelections: baseline, budget: fantasyTransferBudget(scope.rules), openingAvailable: scope.openingAvailable
      })
    : [];
}

export function validateFantasyRoundPlansForSave(input: FantasyPlanTransferScope & { pool: FantasyPlannerPlayer[]; plans: FantasySquadRoundPlan[] }) {
  const roundPlans: FantasySquadRoundPlan[] = [];
  for (const plan of input.plans) {
    const validation = validateFantasySquadForSave({ pool: input.pool, rules: input.rules, selections: plan.selections, horizon: 1 });
    if (!validation.ok) {
      return { ok: false, code: "INVALID_SQUAD", message: `Round +${plan.roundOffset}: ${validation.error}` } as const;
    }
    roundPlans.push({ ...plan, selections: validation.selections });
  }
  const transferRows = fantasyPlanTransferRows(input, roundPlans);
  const offset = transferRows.findIndex(row => row.used > row.available);
  if (offset >= 0) {
    const { used, available } = transferRows[offset];
    return { ok: false, code: "TRANSFER_LIMIT", message: `Round +${offset}: ${used} transfers planned; ${available} available.` } as const;
  }
  return { ok: true, roundPlans, transferRows } as const;
}

/**
 * Weights for blending independent point forecasts. The user's alternative
 * formula carries the most signal, the external Foontasy number is an
 * independent second opinion and the primary component projection acts as a
 * stabilizing baseline. Community practice (and forecast-blending literature)
 * shows a weighted mean of imperfectly-correlated predictors beats any single
 * one of them.
 */
const CONSENSUS_WEIGHTS = { primary: 0.2, alternative: 0.5, external: 0.3 } as const;

type ConsensusFantasyPointsPlayer = Pick<
  FantasyPlannerPlayer,
  "predictedFp" | "roundPoints" | "alternativePredictedFp" | "alternativeRoundPoints" | "foontasyPoints"
>;

/** Blended expected points for a single upcoming round; null when no source covers it. */
export function consensusRoundFantasyPoints(player: ConsensusFantasyPointsPlayer, roundIndex: number): number | null {
  let total = 0;
  let weight = 0;
  const primary = finiteTransferForecast(
    roundIndex === 0 ? (player.roundPoints[0] ?? player.predictedFp ?? null) : (player.roundPoints[roundIndex] ?? null)
  );
  if (primary !== null) {
    total += primary * CONSENSUS_WEIGHTS.primary;
    weight += CONSENSUS_WEIGHTS.primary;
  }
  const alternative = roundIndex === 0
    ? nextAlternativeFantasyPoints(player)
    : finiteTransferForecast(player.alternativeRoundPoints?.[roundIndex] ?? null);
  if (alternative !== null) {
    total += alternative * CONSENSUS_WEIGHTS.alternative;
    weight += CONSENSUS_WEIGHTS.alternative;
  }
  if (roundIndex === 0) {
    const external = finiteTransferForecast(player.foontasyPoints);
    if (external !== null) {
      total += external * CONSENSUS_WEIGHTS.external;
      weight += CONSENSUS_WEIGHTS.external;
    }
  }
  return weight > 0 ? total / weight : null;
}

export function consensusNextFantasyPoints(player: ConsensusFantasyPointsPlayer): number {
  return consensusRoundFantasyPoints(player, 0) ?? nextFantasyPoints(player);
}

/** Weighted-sum of per-round consensus points; falls back to primary-only totals. */
export function consensusHorizonFantasyPoints(player: ConsensusFantasyPointsPlayer, horizon: number): number | null {
  const requestedHorizon = Math.max(1, Math.floor(horizon));
  let total = 0;
  for (let roundIndex = 0; roundIndex < requestedHorizon; roundIndex += 1) {
    const roundScore = consensusRoundFantasyPoints(player, roundIndex);
    if (roundScore === null) return playerHorizonPoints(player, requestedHorizon);
    total += roundScore;
  }
  return roundFantasyValue(total);
}

function sampleRoundScores(player: FantasyPlannerPlayer, horizon: number) {
  const consensusSamples: number[] = [];
  for (let roundIndex = 0; roundIndex < horizon; roundIndex += 1) {
    const roundScore = consensusRoundFantasyPoints(player, roundIndex);
    if (roundScore !== null) consensusSamples.push(roundScore);
  }
  if (consensusSamples.length > 0) return consensusSamples;
  const primary = player.roundPoints.slice(0, Math.max(1, horizon)).filter(Number.isFinite);
  return primary.length > 0 ? primary : [finiteScore(nextFantasyPoints(player))];
}

/** @spec spec://modules/machete/FEAT-004-rotation-risk#contracts */
export function fantasySquadStrategyPlayerScore(
  player: FantasyPlannerPlayer,
  horizon: number,
  strategy: FantasySquadStrategy,
  basis: FantasyStarterOptimizationBasis = "horizon"
) {
  const baseScore = finiteScore(
    basis === "next" ? consensusNextFantasyPoints(player) : (consensusHorizonFantasyPoints(player, horizon) ?? playerHorizonPoints(player, horizon))
  );
  if (strategy === "balanced" || strategy === "GLOBAL_AUTO") return baseScore;

  if (strategy === "reliable") {
    const rotationRisk = currentRotationRisk(player.rotationRisk);
    if (rotationRisk !== null) {
      const confidence = normalizedReliability(player.forecastConfidence, 1, 0.55);
      return Math.max(0, baseScore * (1 - rotationRisk) * (0.75 + 0.25 * confidence) * (player.priceSource === "SPORTS_RU" ? 1 : 0.96));
    }
    const minutesReliability = normalizedReliability(player.expectedMinutes, 90, 0.55);
    const startReliability = normalizedReliability(player.startProbability, 1, 0.55);
    const confidenceReliability = normalizedReliability(player.forecastConfidence, 1, 0.55);
    const reliability = minutesReliability * 0.45 + startReliability * 0.3 + confidenceReliability * 0.25;
    const riskMultiplier = 1 - Math.min(0.24, (player.forecastRisks?.length ?? 0) * 0.04);
    const sourceMultiplier = player.priceSource === "SPORTS_RU" ? 1 : 0.96;
    // Rotation-risk guard: projected fringe minutes cap the score regardless of
    // headline projections, so reliable squads avoid bench-ball casualties.
    const rotationGuard = Math.min(
      normalizedReliability(player.expectedMinutes, 55, 0.55),
      normalizedReliability(player.startProbability, 0.85, 0.55)
    );
    const floorMultiplier = 0.82 + rotationGuard * 0.18;
    return Math.max(0, baseScore * (0.5 + reliability * 0.5) * riskMultiplier * sourceMultiplier * floorMultiplier);
  }

  const samples = sampleRoundScores(player, Math.max(1, horizon));
  const mean = samples.reduce((total, score) => total + score, 0) / samples.length;
  const ceiling = Math.max(...samples);
  const variance = samples.reduce((total, score) => total + (score - mean) ** 2, 0) / samples.length;
  const volatility = Math.sqrt(variance);
  // Volatility is desirable only up to a point: beyond ~60% of the base it
  // stops signalling upside and starts signalling junk minutes.
  const volatilityBonus = Math.min(volatility * 0.5, baseScore * 0.6);
  return Math.max(0, baseScore + ceiling * 0.35 + volatilityBonus);
}

export type FantasySquadOptimizationInput = {
  maximumTransfers?: number;
  freeTransfers?: number;
  paidTransferPointCost?: number;
  globalStrategy?: GlobalStrategyRequestContext | null;
  transferRound?: FantasyTransferRound;
  transferForecastSource?: TransferSuggestionForecastSource;
  pool: FantasyPlannerPlayer[];
  selections?: FantasySquadSelection[];
  rules: FantasySquadRules;
  horizon: number;
  basis?: FantasyStarterOptimizationBasis;
  strategy?: FantasySquadStrategy;
  excludedPlayerIds?: Iterable<string>;
  minimumBank?: number;
};

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
export function optimizeFantasySquad(input: FantasySquadOptimizationInput): FantasySquadSelection[] | null {
  const now = Date.now();
  if (!input.transferRound || input.selections?.length !== input.rules.squadSize) return optimizeFantasySquadWithScores(input);

  const selectedIds = new Set(input.selections.map(({ playerId }) => playerId));
  const projectedStarterIds = fantasyProjectedStarterIds(input.pool, input.transferRound, now);
  const eligiblePool = input.pool.filter((player) => selectedIds.has(player.playerId) || projectedStarterIds.has(player.playerId));
  const { maximumTransfers, transferForecastSource, horizon } = input;
  const scoringHorizon = transferForecastSource === "FFO" ? 1 : horizon;
  const score = (player: FantasyPlannerPlayer) =>
    fantasySquadStrategyPlayerScore(player, scoringHorizon, input.strategy ?? "balanced", input.basis)
      * fantasyTransferRankingMultiplier(player, scoringHorizon);

  const needsRosterRepair = maximumTransfers !== undefined
    && summarizeFantasySquad(eligiblePool, input.selections, input.rules, input.horizon).violations.length > 0;
  const minimumShortfall = (selections: FantasySquadSelection[]) => projectedStartingShortfall(projectedStartingPositionCounts(
    eligiblePool, new Set(selections.filter((selection) => selection.isStarter).map((selection) => selection.playerId)), projectedStarterIds
  ), input.rules);
  let optimizedWithMoreTransfers: FantasySquadSelection[] | null = null;
  if (maximumTransfers === undefined || maximumTransfers > 3 || needsRosterRepair) {
    const optimized = optimizeFantasySquadWithScores({ ...input, pool: eligiblePool }, score, projectedStarterIds);
    if (optimized && (maximumTransfers === undefined || optimized.filter(({ playerId }) => !selectedIds.has(playerId)).length <= maximumTransfers)) {
      if (minimumShortfall(optimized) === 0) return optimized;
      optimizedWithMoreTransfers = optimized;
    }
  }

  const [plan] = buildTransferPlanSuggestions({
    ...input,
    pool: eligiblePool,
    selections: input.selections,
    horizon: scoringHorizon,
    forecastSource: transferForecastSource,
    transferCount: maximumTransfers ?? 3,
    maximumPlans: 1
  }, now);
  if (optimizedWithMoreTransfers && (!plan?.selections || minimumShortfall(optimizedWithMoreTransfers) <= minimumShortfall(plan.selections))) {
    return optimizedWithMoreTransfers;
  }
  if (plan?.selections) {
    const lineup = plan.selections.filter((selection) => selection.isStarter);
    const captainId = plan.captainPlayerId ?? lineup[0]?.playerId;
    const viceCaptain = lineup.find((selection) => selection.isViceCaptain && selection.playerId !== captainId)
      ?? lineup.find((selection) => selection.playerId !== captainId);
    return plan.selections.map((selection) => ({
      ...selection,
      isCaptain: selection.playerId === captainId,
      isViceCaptain: selection.playerId === viceCaptain?.playerId
    }));
  }
  return optimizeFantasySquadWithScores({ ...input, pool: eligiblePool.filter(({ playerId }) => selectedIds.has(playerId)) }, undefined, projectedStarterIds);
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
export function optimizeFantasySquadWithScores(input: FantasySquadOptimizationInput, scoreOverride?: (player: FantasyPlannerPlayer) => number, projectedStarterIds?: ReadonlySet<string>) {
  const {
    pool,
    selections = [],
    rules,
    horizon,
    basis = "horizon",
    strategy = "balanced",
    excludedPlayerIds = [],
    minimumBank = 0
  } = input;
  const positions = ["GK", "DEF", "MID", "FWD"] as const;
  const targets = positions.map((position) => rules.positionLimits[position]) as PositionCounts;
  if (targets.reduce((total, count) => total + count, 0) !== rules.squadSize) return null;

  const excludedIds = new Set(excludedPlayerIds);
  const existingById = new Map(selections.map((selection) => [selection.playerId, selection]));
  const lockedIds = new Set(selections.filter((selection) => selection.isLocked).map((selection) => selection.playerId));
  const forcedBenchIds = new Set(
    selections.filter((selection) => selection.isLocked && !selection.isStarter).map((selection) => selection.playerId)
  );
  if ([...lockedIds].some((playerId) => excludedIds.has(playerId))) return null;

  const uniquePlayers = new Map<string, FantasyPlannerPlayer>();
  for (const player of pool) {
    if (uniquePlayers.has(player.playerId) || player.positionGroup === "UNK" || !player.teamId || excludedIds.has(player.playerId)) continue;
    if (!Number.isFinite(player.price) || player.price < 0) continue;
    uniquePlayers.set(player.playerId, player);
  }
  if ([...lockedIds].some((playerId) => !uniquePlayers.has(playerId))) return null;

  const budgetUnits = Math.floor((rules.budgetLimit - Math.max(0, minimumBank)) * 10 + 1e-7);
  if (budgetUnits < 0) return null;
  const scorePlayer = scoreOverride ?? ((player: FantasyPlannerPlayer) => fantasySquadStrategyPlayerScore(player, horizon, strategy, basis));
  const optimizerPool = [...uniquePlayers.values()];
  const candidates = optimizerPool.map((player) => ({
    player,
    positionIndex: positions.indexOf(player.positionGroup as (typeof positions)[number]),
    budgetUnits: Math.max(0, Math.round(player.price * 10)),
    score: finiteScore(scorePlayer(player)),
    teamKey: player.teamId ?? `__player_without_team__:${player.playerId}`
  }));
  if (candidates.length < rules.squadSize || candidates.some((candidate) => candidate.positionIndex < 0)) return null;

  const groupedCandidates = new Map<string, OptimizationCandidate[]>();
  for (const candidate of candidates) {
    const group = groupedCandidates.get(candidate.teamKey) ?? [];
    group.push(candidate);
    groupedCandidates.set(candidate.teamKey, group);
  }

  const teamOptions = [...groupedCandidates.values()]
    .map((teamCandidates) => buildTeamOptimizationOptions(teamCandidates, lockedIds, rules.maxPlayersPerTeam, targets, budgetUnits))
    .sort((left, right) => left.length - right.length);
  if (teamOptions.some((options) => options.length === 0)) return null;
  const remainingPositionCapacity = buildRemainingPositionCapacity(teamOptions);

  const playerRanks = new Map(
    candidates.map((candidate) => [candidate.player.playerId, { positionIndex: candidate.positionIndex, score: candidate.score }])
  );
  // Common rules fit a small direct index. Keep a sparse fallback for custom budgets.
  const cells = (encodePositionCounts(targets, targets) + 1) * (budgetUnits + 1);
  const index = Number.isSafeInteger(cells) && cells > 0 && cells <= 1_000_000 ? new Int32Array(cells) : null;
  let groups: SquadOptimizationState[][] = [[{
    counts: [0, 0, 0, 0], budgetUnits: 0, score: 0, path: null,
    keeper: -Infinity, field: []
  }]];

  for (let teamIndex = 0; teamIndex < teamOptions.length; teamIndex += 1) {
    const options = teamOptions[teamIndex].map(option => {
      let keeper = -Infinity;
      const field: number[] = [];
      for (const id of option.playerIds) {
        const rank = playerRanks.get(id);
        if (!rank || forcedBenchIds.has(id)) continue;
        if (rank.positionIndex === 0) keeper = Math.max(keeper, rank.score);
        else field.push(rank.score);
      }
      field.sort((a, b) => b - a);
      return { ...option, keeper, field, positionCode: encodePositionCounts(option.counts, targets) };
    });
    groups = advanceSquadSearch(groups, options, remainingPositionCapacity[teamIndex + 1], targets, budgetUnits, index);
    if (!groups.length) return null;
  }

  // With no teams remaining, the feasibility check admits only the target counts.
  const final = groups[0];
  const best = final[final.length - 1];
  if (!best) return null;
  const bestPlayerIds = optimizationStatePlayerIds(best);
  if (bestPlayerIds.length !== rules.squadSize) return null;

  const selectedPlayers = bestPlayerIds
    .map((playerId) => uniquePlayers.get(playerId))
    .filter((player): player is FantasyPlannerPlayer => Boolean(player))
    .sort(
      (left, right) =>
        fantasyPositionRank(left.positionGroup) - fantasyPositionRank(right.positionGroup) ||
        scorePlayer(right) - scorePlayer(left) ||
        left.name.localeCompare(right.name)
    );
  if (selectedPlayers.length !== rules.squadSize) return null;

  const baseSelections = selectedPlayers.map((player, index) => {
    const existing = existingById.get(player.playerId);
    return {
      ...selectionForPlayer(player, index, existing?.isLocked ? existing.isStarter : false),
      isLocked: existing?.isLocked ?? false
    };
  });
  const optimized = optimizeFantasyStarters({ pool: optimizerPool, selections: baseSelections, rules, horizon, basis, strategy: scoreOverride ? "balanced" : strategy, respectLocks: true, projectedStarterIds }, scoreOverride);
  if (!optimized) return null;

  const starters = optimized
    .filter((selection) => selection.isStarter)
    .sort((left, right) => {
      const leftPlayer = uniquePlayers.get(left.playerId);
      const rightPlayer = uniquePlayers.get(right.playerId);
      return (rightPlayer ? scorePlayer(rightPlayer) : 0) - (leftPlayer ? scorePlayer(leftPlayer) : 0);
    });
  const captainId = starters[0]?.playerId ?? null;
  const viceCaptainId = starters[1]?.playerId ?? null;
  const result = optimized.map((selection) => ({
    ...selection,
    isCaptain: selection.playerId === captainId,
    isViceCaptain: selection.playerId === viceCaptainId,
    purchasePrice: uniquePlayers.get(selection.playerId)?.price ?? selection.purchasePrice
  }));

  return summarizeFantasySquad(optimizerPool, result, rules, horizon).violations.length === 0 ? result : null;
}

type PositionCounts = [number, number, number, number];

type OptimizationCandidate = {
  player: FantasyPlannerPlayer;
  positionIndex: number;
  budgetUnits: number;
  score: number;
  teamKey: string;
};

type TeamOptimizationOption = {
  counts: PositionCounts;
  budgetUnits: number;
  score: number;
  playerIds: string[];
};

type SquadPath = { previous: SquadPath | null; additions: string[] };

type SquadOptimizationState = {
  counts: PositionCounts;
  budgetUnits: number;
  score: number;
  path: SquadPath | null;
  keeper: number;
  field: number[];
};

type StartingXiFormation = Record<Exclude<FantasyPositionGroup, "UNK">, number>;
const startingXiPositions = ["GK", "DEF", "MID", "FWD"] as const;

type StartingXiOptions = {
  forcedStarterIds?: Iterable<string>;
  forcedBenchIds?: Iterable<string>;
  projectedStarterIds?: ReadonlySet<string>;
};

type StartingXi = { ids: Set<string>; score: number; minimumShortfall: number };

function buildTeamOptimizationOptions(
  candidates: OptimizationCandidate[],
  lockedIds: Set<string>,
  maxPlayers: number,
  targets: PositionCounts,
  budgetLimit: number
) {
  const locked = candidates.filter((candidate) => lockedIds.has(candidate.player.playerId));
  if (locked.length > maxPlayers) return [];

  const lockedOption = locked.reduce<TeamOptimizationOption>(
    (option, candidate) => {
      option.counts[candidate.positionIndex] += 1;
      option.budgetUnits += candidate.budgetUnits;
      option.score += candidate.score;
      option.playerIds.push(candidate.player.playerId);
      return option;
    },
    { counts: [0, 0, 0, 0], budgetUnits: 0, score: 0, playerIds: [] }
  );
  if (lockedOption.budgetUnits > budgetLimit || lockedOption.counts.some((count, index) => count > targets[index])) return [];

  const optional = candidates.filter((candidate) => !lockedIds.has(candidate.player.playerId));
  const options = new Map<number, TeamOptimizationOption>();
  const width = budgetLimit + 1;
  const visit = (startIndex: number, option: TeamOptimizationOption) => {
    const key = encodePositionCounts(option.counts, targets) * width + option.budgetUnits;
    const existing = options.get(key);
    if (!existing || option.score > existing.score) {
      options.set(key, {
        counts: [...option.counts] as PositionCounts,
        budgetUnits: option.budgetUnits,
        score: option.score,
        playerIds: [...option.playerIds]
      });
    }
    if (option.playerIds.length >= maxPlayers) return;

    for (let index = startIndex; index < optional.length; index += 1) {
      const candidate = optional[index];
      if (option.counts[candidate.positionIndex] >= targets[candidate.positionIndex]) continue;
      if (option.budgetUnits + candidate.budgetUnits > budgetLimit) continue;
      const score = option.score;
      const cost = option.budgetUnits;
      option.counts[candidate.positionIndex]++;
      option.budgetUnits += candidate.budgetUnits;
      option.playerIds.push(candidate.player.playerId);
      option.score += candidate.score;
      visit(index + 1, option);
      option.score = score;
      option.playerIds.pop();
      option.budgetUnits = cost;
      option.counts[candidate.positionIndex]--;
    }
  };
  visit(0, lockedOption);

  return pruneTeamOptimizationOptions([...options.values()]);
}

function pruneTeamOptimizationOptions(options: TeamOptimizationOption[]) {
  const grouped = new Map<string, TeamOptimizationOption[]>();
  for (const option of options) {
    const key = option.counts.join(":");
    const group = grouped.get(key) ?? [];
    group.push(option);
    grouped.set(key, group);
  }

  const result: TeamOptimizationOption[] = [];
  for (const group of grouped.values()) {
    let bestScore = Number.NEGATIVE_INFINITY;
    const frontier: TeamOptimizationOption[] = [];
    for (const option of group.sort((left, right) => left.budgetUnits - right.budgetUnits || right.score - left.score)) {
      if (option.score <= bestScore) continue;
      bestScore = option.score;
      frontier.push(option);
    }
    result.push(...evenlySampleOptimizationFrontier(frontier, fantasyOptimizerTeamBudgetFrontierLimit));
  }
  return result;
}

function buildRemainingPositionCapacity(teamOptions: TeamOptimizationOption[][]) {
  const remaining = Array.from({ length: teamOptions.length + 1 }, () => [0, 0, 0, 0] as PositionCounts);
  for (let index = teamOptions.length - 1; index >= 0; index -= 1) {
    const teamMaximums = teamOptions[index].reduce<PositionCounts>(
      (maximums, option) => maximums.map((value, positionIndex) => Math.max(value, option.counts[positionIndex])) as PositionCounts,
      [0, 0, 0, 0]
    );
    remaining[index] = addPositionCounts(teamMaximums, remaining[index + 1]);
  }
  return remaining;
}

type RankedTeamOption = TeamOptimizationOption & { keeper: number; field: number[]; positionCode: number };
type BudgetWinner = {
  budgetUnits: number;
  score: number;
  previous: SquadOptimizationState;
  option: RankedTeamOption;
};

// @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking
// A group is one set of position counts in ascending budget order. Check
// feasibility once for the group. Keep the original iteration order for ties.
function advanceSquadSearch(
  groups: SquadOptimizationState[][], options: RankedTeamOption[], remaining: PositionCounts,
  targets: PositionCounts, budget: number, index: Int32Array | null
): SquadOptimizationState[][] {
  const destinations = new Map<number, BudgetWinner[]>();
  const sparse = new Map<number, number>();
  for (const group of groups) {
    const { counts, budgetUnits: cheapest } = group[0];
    const currentCode = encodePositionCounts(counts, targets);
    const feasible = [];
    optionLoop: for (const option of options) {
      if (cheapest + option.budgetUnits > budget) continue;
      for (let i = 0; i < 4; i++) {
        const count = counts[i] + option.counts[i];
        if (count > targets[i] || count + remaining[i] < targets[i]) continue optionLoop;
      }
      const code = currentCode + option.positionCode;
      let winners = destinations.get(code);
      if (!winners) destinations.set(code, winners = []);
      feasible.push({ option, winners, base: code * (budget + 1) });
    }
    for (const state of group) {
      for (const { option, winners, base } of feasible) {
        const cost = state.budgetUnits + option.budgetUnits;
        if (cost > budget) continue;
        const score = rankTransition(state, option);
        const key = base + cost;
        const slot = index ? index[key] : sparse.get(key);
        if (!slot) {
          const position = winners.push({ budgetUnits: cost, score, previous: state, option });
          if (index) index[key] = position;
          else sparse.set(key, position);
        } else {
          const best = winners[slot - 1];
          if (score > best.score) {
            best.score = score;
            best.previous = state;
            best.option = option;
          }
        }
      }
    }
  }

  index?.fill(0);
  const next: SquadOptimizationState[][] = [];
  for (const winners of destinations.values()) {
    let bestScore = -Infinity;
    const frontier: BudgetWinner[] = [];
    for (const win of winners.sort((a, b) => a.budgetUnits - b.budgetUnits)) {
      if (win.score <= bestScore) continue;
      bestScore = win.score;
      frontier.push(win);
    }
    // Allocate the ten field scores and the back pointer only for the
    // retained budgets. A losing transition never holds a copy of the XI.
    if (!frontier.length) continue;
    const retained = evenlySampleOptimizationFrontier(frontier, fantasyOptimizerBudgetFrontierLimit);
    const counts = addPositionCounts(retained[0].previous.counts, retained[0].option.counts);
    next.push(retained.map(({ budgetUnits, score, previous, option }) => {
      const field: number[] = [];
      rankTransition(previous, option, field);
      const path = option.playerIds.length ? { previous: previous.path, additions: option.playerIds } : previous.path;
      return { counts, budgetUnits, score, path,
        keeper: Math.max(previous.keeper, option.keeper), field };
    }));
  }
  return next;
}

// Preserve the exact order of floating point additions, keeper first.
function rankTransition(state: SquadOptimizationState, option: RankedTeamOption, output?: number[]) {
  const keeper = Math.max(state.keeper, option.keeper);
  const a = state.field;
  const b = option.field;
  if (!output && keeper === state.keeper && (!b.length || (a.length === 10 && a[9] >= b[0]))) return state.score;
  let score = keeper === -Infinity ? 0 : keeper;
  const size = Math.min(10, a.length + b.length);
  for (let i = 0, left = 0, right = 0; i < size; i++) {
    const value = right >= b.length || (left < a.length && a[left] >= b[right]) ? a[left++] : b[right++];
    if (output) output.push(value);
    score += value;
  }
  return score;
}

function evenlySampleOptimizationFrontier<T>(frontier: T[], limit: number) {
  if (frontier.length <= limit) return frontier;
  const retained: T[] = [];
  const indices = new Set<number>();
  for (let index = 0; index < limit; index += 1) {
    indices.add(Math.round((index * (frontier.length - 1)) / (limit - 1)));
  }
  for (const index of indices) retained.push(frontier[index]);
  return retained;
}

function encodePositionCounts(counts: PositionCounts, targets: PositionCounts) {
  return (((counts[0] * (targets[1] + 1) + counts[1]) * (targets[2] + 1) + counts[2]) * (targets[3] + 1) + counts[3]);
}

function addPositionCounts(left: PositionCounts, right: PositionCounts): PositionCounts {
  return [left[0] + right[0], left[1] + right[1], left[2] + right[2], left[3] + right[3]];
}

function optimizationStatePlayerIds(state: SquadOptimizationState) {
  const chunks: string[][] = [];
  for (let path = state.path; path; path = path.previous) chunks.push(path.additions);
  return chunks.reverse().flat();
}

function finiteScore(value: number) {
  return Number.isFinite(value) ? value : 0;
}

function normalizedReliability(value: number | null | undefined, scale: number, fallback: number) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value / scale));
}

function selectGreedyMaxFoXi(
  players: FantasyPlannerPlayer[],
  scorePlayer: (player: FantasyPlannerPlayer) => number
) {
  const scoreCache = new Map<string, number>();
  const scoreOf = (player: FantasyPlannerPlayer) => {
    const cached = scoreCache.get(player.playerId);
    if (cached !== undefined) return cached;
    const score = finiteScore(scorePlayer(player));
    scoreCache.set(player.playerId, score);
    return score;
  };
  const goalkeepers = players
    .filter((player) => player.positionGroup === "GK")
    .sort((left, right) => scoreOf(right) - scoreOf(left) || left.playerId.localeCompare(right.playerId));
  const fieldPlayers = players
    .filter((player) => player.positionGroup !== "GK" && player.positionGroup !== "UNK")
    .sort((left, right) => scoreOf(right) - scoreOf(left) || left.playerId.localeCompare(right.playerId));
  const ids = new Set<string>();
  let score = 0;
  const goalkeeper = goalkeepers[0];
  if (goalkeeper) {
    ids.add(goalkeeper.playerId);
    score += scoreOf(goalkeeper);
  }
  for (const player of fieldPlayers.slice(0, 10)) {
    ids.add(player.playerId);
    score += scoreOf(player);
  }
  return ids.size > 0 ? { ids, score, minimumShortfall: 0 } : null;
}

function legalStartingFormations(rules: FantasySquadRules): StartingXiFormation[] {
  const formations: StartingXiFormation[] = [];
  for (let def = rules.starterPositionLimits.DEF.min; def <= rules.starterPositionLimits.DEF.max; def += 1) {
    for (let mid = rules.starterPositionLimits.MID.min; mid <= rules.starterPositionLimits.MID.max; mid += 1) {
      for (let fwd = rules.starterPositionLimits.FWD.min; fwd <= rules.starterPositionLimits.FWD.max; fwd += 1) {
        if (def + mid + fwd !== rules.starterSize - 1) continue;
        formations.push({ GK: 1, DEF: def, MID: mid, FWD: fwd });
      }
    }
  }
  return formations;
}

export function maximumStartingXiScore(
  players: FantasyPlannerPlayer[],
  rules: FantasySquadRules,
  scorePlayer: (player: FantasyPlannerPlayer) => number,
  options?: StartingXiOptions
) {
  return selectMaximumStartingXi(players, rules, scorePlayer, options)?.score ?? 0;
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
function selectMaximumStartingXi(
  players: FantasyPlannerPlayer[],
  rules: FantasySquadRules,
  scorePlayer: (player: FantasyPlannerPlayer) => number,
  options?: StartingXiOptions
): StartingXi | null {
  const forcedStarterIds = new Set(options?.forcedStarterIds ?? []);
  const forcedBenchIds = new Set(options?.forcedBenchIds ?? []);
  const projectedStarterIds = options?.projectedStarterIds;
  const scoreCache = new Map<string, number>();
  const scoreOf = (player: FantasyPlannerPlayer) => {
    const cached = scoreCache.get(player.playerId);
    if (cached !== undefined) return cached;
    const score = finiteScore(scorePlayer(player));
    scoreCache.set(player.playerId, score);
    return score;
  };

  const byPosition: Record<Exclude<FantasyPositionGroup, "UNK">, FantasyPlannerPlayer[]> = {
    GK: [],
    DEF: [],
    MID: [],
    FWD: []
  };
  for (const player of players) {
    if (player.positionGroup === "UNK" || forcedBenchIds.has(player.playerId)) continue;
    byPosition[player.positionGroup].push(player);
  }
  const choices = new Map<string, { players: FantasyPlannerPlayer[]; score: number; minimumShortfall: number }>();
  for (const position of startingXiPositions) {
    byPosition[position].sort((left, right) => scoreOf(right) - scoreOf(left) || left.playerId.localeCompare(right.playerId));
    const forced = byPosition[position].filter((player) => forcedStarterIds.has(player.playerId));
    const rest = byPosition[position].filter((player) => !forcedStarterIds.has(player.playerId));
    const { min, max } = rules.starterPositionLimits[position];
    const forcedProjected = projectedStarterIds ? forced.filter((player) => projectedStarterIds.has(player.playerId)).length : 0;
    const needed = projectedStarterIds ? Math.max(0, min - forcedProjected) : 0;
    const required = needed ? rest.filter((player) => projectedStarterIds!.has(player.playerId)).slice(0, needed) : [];
    const ranked = required.length > 0 ? [...required, ...rest.filter((player) => !required.includes(player))] : rest;
    for (let count = Math.max(min, forced.length); count <= Math.min(max, byPosition[position].length); count += 1) {
      const slots = count - forced.length;
      const picked = [...forced, ...ranked.slice(0, slots)];
      choices.set(`${position}:${count}`, {
        players: picked,
        score: picked.reduce((sum, player) => sum + scoreOf(player), 0),
        minimumShortfall: needed - Math.min(required.length, slots)
      });
    }
  }

  let best: StartingXi | null = null;
  for (const formation of legalStartingFormations(rules)) {
    const groups = startingXiPositions.map((position) => choices.get(`${position}:${formation[position]}`));
    if (groups.some((group) => group === undefined)) continue;
    const score = groups.reduce((sum, group) => sum + group!.score, 0);
    const minimumShortfall = groups.reduce((sum, group) => sum + group!.minimumShortfall, 0);
    if (best && (minimumShortfall > best.minimumShortfall || (minimumShortfall === best.minimumShortfall && score <= best.score))) continue;
    const ids = new Set(groups.flatMap((group) => group!.players.map((player) => player.playerId)));
    if (ids.size === rules.starterSize) best = { ids, score, minimumShortfall };
  }
  if (best || projectedStarterIds) return best;

  const ids = new Set<string>();
  let score = 0;
  const goalkeeper = byPosition.GK[0];
  if (goalkeeper) {
    ids.add(goalkeeper.playerId);
    score += scoreOf(goalkeeper);
  }
  const fieldCounts: Record<Exclude<FantasyPositionGroup, "GK" | "UNK">, number> = { DEF: 0, MID: 0, FWD: 0 };
  const fieldPlayers = [...byPosition.DEF, ...byPosition.MID, ...byPosition.FWD].sort(
    (left, right) => scoreOf(right) - scoreOf(left) || left.playerId.localeCompare(right.playerId)
  );
  for (const player of fieldPlayers) {
    if (ids.size >= rules.starterSize) break;
    if (player.positionGroup === "GK" || player.positionGroup === "UNK") continue;
    if (fieldCounts[player.positionGroup] >= rules.starterPositionLimits[player.positionGroup].max) continue;
    fieldCounts[player.positionGroup] += 1;
    ids.add(player.playerId);
    score += scoreOf(player);
  }
  return ids.size > 0 ? { ids, score, minimumShortfall: 0 } : null;
}

export function projectedStartingPositionCounts(players: FantasyPlannerPlayer[], starterIds: ReadonlySet<string>, projectedStarterIds: ReadonlySet<string>): StartingXiFormation {
  const counts: StartingXiFormation = { GK: 0, DEF: 0, MID: 0, FWD: 0 };
  for (const player of players) {
    if (player.positionGroup !== "UNK" && starterIds.has(player.playerId) && projectedStarterIds.has(player.playerId)) {
      counts[player.positionGroup] += 1;
    }
  }
  return counts;
}

export function projectedStartingShortfall(counts: StartingXiFormation, rules: FantasySquadRules) {
  return startingXiPositions.reduce((sum, position) => sum + Math.max(0, rules.starterPositionLimits[position].min - counts[position]), 0);
}

export function describeStartingPositionRepairs(before: StartingXiFormation, after: StartingXiFormation, rules: FantasySquadRules) {
  return startingXiPositions.flatMap((position) => {
    const minimum = rules.starterPositionLimits[position].min;
    return before[position] < minimum && after[position] > before[position]
      ? [{ position, before: before[position], after: after[position], minimum }]
      : [];
  });
}

export function optimizeFantasyStarters(input: {
  globalStrategy?: GlobalStrategyRequestContext | null;
  pool: FantasyPlannerPlayer[];
  selections: FantasySquadSelection[];
  rules: FantasySquadRules;
  horizon: number;
  basis?: FantasyStarterOptimizationBasis;
  strategy?: FantasySquadStrategy;
  respectLocks?: boolean;
  projectedStarterIds?: ReadonlySet<string>;
}, scoreOverride?: (player: FantasyPlannerPlayer) => number): FantasySquadSelection[] | null {
  const { pool, selections, rules, horizon, basis = "horizon", strategy = "balanced", respectLocks = true } = input;
  const playersById = new Map(pool.map((player) => [player.playerId, player]));
  const selectedPairs = selections
    .map((selection) => {
      const player = playersById.get(selection.playerId);
      return player ? { selection, player } : null;
    })
    .filter((pair): pair is { selection: FantasySquadSelection; player: FantasyPlannerPlayer } => Boolean(pair))
    .filter((pair) => pair.player.positionGroup !== "UNK");

  if (selectedPairs.length < rules.starterSize) return null;

  const scorePlayer = scoreOverride ?? ((player: FantasyPlannerPlayer) => fantasySquadStrategyPlayerScore(player, horizon, strategy, basis));
  const forcedStarterIds = new Set(
    selectedPairs
      .filter((pair) => respectLocks && pair.selection.isLocked && pair.selection.isStarter)
      .map((pair) => pair.player.playerId)
  );
  const forcedBenchIds = new Set(
    selectedPairs
      .filter((pair) => respectLocks && pair.selection.isLocked && !pair.selection.isStarter)
      .map((pair) => pair.player.playerId)
  );
  const best = selectMaximumStartingXi(
    selectedPairs.map((pair) => pair.player),
    rules,
    scorePlayer,
    { forcedStarterIds, forcedBenchIds, projectedStarterIds: input.projectedStarterIds }
  );
  if (!best || best.ids.size !== rules.starterSize) return null;

  const optimized = selections.map((selection) => ({ ...selection, isStarter: best.ids.has(selection.playerId) }));
  if (summarizeFantasySquad(pool, optimized, rules, horizon).violations.length > 0) return null;
  return optimized;
}

export function buildTransferSuggestions(input: {
  pool: FantasyPlannerPlayer[];
  selections: FantasySquadSelection[];
  rules: FantasySquadRules;
  horizon: number;
  transferCount: number;
}) {
  const { pool, selections, rules, horizon, transferCount } = input;
  if (transferCount <= 0) return [];

  const selectedIds = new Set(selections.map((selection) => selection.playerId));
  const playersById = new Map(pool.map((player) => [player.playerId, player]));
  const lockedIds = new Set(selections.filter((selection) => selection.isLocked).map((selection) => selection.playerId));
  const selectedPlayers = selections.map((selection) => playersById.get(selection.playerId)).filter((player): player is FantasyPlannerPlayer => Boolean(player));
  const suggestions: TransferSuggestion[] = [];

  for (const outPlayer of selectedPlayers) {
    if (lockedIds.has(outPlayer.playerId)) continue;

    const remainingSelections = selections.filter((selection) => selection.playerId !== outPlayer.playerId);
    for (const inPlayer of pool) {
      if (selectedIds.has(inPlayer.playerId)) continue;
      if (inPlayer.positionGroup !== outPlayer.positionGroup) continue;

      const outSelection = selections.find((selection) => selection.playerId === outPlayer.playerId);
      const nextSelections = [
        ...remainingSelections,
        selectionForPlayer(inPlayer, outPlayerIndex(selections, outPlayer.playerId), outSelection?.isStarter ?? true)
      ];
      if (summarizeFantasySquad(pool, nextSelections, rules, horizon).violations.length > 0) continue;

      const nextDelta = roundFantasyValue(nextFantasyPoints(inPlayer) - nextFantasyPoints(outPlayer));
      const horizonDelta = roundFantasyValue(playerHorizonPoints(inPlayer, horizon) - playerHorizonPoints(outPlayer, horizon));
      if (nextDelta <= 0 || horizonDelta < 0) continue;

      const priceDelta = roundFantasyValue(inPlayer.price - outPlayer.price);
      const score = roundFantasyValue(nextDelta * 1.8 + horizonDelta + Math.max(0, -priceDelta) * 0.15);
      suggestions.push({
        outPlayerId: outPlayer.playerId,
        inPlayerId: inPlayer.playerId,
        outName: outPlayer.name,
        inName: inPlayer.name,
        positionGroup: outPlayer.positionGroup,
        outTeamName: outPlayer.teamName,
        inTeamName: inPlayer.teamName,
        priceDelta,
        nextDelta,
        horizonDelta,
        score
      });
    }
  }

  const usedOut = new Set<string>();
  const usedIn = new Set<string>();
  const result: TransferSuggestion[] = [];
  for (const suggestion of suggestions.sort((left, right) => right.score - left.score)) {
    if (usedOut.has(suggestion.outPlayerId) || usedIn.has(suggestion.inPlayerId)) continue;
    result.push(suggestion);
    usedOut.add(suggestion.outPlayerId);
    usedIn.add(suggestion.inPlayerId);
    if (result.length >= transferCount) break;
  }

  return result;
}

export type FantasyTransferPlanInput = {
  strategy?: FantasySquadStrategy;
  globalStrategy?: GlobalStrategyRequestContext | null;
  transferRound?: FantasyTransferRound;
  pool: FantasyPlannerPlayer[];
  selections: FantasySquadSelection[];
  rules: FantasySquadRules;
  horizon: number;
  forecastSource?: TransferSuggestionForecastSource;
  transferCount: number;
  maximumPlans?: number;
  acceptSelections?: (selections: FantasySquadSelection[]) => boolean;
  freeTransfers?: number | null;
  paidTransferPointCost?: number | null;
};

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
export function buildTransferPlanSuggestions(input: FantasyTransferPlanInput, now = Date.now()): TransferPlanSuggestion[] {
  const { pool, selections, rules, horizon } = input;
  const forecastSource = input.forecastSource ?? "FO";
  const maximumPlans = Math.max(1, Math.min(12, Math.floor(input.maximumPlans ?? 6)));
  const maximumMoves = Math.min(3, Math.max(0, Math.floor(input.transferCount)));
  if (maximumMoves === 0 || selections.length === 0) return [];

  const currentSummary = summarizeFantasySquad(pool, selections, rules, horizon);
  const playersById = new Map(pool.map(player => [player.playerId, player]));
  const currentPlayers = selectedPlannerPlayers(playersById, selections);
  const projectedStarterIds = fantasyProjectedStarterIds(pool, input.transferRound, now);
  const formation = currentPlayers.length === rules.squadSize ? {
    rules,
    options: {
      projectedStarterIds,
      forcedStarterIds: selections.filter((selection) => selection.isLocked && selection.isStarter).map((selection) => selection.playerId),
      forcedBenchIds: selections.filter((selection) => selection.isLocked && !selection.isStarter).map((selection) => selection.playerId)
    }
  } : null;
  const altComparisons = new Map<string, FantasyPlannerPlayer>();
  if (forecastSource === "ALT") {
    for (const player of currentPlayers) {
      if (player.isProviderPlaceholder) continue;
      const comparison = withAltTransferComparisonForecast(player);
      if (comparison !== player) altComparisons.set(player.playerId, comparison);
    }
  }
  const forecastByPlayerId = new Map([...playersById.values()].map((player) => {
    const comparison = altComparisons.get(player.playerId) ?? player;
    return [player.playerId, {
      round1: playerForecastForRounds(comparison, forecastSource, 1),
      round3: playerForecastForRounds(comparison, forecastSource, 3),
      round5: playerForecastForRounds(comparison, forecastSource, 5),
      horizon: playerForecastForRounds(comparison, forecastSource, horizon)
    }];
  }));
  const rankingFactors = new Map(pool.map((player) => [player.playerId, fantasyTransferRankingFactors(player, horizon)]));
  const matchupScores = new Map(pool.filter((player) => player.priceSource === "SPORTS_RU").map((player) => [
    player.playerId,
    Math.max(0, transferForecastScore(forecastByPlayerId.get(player.playerId)!)) * (rankingFactors.get(player.playerId)!.matchup - 1)
  ]));
  const currentLineup = lineupForecastBreakdown(currentPlayers, forecastByPlayerId, altComparisons, formation, matchupScores);
  if (!currentLineup) return [];
  const currentStarts = projectedStartingPositionCounts(currentPlayers, currentLineup.starterIds, projectedStarterIds);
  const needsStart = (position: FantasyPositionGroup) => formation !== null && position !== "UNK" && currentStarts[position] < rules.starterPositionLimits[position].min;
  const canReplaceMissingStart = (player: FantasyPlannerPlayer) => needsStart(player.positionGroup) && !projectedStarterIds.has(player.playerId);
  const validationContext: TransferPlanValidationContext | null =
    currentSummary.violations.length === 0
      ? {
          spent: currentSummary.spent,
          byTeam: currentSummary.byTeam
        }
      : null;

  const selectedIds = new Set(selections.map((selection) => selection.playerId));
  const outgoing = selections
    .filter((selection) => !selection.isLocked)
    .map((selection) => {
      const player = playersById.get(selection.playerId);
      return player ? { selection, player } : null;
    })
    .filter((pair): pair is { selection: FantasySquadSelection; player: FantasyPlannerPlayer } => Boolean(pair))
    .filter((pair) => {
      const comparison = altComparisons.get(pair.player.playerId) ?? pair.player;
      const canFillMissingStart = canReplaceMissingStart(pair.player);
      if (!canFillMissingStart && !hasTransferSuggestionForecast(comparison, forecastSource, horizon)) return false;
      if (pair.player.positionGroup !== "GK") return true;

      // Prefer an existing keeper who can start. A keeper transfer can restore
      // missing coverage even when the incumbent has projected points.
      return canFillMissingStart || (pair.selection.isStarter && transferSuggestionForecastNextPoints(pair.player, forecastSource) === 0);
    })
    .sort((left, right) => Number(canReplaceMissingStart(right.player)) - Number(canReplaceMissingStart(left.player)));
  const incomingCandidates = [...playersById.values()].filter((player) =>
    !selectedIds.has(player.playerId)
    && projectedStarterIds.has(player.playerId)
    && hasTransferSuggestionForecast(player, forecastSource, horizon)
  );
  const rankingMultipliers = new Map(incomingCandidates.map((player) => {
    const { ownership, historicalOwnership, matchup } = rankingFactors.get(player.playerId)!;
    return [player.playerId, ownership * historicalOwnership * (player.priceSource === "SPORTS_RU" ? 1 : matchup)];
  }));
  const candidatesByPosition = new Map<FantasyPositionGroup, FantasyPlannerPlayer[]>();
  for (const position of ["GK", "DEF", "MID", "FWD"] as const) {
    const ranked = incomingCandidates
      .filter((player) => player.positionGroup === position)
      .map((player) => {
        const { ownership, historicalOwnership, matchup } = rankingFactors.get(player.playerId)!;
        return { player, score: transferCandidateScore(player, horizon, forecastSource, ownership * historicalOwnership * matchup) };
      })
      .sort((left, right) => right.score - left.score || left.player.price - right.player.price || left.player.playerId.localeCompare(right.player.playerId));
    const options = ranked.slice(0, 8);
    if (needsStart(position)) {
      options.push(...ranked.slice(8).sort((left, right) => left.player.price - right.player.price || right.score - left.score).slice(0, 3));
    }
    candidatesByPosition.set(position, options.map(({ player }) => player));
  }

  const retained: TransferPlanSuggestion[] = [];
  const seen = new Set<string>();
  const budgetAlternatives = new Map<string, TransferPlanSuggestion[]>();
  let evaluated = 0;
  const evaluationLimit = 120_000;

  for (let moveCount = 1; moveCount <= Math.min(maximumMoves, outgoing.length); moveCount += 1) {
    for (const outgoingSet of combinations(outgoing, moveCount)) {
      const incomingSets = outgoingSet.map((pair) => candidatesByPosition.get(pair.player.positionGroup) ?? []);
      if (incomingSets.some((values) => values.length === 0)) continue;

      visitIncomingCombinations(incomingSets, 0, [], new Set(), (incoming) => {
        if (evaluated >= evaluationLimit) return false;
        evaluated += 1;
        const plan = evaluateTransferPlan({
          pool,
          playersById,
          forecastByPlayerId,
          matchupScores,
          altComparisons,
          formation,
          acceptSelections: input.acceptSelections,
          selections,
          rules,
          horizon,
          forecastSource,
          outgoing: outgoingSet,
          incoming,
          rankingMultipliers,
          validationContext,
          currentSpent: currentSummary.spent,
          currentLineup,
          freeTransfers: input.freeTransfers,
          paidTransferPointCost: input.paidTransferPointCost
        });
        if (!plan || seen.has(plan.id)) return true;
        seen.add(plan.id);
        if (maximumPlans > 1) {
          const budgetKey = `${moveCount}:${plan.squadCostAfter}`;
          const bucket = budgetAlternatives.get(budgetKey) ?? [];
          const incomingKey = transferPlanIncomingKey(plan);
          const sameIncoming = bucket.findIndex((previous) => transferPlanIncomingKey(previous) === incomingKey);
          if (sameIncoming < 0) {
            retainBestTransferPlan(bucket, plan, maximumPlans);
          } else if (compareTransferPlans(plan, bucket[sameIncoming]) < 0) {
            bucket[sameIncoming] = plan;
          }
          budgetAlternatives.set(budgetKey, bucket);
        }
        retainBestTransferPlan(retained, plan, maximumPlans * 12);
        return true;
      });
      if (evaluated >= evaluationLimit) break;
    }
    if (evaluated >= evaluationLimit) break;
  }

  const candidates = [...new Set([...retained, ...[...budgetAlternatives.values()].flat()])].sort(compareTransferPlans);
  return selectTransferPlanAlternatives(candidates, maximumPlans).map((plan) => {
    const next = plan.selections!;
    const nextPlayers = selectedPlannerPlayers(playersById, next);
    const lineup = formation ? selectedPlannerPlayers(playersById, next.filter((selection) => selection.isStarter)) : nextPlayers;
    const nextStarts = plan.projectedStartingSlotsGained ? projectedStartingPositionCounts(
      lineup, new Set(lineup.map((player) => player.playerId)), projectedStarterIds
    ) : null;
    return {
      ...plan,
      ...(nextStarts ? { startingPositionRepairs: describeStartingPositionRepairs(currentStarts, nextStarts, rules) } : {}),
      captainPlayerId: transferPlanCaptainPlayerId(lineup, forecastSource, horizon)
    };
  });
}

type TransferPlanValidationContext = {
  spent: number;
  byTeam: Record<string, number>;
};

type LineupForecastBreakdown = {
  round1: number | null;
  round3: number | null;
  round5: number | null;
  horizon: number | null;
};

type TransferLineupFormation = { rules: FantasySquadRules; options: StartingXiOptions };
type TransferLineupForecast = LineupForecastBreakdown & { starterIds: ReadonlySet<string>; minimumShortfall: number; usesFoForMissingAlt: boolean; matchupScore: number };

function transferForecastScore(forecast: LineupForecastBreakdown) {
  return (forecast.horizon ?? 0) + (forecast.round1 ?? 0) * 0.7 + (forecast.round3 ?? 0) * 0.15 + (forecast.round5 ?? 0) * 0.08;
}

function evaluateTransferPlan(input: {
  pool: FantasyPlannerPlayer[];
  playersById: ReadonlyMap<string, FantasyPlannerPlayer>;
  forecastByPlayerId: ReadonlyMap<string, LineupForecastBreakdown>;
  matchupScores: ReadonlyMap<string, number>;
  altComparisons: ReadonlyMap<string, FantasyPlannerPlayer>;
  formation: TransferLineupFormation | null;
  acceptSelections?: (selections: FantasySquadSelection[]) => boolean;
  selections: FantasySquadSelection[];
  rules: FantasySquadRules;
  horizon: number;
  forecastSource: TransferSuggestionForecastSource;
  outgoing: Array<{ selection: FantasySquadSelection; player: FantasyPlannerPlayer }>;
  incoming: FantasyPlannerPlayer[];
  rankingMultipliers: ReadonlyMap<string, number>;
  validationContext: TransferPlanValidationContext | null;
  currentSpent: number;
  currentLineup: TransferLineupForecast;
  freeTransfers?: number | null;
  paidTransferPointCost?: number | null;
}): TransferPlanSuggestion | null {
  if (input.validationContext && !transferPlanFitsValidatedSquad(input.validationContext, input.outgoing, input.incoming, input.rules)) return null;
  const replacementByOutgoingId = new Map(input.outgoing.map((pair, index) => [pair.player.playerId, input.incoming[index]]));
  const nextRoster = input.selections.map((selection) => {
    const incoming = replacementByOutgoingId.get(selection.playerId);
    return incoming
      ? {
          ...selection,
          playerId: incoming.playerId,
          purchasePrice: incoming.price,
          isLocked: false
        }
      : selection;
  });
  const priceDelta = roundFantasyValue(
    input.incoming.reduce((total, player) => total + player.price, 0) - input.outgoing.reduce((total, pair) => total + pair.player.price, 0)
  );
  const squadCostAfter = roundFantasyValue(input.currentSpent + priceDelta);
  if (squadCostAfter > input.rules.budgetLimit) return null;
  const bankAfter = roundFantasyValue(input.rules.budgetLimit - squadCostAfter);

  const nextPlayers = selectedPlannerPlayers(input.playersById, nextRoster);
  const nextLineup = lineupForecastBreakdown(nextPlayers, input.forecastByPlayerId, input.altComparisons, input.formation, input.matchupScores);
  if (!nextLineup) return null;
  const startingSlotsGained = input.currentLineup.minimumShortfall - nextLineup.minimumShortfall;
  if (startingSlotsGained < 0) return null;
  const round1Delta = lineupBreakdownDelta(nextLineup.round1, input.currentLineup.round1);
  const round3Delta = lineupBreakdownDelta(nextLineup.round3, input.currentLineup.round3);
  const round5Delta = lineupBreakdownDelta(nextLineup.round5, input.currentLineup.round5);
  const horizonDelta = lineupBreakdownDelta(nextLineup.horizon, input.currentLineup.horizon);
  if (!startingSlotsGained && (round1Delta === null || horizonDelta === null || (horizonDelta <= 0 && round1Delta <= 0 && (round3Delta ?? 0) <= 0 && (round5Delta ?? 0) <= 0))) return null;
  const nextSelections = input.formation ? nextRoster.map((selection) => {
    const isStarter = nextLineup.starterIds.has(selection.playerId);
    return { ...selection, isStarter, isCaptain: isStarter && selection.isCaptain, isViceCaptain: isStarter && selection.isViceCaptain };
  }) : nextRoster;
  if (!input.validationContext && summarizeFantasySquad(input.pool, nextSelections, input.rules, input.horizon).violations.length > 0) return null;
  if (input.acceptSelections && !input.acceptSelections(nextSelections)) return null;

  const moves: TransferPlanMove[] = [];
  for (const [index, pair] of input.outgoing.entries()) {
    const incoming = input.incoming[index];
    const comparison = input.altComparisons.get(pair.player.playerId) ?? pair.player;
    const moveRound1Delta = transferSuggestionRoundDelta(incoming, comparison, input.forecastSource, 1);
    if (moveRound1Delta === null && !startingSlotsGained) return null;
    moves.push({
      outPlayerId: pair.player.playerId,
      inPlayerId: incoming.playerId,
      outName: pair.player.name,
      inName: incoming.name,
      positionGroup: pair.player.positionGroup,
      outTeamName: pair.player.teamName,
      inTeamName: incoming.teamName,
      priceDelta: roundFantasyValue(incoming.price - pair.player.price),
      round1Delta: moveRound1Delta,
      round3Delta: transferSuggestionRoundDelta(incoming, comparison, input.forecastSource, 3),
      round5Delta: transferSuggestionRoundDelta(incoming, comparison, input.forecastSource, 5)
    });
  }

  const priorityReplacementCount = input.outgoing.filter((pair) => isPriorityTransferReplacement(pair, input.forecastSource)).length;
  const transferCostConfigured = isNonNegativeInteger(input.freeTransfers) && isNonNegativeNumber(input.paidTransferPointCost);
  const paidTransferLoss = transferCostConfigured
    ? roundFantasyValue(Math.max(0, moves.length - (input.freeTransfers ?? 0)) * (input.paidTransferPointCost ?? 0))
    : null;
  const netHorizonDelta = paidTransferLoss === null || horizonDelta === null ? null : roundFantasyValue(horizonDelta - paidTransferLoss);
  if ((paidTransferLoss ?? 0) > 0 && (netHorizonDelta ?? 0) <= 0) return null;
  if (!startingSlotsGained && netHorizonDelta !== null && netHorizonDelta <= 0) return null;

  const risks = transferPlanRisks(input.incoming, moves, paidTransferLoss, input.forecastSource);
  // Cross-model agreement: when an independent forecast (the user's ALT
  // formula) moves the same direction as the selected source, the plan is far
  // less likely to be single-model noise.
  let agreementBonus = 0;
  if (input.forecastSource !== "ALT" && input.forecastSource !== "FFO") {
    const altMoves = input.outgoing.map((pair, index) =>
      transferSuggestionRoundDelta(input.incoming[index], pair.player, "ALT", Math.min(3, input.horizon))
    );
    if (!altMoves.some((delta) => delta === null)) {
      const altNet = altMoves.reduce<number>((total, delta) => total + (delta ?? 0), 0);
      if (horizonDelta !== null && Math.abs(altNet) >= 0.5 && Math.sign(altNet) === Math.sign(horizonDelta)) {
        agreementBonus = 0.15 * Math.min(1, Math.abs(altNet) / 3);
      }
    }
  }
  const differentialPick = input.incoming.some(
    (player) => validFantasyOwnership(player.ownershipPercent) && player.ownershipPercent < 15 && (player.forecastConfidence ?? 0) >= 0.6
  );
  const planMultiplier = input.incoming.reduce((total, player) =>
    total + (input.rankingMultipliers.get(player.playerId) ?? 1), 0
  ) / input.incoming.length;
  const usesFoForMissingAlt = input.currentLineup.usesFoForMissingAlt || nextLineup.usesFoForMissingAlt
    || (input.altComparisons.size > 0 && input.outgoing.some(({ player }) => input.altComparisons.has(player.playerId)));
  const comparisonSource = usesFoForMissingAlt ? "ALT/FO" : input.forecastSource;
  const reason = horizonDelta === null
    ? "Fills a required starting position with a projected starter."
    : `${comparisonSource} projected gain ${signedFantasyValue(horizonDelta)} over ${input.horizon} round${input.horizon === 1 ? "" : "s"}${priceDelta <= 0 ? ` while saving ${roundFantasyValue(-priceDelta)}` : ""}${differentialPick ? "; includes a low-owned differential pick" : ""}`;
  const forecastScore = transferForecastScore({ horizon: netHorizonDelta ?? horizonDelta, round1: round1Delta, round3: round3Delta, round5: round5Delta });
  const score = forecastScore + Math.max(0, forecastScore) * (planMultiplier - 1)
      + nextLineup.matchupScore - input.currentLineup.matchupScore
      + Math.max(0, -priceDelta) * 0.05
      - risks.length * 0.05
      + agreementBonus;
  const id = (input.formation ? nextRoster.map((selection) => selection.playerId) : moves
    .map((move) => `${move.outPlayerId}>${move.inPlayerId}`)
  )
    .sort()
    .join("|");

  return {
    selections: nextSelections,
    id: `${input.forecastSource}:${id}`,
    forecastSource: input.forecastSource,
    ...(usesFoForMissingAlt ? { usesFoForMissingAlt: true } : {}),
    moves,
    transferCount: moves.length,
    priorityReplacementCount,
    ...(startingSlotsGained ? { projectedStartingSlotsGained: startingSlotsGained } : {}),
    captainPlayerId: null,
    priceDelta,
    squadCostAfter,
    bankAfter,
    round1Delta,
    round3Delta,
    round5Delta,
    horizonDelta,
    paidTransferLoss,
    netHorizonDelta,
    reason,
    risks,
    score
  };
}

function isPriorityTransferReplacement(
  pair: { selection: FantasySquadSelection; player: FantasyPlannerPlayer },
  forecastSource: TransferSuggestionForecastSource
) {
  return pair.selection.isStarter
    && pair.player.positionGroup !== "GK"
    && transferSuggestionForecastNextPoints(pair.player, forecastSource) === 0;
}

function selectedPlannerPlayers(playersById: ReadonlyMap<string, FantasyPlannerPlayer>, selections: FantasySquadSelection[]) {
  return selections
    .map((selection) => playersById.get(selection.playerId))
    .filter((player): player is FantasyPlannerPlayer => Boolean(player));
}

/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
function withAltTransferComparisonForecast(player: FantasyPlannerPlayer) {
  const rounds = Math.max(player.alternativeRoundPoints?.length ?? 0, player.roundPoints.length, 1);
  let usedFo = false;
  const comparison = Array.from({ length: rounds }, (_, round) => {
    const alternative = finiteTransferForecast(round === 0 ? nextAlternativeFantasyPoints(player) : player.alternativeRoundPoints?.[round]);
    if (alternative !== null) return alternative;
    const primary = finiteTransferForecast(player.roundPoints[round] ?? (round === 0 ? player.predictedFp : null));
    usedFo ||= primary !== null;
    return primary;
  });
  return usedFo ? { ...player, alternativeRoundPoints: comparison } : player;
}

function playerForecastForRounds(
  player: FantasyPlannerPlayer,
  forecastSource: TransferSuggestionForecastSource,
  rounds: number
) {
  if (forecastSource === "FFO") {
    return rounds === 1 ? transferSuggestionForecastNextPoints(player, forecastSource) : null;
  }
  if (forecastSource === "ALT") return playerAlternativeHorizonPoints(player, rounds);
  if (rounds === 1) return transferSuggestionForecastNextPoints(player, forecastSource);
  return sumCompleteRoundForecasts(player.roundPoints, rounds);
}

function sumXiForecast(
  players: FantasyPlannerPlayer[],
  xiIds: Set<string>,
  forecastByPlayerId: ReadonlyMap<string, LineupForecastBreakdown>,
  column: keyof LineupForecastBreakdown
) {
  let total = 0;
  for (const player of players) {
    if (!xiIds.has(player.playerId)) continue;
    const points = forecastByPlayerId.get(player.playerId)?.[column];
    if (points == null || !Number.isFinite(points)) return null;
    total += points;
  }
  return roundFantasyValue(total);
}

function lineupForecastBreakdown(
  players: FantasyPlannerPlayer[],
  forecastByPlayerId: ReadonlyMap<string, LineupForecastBreakdown>,
  altComparisons: ReadonlyMap<string, FantasyPlannerPlayer>,
  formation: TransferLineupFormation | null,
  matchupScores: ReadonlyMap<string, number>
): TransferLineupForecast | null {
  const scorePlayer = (player: FantasyPlannerPlayer) => forecastByPlayerId.get(player.playerId)?.round1 ?? Number.NEGATIVE_INFINITY;
  const xi = formation ? selectMaximumStartingXi(players, formation.rules, scorePlayer, formation.options) : selectGreedyMaxFoXi(players, scorePlayer);
  if (formation && !xi) return null;
  if (!xi || xi.ids.size === 0) {
    return { starterIds: new Set(), minimumShortfall: 0, round1: 0, round3: 0, round5: 0, horizon: 0, usesFoForMissingAlt: false, matchupScore: 0 };
  }
  let matchupScore = 0;
  if (matchupScores.size) {
    for (const id of xi.ids) matchupScore += matchupScores.get(id) ?? 0;
  }
  return {
    starterIds: xi.ids,
    matchupScore,
    minimumShortfall: xi.minimumShortfall,
    usesFoForMissingAlt: altComparisons.size > 0 && [...xi.ids].some(id => altComparisons.has(id)),
    round1: sumXiForecast(players, xi.ids, forecastByPlayerId, "round1"),
    round3: sumXiForecast(players, xi.ids, forecastByPlayerId, "round3"),
    round5: sumXiForecast(players, xi.ids, forecastByPlayerId, "round5"),
    horizon: sumXiForecast(players, xi.ids, forecastByPlayerId, "horizon")
  };
}

function lineupBreakdownDelta(nextTotal: number | null, currentTotal: number | null) {
  if (nextTotal === null || currentTotal === null) return null;
  return roundFantasyValue(nextTotal - currentTotal);
}

function transferPlanCaptainPlayerId(
  players: FantasyPlannerPlayer[],
  forecastSource: TransferSuggestionForecastSource,
  horizon: number
) {
  const xi = selectGreedyMaxFoXi(
    players,
    (player) => transferSuggestionForecastNextPoints(player, forecastSource) ?? Number.NEGATIVE_INFINITY
  );
  if (!xi) return null;
  let best: { playerId: string; nextPoints: number; upsideKey: number } | null = null;

  for (const player of players) {
    if (!xi.ids.has(player.playerId)) continue;
    const nextPoints = transferSuggestionForecastNextPoints(player, forecastSource);
    if (nextPoints === null) continue;
    const horizonPoints = transferSuggestionForecastHorizonPoints(player, forecastSource, horizon) ?? Number.NEGATIVE_INFINITY;
    const upsideKey = horizonPoints + sampleVolatility(player, horizon) * 0.5;
    if (
      !best
      || nextPoints > best.nextPoints
      || (nextPoints === best.nextPoints && upsideKey > best.upsideKey)
      || (nextPoints === best.nextPoints && upsideKey === best.upsideKey && player.playerId.localeCompare(best.playerId) < 0)
    ) {
      best = { playerId: player.playerId, nextPoints, upsideKey };
    }
  }

  return best?.playerId ?? null;
}

function sampleVolatility(player: FantasyPlannerPlayer, horizon: number) {
  const samples = player.roundPoints.slice(0, Math.max(1, horizon)).filter(Number.isFinite);
  if (samples.length < 2) return 0;
  const mean = samples.reduce((total, score) => total + score, 0) / samples.length;
  const variance = samples.reduce((total, score) => total + (score - mean) ** 2, 0) / samples.length;
  return Math.sqrt(variance);
}

function transferPlanFitsValidatedSquad(
  context: TransferPlanValidationContext,
  outgoing: Array<{ player: FantasyPlannerPlayer }>,
  incoming: FantasyPlannerPlayer[],
  rules: FantasySquadRules
) {
  if (outgoing.length !== incoming.length || new Set(incoming.map((player) => player.playerId)).size !== incoming.length) return false;

  let spent = context.spent;
  const byTeam = { ...context.byTeam };
  for (const pair of outgoing) {
    spent -= pair.player.price;
    if (pair.player.teamId) byTeam[pair.player.teamId] = Math.max(0, (byTeam[pair.player.teamId] ?? 0) - 1);
  }

  for (let index = 0; index < incoming.length; index += 1) {
    const player = incoming[index];
    if (!player.teamId || player.positionGroup === "UNK" || player.positionGroup !== outgoing[index].player.positionGroup) return false;
    spent += player.price;
    byTeam[player.teamId] = (byTeam[player.teamId] ?? 0) + 1;
  }

  if (roundFantasyValue(spent) > rules.budgetLimit) return false;
  return Object.values(byTeam).every((count) => count <= rules.maxPlayersPerTeam);
}

function transferPlanRisks(
  incoming: FantasyPlannerPlayer[],
  moves: TransferPlanMove[],
  paidTransferLoss: number | null,
  forecastSource: TransferSuggestionForecastSource
) {
  const risks: string[] = [];
  if (paidTransferLoss === null) risks.push("Paid-transfer point cost is not configured");
  if (moves.some((move) => (move.round1Delta ?? 0) < 0)) risks.push("At least one move loses projected points next round");
  if (forecastSource === "FFO") {
    risks.push("Foontasy covers only the current round");
  } else if (moves.some((move) => move.round3Delta === null || move.round5Delta === null)) {
    risks.push("The loaded schedule does not cover every 3/5-round comparison");
  }
  if (incoming.some((player) => player.forecastConfidence !== null && player.forecastConfidence !== undefined && player.forecastConfidence < 0.6)) {
    risks.push("At least one incoming player has low forecast confidence");
  }
  if (incoming.some((player) => player.expectedMinutes !== null && player.expectedMinutes !== undefined && player.expectedMinutes < 60)) {
    risks.push("At least one incoming player has fewer than 60 expected minutes");
  }
  return risks;
}

function transferSuggestionRoundDelta(
  incoming: FantasyPlannerPlayer,
  outgoing: FantasyPlannerPlayer,
  forecastSource: TransferSuggestionForecastSource,
  rounds: number
) {
  const incomingPoints = playerForecastForRounds(incoming, forecastSource, rounds);
  const outgoingPoints = playerForecastForRounds(outgoing, forecastSource, rounds);
  return incomingPoints === null || outgoingPoints === null ? null : roundFantasyValue(incomingPoints - outgoingPoints);
}

function transferCandidateScore(player: FantasyPlannerPlayer, horizon: number, forecastSource: TransferSuggestionForecastSource, multiplier: number) {
  const horizonPoints = transferSuggestionForecastHorizonPoints(player, forecastSource, horizon) ?? 0;
  const nextPoints = transferSuggestionForecastNextPoints(player, forecastSource) ?? 0;
  const confidence = player.forecastConfidence ?? 0;
  let score = (horizonPoints + nextPoints * 1.5) * multiplier
    + confidence * 0.5
    - player.price * 0.02;

  // Recent form tilt. Actuals are noisier than projections, so the signal is
  // clamped hard: a single haul can lift a candidate by at most ±0.375.
  const formMean = recentFormMean(player.recentFp, 4);
  if (formMean !== null) score += clampValue(formMean - 2, -1.5, 1.5) * 0.25;

  return score;
}

function recentFormMean(recentFp: readonly number[] | undefined, sampleSize: number) {
  const samples = (recentFp ?? []).filter((value) => Number.isFinite(value)).slice(-sampleSize);
  if (samples.length === 0) return null;
  return samples.reduce((total, value) => total + value, 0) / samples.length;
}

export function fixtureRunAverage(difficulties: ReadonlyArray<number | null> | undefined, horizon: number) {
  const samples = (difficulties ?? []).slice(0, Math.max(1, Math.floor(horizon))).filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value)
  );
  if (samples.length === 0) return null;
  return samples.reduce((total, value) => total + value, 0) / samples.length;
}

function clampValue(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function combinations<T>(values: T[], count: number): T[][] {
  const result: T[][] = [];
  const visit = (start: number, current: T[]) => {
    if (current.length === count) {
      result.push([...current]);
      return;
    }
    for (let index = start; index <= values.length - (count - current.length); index += 1) {
      current.push(values[index]);
      visit(index + 1, current);
      current.pop();
    }
  };
  visit(0, []);
  return result;
}

function visitIncomingCombinations(
  choices: FantasyPlannerPlayer[][],
  index: number,
  current: FantasyPlannerPlayer[],
  used: Set<string>,
  visit: (players: FantasyPlannerPlayer[]) => boolean
): boolean {
  if (index === choices.length) return visit([...current]);
  for (const player of choices[index]) {
    if (used.has(player.playerId)) continue;
    used.add(player.playerId);
    current.push(player);
    const shouldContinue = visitIncomingCombinations(choices, index + 1, current, used, visit);
    current.pop();
    used.delete(player.playerId);
    if (!shouldContinue) return false;
  }
  return true;
}

function retainBestTransferPlan(plans: TransferPlanSuggestion[], plan: TransferPlanSuggestion, limit: number) {
  plans.push(plan);
  if (plans.length <= limit) return;
  let worstIndex = 0;
  for (let index = 1; index < plans.length; index += 1) {
    if (compareTransferPlans(plans[index], plans[worstIndex]) > 0) worstIndex = index;
  }
  plans.splice(worstIndex, 1);
}

function compareTransferPlans(left: TransferPlanSuggestion, right: TransferPlanSuggestion) {
  const coverageDifference = (right.projectedStartingSlotsGained ?? 0) - (left.projectedStartingSlotsGained ?? 0);
  if (coverageDifference) return coverageDifference;
  if (!left.projectedStartingSlotsGained) {
    const priorityDifference = right.priorityReplacementCount - left.priorityReplacementCount;
    if (priorityDifference) return priorityDifference;
    const goalkeeperDifference = Number(left.moves.some((move) => move.positionGroup === "GK")) - Number(right.moves.some((move) => move.positionGroup === "GK"));
    if (goalkeeperDifference) return goalkeeperDifference;
  }
  return right.score - left.score
    || (right.horizonDelta ?? Number.NEGATIVE_INFINITY) - (left.horizonDelta ?? Number.NEGATIVE_INFINITY)
    || left.transferCount - right.transferCount
    || left.id.localeCompare(right.id);
}

function signedFantasyValue(value: number) {
  return `${value >= 0 ? "+" : ""}${roundFantasyValue(value)}`;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function outPlayerIndex(selections: FantasySquadSelection[], playerId: string) {
  const selection = selections.find((item) => item.playerId === playerId);
  return selection?.slotIndex ?? selections.length;
}

export function nextFantasyPoints(player: Pick<FantasyPlannerPlayer, "predictedFp" | "roundPoints">) {
  return player.roundPoints.length > 0 ? (player.roundPoints[0] ?? 0) : (player.predictedFp ?? 0);
}

export function nextAlternativeFantasyPoints(
  player: Pick<FantasyPlannerPlayer, "alternativePredictedFp" | "alternativeRoundPoints">
) {
  if (player.alternativeRoundPoints && player.alternativeRoundPoints.length > 0) {
    return player.alternativeRoundPoints[0] ?? null;
  }
  return player.alternativePredictedFp ?? null;
}

type TransferSuggestionForecastPlayer = Pick<
  FantasyPlannerPlayer,
  "predictedFp" | "roundPoints" | "alternativePredictedFp" | "alternativeRoundPoints" | "foontasyPoints"
>;

export function transferSuggestionForecastNextPoints(
  player: TransferSuggestionForecastPlayer,
  source: TransferSuggestionForecastSource
) {
  if (source === "ALT") return finiteTransferForecast(nextAlternativeFantasyPoints(player));
  if (source === "FFO") return finiteTransferForecast(player.foontasyPoints);
  return finiteTransferForecast(player.roundPoints[0] ?? player.predictedFp);
}

export function transferSuggestionForecastHorizonPoints(
  player: TransferSuggestionForecastPlayer,
  source: TransferSuggestionForecastSource,
  horizon: number
) {
  const requestedHorizon = Math.max(1, Math.floor(horizon));
  if (source === "ALT") return playerAlternativeHorizonPoints(player, requestedHorizon);
  if (source === "FFO") {
    return requestedHorizon === 1 ? transferSuggestionForecastNextPoints(player, source) : null;
  }
  return finiteTransferForecast(playerHorizonPoints(player, requestedHorizon));
}

function hasTransferSuggestionForecast(
  player: FantasyPlannerPlayer,
  source: TransferSuggestionForecastSource,
  horizon: number
) {
  return playerForecastForRounds(player, source, 1) !== null
    && playerForecastForRounds(player, source, horizon) !== null;
}

function finiteTransferForecast(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function playerAlternativeHorizonPoints(
  player: Pick<FantasyPlannerPlayer, "alternativePredictedFp" | "alternativeRoundPoints">,
  horizon: number
) {
  return sumCompleteRoundForecasts(player.alternativeRoundPoints, horizon);
}

export function sumCompleteRoundForecasts(points: readonly (number | null)[] | undefined, horizon: number) {
  if (!points || !Number.isInteger(horizon) || horizon <= 0 || points.length < horizon) return null;
  let total = 0;
  for (const value of points.slice(0, horizon)) {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    total += value;
  }
  return roundForecastPoints(total);
}

export function fantasyCaptainMultiplier(selection: Pick<FantasySquadSelection, "isStarter" | "isCaptain">) {
  return selection.isStarter && selection.isCaptain ? 2 : 1;
}
