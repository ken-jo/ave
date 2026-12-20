import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  verifyWindowsPathKindIdentity,
  verifyWindowsPathKindReceipt,
  windowsJobRootProbeDir,
  windowsJobRootProbePath,
  windowsJobRootProbeReceiptPath,
  windowsPathKindReceipt,
} from "./windows-path-kind-build.mjs";

const DEFAULT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SHA256_RE = /^[0-9a-f]{64}$/u;
const NAME = "ave-job-root-probe";
const BUILD_HINT = "Build it first with: node scripts/build-windows-path-kind.mjs --job-root-probe";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function pin(value, label) {
  if (typeof value !== "string" || !SHA256_RE.test(value)) throw new Error(`Windows job-root probe ${label} digest is missing or invalid`);
  return value;
}

function verifyStandalone(root, arch, expectedReceiptSha256, expectedBinarySha256) {
  const receiptPath = resolve(root, windowsJobRootProbeReceiptPath(arch));
  const probePath = resolve(root, windowsJobRootProbeDir(arch), `${NAME}.exe`);
  // Hash and parse one snapshot of the standalone receipt.
  const receiptBytes = readFileSync(receiptPath);
  const receiptSha256 = sha256(receiptBytes);
  if (expectedReceiptSha256 !== undefined && receiptSha256 !== expectedReceiptSha256) {
    throw new Error("Windows job-root probe receipt does not match the producing build");
  }
  const receipt = JSON.parse(receiptBytes.toString("utf8"));
  verifyWindowsPathKindIdentity(root, arch, receipt.identity);
  const entry = receipt.jobRootProbe;
  if (!entry || !SHA256_RE.test(entry.binarySha256 ?? "") || !SHA256_RE.test(entry.sourceSha256 ?? "")) {
    throw new Error("Windows job-root probe receipt is missing the probe");
  }
  const verified = windowsPathKindReceipt(root, arch,
    { identity: receipt.identity, invocation: entry.invocation, targetDir: receipt.targetDir }, readFileSync(probePath), NAME);
  if (entry.sourceSha256 !== verified.sourceSha256 || entry.binarySha256 !== verified.binarySha256) {
    throw new Error("Windows job-root probe build inputs or binary changed");
  }
  if (expectedBinarySha256 !== undefined && verified.binarySha256 !== expectedBinarySha256) {
    throw new Error("Windows job-root probe is not the output of the producing build");
  }
  return { path: probePath, binarySha256: verified.binarySha256, receiptSha256 };
}

/**
 * The verified absolute path of the job-root probe. GitHub Actions requires both producing-build pins, and an empty pin
 * counts as missing. Locally only a probe built in this checkout and matching its receipt runs: the standalone build if
 * present, else the full fixture build.
 */
export function resolveJobRootProbe({
  root = DEFAULT_ROOT,
  arch = process.arch,
  env = process.env,
  expectedReceiptSha256 = env.AVE_CI_JOB_ROOT_PROBE_RECEIPT_SHA256,
  expectedBinarySha256 = env.AVE_CI_JOB_ROOT_PROBE_SHA256,
} = {}) {
  const resolvedRoot = resolve(root);
  if (env.GITHUB_ACTIONS?.toLowerCase() === "true") {
    return verifyStandalone(resolvedRoot, arch, pin(expectedReceiptSha256, "receipt"), pin(expectedBinarySha256, "binary"));
  }
  const receiptPin = expectedReceiptSha256 === undefined || expectedReceiptSha256 === "" ? undefined : pin(expectedReceiptSha256, "receipt");
  const binaryPin = expectedBinarySha256 === undefined || expectedBinarySha256 === "" ? undefined : pin(expectedBinarySha256, "binary");
  if (receiptPin || existsSync(resolve(resolvedRoot, windowsJobRootProbeReceiptPath(arch)))) {
    return verifyStandalone(resolvedRoot, arch, receiptPin, binaryPin);
  }
  let verified;
  try {
    verified = verifyWindowsPathKindReceipt(resolvedRoot, arch, { fixture: true });
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error(`Missing a verified Windows job-root probe. ${BUILD_HINT}`, { cause: error });
    throw error;
  }
  const binarySha256 = pin(verified.jobRootProbeSha256, "binary");
  if (binaryPin !== undefined && binarySha256 !== binaryPin) {
    throw new Error("Windows job-root probe is not the output of the producing build");
  }
  return { path: resolve(resolvedRoot, windowsJobRootProbePath(arch)), binarySha256 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).join(" ") !== "--verify") {
    console.error("Usage: node scripts/lib/windows-job-root-probe.mjs --verify");
    process.exit(1);
  }
  try {
    const { path, binarySha256 } = resolveJobRootProbe();
    console.log(`Verified ${path} (${binarySha256})`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
