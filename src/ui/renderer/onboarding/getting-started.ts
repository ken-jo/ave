import type { GuideMilestoneId, TourState } from "../../../shared/tour-contract.js";

/** Where a Getting Started row takes the user. Each is a surface the app already has. */
export type GuideDestination =
  | "provider" | "chat" | "terminal" | "browser" | "work-board" | "memory" | "marketplace" | "document-engine" | "agent-setup";

interface GuideMilestone {
  id: GuideMilestoneId;
  titleKey: string;
  bodyKey: string;
  /** One or two direct links; the milestone completes from the real event, never from pressing these. */
  links: readonly { destination: GuideDestination; labelKey: string }[];
  /** Offered in the list, but the guide counts as finished without it. */
  extra?: true;
}

/** Every milestone the host stores, in the order the guide lists them. The record keeps this list exhaustive. */
const MILESTONES: Record<GuideMilestoneId, Omit<GuideMilestone, "id">> = {
  "provider-ready": {
    titleKey: "gettingStarted.providerReadyTitle",
    bodyKey: "gettingStarted.providerReadyBody",
    links: [{ destination: "provider", labelKey: "gettingStarted.openProviderSettings" }],
  },
  "first-reply": {
    titleKey: "gettingStarted.firstReplyTitle",
    bodyKey: "gettingStarted.firstReplyBody",
    links: [{ destination: "chat", labelKey: "gettingStarted.goToChat" }],
  },
  "first-tool-tab": {
    titleKey: "gettingStarted.firstToolTabTitle",
    bodyKey: "gettingStarted.firstToolTabBody",
    links: [
      { destination: "terminal", labelKey: "gettingStarted.openTerminal" },
      { destination: "browser", labelKey: "gettingStarted.openBrowser" },
    ],
  },
  "first-knowledge-view": {
    titleKey: "gettingStarted.firstKnowledgeViewTitle",
    bodyKey: "gettingStarted.firstKnowledgeViewBody",
    links: [
      { destination: "work-board", labelKey: "gettingStarted.openWorkBoard" },
      { destination: "memory", labelKey: "gettingStarted.openMemory" },
    ],
  },
  "model-by-task": {
    titleKey: "gettingStarted.modelByTaskTitle",
    bodyKey: "gettingStarted.modelByTaskBody",
    links: [{ destination: "agent-setup", labelKey: "agentSetup.openPage" }],
    extra: true,
  },
};

export const GUIDE_MILESTONES: readonly GuideMilestone[] = Object.entries(MILESTONES).map(([id, milestone]) => ({
  id: id as GuideMilestoneId,
  ...milestone,
}));

export function isMilestoneComplete(state: TourState, id: GuideMilestoneId): boolean {
  return state.guideMilestones[id] !== undefined;
}

export interface GuideProgress {
  completed: number;
  total: number;
  allComplete: boolean;
}

export function guideProgress(state: TourState): GuideProgress {
  const completed = GUIDE_MILESTONES.filter((milestone) => isMilestoneComplete(state, milestone.id)).length;
  return { completed, total: GUIDE_MILESTONES.length, allComplete: GUIDE_MILESTONES.every(({ id, extra }) => extra || isMilestoneComplete(state, id)) };
}

/** The sidebar row shows while there is something left to do and the user has not hidden it. */
export function showGuideRow(state: TourState | null): boolean {
  return state !== null && !state.guideHidden && !guideProgress(state).allComplete;
}
