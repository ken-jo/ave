import { getWindowsDesktopHomeSeal } from "./shared/ave-home.js";
import type { MainWindow } from "./main/main-window-host.js";
import { acquireHostInstanceLock } from "./main/host-instance-lock.js";
import { isAppQuitRequested } from "./main/app-state.js";
import { mainDir } from "./main/main-paths.js";
import { retireWindowsDesktopPathFacts, withWindowsBootPathFacts } from "./shared/windows-boot-path-facts.js";
import { logStartStep } from "./main/start-step-log.js";
import { join } from "node:path";

import { bootstrap as bootstrapHost, type BootLaunch } from "./boot.js";
import { session } from "electron";
import { desktopProxy } from "./boot/desktop-proxy-sessions.js";
import { applyEnvironmentProxy } from "./boot/desktop-environment-proxy.js";
import { createDesktopBootHost } from "./boot/desktop-host-runtime.js";

export async function bootstrap(
  projectRoot: string,
  mainWindow: MainWindow | null,
  getMainWindow: () => MainWindow | null,
  launch: BootLaunch,
  startupSignal?: AbortSignal,
  leaseDesktopFacts = false,
  onSandboxCheckStarted?: () => void,
) {
  startupSignal?.throwIfAborted();
  if (isAppQuitRequested()) return null;
  logStartStep("instance lock");
  await acquireHostInstanceLock();
  startupSignal?.throwIfAborted();
  if (isAppQuitRequested()) return null;
  // Before the first request, so no connection opens on the other route.
  await applyEnvironmentProxy(() => session.defaultSession);
  const host = createDesktopBootHost(projectRoot, desktopProxy());
  logStartStep("host boot");
  const start = () => bootstrapHost(projectRoot, mainWindow, getMainWindow, launch, host, startupSignal, onSandboxCheckStarted);
  if (process.platform !== "win32") return start();
  const lease = leaseDesktopFacts && launch === "interactive" && mainWindow !== null
    ? (result: Awaited<ReturnType<typeof start>>) => {
      if (!result || startupSignal?.aborted || isAppQuitRequested() || mainWindow.isDestroyed()) return undefined;
      const seal = getWindowsDesktopHomeSeal();
      if (seal) mainWindow.once("closed", retireWindowsDesktopPathFacts);
      return seal;
    }
    : undefined;
  return withWindowsBootPathFacts(join(mainDir, "windows-boot-path-facts-worker.js"), start, lease);
}
