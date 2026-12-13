import type { ReleaseScenarioId } from "../../../shared/tour-contract.js";

/**
 * What's new: the release card's content, one entry per release that has a card. A few short items drawn from that
 * release's CHANGELOG section, for people who already use Ave; the CHANGELOG stays the full record.
 */
interface ReleaseNoteItem {
  titleKey: string;
  bodyKey: string;
}

export interface ReleaseNotes {
  version: string;
  items: readonly ReleaseNoteItem[];
}

export const RELEASE_NOTES: Readonly<Record<ReleaseScenarioId, ReleaseNotes>> = {
  "release-0.16.0": {
    version: "0.16.0",
    items: [
      { titleKey: "releaseNotes.workBoardTemplatesTitle", bodyKey: "releaseNotes.workBoardTemplatesBody" },
      { titleKey: "releaseNotes.projectHomeTitle", bodyKey: "releaseNotes.projectHomeBody" },
      { titleKey: "releaseNotes.memoryTitle", bodyKey: "releaseNotes.memoryBody" },
      { titleKey: "releaseNotes.usageTitle", bodyKey: "releaseNotes.usageBody" },
      { titleKey: "releaseNotes.permissionsTitle", bodyKey: "releaseNotes.permissionsBody" },
    ],
  },
};

/** A release card the user asked for in this window, with the control they used. */
export interface ReleaseReplayRequest {
  seq: number;
  scenarioId: ReleaseScenarioId;
  invoker: HTMLElement | null;
}

/** How this launch relates to the release card: a returning user sees it, a first run takes it as already seen. */
export type ReleaseLaunch = "returning" | "first-run" | "other";
