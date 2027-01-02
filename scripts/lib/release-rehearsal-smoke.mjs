import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A rehearsal also starts published versions. Those before the settings moved into the Ave home read the app data folder. */
export function writeReleaseSettings(userDataDir, aveHomeDir, settings) {
  const text = JSON.stringify(settings);
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(join(userDataDir, "ave-settings.json"), text);
  if (aveHomeDir === undefined) return;
  const folder = join(aveHomeDir, "config");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "ave-settings.json"), text, { mode: 0o600 });
}

export function seedRehearsalSettings(userDataDir, aveHomeDir, { autoCheckEnabled = false } = {}) {
  if (process.env.AVE_RELEASE_REHEARSAL !== "1") return;
  writeReleaseSettings(userDataDir, aveHomeDir, { updates: { autoCheckEnabled }, telemetry: { enabled: false } });
}

export async function verifyRehearsalAppVersion(archive, expected) {
  const { extractFile } = await import("@electron/asar");
  const { version } = JSON.parse(extractFile(archive, "package.json").toString("utf8"));
  assert.equal(version, expected, `Packaged version mismatch: ${archive}`);
  console.log(`Verified packaged version ${version} in ${archive}`);
}
