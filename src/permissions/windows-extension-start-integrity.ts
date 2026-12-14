import { MxcExtensionReadinessRefusedError } from "./mxc-extension-errors.js";
import { mxcStagingParent, proveWindowsMxcRuntimeRoot, requireMxcContainerStartRoot } from "./mxc-runtime-root.js";
import { MxcRuntimeRootError } from "./mxc-runtime-floor.js";
import { assertHostWxcExecPin } from "./mxc-windows.js";
import { notifyWindowsExtensionIntegrityLoss } from "./windows-extension-integrity-loss.js";
import { getExtensionBackendPlan, getWindowsSandboxSubstrate, withdrawWindowsContainerRoutes } from "./sandbox-capability.js";

let bootLauncherIdentity: string | undefined;

/** Boot captures the installed launcher independently of whether the container API is available. */
export function publishWindowsExtensionBootLauncher(identity: string | undefined): void {
  bootLauncherIdentity = identity;
}

function publishIntegrityLoss(reason: "runtime-root-unproved" | "launcher-mismatch"): void {
  withdrawWindowsContainerRoutes(reason);
  notifyWindowsExtensionIntegrityLoss();
}

function refuseIntegrity(reason: "runtime-root-unproved" | "launcher-mismatch"): never {
  publishIntegrityLoss(reason);
  throw new MxcExtensionReadinessRefusedError();
}

/** Holder preparation can lose the root before a token exists to spend. */
export function requireExtensionRuntimeRoot(): string {
  try { return requireMxcContainerStartRoot(); }
  catch (error) {
    if (process.platform === "win32" && error instanceof MxcRuntimeRootError) refuseIntegrity("runtime-root-unproved");
    throw error;
  }
}

/** Distinguish loss of the proved root from an unavailable HOME or staging directory. */
export function publishRuntimeRootLossAfterPreparationFailure(error: unknown): boolean {
  if (process.platform !== "win32" || !(error instanceof MxcRuntimeRootError)) return false;
  try { proveWindowsMxcRuntimeRoot(false); }
  catch {
    publishIntegrityLoss("runtime-root-unproved");
    return true;
  }
  return false;
}

export function checkExtensionRuntimeRootAfterPreparationFailure(error: unknown): void {
  if (publishRuntimeRootLossAfterPreparationFailure(error)) throw new MxcExtensionReadinessRefusedError();
}

export function requireExtensionStagingParent(): string {
  try { return mxcStagingParent(process.platform); }
  catch (error) {
    checkExtensionRuntimeRootAfterPreparationFailure(error);
    throw error;
  }
}

type WindowsExtensionStartMode = "require-proof" | "extension-consent" | "ordinary-host";

/** Recheck boot proofs before offering consent and again at the synchronous creation boundary. */
export function assertWindowsExtensionStartIntegrity(mode: WindowsExtensionStartMode): void {
  if (process.platform !== "win32") return;
  if (getExtensionBackendPlan()?.readiness === "rejected") {
    // A holder refusal still binds extension admission. Ordinary host starts depend on the shared proofs.
    const mxc = getWindowsSandboxSubstrate()?.mxc;
    const sharedProofRejected = mxc?.state === "unavailable"
      && (mxc.reason === "runtime-root-unproved" || mxc.reason === "launcher-mismatch");
    if (mode !== "ordinary-host" || sharedProofRejected) throw new MxcExtensionReadinessRefusedError();
  }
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
