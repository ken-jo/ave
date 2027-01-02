import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { aveHome, AVE_HOME_CONFIGURATION_DIRECTORY } from "../shared/ave-home.js";

// Early synchronous readers and the settings writer must agree before services exist. They read before the start has checked
// the home and committed `config/`, so this names the folder and verifies nothing; a write is admitted when it is made.
// `settings.json` in the same folder is the permission document, a store of its own.
export function settingsFilePath(): string {
  return join(aveHome(), AVE_HOME_CONFIGURATION_DIRECTORY, "ave-settings.json");
}

/** What is in the file, for the early readers and the settings alike. Only ENOENT means that there are no settings yet: a folder or a link
 * in the place of the file fails like a file without permission. */
export function readSettingsFileSync(path = settingsFilePath()): Buffer {
  if (!lstatSync(path).isFile()) throw new Error(`The settings file is not a regular file: ${path}`);
  return readFileSync(path);
}

/** Keys stay in the app data folder of the profile, beside the built-in browser's own data. */
export function secretsFilePath(userDataPath: string): string {
  return resolve(userDataPath, "ave-secrets.json");
}
