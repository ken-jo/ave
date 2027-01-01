import type { ReleaseScenarioId } from "../../../shared/tour-contract.js";

/**
 * What's new: one entry per release that has notes. A few short items drawn from that
 * release's CHANGELOG section, for people who already use Ave; the CHANGELOG stays the full record.
 */
interface ReleaseNoteItem {
  titleKey: string;
  bodyKey: string;
}

interface ReleaseNotes {
  version: string;
  items: readonly ReleaseNoteItem[];
}

export const RELEASE_NOTES: Readonly<Record<ReleaseScenarioId, ReleaseNotes>> = {
  "release-0.16.0": {
    version: "0.16",
    items: [
      { titleKey: "releaseNotes.workBoardTemplatesTitle", bodyKey: "releaseNotes.workBoardTemplatesBody" },
      { titleKey: "releaseNotes.projectHomeTitle", bodyKey: "releaseNotes.projectHomeBody" },
      { titleKey: "releaseNotes.memoryTitle", bodyKey: "releaseNotes.memoryBody" },
      { titleKey: "releaseNotes.usageTitle", bodyKey: "releaseNotes.usageBody" },
      { titleKey: "releaseNotes.permissionsTitle", bodyKey: "releaseNotes.permissionsBody" },
    ],
  },
  "release-0.17.0": {
    version: "0.17",
    items: [
      { titleKey: "releaseNotes.messagesTitle", bodyKey: "releaseNotes.messagesBody" },
      { titleKey: "releaseNotes.mcpTitle", bodyKey: "releaseNotes.mcpBody" },
      { titleKey: "releaseNotes.costTitle", bodyKey: "releaseNotes.costBody" },
      { titleKey: "releaseNotes.keepChatTitle", bodyKey: "releaseNotes.keepChatBody" },
      { titleKey: "releaseNotes.autoMemoryTitle", bodyKey: "releaseNotes.autoMemoryBody" },
    ],
  },
  "release-0.18.0": {
    version: "0.18.0",
    items: [
      { titleKey: "releaseNotes.proxyTitle", bodyKey: "releaseNotes.proxyBody" },
      { titleKey: "releaseNotes.ownComputersTitle", bodyKey: "releaseNotes.ownComputersBody" },
      { titleKey: "releaseNotes.shareLinkTitle", bodyKey: "releaseNotes.shareLinkBody" },
    ],
  },
};
