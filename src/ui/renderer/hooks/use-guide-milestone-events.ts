import { useEffect } from "react";
import type { GuideMilestoneId } from "../../../shared/tour-contract.js";
import { onReplyShown, onSideToolTabShown } from "../onboarding/guide-signals.js";

interface GuideMilestoneEventsInput {
  completeMilestone: (id: GuideMilestoneId) => void;
  /** The app's chat readiness: an API key, a keyless route or a ready subscription. Null while it is still loading. */
  providerReady: boolean | null;
  /** The view the focused pane shows. */
  activeView: string;
}

/**
 * Completes Getting Started milestones from the events that already mean them. Pressing a guide link completes nothing; the
 * user has to reach the state the milestone names.
 */
export function useGuideMilestoneEvents({ completeMilestone, providerReady, activeView }: GuideMilestoneEventsInput): void {
  useEffect(() => {
    if (providerReady === true) completeMilestone("provider-ready");
  }, [providerReady, completeMilestone]);

  // A terminal or browser tab the user can see: the focused pane showing one, or a drawn side panel with one at its front.
  // The agent's target alone (the active surface) is not enough: a parked panel's tab can be the target without being shown.
  useEffect(() => {
    if (activeView === "terminal" || activeView === "web") completeMilestone("first-tool-tab");
  }, [activeView, completeMilestone]);
  useEffect(() => onSideToolTabShown(() => completeMilestone("first-tool-tab")), [completeMilestone]);

  useEffect(() => {
    if (activeView === "work-board" || activeView === "memory") completeMilestone("first-knowledge-view");
  }, [activeView, completeMilestone]);

  // Each pane and the side chat report a finished reply they showed (reply-signal.ts); a stop, failure or bare completion
  // frame is no reply.
  useEffect(() => onReplyShown(() => completeMilestone("first-reply")), [completeMilestone]);
}
