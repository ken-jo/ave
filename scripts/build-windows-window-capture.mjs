// Builds the test-only Windows window capture helper (native/windows-window-capture/README.md) with the pinned Rust
// toolchain into `.cache/windows-window-capture/<arch>/`; it is never packaged.
//
//   node scripts/build-windows-window-capture.mjs [--arch x64] [--if-stale] [--test-builds] [--fetch]
//
// The build is `--locked --offline` against the Cargo registry cache. `--fetch` first runs `cargo fetch --locked`, which
// downloads exactly the crate versions in Cargo.lock (a fresh CI runner needs it). `--if-stale` rebuilds only a missing
// or outdated helper and does nothing on another platform. `--test-builds` also builds the plain test window used to prove
// the capture standalone.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CRATE = path.join("native", "windows-window-capture");
const CRATE_FILES = ["Cargo.toml", "Cargo.lock", path.join("src", "main.rs"), path.join("src", "test-window.rs")];
const TARGETS = Object.freeze({ x64: "x86_64-pc-windows-msvc", arm64: "aarch64-pc-windows-msvc" });
const WINDOWS_WINDOW_CAPTURE_EXECUTABLE = "ave-window-capture";
export const WINDOWS_WINDOW_CAPTURE_TEST_WINDOW = "ave-window-capture-test-window";

function target(arch) {
  const triple = TARGETS[arch];
  if (!triple) throw new Error(`unsupported Windows window capture architecture: ${arch}`);
  return triple;
}

function cacheDir(root) {
  return path.join(root, ".cache", "windows-window-capture");
}

export function windowsWindowCaptureOutput(root, arch, executable = WINDOWS_WINDOW_CAPTURE_EXECUTABLE) {
  return path.join(cacheDir(root), "target", target(arch), "release", `${executable}.exe`);
}

/** The pinned channel from `rust-toolchain.toml`; the build never picks a toolchain by itself. */
function windowsWindowCaptureToolchain(root) {
  const match = /^\s*channel\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"\s*$/mu.exec(readFileSync(path.join(root, "rust-toolchain.toml"), "utf8"));
  if (!match) throw new Error("rust-toolchain.toml does not pin an exact Rust channel");
  return match[1];
}

/** The exact cargo invocation; `testBuilds` adds the test window. */
export function windowsWindowCaptureCargoArgs(manifest, targetDir, arch, testBuilds = false) {
  return ["build", "--locked", "--offline", "--release", "--target", target(arch), "--target-dir", targetDir, "--manifest-path", manifest,
    "--bin", WINDOWS_WINDOW_CAPTURE_EXECUTABLE, ...(testBuilds ? ["--features", "fixture", "--bin", WINDOWS_WINDOW_CAPTURE_TEST_WINDOW] : [])];
}

function fresh(root, outputs) {
  if (!outputs.every((output) => existsSync(output))) return false;
  const built = Math.min(...outputs.map((output) => statSync(output).mtimeMs));
  const sources = [path.join(root, "rust-toolchain.toml"), path.join(root, "scripts", "build-windows-window-capture.mjs"), ...CRATE_FILES.map((file) => path.join(root, CRATE, file))];
  return sources.every((source) => statSync(source).mtimeMs <= built);
}

// `spawn` runs cargo; tests replace it so they need no toolchain.
export function buildWindowsWindowCapture({
  root = PROJECT_ROOT, arch = process.arch, ifStale = false, testBuilds = false, fetch = false, platform = process.platform,
  log = console.log, spawn = spawnSync, env = process.env,
} = {}) {
  if (platform !== "win32") {
    if (ifStale) return null;
    throw new Error("the Windows window capture helper builds on Windows only");
  }
  const helper = windowsWindowCaptureOutput(root, arch);
  const testWindow = windowsWindowCaptureOutput(root, arch, WINDOWS_WINDOW_CAPTURE_TEST_WINDOW);
  const outputs = testBuilds ? [helper, testWindow] : [helper];
  if (ifStale && fresh(root, outputs)) {
    log(`[windows-window-capture] up to date: ${path.relative(root, helper)}`);
    return { helper, testWindow: testBuilds ? testWindow : undefined };
  }
  const toolchain = windowsWindowCaptureToolchain(root);
  const manifest = path.join(root, CRATE, "Cargo.toml");
  const cargoEnv = { ...env, RUSTUP_TOOLCHAIN: toolchain, RUSTUP_AUTO_INSTALL: "0" };
  delete cargoEnv.CARGO_TARGET_DIR;
  const cargo = (args, what) => {
    const result = spawn("cargo", args, { cwd: path.join(root, CRATE), env: cargoEnv, stdio: ["ignore", "inherit", "inherit"], shell: false });
    if (result.error) throw new Error(`cargo could not start; the pinned ${toolchain} toolchain is required (${result.error.message})`);
    if (result.status !== 0) throw new Error(`the Windows window capture ${what} failed (exit ${result.status})`);
  };
  if (fetch) cargo(["fetch", "--locked", "--manifest-path", manifest], "crate fetch");
  log(`[windows-window-capture] building ${path.relative(root, helper)} with Rust ${toolchain}`);
  cargo(windowsWindowCaptureCargoArgs(manifest, path.join(cacheDir(root), "target"), arch, testBuilds), "build");
  for (const output of outputs) if (!existsSync(output)) throw new Error(`the Windows window capture build produced no ${path.basename(output)}`);
  return { helper, testWindow: testBuilds ? testWindow : undefined };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const archIndex = argv.indexOf("--arch");
  const known = new Set(["--arch", "--if-stale", "--test-builds", "--fetch"]);
  const unknown = argv.filter((arg, index) => !known.has(arg) && index !== archIndex + 1);
  try {
    if (unknown.length > 0 || (archIndex >= 0 && argv[archIndex + 1] === undefined)) throw new Error(`unknown arguments: ${unknown.join(" ") || "--arch needs a value"}`);
    buildWindowsWindowCapture({
      arch: archIndex >= 0 ? argv[archIndex + 1] : process.arch,
      ifStale: argv.includes("--if-stale"),
      testBuilds: argv.includes("--test-builds"),
      fetch: argv.includes("--fetch"),
    });
  } catch (error) {
    console.error(`[windows-window-capture] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
