import { promises as fs } from "node:fs";
import { expect, test } from "@playwright/test";
import { buildWindowsWindowCapture } from "../../../scripts/build-windows-window-capture.mjs";
import { proveWindowCaptureHelper } from "./native-window-capture-win32-proof.js";
import { REPO_ROOT } from "./seeded-electron.js";

// The Windows capture helper on a plain window of its own, before the browser UI specs rely on it: exact physical pixels,
// a covered window, a DPI-unaware window, Ave's frameless style, and no activation. No Ave or Electron window is involved.
if (process.platform === "win32") {
  test("native window capture helper captures exact window pixels without activating it", async ({ browserName: _browserName }, testInfo) => {
    const build = buildWindowsWindowCapture({ root: REPO_ROOT, ifStale: true, testBuilds: true });
    if (!build?.testWindow) throw new Error("Native capture test window is unavailable");
    const outDir = testInfo.outputPath("native-window-capture-proof");
    await fs.mkdir(outDir, { recursive: true });
    const proofs = await proveWindowCaptureHelper(build.helper, build.testWindow, outDir);
    await testInfo.attach("native-window-capture-proof", { body: JSON.stringify(proofs, null, 2), contentType: "application/json" });
    expect(proofs.map(({ label, failures }) => ({ label, failures }))).toEqual(proofs.map(({ label }) => ({ label, failures: [] })));
  });
}
