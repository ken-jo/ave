import { test, expect } from "./fixtures.js";
import { setWindowSize } from "./seeded-electron.js";
import { writeFileSync } from "node:fs";
import { captureCommandMenus, capturedCommandMenus } from "./command-menu.js";

// Native command-menu geometry is outside the renderer; assert that fixed action controls stay visible.

const ADD_BUTTON = '[data-testid="iab-add-button"]';
const ACTION_BAR = '[data-testid="input-action-bar"]';
const TRAILING = '[data-testid="iab-trailing"]';
const STATUS_ROW = '[data-testid="iab-status-row"]';
const PERMISSION = '[data-testid="iab-status-permission"]';

test.use({ seedPermissionMode: "strict" });

test("narrow composer keeps the add button in the bar and opens the command menu", async ({ app, mainWindow, t }, testInfo) => {
  await setWindowSize(app, 400, 760, mainWindow);
  await expect(mainWindow.getByTestId("app-shell")).toHaveAttribute("data-sidebar-state", "rail");
  await expect(mainWindow.locator(PERMISSION)).toHaveAttribute("data-mode", "strict");

  const add = mainWindow.locator(ADD_BUTTON);
  await expect(add).toBeVisible({ timeout: 30_000 });
  await expect(add).toHaveAccessibleName(t("inputActionBar.addActions"));
  await expect(mainWindow.getByTestId("iab-leading").getByRole("button")).toHaveCount(1);
  await expect(mainWindow.getByTestId("composer-shortcuts-button")).toHaveCount(0);

  const geometry = await mainWindow.evaluate(({ addButton, actionBar, trailing, statusRow, permission }) => {
    const btn = document.querySelector(addButton) as HTMLElement | null;
    const bar = document.querySelector(actionBar) as HTMLElement | null;
    const trail = document.querySelector(trailing) as HTMLElement | null;
    const status = document.querySelector(statusRow) as HTMLElement | null;
    const permissionCell = document.querySelector(permission) as HTMLElement | null;
    const send = trail?.querySelector('[data-testid="composer-send-button"]');
    if (!btn || !bar || !trail || !status || !permissionCell || !send) {
      return { ok: false as const };
    }
    const btnRect = btn.getBoundingClientRect();
    const barRect = bar.getBoundingClientRect();
    const trailRect = trail.getBoundingClientRect();
    const statusRect = status.getBoundingClientRect();
    const statusParentRect = (status.parentElement ?? document.body).getBoundingClientRect();
    const permissionRect = permissionCell.getBoundingClientRect();
    const trailStyle = getComputedStyle(trail);
    return {
      ok: true as const,
      vw: window.innerWidth,
      buttonLeft: btnRect.left,
      buttonRight: btnRect.right,
      buttonWidth: btnRect.width,
      barLeft: barRect.left,
      barRight: barRect.right,
      trailingRight: trailRect.right,
      statusRight: statusRect.right,
      statusInsideActionBar: bar.contains(status),
      statusWrap: getComputedStyle(status).flexWrap,
      sendLeft: send.getBoundingClientRect().left,
      sendRight: send.getBoundingClientRect().right,
      statusParentRight: statusParentRect.right,
      statusOverflow: status.scrollWidth - status.clientWidth,
      statusChildren: Array.from(status.children, child => {
        const rect = child.getBoundingClientRect();
        return { text: child.textContent, left: rect.left, top: rect.top, right: rect.right, width: rect.width };
      }),
      permissionWidth: permissionRect.width,
      trailingOverflowX: trailStyle.overflowX,
      permissionOverflow: permissionCell.scrollWidth - permissionCell.clientWidth,
      permissionRight: permissionRect.right,
    };
  }, {
    addButton: ADD_BUTTON,
    actionBar: ACTION_BAR,
    trailing: TRAILING,
    statusRow: STATUS_ROW,
    permission: PERMISSION,
  });

  writeFileSync(testInfo.outputPath("narrow-composer-geometry.json"), JSON.stringify(geometry, null, 2));
  await mainWindow.screenshot({ path: testInfo.outputPath("narrow-composer.png") });
  expect(geometry.ok).toBe(true);
  if (!geometry.ok) return;

  expect(geometry.buttonWidth).toBeGreaterThan(20);
  expect(geometry.buttonLeft).toBeGreaterThanOrEqual(geometry.barLeft);
  expect(geometry.buttonRight).toBeLessThanOrEqual(geometry.barRight);
  expect(geometry.buttonRight).toBeLessThanOrEqual(geometry.vw);
  expect(geometry.trailingRight).toBeLessThanOrEqual(geometry.barRight);
  expect(geometry.statusInsideActionBar).toBe(true);
  expect(geometry.statusWrap).toBe("nowrap");
  expect(geometry.statusRight).toBeLessThanOrEqual(geometry.sendLeft);
  expect(geometry.sendRight).toBeLessThanOrEqual(geometry.barRight);
  expect(geometry.statusRight).toBeLessThanOrEqual(geometry.statusParentRight);
  expect(geometry.statusRight).toBeLessThanOrEqual(geometry.vw);
  expect(geometry.statusOverflow).toBeLessThanOrEqual(0);
  expect(geometry.permissionWidth).toBeGreaterThan(0);
  expect(geometry.trailingOverflowX).toBe("hidden");
  expect(geometry.permissionOverflow).toBeLessThanOrEqual(0);
  expect(geometry.permissionRight).toBeLessThanOrEqual(geometry.statusRight);

  await captureCommandMenus(app);
  await add.click();
  const menu = mainWindow.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveCount(2);
  await expect(menu.getByTestId("iab-attach-button")).toHaveAccessibleName(t("inputActionBar.attachFile"));
  await expect(menu.getByTestId("slash-picker-trigger")).toHaveAccessibleName(t("inputActionBar.commandsAndRoles"));
  await expect(menu).toHaveAttribute("data-side", "top");
  await expect(menu).toHaveAttribute("data-align", "start");
  const placement = () => menu.evaluate((panel, selector) => {
    const button = document.querySelector(selector)?.getBoundingClientRect();
    if (!button) throw new Error("Missing add button");
    const rect = panel.getBoundingClientRect();
    return { leftDelta: rect.left - button.left, aboveGap: button.top - rect.bottom };
  }, ADD_BUTTON);
  await expect.poll(async () => {
    const { leftDelta, aboveGap } = await placement();
    return Math.max(Math.abs(leftDelta), Math.abs(aboveGap - 4));
  }).toBeLessThanOrEqual(1);
  writeFileSync(testInfo.outputPath("narrow-add-menu.json"), JSON.stringify(await placement(), null, 2));
  await mainWindow.screenshot({ path: testInfo.outputPath("narrow-add-menu.png") });
  await mainWindow.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(add).toBeFocused();
  await add.press("Enter");
  await menu.getByTestId("slash-picker-trigger").click();
  await expect.poll(async () => (await capturedCommandMenus(app)).length).toBe(1);
  await expect(menu).toBeHidden();
  await mainWindow.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
  await expect.poll(async () => (await capturedCommandMenus(app)).length).toBe(2);

  // The focused menu item is portaled outside the bar and disappears when the two wide controls return.
  await add.press("Enter");
  await expect(menu.getByTestId("iab-attach-button")).toBeFocused();
  await setWindowSize(app, 1280, 800, mainWindow);
  await expect(menu).toBeHidden();
  await expect(add).toHaveCount(0);
  await expect(mainWindow.getByTestId("slash-picker-trigger")).toBeFocused();
  await setWindowSize(app, 400, 760, mainWindow);
  await expect(add).toBeFocused();
});
