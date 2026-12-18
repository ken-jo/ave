import type { MainWindow } from "./main/main-window-host.js";
import { acquireHostInstanceLock } from "./main/host-instance-lock.js";
import { isAppQuitRequested } from "./main/app-state.js";
import { mainDir } from "./main/main-paths.js";
import { withWindowsBootPathFacts } from "./shared/windows-boot-path-facts.js";
import { join } from "node:path";

import { bootstrap as bootstrapHost, type BootLaunch } from "./boot.js";
import { createDesktopBootHost } from "./boot/desktop-host-runtime.js";

export async function bootstrap(
  projectRoot: string,
  mainWindow: MainWindow | null,
  getMainWindow: () => MainWindow | null,
  launch: BootLaunch,
  startupSignal?: AbortSignal,
  deferPluginStartup = false,
) {
  startupSignal?.throwIfAborted();
  if (isAppQuitRequested()) return null;
  await acquireHostInstanceLock();
  startupSignal?.throwIfAborted();
  if (isAppQuitRequested()) return null;
  const host = createDesktopBootHost(projectRoot);
  const start = () => deferPluginStartup
    ? bootstrapHost(projectRoot, mainWindow, getMainWindow, launch, host, startupSignal, true)
    : bootstrapHost(projectRoot, mainWindow, getMainWindow, launch, host, startupSignal);
  if (process.platform !== "win32") return start();
  return withWindowsBootPathFacts(join(mainDir, "windows-boot-path-facts-worker.js"), start);
}
