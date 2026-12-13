import { createContext, useEffect } from "react";
import { announceKnowledgeViewShown, announceReplyShown, announceToolTabShown } from "./guide-signals.js";

export type GuideShownMilestone = "tool-tab" | "knowledge-view" | "reply";

/**
 * Whether the transcript rendered here is on screen for Getting Started's first reply: true only where a conversation view
 * provides it (a pane's conversation that is drawn and not covered, a side chat that is open and in front). Any other
 * transcript (a sub-agent's, a viewed history) credits nothing.
 */
export const GuideReplyShownContext = createContext(false);

/**
 * Placed beside the content it stands for, it tells Getting Started that content is on screen. It renders nothing; `shown`
 * is false while the tile holding it is hidden.
 */
export function GuideShownMark({ milestone, shown }: { milestone: GuideShownMilestone; shown: boolean }): null {
  useEffect(() => {
    if (!shown) return;
    if (milestone === "tool-tab") announceToolTabShown();
    else if (milestone === "knowledge-view") announceKnowledgeViewShown();
    else announceReplyShown();
  }, [milestone, shown]);
  return null;
}
