import { createHash } from "node:crypto";
import { constants, copyFileSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  verifyWindowsPathKindIdentity,
  windowsPathKindReceipt,
  windowsUninstallDialogToolsDir,
  windowsUninstallDialogToolsReceiptPath,
} from "./windows-path-kind-build.mjs";

const DEFAULT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SHA256_RE = /^[0-9a-f]{64}$/u;

const TOOLS = Object.freeze({
  uninstallDialogObserver: Object.freeze({
    name: "ave-uninstall-dialog-observer-fixture",
    executable: "ave-uninstall-dialog-observer-fixture.exe",
    stageable: false,
  }),
  ownerFlowProbe: Object.freeze({
    name: "ave-owner-flow-probe-fixture",
    executable: "ave-owner-flow-probe-fixture.exe",
    stageable: true,
  }),
  uninstallDialogProbe: Object.freeze({
    name: "ave-uninstall-dialog-probe-fixture",
    executable: "ave-uninstall-dialog-probe-fixture.exe",
    stageable: true,
  }),
});

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function toolSpec(tool) {
  if (typeof tool !== "string" || !Object.hasOwn(TOOLS, tool)) {
    throw new Error(`Unsupported Windows uninstall dialog tool: ${String(tool)}`);
  }
  return TOOLS[tool];
}

export function resolveUninstallDialogTool(
  tool,
  {
    root = DEFAULT_ROOT,
    arch = process.arch,
    expectedReceiptSha256,
  } = {},
) {
  const spec = toolSpec(tool);
  if (typeof expectedReceiptSha256 !== "string" || !SHA256_RE.test(expectedReceiptSha256)) {
    throw new Error("Windows uninstall dialog tools receipt digest is missing or invalid");
  }
  const resolvedRoot = resolve(root);
  const receiptPath = resolve(resolvedRoot, windowsUninstallDialogToolsReceiptPath(arch));
  const toolPath = resolve(resolvedRoot, windowsUninstallDialogToolsDir(arch), spec.executable);

  // Hash and parse one snapshot of the standalone tools receipt.
  const receiptBytes = readFileSync(receiptPath);
  if (sha256(receiptBytes) !== expectedReceiptSha256) {
    throw new Error("Windows uninstall dialog tools receipt does not match the producing build");
  }
  const receipt = JSON.parse(receiptBytes.toString("utf8"));
  verifyWindowsPathKindIdentity(resolvedRoot, arch, receipt.identity);
  const entry = receipt[tool];
  if (!entry || !SHA256_RE.test(entry.binarySha256 ?? "") || !SHA256_RE.test(entry.sourceSha256 ?? "")) {
    throw new Error(`Windows uninstall dialog tools receipt is missing ${spec.name}`);
  }
  const binaryBytes = readFileSync(toolPath);
  const verified = windowsPathKindReceipt(
    resolvedRoot,
    arch,
    { identity: receipt.identity, invocation: entry.invocation, targetDir: receipt.targetDir },
    binaryBytes,
    spec.name,
  );
  if (entry.sourceSha256 !== verified.sourceSha256 || entry.binarySha256 !== verified.binarySha256) {
    throw new Error(`Windows uninstall dialog tool ${spec.name} build inputs or binary changed`);
  }
  return {
    path: toolPath,
    binarySha256: verified.binarySha256,
    receiptSha256: expectedReceiptSha256,
  };
}

export function stageFilteredUninstallDialogProbe(tool, directory, options = {}) {
  const spec = toolSpec(tool);
  if (!spec.stageable) {
    throw new Error(`Windows uninstall dialog tool ${spec.name} must run directly without staging`);
  }
  if (typeof directory !== "string" || directory.trim() === "") {
    throw new Error("A staging directory is required for the filtered uninstall dialog probe");
  }
  const resolved = resolveUninstallDialogTool(tool, options);
  const stagedPath = join(resolve(directory), spec.executable);
  let copied = false;
  try {
    copyFileSync(resolved.path, stagedPath, constants.COPYFILE_EXCL);
    copied = true;
    if (sha256(readFileSync(stagedPath)) !== resolved.binarySha256) {
      throw new Error(`Staged Windows uninstall dialog probe ${spec.name} does not match the producing build`);
    }
    return {
      path: stagedPath,
      binarySha256: resolved.binarySha256,
      receiptSha256: resolved.receiptSha256,
    };
  } catch (error) {
    if (copied) rmSync(stagedPath, { force: true });
    throw error;
  }
}
