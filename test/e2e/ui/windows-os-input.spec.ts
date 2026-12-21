import { expect, test } from "@playwright/test";
import { buildWindowsOsInput } from "../../../scripts/build-windows-os-input.mjs";
import { REPO_ROOT } from "./seeded-electron.js";
import { proveOsInputHelper } from "./windows-os-input-proof.js";

// The Windows OS input helper on plain windows of its own, before the takeover specs rely on it. It moves the real
// cursor and takes the keyboard focus, so it runs only in the opt-in os-focus project, on an idle desktop.
if (process.platform === "win32") {
  test("@os-focus Windows OS input helper delivers exact clicks and keystrokes to its owner window only", async ({ browserName: _browserName }, testInfo) => {
    const build = buildWindowsOsInput({ root: REPO_ROOT, ifStale: true, testBuilds: true });
    if (!build?.testWindow) throw new Error("Windows OS input test window is unavailable");
    const checks = await proveOsInputHelper(build.helper, build.testWindow);
    await testInfo.attach("windows-os-input-proof", { body: JSON.stringify(checks, null, 2), contentType: "application/json" });
    expect(checks.filter((check) => !check.ok)).toEqual([]);
  });
}
