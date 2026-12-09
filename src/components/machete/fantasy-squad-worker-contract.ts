import type {
  FantasySquadOptimizationInput,
  FantasySquadSelection,
  FantasyTransferPlanInput,
  TransferPlanSuggestion
} from "@/machete/squad_logic";

export type TransferSuggestionWorkerInput = Omit<FantasyTransferPlanInput, "acceptSelections"> & {
  maximumPlans: number;
  evaluatedAt?: number;
};

export type FantasySquadWorkerRequest =
  | { kind: "OPTIMIZE_SQUAD"; input: FantasySquadOptimizationInput; startersOnly?: boolean }
  | { kind: "BUILD_TRANSFER_SUGGESTIONS"; input: TransferSuggestionWorkerInput };

export type FantasySquadWorkerResponse =
  | { kind: "OPTIMIZE_SQUAD"; optimized: FantasySquadSelection[] | null; analysis?: import("@/machete/global-strategy-planner").GlobalStrategyAnalysis | null; error: false }
  | { kind: "BUILD_TRANSFER_SUGGESTIONS"; suggestions: TransferPlanSuggestion[]; error: false }
  | { kind: FantasySquadWorkerRequest["kind"]; error: true };
