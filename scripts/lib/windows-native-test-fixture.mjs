import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lockWindowsExecutable, withVerifiedWindowsExecutable } from "./windows-locked-executable.mjs";
import {
  verifyWindowsPathKindReceipt,
  windowsArgvEchoFixturePath,
  windowsJobRootProbeFixturePath,
  windowsNativeTestFixturePath,
} from "./windows-path-kind-build.mjs";

const DEFAULT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BUILD_HINT = "Build the fixture first with: bun run build:windows-path-kind --fixture";

const FIXTURES = Object.freeze({
  nativeTestFixture: Object.freeze({
    path: windowsNativeTestFixturePath,
    digestKey: "nativeTestFixtureSha256",
  }),
  argvEchoFixture: Object.freeze({
    path: windowsArgvEchoFixturePath,
    digestKey: "argvEchoFixtureSha256",
  }),
  jobRootProbeFixture: Object.freeze({
    path: windowsJobRootProbeFixturePath,
    digestKey: "jobRootProbeFixtureSha256",
  }),
});

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function resolveVerifiedFixture(
  target,
  {
    root = DEFAULT_ROOT,
    arch = process.arch,
    expectedReceiptSha256 = process.env.AVE_WINDOWS_PATH_KIND_RECEIPT_SHA256,
  } = {},
) {
  if (process.platform !== "win32") throw new Error("Windows native test fixtures require Windows");
  if (typeof target !== "string" || !Object.hasOwn(FIXTURES, target)) {
    throw new Error(`Unsupported Windows native test fixture: ${String(target)}`);
  }
  const spec = FIXTURES[target];
  const resolvedRoot = resolve(root);
  const receiptSha = expectedReceiptSha256 && expectedReceiptSha256 !== "" ? expectedReceiptSha256 : undefined;
  let verified;
  try {
    verified = verifyWindowsPathKindReceipt(resolvedRoot, arch, {
      fixture: true,
      expectedReceiptSha256: receiptSha,
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      throw new Error(`Missing verified Windows native test fixture (${target}). ${BUILD_HINT}`, { cause: error });
    }
    throw error;
  }
  const expectedSha256 = verified?.[spec.digestKey];
  if (typeof expectedSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(expectedSha256)) {
    throw new Error(`Receipt is missing verified digest for ${target}. ${BUILD_HINT}`);
  }
  return {
    sourcePath: resolve(resolvedRoot, spec.path(arch)),
    expectedSha256,
  };
}

export function withVerifiedWindowsFixture(target, launch, options = {}) {
  const { sourcePath, expectedSha256 } = resolveVerifiedFixture(target, options);
  return withVerifiedWindowsExecutable(sourcePath, expectedSha256, launch);
}

export function stageVerifiedWindowsFixture(target, destination, options = {}) {
  if (typeof destination !== "string" || destination.trim() === "") {
    throw new Error("A destination path is required to stage a Windows native test fixture");
  }
  const { sourcePath, expectedSha256 } = resolveVerifiedFixture(target, options);
  const locked = lockWindowsExecutable(sourcePath);
  let bytes;
  try {
    if (sha256(locked.bytes) !== expectedSha256) {
      throw new Error("Windows test executable does not match the producing build");
    }
    bytes = Buffer.from(locked.bytes);
  } finally {
    locked.close();
  }
  let written = false;
  try {
    writeFileSync(destination, bytes, { flag: "wx" });
    written = true;
    if (sha256(readFileSync(destination)) !== expectedSha256) {
      throw new Error("Staged Windows test executable does not match the producing build");
    }
    return { path: destination, sha256: expectedSha256 };
  } catch (error) {
    if (written) rmSync(destination, { force: true });
    throw error;
  }
}
