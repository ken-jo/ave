import type { TourStateReadResult } from "../../../shared/tour-contract.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../../shared/first-boot-tour.js";

/** Welcome can be settled by durable evidence even if importing that evidence failed. */
export function hasSeenFirstBootTour(result: TourStateReadResult | null): boolean {
  if (result?.ok !== true) return result?.welcomeSettled === true;
  const scenario = result.state.scenarios[FIRST_BOOT_SCENARIO_ID];
  return Boolean(scenario?.completedAt || scenario?.dismissedAt);
}
