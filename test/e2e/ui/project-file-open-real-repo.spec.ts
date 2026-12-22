import { expect, test } from "@playwright/test";
import { TEST_IDS, chatSidePanelLauncherTestId } from "../../../src/shared/test-ids.js";
import { LONG_MARKER, SOURCE_MARKER, UNICODE_FILE, UNICODE_MARKER, launchImportFixture, stubFolderPicker, type ImportFixture } from "./real-project-fixture.js";
import { builtMainExists } from "./seeded-electron.js";

test.describe("opening files of an imported repository", () => {
  test.skip(!builtMainExists(), "dist/src/main/main.js not built; run bun run build first");
  test.setTimeout(240_000);
  let fixture: ImportFixture | undefined;

  test.afterEach(async () => {
    await fixture?.dispose();
    fixture = undefined;
  });

  test("the file panel opens a source file, a Korean-named file and a ~460-character path and shows their contents", async () => {
    fixture = await launchImportFixture("Open repository files");
    const { app, page, project } = fixture;
    await stubFolderPicker(app, project.root);
    await page.getByTestId(TEST_IDS.panePanelToggle).click();
    await page.getByTestId(chatSidePanelLauncherTestId("file-browser")).click();
    await page.getByTestId("chat-side-panel-add-root").click();

    const panel = page.getByTestId(TEST_IDS.chatSidePanel);
    const detail = panel.getByTestId("chat-side-panel-file-detail");
    const folder = (name: string) => panel.getByTestId("chat-side-panel-fs-folder").filter({ hasText: name });
    const file = (name: string) => panel.getByTestId("chat-side-panel-fs-file").filter({ hasText: name });

    // Adding a folder switches to it and shows its home, as the sidebar's add does; the file panel stays open beside a new chat there.
    await expect(page.getByTestId("sidebar-project-header")).toContainText(project.name, { timeout: 15_000 });
    await page.getByTestId("project-home-new-chat").click();
    await panel.getByTestId("chat-side-panel-root-select").selectOption({ label: project.name });
    await folder("src").click({ timeout: 15_000 });
    await file("index.ts").click();
    await expect(detail).toContainText(SOURCE_MARKER, { timeout: 15_000 });

    // At this panel width the detail replaces the tree; its back button returns to it.
    await panel.getByTestId("chat-side-panel-file-back").click();
    await file(UNICODE_FILE).click();
    await expect(detail).toContainText(UNICODE_MARKER, { timeout: 15_000 });

    await panel.getByTestId("chat-side-panel-file-back").click();
    for (const segment of project.longSegments) await folder(segment).click();
    await file(project.longFile).click();
    await expect(detail).toContainText(LONG_MARKER, { timeout: 15_000 });
  });
});
