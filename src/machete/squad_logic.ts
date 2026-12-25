/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking */
// Public strategy dispatch. The scoring engine and the global planner both
// depend on the core, which never imports this entry point.
import * as core from "./squad-core";
import { optimizeGlobalSquad, buildGlobalTransferSuggestions } from "./global-strategy-planner";

export * from "./squad-core";

export function optimizeFantasySquad(input: core.FantasySquadOptimizationInput) {
  return input.strategy === "GLOBAL_AUTO"
    ? optimizeGlobalSquad(input, Date.now()).selections
    : core.optimizeFantasySquad(input);
}

export function optimizeFantasyStarters(...args: Parameters<typeof core.optimizeFantasyStarters>) {
  const [input, override] = args;
  return input.strategy === "GLOBAL_AUTO" && !override
    ? optimizeGlobalSquad(input, Date.now(), true).selections
    : core.optimizeFantasyStarters(input, override);
}

export function buildTransferPlanSuggestions(input: core.FantasyTransferPlanInput, now = Date.now()) {
  return input.strategy === "GLOBAL_AUTO"
    ? buildGlobalTransferSuggestions(input, now)
    : core.buildTransferPlanSuggestions(input, now);
}
