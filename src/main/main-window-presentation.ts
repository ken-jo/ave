import { isBackgroundWindowRuntime, showWindowForRuntime } from "./e2e-window-presentation.js";
import type { MainWindow } from "./main-window-host.js";

// The startup window stays hidden across document loads until an explicit open.
const hiddenStartupWindows = new WeakSet<MainWindow>();

export function holdMainWindowForExplicitShow(win: MainWindow): void {
  hiddenStartupWindows.add(win);
}

export function showMainWindowAfterLoad(win: MainWindow): void {
  if (!hiddenStartupWindows.has(win)) showMainWindow(win);
}

export function showMainWindow(win: MainWindow): void {
  if (win.isDestroyed()) return;
  hiddenStartupWindows.delete(win);
  if (win.isMinimized()) win.restore();
  if (isBackgroundWindowRuntime()) {
    win.showInactive();
    return;
  }
  win.show();
  win.focus();
  win.webContents.focus();
  win.moveTop();
}

export function showMainWindowFromNotification(win: MainWindow): void {
  hiddenStartupWindows.delete(win);
  if (win.isMinimized()) win.restore();
  showWindowForRuntime(win);
  if (!isBackgroundWindowRuntime()) win.focus();
}
