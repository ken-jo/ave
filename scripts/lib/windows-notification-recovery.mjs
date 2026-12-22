import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { windowsNotificationRecoveryPath } from "./windows-git-arch-package.mjs";
import { windowsPathKindReceiptPath } from "./windows-path-kind-build.mjs";

const SUPPORTED_ARCHES = new Set(["x64", "arm64"]);
const TARGET_ARCH = Object.freeze({
  "x86_64-pc-windows-msvc": "x64",
  "aarch64-pc-windows-msvc": "arm64",
});

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function normalizeBuildArch(arch) {
  if (arch === undefined || arch === null || arch === "") return undefined;
  if (typeof arch !== "string" || !SUPPORTED_ARCHES.has(arch)) {
    throw new Error(`notification failure recovery arch is unsupported: ${arch}`);
  }
  return arch;
}

function receiptArch(receipt) {
  const target = receipt?.identity?.target;
  if (target === undefined) return undefined;
  const resolved = TARGET_ARCH[target];
  if (!resolved) {
    throw new Error(`notification failure recovery receipt target is unsupported: ${target}`);
  }
  return resolved;
}

function installedTreeArch(installDir) {
  if (!installDir) return undefined;
  const helperRoot = join(installDir, "resources", "windows-path-kind");
  if (!existsSync(helperRoot)) return undefined;
  const arches = readdirSync(helperRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && SUPPORTED_ARCHES.has(entry.name))
    .map((entry) => entry.name);
  if (arches.length > 1) {
    throw new Error(`notification failure recovery found multiple installed architectures: ${arches.join(", ")}`);
  }
  return arches[0];
}

function installerPathArch(installerPath) {
  if (typeof installerPath !== "string" || installerPath.length === 0) return undefined;
  const match = /-windows-(x64|arm64)-setup\.exe$/iu.exec(basename(installerPath));
  return match ? match[1].toLowerCase() : undefined;
}

export function resolveNotificationRecoveryArch({
  installDir,
  buildArch,
  installerPath,
  receiptPath,
} = {}) {
  const fromTree = installedTreeArch(installDir);
  const fromBuild = normalizeBuildArch(buildArch);
  const fromInstaller = installerPathArch(installerPath);
  const fromReceipt = receiptPath && existsSync(receiptPath)
    ? receiptArch(JSON.parse(readFileSync(receiptPath, "utf8")))
    : undefined;
  const candidates = [fromTree, fromBuild, fromInstaller, fromReceipt].filter(Boolean);
  const unique = new Set(candidates);
  if (unique.size > 1) {
    throw new Error(`notification failure recovery architecture sources disagree: ${[...unique].join(", ")}`);
  }
  return candidates[0];
}

// Failure recovery runs the source wrapper beside the production cleanup executable
// that installer staging retained from the producing build, bound to that build's
// receipt. The rehearsal receives both from the producing job. No other source.
function resolveNotificationRecoveryHelper({ env, arch, root }) {
  const explicitArch = normalizeBuildArch(arch);
  const rehearsal = env.AVE_RELEASE_REHEARSAL === "1";
  if (!rehearsal && !explicitArch) {
    throw new Error("notification failure recovery requires an explicit build arch or receipt target");
  }
  const receiptPath = rehearsal ? env.AVE_REHEARSAL_WINDOWS_HELPER_RECEIPT : join(root, windowsPathKindReceiptPath(explicitArch));
  const directory = rehearsal ? env.AVE_REHEARSAL_WINDOWS_NOTIFICATION_RECOVERY : join(root, windowsNotificationRecoveryPath(explicitArch));
  if (!receiptPath || !directory) throw new Error("notification failure recovery requires the producing helper receipt and executable");
  const receipt = readFileSync(receiptPath);
  const parsedReceipt = JSON.parse(receipt.toString("utf8"));
  const fromReceipt = receiptArch(parsedReceipt);
  const resolvedArch = explicitArch ?? fromReceipt;
  if (!resolvedArch) {
    throw new Error("notification failure recovery requires an explicit build arch or receipt target");
  }
  if (explicitArch && fromReceipt && explicitArch !== fromReceipt) {
    throw new Error("notification failure recovery arch does not match the producing receipt");
  }
  const binding = JSON.parse(readFileSync(join(directory, "binding.json"), "utf8"));
  if (binding.arch !== undefined && binding.arch !== resolvedArch) {
    throw new Error("notification failure recovery arch does not match the retained binding");
  }
  const sha256 = parsedReceipt.notificationCleanup?.binarySha256;
  if (sha256Hex(receipt) !== binding.receiptSha256 || sha256 !== binding.sha256) {
    throw new Error("notification failure recovery executable is not bound to the producing receipt");
  }
  if (!/^[0-9a-f]{64}$/u.test(sha256 ?? "")) {
    throw new Error("notification failure recovery has no producing-build digest");
  }
  const helper = join(directory, "ave-notification-cleanup.exe");
  if (sha256Hex(readFileSync(helper)) !== sha256) {
    throw new Error("notification failure recovery executable is not the producing build's output");
  }
  return { helper, sha256 };
}

export function prepareNotificationRecoveryPair({
  env = process.env,
  arch,
  root = fileURLToPath(new URL("../..", import.meta.url)),
} = {}) {
  const { helper, sha256 } = resolveNotificationRecoveryHelper({ env, arch, root });
  const directory = mkdtempSync(join(tmpdir(), "ave-notification-recovery-"));
  try {
    const script = join(directory, "uninstall-windows-notification-artifacts.ps1");
    const copy = join(directory, "ave-notification-cleanup.exe");
    copyFileSync(fileURLToPath(new URL("../../build/uninstall-windows-notification-artifacts.ps1", import.meta.url)), script, constants.COPYFILE_EXCL);
    copyFileSync(helper, copy, constants.COPYFILE_EXCL);
    if (sha256Hex(readFileSync(copy)) !== sha256) {
      throw new Error("notification failure recovery executable is not the producing build's output");
    }
    return { directory, script, sha256 };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
