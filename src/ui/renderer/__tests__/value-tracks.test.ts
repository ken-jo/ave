/**
 * Value pickers are one primitive (docs/DESIGN.md, Depth: segmented and other value tracks). Each control below picks a
 * value in place, so it is a `Segmented` track with a raised thumb, not a row of outline and filled buttons with its own
 * keyboard code. Controls that swap a panel (they own a `tabpanel`) stay tab lists and are not listed here; a narrow board's
 * stage tabs are the same track in its tab semantics (`semantics="tabs"`), pinned with the board's own tests.
 */
import { describe, expect, it } from "vitest";
import { readRepoFile } from "../../../__tests__/test-helpers.js";

/** file → the i18n key of each value track's accessible name in that file. */
const VALUE_TRACKS: Record<string, string[]> = {
  "src/ui/renderer/tabs/AppearanceTab.tsx": ["settings.appearance.language.title", "appearanceTab.mode", "appearanceTab.fontSizeRadioGroupLabel"],
  "src/ui/renderer/tabs/WebTab.tsx": ["appearanceTab.webViewRadioGroupLabel"],
  "src/ui/renderer/components/work-approvals/WorkApprovalStack.tsx": ["workApprovals.modeLabel"],
  "src/ui/renderer/components/schedule/ScheduleItemPopover.tsx": ["routinePanel.repeatLabel"],
  "src/ui/renderer/components/ChatSidePanelWorkspaces.tsx": ["chatPreviewRail.fileFilterLabel"],
  "src/ui/renderer/components/folder-view/FileViewer.tsx": ["folderView.markdownMode"],
  "src/ui/renderer/components/WorkBoardPanel.tsx": ["workBoard.priorityLabel"],
};

/** The opening tag that carries `aria-label={t("<key>")}`. */
function ownerTag(source: string, key: string): string {
  const at = source.indexOf(`aria-label={t("${key}")}`);
  if (at < 0) throw new Error(`no control labelled ${key}`);
  const open = source.lastIndexOf("<", at);
  return source.slice(open, at);
}

describe("value tracks", () => {
  for (const [file, keys] of Object.entries(VALUE_TRACKS)) {
    it(`draws every value picker in ${file.split("/").pop()} as a segmented track`, () => {
      const source = readRepoFile(file);
      for (const key of keys) {
        expect(ownerTag(source, key), key).toMatch(/^<Segmented\b/);
      }
    });
  }
});
