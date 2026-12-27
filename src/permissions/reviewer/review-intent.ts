import { maskSensitiveData } from "../../audit/dlp-filter.js";

/** Preserve the task and its closing constraints. Mask before cutting across a private value. */
export function boundedReviewIntent(message: string): string {
  const { masked } = maskSensitiveData(message);
  return masked.length <= 500 ? masked : `${masked.slice(0, 249)}…${masked.slice(-250)}`;
}
