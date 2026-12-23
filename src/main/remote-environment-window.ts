/** The window without a picture that works for a computer which opened this one: handlers see an ordinary window of the app. */
import type { TailnetConversationCommandActor } from "./conversation-command-port.js";
import { registerRemoteWindow, unregisterMainWindow } from "./app-state.js";
import { createRemoteWindowHost, type MainWindow } from "./main-window-host.js";
import { runtimeAssetPath } from "./main-paths.js";
import { killTerminalsOwnedBy } from "./terminal/pty-manager.js";

export async function openRemoteWindow(remoteUser: TailnetConversationCommandActor): Promise<MainWindow> {
  const win = createRemoteWindowHost({ show: false, focusable: false, skipTaskbar: true });
  const windowId = win.id;
  registerRemoteWindow(win, remoteUser);
  win.on("closed", () => {
    unregisterMainWindow(win);
    killTerminalsOwnedBy(windowId);
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  // Without its renderer nothing can be asked or told any more; the page opens a new one.
  win.webContents.on("render-process-gone", () => { if (!win.isDestroyed()) win.destroy(); });
  try {
    await win.loadFile(runtimeAssetPath("remote-environment-relay.html"));
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
  return win;
}
