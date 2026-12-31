const { assertBundledRendererNotices } = require("./lib/bundled-renderer-notices.cjs");
const { existsSync, readdirSync, rmSync, statSync } = require("node:fs");
const { constants: fsConstants, accessSync, chmodSync } = require("node:fs");
const { join } = require("node:path");
const { assertGraphicsRuntimeFiles } = require("./lib/graphics-runtime-files.cjs");
const { assertImageRuntimeFiles } = require("./lib/image-runtime-files.cjs");
const { assertPackagedUv } = require("./lib/packaged-uv.cjs");
const { assertRipgrepRuntimeFiles, RIPGREP_LICENSE_NOTICES } = require("./lib/ripgrep-runtime-files.cjs");
const { assertCanvasRuntimeFiles, assertPdfRuntimeEntries, assertPdfUnpackedData, PAGE_RENDERER_LICENSE_NOTICES } = require("./lib/page-runtime-files.cjs");

// Map the packager's numeric architecture enum to native artifact directory names.
const ARCH_DIR_BY_ENUM = { 1: "x64", 3: "arm64" };

function electronResourcesDir(context) {
  if (context.electronPlatformName === "darwin") {
    const productFilename = context.packager.appInfo.productFilename;
    return join(context.appOutDir, `${productFilename}.app`, "Contents", "Resources");
  }
  return join(context.appOutDir, "resources");
}

// Unknown arch enums fail closed instead of skipping the exact target check.
function packagedUvTarget(context) {
  const arch = ARCH_DIR_BY_ENUM[context.arch];
  if (!arch) throw new Error(`packaged uv: unsupported arch enum ${context.arch} for ${context.electronPlatformName}`);
  return `${context.electronPlatformName}-${arch}`;
}

// Prune vendor binaries after unpacking: per-platform file arrays replace the root allow-list.
// Assert that target executables remain and foreign-platform binaries are absent.
function resolveNodePtyBindingDir(context) {
  const platform = context.electronPlatformName;
  const ptyModuleRoot = join(
    electronResourcesDir(context),
    "app.asar.unpacked",
    "node_modules",
    "node-pty",
  );
  const arch = ARCH_DIR_BY_ENUM[context.arch];
  if (!arch) {
    throw new Error(
      `packaged node-pty binding: unsupported arch enum ${context.arch} for ${platform}`,
    );
  }
  const searchDirs = [
    join(ptyModuleRoot, "build", "Release"),
    join(ptyModuleRoot, "build", "Debug"),
    join(ptyModuleRoot, "prebuilds", `${platform}-${arch}`),
  ];
  const resolved = searchDirs.find((dir) => existsSync(join(dir, "pty.node")));
  if (!resolved) {
    throw new Error(
      `packaged node-pty native addon missing: no pty.node in ${searchDirs.join(", ")} `
      + `(asarUnpack of node_modules/node-pty/** drifted?)`,
    );
  }
  return resolved;
}

// Keep only the target prebuild; platforms compiling locally must not ship foreign binaries.
function pruneForeignNodePtyPrebuilds(context) {
  const arch = ARCH_DIR_BY_ENUM[context.arch];
  if (!arch) return;
  const prebuildsDir = join(electronResourcesDir(context), "app.asar.unpacked", "node_modules", "node-pty", "prebuilds");
  if (!existsSync(prebuildsDir)) return;
  const keep = `${context.electronPlatformName}-${arch}`;
  for (const entry of readdirSync(prebuildsDir)) {
    if (entry !== keep) rmSync(join(prebuildsDir, entry), { recursive: true, force: true });
  }
}

// Assert native addons and required helpers in the loader-resolved unpacked directory.
function assertNodePtyBinary(context) {
  const platform = context.electronPlatformName;
  pruneForeignNodePtyPrebuilds(context);
  const ptyRoot = resolveNodePtyBindingDir(context);
  const requiredNativeFiles = platform === "win32"
    ? [
        "pty.node",
        "conpty.node",
        "conpty_console_list.node",
        "winpty.dll",
        "winpty-agent.exe",
      ]
    : ["pty.node"];
  for (const file of requiredNativeFiles) {
    const nodeAddon = join(ptyRoot, file);
    if (!existsSync(nodeAddon)) {
      throw new Error(
        `packaged node-pty native addon missing: ${nodeAddon} (asarUnpack of node_modules/node-pty/** drifted?)`,
      );
    }
    if (statSync(nodeAddon).size === 0) {
      throw new Error(`packaged node-pty native addon is empty: ${nodeAddon}`);
    }
  }
  // Only macOS requires spawn-helper to set the controlling terminal; Linux uses forkpty directly.
  if (platform === "darwin") {
    const helper = join(ptyRoot, "spawn-helper");
    if (!existsSync(helper)) {
      throw new Error(
        `packaged node-pty spawn-helper missing for ${platform}: ${helper}`,
      );
    }
    // Published prebuild helpers may lack execute permission; packaging must set it before asserting.
    try {
      chmodSync(helper, 0o755);
    } catch (err) {
      throw new Error(
        `packaged node-pty spawn-helper could not be made executable for ${platform}: ${helper} (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    try {
      accessSync(helper, fsConstants.X_OK);
    } catch {
      throw new Error(
        `packaged node-pty spawn-helper not executable for ${platform}: ${helper} (mode ${(statSync(helper).mode & 0o777).toString(8)})`,
      );
    }
  }
}

// Native database bindings must remain unpacked and match the target platform and architecture.
// Keep only the prebuild the runtime loads.
function assertBetterSqlite3Binary(context) {
  const platform = context.electronPlatformName;
  const win = platform === "win32";
  const platformPrefix = platform === "darwin" ? "darwin" : win ? "win32" : "linux";
  const arch = ARCH_DIR_BY_ENUM[context.arch];
  if (!arch) {
    throw new Error(
      `packaged better-sqlite3 prebuild: unsupported arch enum ${context.arch} for ${platform}`,
    );
  }
  const targetFile = `${platformPrefix}-${arch}.node`;

  const resourcesDir = electronResourcesDir(context);
  const prebuildsDir = join(
    resourcesDir,
    "app.asar.unpacked",
    "node_modules",
    "better-sqlite3",
    "prebuilds",
  );
  const prebuild = join(prebuildsDir, targetFile);
  if (!existsSync(prebuild)) {
    throw new Error(
      `packaged better-sqlite3 prebuild missing: ${prebuild} (asarUnpack of node_modules/better-sqlite3/** drifted?)`,
    );
  }
  if (statSync(prebuild).size === 0) {
    throw new Error(`packaged better-sqlite3 prebuild is empty: ${prebuild}`);
  }

  // Drop prebuilds this target cannot load.
  if (existsSync(prebuildsDir)) {
    for (const entry of readdirSync(prebuildsDir)) {
      if (entry === targetFile) continue;
      rmSync(join(prebuildsDir, entry), { recursive: true, force: true });
    }
  }

  // Assert the target survived pruning.
  if (!existsSync(prebuild) || statSync(prebuild).size === 0) {
    throw new Error(`packaged better-sqlite3 prebuild was pruned away: ${prebuild}`);
  }
}

module.exports = async function afterPack(context) {
  if (context.electronPlatformName === "win32") {
    if (context.targets.some(({ name }) => name === "nsis")) {
      const { assertWindowsGitArchPackage } = await import("./lib/windows-git-arch-package.mjs");
      assertWindowsGitArchPackage(ARCH_DIR_BY_ENUM[context.arch], context.packager.info.buildResourcesDir);
    }
    const { assertPackagedWindowsJob } = await import("./lib/windows-job-package.mjs");
    const { assertPackagedWindowsPathKind } = await import("./lib/windows-path-kind-package.mjs");
    assertPackagedWindowsJob(context.appOutDir, ARCH_DIR_BY_ENUM[context.arch]);
    assertPackagedWindowsPathKind(context.appOutDir, ARCH_DIR_BY_ENUM[context.arch]);
  }
  if (context.electronPlatformName === "darwin" && ARCH_DIR_BY_ENUM[context.arch] !== "arm64") {
    throw new Error(`Unsupported macOS package architecture: ${context.arch}`);
  }
  if (context.electronPlatformName === "darwin") {
    const { assertPackagedMacosDirOps } = await import("./lib/macos-dir-ops-package.mjs");
    assertPackagedMacosDirOps(context.appOutDir, electronResourcesDir(context));
    const { assertPackagedMacosHolderSweep } = await import("./lib/macos-holder-sweep-package.mjs");
    assertPackagedMacosHolderSweep(context.appOutDir, electronResourcesDir(context), "arm64");
  }
  assertBundledRendererNotices(electronResourcesDir(context));
  const { assertMemoryRuntimeFiles, assertMemoryNotices } = require('./lib/memory-runtime-files.cjs');
  assertMemoryRuntimeFiles(join(electronResourcesDir(context), 'app.asar.unpacked', 'node_modules'), context.electronPlatformName, ARCH_DIR_BY_ENUM[context.arch]);
  assertMemoryNotices(electronResourcesDir(context));
  assertPackagedUv(electronResourcesDir(context), packagedUvTarget(context));
  assertNodePtyBinary(context);
  assertBetterSqlite3Binary(context);
  assertImageRuntimeFiles(join(electronResourcesDir(context), "app.asar.unpacked", "node_modules"), context.electronPlatformName, ARCH_DIR_BY_ENUM[context.arch]);
  assertRipgrepRuntimeFiles(join(electronResourcesDir(context), "app.asar.unpacked", "node_modules"), context.electronPlatformName, ARCH_DIR_BY_ENUM[context.arch]);
  for (const notice of RIPGREP_LICENSE_NOTICES) {
    const path = join(electronResourcesDir(context), "licenses", "ripgrep", notice);
    if (!existsSync(path)) throw new Error(`ripgrep license notice missing: ${path}`);
  }
  assertCanvasRuntimeFiles(join(electronResourcesDir(context), "app.asar.unpacked", "node_modules"), context.electronPlatformName, ARCH_DIR_BY_ENUM[context.arch]);
  assertPdfUnpackedData(join(electronResourcesDir(context), "app.asar.unpacked", "node_modules"));
  const { listPackage } = await import("@electron/asar");
  // Read the archive itself, not Electron's archive redirection, when this runs under Electron.
  const previousNoAsar = process.noAsar;
  process.noAsar = true;
  try {
    const resources = electronResourcesDir(context);
    const entries = listPackage(join(resources, "app.asar"));
    assertPdfRuntimeEntries(entries);
    const { assertMxcPackageSelection } = await import("./lib/mxc-sdk-packaging.mjs");
    assertMxcPackageSelection(resources, context.electronPlatformName, entries);
  } finally {
    process.noAsar = previousNoAsar;
  }
  for (const notice of PAGE_RENDERER_LICENSE_NOTICES) {
    const path = join(electronResourcesDir(context), "licenses", "canvas", notice);
    if (!existsSync(path)) throw new Error(`page renderer license notice missing: ${path}`);
  }

  let libraryDirectory = context.appOutDir;
  if (context.electronPlatformName === "darwin") {
    const productFilename = context.packager.appInfo.productFilename;
    libraryDirectory = join(
      context.appOutDir,
      `${productFilename}.app`,
      "Contents",
      "Frameworks",
      "Electron Framework.framework",
      "Versions",
      "A",
      "Libraries",
    );
  }
  assertGraphicsRuntimeFiles(libraryDirectory, context.electronPlatformName);
  if (context.electronPlatformName === "win32") {
    const { finalizePackagedMxcSdk } = await import("./lib/mxc-sdk-packaging.mjs");
    finalizePackagedMxcSdk(electronResourcesDir(context), ARCH_DIR_BY_ENUM[context.arch], join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`));
  } else if (context.electronPlatformName === "darwin") {
    const { prunePackagedMxcSdk } = await import("./lib/mxc-sdk-packaging.mjs");
    prunePackagedMxcSdk(electronResourcesDir(context), ARCH_DIR_BY_ENUM[context.arch], "darwin");
    const { stageMacosAveCoreBundle } = await import("./lib/macos-ave-core-bundle.mjs");
    if (stageMacosAveCoreBundle(context)) {
      const { installMacosAveCoreNotices } = await import("./lib/macos-ave-core-notices.mjs");
      installMacosAveCoreNotices(electronResourcesDir(context));
    }
  } else {
    const resources = electronResourcesDir(context);
    if (context.electronPlatformName === "linux") {
      const { assertPackagedLauncher, stagePackagedLinuxShellFilter } = await import("./lib/mxc-sdk-packaging.mjs");
      const arch = ARCH_DIR_BY_ENUM[context.arch];
      assertPackagedLauncher(resources, `${context.electronPlatformName}-${arch}`);
      stagePackagedLinuxShellFilter(resources, arch);
    }
  }
};
