// The Windows native capture backend without a window: how a CSS point lands on the physical-pixel image, and the
// test-only helper build (pinned toolchain, locked and offline unless asked to fetch, staleness, other platforms).
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildWindowsWindowCapture, WINDOWS_WINDOW_CAPTURE_TEST_WINDOW, windowsWindowCaptureCargoArgs, windowsWindowCaptureOutput,
} from "../../scripts/build-windows-window-capture.mjs";
import { win32CapturePixel } from "../e2e/ui/native-window-capture-win32-geometry.js";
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

interface Call { readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv }

function fakeCargo(calls: Call[]) {
  return ((_command: string, args: readonly string[], options: { env: NodeJS.ProcessEnv }) => {
    calls.push({ args, env: options.env });
    if (args[0] === "build") {
      const targetDir = args[args.indexOf("--target-dir") + 1] ?? "";
      for (const bin of args.flatMap((arg, index) => args[index - 1] === "--bin" ? [arg] : [])) {
        const output = join(targetDir, "x86_64-pc-windows-msvc", "release", `${bin}.exe`);
        mkdirSync(dirname(output), { recursive: true });
        writeFileSync(output, "exe");
      }
    }
    return { status: 0, error: undefined };
  }) as never;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Windows native capture geometry", () => {
  const geometry = (scale: number) => ({
    width: 1000, height: 700, scale, frame: { x: 99, y: 50, width: 1000, height: 700 }, client: { x: 100, y: 81, width: 998, height: 668 },
  });

  it("maps a CSS point through the page zoom and the window scale onto the client area inside the frame", () => {
    expect(win32CapturePixel(geometry(1), 1, { x: 10, y: 20 })).toEqual({ x: 11, y: 51 });
    expect(win32CapturePixel(geometry(1.5), 1, { x: 10, y: 20 })).toEqual({ x: 16, y: 61 });
    expect(win32CapturePixel(geometry(1.25), 1.1, { x: 33, y: 7 })).toEqual({ x: 46, y: 40 });
  });
});

describe("Windows window capture helper build", () => {
  it("builds with the pinned toolchain, locked and offline, into the checkout cache", () => {
    const root = fixtureRoot();
    const calls: Call[] = [];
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
    const calls: Call[] = [];
    buildWindowsWindowCapture({ root, arch: "x64", platform: "win32", fetch: true, testBuilds: true, spawn: fakeCargo(calls), log: () => {}, env: {} });
    expect(calls.map(call => call.args.slice(0, 2))).toEqual([["fetch", "--locked"], ["build", "--locked"]]);
    expect(calls[1]?.args.slice(-4)).toEqual(["--features", "fixture", "--bin", WINDOWS_WINDOW_CAPTURE_TEST_WINDOW]);
  });

  it("skips an up-to-date helper and rebuilds one older than its sources", () => {
    const calls: Call[] = [];
    buildWindowsWindowCapture({ root: fixtureRoot(NEW), arch: "x64", platform: "win32", ifStale: true, testBuilds: true, spawn: fakeCargo(calls), log: () => {}, env: {} });
    expect(calls).toHaveLength(0);
    const stale = fixtureRoot(NEW);
    writeTimedFile(stale, "native/windows-window-capture/src/main.rs", new Date("2026-03-01T00:00:00Z"));
    buildWindowsWindowCapture({ root: stale, arch: "x64", platform: "win32", ifStale: true, spawn: fakeCargo(calls), log: () => {}, env: {} });
    expect(calls).toHaveLength(1);
  });

  it("does nothing on another platform when stale-checking and refuses an explicit build there", () => {
    const calls: Call[] = [];
    expect(buildWindowsWindowCapture({ root: fixtureRoot(), platform: "darwin", ifStale: true, spawn: fakeCargo(calls) })).toBeNull();
    expect(() => buildWindowsWindowCapture({ root: fixtureRoot(), platform: "linux", spawn: fakeCargo(calls) })).toThrow(/Windows only/u);
    expect(calls).toHaveLength(0);
  });
});
