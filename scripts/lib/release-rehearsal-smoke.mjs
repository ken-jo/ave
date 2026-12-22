import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function seedRehearsalSettings(userDataDir, { autoCheckEnabled = false } = {}) {
  if (process.env.AVE_RELEASE_REHEARSAL !== "1") return;
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(join(userDataDir, "ave-settings.json"), JSON.stringify({
    updates: { autoCheckEnabled },
    telemetry: { enabled: false },
  }));
}

export async function verifyRehearsalAppVersion(archive, expected) {
  const { extractFile } = await import("@electron/asar");
  const { version } = JSON.parse(extractFile(archive, "package.json").toString("utf8"));
  assert.equal(version, expected, `Packaged version mismatch: ${archive}`);
  console.log(`Verified packaged version ${version} in ${archive}`);
}
