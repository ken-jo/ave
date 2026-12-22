import { extractFile } from "@electron/asar";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { machoImageDigest } from "./macho-image-digest.mjs";
import { assertSignedMacosHelper } from "./macos-holder-sweep-package.mjs";

export const MACOS_DIR_OPS_BUNDLE_PIN = "__aveMacosDirOpsPin";
const builds = new Map();

export function macosDirOpsBundlePinDeclaration(imageSha256) {
  return `const ${MACOS_DIR_OPS_BUNDLE_PIN} = ${JSON.stringify(imageSha256)};`;
}

function bundlePin(main) {
  const header = main.toString("utf8", 0, 4096);
  return new RegExp(`^const ${MACOS_DIR_OPS_BUNDLE_PIN} = "([a-f0-9]{64})";$`, "mu").exec(header)?.[1];
}

export function recordMacosDirOpsPackageBuild({ appOutDir, build, bundleDir }) {
  if (build.feature !== null || build.target !== "aarch64-apple-darwin" ||
      bundlePin(readFileSync(join(bundleDir, "main.js"))) !== build.imageSha256) {
    throw new Error("The main bundle does not pin this arm64 macOS download file helper build. Rebuild the bundle.");
  }
  builds.set(appOutDir, build);
}

function recorded(appOutDir) {
  const build = builds.get(appOutDir);
  if (!build) throw new Error("No macOS download file helper build was recorded for this package");
  return build;
}

function packagedHelper(resourcesDir) {
  const path = join(resourcesDir, "macos-dir-ops", "arm64", "ave-dir-ops");
  const info = lstatSync(path);
  if (!info.isFile() || (info.mode & 0o111) !== 0o111) throw new Error("The packaged macOS download file helper is not executable");
  return path;
}

export function assertPackagedMacosDirOps(appOutDir, resourcesDir) {
  const { binarySha256, toolchain } = recorded(appOutDir);
  const helper = packagedHelper(resourcesDir);
  const bytes = readFileSync(helper);
  if (createHash("sha256").update(bytes).digest("hex") !== binarySha256) {
    throw new Error("The packaged macOS download file helper is not the before-pack build");
  }
  const notices = join(resourcesDir, "licenses", "macos-dir-ops");
  mkdirSync(notices, { recursive: true });
  writeFileSync(join(notices, "README.txt"),
    `The directory operations helper statically links the Rust ${toolchain} standard library (MIT or Apache-2.0).\nSee ../macos-holder-sweep/ for its full notice and license texts. The helper uses no other crates.\n`);
}

export function assertSignedMacosDirOps(appOutDir, resourcesDir, app, { verifyAppSeal = true, run = spawnSync } = {}) {
  const { imageSha256 } = recorded(appOutDir);
  const teamSigned = assertSignedMacosHelper(packagedHelper(resourcesDir), app, imageSha256, "download file helper", run);
  if (!verifyAppSeal && !teamSigned) return;
  const seal = run("codesign", ["--verify", "--strict", app], { encoding: "utf8", shell: false });
  if (seal.error || seal.status !== 0) throw new Error("The signed macOS application seal failed verification");
}

export function verifyReleasedMacosDirOps(resourcesDir, packageContract) {
  const helper = packagedHelper(resourcesDir);
  if (packageContract === "0.16.0") {
    // This release predates the bundle pin. Its arm64 DMG and ZIP ship identical helper bytes.
    const publishedSha256 = "a2b7dcc91bff95b99e90211cc30a94d4cf0d1a3722110a8205d81d846a0cd7a5";
    if (createHash("sha256").update(readFileSync(helper)).digest("hex") !== publishedSha256) {
      throw new Error("The macOS download file helper differs from the published 0.16.0 binary");
    }
    return helper;
  }
  const main = extractFile(join(resourcesDir, "app.asar"), "dist/src/main/main.js");
  if (machoImageDigest(readFileSync(helper)) !== bundlePin(main)) {
    throw new Error("The released macOS download file helper differs from the main bundle pin");
  }
  return helper;
}
