import type { TourStateResult } from "../../../shared/tour-contract.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../../shared/first-boot-tour.js";

/** A durable completion or dismissal suppresses automatic first-boot help. */
export function hasSeenFirstBootTour(result: TourStateResult | null): boolean {
  const scenario = result?.ok === true ? result.state.scenarios[FIRST_BOOT_SCENARIO_ID] : undefined;
  return Boolean(scenario?.completedAt || scenario?.dismissedAt);
}
