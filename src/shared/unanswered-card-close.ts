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
