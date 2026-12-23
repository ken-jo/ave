import { useEffect } from "react";
import type { GuideMilestoneId } from "../../../shared/tour-contract.js";
import { onKnowledgeViewShown, onModelByTaskOn, onReplyShown, onToolTabShown } from "../onboarding/guide-signals.js";

interface GuideMilestoneEventsInput {
  completeMilestone: (id: GuideMilestoneId) => void;
  /** The app's chat readiness: an API key, a keyless route or a ready subscription. Null while it is still loading. */
  providerReady: boolean | null;
}

/**
 * Completes Getting Started milestones from the events that already mean them. Pressing a guide link completes nothing; the
 * user has to reach the state the milestone names.
 *
 * The view milestones come from the surfaces that drew them (guide-signals.ts): any drawn pane, focused or not, or a drawn
 * side panel. The agent's target alone (the active surface) is not enough, and neither is a pane's view key, which can name a
 * tool surface that is gone and drawn as a placeholder.
 */
export function useGuideMilestoneEvents({ completeMilestone, providerReady }: GuideMilestoneEventsInput): void {
  useEffect(() => {
    if (providerReady === true) completeMilestone("provider-ready");
  }, [providerReady, completeMilestone]);

  useEffect(() => onToolTabShown(() => completeMilestone("first-tool-tab")), [completeMilestone]);
  useEffect(() => onKnowledgeViewShown(() => completeMilestone("first-knowledge-view")), [completeMilestone]);

  useEffect(() => onModelByTaskOn(() => completeMilestone("model-by-task")), [completeMilestone]);

  // Each pane and the side chat report a finished reply once they show it; a stop, failure or bare completion is no reply.
  useEffect(() => onReplyShown(() => completeMilestone("first-reply")), [completeMilestone]);
}
