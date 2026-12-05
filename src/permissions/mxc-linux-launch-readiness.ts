import { assertManagedChildProcessAdmissionOpen } from "../main/managed-child-processes.js";
import { isContainerHolderRouteEnabled } from "../shared/container-platform.js";
import { assertForcedPosixExtensionStartAllowed, isOfflineHolderConfinementActive } from "./asrt-sandbox.js";
import { assertEgressRelayServiceStarted } from "./egress-relay/relay.js";
import { provenLinuxHolderRoute, type ProvenLinuxHolderRoute } from "./linux-holder-route.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";
import { assertMxcHolderLifetimeAdmissionOpen } from "./mxc-holder-lifetime.js";
import { assertLinuxCaptureFolder, assertLinuxHolderBwrapIdentity } from "./mxc-linux-holder-launch.js";
import {
  checkLinuxSocketNamespace, checkLinuxSocketNamespaceForMask, assertMxcPosixStagingParentReady, assertMxcRunStagingOwnerAvailable, requireMxcContainerStartRoot,
} from "./mxc-runtime-root.js";
import { detectMxcShellCapability } from "./sandbox-capability.js";

export interface MxcLinuxShellPrograms {
  readonly launcher: string;
  readonly helper: string;
  readonly env: Readonly<Record<string, string>>;
}

export type PinnedMxcLinuxShellPrograms = MxcLinuxShellPrograms & { validate(): void };
let provenLinuxShellPrograms: PinnedMxcLinuxShellPrograms | undefined;

export function setProvenLinuxShellPrograms(programs: PinnedMxcLinuxShellPrograms | undefined): void {
  provenLinuxShellPrograms = programs;
}

export function requireLinuxShellLaunchReadiness() {
  const capability = detectMxcShellCapability();
  const programs = provenLinuxShellPrograms;
  if (process.platform !== "linux" || capability?.platform !== "linux" || programs === undefined) {
    throw new MxcProcessContractError("Linux container shell route is unavailable");
  }
  assertManagedChildProcessAdmissionOpen("Linux container shell");
  const runtimeRoot = requireMxcContainerStartRoot();
  assertEgressRelayServiceStarted();
  programs.validate();
  checkLinuxSocketNamespaceForMask();
  return { capability, programs, runtimeRoot };
}

function assertLinuxHolderPrograms(route: ProvenLinuxHolderRoute): void {
  route.programs.validate();
  assertLinuxCaptureFolder(route.captureFolder, route.helperSha256);
  assertLinuxHolderBwrapIdentity(route.bwrap);
}

export function requireLinuxOnlineHolderLaunchReadiness() {
  assertForcedPosixExtensionStartAllowed();
  const route = provenLinuxHolderRoute();
  if (process.platform !== "linux" || !isContainerHolderRouteEnabled("linux") || route === undefined) {
    throw new MxcProcessContractError("Extension container backend is not ready");
  }
  const runtimeRoot = requireMxcContainerStartRoot();
  assertEgressRelayServiceStarted();
  assertLinuxHolderPrograms(route);
  assertMxcPosixStagingParentReady(runtimeRoot);
  checkLinuxSocketNamespace("allocate");
  assertManagedChildProcessAdmissionOpen("Linux extension holder");
  assertMxcHolderLifetimeAdmissionOpen();
  return { route, runtimeRoot };
}

export function requireLinuxOfflineHolderLaunchReadiness() {
  const route = provenLinuxHolderRoute();
  if (process.platform !== "linux" || route?.offlineProven !== true || !isOfflineHolderConfinementActive()) {
    throw new MxcProcessContractError("The Linux offline holder route is not proven");
  }
  const runtimeRoot = requireMxcContainerStartRoot();
  assertLinuxHolderPrograms(route);
  assertMxcPosixStagingParentReady(runtimeRoot);
  checkLinuxSocketNamespaceForMask();
  assertManagedChildProcessAdmissionOpen("Linux offline holder");
  assertMxcRunStagingOwnerAvailable();
  return { route, runtimeRoot };
}
