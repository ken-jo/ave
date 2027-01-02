import { createLogger } from "../lib/logger.js";

const log = createLogger("ave");

/** Set while the settings file is there but cannot be read: the values in memory are defaults, not what the person chose. */
let unread: { readonly path: string; readonly waiting: Set<() => unknown> } | undefined;

class SettingsNotReadError extends Error {
  readonly code = "AVE_SETTINGS_NOT_READ";
  constructor(readonly path: string) {
    super(`Nothing is sent while the settings cannot be read: ${path}`);
    this.name = "SettingsNotReadError";
  }
}

/** The settings file that could not be read, while that lasts. */
export function unreadSettingsPath(): string | undefined {
  return unread?.path;
}

/** Stops what would leave with settings the person did not choose. */
export function assertSettingsRead(): void {
  if (unread) throw new SettingsNotReadError(unread.path);
}

/** Runs what starts by itself: at once, or when the settings could be read. */
export function whenSettingsRead(start: () => unknown): void {
  if (unread) unread.waiting.add(start);
  else void start();
}

export function holdUntilSettingsRead(path: string): void {
  unread = { path, waiting: new Set() };
}

export function settingsWereRead(): void {
  const waiting = unread?.waiting ?? [];
  unread = undefined;
  for (const start of waiting) {
    void Promise.resolve().then(start).catch((error: unknown) => log.warn({ err: error }, "a start held for the settings failed"));
  }
}
