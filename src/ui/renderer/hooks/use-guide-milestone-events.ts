import { useEffect } from "react";
import type { GuideMilestoneId } from "../../../shared/tour-contract.js";
import { onReplyShown } from "../onboarding/reply-signal.js";
import { useActiveSurface } from "../preview/active-surface.js";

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

  // A terminal or browser tab brought into view, in a pane or in a side panel, becomes the window's active surface.
  const toolTabShown = useActiveSurface() !== null;
  useEffect(() => {
    if (toolTabShown) completeMilestone("first-tool-tab");
  }, [toolTabShown, completeMilestone]);

  useEffect(() => {
    if (activeView === "work-board" || activeView === "memory") completeMilestone("first-knowledge-view");
  }, [activeView, completeMilestone]);

  // Each pane and the side chat report a finished reply they showed (reply-signal.ts); a stop, failure or bare completion
  // frame is no reply.
  useEffect(() => onReplyShown(() => completeMilestone("first-reply")), [completeMilestone]);
}
