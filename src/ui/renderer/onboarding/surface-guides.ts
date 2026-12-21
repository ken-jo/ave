import type { SurfaceGuideId, TourScenarioId, TourState } from "../../../shared/tour-contract.js";
import type { GuideDestination } from "./getting-started.js";

export type { SurfaceGuideId } from "../../../shared/tour-contract.js";

/**
 * The surface guides: short lessons that point at a surface's own chrome the first time the user has it in front of them.
 * Each step names the anchors it can point at, best first; a step none of whose anchors is on screen is skipped, and a
 * lesson never points at the middle of the window instead. Anchors are Ave chrome only, never page or plugin content.
 */
const GUIDE_ANCHORS = [
  "terminal-access",
  "terminal-blocks",
  "browser-address",
  "browser-tools",
  "marketplace-search",
  "marketplace-installed",
  "work-board-statuses",
  "work-board-review",
  "memory-views",
  "memory-search",
  "memory-manage",
] as const;
export type GuideAnchorName = (typeof GUIDE_ANCHORS)[number];

export const GUIDE_ANCHOR_ATTRIBUTE = "data-guide-anchor";

/** Spread onto the element a guide step points at. */
export function guideAnchor(name: GuideAnchorName): { "data-guide-anchor": GuideAnchorName } {
  return { [GUIDE_ANCHOR_ATTRIBUTE]: name };
}

export type GuideDockName = "browser";
export const GUIDE_DOCK_ATTRIBUTE = "data-guide-dock";

/** Spread onto the empty chrome row a docked guide's card is laid out in. */
export function guideDock(name: GuideDockName): { "data-guide-dock": GuideDockName } {
  return { [GUIDE_DOCK_ATTRIBUTE]: name };
}

export interface SurfaceGuideStep {
  anchors: readonly GuideAnchorName[];
  titleKey: string;
  bodyKey: string;
  side: "top" | "bottom" | "left" | "right";
}

export interface SurfaceGuide {
  /** The guide's name in Getting Started. */
  titleKey: string;
  /** Where a replay takes the user so the guide has its surface to point at. */
  destination: GuideDestination;
  /**
   * The chrome row the card is laid out in, for a surface whose content (a live page) must never sit under it: the content
   * gives up the card's height instead. A step whose surface has no such row is not on screen.
   */
  dock?: GuideDockName;
  steps: readonly SurfaceGuideStep[];
}

const GUIDES = {
  "terminal-tab-v1": {
    titleKey: "surfaceGuides.terminalTitle",
    destination: "terminal",
    steps: [
      {
        anchors: ["terminal-access"],
        titleKey: "surfaceGuides.terminalAccessTitle",
        bodyKey: "surfaceGuides.terminalAccessBody",
        side: "bottom",
      },
      {
        anchors: ["terminal-blocks"],
        titleKey: "surfaceGuides.terminalBlocksTitle",
        bodyKey: "surfaceGuides.terminalBlocksBody",
        side: "bottom",
      },
    ],
  },
  "browser-tab-v1": {
    titleKey: "surfaceGuides.browserTitle",
    destination: "browser",
    dock: "browser",
    steps: [
      {
        anchors: ["browser-address"],
        titleKey: "surfaceGuides.browserAddressTitle",
        bodyKey: "surfaceGuides.browserAddressBody",
        side: "bottom",
      },
      {
        anchors: ["browser-tools"],
        titleKey: "surfaceGuides.browserToolsTitle",
        bodyKey: "surfaceGuides.browserToolsBody",
        side: "bottom",
      },
    ],
  },
  "marketplace-v1": {
    titleKey: "surfaceGuides.marketplaceTitle",
    destination: "marketplace",
    steps: [
      {
        anchors: ["marketplace-search"],
        titleKey: "surfaceGuides.marketplaceFindTitle",
        bodyKey: "surfaceGuides.marketplaceFindBody",
        side: "bottom",
      },
      {
        anchors: ["marketplace-installed"],
        titleKey: "surfaceGuides.marketplaceInstalledTitle",
        bodyKey: "surfaceGuides.marketplaceInstalledBody",
        side: "bottom",
      },
    ],
  },
  "work-board-v1": {
    titleKey: "surfaceGuides.workBoardTitle",
    destination: "work-board",
    // A wide board labels its lanes; a narrow one shows them as tabs and keeps approvals behind a tab of their own.
    steps: [
      {
        anchors: ["work-board-statuses"],
        titleKey: "surfaceGuides.workBoardStatusesTitle",
        bodyKey: "surfaceGuides.workBoardStatusesBody",
        side: "bottom",
      },
      {
        anchors: ["work-board-review"],
        titleKey: "surfaceGuides.workBoardReviewTitle",
        bodyKey: "surfaceGuides.workBoardReviewBody",
        side: "bottom",
      },
    ],
  },
  "memory-v1": {
    titleKey: "surfaceGuides.memoryTitle",
    destination: "memory",
    // Search lives under Search and manage; on another view the guide points at that view's tab instead of switching to it.
    steps: [
      {
        anchors: ["memory-views"],
        titleKey: "surfaceGuides.memoryViewsTitle",
        bodyKey: "surfaceGuides.memoryViewsBody",
        side: "bottom",
      },
      {
        anchors: ["memory-search", "memory-manage"],
        titleKey: "surfaceGuides.memorySearchTitle",
        bodyKey: "surfaceGuides.memorySearchBody",
        side: "bottom",
      },
    ],
  },
} as const satisfies Record<SurfaceGuideId, SurfaceGuide>;

export const SURFACE_GUIDES: Readonly<Record<SurfaceGuideId, SurfaceGuide>> = GUIDES;

export const SURFACE_GUIDE_IDS = Object.keys(GUIDES) as SurfaceGuideId[];

export function isSurfaceGuideId(value: unknown): value is SurfaceGuideId {
  return typeof value === "string" && Object.hasOwn(GUIDES, value);
}

/** The user has already been shown this scenario, finished it or closed it; it never opens on its own again. */
export function scenarioSettled(state: TourState, id: TourScenarioId): boolean {
  const scenario = state.scenarios[id];
  return Boolean(scenario?.seenAt || scenario?.completedAt || scenario?.dismissedAt);
}

/** What a window records about a scenario it showed on its own: drawn, finished, or closed. */
export type GuideRecord = "seen" | "complete" | "dismiss";

/** A guide the user asked for in this window, with the control they used. */
export interface GuideReplayRequest {
  seq: number;
  lesson: SurfaceGuideId;
  invoker: HTMLElement | null;
}
