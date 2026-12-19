import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { windowsNotificationRecoveryPath } from "./windows-git-arch-package.mjs";
import { windowsPathKindReceiptPath } from "./windows-path-kind-build.mjs";

// Failure recovery runs the source wrapper beside the production cleanup executable
// that installer staging retained from the producing build, bound to that build's
// receipt. The rehearsal receives both from the producing job. No other source.
function resolveNotificationRecoveryHelper({ env, arch, root }) {
  const rehearsal = env.AVE_RELEASE_REHEARSAL === "1";
  const receiptPath = rehearsal ? env.AVE_REHEARSAL_WINDOWS_HELPER_RECEIPT : join(root, windowsPathKindReceiptPath(arch));
  const directory = rehearsal ? env.AVE_REHEARSAL_WINDOWS_NOTIFICATION_RECOVERY : join(root, windowsNotificationRecoveryPath(arch));
  if (!receiptPath || !directory) throw new Error("notification failure recovery requires the producing helper receipt and executable");
  const receipt = readFileSync(receiptPath);
  const binding = JSON.parse(readFileSync(join(directory, "binding.json"), "utf8"));
  const sha256 = JSON.parse(receipt.toString("utf8")).notificationCleanup?.binarySha256;
  if (createHash("sha256").update(receipt).digest("hex") !== binding.receiptSha256 || sha256 !== binding.sha256) {
    throw new Error("notification failure recovery executable is not bound to the producing receipt");
  }
  return { helper: join(directory, "ave-notification-cleanup.exe"), sha256 };
}

export function prepareNotificationRecoveryPair({
  env = process.env,
  arch = process.arch,
  root = fileURLToPath(new URL("../..", import.meta.url)),
} = {}) {
  const { helper, sha256 } = resolveNotificationRecoveryHelper({ env, arch, root });
  if (!/^[0-9a-f]{64}$/u.test(sha256 ?? "")) {
    throw new Error("notification failure recovery has no producing-build digest");
  }
  const directory = mkdtempSync(join(tmpdir(), "ave-notification-recovery-"));
  try {
    const script = join(directory, "uninstall-windows-notification-artifacts.ps1");
    const copy = join(directory, "ave-notification-cleanup.exe");
    copyFileSync(fileURLToPath(new URL("../../build/uninstall-windows-notification-artifacts.ps1", import.meta.url)), script);
    copyFileSync(helper, copy);
    if (createHash("sha256").update(readFileSync(copy)).digest("hex") !== sha256) {
      throw new Error("notification failure recovery executable is not the producing build's output");
    }
    return { directory, script, sha256 };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
