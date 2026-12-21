#!/usr/bin/env node
// Native signing, dependency rebuilds and tooling require the CI platform matrix.
import { runCommand } from "./hooks/spawn-command.mjs";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { hostRuntimeAssetSummary } from "./packaged-runtime-assets.mjs";
import { installerUvTargetFor } from "./uv-targets.mjs";
import { assertMxcVerificationPublish } from "./lib/mxc-verification-build.mjs";
import { devVersionCore } from "./lib/dev-release.mjs";
import { assertPackagedDocumentInputs } from "./lib/document-consumer-guard.mjs";
import { assertWindowsJobPackageBuild, WINDOWS_CONTAINED_JOB_LAUNCHER } from "./lib/windows-job-package.mjs";
import { archSpec, crossNodeGypRebuildArgs, describeMachine, nodeGypHeadersDir, parseElfHeader } from "./lib/linux-package-arch.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const uvCacheDir = resolve(root, "resources", "uv");
const uvRuntimeDir = resolve(root, "resources", "uv-runtime");
const fastOutputDir = "release-fast";

const INSTALLER_TARGETS = {
  mac: {
    platform: "darwin",
    flag: "--mac",
  },
  linux: {
    platform: "linux",
    flag: "--linux",
  },
  win: {
    platform: "win32",
    flag: "--win",
  },
};

const CURRENT_TARGET_BY_PLATFORM = {
  darwin: "mac",
  linux: "linux",
  win32: "win",
};

function usage() {
  return [
    "Usage: node scripts/build-installers.mjs [target] [options]",
    "",
    "Targets:",
    "  --current        Build installers for the current OS (default)",
    "  --mac            Build macOS Apple Silicon DMG + ZIP",
    "  --linux          Build Linux AppImage + DEB + RPM",
    "  --win            Build Windows NSIS + ZIP",
    "",
    "Options:",
    "  --publish <mode> Publish mode for electron-builder (default: never)",
    "  --dev-version <version> Package a dev prerelease with signing and publishing disabled",
    "  --skip-build     Package existing dist/ output (Windows requires a producer receipt)",
    "  --skip-code-sign Produce an unsigned build",
    "  --skip-native-rebuild",
    "                   Trust already-rebuilt native deps and pass npmRebuild=false",
    "  --dir            Build unpacked app directories instead of installers",
    "  --arch <x64|arm64>",
    "                   Linux only: target arch (default: this host's). A target that",
    "                   differs from the host cross-builds (ARM64 host -> x64 only):",
    "                   node_modules is reinstalled for the target after `build`,",
    "                   node-pty is compiled with the x86_64-linux-gnu toolchain,",
    "                   and --skip-native-rebuild is required.",
    "  --fast           Internal preview build: release-fast/, store compression,",
    "                   and --skip-native-rebuild. Do not use for public release.",
  ].join("\n");
}

export function parseArgs(argv) {
  const selected = new Set();
  let publish = "never";
  let devVersion;
  let skipBuild = false;
  let skipCodeSign = false;
  let skipNativeRebuild = false;
  let fast = false;
  let dirOnly = false;
  let arch = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${usage()}\n`);
      process.exit(0);
    }
    if (arg === "--current") {
      const current = CURRENT_TARGET_BY_PLATFORM[process.platform];
      if (!current) throw new Error(`Unsupported current platform: ${process.platform}`);
      selected.add(current);
      continue;
    }
    if (arg === "--mac" || arg === "--linux" || arg === "--win") {
      selected.add(arg.slice(2));
      continue;
    }
    if (arg === "--publish") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--publish requires a value");
      }
      publish = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--publish=")) {
      publish = arg.slice("--publish=".length);
      continue;
    }
    if (arg === "--dev-version") {
      devVersion = argv[++i];
      devVersionCore(devVersion);
      continue;
    }
    if (arg === "--skip-build") {
      skipBuild = true;
      continue;
    }
    if (arg === "--skip-code-sign") {
      skipCodeSign = true;
      continue;
    }
    if (arg === "--skip-native-rebuild") {
      skipNativeRebuild = true;
      continue;
    }
    if (arg === "--fast") {
      fast = true;
      skipNativeRebuild = true;
      continue;
    }
    if (arg === "--dir") {
      dirOnly = true;
      continue;
    }
    if (arg === "--arch" || arg.startsWith("--arch=")) {
      const value = arg === "--arch" ? argv[i + 1] : arg.slice("--arch=".length);
      if (!value || value.startsWith("--")) {
        throw new Error("--arch requires a value");
      }
      if (value !== "x64" && value !== "arm64") {
        throw new Error(`--arch must be x64 or arm64, got ${value}`);
      }
      arch = value;
      if (arg === "--arch") i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}\n\n${usage()}`);
  }

  if (selected.size === 0) {
    const current = CURRENT_TARGET_BY_PLATFORM[process.platform];
    if (!current) throw new Error(`Unsupported current platform: ${process.platform}`);
    selected.add(current);
  }

  if (arch !== null && (selected.size !== 1 || !selected.has("linux"))) {
    throw new Error("--arch applies only to a --linux build on its own");
  }
  if (devVersion && (!skipCodeSign || publish !== "never")) {
    throw new Error("--dev-version requires --skip-code-sign and --publish never");
  }

  return {
    selected: [...selected],
    arch: arch ?? process.arch,
    publish,
    devVersion,
    skipBuild,
    skipCodeSign,
    skipNativeRebuild,
    fast,
    dirOnly,
  };
}

function run(cmd, args, opts = {}) {
  runCommand(cmd, args, { cwd: root, label: "installer", ...opts });
}

function assertNativeTarget(target) {
  const config = INSTALLER_TARGETS[target];
  if (!config) throw new Error(`Unknown target: ${target}`);
  if (process.platform !== config.platform) {
    throw new Error(
      `${target} installers must be built on ${config.platform}; current platform is ${process.platform}. ` +
        "Use .github/workflows/build-installers.yml for the macOS/Linux/Windows matrix.",
    );
  }
}

function cleanUvRuntime() {
  rmSync(uvRuntimeDir, { recursive: true, force: true });
}

function prepareUvRuntime(target, arch) {
  const uvTarget = installerUvTargetFor(target, process.platform, arch);
  run("node", ["scripts/fetch-uv.mjs", "--target", uvTarget.dir]);

  const sourceDir = resolve(uvCacheDir, uvTarget.dir);
  const sourceBin = resolve(sourceDir, uvTarget.bin);
  if (!existsSync(sourceBin)) {
    throw new Error(`uv binary missing after fetch: ${sourceBin}`);
  }

  cleanUvRuntime();
  const targetDir = resolve(uvRuntimeDir, uvTarget.dir);
  mkdirSync(targetDir, { recursive: true });
  const sourceMetadata = resolve(sourceDir, "uv.meta.json");
  const targetMetadata = resolve(targetDir, "uv.meta.json");
  if (uvTarget.platform === "win32") {
    const metadata = JSON.parse(readFileSync(sourceMetadata, "utf8"));
    const selection = uvTarget.managedPython;
    if (!selection || !/^[0-9a-f]{64}$/.test(selection.sha256)
      || metadata.version !== selection.uvVersion || metadata.binarySha256 !== selection.uvBinarySha256) {
      throw new Error("Windows uv does not match the verified managed Python download");
    }
    writeFileSync(targetMetadata, JSON.stringify({ ...metadata, managedPython: selection }));
  } else {
    cpSync(sourceMetadata, targetMetadata);
  }
  writeFileSync(resolve(targetDir, `${uvTarget.bin}.gz`), gzipSync(readFileSync(sourceBin), { level: 9 }));
  assertUvRuntimePayload(target, arch);
  process.stdout.write(`[installer] staged compressed uv runtime: ${uvTarget.dir}\n`);
}

function assertUvRuntimePayload(target, arch) {
  const uvTarget = installerUvTargetFor(target, process.platform, arch);
  const targetDir = resolve(uvRuntimeDir, uvTarget.dir);
  if (!existsSync(targetDir)) {
    throw new Error(`staged uv runtime target missing: ${targetDir}`);
  }

  const stagedTargets = readdirSync(uvRuntimeDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  if (stagedTargets.length !== 1 || stagedTargets[0] !== uvTarget.dir) {
    throw new Error(`staged uv runtime must contain only ${uvTarget.dir}; found ${stagedTargets.join(", ")}`);
  }

  const files = new Set(readdirSync(targetDir));
  if (files.has(uvTarget.bin)) {
    throw new Error(`raw uv binary leaked into staged runtime: ${resolve(targetDir, uvTarget.bin)}`);
  }
  if (!files.has(`${uvTarget.bin}.gz`)) {
    throw new Error(`compressed uv archive missing from staged runtime: ${resolve(targetDir, `${uvTarget.bin}.gz`)}`);
  }
  if (!files.has("uv.meta.json")) {
    throw new Error(`uv metadata missing from staged runtime: ${resolve(targetDir, "uv.meta.json")}`);
  }

  const metaPath = resolve(targetDir, "uv.meta.json");
  const compressedBin = resolve(targetDir, `${uvTarget.bin}.gz`);
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  if (typeof meta.binarySha256 !== "string" || !/^[0-9a-f]{64}$/.test(meta.binarySha256)) {
    throw new Error(`uv metadata has invalid binarySha256: ${metaPath}`);
  }

  const actualBinarySha256 = sha256Hex(gunzipSync(readFileSync(compressedBin)));
  if (actualBinarySha256 !== meta.binarySha256) {
    throw new Error(
      `staged uv binary SHA mismatch: expected ${meta.binarySha256}, got ${actualBinarySha256}: ${compressedBin}`,
    );
  }
}

// Cross-build targets need the matching compiler for native modules without prebuilds.
const LINUX_CROSS_TOOLCHAINS = {
  "arm64->x64": { triple: "x86_64-linux-gnu", gypArch: "x64" },
};

// After retargeting, CPU-selected runtime packages must contain the target rather than host binaries.
const ARCH_SELECTED_RUNTIME_PACKAGES = [
  (arch) => `@img/sharp-linux-${arch}`,
  (arch) => `@img/sharp-libvips-linux-${arch}`,
  (arch) => `@vscode/ripgrep-linux-${arch}`,
  (arch) => `@napi-rs/canvas-linux-${arch}-gnu`,
];

// Retarget runtime natives only after host build tools have run; disable install scripts.
// Compile addons without prebuilds for the target and discard host objects and symlinks.
function retargetLinuxNativeModules(arch) {
  const toolchain = LINUX_CROSS_TOOLCHAINS[`${process.arch}->${arch}`];
  if (!toolchain) {
    throw new Error(`no Linux cross toolchain for ${process.arch} -> ${arch}; supported: ${Object.keys(LINUX_CROSS_TOOLCHAINS).join(", ")}`);
  }
  const { triple, gypArch } = toolchain;
  const crossEnv = {
    ...process.env,
    CC: `${triple}-gcc`,
    CXX: `${triple}-g++`,
    LINK: `${triple}-g++`,
    AR: `${triple}-ar`,
  };
  for (const tool of [crossEnv.CC, crossEnv.CXX, crossEnv.AR]) {
    run(tool, ["--version"], { stdio: ["ignore", "ignore", "inherit"] });
  }

  const nodeModules = resolve(root, "node_modules");
  process.stdout.write(`[installer] cross-build ${process.arch} -> ${arch}: reinstalling node_modules for linux-${arch}\n`);
  rmSync(nodeModules, { recursive: true, force: true });
  run("bun", ["install", "--frozen-lockfile", "--ignore-scripts", `--cpu=${arch}`, "--os=linux"]);
  for (const name of ARCH_SELECTED_RUNTIME_PACKAGES) {
    if (!existsSync(join(nodeModules, name(arch), "package.json"))) {
      throw new Error(`cross-build: ${name(arch)} missing after the linux-${arch} reinstall`);
    }
    if (existsSync(join(nodeModules, name(process.arch)))) {
      throw new Error(`cross-build: host package ${name(process.arch)} still installed after the linux-${arch} reinstall`);
    }
  }

  const ptyDir = join(nodeModules, "node-pty");
  run("node", crossNodeGypRebuildArgs(join(nodeModules, "node-gyp", "bin", "node-gyp.js"), gypArch, root), { cwd: ptyDir, env: crossEnv });
  const headersDir = nodeGypHeadersDir(root);
  if (!existsSync(headersDir) || readdirSync(headersDir).length === 0) {
    throw new Error(`cross-build: node-gyp left no headers in the workspace devdir ${headersDir}`);
  }
  const ptyNode = join(ptyDir, "build", "Release", "pty.node");
  const addon = readFileSync(ptyNode);
  rmSync(join(ptyDir, "build"), { recursive: true, force: true });
  mkdirSync(dirname(ptyNode), { recursive: true });
  writeFileSync(ptyNode, addon);
  const header = parseElfHeader(addon);
  if (header?.machine !== archSpec(arch).machine) {
    throw new Error(`cross-build: node-pty compiled as ${describeMachine(header)}, expected ${arch}: ${ptyNode}`);
  }
  process.stdout.write(`[installer] cross-build: node-pty ${describeMachine(header)} at ${ptyNode}\n`);
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function builderArgsFor(target, { arch, publish, devVersion, dirOnly, skipNativeRebuild, fast }) {
  const config = INSTALLER_TARGETS[target];
  const uvTarget = installerUvTargetFor(target, process.platform, arch);
  const args = ["electron-builder", config.flag];
  if (dirOnly) {
    args.push("--dir");
  }
  args.push(uvTarget.archFlag);
  args.push(`--publish=${publish}`);
  if (devVersion) {
    args.push(`-c.extraMetadata.version=${devVersion}`);
    if (target === "mac") {
      const core = devVersionCore(devVersion);
      // Use a local ad-hoc identity for arm64 launch and preserve the
      // package's signing exclusions for byte-pinned native libraries.
      args.push(
        `-c.mac.bundleShortVersion=${core}`, `-c.mac.bundleVersion=${core}`,
        "-c.mac.identity=-", "-c.mac.hardenedRuntime=false", "-c.mac.notarize=false",
      );
    }
  }
  if (skipNativeRebuild) {
    args.push("-c.npmRebuild=false");
  }
  if (fast) {
    args.push("-c.compression=store", `-c.directories.output=${fastOutputDir}`);
  }
  return args;
}

function collectPackagedAppAsarCandidates(target, fast) {
  const outputRoot = resolve(root, fast ? fastOutputDir : "release");
  if (!existsSync(outputRoot)) return [];

  if (target === "mac") {
    const candidates = [];
    for (const entry of readdirSync(outputRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const releaseChildDir = resolve(outputRoot, entry.name);
      for (const child of readdirSync(releaseChildDir, { withFileTypes: true })) {
        if (!child.isDirectory() || !child.name.endsWith(".app")) continue;
        const appAsar = resolve(releaseChildDir, child.name, "Contents", "Resources", "app.asar");
        if (existsSync(appAsar)) candidates.push(appAsar);
      }
    }
    return candidates;
  }

  if (target === "win") {
    const appAsar = resolve(outputRoot, "win-unpacked", "resources", "app.asar");
    return existsSync(appAsar) ? [appAsar] : [];
  }

  const candidates = [];
  for (const entry of readdirSync(outputRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name !== "linux-unpacked" && !/^linux-.+-unpacked$/.test(entry.name)) continue;
    const appAsar = resolve(outputRoot, entry.name, "resources", "app.asar");
    if (existsSync(appAsar)) candidates.push(appAsar);
  }
  return candidates;
}

function checkPackageFootprint(target, fast) {
  const candidates = collectPackagedAppAsarCandidates(target, fast);
  if (candidates.length !== 1) {
    throw new Error(
      `expected exactly one packaged app.asar for ${target}; found ${candidates.length}: ${candidates.join(", ")}`,
    );
  }
  run("node", ["scripts/check-package-footprint.mjs", candidates[0]]);
}

async function main() {
  const { selected, arch, publish, devVersion, skipBuild, skipCodeSign, skipNativeRebuild, fast, dirOnly } = parseArgs(
    process.argv.slice(2),
  );
  assertMxcVerificationPublish(publish);
  const crossBuild = arch !== process.arch;
  if (crossBuild && !skipNativeRebuild) {
    // The default rebuild would use the host compiler for target modules.
    throw new Error(`cross-building linux-${arch} on ${process.arch} requires --skip-native-rebuild`);
  }
  assertPackagedDocumentInputs(JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")), root);
  for (const target of selected) {
    assertNativeTarget(target);
  }
  if (fast && publish !== "never") {
    throw new Error("--fast writes non-release-size artifacts and cannot be combined with --publish");
  }

  const env = {
    ...process.env,
  };
  if (selected.includes("mac")) {
    env.AVE_MAC_DAEMON_PROFILE = devVersion ? "development" : "release";
    if (!devVersion) {
      const { daemonSigningPolicy } = await import("./lib/daemon-signature.mjs");
      daemonSigningPolicy("release", env.APPLE_TEAM_ID);
      if (skipCodeSign) throw new Error("Release helper daemon requires code signing");
    }
  }
  if (selected.includes("win")) {
    env.CSC_LINK = env.CSC_LINK ?? env.WIN_CSC_LINK;
    env.CSC_KEY_PASSWORD = env.CSC_KEY_PASSWORD ?? env.WIN_CSC_KEY_PASSWORD;
  }
  if (skipCodeSign) {
    delete env.CSC_LINK;
    delete env.CSC_KEY_PASSWORD;
    if (devVersion) delete env.CSC_NAME;
    delete env.WIN_CSC_LINK;
    delete env.WIN_CSC_KEY_PASSWORD;
    delete env.APPLE_ID;
    delete env.APPLE_ID_PASSWORD;
    delete env.APPLE_APP_SPECIFIC_PASSWORD;
    delete env.APPLE_TEAM_ID;
    env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
    process.stdout.write("[installer] --skip-code-sign: CSC_IDENTITY_AUTO_DISCOVERY=false\n");
  }
  if (skipNativeRebuild) {
    process.stdout.write("[installer] --skip-native-rebuild: electron-builder npmRebuild=false\n");
  }
  if (fast) {
    process.stdout.write(`[installer] --fast: output=${fastOutputDir}, compression=store (larger artifacts)\n`);
  }

  let receiptDir;
  try {
    if (selected.includes("win")) {
      if (skipBuild) {
        if (!env.AVE_WINDOWS_PATH_KIND_BUNDLE_RECEIPT) {
          throw new Error("Windows --skip-build requires AVE_WINDOWS_PATH_KIND_BUNDLE_RECEIPT from the producing build");
        }
        const pin = JSON.parse(readFileSync(env.AVE_WINDOWS_PATH_KIND_BUNDLE_RECEIPT, "utf8"));
        assertWindowsJobPackageBuild(root, arch, { sha256: pin.jobSha256, sourceSha256: pin.jobSourceSha256 });
      } else {
        if (env[WINDOWS_CONTAINED_JOB_LAUNCHER] !== undefined) {
          throw new Error("Build Windows installers outside the contained development job to compile a fresh launcher");
        }
        receiptDir = mkdtempSync(join(tmpdir(), "ave-windows-bundle-"));
        env.AVE_WINDOWS_PATH_KIND_BUNDLE_RECEIPT = join(receiptDir, "bundle.json");
      }
    }
    if (!skipBuild) {
      run("bun", ["run", "build"], {
        env: {
          ...process.env,
          AVE_MAC_DAEMON_PROFILE: env.AVE_MAC_DAEMON_PROFILE,
          AVE_LINUX_PACKAGE_ARCH: arch,
          AVE_WINDOWS_PATH_KIND_BUNDLE_RECEIPT: env.AVE_WINDOWS_PATH_KIND_BUNDLE_RECEIPT,
        },
      });
    }
    if (crossBuild) retargetLinuxNativeModules(arch);

    try {
      for (const target of selected) {
        process.stdout.write(`[installer] required runtime assets for ${target}: ${hostRuntimeAssetSummary(target, arch)}\n`);
        prepareUvRuntime(target, arch);
        run("bunx", builderArgsFor(target, { arch, publish, devVersion, dirOnly, skipNativeRebuild, fast }), { env });
        checkPackageFootprint(target, fast);
      }
    } finally {
      cleanUvRuntime();
    }
  } finally {
    if (receiptDir) rmSync(receiptDir, { recursive: true, force: true });
  }

  process.stdout.write(`[installer] done. Artifacts in ${fast ? fastOutputDir : "release"}/\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => {
    process.stderr.write(`[installer] FAILED: ${err.message}\n`);
    process.exit(1);
  });
}
