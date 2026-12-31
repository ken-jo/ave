// The three package hooks share the same packager. Never derive the trusted image digest from the packaged copy.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createMacosAveCoreLauncher, packageMacosAveCore, packagedMacosAveCore } from "./macos-ave-core-package.mjs";

const builds = new WeakMap();

function selected({ electronPlatformName, arch, packager }) {
  const flag = process.env.AVE_BUILD_MACOS_CORE;
  if (flag === undefined || flag === "0") return false;
  if (flag !== "1") throw new Error("Invalid AVE_BUILD_MACOS_CORE value");
  if (electronPlatformName !== "darwin" || arch !== 3 || process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("The internal macOS core requires a native arm64 macOS package");
  }
  if (process.env.GITHUB_REF_TYPE === "tag" || process.env.GITHUB_REF?.startsWith("refs/tags/") ||
      process.env.AVE_RELEASE_REHEARSAL === "1" || packager.info.options.publish !== "never") {
    throw new Error("The internal macOS core requires a non-release build with --publish=never");
  }
  const mac = packager.platformSpecificBuildOptions;
  if (process.env.CSC_IDENTITY_AUTO_DISCOVERY === "false" || mac.identity === null || mac.identity === "-" ||
      mac.type === "development" || mac.hardenedRuntime === false) {
    throw new Error("The internal macOS core requires Developer ID signing and the hardened runtime");
  }
  return true;
}

function bundlePath({ appOutDir, packager }) {
  const name = packager.appInfo.productFilename;
  if (!name || basename(name) !== name) throw new Error("Invalid macOS core bundle name");
  return join(appOutDir, `${name}.app`);
}

function checkOutputDirectory(directory, beforePack = false) {
  if (resolve(directory) !== directory) throw new Error("Expected an absolute macOS application output directory");
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat && beforePack) return;
  if (!stat?.isDirectory() || (stat.mode & 0o022) !== 0 || realpathSync.native(directory) !== directory) {
    throw new Error("Unsafe macOS application output directory");
  }
}

export function prepareMacosAveCoreBundle(context) {
  if (!selected(context)) return;
  // The directory target creates no installer object. Confirm the original request as well.
  const targets = context.packager.info.options.targets;
  const architectures = targets?.get(context.packager.platform);
  const names = architectures?.get(context.arch);
  if (context.targets?.length !== 0 || targets?.size !== 1 || architectures?.size !== 1 ||
      names?.length !== 1 || names[0] !== "dir") {
    throw new Error("The internal macOS core requires --dir");
  }
  // The packager can submit a signed app before afterSign even with publishing disabled.
  const mac = context.packager.platformSpecificBuildOptions;
  if (mac.notarize === true) throw new Error("The internal macOS core cannot be notarized");
  if (mac.sign != null) throw new Error("Unexpected custom macOS signing hook");
  mac.type = "distribution";
  mac.notarize = false;
  checkOutputDirectory(context.appOutDir, true);
  const build = { appBundle: bundlePath(context) };
  builds.set(context.packager, build);
  // Keep the existing signer and per-file policy except for the native core, which needs no app privileges.
  mac.sign = async options => {
    if (recordedBuild(context) !== build || !build.imageSha256 || options.app !== build.appBundle ||
        options.platform !== "darwin" || options.type !== "distribution" || !options.identity || options.identity === "-") {
      throw new Error("Unexpected macOS core signing request");
    }
    const executable = packagedMacosAveCore(build.appBundle, "arm64");
    const { sign } = await import("app-builder-lib/out/codeSign/macCodeSign.js");
    await sign({
      ...options,
      optionsForFile(file) {
        const policy = options.optionsForFile(file);
        return file === executable ? { ...policy, hardenedRuntime: true, entitlements: [] } : policy;
      },
    });
  };
  // A skipped signing hook must fail the build even if no identity was discovered.
  context.packager.addBuildFinalizeTask(async () => {
    if (!build.team) throw new Error("The internal macOS core was not verified after signing");
    if (recordedBuild(context) !== build) throw new Error("The macOS core build changed before completion");
    verifyMacosAveCoreCandidate(build.appBundle, build.imageSha256, build.team);
  });
}

function recordedBuild(context) {
  const build = builds.get(context.packager);
  const appBundle = bundlePath(context);
  if (selected(context) !== Boolean(build) || (build && appBundle !== build.appBundle)) {
    throw new Error("The macOS core selection or package path changed during packaging");
  }
  if (build) {
    if (context.packager.platformSpecificBuildOptions.notarize !== false) throw new Error("Unexpected notarization setting");
    checkOutputDirectory(context.appOutDir);
  }
  if (!build && lstatSync(join(appBundle, "Contents", "Resources", "ave-core"), { throwIfNoEntry: false })) {
    throw new Error("Unexpected macOS core in an ordinary build");
  }
  return build;
}

function digestPath(appBundle) {
  return join(dirname(packagedMacosAveCore(appBundle, "arm64")), "image.sha256");
}

export function stageMacosAveCoreBundle(context) {
  const build = recordedBuild(context);
  if (!build) return false;
  if (build.imageSha256) throw new Error("The macOS core was already staged");
  if (lstatSync(join(build.appBundle, "Contents", "Resources", "ave-core"), { throwIfNoEntry: false })) {
    throw new Error("Expected an empty macOS core destination");
  }
  const { imageSha256 } = packageMacosAveCore({ appBundle: build.appBundle, arch: "arm64" });
  writeFileSync(digestPath(build.appBundle), `${imageSha256}\n`, { flag: "wx", mode: 0o644 });
  build.imageSha256 = imageSha256;
  return true;
}

export function verifyMacosAveCoreBundle(context) {
  const build = recordedBuild(context);
  if (!build) return;
  const { appBundle, imageSha256 } = build;
  if (!imageSha256 || build.team) throw new Error("Expected a fresh macOS core package");
  const evidence = verifySignedBundle(appBundle, imageSha256);
  build.team = evidence.team;
  return evidence;
}

function verifySignedBundle(appBundle, imageSha256) {
  const evidence = createMacosAveCoreLauncher({ appBundle, arch: "arm64", imageSha256 }).verify();
  const pin = digestPath(appBundle);
  const fd = openSync(pin, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    const bytes = Buffer.alloc(66);
    if (!stat.isFile() || stat.nlink !== 1n || stat.size !== 65n || (stat.mode & 0o022n) !== 0n ||
        readSync(fd, bytes, 0, bytes.length, 0) !== 65 || bytes.toString("utf8", 0, 65) !== `${imageSha256}\n`) {
      throw new Error("The sealed macOS core digest differs from the build");
    }
    const current = lstatSync(pin, { bigint: true });
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeNs !== stat.ctimeNs) {
      throw new Error("The sealed macOS core digest changed during verification");
    }
  } finally {
    closeSync(fd);
  }
  return evidence;
}

// Both pins must come from outside the bundle under review.
export function verifyMacosAveCoreCandidate(appBundle, imageSha256, expectedTeam) {
  if (typeof expectedTeam !== "string" || !/^[A-Z0-9]{10}$/u.test(expectedTeam) ||
      typeof imageSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(imageSha256)) {
    throw new Error("Invalid macOS core verification inputs");
  }
  const evidence = verifySignedBundle(appBundle, imageSha256);
  if (evidence.team !== expectedTeam) throw new Error("Unexpected macOS signing team");
}
