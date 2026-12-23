/** Shows an opened computer here, in a window with nothing of this Ave in it: no preload, a store of its own, no browser tab an agent could read. */
import { BrowserWindow, session } from "electron";
import { createLogger } from "../lib/logger.js";
import type { OwnComputerOpened } from "../shared/own-computers.js";
import type { OwnComputerSender } from "./own-computer-sender.js";
import { isBackgroundWindowRuntime } from "./e2e-window-presentation.js";

const log = createLogger("remote-environment-view");

export interface RemoteEnvironmentViews {
  open(pairingId: string): Promise<OwnComputerOpened>;
  /** Closes the views of computers that are no longer paired. */
  keep(pairingIds: readonly string[]): void;
}

export function createRemoteEnvironmentViews(sender: Pick<OwnComputerSender, "open">): RemoteEnvironmentViews {
  const views = new Map<string, BrowserWindow>();
  return {
    async open(pairingId) {
      const opened = await sender.open(pairingId);
      if (!opened.ok) return opened;
      const { origin } = new URL(opened.url);
      // Not "persist:": the session cookie goes with the window.
      const own = session.fromPartition(`remote-environment:${pairingId}`);
      own.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
      own.setPermissionCheckHandler(() => false);
      const existing = views.get(pairingId);
      const background = isBackgroundWindowRuntime();
      const view = existing ?? new BrowserWindow({
        width: 1280, height: 860, minWidth: 720, minHeight: 480, title: opened.name, show: !background, focusable: !background, autoHideMenuBar: true,
        webPreferences: { session: own, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false },
      });
      if (!existing) {
        views.set(pairingId, view);
        view.on("page-title-updated", (event) => event.preventDefault());
        view.on("closed", () => {
          views.delete(pairingId);
          void own.clearStorageData().catch((err: unknown) => log.warn({ err }, "the store of a closed view was not cleared"));
        });
        view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        const stay = (event: { preventDefault: () => void }, url: string) => {
          const target = URL.canParse(url) ? new URL(url) : null;
          if (target?.origin !== origin || !target.pathname.startsWith("/environment/")) event.preventDefault();
        };
        view.webContents.on("will-navigate", stay);
        view.webContents.on("will-redirect", stay);
      }
      try {
        await view.loadURL(opened.url);
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.name : "unknown" }, "an opened computer did not show its screen");
        if (!view.isDestroyed()) view.destroy();
        return { ok: false, error: "no-answer" };
      }
      if (existing && !background) view.show();
      return { ok: true };
    },
    keep(pairingIds) {
      for (const [id, view] of [...views]) if (!pairingIds.includes(id) && !view.isDestroyed()) view.destroy();
    },
  };
}
