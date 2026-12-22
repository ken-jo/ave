import { expect, test } from "@playwright/test";
import { TEST_IDS, chatSidePanelLauncherTestId } from "../../../src/shared/test-ids.js";
import { makeTestT } from "./i18n.js";
import { expectProjectListed, launchImportFixture, stubFolderPicker, type ImportFixture } from "./real-project-fixture.js";
import { builtMainExists } from "./seeded-electron.js";

const t = makeTestT("ko");

test.describe("importing a real git repository", () => {
  test.skip(!builtMainExists(), "dist/src/main/main.js not built; run bun run build first");
  test.setTimeout(150_000);
  let fixture: ImportFixture | undefined;

  test.afterEach(async () => {
    await fixture?.dispose();
    fixture = undefined;
  });

  test("the sidebar's add-project option lists the picked repository in the sidebar and the composer at once", async () => {
    fixture = await launchImportFixture("Sidebar import");
    const { app, page, project } = fixture;
    await stubFolderPicker(app, project.root);

    await page.getByTestId("sidebar-project-header").click();
    const add = page.getByTestId("project-menu-add");
    await expect(add).toContainText(t("sidebar.projectMenuAddProject"));
    await add.click();

    await expect(page.getByTestId("sidebar-project-header")).toContainText(project.name, { timeout: 15_000 });
    // The add opens the project home; a new chat there brings the composer and its project selector.
    await expect(page.getByTestId("project-home-title")).toHaveText(project.name);
    await page.getByTestId("sidebar-new-chat").click();
    // Moving the focus before the chat has opened cancels it.
    await expect(page.locator("[data-testid=\"composer-project-selector-trigger\"]:visible")).toBeVisible();
    await expectProjectListed(page, project);
  });

  test("a repository dropped on the side panel names its folder, then is listed in the sidebar and the composer at once", async () => {
    fixture = await launchImportFixture("Side panel drop");
    const { page, project } = fixture;
    // The composer offers its project selector in an empty chat; open it before the add, so only the add refreshes the lists.
    await page.getByTestId("sidebar-new-chat").click();
    await expect(page.getByTestId("composer-project-selector-trigger").first()).toBeVisible();
    await page.getByTestId(TEST_IDS.panePanelToggle).click();
    await page.getByTestId(chatSidePanelLauncherTestId("file-browser")).click();
    const zone = page.getByTestId("chat-side-panel-project-roots");
    await expect(zone).toBeVisible();
    const box = await zone.boundingBox();
    if (!box) throw new Error("project-roots drop zone has no bounding box");
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

    // A native file drag: the preload resolves the OS-backed File to the repository's path.
    const cdp = await page.context().newCDPSession(page);
    const data = { items: [], files: [project.root], dragOperationsMask: 1 };
    await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", ...point, data });
    await cdp.send("Input.dispatchDragEvent", { type: "drop", ...point, data });
    await cdp.detach();

    const warning = page.getByTestId("chat-side-panel-root-warning");
    await expect(warning).toBeVisible();
    await expect(warning.getByTestId("chat-side-panel-root-warning-folder")).toHaveText(t("chatPreviewRail.rootWarningFolder", { name: project.name }));
    await warning.getByTestId("chat-side-panel-root-warning-confirm").click();
    await expect(warning).toHaveCount(0);
    await expect(page.getByTestId("chat-side-panel-op-error")).toHaveCount(0);

    // The add switches to the new project, as the sidebar's does; its empty chat offers the selector.
    await expect(page.getByTestId("sidebar-project-header")).toContainText(project.name, { timeout: 15_000 });
    await expect(page.getByTestId("project-home-title")).toHaveText(project.name);
    await page.getByTestId("sidebar-new-chat").click();
    // Moving the focus before the chat has opened cancels it.
    await expect(page.locator("[data-testid=\"composer-project-selector-trigger\"]:visible")).toBeVisible();
    await expectProjectListed(page, project);
  });
});
