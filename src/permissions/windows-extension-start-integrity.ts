import { MxcExtensionReadinessRefusedError } from "./mxc-extension-errors.js";
import { proveWindowsMxcRuntimeRoot } from "./mxc-runtime-root.js";
import { assertHostWxcExecPin } from "./mxc-windows.js";
import { notifyWindowsExtensionIntegrityLoss } from "./windows-extension-integrity-loss.js";
import { getExtensionBackendPlan, withdrawWindowsContainerRoutes } from "./sandbox-capability.js";

let bootLauncherIdentity: string | undefined;

/** Boot captures the installed launcher independently of whether the container API is available. */
export function publishWindowsExtensionBootLauncher(identity: string | undefined): void {
  bootLauncherIdentity = identity;
}

function refuseIntegrity(reason: "runtime-root-unproved" | "launcher-mismatch"): never {
  withdrawWindowsContainerRoutes(reason);
  notifyWindowsExtensionIntegrityLoss();
  throw new MxcExtensionReadinessRefusedError();
}

type WindowsExtensionStartMode = "require-proof" | "ordinary-host";

/** Recheck boot proofs before offering consent and again at the synchronous creation boundary. */
export function assertWindowsExtensionStartIntegrity(mode: WindowsExtensionStartMode): void {
  if (process.platform !== "win32") return;
  if (getExtensionBackendPlan()?.readiness === "rejected") throw new MxcExtensionReadinessRefusedError();
  try { proveWindowsMxcRuntimeRoot(mode === "require-proof"); }
  catch { refuseIntegrity("runtime-root-unproved"); }
  if (bootLauncherIdentity !== undefined) {
    try { assertHostWxcExecPin(bootLauncherIdentity); }
    catch { refuseIntegrity("launcher-mismatch"); }
  } else if (mode === "require-proof") refuseIntegrity("launcher-mismatch");
}

/** The synchronous commit point shared by holder and host starts. */
export function commitWindowsExtensionStart<T>(spend: () => T, mode: WindowsExtensionStartMode = "require-proof"): T {
  assertWindowsExtensionStartIntegrity(mode);
  return spend();
}
