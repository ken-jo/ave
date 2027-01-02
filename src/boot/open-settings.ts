import { SettingsService, type SettingsServiceOptions } from "../data/settings-store.js";
import { retryOnFileLock, SYNC_UI_BLOCKING_ATTEMPTS } from "../lib/transient-fs-lock-retry.js";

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
    return settings;
  }
}
