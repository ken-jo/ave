import type { ApprovalSurface } from "./authorization-required.js";

/**
 * Who started a turn and who can answer in it. `turnStartOf` (engine/turn/trust-origin.ts) makes it once for each turn, and nothing changes it.
 * It does not say that a window can take a card now: the executor asks that for each call. Memory capture does not read it.
 */
export interface TurnStart {
  /** A turn of a sub-agent in a command-line run counts as started there too. "helper-report": the host woke the conversation with the report of its own
   * helper, which took in nothing but files. "message" is none of the others: also a stage, a continued goal,
   * a job from another computer and a routine that the person started by hand. Give these their own names before a rule tells them apart. */
  readonly startedBy: "command-line" | "schedule" | "helper-report" | "message";
  /** "window": only a window that shows the chat at that moment can take a card. "nobody": the host has no place to ask. */
  readonly answers: "person" | "window" | "nobody";
  /** The owner's own `--exec-approve=allow` turn. The turn of a sub-agent and a later turn do not have it. */
  readonly commandLineAllow?: true;
}

/** The host began the turn, and it counts like the person's own message (owner decisions 2026-12-25 and 2027-01-01). */
export const wokenForPerson = (start: TurnStart): boolean => start.startedBy === "helper-report" || start.startedBy === "schedule" && start.answers === "person";

/** The task of a schedule whose chat no window showed when it began: it runs as with nobody there, also while its chat is held open. */
export const beganUnseen = (start: TurnStart | undefined): boolean => start?.startedBy === "schedule" && start.answers === "window";

export const startedOnCommandLine = (start: TurnStart | undefined): boolean => start?.startedBy === "command-line";

/** Whether no card can be shown for this call. */
export const nobodyToAsk = (call: { readonly headless?: boolean; readonly approvalSurface?: ApprovalSurface } | undefined): boolean =>
  call?.headless === true || call?.approvalSurface === "unavailable";
