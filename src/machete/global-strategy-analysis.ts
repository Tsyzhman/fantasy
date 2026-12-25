/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#contracts */
import type { GlobalStrategyEvaluation } from "./global-strategy";

export type GlobalStrategyAnalysis = {
  inputSignature?: string;
  sourceRevisions?: { ownership: string; forecast: string; config: string };
  roundExposures?: { baseline: { playerId: string; multiplier: number }[][]; candidate: { playerId: string; multiplier: number }[][] };
  evaluation: GlobalStrategyEvaluation;
  baselineExpectedPoints: number;
  candidateExpectedPoints: number;
  expectedPointsLoss: number;
  maxExpectedPointsLoss: number;
  strategyScoreDelta: number;
  contextRevision: string | null;
  policy: "PER_ROUND_XI_CAPTAIN_ZERO_BENCH";
};
