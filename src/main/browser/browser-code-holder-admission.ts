import { getWindowsHolderBackendPlan } from "../../permissions/sandbox-capability.js";
import { isOfflineHolderConfinementActive, isWindowsBackgroundConfinementRuntimeActive } from "../../permissions/os-sandbox.js";
import { isAveHomePrivacyVerifiedAtBoot } from "../../shared/ave-home.js";

/** Why this host cannot admit the browser code offline holder right now. */
export type BrowserCodeHolderUnavailableReason =
  | "holder-plan-missing"
  | "holder-plan-not-ready"
  | "runtime-inactive"
  | "home-privacy-unverified"
  | "offline-holder-inactive"
  | "platform-unsupported";

/**
 * The reason the offline holder cannot be admitted, or undefined when it can. Without one, browser_execute still runs its
 * interpreter in a separate child process, without OS confinement, and says so in its result and transcript. A holder that
 * is admitted but then fails to launch is a failure, never this state.
 */
export function browserCodeHolderUnavailableReason(platform: NodeJS.Platform = process.platform): BrowserCodeHolderUnavailableReason | undefined {
  if (platform === "win32") {
    const plan = getWindowsHolderBackendPlan();
    if (!plan) return "holder-plan-missing";
    if (plan.selectedBackend !== "mxc" || plan.readiness !== "ready") return "holder-plan-not-ready";
    if (!isWindowsBackgroundConfinementRuntimeActive()) return "runtime-inactive";
    if (!isAveHomePrivacyVerifiedAtBoot()) return "home-privacy-unverified";
    return undefined;
  }
  if (platform === "darwin" || platform === "linux") return isOfflineHolderConfinementActive() ? undefined : "offline-holder-inactive";
  return "platform-unsupported";
}
