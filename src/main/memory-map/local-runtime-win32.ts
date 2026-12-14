import { getWindowsHolderBackendPlan } from "../../permissions/sandbox-capability.js";
import {
  refreshWindowsBackgroundAdmission,
  type WindowsBackgroundAdmission,
} from "../../permissions/windows-background-features.js";
import { getWindowsContainerBackendLossEpoch } from "../../permissions/windows-confinement-evidence.js";
import { isAveHomePrivacyVerifiedAtBoot } from "../../shared/ave-home.js";
import { DEFAULT_LOCAL_INFERENCE_WITHOUT_SANDBOX } from "../../shared/memory-embedding-config.js";
import { MemoryMapHostError } from "./errors.js";

export type LocalInferenceRoute = "mxc" | "unconfined";

function confinedLocalInferenceRoute(): Exclude<LocalInferenceRoute, "unconfined"> | undefined {
  if (getWindowsHolderBackendPlan() !== undefined && isAveHomePrivacyVerifiedAtBoot()) return "mxc";
  return undefined;
}

export function refreshLocalInferenceAdmission(scope?: "switches"): Promise<WindowsBackgroundAdmission> {
  if (scope === "switches") return refreshWindowsBackgroundAdmission("switches");
  const route = confinedLocalInferenceRoute();
  return refreshWindowsBackgroundAdmission(route === "mxc" ? "holder" : "switches");
}

/** Select the currently permitted route using the caller's exact admission. */
export function assertLocalEmbeddingRuntime(preference = DEFAULT_LOCAL_INFERENCE_WITHOUT_SANDBOX,
  admission: WindowsBackgroundAdmission): LocalInferenceRoute {
  const route = confinedLocalInferenceRoute();
  if (route !== undefined) {
    if (admission.isBackendOperational("container")) return route;
    throw new MemoryMapHostError("local-runtime-unavailable");
  }

  if (admission.areSwitchesAvailable()) {
    if (!preference) throw new MemoryMapHostError("local-inference-disabled");
    return "unconfined";
  }
  throw new MemoryMapHostError("local-runtime-unavailable");
}

export function bindLocalEmbeddingRuntime(readRoute: () => LocalInferenceRoute) {
  const route = readRoute();
  const readIdentity = (): readonly unknown[] => {
    if (route === "mxc") return [getWindowsHolderBackendPlan(), getWindowsContainerBackendLossEpoch()];
    return [];
  };
  const identity = readIdentity();
  const assertStillValid = () => {
    if (readRoute() !== route) throw new MemoryMapHostError("local-runtime-unavailable");
    const current = readIdentity();
    if (current.length !== identity.length || !identity.every((value, index) => Object.is(value, current[index]))) {
      throw new MemoryMapHostError("local-runtime-unavailable");
    }
  };
  return { route, assertStillValid };
}
