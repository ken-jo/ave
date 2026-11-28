import { test, expect } from "./fixtures.js";
import { setWindowSize } from "./seeded-electron.js";
import { MAIN_WINDOW_MIN_HEIGHT } from "../../../src/shared/shell-geometry.js";
import { writeFileSync } from "node:fs";

// Native command-menu geometry is outside the renderer; assert that fixed action controls stay visible.

const COMMAND_BUTTON = '[data-testid="slash-picker-trigger"]';
const ACTION_BAR = '[data-testid="input-action-bar"]';
const TRAILING = '[data-testid="iab-trailing"]';
const STATUS_ROW = '[data-testid="iab-status-row"]';
const PERMISSION = '[data-testid="iab-status-permission"]';

test("command button stays inside the action bar at narrow width", async ({ app, mainWindow }, testInfo) => {
  await setWindowSize(app, 460, MAIN_WINDOW_MIN_HEIGHT, mainWindow);
  await expect(mainWindow.getByTestId("app-shell")).toHaveAttribute("data-sidebar-state", "rail");
  await mainWindow.evaluate(() => {
    window.dispatchEvent(new CustomEvent("ave:permissions:mode-changed", {
      detail: { mode: "auto" },
    }));
  });

  await mainWindow.locator(COMMAND_BUTTON).waitFor({ state: "visible", timeout: 30_000 });

  const geometry = await mainWindow.evaluate(({ commandButton, actionBar, trailing, statusRow, permission }) => {
    const btn = document.querySelector(commandButton) as HTMLElement | null;
    const bar = document.querySelector(actionBar) as HTMLElement | null;
    const trail = document.querySelector(trailing) as HTMLElement | null;
    const status = document.querySelector(statusRow) as HTMLElement | null;
    const permissionCell = document.querySelector(permission) as HTMLElement | null;
    const help = trail?.querySelector('[data-testid="composer-shortcuts-button"]');
    const send = trail?.querySelector('[data-testid="composer-send-button"]');
    if (!btn || !bar || !trail || !status || !permissionCell || !help || !send) {
      return { ok: false as const };
    }
    const btnRect = btn.getBoundingClientRect();
    const barRect = bar.getBoundingClientRect();
    const trailRect = trail.getBoundingClientRect();
    const statusRect = status.getBoundingClientRect();
    const statusParentRect = (status.parentElement ?? document.body).getBoundingClientRect();
    const permissionRect = permissionCell.getBoundingClientRect();
    const trailStyle = getComputedStyle(trail);
    const permissionStyle = getComputedStyle(permissionCell);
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
      helpLeft: help.getBoundingClientRect().left,
      sendRight: send.getBoundingClientRect().right,
      statusParentRight: statusParentRect.right,
      statusOverflow: status.scrollWidth - status.clientWidth,
      statusChildren: Array.from(status.children, child => {
        const rect = child.getBoundingClientRect();
        return { text: child.textContent, left: rect.left, top: rect.top, right: rect.right, width: rect.width };
      }),
      permissionWidth: permissionRect.width,
      trailingOverflowX: trailStyle.overflowX,
      permissionOverflowX: permissionStyle.overflowX,
    };
  }, {
    commandButton: COMMAND_BUTTON,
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
  expect(geometry.statusRight).toBeLessThanOrEqual(geometry.helpLeft);
  expect(geometry.sendRight).toBeLessThanOrEqual(geometry.barRight);
  expect(geometry.statusRight).toBeLessThanOrEqual(geometry.statusParentRight);
  expect(geometry.statusRight).toBeLessThanOrEqual(geometry.vw);
  expect(geometry.statusOverflow).toBeLessThanOrEqual(0);
  expect(geometry.permissionWidth).toBeGreaterThan(0);
  expect(geometry.trailingOverflowX).toBe("hidden");
  expect(geometry.permissionOverflowX).toBe("hidden");
});
