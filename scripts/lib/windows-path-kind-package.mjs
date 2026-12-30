import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { extractFile, listPackage, statFile } from "@electron/asar";
import { windowsPathFactsPath, windowsOwnerClaimPath, windowsPathKindPath, windowsPathKindReceiptPath } from "./windows-path-kind-build.mjs";
import { windowsPeImageDigest } from "./windows-path-kind-image-digest.mjs";
import { recordWindowsJobPackageBuild, windowsJobBundlePinDeclaration } from "./windows-job-package.mjs";

// The before-pack build of each package, held in the packager's memory for its later hooks.
const builds = new Map();
const BUNDLE_FILE = /^(?:chunks\/)?[a-z0-9_-]+\.js$/iu;
const SHA256 = /^[a-f0-9]{64}$/u;
export const WINDOWS_PATH_KIND_BUNDLE_PIN = "__aveWindowsPathKindPin";
export const WINDOWS_PATH_FACTS_BUNDLE_PIN = "__aveWindowsPathFactsPin";
export const WINDOWS_OWNER_CLAIM_BUNDLE_PIN = "__aveWindowsOwnerClaimPin";

export function windowsPathKindBundlePinDeclaration(imageSha256) {
  return `const ${WINDOWS_PATH_KIND_BUNDLE_PIN} = ${JSON.stringify(imageSha256)};`;
}

export function windowsOwnerClaimBundlePinDeclaration(imageSha256) {
  return `const ${WINDOWS_OWNER_CLAIM_BUNDLE_PIN} = ${JSON.stringify(imageSha256)};`;
}

export function windowsPathFactsBundlePinDeclaration(imageSha256) {
  return `const ${WINDOWS_PATH_FACTS_BUNDLE_PIN} = ${JSON.stringify(imageSha256)};`;
}

function pathHelperBanner({ imageSha256, ownerClaimImageSha256, pathFactsImageSha256 }) {
  return `${[windowsPathKindBundlePinDeclaration(imageSha256), windowsOwnerClaimBundlePinDeclaration(ownerClaimImageSha256),
    windowsPathFactsBundlePinDeclaration(pathFactsImageSha256)].join("\n")}\n`;
}

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function packagedHelper(appOutDir, arch, name = "ave-path-kind.exe") {
  return join(appOutDir, "resources", "windows-path-kind", arch, name);
}

function recordedBuild(appOutDir, arch) {
  const build = builds.get(appOutDir);
  if (build?.arch !== arch) throw new Error(`No Windows path helper build was recorded for this ${arch} package`);
  return build;
}

function isWithin(parent, file) {
  const nested = relative(parent, file);
  return !isAbsolute(nested) && nested !== ".." && !nested.startsWith(`..${sep}`);
}

/** before-pack: the fresh build must be the image pinned by the producer. */
export function recordWindowsPathKindPackageBuild({ appOutDir, arch, receiptPath, build, bundleDir, jobRoot }) {
  if (!receiptPath || !isAbsolute(receiptPath)) throw new Error("Missing absolute Windows main bundle build receipt path");
  const staging = resolve(bundleDir, "../..");
  const receipt = realpathSync(receiptPath);
  if (isWithin(staging, receiptPath) || isWithin(realpathSync(staging), receipt)) {
    throw new Error("The Windows main bundle receipt must be outside the staging directory");
  }
  const pin = JSON.parse(readFileSync(receipt, "utf8"));
  if (pin?.arch !== arch || pin.imageSha256 !== build.imageSha256
    || !SHA256.test(build.pathFactsImageSha256 ?? "") || pin.pathFactsImageSha256 !== build.pathFactsImageSha256
    || !SHA256.test(build.ownerClaimImageSha256 ?? "") || pin.ownerClaimImageSha256 !== build.ownerClaimImageSha256) {
    throw new Error(`The main bundle does not pin this ${arch} Windows path helper build. Rebuild the bundle for ${arch}.`);
  }
  const bundle = Object.entries(pin.bundleSha256 ?? {});
  if (!bundle.some(([file]) => file === "main.js")) throw new Error("Missing Windows main bundle build digests");
  const declaration = pathHelperBanner(build);
  if (jobRoot && (typeof pin.jobSha256 !== "string" || !SHA256.test(pin.jobSha256))) {
    throw new Error("Missing Windows job helper main bundle pin");
  }
  const banner = jobRoot ? `${declaration}${windowsJobBundlePinDeclaration(pin.jobSha256)}\n` : declaration;
  for (const [file, digest] of bundle) {
    if (!BUNDLE_FILE.test(file) || typeof digest !== "string" || !SHA256.test(digest)) {
      throw new Error("Invalid Windows main bundle build digest");
    }
    const bytes = readFileSync(join(bundleDir, file));
    if (sha256(bytes) !== digest) throw new Error("The main bundle bytes do not match the producing build");
    const headerStart = bytes.subarray(0, 2).equals(Buffer.from("#!")) ? bytes.indexOf(10) + 1 : 0;
    if (bytes.toString("utf8", headerStart, headerStart + banner.length) !== banner) {
      throw new Error("The main bundle pin does not match the before-pack build");
    }
  }
  if (jobRoot) {
    recordWindowsJobPackageBuild({ appOutDir, arch, root: jobRoot, sha256: pin.jobSha256, sourceSha256: pin.jobSourceSha256 });
  }
  builds.set(appOutDir, { ...build, arch, bundle });
}

/** after-pack: the packaged copy must be the before-pack build byte for byte. */
export function assertPackagedWindowsPathKind(appOutDir, arch) {
  const { binarySha256, ownerClaimBinarySha256, pathFactsBinarySha256, bundle } = recordedBuild(appOutDir, arch);
  if (sha256(readFileSync(packagedHelper(appOutDir, arch))) !== binarySha256) {
    throw new Error("The packaged Windows path helper is not the before-pack build");
  }
  if (sha256(readFileSync(packagedHelper(appOutDir, arch, "ave-owner-claim.exe"))) !== ownerClaimBinarySha256) {
    throw new Error("The packaged Windows owner claim helper is not the before-pack build");
  }
  const archive = join(appOutDir, "resources", "app.asar");
  if (sha256(readFileSync(packagedHelper(appOutDir, arch, "ave_path_facts.dll"))) !== pathFactsBinarySha256) {
    throw new Error("The packaged Windows path facts library is not the before-pack build");
  }
  const previousNoAsar = process.noAsar;
  process.noAsar = true;
  try {
    const root = join("dist", "src", "main");
    const expected = new Set(bundle.map(([file]) => join(root, file)));
    const metadata = new Set(["bundle-manifest.json", "headless-manifest.json"].map(file => join(root, file)));
    for (const archived of listPackage(archive)) {
      const entry = archived.slice(1);
      if (!entry.startsWith(root + sep) || expected.delete(entry)) continue;
      if (entry === join(root, "chunks") && "files" in statFile(archive, entry, false)) continue;
      if (metadata.has(entry) && "offset" in statFile(archive, entry, false)) continue;
      throw new Error("The archived main bundle contains a file missing from the producing build inventory");
    }
    if (expected.size > 0) throw new Error("The archived main bundle is missing files from the producing build inventory");
    for (const [file, digest] of bundle) {
      const entry = join("dist", "src", "main", file);
      const info = statFile(archive, entry, false);
      if (!("offset" in info) || info.unpacked || sha256(extractFile(archive, entry, false)) !== digest) {
        throw new Error("The archived main bundle does not match the before-pack build");
      }
    }
  } finally {
    process.noAsar = previousNoAsar;
  }
}

/** after-sign: signing may change only the fields the image digest leaves out. */
export function assertSignedWindowsPathKind(appOutDir, arch) {
  const build = recordedBuild(appOutDir, arch);
  assertWindowsPathKindImages(appOutDir, arch, build);
}

function assertWindowsPathKindImages(appOutDir, arch, { imageSha256, ownerClaimImageSha256, pathFactsImageSha256 }) {
  if (windowsPeImageDigest(readFileSync(packagedHelper(appOutDir, arch, "ave_path_facts.dll"))) !== pathFactsImageSha256) {
    throw new Error("The signed Windows path facts library is not the before-pack build");
  }
  if (windowsPeImageDigest(readFileSync(packagedHelper(appOutDir, arch))) !== imageSha256) {
    throw new Error("The signed Windows path helper is not the before-pack build");
  }
  if (windowsPeImageDigest(readFileSync(packagedHelper(appOutDir, arch, "ave-owner-claim.exe"))) !== ownerClaimImageSha256) {
    throw new Error("The signed Windows owner claim helper is not the before-pack build");
  }
}

/** Prelaunch: bind the packaged images and archived pins to the producing helper receipt. */
export function assertWindowsPathKindForSmoke(appOutDir, arch, buildRoot) {
  const rehearsal = process.env.AVE_RELEASE_REHEARSAL === "1";
  const unsignedReceiptPath = rehearsal ? process.env.AVE_REHEARSAL_WINDOWS_HELPER_RECEIPT : undefined;
  if (rehearsal && !unsignedReceiptPath) throw new Error("Windows rehearsal requires the producing helper receipt");
  const receipt = JSON.parse(readFileSync(unsignedReceiptPath ?? join(buildRoot, windowsPathKindReceiptPath(arch)), "utf8"));
  // The rehearsal ZIP is unsigned, so all packaged helpers must match the build byte for byte.
  const binary = readFileSync(unsignedReceiptPath ? packagedHelper(appOutDir, arch) : join(buildRoot, windowsPathKindPath(arch)));
  const claim = readFileSync(unsignedReceiptPath ? packagedHelper(appOutDir, arch, "ave-owner-claim.exe") : join(buildRoot, windowsOwnerClaimPath(arch)));
  const facts = readFileSync(unsignedReceiptPath ? packagedHelper(appOutDir, arch, "ave_path_facts.dll") : join(buildRoot, windowsPathFactsPath(arch)));
  if (sha256(facts) !== receipt.pathFacts?.binarySha256 || sha256(binary) !== receipt.binarySha256 || sha256(claim) !== receipt.ownerClaim?.binarySha256) {
    throw new Error("Windows path helpers do not match the producing receipt");
  }
  const imageSha256 = windowsPeImageDigest(binary);
  const ownerClaimImageSha256 = windowsPeImageDigest(claim);
  const pathFactsImageSha256 = windowsPeImageDigest(facts);
  const archive = join(appOutDir, "resources", "app.asar");
  const bundle = extractFile(archive, join("dist", "src", "main", "main.js"), false);
  const headerStart = bundle.subarray(0, 2).equals(Buffer.from("#!")) ? bundle.indexOf(10) + 1 : 0;
  const pins = pathHelperBanner({ imageSha256, ownerClaimImageSha256, pathFactsImageSha256 });
  if (bundle.toString("utf8", headerStart, headerStart + pins.length) !== pins) {
    throw new Error("Archived Windows helper pins do not match the producing receipt");
  }
  assertWindowsPathKindImages(appOutDir, arch, { imageSha256, ownerClaimImageSha256, pathFactsImageSha256 });
}
