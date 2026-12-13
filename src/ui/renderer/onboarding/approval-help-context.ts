import { createContext } from "react";

/**
 * What an approval card asks of onboarding. The help is on every card on demand; only the first time it opens by itself is
 * onboarding's to grant: once per install, on one card, while tips are on.
 */
export interface ApprovalHelpGuide {
  /** Reserve the automatic lesson until the eligible card paints or abandons it. */
  claim: (token: string) => Promise<boolean>;
  ack: (token: string) => Promise<void>;
  release: (token: string) => Promise<void>;
}

/**
 * Null outside a window that owns the onboarding state (tests, or a surface rendered without it): the help is then on demand
 * only and never opens by itself.
 */
export const ApprovalHelpContext = createContext<ApprovalHelpGuide | null>(null);
