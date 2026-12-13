import { useEffect } from "react";
import { announceKnowledgeViewShown, announceToolTabShown } from "./guide-signals.js";

/**
 * Placed beside the content it stands for, it tells Getting Started that content is on screen. It renders nothing; `shown`
 * is false while the tile holding it is hidden.
 */
export function GuideShownMark({ milestone, shown }: { milestone: "tool-tab" | "knowledge-view"; shown: boolean }): null {
  useEffect(() => {
    if (!shown) return;
    if (milestone === "tool-tab") announceToolTabShown();
    else announceKnowledgeViewShown();
  }, [milestone, shown]);
  return null;
}
