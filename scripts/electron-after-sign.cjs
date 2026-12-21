const { join } = require("node:path");

module.exports = async function afterSign(context) {
  if (context.electronPlatformName === "darwin") {
    const { assertPackagedMxcMacLibrary } = await import("./lib/mxc-sdk-packaging.mjs");
    assertPackagedMxcMacLibrary(join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources"));
    const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
    const { assertPosixDaemon } = await import("./lib/posix-daemon-package.mjs");
    const { daemonSigningPolicy } = await import("./lib/daemon-signature.mjs");
    const policy = daemonSigningPolicy(process.env.AVE_MAC_DAEMON_PROFILE ?? "release", process.env.APPLE_TEAM_ID);
    if (policy.profile === "development") {
      const { devVersionCore } = await import("./lib/dev-release.mjs");
      devVersionCore(context.packager.appInfo.version);
    }
    assertPosixDaemon(join(app, "Contents", "Resources"), "arm64", undefined, app, policy);
    const { assertSignedMacosDirOps } = await import("./lib/macos-dir-ops-package.mjs");
    // The packager also emits afterSign for its explicit unsigned profile.
    const verifyAppSeal = process.env.CSC_IDENTITY_AUTO_DISCOVERY !== "false" &&
      context.packager.platformSpecificBuildOptions?.identity !== null;
    assertSignedMacosDirOps(context.appOutDir, join(app, "Contents", "Resources"), app, { verifyAppSeal });
    const { assertSignedMacosHolderSweep } = await import("./lib/macos-holder-sweep-package.mjs");
    assertSignedMacosHolderSweep(context.appOutDir, join(app, "Contents", "Resources"), app, "arm64");
    return;
  }
  if (context.electronPlatformName !== "win32") return;
  const { assertPackagedWindowsJob } = await import("./lib/windows-job-package.mjs");
  const { assertSignedWindowsPathKind } = await import("./lib/windows-path-kind-package.mjs");
  assertPackagedWindowsJob(context.appOutDir, { 1: "x64", 3: "arm64" }[context.arch]);
  assertSignedWindowsPathKind(context.appOutDir, { 1: "x64", 3: "arm64" }[context.arch]);
  const { assertPackagedMxcSdk, recordMxcSupervisorRuntime } = await import("./lib/mxc-sdk-packaging.mjs");
  recordMxcSupervisorRuntime(join(context.appOutDir, "resources"), { 1: "x64", 3: "arm64" }[context.arch], join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`));
  assertPackagedMxcSdk(join(context.appOutDir, "resources"), { 1: "x64", 3: "arm64" }[context.arch]);
};
