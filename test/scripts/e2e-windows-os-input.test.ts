// The Windows OS input backend of the os-focus specs without a window: which xdotool shapes it accepts, how a DIP point
// lands on a physical pixel, the helper arguments, and the test-only helper build (pinned toolchain, locked and offline
// unless asked to fetch, staleness, other platforms).
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildWindowsOsInput, WINDOWS_OS_INPUT_TEST_WINDOW, windowsOsInputCargoArgs, windowsOsInputOutput,
} from "../../scripts/build-windows-os-input.mjs";
import { parseOsInputArgs, windowsOsInputArgv, windowsPhysicalPoint } from "../e2e/ui/windows-os-input-args.js";
import { writeTimedFile } from "./fixtures/timed-file.js";

const roots: string[] = [];
const OLD = new Date("2026-01-01T00:00:00Z");
const NEW = new Date("2026-02-01T00:00:00Z");
const SOURCES = ["rust-toolchain.toml", "scripts/build-windows-os-input.mjs", "native/windows-os-input/Cargo.toml",
  "native/windows-os-input/Cargo.lock", "native/windows-os-input/src/main.rs", "native/windows-os-input/src/test-window.rs"];
const OWNER = { hwnd: "1312042", pid: 4242 };

function fixtureRoot(built?: Date): string {
  const root = mkdtempSync(join(tmpdir(), "ave-os-input-"));
  roots.push(root);
  for (const source of SOURCES) writeTimedFile(root, source, OLD, source === "rust-toolchain.toml" ? '[toolchain]\nchannel = "1.92.0"\n' : source);
  if (built) {
    for (const executable of [undefined, WINDOWS_OS_INPUT_TEST_WINDOW]) {
      const output = windowsOsInputOutput(root, "x64", executable);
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

describe("Windows OS input commands", () => {
  it("accepts exactly the xdotool shapes the os-focus specs send", () => {
    expect(parseOsInputArgs(["getwindowfocus"])).toEqual({ kind: "getwindowfocus" });
    expect(parseOsInputArgs(["mousemove", "--sync", "-12", "840"])).toEqual({ kind: "mousemove", x: -12, y: 840 });
    expect(parseOsInputArgs(["click", "1"])).toEqual({ kind: "click" });
    expect(parseOsInputArgs(["windowraise", "1312042"])).toEqual({ kind: "windowraise", window: "1312042" });
    expect(parseOsInputArgs(["windowfocus", "--sync", "1312042"])).toEqual({ kind: "windowfocus", window: "1312042" });
    expect(parseOsInputArgs(["type", "--clearmodifiers", "--delay", "4", "--", "HOSTDRAFT"]))
      .toEqual({ kind: "type", delay: 4, clearModifiers: true, text: "HOSTDRAFT" });
    expect(parseOsInputArgs(["type", "--", "-- PAGEKEYS"])).toEqual({ kind: "type", delay: undefined, clearModifiers: false, text: "-- PAGEKEYS" });
  });

  it("refuses every other shape", () => {
    for (const args of [
      [], ["getwindowfocus", "1"], ["mousemove", "10", "20"], ["mousemove", "--sync", "1.5", "2"], ["click", "3"], ["click"],
      ["windowraise", "-1"], ["windowfocus", "1312042"], ["type", "PAGEKEYS"], ["type", "--", "a", "b"], ["type", "--delay", "--", "a"],
      ["type", "--window", "1", "--", "a"], ["key", "ctrl+v"],
    ]) expect(() => parseOsInputArgs(args), JSON.stringify(args)).toThrow(/Unsupported OS input command/);
  });

  it("builds the helper arguments for one owner window", () => {
    expect(windowsOsInputArgv({ kind: "getwindowfocus" }, OWNER)).toEqual(["foreground"]);
    expect(windowsOsInputArgv({ kind: "mousemove", x: 1, y: 2 }, OWNER, { x: 2051, y: 977 })).toEqual(["move", "1312042", "4242", "2051", "977"]);
    expect(windowsOsInputArgv({ kind: "click" }, OWNER)).toEqual(["click", "1312042", "4242"]);
    expect(windowsOsInputArgv(parseOsInputArgs(["type", "--clearmodifiers", "--delay", "4", "--", "AFTERAGENT"]), OWNER))
      .toEqual(["type", "1312042", "4242", "--delay", "4", "--clearmodifiers", "--", "AFTERAGENT"]);
    expect(windowsOsInputArgv(parseOsInputArgs(["type", "--", "PAGEKEYS"]), OWNER)).toEqual(["type", "1312042", "4242", "--", "PAGEKEYS"]);
    expect(() => windowsOsInputArgv({ kind: "mousemove", x: 1, y: 2 }, OWNER)).toThrow(/physical point/);
    expect(() => windowsOsInputArgv({ kind: "windowfocus", window: "1312042" }, OWNER)).toThrow(/through Electron/);
  });
});

describe("Windows OS input coordinates", () => {
  const content = { x: 100, y: 50, width: 1360, height: 800 };

  it("keeps DIPs as physical pixels at 100%", () => {
    expect(windowsPhysicalPoint({ x: 780, y: 450 }, content, { client: { x: 100, y: 50, width: 1360, height: 800 }, dpi: 96 }))
      .toEqual({ x: 780, y: 450 });
  });

  it("scales the offset from the content origin by the window DPI and adds the physical client origin", () => {
    expect(windowsPhysicalPoint({ x: 780, y: 450 }, content, { client: { x: 150, y: 75, width: 2040, height: 1200 }, dpi: 144 }))
      .toEqual({ x: 150 + 1020, y: 75 + 600 });
    expect(windowsPhysicalPoint({ x: 101, y: 51 }, content, { client: { x: 200, y: 100, width: 2720, height: 1600 }, dpi: 192 }))
      .toEqual({ x: 202, y: 102 });
    // A window on a monitor left of the primary: DIP and physical origins differ, and only the offset is scaled.
    expect(windowsPhysicalPoint({ x: -1500, y: 300 }, { x: -1700, y: 200, width: 900, height: 800 },
      { client: { x: -3000, y: 300, width: 1125, height: 1000 }, dpi: 120 })).toEqual({ x: -3000 + 250, y: 300 + 125 });
  });

  it("refuses a client area that does not match the content bounds at the window scale", () => {
    expect(() => windowsPhysicalPoint({ x: 780, y: 450 }, content, { client: { x: 100, y: 50, width: 1360, height: 800 }, dpi: 144 }))
      .toThrow(/does not match content bounds/);
    expect(windowsPhysicalPoint({ x: 780, y: 450 }, content, { client: { x: 100, y: 50, width: 1361, height: 800 }, dpi: 96 }))
      .toEqual({ x: 780, y: 450 });
    expect(() => windowsPhysicalPoint({ x: 780, y: 450 }, content, { client: { x: 100, y: 50, width: 1360, height: 800 }, dpi: 0 }))
      .toThrow(/Invalid window DPI/);
  });

  it("refuses a point outside the client area", () => {
    const window = { client: { x: 150, y: 75, width: 2040, height: 1200 }, dpi: 144 };
    expect(() => windowsPhysicalPoint({ x: 99, y: 450 }, content, window)).toThrow(/outside the client area/);
    expect(() => windowsPhysicalPoint({ x: 780, y: 850 }, content, window)).toThrow(/outside the client area/);
  });
});

describe("Windows OS input helper build", () => {
  it("builds locked and offline with the pinned toolchain into the cache", () => {
    const root = fixtureRoot();
    const calls: Call[] = [];
    const build = buildWindowsOsInput({ root, arch: "x64", platform: "win32", log: () => {}, spawn: fakeCargo(calls), env: { CARGO_TARGET_DIR: "elsewhere" } });
    expect(build).toEqual({ helper: windowsOsInputOutput(root, "x64"), testWindow: undefined });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(windowsOsInputCargoArgs(join(root, "native", "windows-os-input", "Cargo.toml"),
      join(root, ".cache", "windows-os-input", "target"), "x64"));
    expect(calls[0]?.args.slice(0, 3)).toEqual(["build", "--locked", "--offline"]);
    expect(calls[0]?.env).toMatchObject({ RUSTUP_TOOLCHAIN: "1.92.0", RUSTUP_AUTO_INSTALL: "0" });
    expect(calls[0]?.env.CARGO_TARGET_DIR).toBeUndefined();
  });

  it("adds the test window only for test builds and fetches only when asked", () => {
    const root = fixtureRoot();
    const calls: Call[] = [];
    const build = buildWindowsOsInput({ root, arch: "x64", platform: "win32", testBuilds: true, fetch: true, log: () => {}, spawn: fakeCargo(calls), env: {} });
    expect(build?.testWindow).toBe(windowsOsInputOutput(root, "x64", WINDOWS_OS_INPUT_TEST_WINDOW));
    expect(calls.map(call => call.args[0])).toEqual(["fetch", "build"]);
    expect(calls[0]?.args).toContain("--locked");
    expect(calls[1]?.args.slice(-4)).toEqual(["--features", "fixture", "--bin", WINDOWS_OS_INPUT_TEST_WINDOW]);
  });

  it("skips a fresh helper and rebuilds a stale one", () => {
    const fresh: Call[] = [];
    buildWindowsOsInput({ root: fixtureRoot(NEW), arch: "x64", platform: "win32", ifStale: true, log: () => {}, spawn: fakeCargo(fresh), env: {} });
    expect(fresh).toHaveLength(0);
    const root = fixtureRoot(NEW);
    writeTimedFile(root, "native/windows-os-input/src/main.rs", new Date("2026-03-01T00:00:00Z"));
    const stale: Call[] = [];
    buildWindowsOsInput({ root, arch: "x64", platform: "win32", ifStale: true, log: () => {}, spawn: fakeCargo(stale), env: {} });
    expect(stale).toHaveLength(1);
  });

  it("does nothing elsewhere with --if-stale and refuses otherwise", () => {
    expect(buildWindowsOsInput({ root: fixtureRoot(), platform: "linux", ifStale: true })).toBeNull();
    expect(() => buildWindowsOsInput({ root: fixtureRoot(), platform: "darwin" })).toThrow(/Windows only/);
    expect(() => windowsOsInputOutput("root", "ia32")).toThrow(/unsupported/);
  });
});
