import { resolve } from "node:path";

// Early synchronous readers and the settings writer must agree before services exist.
export function settingsFilePath(userDataPath: string): string {
  return resolve(userDataPath, "ave-settings.json");
}
