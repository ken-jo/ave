import { readDevelopmentEnvVar } from "../boot/dev-flags.js";
import { MxcCapabilityUnavailableError, MxcProcessContractError } from "./mxc-extension-errors.js";
import { classifyMxcReleaseGate, type MxcExtensionReleaseGateEvidence, type WindowsExtensionMxcState } from "./mxc-extension-readiness.js";

let releaseGateEvidence: MxcExtensionReleaseGateEvidence | undefined;
let bootstrapSha256: string | undefined;
let releaseGateRecordRefused = false;
let releaseGateGeneration = 0;
const releaseGateListeners = new Set<() => void>();

export function getMxcReleaseGateEvidence(): MxcExtensionReleaseGateEvidence | undefined {
  return releaseGateEvidence;
}

export function getMxcReleaseGateBootstrapSha256(): string | undefined { return bootstrapSha256; }

export function getMxcReleaseGateGeneration(): number { return releaseGateGeneration; }

export function onMxcReleaseGateChanged(listener: () => void): () => void {
  releaseGateListeners.add(listener);
  return () => { releaseGateListeners.delete(listener); };
}

/** Registers the install-wide record (contract fields 8-13) certified for this
 * packaged build. Each holder start checks the record and fails closed without
 * it. Returns the unregister function. */
export function registerMxcReleaseGateEvidence(evidence: MxcExtensionReleaseGateEvidence, helperSha256?: string): () => void {
  if (releaseGateEvidence !== undefined) throw new MxcProcessContractError("Release-gate evidence is already registered");
  const record = Object.freeze({ ...evidence });
  releaseGateEvidence = record;
  bootstrapSha256 = helperSha256;
  releaseGateGeneration += 1;
  for (const listener of releaseGateListeners) listener();
  return () => {
    if (releaseGateEvidence !== record) return;
    releaseGateEvidence = undefined;
    bootstrapSha256 = undefined;
    releaseGateGeneration += 1;
    for (const listener of releaseGateListeners) listener();
  };
}

export function getMxcReleaseGateState(): Exclude<WindowsExtensionMxcState, { state: "checking" }> | undefined {
  return releaseGateEvidence === undefined ? undefined : classifyMxcReleaseGate(releaseGateEvidence);
}

export function getMxcExtensionReleaseGateState(): ReturnType<typeof getMxcReleaseGateState> {
  return releaseGateRecordRefused ? { state: "unavailable", reason: "native-validation-required" } : getMxcReleaseGateState();
}

export function registerMxcReleaseGateRefusal(): () => void {
  releaseGateRecordRefused = true;
  return () => {
    if (!releaseGateRecordRefused) return;
    releaseGateRecordRefused = false;
  };
}

let windowsDeveloperOptIn: boolean | undefined;

/** Take the switch from the trusted host's boot environment. Release evidence is still checked on each decision. */
export function configureWindowsNoRecordPolicy(packaged: boolean, env: NodeJS.ProcessEnv = process.env): void {
  if (process.platform !== "win32") return;
  windowsDeveloperOptIn = readDevelopmentEnvVar("AVE_DEV_WINDOWS_UNCONFINED", env, packaged) === "1";
}

export function getWindowsNoRecordPolicy(): "ask" | "developer-unconfined" | "refused" | undefined {
  if (process.platform !== "win32" || windowsDeveloperOptIn === undefined) return undefined;
  const release = getMxcReleaseGateState();
  if (release !== undefined) return release.state === "available" ? undefined : "refused";
  return windowsDeveloperOptIn ? "developer-unconfined" : "ask";
}

export function hasMxcReleaseGateEvidence(): boolean {
  return getMxcReleaseGateState()?.state === "available";
}

export function assertMxcReleaseGateEvidence(): void {
  if (releaseGateEvidence === undefined) {
    throw new MxcCapabilityUnavailableError("No release-gate evidence is registered for this installation; native readiness has not been established");
  }
  const state = classifyMxcReleaseGate(releaseGateEvidence);
  if (state.state === "unavailable") throw new MxcCapabilityUnavailableError(`Release-gate evidence is incomplete: ${state.reason}`);
}
