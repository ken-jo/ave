import { createContext } from "react";
import type { TourScenarioId } from "../../../shared/tour-contract.js";

/** The onboarding scenario the approval card's "Why am I seeing this?" help records when it first opens by itself. */
export const APPROVAL_HELP_SCENARIO_ID: TourScenarioId = "approval-card-v1";

/**
 * What an approval card asks of onboarding. The help is on every card on demand; only the first time it opens by itself is
 * onboarding's to grant: once per install, on one card, while tips are on.
 */
export interface ApprovalHelpGuide {
  /**
   * True when the card showing `requestId` may open its help by itself. The first card to ask after the host state is read
   * (tips on, scenario not yet seen) is granted and the scenario is recorded as seen. Later calls are refused, including for the same
   * request after a remount. It never moves focus or decides anything.
   */
  claimFirstExpansion: (requestId: string) => boolean;
}

/**
 * Null outside a window that owns the onboarding state (tests, or a surface rendered without it): the help is then on demand
 * only and never opens by itself.
 */
export const ApprovalHelpContext = createContext<ApprovalHelpGuide | null>(null);
