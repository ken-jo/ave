/** Give each test file its own home within the per-run root, removed at teardown. */
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { getBuiltinModule } from "node:process";
import { afterAll, afterEach, aroundAll, beforeEach, expect, vi } from "vitest";
import { cleanupAfterClosing, srtWinCopyCleanupError } from "./support/fixture-cleanup.js";
import { installWindowsNativeTripwire } from "./support/windows-native-tripwire.js";

const srtWinCopyDisposers = vi.hoisted(() => new Map<string, () => void>());
vi.mock("../permissions/srt-win-copy-owner.js", () => ({
  _registerSrtWinCopyForTest(directory: string, dispose: () => void): void {
    srtWinCopyDisposers.set(directory, dispose);
  },
}));

async function disposeSrtWinCopies(): Promise<void> {
  if (srtWinCopyDisposers.size === 0) return;
  const { lstatSync } = getBuiltinModule("node:fs");
  try {
    await cleanupAfterClosing([], [...srtWinCopyDisposers].map(([directory, dispose]) => () => {
      try {
        dispose();
        if (lstatSync(directory, { throwIfNoEntry: false }) === undefined) return;
      } catch (error) {
        throw srtWinCopyCleanupError(directory, error);
      }
      throw new Error("[sandbox-copy-cleanup] private helper directory survived disposal");
    }));
  } finally {
    srtWinCopyDisposers.clear();
  }
}

// This file owns its copies, including those made before a dependency probe fails or skips the suite.
aroundAll(async (runSuite) => {
  try {
    await runSuite();
  } finally {
    await disposeSrtWinCopies();
  }
});

// Match the installed test input without changing production trust.
vi.mock("../permissions/generated/srt-win-build-receipts.js", async (importOriginal) => {
  const { default: generated } = await importOriginal<typeof import("../permissions/generated/srt-win-build-receipts.js")>();
  const { selectSrtWinTestReceipts } = await import("./support/srt-win-build-receipts.js");
  return { default: selectSrtWinTestReceipts(generated) };
});

// Suites answer every drive as local and spawn no drive classifier; windows-drive-locality.test.ts checks the classifier.
vi.mock("../shared/windows-drive-locality.js", () => ({ queryDriveIdentity: () => ({ local: true }), setWindowsDriveQueryForTest: () => undefined }));

// Capture the real host before suite code can replace process.platform.
const HOST_TYPE = getBuiltinModule("node:os").type();
const host = HOST_TYPE === "Windows_NT" ? "win32" : HOST_TYPE === "Darwin" ? "darwin" : "linux";
let tripwire = await installWindowsNativeTripwire(host, () => expect.getState().testPath);
const reportNativeViolation = (): void => {
  // Native readers deliberately catch I/O errors. A caught violation must still
  // fail the suite with the original actionable diagnostic.
  const error = tripwire.takeViolation();
  if (error) throw error;
};
afterEach(reportNativeViolation);
beforeEach(async () => {
  tripwire.restore();
  tripwire = await installWindowsNativeTripwire(host, () => expect.getState().testPath);
});
afterAll(() => {
  tripwire.restore();
  reportNativeViolation();
});

// Do not import the guard before suite mocks register. Module isolation is required for per-file homes.

const runHome = process.env.AVE_TEST_RUN_HOME;
if (runHome === undefined) {
  throw new Error(
    "AVE_TEST_RUN_HOME is unset: vitest.globalSetup.ts makes the run's Ave home before any test file loads",
  );
}
process.env.AVE_HOME = mkdtempSync(join(runHome, "f-"));
