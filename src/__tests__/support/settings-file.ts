import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { settingsFilePath } from "../../data/settings-file-path.js";

/** The settings file of the test's Ave home, in a folder a test can write before any host has started there. */
export function seedableSettingsFile(): string {
  const path = settingsFilePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return path;
}

export function writeSettingsFile(settings: unknown): void {
  writeFileSync(seedableSettingsFile(), JSON.stringify(settings), "utf-8");
}
