




// Share gate reason vocabulary with the renderer so diagnostics describe the same outcome.
export type {
  SandboxGateAction,
  SandboxGateReason,
} from "../../shared/sandbox-capability-info.js";

import type {
  SandboxGateAction,
  SandboxGateReason,
} from "../../shared/sandbox-capability-info.js";

export interface SandboxGateInputs {
  /** `features.osToolSandbox` OR `features.pluginWorkerConfinement`; a Settings toggle of either scope; the shell
   * scope is on by default on macOS/Linux and gated off on Windows, the worker scope off by default everywhere. */
  settingOn: boolean;
  /** `AVE_SANDBOX_ENABLED=1` OR `AVE_PLUGIN_WORKER_CONFINEMENT=1`; the deliberate, fail-closed env override of either scope. */
  explicitEnv: boolean;
  platform: NodeJS.Platform;
  /** Whether the sandbox CAN activate; `checkAsrtDependencies().errors.length === 0` (or, on the init-failure re-check, `false`). */
  depsOk: boolean;
}

export interface SandboxGateDecision {
  action: SandboxGateAction;
  reason: SandboxGateReason;
}

/** Gate decisions depend only on supplied inputs, with no environment reads or side effects. */
export function decideSandboxGate(input: SandboxGateInputs): SandboxGateDecision {
  const optIn = input.settingOn || input.explicitEnv;
  if (!optIn) {
    return { action: "skip", reason: "gate-off" };
  }
  if (input.depsOk) {
    return { action: "activate", reason: "deps-present" };
  }
  if (input.platform === "win32") {
    // Windows setup requires the UI; unavailable confinement must warn rather than abort even after explicit activation.
    return { action: "degrade", reason: "degrade-windows-not-installed" };
  }
  if (input.explicitEnv) {
    return { action: "abort", reason: "abort-explicit-cannot-activate" };
  }
  return { action: "degrade", reason: "degrade-default-cannot-activate" };
}

/** Host risk classification cannot contain direct filesystem, network, or detached mutations outside HostApi.
 * Warn whenever OS confinement is inactive, including failed settings activation. */
export function shouldWarnHostClassifyInterlock(input: {
  sandboxActive: boolean;
}): boolean {
  return !input.sandboxActive;
}

type ScopeProof = { readonly state: "available" | "ready" | "checking" } | {
  readonly state: "unavailable";
  readonly reason: string;
  readonly detail?: readonly string[];
};

interface PosixContainerGateInputs {
  readonly platform: "linux" | "darwin";
  readonly shellRequested: boolean;
  readonly workerRequested: boolean;
  readonly shellExplicit: boolean;
  readonly shellProof: ScopeProof | undefined;
  readonly holderProof: ScopeProof | undefined;
}

const POSIX_PREREQUISITE_FAILURES = new Set([
  "unsupported-arch", "binary-missing", "launcher-mismatch", "runtime-root-unproved",
  "tools-missing", "namespaces-unavailable", "capture-folder-untrusted", "integrity",
]);

export function decidePosixContainerGate(input: PosixContainerGateInputs): SandboxGateDecision & {
  readonly dependencyErrors: readonly string[];
  readonly causes: readonly import("../../shared/sandbox-capability-info.js").SandboxStartFailureCause[];
} {
  const shellProven = input.shellProof?.state === "available";
  const holderProven = input.holderProof?.state === "available" || input.holderProof?.state === "ready";
  // An unproven holder always requires existing per-start consent. Only the forced shell scope aborts boot.
  const explicitFailed = input.shellExplicit && !shellProven;
  if (!explicitFailed && ((input.shellRequested && shellProven) || (input.workerRequested && holderProven))) {
    return { action: "activate", reason: "deps-present", dependencyErrors: [], causes: [] };
  }
  const action = explicitFailed ? "abort" : "degrade";
  const causes = new Set<import("../../shared/sandbox-capability-info.js").SandboxStartFailureCause>();
  let canaryFailed = false;
  const scopes = [
    ...(input.shellRequested && !shellProven ? [{ scope: "shell", proof: input.shellProof }] : []),
    ...(input.workerRequested && !holderProven && !explicitFailed ? [{ scope: "holder", proof: input.holderProof }] : []),
  ];
  const platformName = input.platform === "linux" ? "Linux" : "macOS";
  const dependencyErrors = scopes.map(({ scope, proof }) => {
    const failure = proof?.state === "unavailable" ? proof : undefined;
    if (failure !== undefined && POSIX_PREREQUISITE_FAILURES.has(failure.reason)) {
      causes.add(failure.reason === "tools-missing" && failure.detail?.includes("bwrap")
        ? "missing-bwrap" : "dependency-check-failed");
    } else {
      canaryFailed = true;
      causes.add(input.platform === "linux" ? "linux-runtime-probe-failed" : "init-failed");
    }
    const detail = failure?.detail?.length ? `: ${failure.detail.join(", ")}` : "";
    return `${platformName} container ${scope} unavailable (${failure?.reason ?? "proof unavailable"})${detail}`;
  });
  if (causes.size === 0) throw new Error("POSIX boot gate requires a requested scope");
  const reason: SandboxGateReason = canaryFailed
    ? input.platform === "linux" ? `${action}-linux-runtime-probe-failed` : `${action}-macos-runtime-probe-failed`
    : action === "abort" ? "abort-explicit-cannot-activate" : "degrade-default-cannot-activate";
  return { action, reason, dependencyErrors, causes: [...causes] };
}
