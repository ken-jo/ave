// The Windows native capture backend without a window: how a CSS point lands on the physical-pixel image, and the
// test-only helper build (pinned toolchain, locked and offline unless asked to fetch, staleness, other platforms).
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildWindowsWindowCapture, WINDOWS_WINDOW_CAPTURE_TEST_WINDOW, windowsWindowCaptureCargoArgs, windowsWindowCaptureOutput,
} from "../../scripts/build-windows-window-capture.mjs";
import type { ElectronApplication } from "playwright";
import { capturedColorDistance, capturedColorTolerance, pointerPositionTolerance } from "../e2e/ui/electron-display-scale.js";
import { electronMainPid } from "../e2e/ui/electron-main-pid.js";
import { assertWin32CaptureMatchesBounds, win32CapturePixel } from "../e2e/ui/native-window-capture-win32-geometry.js";
import { type FakeCargoCall, fakeCargo } from "./fixtures/fake-cargo.js";
import { writeTimedFile } from "./fixtures/timed-file.js";

const roots: string[] = [];
const OLD = new Date("2026-01-01T00:00:00Z");
const NEW = new Date("2026-02-01T00:00:00Z");
const SOURCES = ["rust-toolchain.toml", "scripts/build-windows-window-capture.mjs", "native/windows-window-capture/Cargo.toml",
  "native/windows-window-capture/Cargo.lock", "native/windows-window-capture/src/main.rs", "native/windows-window-capture/src/test-window.rs"];

function fixtureRoot(built?: Date): string {
  const root = mkdtempSync(join(tmpdir(), "ave-window-capture-"));
  roots.push(root);
  for (const source of SOURCES) writeTimedFile(root, source, OLD, source === "rust-toolchain.toml" ? '[toolchain]\nchannel = "1.92.0"\n' : source);
  if (built) {
    for (const executable of [undefined, WINDOWS_WINDOW_CAPTURE_TEST_WINDOW]) {
      const output = windowsWindowCaptureOutput(root, "x64", executable);
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, "exe");
      utimesSync(output, built, built);
    }
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Windows native capture geometry", () => {
  const geometry = { frame: { x: 99, y: 50, width: 1000, height: 700 }, client: { x: 100, y: 81, width: 998, height: 668 } };

  it("maps a CSS point through the page zoom and the pixels per DIP onto the client area inside the frame", () => {
    expect(win32CapturePixel(geometry, 1, 1, { x: 10, y: 20 })).toEqual({ x: 11, y: 51 });
    expect(win32CapturePixel(geometry, 1.5, 1, { x: 10, y: 20 })).toEqual({ x: 16, y: 61 });
    expect(win32CapturePixel(geometry, 1.25, 1.1, { x: 33, y: 7 })).toEqual({ x: 46, y: 40 });
    expect(win32CapturePixel(geometry, 1.11, 1, { x: 600, y: 400 })).toEqual({ x: 667, y: 475 });
  });

  const client = { x: -1700, y: 0, width: 1700, height: 1000 };
  const captured = {
    width: 1702, height: 1001, scale: 1.25, client,
    frame: { x: -1701, y: 0, width: 1702, height: 1001 },
    windowRect: { x: -1710, y: 0, width: 1720, height: 1010 },
  };
  const size = { width: 1360, height: 800 };

  it("keeps visible edges in the image and external resize targets outside the frameless host's logical size", () => {
    expect(() => assertWin32CaptureMatchesBounds(captured, size, size, 1.25)).not.toThrow();
    expect(win32CapturePixel(captured, 1.25, 1, { x: 24, y: 24 })).toEqual({ x: 31, y: 30 });
  });

  it("requires the exact visible image and nested physical rectangles", () => {
    expect(() => assertWin32CaptureMatchesBounds({ ...captured, width: 1701 }, size, size, 1.25)).toThrow("image");
    expect(() => assertWin32CaptureMatchesBounds({ ...captured, windowRect: client }, size, size, 1.25)).toThrow("window rectangle");
    expect(() => assertWin32CaptureMatchesBounds({ ...captured, client: { ...client, x: -1702 } }, size, size, 1.25)).toThrow("inside the captured frame");
  });

  it("reports both scales and the measured rectangles on logical size drift", () => {
    const bounds = { ...size, width: 1362 };
    expect(() => assertWin32CaptureMatchesBounds(captured, bounds, size, 1.25)).toThrow(/window bounds.*frame.*client.*bounds.*content.*scale.*pixelsPerDip/);
    expect(() => assertWin32CaptureMatchesBounds(captured, size, { ...size, height: 802 }, 1.25)).toThrow("content bounds");
  });

  it("rounds within one physical pixel at the display scale including text scaling", () => {
    const rect = { x: 0, y: 0, width: 1512, height: 889 };
    const report = { width: rect.width, height: rect.height, frame: rect, client: rect, windowRect: rect, scale: 1 };
    const bounds = { width: 1362, height: 801 };
    expect(() => assertWin32CaptureMatchesBounds(report, bounds, bounds, 1.11)).not.toThrow();
    expect(() => assertWin32CaptureMatchesBounds(report, bounds, bounds, 1)).toThrow("window bounds");
    expect(() => assertWin32CaptureMatchesBounds(report, { ...bounds, width: 1364 }, bounds, 1.11)).toThrow("window bounds");
  });
});

describe("Electron main process id", () => {
  it("is the pid the main process reports, not the launcher process Playwright holds", async () => {
    const app = { evaluate: async () => 4242, process: () => ({ pid: 17 }) } as unknown as ElectronApplication;
    await expect(electronMainPid(app)).resolves.toBe(4242);
  });

  it("refuses a pid that is not a positive integer", async () => {
    const app = { evaluate: async () => 0 } as unknown as ElectronApplication;
    await expect(electronMainPid(app)).rejects.toThrow("Electron main process id is invalid: 0");
  });
});

describe("Pointer position tolerance", () => {
  it("is exact at integer device scales and half a physical pixel at fractional ones", () => {
    expect(pointerPositionTolerance(1)).toBe(0);
    expect(pointerPositionTolerance(2)).toBe(0);
    expect(pointerPositionTolerance(1.25)).toBe(0.4);
    expect(pointerPositionTolerance(1.11)).toBeCloseTo(0.4505, 4);
  });
});

describe("Captured colour tolerance", () => {
  it("is exact at integer device scales, two per colour channel at fractional ones, and exact for alpha", () => {
    expect(capturedColorTolerance(1)).toBe(0);
    expect(capturedColorTolerance(2)).toBe(0);
    expect(capturedColorTolerance(1.11)).toBe(2);
    expect(capturedColorDistance([179, 0, 199, 255], [180, 0, 200, 255])).toBe(1);
    expect(capturedColorDistance([175, 1, 193, 255], [180, 0, 200, 255])).toBe(7);
    expect(capturedColorDistance([180, 0, 200], [180, 0, 200, 255])).toBe(Number.POSITIVE_INFINITY);
    expect(capturedColorDistance([], [])).toBe(Number.POSITIVE_INFINITY);
    expect(capturedColorDistance([180, 0, 200, 253], [180, 0, 200, 255])).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("Windows window capture helper build", () => {
  it("builds with the pinned toolchain, locked and offline, into the checkout cache", () => {
    const root = fixtureRoot();
    const calls: FakeCargoCall[] = [];
    const build = buildWindowsWindowCapture({ root, arch: "x64", platform: "win32", spawn: fakeCargo(calls), log: () => {}, env: { PATH: "p", CARGO_TARGET_DIR: "elsewhere" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(windowsWindowCaptureCargoArgs(join(root, "native/windows-window-capture/Cargo.toml"), join(root, ".cache/windows-window-capture/target"), "x64"));
    expect(calls[0]?.args).toEqual(expect.arrayContaining(["--locked", "--offline", "--target", "x86_64-pc-windows-msvc"]));
    expect(calls[0]?.env).toMatchObject({ RUSTUP_TOOLCHAIN: "1.92.0", RUSTUP_AUTO_INSTALL: "0", PATH: "p" });
    expect(calls[0]?.env.CARGO_TARGET_DIR).toBeUndefined();
    expect(build).toEqual({ helper: windowsWindowCaptureOutput(root, "x64"), testWindow: undefined });
  });

  it("fetches exactly the locked crates first only when asked, and builds the test window only for test builds", () => {
    const root = fixtureRoot();
    const calls: FakeCargoCall[] = [];
    buildWindowsWindowCapture({ root, arch: "x64", platform: "win32", fetch: true, testBuilds: true, spawn: fakeCargo(calls), log: () => {}, env: {} });
    expect(calls.map(call => call.args.slice(0, 2))).toEqual([["fetch", "--locked"], ["build", "--locked"]]);
    expect(calls[1]?.args.slice(-4)).toEqual(["--features", "fixture", "--bin", WINDOWS_WINDOW_CAPTURE_TEST_WINDOW]);
  });

  it("skips an up-to-date helper and rebuilds one older than its sources", () => {
    const calls: FakeCargoCall[] = [];
    buildWindowsWindowCapture({ root: fixtureRoot(NEW), arch: "x64", platform: "win32", ifStale: true, testBuilds: true, spawn: fakeCargo(calls), log: () => {}, env: {} });
    expect(calls).toHaveLength(0);
    const stale = fixtureRoot(NEW);
    writeTimedFile(stale, "native/windows-window-capture/src/main.rs", new Date("2026-03-01T00:00:00Z"));
    buildWindowsWindowCapture({ root: stale, arch: "x64", platform: "win32", ifStale: true, spawn: fakeCargo(calls), log: () => {}, env: {} });
    expect(calls).toHaveLength(1);
  });

  it("does nothing on another platform when stale-checking and refuses an explicit build there", () => {
    const calls: FakeCargoCall[] = [];
    expect(buildWindowsWindowCapture({ root: fixtureRoot(), platform: "darwin", ifStale: true, spawn: fakeCargo(calls) })).toBeNull();
    expect(() => buildWindowsWindowCapture({ root: fixtureRoot(), platform: "linux", spawn: fakeCargo(calls) })).toThrow(/Windows only/u);
    expect(calls).toHaveLength(0);
  });
});
