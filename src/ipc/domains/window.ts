import { mainWindowForContents } from "../../main/app-state.js";
import { BrowserWindow, ipcMain, type BaseWindow as ElectronBaseWindow, type IpcMainInvokeEvent } from "electron";
import { validateHostRendererSender, auditUnauthorized } from "../gated.js";
import { CHANNELS } from "../../contract/app-contract.js";
import type { IpcDeps } from "../types.js";
import { isWindowControlOwned } from "../window-control-registry.js";
export { registerWindowEventListeners } from "../../main/window-event-listeners.js";

export function registerWindowHandlers(deps: IpcDeps): void {
  const { getMainWindow } = deps;
  const getSenderWindow = (e: IpcMainInvokeEvent): ElectronBaseWindow | null =>
    (mainWindowForContents(e.sender) ?? BrowserWindow.fromWebContents(e.sender));
  const getSenderWindowOrMain = (e: IpcMainInvokeEvent): ElectronBaseWindow | null =>
    getSenderWindow(e) ?? getMainWindow();
  const canUseWindowControl = (e: IpcMainInvokeEvent): boolean =>
    validateHostRendererSender(e) || isWindowControlOwned(e.sender);

  ipcMain.handle(CHANNELS.window.minimize, (e) => {
    if (!canUseWindowControl(e)) { auditUnauthorized(CHANNELS.window.minimize); return; }
    getSenderWindowOrMain(e)?.minimize();
  });

  ipcMain.handle(CHANNELS.window.toggleMaximize, (e) => {
    if (!canUseWindowControl(e)) { auditUnauthorized(CHANNELS.window.toggleMaximize); return; }
    const win = getSenderWindowOrMain(e);
    if (!win) return;
    win.isMaximized() ? win.unmaximize() : win.maximize();
  });

  ipcMain.handle(CHANNELS.window.close, (e) => {
    if (!canUseWindowControl(e)) { auditUnauthorized(CHANNELS.window.close); return; }
    getSenderWindow(e)?.close();
  });
}
