// Build the held-directory helper and optional fault variants with the installed, pinned Rust toolchain.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { macosHolderSweepToolchain } from "./build-macos-holder-sweep.mjs";
import { machoImageDigest } from "./lib/macho-image-digest.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_DIRECTORY = path.join("native", "macos-dir-ops");
const TARGET = "aarch64-apple-darwin";
const RECIPE_FILES = ["package.json", "rust-toolchain.toml", "scripts/build-macos-dir-ops.mjs",
  "scripts/build-macos-holder-sweep.mjs", "scripts/lib/macho-image-digest.mjs"];
export const MACOS_DIR_OPS_EXECUTABLE = "ave-dir-ops";
// Each test variant selects its own Cargo feature.
export const MACOS_DIR_OPS_TEST_BUILDS = Object.freeze([
  Object.freeze({ executable: "ave-dir-ops-short-writes", feature: "short-writes" }),
  Object.freeze({ executable: "ave-dir-ops-stalled-writes", feature: "stalled-writes" }),
  Object.freeze({ executable: "ave-dir-ops-never-ready", feature: "never-ready" }),
  Object.freeze({ executable: "ave-dir-ops-ignores-eof", feature: "ignores-eof" }),
  Object.freeze({ executable: "ave-dir-ops-reused-file-id", feature: "reused-file-id" }),
  Object.freeze({ executable: "ave-dir-ops-swap-restored", feature: "swap-restored" }),
  Object.freeze({ executable: "ave-dir-ops-swap-rollback", feature: "swap-rollback" }),
  Object.freeze({ executable: "ave-dir-ops-swap-commit", feature: "swap-commit" }),
  Object.freeze({ executable: "ave-dir-ops-fail-restored", feature: "fail-restored" }),
  Object.freeze({ executable: "ave-dir-ops-copy-commit-failure", feature: "copy-commit-failure" }),
  Object.freeze({ executable: "ave-dir-ops-copy-restore-failure", feature: "copy-restore-failure" }),
  Object.freeze({ executable: "ave-dir-ops-copy-occupied", feature: "copy-occupied" }),
  Object.freeze({ executable: "ave-dir-ops-volume-unknown", feature: "volume-unknown" }),
]);

export function macosDirOpsOutput(root, arch, executable = MACOS_DIR_OPS_EXECUTABLE) {
  if (arch !== "arm64") throw new Error(`unsupported macOS helper architecture: ${arch}`);
  return path.join(root, "resources", "macos-dir-ops", arch, executable);
}

/** Complete crate inputs, relative to the repository root, in stable order. */
export function macosDirOpsCrateFiles(root) {
  const sourceFiles = readdirSync(path.join(root, SOURCE_DIRECTORY, "src"), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)));
  return ["Cargo.toml", "Cargo.lock"].map(file => path.join(SOURCE_DIRECTORY, file)).concat(sourceFiles.sort());
}

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const receiptPath = output => `${output}.build.json`;

function readFresh(output, sourceSha256, target, toolchain, feature) {
  try {
    const receipt = JSON.parse(readFileSync(receiptPath(output), "utf8"));
    const bytes = readFileSync(output);
    if (receipt.sourceSha256 !== sourceSha256 || receipt.target !== target || receipt.toolchain !== toolchain || receipt.feature !== feature ||
        receipt.binarySha256 !== sha256(bytes) || receipt.imageSha256 !== machoImageDigest(bytes) ||
        (statSync(output).mode & 0o111) !== 0o111) return null;
    return receipt;
  } catch {
    return null;
  }
}

function publish(file, bytes, mode) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, bytes, { flag: "wx", mode });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function sdkValue(spawn, argument) {
  const result = spawn("/usr/bin/xcrun", ["--sdk", "macosx", ...argument], { encoding: "utf8", shell: false });
  const value = result.stdout?.trim();
  if (result.error || result.status !== 0 || !value || !path.isAbsolute(value)) {
    throw new Error("macOS SDK or linker is unavailable; install the command-line developer tools");
  }
  return realpathSync(value);
}

export function buildMacosDirOps({
  root = PROJECT_ROOT, arch = process.arch, ifStale = false, testBuilds = false, platform = process.platform,
  log = console.log, spawn = spawnSync, env = process.env,
} = {}) {
  if (platform !== "darwin") {
    if (ifStale) return null;
    throw new Error("the macOS download file helper builds on macOS only");
  }
  const helper = macosDirOpsOutput(root, arch);
  const toolchain = macosHolderSweepToolchain(root);
  const rustupHome = path.resolve(env.RUSTUP_HOME ?? path.join(homedir(), ".rustup"));
  const installed = path.join(rustupHome, "toolchains", `${toolchain}-${TARGET}`);
  const cargo = path.join(installed, "bin", "cargo");
  const rustc = path.join(installed, "bin", "rustc");
  const targetLib = path.join(installed, "lib", "rustlib", TARGET, "lib");
  if (![cargo, rustc, targetLib].every(file => statSync(file, { throwIfNoEntry: false }) !== undefined)) {
    throw new Error(`Install the pinned Rust ${toolchain} toolchain for ${TARGET} before building the macOS download file helper`);
  }
  const sdk = sdkValue(spawn, ["--show-sdk-path"]);
  const linker = sdkValue(spawn, ["--find", "clang"]);
  const deploymentTarget = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).build?.mac?.minimumSystemVersion;
  if (typeof deploymentTarget !== "string" || !/^\d+\.\d+$/u.test(deploymentTarget)) {
    throw new Error("package.json build.mac.minimumSystemVersion is missing");
  }

  const crateFiles = macosDirOpsCrateFiles(root).map(file => [file, readFileSync(path.join(root, file))]);
  const identity = { target: TARGET, toolchain, sdk: sha256(readFileSync(path.join(sdk, "SDKSettings.json"))),
    linker: sha256(readFileSync(linker)), rustc: sha256(readFileSync(rustc)), cargo: sha256(readFileSync(cargo)), deploymentTarget };
  const recipeFiles = RECIPE_FILES.map(file => [file, readFileSync(path.join(root, file))]);
  const sourceSha256 = sha256(JSON.stringify([identity, [...recipeFiles, ...crateFiles].map(([file, bytes]) => [file, sha256(bytes)])]));
  const builds = [{ executable: MACOS_DIR_OPS_EXECUTABLE, feature: null }, ...(testBuilds ? MACOS_DIR_OPS_TEST_BUILDS : [])];
  const receipts = new Map();
  const pending = builds.filter(({ executable, feature }) => {
    const output = macosDirOpsOutput(root, arch, executable);
    const receipt = ifStale && readFresh(output, sourceSha256, TARGET, toolchain, feature);
    if (!receipt) return true;
    receipts.set(executable, receipt);
    log(`[macos-dir-ops] up to date: ${path.relative(root, output)}`);
    return false;
  });
  if (pending.length === 0) return { ...receipts.get(MACOS_DIR_OPS_EXECUTABLE), helper };

  const scratch = mkdtempSync(path.join(realpathSync(tmpdir()), "ave-dir-ops-cargo-"));
  try {
    const crate = path.join(scratch, SOURCE_DIRECTORY);
    const cargoHome = path.join(scratch, "cargo-home");
    const targetDir = path.join(scratch, "target");
    for (const [file, bytes] of crateFiles) {
      const destination = path.join(scratch, file);
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(destination, bytes, { flag: "wx" });
    }
    mkdirSync(cargoHome);
    const cargoEnv = {
      PATH: "/usr/bin:/bin", HOME: env.HOME ?? homedir(), TMPDIR: scratch, SDKROOT: sdk,
      RUSTUP_AUTO_INSTALL: "0", CARGO_HOME: cargoHome, RUSTC: rustc, MACOSX_DEPLOYMENT_TARGET: deploymentTarget,
      CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER: linker,
      CARGO_ENCODED_RUSTFLAGS: [
        `--remap-path-prefix=${crate}=/ave/native/macos-dir-ops`,
        `--remap-path-prefix=${cargoHome}=/ave/cargo-home`,
        `--remap-path-prefix=${rustupHome}=/ave/rustup-home`,
      ].join("\x1f"),
    };
    for (const { executable, feature } of pending) {
      const output = macosDirOpsOutput(root, arch, executable);
      const args = ["build", "--locked", "--offline", "--release", "--target", TARGET, "--target-dir", targetDir,
        "--manifest-path", path.join(crate, "Cargo.toml"), "--bin", MACOS_DIR_OPS_EXECUTABLE,
        ...(feature === null ? [] : ["--features", feature])];
      log(`[macos-dir-ops] building ${path.relative(root, output)} with Rust ${toolchain}`);
      const result = spawn(cargo, args, { cwd: scratch, env: cargoEnv, stdio: ["ignore", "inherit", "inherit"], shell: false });
      if (result.error) throw new Error(`The pinned Cargo could not start: ${result.error.message}`);
      if (result.status !== 0) throw new Error(`the macOS download file helper build failed (exit ${result.status})`);
      const bytes = readFileSync(path.join(targetDir, TARGET, "release", MACOS_DIR_OPS_EXECUTABLE));
      const receipt = { sourceSha256, toolchain, target: TARGET, feature, binarySha256: sha256(bytes), imageSha256: machoImageDigest(bytes) };
      publish(output, bytes, 0o755);
      publish(receiptPath(output), `${JSON.stringify(receipt)}\n`, 0o644);
      receipts.set(executable, receipt);
    }
    return { ...receipts.get(MACOS_DIR_OPS_EXECUTABLE), helper };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const archIndex = argv.indexOf("--arch");
  const known = new Set(["--arch", "--if-stale", "--test-builds"]);
  const unknown = argv.filter((arg, index) => !known.has(arg) && index !== archIndex + 1);
  try {
    if (unknown.length > 0 || (archIndex >= 0 && argv[archIndex + 1] === undefined)) throw new Error(`unknown arguments: ${unknown.join(" ") || "--arch needs a value"}`);
    buildMacosDirOps({
      arch: archIndex >= 0 ? argv[archIndex + 1] : process.arch,
      ifStale: argv.includes("--if-stale"),
      testBuilds: argv.includes("--test-builds"),
    });
  } catch (error) {
    console.error(`[macos-dir-ops] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
