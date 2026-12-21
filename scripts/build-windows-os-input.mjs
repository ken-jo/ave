// Builds the test-only Windows OS input helper (native/windows-os-input/README.md) with the pinned Rust toolchain into
// `.cache/windows-os-input/`; it is never packaged.
//
//   node scripts/build-windows-os-input.mjs [--arch x64] [--if-stale] [--test-builds] [--fetch]
//
// The build is `--locked --offline` against the Cargo registry cache. `--fetch` first runs `cargo fetch --locked`, which
// downloads exactly the crate versions in Cargo.lock. `--if-stale` rebuilds only a missing or outdated helper and does
// nothing on another platform. `--test-builds` also builds the test window used to prove the helper standalone.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CRATE = path.join("native", "windows-os-input");
const CRATE_FILES = ["Cargo.toml", "Cargo.lock", path.join("src", "main.rs"), path.join("src", "test-window.rs")];
const TARGETS = Object.freeze({ x64: "x86_64-pc-windows-msvc", arm64: "aarch64-pc-windows-msvc" });
const WINDOWS_OS_INPUT_EXECUTABLE = "ave-os-input";
export const WINDOWS_OS_INPUT_TEST_WINDOW = "ave-os-input-test-window";

function target(arch) {
  const triple = TARGETS[arch];
  if (!triple) throw new Error(`unsupported Windows OS input architecture: ${arch}`);
  return triple;
}

function cacheDir(root) {
  return path.join(root, ".cache", "windows-os-input");
}

export function windowsOsInputOutput(root, arch, executable = WINDOWS_OS_INPUT_EXECUTABLE) {
  return path.join(cacheDir(root), "target", target(arch), "release", `${executable}.exe`);
}

/** The pinned channel from `rust-toolchain.toml`; the build never picks a toolchain by itself. */
function windowsOsInputToolchain(root) {
  const match = /^\s*channel\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"\s*$/mu.exec(readFileSync(path.join(root, "rust-toolchain.toml"), "utf8"));
  if (!match) throw new Error("rust-toolchain.toml does not pin an exact Rust channel");
  return match[1];
}

/** The exact cargo invocation; `testBuilds` adds the test window. */
export function windowsOsInputCargoArgs(manifest, targetDir, arch, testBuilds = false) {
  return ["build", "--locked", "--offline", "--release", "--target", target(arch), "--target-dir", targetDir, "--manifest-path", manifest,
    "--bin", WINDOWS_OS_INPUT_EXECUTABLE, ...(testBuilds ? ["--features", "fixture", "--bin", WINDOWS_OS_INPUT_TEST_WINDOW] : [])];
}

function fresh(root, outputs) {
  if (!outputs.every((output) => existsSync(output))) return false;
  const built = Math.min(...outputs.map((output) => statSync(output).mtimeMs));
  const sources = [path.join(root, "rust-toolchain.toml"), path.join(root, "scripts", "build-windows-os-input.mjs"), ...CRATE_FILES.map((file) => path.join(root, CRATE, file))];
  return sources.every((source) => statSync(source).mtimeMs <= built);
}

// `spawn` runs cargo; tests replace it so they need no toolchain.
export function buildWindowsOsInput({
  root = PROJECT_ROOT, arch = process.arch, ifStale = false, testBuilds = false, fetch = false, platform = process.platform,
  log = console.log, spawn = spawnSync, env = process.env,
} = {}) {
  if (platform !== "win32") {
    if (ifStale) return null;
    throw new Error("the Windows OS input helper builds on Windows only");
  }
  const helper = windowsOsInputOutput(root, arch);
  const testWindow = windowsOsInputOutput(root, arch, WINDOWS_OS_INPUT_TEST_WINDOW);
  const outputs = testBuilds ? [helper, testWindow] : [helper];
  if (ifStale && fresh(root, outputs)) {
    log(`[windows-os-input] up to date: ${path.relative(root, helper)}`);
    return { helper, testWindow: testBuilds ? testWindow : undefined };
  }
  const toolchain = windowsOsInputToolchain(root);
  const manifest = path.join(root, CRATE, "Cargo.toml");
  const cargoEnv = { ...env, RUSTUP_TOOLCHAIN: toolchain, RUSTUP_AUTO_INSTALL: "0" };
  delete cargoEnv.CARGO_TARGET_DIR;
  const cargo = (args, what) => {
    const result = spawn("cargo", args, { cwd: path.join(root, CRATE), env: cargoEnv, stdio: ["ignore", "inherit", "inherit"], shell: false });
    if (result.error) throw new Error(`cargo could not start; the pinned ${toolchain} toolchain is required (${result.error.message})`);
    if (result.status !== 0) throw new Error(`the Windows OS input ${what} failed (exit ${result.status})`);
  };
  if (fetch) cargo(["fetch", "--locked", "--manifest-path", manifest], "crate fetch");
  log(`[windows-os-input] building ${path.relative(root, helper)} with Rust ${toolchain}`);
  cargo(windowsOsInputCargoArgs(manifest, path.join(cacheDir(root), "target"), arch, testBuilds), "build");
  for (const output of outputs) if (!existsSync(output)) throw new Error(`the Windows OS input build produced no ${path.basename(output)}`);
  return { helper, testWindow: testBuilds ? testWindow : undefined };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const archIndex = argv.indexOf("--arch");
  const known = new Set(["--arch", "--if-stale", "--test-builds", "--fetch"]);
  const unknown = argv.filter((arg, index) => !known.has(arg) && index !== archIndex + 1);
  try {
    if (unknown.length > 0 || (archIndex >= 0 && argv[archIndex + 1] === undefined)) throw new Error(`unknown arguments: ${unknown.join(" ") || "--arch needs a value"}`);
    buildWindowsOsInput({
      arch: archIndex >= 0 ? argv[archIndex + 1] : process.arch,
      ifStale: argv.includes("--if-stale"),
      testBuilds: argv.includes("--test-builds"),
      fetch: argv.includes("--fetch"),
    });
  } catch (error) {
    console.error(`[windows-os-input] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
