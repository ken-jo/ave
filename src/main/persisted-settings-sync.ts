// Boot readers run before SettingsService exists. Missing, corrupt, or mistyped data returns undefined. Each caller owns its default; this shared parser
// must not invent one.
import { readSettingsFileSync } from "../data/settings-file-path.js";
import { createLogger } from "../lib/logger.js";
import { isRecord } from "../shared/is-record.js";

const log = createLogger("ave");

// Boot defaults on unreadable settings; the settings service, which opens later, holds what is sent and tells the person.
export function readPersistedSettingsSync(): Record<string, unknown> | undefined {
  try {
    const settings: unknown = JSON.parse(readSettingsFileSync().toString("utf8"));
    if (isRecord(settings)) return settings;
    log.warn("the settings file holds no settings; this start uses defaults until the settings are open");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn({ err: error }, "the settings file cannot be read yet; this start uses defaults until the settings are open");
  }
  return undefined;
}

export function readPersistedSystemSectionSync(): Record<string, unknown> | undefined {
  const system = readPersistedSettingsSync()?.system;
  return isRecord(system) ? system : undefined;
}

// A `system.<key>` boolean, or `undefined` when it is absent or not a boolean.
export function readPersistedSystemBooleanSync(key: string): boolean | undefined {
  const value = readPersistedSystemSectionSync()?.[key];
  return typeof value === "boolean" ? value : undefined;
}
