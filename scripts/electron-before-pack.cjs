const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
module.exports = async function beforePack(context) {
  const { projectDir: projectRoot } = context.packager;
  const platform = context.electronPlatformName;
  const windowsArch = platform === "win32" ? { 1: "x64", 3: "arm64" }[context.arch] : undefined;
  const gitArchPackage = windowsArch ? await import("./lib/windows-git-arch-package.mjs") : undefined;
  const gitArch = Boolean(windowsArch && context.targets.some(({ name }) => name === "nsis"));
  const gitArchDirectory = gitArch
    ? gitArchPackage.reserveWindowsGitArchPackage(context.packager.info.buildResourcesDir, windowsArch)
    : undefined;
  gitArchPackage?.invalidateWindowsGitArchPackage(projectRoot, windowsArch);
  const { assertMxcVerificationPayload } = await import("./lib/mxc-verification-build.mjs");
  assertMxcVerificationPayload(join(context.packager.projectDir, "dist", "src", "main"));
  const { assertNoMxcDevHolderPayload } = await import("./lib/mxc-dev-holder-build.mjs");
  assertNoMxcDevHolderPayload(join(context.packager.projectDir, "dist", "src", "main"));
  const { assertSkillScriptInventory } = await import("./lib/skill-script-inventory.mjs");
  assertSkillScriptInventory(join(context.packager.projectDir, "dist", "skill-scripts"));
  if (platform === "darwin" || platform === "linux") {
    const { assertPosixDaemon } = await import("./lib/posix-daemon-package.mjs");
    assertPosixDaemon(join(projectRoot, "resources"), { 1: "x64", 3: "arm64" }[context.arch], join(projectRoot, "dist", "src", "main"));
  }
  if (platform === "darwin") {
    // The helper that publishes staged browser downloads through held directories (native/macos-dir-ops), built for the packaged arch.
    if (process.platform !== "darwin") throw new Error("The macOS download file helper requires a native macOS build");
    if (context.arch !== 3) throw new Error(`Unsupported macOS package architecture: ${context.arch}`);
    const arch = "arm64";
    const { buildMacosDirOps } = await import(pathToFileURL(join(__dirname, "build-macos-dir-ops.mjs")).href);
    const dirOps = buildMacosDirOps({ root: context.packager.projectDir, arch });
    const { recordMacosDirOpsPackageBuild } = await import("./lib/macos-dir-ops-package.mjs");
    recordMacosDirOpsPackageBuild({ appOutDir: context.appOutDir, build: dirOps, bundleDir: join(projectRoot, "dist", "src", "main") });
    // The holder label sweep helper, rebuilt fresh: its image must be the one the main bundle pins.
    const { buildMacosHolderSweep } = await import(pathToFileURL(join(__dirname, "build-macos-holder-sweep.mjs")).href);
    const holderSweep = buildMacosHolderSweep({ root: context.packager.projectDir, arch });
    const { recordMacosHolderSweepPackageBuild } = await import("./lib/macos-holder-sweep-package.mjs");
    recordMacosHolderSweepPackageBuild({ appOutDir: context.appOutDir, arch, build: holderSweep, bundleDir: join(projectRoot, "dist", "src", "main") });
    const { verifyMxcSdkSource } = await import("./lib/mxc-sdk-integrity.mjs");
    verifyMxcSdkSource(join(projectRoot, "node_modules"), arch, require("../src/permissions/mxc-launcher-pins.json"), {}, "darwin");
    return;
  }
  if (platform === "linux") {
    const arch = { 1: "x64", 3: "arm64" }[context.arch];
    const { stageMxcLauncher } = await import("./fetch-mxc.mjs");
    await stageMxcLauncher({ target: `linux-${arch}`, projectRoot });
    return;
  }
  if (context.electronPlatformName !== "win32") return;
  const { assertMxcSupervisorFuse } = await import("./lib/mxc-sdk-packaging.mjs");
  assertMxcSupervisorFuse(context.packager.config);
  if (process.platform !== "win32") throw new Error("Windows job launcher requires a native Windows build");
  const arch = windowsArch;
  if (!arch) throw new Error(`Unsupported Windows job launcher architecture: ${context.arch}`);
  const bundleDir = join(context.packager.projectDir, "dist", "src", "main");
  const { buildWindowsPathKind } = await import("./build-windows-path-kind.mjs");
  const { buildHelperDaemon } = await import("./build-helper-daemon.mjs");
  const daemon = buildHelperDaemon(projectRoot, arch);
  const pathKind = buildWindowsPathKind({ root: projectRoot, arch, gitArch });
  if (gitArch) gitArchPackage.stageWindowsGitArchPackage(projectRoot, arch, pathKind.receiptSha256, gitArchDirectory);
  // The later hooks check the packaged and signed copies against this build.
  const { recordWindowsPathKindPackageBuild } = await import("./lib/windows-path-kind-package.mjs");
  recordWindowsPathKindPackageBuild({
    appOutDir: context.appOutDir, arch, build: pathKind, bundleDir,
    receiptPath: process.env.AVE_WINDOWS_PATH_KIND_BUNDLE_RECEIPT,
    jobRoot: projectRoot, daemon,
  });
  const { stageMxcSdkAddon, stageMxcLauncher } = await import(pathToFileURL(join(context.packager.projectDir, "scripts", "fetch-mxc.mjs")).href);
  await stageMxcSdkAddon({ arch, projectRoot: context.packager.projectDir });
  const { verifyMxcSdkSource } = await import("./lib/mxc-sdk-integrity.mjs");
  const pins = require("../src/permissions/mxc-launcher-pins.json");
  verifyMxcSdkSource(join(context.packager.projectDir, "node_modules"), arch, pins, {});
  // Stage the hash-pinned container launcher; mismatches fail the build.
  const staged = await stageMxcLauncher({ target: `win32-${arch}`, projectRoot: context.packager.projectDir });
  console.log(`fetch-mxc: ${staged} verified against src/permissions/mxc-launcher-pins.json`);
};
