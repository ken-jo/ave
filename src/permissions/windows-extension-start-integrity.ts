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

/** The synchronous commit point shared by holder and host starts. No cached probe substitutes for either proof. */
export function commitWindowsExtensionStart<T>(spend: () => T, mode: "require-proof" | "ordinary-host" = "require-proof"): T {
  if (process.platform === "win32") {
    if (getExtensionBackendPlan()?.readiness === "rejected") throw new MxcExtensionReadinessRefusedError();
    try { proveWindowsMxcRuntimeRoot(mode === "require-proof"); }
    catch { refuseIntegrity("runtime-root-unproved"); }
    if (bootLauncherIdentity !== undefined) {
      try { assertHostWxcExecPin(bootLauncherIdentity); }
      catch { refuseIntegrity("launcher-mismatch"); }
    } else if (mode === "require-proof") refuseIntegrity("launcher-mismatch");
  }
  return spend();
}
