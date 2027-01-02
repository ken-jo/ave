/**
 * How long an approval card or a question card waits for an answer before it closes by itself, in minutes. Zero never
 * closes it: the card waits until it is answered, the person stops the answer, the run ends or the app quits
 * (owner decision 2027-01-02). The choices stand in the order the setting shows them.
 */
export const UNANSWERED_CARD_CLOSE_MINUTES = [1, 5, 10, 0] as const;
export type UnansweredCardCloseMinutes = (typeof UNANSWERED_CARD_CLOSE_MINUTES)[number];
export const DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES: UnansweredCardCloseMinutes = 0;

export function isUnansweredCardCloseMinutes(value: unknown): value is UnansweredCardCloseMinutes {
  return UNANSWERED_CARD_CLOSE_MINUTES.some((minutes) => minutes === value);
}

/**
 * The value for a settings file that has no choice yet but still holds the setting this one replaced,
 * `permissions.ownerAwayAutoSkipMinutes` (any whole number of minutes, 0 for never): the nearest choice, the longer one
 * where two are as near. 0 stays "never", and so does more than the longest choice, because that card waited longer than
 * any choice would let it (owner decision 2027-01-02). This is the only reader of the old value.
 */
export function unansweredCardCloseCarriedOver(savedOwnerAwayMinutes: unknown): UnansweredCardCloseMinutes {
  const saved = savedOwnerAwayMinutes;
  if (typeof saved !== "number" || !Number.isInteger(saved) || saved <= 0 || saved > 10) return DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES;
  return saved <= 2 ? 1 : saved <= 7 ? 5 : 10;
}

let current: UnansweredCardCloseMinutes = DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES;

/** The person's setting as the running app holds it. Boot applies it, and again whenever the setting changes. */
export function applyUnansweredCardCloseMinutes(minutes: UnansweredCardCloseMinutes): void {
  if (!isUnansweredCardCloseMinutes(minutes)) throw new Error("Unanswered-card close must be 1, 5 or 10 minutes, or 0 for never");
  current = minutes;
}

/**
 * The one value the approval gate, the question gate and a command's clock read, each at the moment a card opens or a command
 * starts: the wait in milliseconds, 0 for a card that never closes. An open card keeps the value it opened with.
 */
export function unansweredCardCloseMs(): number {
  return current * 60_000;
}
