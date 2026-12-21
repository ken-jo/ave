import type { ElectronApplication } from "playwright";

/** The Electron main process id. On win32 Playwright launches Electron through a cmd.exe wrapper (`shell: true`), so
 * `app.process()` is that wrapper, not the process that owns the windows. */
export async function electronMainPid(app: ElectronApplication): Promise<number> {
  const pid = await app.evaluate(() => process.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Electron main process id is invalid: ${String(pid)}`);
  return pid;
}
