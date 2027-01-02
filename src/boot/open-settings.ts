import { settingsFilePath } from "../data/settings-file-path.js";
import { holdUntilSettingsRead, settingsWereRead, unreadSettingsPath } from "../data/settings-read-state.js";
import { SettingsService, type SettingsServiceOptions } from "../data/settings-store.js";
import { createLogger } from "../lib/logger.js";
import { retryOnFileLock, SYNC_UI_BLOCKING_ATTEMPTS } from "../lib/transient-fs-lock-retry.js";

const log = createLogger("ave");
const SETTINGS_RETRY_MS = 30_000;

/** Open the settings. While another program holds the file, wait for it up to one second, without blocking, before anything uses the values. */
export async function openSettings(options: SettingsServiceOptions): Promise<SettingsService> {
  let settings: SettingsService | undefined;
  try {
    return await retryOnFileLock(async () => {
      settings = undefined;
      settings = new SettingsService(options);
      settings.assertRead();
      return settings;
    }, SYNC_UI_BLOCKING_ATTEMPTS);
  } catch (error) {
    if (!settings) throw error;
    log.warn({ err: error }, "boot: the settings cannot be read; nothing is sent until they can");
    holdUntilSettingsRead(settingsFilePath(options.userDataPath));
    return settings;
  }
}

/** Reads settings that could not be read at the start again until they can be. Returns the stop for the quit. */
export function retryUnreadSettings(
  settings: Pick<SettingsService, "readAgain">, tell: (notice: "unreadable" | "readAgain", path: string) => void,
): () => void {
  const path = unreadSettingsPath();
  let due: ReturnType<typeof setTimeout> | undefined;
  let stopped = path === undefined;
  const arm = () => {
    if (stopped || path === undefined) return;
    due = setTimeout(async () => {
      try {
        if (!await settings.readAgain(() => stopped)) return arm();
      } catch (error) {
        log.warn({ err: error }, "the settings could not be read again");
        return arm();
      }
      settingsWereRead();
      tell("readAgain", path);
    }, SETTINGS_RETRY_MS);
    due.unref?.();
  };
  if (path !== undefined) tell("unreadable", path);
  arm();
  return () => { stopped = true; clearTimeout(due); };
}
