import { mkdirSync } from "node:fs";
import { join } from "node:path";

/** The settings file of an isolated Ave home, in a folder a test can write before the app has started there. */
export function e2eSettingsFile(aveHome: string): string {
  const folder = join(aveHome, "config");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return join(folder, "ave-settings.json");
}
