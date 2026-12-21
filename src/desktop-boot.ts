import { createLogger } from "./lib/logger.js";
import { getWindowsDesktopHomeSeal } from "./shared/ave-home.js";
import type { MainWindow } from "./main/main-window-host.js";
import { acquireHostInstanceLock } from "./main/host-instance-lock.js";
import { isAppQuitRequested } from "./main/app-state.js";
import { mainDir } from "./main/main-paths.js";
import { retireWindowsDesktopPathFacts, withWindowsBootPathFacts } from "./shared/windows-boot-path-facts.js";
import { join } from "node:path";

import { bootstrap as bootstrapHost, type BootLaunch } from "./boot.js";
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
  await acquireHostInstanceLock();
  startupSignal?.throwIfAborted();
  if (isAppQuitRequested()) return null;
  const host = createDesktopBootHost(projectRoot);
  const start = async () => {
    const services = await bootstrapHost(projectRoot, mainWindow, getMainWindow, launch, host, startupSignal, onSandboxCheckStarted);
    if (services && ["win32", "darwin", "linux"].includes(process.platform) && launch === "interactive" && process.env.AVE_HELPER_DAEMON === "1") {
      try {
        const { startDesktopHelper } = await import("./main/desktop-helper.js");
        startupSignal?.throwIfAborted();
        if (!isAppQuitRequested()) await startDesktopHelper(host);
      } catch (error) {
        startupSignal?.throwIfAborted();
        createLogger("helper-daemon").error({ err: error }, "Helper daemon unavailable at startup");
      }
      startupSignal?.throwIfAborted();
    }
    return services;
  };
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
