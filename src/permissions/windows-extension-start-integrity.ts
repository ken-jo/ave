import { MxcExtensionReadinessRefusedError } from "./mxc-extension-errors.js";
import { proveWindowsMxcRuntimeRoot } from "./mxc-runtime-root.js";
import { assertHostWxcExecPin } from "./mxc-windows.js";
import { getExtensionBackendPlan, withdrawWindowsContainerRoutes } from "./sandbox-capability.js";
import { invalidateWindowsBackendEvidence } from "./windows-confinement-evidence.js";

let bootLauncherIdentity: string | undefined;

/** Boot captures the installed launcher independently of whether the container API is available. */
export function publishWindowsExtensionBootLauncher(identity: string | undefined): void {
  bootLauncherIdentity = identity;
}

function refuseIntegrity(reason: "runtime-root-unproved" | "launcher-mismatch"): never {
  withdrawWindowsContainerRoutes(reason);
  invalidateWindowsBackendEvidence("container");
  throw new MxcExtensionReadinessRefusedError();
}

/** The synchronous commit point shared by holder and host starts. No cached probe substitutes for either proof. */
export function commitWindowsExtensionStart<T>(spend: () => T): T {
  if (process.platform === "win32") {
    if (getExtensionBackendPlan()?.readiness === "rejected") throw new MxcExtensionReadinessRefusedError();
    try { proveWindowsMxcRuntimeRoot(); }
    catch { refuseIntegrity("runtime-root-unproved"); }
    try {
      if (bootLauncherIdentity === undefined) throw new Error("Contained launcher was not verified at boot");
      assertHostWxcExecPin(bootLauncherIdentity);
    } catch { refuseIntegrity("launcher-mismatch"); }
  }
  return spend();
}
