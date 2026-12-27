/** Closed categories of a failed turn; safe to show and share because they never carry error text. */
export const TURN_FAILURE_CATEGORIES = Object.freeze([
  "provider",
  "auth",
  "rate-limit",
  "context",
  "network",
  "model",
  "refusal",
  "internal",
] as const);

export type TurnFailureCategory = (typeof TURN_FAILURE_CATEGORIES)[number];
