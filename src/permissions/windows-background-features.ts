import { isWindowsBackgroundConfinementRuntimeActive } from "./os-sandbox.js";
import type { SessionSearchIndexPolicy, SessionSearchIndexPolicySource } from "../memory/session-search-index.js";
import { isAveHomePrivacyVerifiedAtBoot } from "../shared/ave-home.js";
import { windowsExtensionPlan } from "../shared/sandbox-capability-info.js";
import { mxcSandboxHomesParent } from "./mxc-runtime-root.js";
import { getHostWxcExecIdentity, resolveHostWxcExecPath } from "./mxc-windows.js";
import { checkExtensionRuntimeRootAfterPreparationFailure } from "./windows-extension-start-integrity.js";
import {
  getSandboxHomesUnavailable,
  getExtensionBackendPlan,
  getWindowsHolderBackendPlan,
  getWindowsSandboxSubstrate,
  isSandboxGateUndecidedAtBoot,
  markSandboxHomesUnavailable,
} from "./sandbox-capability.js";
import {
  getWindowsContainerBackendLossEpoch,
  refreshWindowsBackendEvidence,
  WINDOWS_BACKEND_EVIDENCE,
  type WindowsBackend,
  type WindowsBackendEvidenceOwner,
  type WindowsBackendState,
} from "./windows-confinement-evidence.js";

/** A synchronous, fail-closed decision over one set of backend evidence and the current HOME proof. */
export interface WindowsBackgroundAdmission {
  readonly areSwitchesAvailable: () => boolean;
  readonly searchIndexPolicy: (preference: boolean | undefined) => SessionSearchIndexPolicy;
  readonly isBackendOperational: (backend: WindowsBackend) => boolean;
}

const BACKEND_OWNERS = Object.values(WINDOWS_BACKEND_EVIDENCE);
const INACTIVE_ADMISSION: WindowsBackgroundAdmission = {
  areSwitchesAvailable: () => false,
  searchIndexPolicy: () => "inactive",
  isBackendOperational: () => false,
};

function hasWindowsBackgroundHealth(): boolean {
  if (!isAveHomePrivacyVerifiedAtBoot() || getSandboxHomesUnavailable()) return false;
  try {
    mxcSandboxHomesParent();
    return true;
  } catch (error) {
    markSandboxHomesUnavailable();
    try { checkExtensionRuntimeRootAfterPreparationFailure(error); }
    catch { /* The integrity guard already withdrew the plan. */ }
    return false;
  }
}

function admissionOver(stateOf: (owner: WindowsBackendEvidenceOwner) => WindowsBackendState | undefined): Omit<WindowsBackgroundAdmission, "isBackendOperational"> {
  // Absence needs the boot record and the current evidence of every backend to agree.
  const hasDefinitiveBackendAbsence = (): boolean => {
    const substrate = getWindowsSandboxSubstrate();
    const plan = windowsExtensionPlan(getExtensionBackendPlan());
    return substrate !== null && plan?.selectedBackend === "none" && getWindowsHolderBackendPlan() === undefined && substrate.shells !== "mxc"
      && (plan.readiness === "off" || (plan.readiness === "unavailable" && plan.reason !== "readiness-deadline"))
      && BACKEND_OWNERS.every((owner) => owner.provider.isAbsentAtBoot(substrate) && stateOf(owner) === "absent");
  };
  return {
    areSwitchesAvailable: () => !isSandboxGateUndecidedAtBoot()
      && hasDefinitiveBackendAbsence() && hasWindowsBackgroundHealth(),
    searchIndexPolicy: (preference) => {
      if (isSandboxGateUndecidedAtBoot()) return "inactive";
      const substrate = getWindowsSandboxSubstrate();
      const confinementOperational = substrate !== null && isWindowsBackgroundConfinementRuntimeActive() && BACKEND_OWNERS
        .some((owner) => owner.provider.isRoutePublished(substrate) && stateOf(owner) === "operational");
      if (!confinementOperational && !hasDefinitiveBackendAbsence()) return "inactive";
      if (!hasWindowsBackgroundHealth()) return "inactive";
      return !confinementOperational && preference === false ? "paused" : "enabled-with-recovery";
    },
  };
}

/**
 * Probes every backend for the calling operation, off the event loop. The returned admission holds only while each
 * owner still carries the evidence this refresh produced, so the caller decides synchronously, with no await before the
 * action. A caller that asks about the switches alone gets its refusal without a probe once any backend is on record.
 */
export async function refreshWindowsBackgroundAdmission(scope: "all" | "switches" | "holder" | WindowsBackend = "all", bootQuery?: symbol): Promise<WindowsBackgroundAdmission> {
  if (process.platform !== "win32") return { ...INACTIVE_ADMISSION, searchIndexPolicy: () => "enabled" };
  if (isSandboxGateUndecidedAtBoot()) return INACTIVE_ADMISSION;
  if (scope === "holder") {
    const plan = getWindowsHolderBackendPlan();
    const epoch = getWindowsContainerBackendLossEpoch();
    return {
      ...INACTIVE_ADMISSION,
      // The holder separately verifies its own native start. Shell startup evidence cannot admit or withdraw it.
      isBackendOperational: (backend) => backend === "container" && plan?.selectedBackend === "mxc" && plan.readiness === "ready"
        && getWindowsHolderBackendPlan() === plan && epoch === getWindowsContainerBackendLossEpoch()
        && isWindowsBackgroundConfinementRuntimeActive()
        && hasWindowsBackgroundHealth(),
    };
  }
  if (scope !== "all" && scope !== "switches") {
    const owner = WINDOWS_BACKEND_EVIDENCE[scope];
    const receipt = await owner.refresh();
    return {
      ...INACTIVE_ADMISSION,
      isBackendOperational: (backend) => backend === scope && receipt?.state === "operational" && owner.isCurrent(receipt)
        && hasWindowsBackgroundHealth(),
    };
  }
  const substrate = getWindowsSandboxSubstrate();
  // Boot also asks each store to check its index. With no published route
  // or definitive absence that work cannot run. Refreshing here would only
  // supersede the native check a concurrent search is still waiting for.
  if (scope === "all" && substrate?.mxc.state === "checking"
    && !BACKEND_OWNERS.some(owner => owner.provider.isRoutePublished(substrate))) return INACTIVE_ADMISSION;
  if (scope === "switches" && !(substrate !== null && BACKEND_OWNERS.every((owner) => owner.provider.isAbsentAtBoot(substrate)))) {
    return INACTIVE_ADMISSION;
  }
  const refreshed = await refreshWindowsBackendEvidence(bootQuery);
  const currentState = (owner: WindowsBackendEvidenceOwner) => {
    const receipt = refreshed.get(owner);
    return receipt !== undefined && owner.isCurrent(receipt) ? receipt.state : undefined;
  };
  const receiptsAreCurrent = () => BACKEND_OWNERS.every(owner => currentState(owner) !== undefined);
  const admission = admissionOver((owner) => refreshed.get(owner)?.state);
  return {
    areSwitchesAvailable: () => receiptsAreCurrent() && admission.areSwitchesAvailable(),
    searchIndexPolicy: (preference) => receiptsAreCurrent() ? admission.searchIndexPolicy(preference) : "inactive",
    isBackendOperational: backend => currentState(WINDOWS_BACKEND_EVIDENCE[backend]) === "operational" && hasWindowsBackgroundHealth(),
  };
}

/** The session stores take a refreshed admission for each claimed batch of database work. */
export function sessionSearchIndexPolicySource(getPreference: () => boolean | undefined): Required<Pick<SessionSearchIndexPolicySource, "refreshSearchIndexPolicy" | "currentInteractiveSearchPolicy">> {
  return {
    refreshSearchIndexPolicy: async bootQuery => {
      const admission = await refreshWindowsBackgroundAdmission("all", bootQuery);
      return () => admission.searchIndexPolicy(getPreference());
    },
    currentInteractiveSearchPolicy: async () => {
      // Use the process owner's exact successful start. Absence, failure and
      // an in-flight check all require the ordinary admission path.
      const owner = WINDOWS_BACKEND_EVIDENCE.container;
      const receipt = owner.current();
      if (receipt?.state !== "operational") return;
      const preference = getPreference();
      const admission = admissionOver(candidate => candidate === owner ? receipt.state : undefined);
      try {
        await resolveHostWxcExecPath(getHostWxcExecIdentity());
      } catch {
        if (owner.isCurrent(receipt)) owner.invalidate();
        return () => "inactive";
      }
      return () => owner.isCurrent(receipt) && getPreference() === preference
        ? admission.searchIndexPolicy(preference) : "inactive";
    },
  };
}
