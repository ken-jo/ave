/** Choose Windows substrates from verified session readiness and report degradation. */
import type {
  SandboxCapability,
} from "../../permissions/sandbox-capability.js";
import {
  egressProtocolCoverageFor,
  type SandboxWindowsExtensionPlan,
  type SandboxWindowsSubstrateInfo,
} from "../../shared/sandbox-capability-info.js";

import { getMxcReleaseGateState, getWindowsNoRecordPolicy } from "../../permissions/windows-extension-release-gate.js";
import {
  planWindowsExtensionHolder,
  type AdmittedAncestorBackend,
  type WindowsExtensionMxcState,
} from "../../permissions/mxc-extension-readiness.js";

type WindowsSandboxStart = "proxy-only" | "none";

export interface WindowsSandboxPlanInputs {
  readonly shellRequested: boolean;
  readonly workerRequested: boolean;
  /** While the post-boot shell probe is checking, prepare the proxy but do not use container shells yet. */
  readonly mxc: SandboxWindowsSubstrateInfo["mxc"];
  /** Whether extension holders may select the container. A successful shell launcher probe cannot supply this, and
   * neither can a holder's start evidence, which exists only after a start: it follows the install's release-gate record.
   * `checking` while boot's container start check, which holders share, is pending. */
  readonly extensionMxc?: WindowsExtensionMxcState;
  /** Backend of an already-admitted holder/ancestor, if any; boot itself has none. */
  readonly admittedAncestorBackend?: AdmittedAncestorBackend;
  readonly windowsBuild: string | null;
}

export interface WindowsSandboxPlan {
  readonly start: WindowsSandboxStart;
  readonly substrate: SandboxWindowsSubstrateInfo;
}

/** Start the relay for either requested confinement scope. */
export function planWindowsSandbox(input: WindowsSandboxPlanInputs): WindowsSandboxPlan {
  const start = input.shellRequested || input.workerRequested ? "proxy-only" : "none";
  return { start, substrate: windowsSubstrateFor(input, start) };
}

/** Extension selection follows the install-wide record independently of shell readiness. */
function extensionMxcFor(input: WindowsSandboxPlanInputs): NonNullable<WindowsSandboxPlanInputs["extensionMxc"]> {
  if (input.extensionMxc !== undefined) return input.extensionMxc;
  const releaseGate = getMxcReleaseGateState();
  if (releaseGate === undefined) return { state: "unavailable", reason: "native-validation-required" };
  return releaseGate.state === "available" && input.mxc.state === "unavailable"
    ? { state: "unavailable", reason: input.mxc.reason }
    : releaseGate;
}

/** A failed probe on proxy-only boot keeps the proxy running; shells use the approved host route. */
export function windowsSubstrateFor(input: WindowsSandboxPlanInputs, started: WindowsSandboxStart): SandboxWindowsSubstrateInfo {
  const shells: SandboxWindowsSubstrateInfo["shells"] =
    started === "none" || !input.shellRequested ? "none"
      : input.mxc.state === "available" ? "mxc" : "approved-host";
  const extensionPlan = planWindowsExtensionHolder({
    requested: input.workerRequested,
    mxc: extensionMxcFor(input),
    ...(input.admittedAncestorBackend !== undefined ? { admittedAncestorBackend: input.admittedAncestorBackend } : {}),
  });
  const extensions = started === "none" ? "none" : extensionPlan.selectedBackend;
  return {
    mxc: input.mxc,
    windowsBuild: input.windowsBuild,
    shells,
    extensions,
    shellEgressIdentity: shells === "mxc" ? "kernel-channel" : "shared",
    extensionEgressIdentity: extensions === "mxc" ? "kernel-channel" : "shared",
    extensionPlan: started === "none" ? withoutWindowsExtensionBackend(extensionPlan) : extensionPlan,
  };
}

export function windowsSubstrateWithoutSandbox(substrate: SandboxWindowsSubstrateInfo): SandboxWindowsSubstrateInfo {
  const mxc = substrate.mxc.state === "unavailable"
    ? { state: substrate.mxc.state, reason: substrate.mxc.reason } : substrate.mxc;
  return { ...substrate, mxc, shells: "none", extensions: "none", shellEgressIdentity: "shared", extensionEgressIdentity: "shared",
    ...(substrate.extensionPlan ? { extensionPlan: withoutWindowsExtensionBackend(substrate.extensionPlan) } : {}),
  };
}

function withoutWindowsExtensionBackend(plan: SandboxWindowsExtensionPlan): SandboxWindowsExtensionPlan {
  if (plan.selectedBackend === "none") return plan;
  return {
    ...plan, selectedBackend: "none", readiness: "unavailable", reason: "runtime-unavailable",
    egressIdentity: "shared", egressProtocolCoverage: egressProtocolCoverageFor("none"),
  };
}

/** The proxy-only boot label, naming the shell route this substrate actually has. */
export function windowsProxyOnlyLabel(substrate: SandboxWindowsSubstrateInfo | null): string {
  if (substrate === null || substrate.shells === "none") return "proxy only";
  if (substrate.shells === "mxc") return "proxy only, shells in MXC";
  return substrate.mxc.state === "checking"
    ? "proxy only, shells in MXC once the start check passes" : "proxy only, shells on the approved host route";
}

/** Container confinement covers processes and applies endpoint-scoped proxy policy. */
export function mxcShellCapability(): SandboxCapability {
  return {
    kind: "os-sandbox",
    confidence: "verified",
    platform: "win32",
    reason:
      "Each command runs in its own container with per-command filesystem grants, a dedicated egress proxy, " +
      "and a process tree scoped to the invocation.",
    confines: { filesystem: true, process: true, network: true },
  };
}

/** Proxy-only mode confines no process outside shell containers; global capability dimensions must stay false. */
export function windowsProxyOnlyCapability(substrate?: SandboxWindowsSubstrateInfo): SandboxCapability {
  const shellReason = substrate === undefined
    ? "agent shell confinement depends on the container substrate"
    : substrate.shells === "mxc"
      ? "agent shell commands run in containers"
      : substrate.mxc.state === "checking"
        ? "container start check pending; agent shell commands require host approval"
        : "containers unavailable; agent shell commands require host approval";
  return {
    kind: "os-sandbox",
    confidence: "verified",
    platform: "win32",
    reason:
      `Proxy only — ${shellReason}; ` +
      "extension confinement is selected separately for each admitted holder",
    confines: { filesystem: false, process: false, network: false },
  };
}

/** The boot warning for requested extension confinement with no extension substrate, true to what happens next:
 * a checking or rejected plan refuses extension starts; a settled no-backend plan, including one whose readiness deadline
 * expired, runs each only after its own approval. */
export function windowsExtensionBootWarning(substrate: SandboxWindowsSubstrateInfo): string | undefined {
  if (substrate.extensions !== "none") return undefined;
  const plan = substrate.extensionPlan;
  if (plan?.readiness === "checking" || plan?.readiness === "rejected" || getWindowsNoRecordPolicy() === "refused") {
    return `boot: extension confinement is ON and no extension backend admitted this session (${plan?.readiness ?? "unavailable"}, ${plan?.reason ?? "runtime-unavailable"}) — ` +
      "plugin workers, plugin children, plugin hooks and MCP stdio servers are REFUSED until a backend is admitted; nothing runs unconfined.";
  }
  // The shell clause describes this substrate's shells, never a container route it does not have.
  const shells = substrate.shells !== "mxc" && !(substrate.shells === "approved-host" && substrate.mxc.state === "checking")
    ? ""
    : substrate.shells === "mxc"
      ? "; agent shells run in Microsoft Execution Containers"
      : "; agent shells run in Microsoft Execution Containers once the container start check passes";
  const reason = plan?.reason === "readiness-deadline"
    ? "the extension backend did not become ready in time (readiness-deadline)"
    : `no extension backend is available (${plan?.reason ?? "runtime-unavailable"})`;
  return `boot: extension confinement is ON but ${reason} — by default, ` +
    "plugin workers, plugin children, plugin hooks and MCP stdio servers each wait for a per-start approval and then run with NO OS isolation" +
    `; a start nobody can approve is refused${shells}.`;
}
