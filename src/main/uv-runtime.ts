import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";

import { resolveUvTarget, type ManagedPythonDownload, type UvTarget } from "../../scripts/uv-targets.mjs";
import { assertAveHomeRuntimeBoundary, AVE_HOME_RUNTIME_DIRECTORY, AVE_RUNTIME_LAYOUT, aveHome } from "../shared/ave-home.js";
import { isResolvedPathWithin } from "../plugins/plugin-storage-containment.js";
import { projectRoot } from "./main-paths.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { getHostResources } from "./host-resources.js";

const defaultRuntimeUvDir = (): string => path.join(aveHome(), AVE_HOME_RUNTIME_DIRECTORY, AVE_RUNTIME_LAYOUT.uv);

export interface BundledUvRuntimeOptions {
  defaultApp?: boolean;
  resourcesPath?: string;
  moduleDir?: string;
  projectRoot?: string;
  uvRuntimeDir?: string;
  requireDevBinary?: boolean;
  requireManagedPython?: boolean;
  confined?: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
}

function isPackagedUvRuntime(options: BundledUvRuntimeOptions = {}): boolean {
  if (options.defaultApp !== undefined) return !options.defaultApp && !!options.resourcesPath;
  if (options.resourcesPath !== undefined) return true;
  return getHostResources().isPackaged;
}

export function currentUvTarget(options: BundledUvRuntimeOptions = {}): UvTarget {
  return resolveUvTarget(options.platform ?? process.platform, options.arch ?? process.arch);
}

export function resolveBundledUvBinaryPath(options: BundledUvRuntimeOptions = {}): string {
  const uvTarget = currentUvTarget(options);
  if (!isPackagedUvRuntime(options)) {
    return resolveDevUvBinaryPath(uvTarget, options);
  }
  if (uvTarget.platform === "win32" && (options.confined || fs.existsSync(path.join(packagedUvDirectory(uvTarget, options), uvTarget.bin)))) {
    const directory = packagedUvDirectory(uvTarget, options);
    const binary = path.join(directory, uvTarget.bin);
    if (sha256Hex(fs.readFileSync(binary)) !== readPackagedUvMetadata(directory, uvTarget, options.requireManagedPython === true)) {
      throw new Error("Packaged uv binary SHA mismatch");
    }
    return binary;
  }
  return materializePackagedUvBinary(uvTarget, options);
}

function resolveDevUvBinaryPath(uvTarget: UvTarget, options: BundledUvRuntimeOptions): string {
  // The emitted main module may be an esbuild chunk. Its own directory is therefore not a stable route to repository resources; use the canonical app root
  // unless a caller explicitly supplies the legacy module-dir seam.
  const candidates = options.moduleDir
    ? [
      path.join(options.moduleDir, "..", "..", "..", "resources", "uv", uvTarget.dir, uvTarget.bin),
      path.join(options.moduleDir, "..", "..", "resources", "uv", uvTarget.dir, uvTarget.bin),
    ]
    : [path.join(options.projectRoot || options.defaultApp !== undefined
      ? path.join(options.projectRoot ?? projectRoot, "resources")
      : getHostResources().resourcePath, "uv", uvTarget.dir, uvTarget.bin)];
  if (options.requireDevBinary === false) {
    return candidates[0];
  }

  const uvPath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!uvPath) {
    throw new Error(
      `bundled uv binary not found. Checked: ${candidates.join(", ")}. ` +
        `Run "npm run postinstall" or "node scripts/fetch-uv.mjs" first.`,
    );
  }
  return uvPath;
}

function packagedUvDirectory(uvTarget: UvTarget, options: BundledUvRuntimeOptions): string {
  const resourcesPath = options.resourcesPath ?? getHostResources().resourcePath;
  if (!resourcesPath) {
    throw new Error("packaged uv resources path is unavailable");
  }
  return path.join(resourcesPath, "uv", uvTarget.dir);
}

export function assertPackagedManagedPythonEvidence(uvTarget: UvTarget): void {
  if (!isPackagedUvRuntime()) return;
  readPackagedUvMetadata(packagedUvDirectory(uvTarget, {}), uvTarget, true);
}

function materializePackagedUvBinary(uvTarget: UvTarget, options: BundledUvRuntimeOptions): string {
  const packagedDir = packagedUvDirectory(uvTarget, options);
  const compressedBin = path.join(packagedDir, `${uvTarget.bin}.gz`);
  const binarySha256 = readPackagedUvMetadata(packagedDir, uvTarget, options.requireManagedPython === true);
  const runtimeUvDir = options.uvRuntimeDir ?? defaultRuntimeUvDir();
  const targetDir = path.join(runtimeUvDir, uvTarget.dir, binarySha256);
  const targetBin = path.join(targetDir, uvTarget.bin);

  if (fs.existsSync(targetBin)) {
    const cachedBinary = fs.readFileSync(targetBin);
    if (sha256Hex(cachedBinary) === binarySha256) return targetBin;
    fs.unlinkSync(targetBin);
  }
  if (!fs.existsSync(compressedBin)) {
    throw new Error(`packaged uv archive not found: ${compressedBin}`);
  }

  const binaryBytes = gunzipSync(fs.readFileSync(compressedBin));
  const actualBinarySha256 = sha256Hex(binaryBytes);
  if (actualBinarySha256 !== binarySha256) {
    throw new Error(
      `packaged uv binary SHA mismatch: expected ${binarySha256}, got ${actualBinarySha256}: ${compressedBin}`,
    );
  }

  // Only boot creates the runtime boundary; this recursive mkdir must not recreate a moved one unprotected.
  if (isResolvedPathWithin(path.join(aveHome(), AVE_HOME_RUNTIME_DIRECTORY), targetDir)) assertAveHomeRuntimeBoundary();
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  if ((options.platform ?? process.platform) !== "win32") {
    fs.chmodSync(runtimeUvDir, 0o700);
    fs.chmodSync(path.dirname(targetDir), 0o700);
    fs.chmodSync(targetDir, 0o700);
  }
  fs.writeFileSync(targetBin, binaryBytes, { mode: 0o600 });
  if ((options.platform ?? process.platform) !== "win32") {
    fs.chmodSync(targetBin, 0o700);
  }
  return targetBin;
}

function readPackagedUvMetadata(packagedDir: string, uvTarget: UvTarget, requireManagedPython: boolean): string {
  const metaPath = path.join(packagedDir, "uv.meta.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch (err) {
    throw new Error(`packaged uv metadata missing or unreadable: ${metaPath}: ${(err as Error).message}`);
  }

  const binarySha256 = (parsed as { binarySha256?: unknown }).binarySha256;
  if (typeof binarySha256 !== "string" || !/^[0-9a-f]{64}$/.test(binarySha256)) {
    throw new Error(`packaged uv metadata has invalid binarySha256: ${metaPath}`);
  }
  const { managedPython } = parsed as { managedPython?: ManagedPythonDownload };
  const pin = uvTarget.managedPython;
  if (requireManagedPython && (!pin
    || pin.uvBinarySha256 !== binarySha256
    || managedPython?.key !== pin.key
    || managedPython?.sha256 !== pin.sha256
    || managedPython?.uvVersion !== pin.uvVersion
    || managedPython?.uvBinarySha256 !== binarySha256)) {
    throw new Error("Managed Python download metadata is unverified");
  }
  return binarySha256;
}
