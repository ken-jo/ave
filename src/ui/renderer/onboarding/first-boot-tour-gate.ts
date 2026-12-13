import type { TourStateReadResult } from "../../../shared/tour-contract.js";

/** Welcome can be settled by durable evidence even if importing that evidence failed. */
export function hasSeenFirstBootTour(result: TourStateReadResult | null): boolean {
  return result?.settled === true;
}
