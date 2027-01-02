import { planWindowsExtensionHolder } from "./mxc-extension-readiness.js";
// Reviewer relaxation requires live OS isolation; none forbids intent-only downgrades from MEDIUM/HIGH to LOW. Inactive gates publish verified none; audit stores the resulting verdict rather than the full capability (docs/architecture/permission-policy-design.md).

import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { getCachedBashInterpreter } from "../lib/shell-resolver.js";
import { acceptMeasuredContainerEgress, assertSandboxMacExtensionPlan, assertSandboxWindowsExtensionPlan, containerEgressProtocolCoverage, egressProtocolCoverageFor, posixContainerMeasuredEgress } from "../shared/sandbox-capability-info.js";
import { isContainerHolderRouteEnabled, isContainerShellRouteEnabled } from "../shared/container-platform.js";
import { getAveHomePrivacyFailure, isAveHomePrivacyApprovable, isAveHomePrivacyVerifiedAtBoot } from "../shared/ave-home.js";
import { windowsDenyUnenforceableAtBoot } from "./admitted-obligation.js";
import { provenLinuxHolderRoute } from "./linux-holder-route.js";
import { t } from "../i18n/index.js";
import type { ToolCategory, ToolSource } from "../tools/types.js";
import type {
  ContainerRawIpEvidenceKind,
  EgressProtocolCoverage,
  SandboxMacExtensionReason,
  SandboxBootOutcome,
  SandboxConfinement,
  SandboxContainerShellInfo,
  SandboxContainerShellSupport,
  SandboxWindowsSubstrateInfo,
  SandboxExtensionPlan,
  SandboxMacExtensionPlan,
  SandboxContainerHolderSupport,
  SandboxWindowsExtensionPlan,
} from "../shared/sandbox-capability-info.js";
import {
  buildHostShellExecutionPlan,
  getHostShellExecutionPlanAuditProjection,
  type HostShellExecutionPlan,
  type HostShellExecutionRequest,
  type HostShellExecutionPlanAuditProjection,
} from "./host-shell-execution-plan.js";
import type { ConversationShellRouteSelection } from "./conversation-shell-route-store.js";
import { claimHostShellExecutionPlanIssuer, issuedHostShellExecutionPlanGeneration } from "./host-shell-execution-plan-issuance.js";

// Keep the main-process sandbox module out of the renderer bundle. The wrapped registry and capability snapshot supply the renderer signal.

export type SandboxKind =
  | "none"
  // OS isolation provided by the OS sandbox. Backend is bwrap on Linux, Seatbelt on macOS (both full-confine), and the egress relay plus MXC on Windows. All report as a single `os-sandbox` kind; the per-substrate `confines` field distinguishes full vs partial, which is what sandboxRelaxesCategory reads.
  | "os-sandbox"
  // The invocation executes inside a host-issued disposable Linux guest (the workload broker only — the operator-attested container is same-process and never earns this kind; see DisposableSubstrate), not in this process. The guest owns its filesystem and process tree; the controller host, its profile and its environment are unreachable from it. Network is the guest's own policy and is NOT claimed as confined.
  | "disposable-container"
  // OS-level isolation present but evidence quality is PARTIAL.
  | "partial"
  // Filesystem-only isolation (landlock-only — future-proofing for Linux landlock runner).
  | "fs-only";

// Confidence in the detection result. - "verified" — actively checked (binary present + invocable, OS API reports the process is sandboxed, etc.). - "assumed" — inferred from platform without active probe (used when a probe is expensive or not yet implemented). - "policy-best-effort" — binary confirmed present + executable, but the sandbox profile is a best-effort policy with known bypass paths; enforcement is weaker than "verified". Reserved for a future PARTIAL backend; no current platform reports this (macOS + Linux are verified the sandbox runtime). Distinguishes a best-effort policy from "assumed".
export type SandboxConfidence = "verified" | "assumed" | "policy-best-effort";

export interface SandboxCapability {
  kind: SandboxKind;
  confidence: SandboxConfidence;
  // NodeJS.Platform value at detection time. Useful for audit replay.
  platform: NodeJS.Platform;
  // Short human-readable explanation, surfaced to UI + reviewer prompt.
  reason: string;
  // What this capability ACTUALLY confines (filesystem / process / network), for the substrate it describes. Machine-checkable so network honesty is auditable and future per-substrate enforcement can assert against it. Optional so existing callers/fixtures that only assert kind/confidence remain valid; the honest producers (setActiveSandboxCapability publish site + the substrate-aware resolver) populate it. Absence means "not declared" — callers MUST NOT read absence as "all confined".
  confines?: SandboxConfinement;
}

// Only executor-selected broker guests qualify as disposable substrates; never trust tool/wire metadata. Same-process operator containers share controller state, env and process namespace, so they retain host-shell grading.
export interface DisposableSubstrate {
  readonly authority: "workload-broker";
  // Workload identity the brokered route bound to.
  readonly id: string;
}

// Honest capability of a disposable guest. Filesystem and process effects stay inside the guest, so the reviewer may grade them as guest-scoped; network is the guest's own egress and stays unconfined here.
export function disposableContainerCapability(
  substrate: DisposableSubstrate,
): SandboxCapability {
  return {
    kind: "disposable-container",
    confidence: "verified",
    platform: "linux",
    reason: `disposable guest via workload broker (${substrate.id.slice(0, 12)}) — host filesystem, processes and controller environment are unreachable`,
    confines: { filesystem: true, process: true, network: false },
  };
}

// Verified guest whose filesystem and process tree are both disposable.
export function isDisposableSubstrateCapability(
  cap: SandboxCapability | undefined,
): boolean {
  return (
    cap !== undefined &&
    cap.kind === "disposable-container" &&
    cap.confidence === "verified" &&
    cap.confines?.filesystem === true &&
    cap.confines.process === true
  );
}

// Active capability cache. Set by setActiveSandboxCapability when the OS sandbox path is initialized at boot. Defaults to `undefined` (the SOT then reports `kind: "none"`).
let _activeCapability: SandboxCapability | undefined;
let _sandboxGeneration = 0;
let windowsConfinementIntentEpoch = 0;
let _shellSandboxRequestedAtBoot = false;
let _pluginWorkerConfinementRequestedAtBoot = false;
let _pluginWorkerConfinementForcedAtBoot = false;
let _bootOutcome: SandboxBootOutcome | null = null;
let _sandboxGatePendingAtBoot = false;
let windowsHolderChecking = false;
let _windowsHolderPlan: SandboxWindowsExtensionPlan | undefined;
let _windowsSubstrate: SandboxWindowsSubstrateInfo | null = null;
let _mxcShellCapability: SandboxCapability | undefined;
export interface WindowsMxcShellEgressMeasurement {
  readonly coverage: EgressProtocolCoverage;
  // The shared evidence vocabulary; the Windows probe never measures by arrival.
  readonly evidenceKind: Exclude<ContainerRawIpEvidenceKind, "arrival">;
}

let _windowsMxcShellEgressMeasurement: WindowsMxcShellEgressMeasurement | undefined;
let _statusChangeListener: (() => void) | undefined;
const sandboxStatusObservers = new Set<() => void>();

// The one observer of status-snapshot changes: the desktop IPC layer, which turns each change into a renderer hint so a
// surface that read the snapshot before a late change (the Windows MXC start probe settling after boot) re-reads it.
// A later registration replaces the earlier one; `undefined` clears it. @internal — only the IPC registration and tests should call this.
export function setSandboxStatusChangeListener(listener: (() => void) | undefined): void {
  _statusChangeListener = listener;
}

export function onSandboxStatusChanged(listener: () => void): () => void {
  sandboxStatusObservers.add(listener);
  return () => sandboxStatusObservers.delete(listener);
}

function notifySandboxStatusChanged(): void {
  getShellContainmentEpoch();
  for (const listener of sandboxStatusObservers) listener();
  _statusChangeListener?.();
}

// Monotonic identity for capability and wrapped-worker membership changes.
export function getSandboxGeneration(): string {
  return String(_sandboxGeneration);
}

let _shellContained: boolean | undefined;
let _shellContainmentEpoch = 0;

// Changes only when default shells gain or lose containment, so an answer given while they had none ends with that episode.
export function getShellContainmentEpoch(): number {
  const contained = detectMxcShellCapability() !== undefined || isActiveSandboxShellContained();
  if (_shellContained !== undefined && contained !== _shellContained) _shellContainmentEpoch += 1;
  _shellContained = contained;
  return _shellContainmentEpoch;
}

// The Windows container start check still decides the shell route (tree U3: pending, not unavailable).
export function isWindowsShellRoutePending(): boolean {
  return _shellSandboxRequestedAtBoot && _windowsSubstrate?.shells === "approved-host" && _windowsSubstrate.mxc.state === "checking";
}

// Resolves true once the check settles, false past the bound or on abort. Callers read their plan only after it resolves.
export function waitForShellRouteSettled(signal?: AbortSignal, timeoutMs = TOOL_TIMEOUT_POLICY.windowsShellRouteSettleWaitMs): Promise<boolean> {
  if (!isWindowsShellRoutePending()) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (settled: boolean): void => {
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener("abort", aborted);
      resolve(settled);
    };
    const aborted = (): void => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    const unsubscribe = onSandboxStatusChanged(() => { if (!isWindowsShellRoutePending()) finish(true); });
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

/** What a shell plan was judged for, by value. The containment epoch alone misses a changed request and another container of the same strength. */
function shellRouteIdentity(): string {
  return JSON.stringify([getShellContainmentEpoch(), _shellSandboxRequestedAtBoot, isWindowsShellRoutePending(), _windowsSubstrate?.shells,
    detectMxcShellCapability() ?? detectShellSandboxCapability()]);
}

const recordIssuedHostShellExecutionPlan = claimHostShellExecutionPlanIssuer(shellRouteIdentity);

// Issue a fixture plan for the live shell route, or a given one. @internal — tests only.
export function __issueHostShellExecutionPlanForTest(plan: HostShellExecutionPlan, shellRoute = shellRouteIdentity()): HostShellExecutionPlan {
  recordIssuedHostShellExecutionPlan(plan, getSandboxGeneration(), shellRoute);
  return plan;
}

// Store the active sandbox capability after the OS sandbox is initialized at boot. Subsequent calls to detectSandboxCapability return this value. @internal — only the boot-time the sandbox runtime init path and tests should call this.
export function setActiveSandboxCapability(cap: SandboxCapability): void {
  _activeCapability = cap;
  _sandboxGeneration += 1;
  notifySandboxStatusChanged();
}
// Publish the boot-time SHELL sandbox intent (`features.osToolSandbox` / `AVE_SANDBOX_ENABLED=1`). This is deliberately independent from the live active capability: requested-on-but-degraded and explicit-off both have kind="none", yet the host-shell plan must distinguish them without re-reading mutable renderer settings. It is also what scopes the published sandbox capability to shells: with it off, the sandbox runtime may still be active for plugin workers, and detectShellSandboxCapability reports `none`. @internal — only the boot-time sandbox init path and tests should call this.
export function setShellSandboxRequestedAtBoot(requested: boolean): void {
  const changed = _shellSandboxRequestedAtBoot !== requested;
  if (changed) {
    _sandboxGeneration += 1;
    windowsConfinementIntentEpoch += 1;
  }
  _shellSandboxRequestedAtBoot = requested;
  if (changed) notifySandboxStatusChanged();
}

// True only when the shell sandbox was requested for this process at boot.
export function isShellSandboxRequestedAtBoot(): boolean {
  return _shellSandboxRequestedAtBoot;
}

/** A request can withdraw and restore a route without replacing its boot record. */
export function getWindowsConfinementIntentEpoch(): number {
  return windowsConfinementIntentEpoch;
}

// Publish the boot-time PLUGIN-WORKER confinement intent (`features.pluginWorkerConfinement` / `AVE_PLUGIN_WORKER_CONFINEMENT=1`). Sealed once per process like the shell intent, so a worker spawn never re-reads the mutable setting; `assertExtensionStartAllowed` in os-sandbox.ts reads it. @internal — only the boot-time sandbox init path and tests should call this.
export function setPluginWorkerConfinementRequestedAtBoot(requested: boolean, forced = false): void {
  const changed = _pluginWorkerConfinementRequestedAtBoot !== requested;
  if (changed) {
    _sandboxGeneration += 1;
    windowsConfinementIntentEpoch += 1;
  }
  _pluginWorkerConfinementRequestedAtBoot = requested;
  _pluginWorkerConfinementForcedAtBoot = forced;
  if (changed) notifySandboxStatusChanged();
}

// True only when plugin-worker confinement was requested for this process at boot.
export function isPluginWorkerConfinementRequestedAtBoot(): boolean {
  return _pluginWorkerConfinementRequestedAtBoot;
}

export function isExtensionConfinementForcedAtBoot(): boolean {
  return _pluginWorkerConfinementForcedAtBoot;
}

export function isPosixExtensionConfinementForcedAtBoot(): boolean {
  return (process.platform === "darwin" || process.platform === "linux") && _pluginWorkerConfinementForcedAtBoot;
}

// Record what the boot gate decided. Written once per boot, at the same points that emit the gate's audit event, so the two cannot describe different outcomes. @internal — only the boot-time sandbox init path and tests should call this.
export function setSandboxBootOutcome(outcome: SandboxBootOutcome): void {
  _bootOutcome = Object.freeze({
    ...outcome,
    dependencyErrors: Object.freeze([...outcome.dependencyErrors]),
    causes: Object.freeze([...outcome.causes]),
  });
  notifySandboxStatusChanged();
}

// What the boot gate decided, or `null` if it never ran. `null` is NOT "off": a caller that renders absence as a disabled sandbox would be asserting something this process never established.
export function getSandboxBootOutcome(): SandboxBootOutcome | null {
  return _bootOutcome;
}

// Mark that this process is booting and its sandbox gate has not run yet. Called once at the start of bootstrap.
export function markSandboxGatePendingAtBoot(): void {
  _sandboxGatePendingAtBoot = true;
}

// True while a boot is in progress and its gate has not recorded an outcome. Until then the boot-frozen confinement
// request and the active runtime both read as off, so a confinement-deciding spawn must refuse instead of running unconfined.
// The pending flag exists only for callers that never run bootstrap() (unit tests); production sets it first, so the guard reduces to "outcome is null".
export function isSandboxGateUndecidedAtBoot(): boolean {
  return _sandboxGatePendingAtBoot && _bootOutcome === null;
}

// @internal — test teardown only.
export function __resetSandboxBootOutcomeForTest(): void {
  _bootOutcome = null;
  _sandboxGatePendingAtBoot = false;
}

// Record which substrate carries Windows shells and extensions this boot (`sandbox-init.ts`), and — when MXC carries the agent shells — the capability their host-shell plans get. That capability is published here and NOT through setActiveSandboxCapability: it describes one launch path (Bash/PowerShell tool commands in an MXC container), not the process-wide runtime, so the workspace terminal and the plugin surfaces, which read the process-wide capability, never inherit it. @internal — only the boot-time sandbox init path and tests should call this.
export function setWindowsSandboxSubstrate(
  info: SandboxWindowsSubstrateInfo,
  mxcShellCapability?: SandboxCapability,
  measurement?: WindowsMxcShellEgressMeasurement,
  /** Boot's bounded extension check is pending and settles the plan before boot completes. */
  extensionCheckPending?: true,
  holderReady = info.extensionPlan?.selectedBackend === "mxc",
): void {
  if (info.shells === "mxc" && mxcShellCapability === undefined) {
    throw new Error("setWindowsSandboxSubstrate: shells run in MXC but no MXC shell capability was given");
  }
  if (info.shells !== "mxc" && mxcShellCapability !== undefined) {
    throw new Error("setWindowsSandboxSubstrate: an MXC shell capability needs shells: \"mxc\"");
  }
  const measured = acceptMeasuredContainerEgress(process.platform, "process-container", measurement?.coverage);
  if (measurement !== undefined && (info.shells !== "mxc" || info.mxc.state !== "available" || measured === undefined)) {
    throw new Error("setWindowsSandboxSubstrate: measured egress requires available MXC shells");
  }
  if (info.extensionPlan !== undefined) assertSandboxWindowsExtensionPlan(info.extensionPlan);
  if (!["mxc", "approved-host", "none"].includes(info.shells) || !["mxc", "none"].includes(info.extensions)
      || info.shellEgressIdentity !== (info.shells === "mxc" ? "kernel-channel" : "shared")) {
    throw new Error("setWindowsSandboxSubstrate: invalid substrate or shell egress identity");
  }
  if (info.extensions === "mxc" && (info.extensionPlan?.selectedBackend !== "mxc" || info.extensionPlan.readiness !== "ready")) {
    throw new Error("setWindowsSandboxSubstrate: MXC extensions require dedicated ready request evidence");
  }
  if (info.extensionPlan !== undefined && info.extensionPlan.selectedBackend !== info.extensions) {
    throw new Error("setWindowsSandboxSubstrate: extension plan contradicts the selected substrate");
  }
  if (info.extensionEgressIdentity !== (info.extensions === "mxc" ? "kernel-channel" : "shared")) {
    throw new Error("setWindowsSandboxSubstrate: extension egress identity contradicts the selected substrate");
  }
  // Only boot's bounded extension check settles a published checking plan; any other would refuse every start forever.
  // Per-holder readiness resolves `checking` itself and never publishes it.
  if (info.extensionPlan?.readiness === "checking" && extensionCheckPending !== true) {
    throw new Error("setWindowsSandboxSubstrate: an extension plan in checking has no settle path and cannot be published");
  }
  // Admissions and live MXC parents are bound to the plan object. Republishing the substrate for an unrelated
  // change (the shell probe settling) keeps an identical plan's identity; only changed content invalidates them.
  const previousPlan = _windowsSubstrate?.extensionPlan;
  const plan = info.extensionPlan === undefined ? undefined : {
    ...info.extensionPlan,
    egressProtocolCoverage: egressProtocolCoverageFor(info.extensionPlan.selectedBackend),
  };
  const extensionPlan = plan === undefined ? undefined
    : previousPlan !== undefined && sameExtensionPlan(previousPlan, plan) ? previousPlan
      : Object.freeze(plan);
  windowsHolderChecking = extensionCheckPending === true;
  const previousHolderPlan = _windowsHolderPlan;
  _windowsHolderPlan = holderReady
    ? _windowsHolderPlan ?? Object.freeze(planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } }))
    : undefined;
  const previous = _windowsSubstrate;
  const { shellEgressProtocolCoverage, ...substrate } = info;
  const coverage = measured ?? (process.platform === "win32" && info.shells === "mxc" && info.mxc.state === "available"
    && shellEgressProtocolCoverage?.dns === "host-resolver" && shellEgressProtocolCoverage.rawIp === "unknown"
    ? egressProtocolCoverageFor("mxc") : undefined);
  const coverageOnly = coverage !== previous?.shellEgressProtocolCoverage && previous?.shells === "mxc"
    && info.shells === "mxc" && info.mxc.state === "available" && previous.mxc.state === "available"
    && previous.extensions === info.extensions && previousPlan === extensionPlan && previousHolderPlan === _windowsHolderPlan
    && previous.windowsBuild === info.windowsBuild
    && _mxcShellCapability !== undefined && mxcShellCapability !== undefined
    && sameShellCapability(_mxcShellCapability, mxcShellCapability);
  // The frozen MXC record identifies a route for pending reads and failure
  // observers. Late coverage must not invalidate either of them.
  _windowsSubstrate = Object.freeze({ ...substrate, mxc: coverageOnly ? previous.mxc : Object.freeze({ ...info.mxc }),
    ...(coverage === undefined ? {} : { shellEgressProtocolCoverage: coverage }),
    ...(extensionPlan ? { extensionPlan } : {}),
  });
  _windowsMxcShellEgressMeasurement = measurement && measured !== undefined
    ? Object.freeze({ coverage: measured, evidenceKind: measurement.evidenceKind }) : undefined;
  if (!coverageOnly) {
    _mxcShellCapability = mxcShellCapability === undefined ? undefined : Object.freeze({ ...mxcShellCapability });
    _sandboxGeneration += 1;
  }
  notifySandboxStatusChanged();
}

function sameShellCapability(left: SandboxCapability, right: SandboxCapability): boolean {
  return left.kind === right.kind && left.confidence === right.confidence && left.platform === right.platform
    && left.reason === right.reason && left.confines?.filesystem === right.confines?.filesystem
    && left.confines?.process === right.confines?.process && left.confines?.network === right.confines?.network;
}

// The nested protocol coverage value is interned for the selected backend before comparison.
function sameExtensionPlan(left: SandboxWindowsExtensionPlan, right: SandboxWindowsExtensionPlan): boolean {
  const keys = Object.keys(left) as (keyof SandboxWindowsExtensionPlan)[];
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

// What boot recorded for Windows, or null (off Windows, or before the gate ran).
export function getWindowsSandboxSubstrate(): SandboxWindowsSubstrateInfo | null {
  return _windowsSubstrate;
}

export function getWindowsHolderBackendPlan(): SandboxWindowsExtensionPlan | undefined {
  return _windowsHolderPlan;
}

/** A confirmed shared loss withdraws both container routes until the host is proved again. */
export function withdrawWindowsContainerRoutes(reason: "probe-failed" | "runtime-root-unproved" | "launcher-mismatch" = "probe-failed"): void {
  const current = _windowsSubstrate;
  const integrityRefusal = reason !== "probe-failed";
  const alreadyRejected = current?.mxc.state === "unavailable" && current.mxc.reason === reason
    && (current.extensionPlan === undefined || current.extensionPlan.readiness === "rejected");
  if (!current || (_windowsHolderPlan === undefined && current.shells !== "mxc"
      && (!integrityRefusal || alreadyRejected))) return;
  const { extensionPlan, ...substrate } = current;
  const unavailable = { state: "unavailable", reason: integrityRefusal ? "request-rejected" : "runtime-unavailable" } as const;
  setWindowsSandboxSubstrate({
    ...substrate,
    mxc: { state: "unavailable", reason },
    shells: current.shells === "none" ? "none" : "approved-host",
    extensions: "none",
    shellEgressIdentity: "shared",
    extensionEgressIdentity: "shared",
    ...(extensionPlan === undefined ? {} : {
      extensionPlan: planWindowsExtensionHolder({ requested: extensionPlan.requestedBackend === "mxc", mxc: unavailable }),
    }),
  }, undefined, undefined, undefined, false);
}

export function getWindowsMxcShellEgressMeasurement(): WindowsMxcShellEgressMeasurement | undefined {
  return _windowsMxcShellEgressMeasurement;
}

/** Selected extension plan of this platform, derived from current boot proof. Per-process markers remain
 * mandatory. Windows boot publishes its plan with the substrate; macOS boot publishes its own. Each boot publishes one. */
export function getExtensionBackendPlan(): SandboxExtensionPlan | undefined {
  return _windowsSubstrate?.extensionPlan ?? _macExtensionPlan;
}

let _macExtensionPlan: SandboxMacExtensionPlan | undefined;

/** Publish the macOS extension plan (`sandbox-init.ts`). Admissions and live holders are bound to the plan object, so an
 * identical plan keeps its identity; changed content starts a new generation. @internal — boot and tests only. */
export function setMacExtensionPlan(plan: SandboxMacExtensionPlan): void {
  assertSandboxMacExtensionPlan(plan);
  const previous = _macExtensionPlan;
  if (previous !== undefined && (Object.keys(plan) as (keyof SandboxMacExtensionPlan)[]).every((key) => previous[key] === plan[key])) return;
  _macExtensionPlan = Object.freeze({ ...plan });
  _sandboxGeneration += 1;
  notifySandboxStatusChanged();
}

// @internal — test teardown only.
export function __resetMacExtensionPlanForTest(): void {
  if (_macExtensionPlan !== undefined) _sandboxGeneration += 1;
  _macExtensionPlan = undefined;
  _macHolderCapability = undefined;
}

/** Whether this app run proved the macOS holder route (the boot check, boot sweep and watcher), whatever the extension
 * setting: a user hook follows the shell setting and runs as a holder when this is ready. */
export type MacHolderCapability = { readonly state: "checking" } | { readonly state: "ready" }
  | { readonly state: "unavailable"; readonly reason: SandboxMacExtensionReason };
let _macHolderCapability: MacHolderCapability | undefined;

/** @internal — boot (`sandbox-init.ts`) and tests only. A change starts a new generation, as a plan change does. */
export function setMacHolderCapability(capability: MacHolderCapability): void {
  if (_macHolderCapability?.state === capability.state
    && (capability.state !== "unavailable" || (_macHolderCapability as { reason?: string }).reason === capability.reason)) return;
  _macHolderCapability = Object.freeze({ ...capability });
  _sandboxGeneration += 1;
  notifySandboxStatusChanged();
}

export function getMacHolderCapability(): MacHolderCapability | undefined {
  return _macHolderCapability;
}

/** The Linux holder canary's result this app run (design 6.3). */
let _linuxHolderSupport: SandboxContainerHolderSupport | undefined;

/** @internal — boot (`sandbox-init.ts`) and tests only. A change starts a new generation, as a plan change does. */
export function setLinuxHolderSupport(support: SandboxContainerHolderSupport | undefined): void {
  _linuxHolderSupport = support === undefined ? undefined : Object.freeze({ ...support });
  _sandboxGeneration += 1;
  notifySandboxStatusChanged();
}

export function getLinuxHolderSupport(): SandboxContainerHolderSupport | undefined {
  return _linuxHolderSupport;
}

/** What Settings shows for Linux extensions and hooks: only once their route is on. */
export function getContainerHolderInfo(): SandboxContainerHolderSupport | undefined {
  return process.platform === "linux" && isContainerHolderRouteEnabled("linux") ? _linuxHolderSupport : undefined;
}

/** Shared holder proof is independent of the extension policy switch. */
export function getMcpHolderReadiness(): "checking" | "ready" | "absent" {
  if (process.platform === "win32") {
    if (_windowsHolderPlan) return "ready";
    return windowsHolderChecking ? "checking" : "absent";
  }
  const platform = process.platform;
  if ((platform !== "darwin" && platform !== "linux") || !isContainerHolderRouteEnabled(platform)) return "absent";
  if ((platform === "darwin" ? _macHolderCapability : _linuxHolderSupport)?.state === "checking") return "checking";
  return _activeCapability?.platform === platform && isPosixRelayCapability(_activeCapability) && posixHolderRouteProven(platform)
    ? "ready" : "absent";
}

export function getExtensionHolderReadiness(): SandboxMacExtensionPlan["readiness"] | undefined {
  const platform = process.platform;
  if ((platform !== "darwin" && platform !== "linux") || !isContainerHolderRouteEnabled(platform)) return undefined;
  if (!isPluginWorkerConfinementRequestedAtBoot()) return "off";
  const readiness = getMcpHolderReadiness();
  return readiness === "absent" ? "unavailable" : readiness;
}

const containerShellSubstrates: Partial<Record<"darwin" | "linux", SandboxContainerShellSupport>> = {};
const MAC_CONTAINER_SHELL_CAPABILITY: SandboxCapability = Object.freeze({
  kind: "os-sandbox", platform: "darwin", confidence: "verified", reason: "macOS container shell verified",
  confines: Object.freeze({ filesystem: true, process: true, network: true }),
});

const LINUX_CONTAINER_SHELL_CAPABILITY: SandboxCapability = Object.freeze({
  kind: "os-sandbox", platform: "linux", confidence: "verified", reason: "Linux container shell verified",
  confines: Object.freeze({ filesystem: true, process: true, network: true }),
});

const MAC_CONTAINER_HOLDER_CAPABILITY: SandboxCapability = Object.freeze({
  kind: "os-sandbox", platform: "darwin", confidence: "verified", reason: "macOS extension container verified",
  confines: Object.freeze({ filesystem: true, process: true, network: true }),
});
const LINUX_CONTAINER_HOLDER_CAPABILITY: SandboxCapability = Object.freeze({
  kind: "os-sandbox", platform: "linux", confidence: "verified", reason: "Linux extension container verified",
  confines: Object.freeze({ filesystem: true, process: true, network: true }),
});

function posixHolderRouteProven(platform: "darwin" | "linux"): boolean {
  return platform === "darwin" ? _macHolderCapability?.state === "ready"
    : _linuxHolderSupport?.state === "available" && provenLinuxHolderRoute() !== undefined;
}

export function clearPosixRelayCapability(): void {
  if (_activeCapability === undefined || !isPosixRelayCapability(_activeCapability)) return;
  _activeCapability = undefined;
  _sandboxGeneration += 1;
  notifySandboxStatusChanged();
}

export function setContainerShellSubstrate(platform: "darwin" | "linux", support: SandboxContainerShellSupport): void {
  containerShellSubstrates[platform] = Object.freeze({ ...support });
  _sandboxGeneration += 1;
  notifySandboxStatusChanged();
}

export function getContainerShellSubstrate(platform: "darwin" | "linux"): SandboxContainerShellSupport | undefined {
  return containerShellSubstrates[platform];
}

// The capability of a Bash/PowerShell tool command launched in an MXC container, or undefined when that route is not live: MXC carries the shells this boot, the shell sandbox was requested, and the process-wide sandbox runtime (whose proxy the containers reach) is still published.
export function posixContainerOnlyCapability(platform: "darwin" | "linux"): SandboxCapability {
  return {
    kind: "os-sandbox", platform, confidence: "verified",
    reason: "Containers confine individual launches. The host relay has no process-wide confinement.",
    confines: { filesystem: false, process: false, network: false },
  };
}

function isPosixRelayCapability(capability: SandboxCapability): boolean {
  return (capability.platform === "darwin" || capability.platform === "linux")
    && capability.kind === "os-sandbox" && capability.confines?.filesystem === false
    && !capability.confines.process && !capability.confines.network;
}

export function detectMxcShellCapability(): SandboxCapability | undefined {
  if (!_shellSandboxRequestedAtBoot || _activeCapability?.kind !== "os-sandbox") return undefined;
  const platform = process.platform;
  if ((platform === "darwin" || platform === "linux") && isContainerShellRouteEnabled(platform)) {
    if (getContainerShellSubstrate(platform)?.state !== "available") return undefined;
    return platform === "darwin" ? MAC_CONTAINER_SHELL_CAPABILITY : LINUX_CONTAINER_SHELL_CAPABILITY;
  }
  return _mxcShellCapability;
}

// @internal — test teardown only.
export function __resetContainerShellSubstrateForTest(): void {
  if (containerShellSubstrates.darwin !== undefined || containerShellSubstrates.linux !== undefined) _sandboxGeneration += 1;
  delete containerShellSubstrates.darwin;
  delete containerShellSubstrates.linux;
}

export function getContainerShellInfo(): SandboxContainerShellInfo | undefined {
  const platform = process.platform;
  if ((platform !== "darwin" && platform !== "linux") || !isShellSandboxRequestedAtBoot()) return undefined;
  const recorded = getContainerShellSubstrate(platform);
  if (recorded === undefined) return undefined;
  const support = recorded.state === "available" && detectMxcShellCapability() === undefined
    ? { state: "unavailable", reason: "shell-start-failed" } as const : recorded;
  // raw IP only from an available container's own measurement; an unavailable container has no coverage.
  const backend = platform === "darwin" ? "seatbelt" : "bubblewrap";
  const egressProtocolCoverage = support.state === "available"
    ? acceptMeasuredContainerEgress(platform, backend, posixContainerMeasuredEgress(support.rawIpProbe))
      ?? containerEgressProtocolCoverage(backend)
    : egressProtocolCoverageFor("none");
  return { ...support, egressProtocolCoverage };
}

// Windows: no sandbox HOME can be made this run (the container runtime root is unproved, or its HOME parent was replaced).
// It holds until a restart, whatever the sandbox setting, since unconfined children need a HOME too.
let _sandboxHomesUnavailable = false;

export function markSandboxHomesUnavailable(): void {
  if (_sandboxHomesUnavailable) return;
  _sandboxHomesUnavailable = true;
  notifySandboxStatusChanged();
}

export function getSandboxHomesUnavailable(): boolean {
  return _sandboxHomesUnavailable;
}

// @internal — test teardown only.
export function __resetSandboxHomesUnavailableForTest(): void {
  _sandboxHomesUnavailable = false;
}

// @internal — test teardown only.
export function __resetWindowsSandboxSubstrateForTest(): void {
  if (_windowsSubstrate !== null || _mxcShellCapability !== undefined) _sandboxGeneration += 1;
  _windowsSubstrate = null;
  windowsHolderChecking = false;
  _windowsHolderPlan = undefined;
  _mxcShellCapability = undefined;
  _windowsMxcShellEgressMeasurement = undefined;
}

// @internal — test teardown only.
export function __resetSandboxRequestedAtBootForTest(): void {
  if (_shellSandboxRequestedAtBoot || _pluginWorkerConfinementRequestedAtBoot) {
    _sandboxGeneration += 1;
    windowsConfinementIntentEpoch += 1;
  }
  _shellSandboxRequestedAtBoot = false;
  _pluginWorkerConfinementRequestedAtBoot = false;
  _pluginWorkerConfinementForcedAtBoot = false;
}

// Reset the active capability cache. Used by test teardown. @internal
export function __resetActiveSandboxCapabilityForTest(): void {
  if (_activeCapability !== undefined) _sandboxGeneration += 1;
  _activeCapability = undefined;
}

// Detect the OS sandbox the sandbox runtime provides in this process. Returns the capability stored by setActiveSandboxCapability when the OS sandbox path was initialized at boot. Falls back to kind="none" when no sandbox is active (isolation=none). The sandbox runtime activates when EITHER the shell sandbox or plugin-worker confinement was requested, so this describes what a WRAPPED process gets, not that a given substrate is wrapped. Host shells read detectShellSandboxCapability; a worker, plugin child or MCP server reports this only when its own wrapped registry says it was wrapped (resolveReviewerSandboxCapability).
export function detectSandboxCapability(): SandboxCapability {
  if (_activeCapability) {
    return _activeCapability;
  }
  return {
    kind: "none",
    confidence: "verified",
    platform: process.platform,
    reason: "no OS sandbox configured for the host process",
  };
}

// The OS sandbox host shells (bash / powershell tools, the workspace terminal) get: the sandbox capability when the shell sandbox was requested at boot, and `none` otherwise — including when the sandbox runtime is active only because plugin-worker confinement is on, since no shell is wrapped then.
export function detectShellSandboxCapability(): SandboxCapability {
  if (_shellSandboxRequestedAtBoot) {
    const active = detectSandboxCapability();
    if (!isPosixRelayCapability(active)) return active;
    return { kind: "none", platform: active.platform, confidence: "verified", reason: "Shell containment requires a proven container launch route." };
  }
  return {
    kind: "none",
    confidence: "verified",
    platform: process.platform,
    reason: "shell sandbox not requested at boot (features.osToolSandbox off)",
  };
}
/** Scope-level extension isolation for Settings and home trust. Reviewer relaxation also requires process evidence. */
export function detectPluginWorkerSandboxCapability(): SandboxCapability {
  const platform = process.platform;
  if ((platform === "darwin" || platform === "linux") && _pluginWorkerConfinementRequestedAtBoot) {
    if (getExtensionHolderReadiness() === "ready") {
      return platform === "darwin" ? MAC_CONTAINER_HOLDER_CAPABILITY : LINUX_CONTAINER_HOLDER_CAPABILITY;
    }
    return { kind: "none", platform, confidence: "verified", reason: "The extension container route is unavailable." };
  }
  if (_pluginWorkerConfinementRequestedAtBoot && _windowsSubstrate?.extensions === "mxc") {
    return {
      kind: "none", confidence: "verified", platform: process.platform,
      reason: "container selection requires each extension process's native spawn and transport evidence",
      confines: { filesystem: false, process: false, network: false },
    };
  }
  if (_pluginWorkerConfinementRequestedAtBoot && _windowsSubstrate?.extensions === "none" && _activeCapability !== undefined) {
    // Windows with the sandbox runtime running as the MXC shells' proxy only: there is no substrate that confines plugin processes this boot.
    return {
      kind: "none",
      confidence: "verified",
      platform: process.platform,
      reason:
        "extension confinement is unavailable for the selected runtime/request; no per-holder isolation is established",
    };
  }
  if (_pluginWorkerConfinementRequestedAtBoot) {
    return detectSandboxCapability();
  }
  return {
    kind: "none",
    confidence: "verified",
    platform: process.platform,
    reason: "extension confinement not requested at boot (features.pluginWorkerConfinement off)",
  };
}
// Resolve the boot-sealed shell plan from the capability that applies to the selected child.
export function getHostShellExecutionPlan(
  executionMode: HostShellExecutionRequest = "default",
  consumer: "shell" | "hook" | "bash" = "shell",
  options?: { conversationRoute?: import("../shared/conversation-shell-route.js").ConversationShellRoute | ConversationShellRouteSelection },
): HostShellExecutionPlan {
  const generation = getSandboxGeneration();
  const darwin = process.platform === "darwin";
  const posix = darwin || process.platform === "linux";
  // A macOS or Linux hook runs in a container once its holder route is on: as its own holder, so only when the shell
  // container AND the holder route are both proven (the macOS holder capability; the Linux holder canary). Otherwise
  // its plan has no substrate (the no-confinement floor), never the wrap. Before the route is on, a hook stays on the
  // existing sandbox.
  const holderHook = posix && consumer === "hook" && isContainerHolderRouteEnabled(process.platform);
  const holderReady = posix && posixHolderRouteProven(darwin ? "darwin" : "linux");
  const shellContainer = posix && consumer === "hook" && !holderHook ? undefined : detectMxcShellCapability();
  const mxc = holderHook && !holderReady ? undefined : shellContainer;
  const privacyFailure = getAveHomePrivacyFailure();
  // Only a live POSIX container route carries its own measurement; every other route is unmeasured.
  // A Linux hook is a holder: its egress is the holder canary's own measurement, never the shells' (design 2.4).
  const recorded = posix && mxc !== undefined
    ? holderHook && !darwin ? _linuxHolderSupport : containerShellSubstrates[process.platform as "darwin" | "linux"]
    : undefined;
  const containerRawIpProbe = recorded?.state === "available" ? recorded.rawIpProbe : undefined;
  const conversationRoute = consumer !== "hook" ? options?.conversationRoute : undefined;
  const selection = typeof conversationRoute === "object" ? conversationRoute : undefined;
  const bashInterpreter = consumer === "bash" && process.platform === "win32" && mxc !== undefined
    ? getCachedBashInterpreter() : undefined;
  const plan = buildHostShellExecutionPlan({
    platform: process.platform,
    requestedSandbox: isShellSandboxRequestedAtBoot(),
    activeCapability: mxc ?? (posix && isShellSandboxRequestedAtBoot() ? detectSandboxCapability() : detectShellSandboxCapability()),
    shellSubstrate: mxc !== undefined ? "mxc" : posix ? "none" : "os-sandbox",
    measuredContainerEgress: process.platform === "win32" && _windowsSubstrate?.shells === "mxc"
      ? getWindowsMxcShellEgressMeasurement()?.coverage
      : posixContainerMeasuredEgress(containerRawIpProbe),
    executionMode,
    conversationRoute: typeof conversationRoute === "object" ? conversationRoute.route : conversationRoute,
    ...(bashInterpreter === undefined ? {} : { bashInterpreter }),
    unavailableCauses: _bootOutcome?.causes,
    unavailableSandboxRequiresAsk: privacyFailure !== undefined || windowsDenyUnenforceableAtBoot() !== undefined,
    unconfinedShellDenied: privacyFailure !== undefined && !isAveHomePrivacyApprovable(privacyFailure.category),
    homePrivacyVerified: isAveHomePrivacyVerifiedAtBoot(),
    shellStartPending: isWindowsShellRoutePending(),
  });
  recordIssuedHostShellExecutionPlan(plan, generation, shellRouteIdentity(), selection);
  return plan;
}

// True only for a plan produced by the host's live provider. Shell tools use this to reject structural lookalikes passed by a direct in-process caller.
export function isIssuedHostShellExecutionPlan(
  plan: HostShellExecutionPlan,
): boolean {
  return issuedHostShellExecutionPlanGeneration(plan) !== undefined;
}

// Capability generation captured atomically when the host issued this plan.
export function getIssuedHostShellExecutionPlanGeneration(
  plan: HostShellExecutionPlan,
): string | undefined {
  return issuedHostShellExecutionPlanGeneration(plan);
}

// Only exact builtin bash/powershell names imply per-command shell wrapping. Do not merge this set with broad shell-name validation or canonical-instance checks; other builtins and loopback plugins run in-process, while external workers need their own live wrap records.
const SANDBOX_WRAPPED_SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell"]);

// External server generations own separate wrap tokens; old exits must not clear replacement markers. Report confinement only with a successful local wrap record and an active verified capability; failed/pre-existing/unwrapped or torn-down workers remain none.
const _wrappedMcpServerOwners = new Map<string, Set<symbol>>();

export type McpWrappedOwner = symbol;

// Record one transport generation of `serverId` as sandbox-wrapped. @internal — only StdioTransport's wrapped-spawn path and tests call this.
export function markMcpServerWrapped(serverId: string): McpWrappedOwner {
  const owner = Symbol(serverId);
  const owners = _wrappedMcpServerOwners.get(serverId);
  if (owners === undefined) {
    _wrappedMcpServerOwners.set(serverId, new Set([owner]));
    _sandboxGeneration += 1;
  } else {
    owners.add(owner);
  }
  return owner;
}

// Drop one transport generation's wrapped marker. Idempotent and owner-scoped. @internal — only StdioTransport and tests call this.
export function unmarkMcpServerWrapped(serverId: string, owner: McpWrappedOwner): void {
  const owners = _wrappedMcpServerOwners.get(serverId);
  if (owners === undefined || !owners.delete(owner)) return;
  if (owners.size === 0) {
    _wrappedMcpServerOwners.delete(serverId);
    _sandboxGeneration += 1;
  }
}

// Whether any live `serverId` transport generation is wrapped through the sandbox runtime. @internal — exported for the reviewer resolver + tests.
export function isMcpServerWrapped(serverId: string): boolean {
  return _wrappedMcpServerOwners.has(serverId);
}

// Drop every wrapped-MCP-server marker. Called by resetOsSandbox on sandbox teardown so no stale `os-sandbox` signal survives, and by test teardown. @internal
export function clearWrappedMcpServers(): void {
  if (_wrappedMcpServerOwners.size > 0) _sandboxGeneration += 1;
  _wrappedMcpServerOwners.clear();
}

// Reset the wrapped-MCP-server registry. Test teardown only. @internal
export function __resetWrappedMcpServersForTest(): void {
  clearWrappedMcpServers();
}

// Mark plugin workers only after successful local wrapping and clear on exit/stop/failure; registry membership also requires a still-active capability. Global sandbox activation alone never proves this worker is confined.
const _wrappedPluginWorkerIds = new Set<string>();

// Key wrap records by an unambiguous pluginId/workerId pair; worker names alone or delimiter collisions could lend another plugin confinement. Relaxation also needs host-owned tool metadata for a genuinely worker-backed call.
function pluginWorkerKey(pluginId: string, workerId: string): string {
  // Length-prefix the pluginId so the (pluginId, workerId) split is unambiguous for ANY input — the leading `<len>:` fixes where pluginId ends, so even an id containing `:` cannot forge another pair's key: ("a:b","c") → "3:a:b:c" vs ("a","b:c") → "1:a:b:c" differ on the length prefix. Self-contained (does NOT lean on safeSegment stripping the delimiter — this is a no-leak security boundary), and the middle `:` keeps it readable for audit/telemetry.
  return `${pluginId.length}:${pluginId}:${workerId}`;
}

// Record that a plugin worker (`pluginId`/`workerId`) was spawned through the sandbox wrap. @internal — only spawnWorker's wrapped-spawn path and tests call this.
export function markPluginWorkerWrapped(pluginId: string, workerId: string): void {
  const key = pluginWorkerKey(pluginId, workerId);
  if (!_wrappedPluginWorkerIds.has(key)) _sandboxGeneration += 1;
  _wrappedPluginWorkerIds.add(key);
}

// Drop a plugin worker's wrapped marker (worker exited / stopped / wrap failed). Idempotent. @internal — only spawnWorker and tests call this.
export function unmarkPluginWorkerWrapped(pluginId: string, workerId: string): void {
  if (_wrappedPluginWorkerIds.delete(pluginWorkerKey(pluginId, workerId))) {
    _sandboxGeneration += 1;
  }
}

// Whether a plugin worker (`pluginId`/`workerId`) is currently wrapped through the sandbox runtime. @internal — exported for the reviewer resolver + tests.
export function isPluginWorkerWrapped(pluginId: string, workerId: string): boolean {
  return _wrappedPluginWorkerIds.has(pluginWorkerKey(pluginId, workerId));
}

// Confined plugin children mark only successful wraps and unmark on failure/exit; verify live capability as well. Bare pluginId is safe only because restart stops/unmarks the sole prior child before replacing it.
const _confinedPluginChildIds = new Set<string>();

// Record that a plugin's out-of-process child was spawned through the sandbox wrap. @internal — only `spawnConfinedPluginChild`'s wrapped path and tests call this.
export function markPluginChildConfined(pluginId: string): void {
  if (!_confinedPluginChildIds.has(pluginId)) _sandboxGeneration += 1;
  _confinedPluginChildIds.add(pluginId);
}

// Drop a plugin's confined-child marker (child exited / spawn failed). Idempotent. @internal — only `spawnConfinedPluginChild` and tests call this.
export function unmarkPluginChildConfined(pluginId: string): void {
  if (_confinedPluginChildIds.delete(pluginId)) {
    _sandboxGeneration += 1;
  }
}

// Whether a plugin's out-of-process child is currently sandbox-confined. @internal — exported for the reviewer resolver + tests.
export function isPluginChildConfined(pluginId: string): boolean {
  return _confinedPluginChildIds.has(pluginId);
}

// Drop every wrapped-plugin-worker marker. Called by resetOsSandbox on sandbox teardown so no stale `os-sandbox` signal survives, and by test teardown. @internal
export function clearWrappedPluginWorkers(): void {
  if (_wrappedPluginWorkerIds.size > 0) _sandboxGeneration += 1;
  _wrappedPluginWorkerIds.clear();
}

// Drop every confined-plugin-child marker. Same teardown/no-leak contract as clearWrappedPluginWorkers. @internal
export function clearConfinedPluginChildren(): void {
  if (_confinedPluginChildIds.size > 0) _sandboxGeneration += 1;
  _confinedPluginChildIds.clear();
}

// Reset the wrapped-plugin-worker registry. Test teardown only. @internal
export function __resetWrappedPluginWorkersForTest(): void {
  clearWrappedPluginWorkers();
}

// Resolve the actual per-call substrate, never global capability: exact shell tools use their shell plan; external servers/workers require their own local wrap marker plus live verified runtime. Worker IDs must come from a host-owned descriptor, never manifest metadata.
// Unwrapped/unknown/in-process calls stay none so reviewer relaxation cannot authorize unconfined effects. Broker-selected disposable substrate takes precedence over host-shell and canonical file defaults because that is where effects actually land.
/** A command typed into the user's own host terminal: no confinement of any kind, whatever confines the isolated terminals. */
export const HOST_TERMINAL_SANDBOX_CAPABILITY: SandboxCapability = Object.freeze({
  kind: "none" as const,
  confidence: "verified" as const,
  platform: process.platform,
  reason: "typed into the user's own host terminal; runs with the user's permissions and no isolation",
  confines: Object.freeze({ filesystem: false, process: false, network: false }),
});

// Legacy wrap markers do not establish a native container spawn or transport handshake.
function detectMarkedExtensionCapability(): SandboxCapability {
  return (_windowsSubstrate?.extensions === "mxc" || isPosixRelayCapability(detectSandboxCapability()))
    ? detectPluginWorkerSandboxCapability()
    : detectSandboxCapability();
}

export function resolveReviewerSandboxCapability(
  source: ToolSource,
  toolName: string,
  mcpServerId?: string,
  workerId?: string,
  pluginId?: string,
  hostShellExecutionPlan?: HostShellExecutionPlan,
  disposableSubstrate?: DisposableSubstrate,
): SandboxCapability {
  if (disposableSubstrate !== undefined) {
    return disposableContainerCapability(disposableSubstrate);
  }
  if (source === "builtin" && SANDBOX_WRAPPED_SHELL_TOOLS.has(toolName)) {
    // The executor seals this plan before any reviewer/cache path. Never recompute a host-shell substrate after it has been selected for an invocation; a sandbox teardown must become a fail-closed execution error, not a reviewer verdict for a different late fallback.
    return hostShellExecutionPlan?.capability ?? getHostShellExecutionPlan().capability;
  }
  // Worker relaxation needs both its own successful local wrap marker and the still-live verified capability; failure/exit/teardown must return none.
  if (
    source === "plugin" &&
    pluginId !== undefined &&
    workerId !== undefined &&
    isPluginWorkerWrapped(pluginId, workerId)
  ) {
    const active = detectMarkedExtensionCapability();
    if (active.kind === "os-sandbox") {
      return {
        ...active,
        reason: `plugin worker '${pluginId}/${workerId}' ${isPosixRelayCapability(detectSandboxCapability()) ? "runs in its own container" : "sandbox-wrapped"} — ${active.reason}`,
      };
    }
  }
  // An admitted OUT-OF-PROCESS plugin executes every tool inside its one host-spawned sandbox-confined child (`spawnConfinedPluginChild`) — no workerId exists on those Tool descriptors because the substrate is the plugin child itself, keyed by pluginId. Same TWO main-process-only signals as the branches around it: (1) the pluginId is in the confined-child registry (populated only by the confined spawn's wrapped path, cleared on exit/failure/teardown); (2) the active capability is a genuine verified `os-sandbox`. Both must hold (no-leak). The wrapped-worker branch above stays first so a worker-backed call keeps its more specific reason string.
  if (
    source === "plugin" &&
    pluginId !== undefined &&
    isPluginChildConfined(pluginId) &&
    !isPosixRelayCapability(detectSandboxCapability())
  ) {
    const active = detectMarkedExtensionCapability();
    if (active.kind === "os-sandbox") {
      return {
        ...active,
        reason: `plugin child '${pluginId}' sandbox-confined — ${active.reason}`,
      };
    }
  }
  // External server confinement needs both its successful local wrap record and the still-live verified published capability; teardown or missing markers returns none without renderer-unsafe runtime imports.
  if (source === "mcp" && mcpServerId !== undefined && isMcpServerWrapped(mcpServerId)) {
    const active = process.platform !== "win32" && getMcpHolderReadiness() === "ready"
      ? process.platform === "darwin" ? MAC_CONTAINER_HOLDER_CAPABILITY : LINUX_CONTAINER_HOLDER_CAPABILITY
      : detectMarkedExtensionCapability();
    if (active.kind === "os-sandbox") {
      return {
        ...active,
        reason: `external MCP stdio worker '${mcpServerId}' ${isPosixRelayCapability(detectSandboxCapability()) ? "runs in its own container" : "sandbox-wrapped"} — ${active.reason}`,
      };
    }
  }
  return {
    kind: "none",
    confidence: "verified",
    platform: process.platform,
    reason:
      source === "builtin"
        ? "in-process builtin tool — not sandbox-wrapped (isolation=none)"
        : "plugin/MCP worker not sandbox-wrapped (isolation=none)",
    confines: { filesystem: false, process: false, network: false },
  };
}

export interface ReviewerSandboxCacheState {
  readonly source: ToolSource;
  readonly substrate:
    | "host-shell"
    | "plugin-worker"
    | "mcp-worker"
    | "in-process"
    | "disposable-container";
  readonly wrapped: boolean;
  readonly mcpServerId?: string;
  readonly pluginId?: string;
  readonly workerId?: string;
  // Present only for a canonical builtin shell with a host-sealed plan.
  readonly hostShellExecutionPlan?: HostShellExecutionPlanAuditProjection;
  // Present only when the executor routed the call to a disposable guest.
  readonly disposableSubstrate?: DisposableSubstrate;
  readonly capability: {
    readonly kind: SandboxKind;
    readonly confidence: SandboxConfidence;
    readonly reason: string;
    readonly platform: NodeJS.Platform;
    readonly confines?: SandboxConfinement;
  };
}

// Cache-invalidation identity for reviewer sandbox composition. The reviewer cache may store a verdict relaxed because a long-lived MCP or plugin worker is sandbox-wrapped. That relaxation is valid only while the exact worker remains wrapped in THIS process. Fold the live wrap marker into the invalidation key so an un-wrap turns the previous relaxed verdict stale before any future producer can make plugin-worker relaxation live.
export function resolveReviewerSandboxCacheState(
  source: ToolSource,
  toolName: string,
  mcpServerId?: string,
  workerId?: string,
  pluginId?: string,
  hostShellExecutionPlan?: HostShellExecutionPlan,
  disposableSubstrate?: DisposableSubstrate,
): ReviewerSandboxCacheState {
  const capability = resolveReviewerSandboxCapability(
    source,
    toolName,
    mcpServerId,
    workerId,
    pluginId,
    hostShellExecutionPlan,
    disposableSubstrate,
  );
  const hostShellExecutionPlanAudit =
    source === "builtin" &&
    SANDBOX_WRAPPED_SHELL_TOOLS.has(toolName) &&
    hostShellExecutionPlan !== undefined
      ? getHostShellExecutionPlanAuditProjection(hostShellExecutionPlan)
      : undefined;
  const substrate = (() => {
    if (disposableSubstrate !== undefined) return "disposable-container" as const;
    if (source === "builtin" && SANDBOX_WRAPPED_SHELL_TOOLS.has(toolName)) {
      return "host-shell" as const;
    }
    if (source === "mcp") return "mcp-worker" as const;
    if (source === "plugin") return "plugin-worker" as const;
    return "in-process" as const;
  })();
  const wrapped =
    substrate === "host-shell"
      ? hostShellExecutionPlan !== undefined
        ? hostShellExecutionPlan.mode === "os-sandbox"
        : capability.kind === "os-sandbox"
      : substrate === "mcp-worker" && mcpServerId !== undefined
        ? isMcpServerWrapped(mcpServerId) && capability.kind === "os-sandbox"
        : substrate === "plugin-worker" && pluginId !== undefined && workerId !== undefined
          ? isPluginWorkerWrapped(pluginId, workerId) && capability.kind === "os-sandbox"
          : false;

  return {
    source,
    substrate,
    wrapped,
    ...(mcpServerId !== undefined ? { mcpServerId } : {}),
    ...(pluginId !== undefined ? { pluginId } : {}),
    ...(workerId !== undefined ? { workerId } : {}),
    ...(hostShellExecutionPlanAudit === undefined
      ? {}
      : { hostShellExecutionPlan: hostShellExecutionPlanAudit }),
    ...(disposableSubstrate === undefined ? {} : { disposableSubstrate }),
    capability: {
      kind: capability.kind,
      confidence: capability.confidence,
      reason: capability.reason,
      platform: capability.platform,
      ...(capability.confines !== undefined ? { confines: capability.confines } : {}),
    },
  };
}

// Keep prompt capability text stable for audit and expose per-dimension limits; filesystem/network isolation alone cannot justify shell relaxation without process isolation. Omit dimensions only when absent on the capability.
export function formatSandboxCapabilityForPrompt(capability: SandboxCapability): string {
  const kindLabel = (() => {
    switch (capability.kind) {
      case "none":         return "none";
      case "os-sandbox":         return "os-sandbox";
      case "disposable-container": return "disposable-container";
      case "partial":      return t("be_sandboxCapability.partialLabel");
      case "fs-only":      return t("be_sandboxCapability.fsOnlyLabel");
      default: {
        // Exhaustive check — if a new SandboxKind is added without updating this switch, the TypeScript compiler will report an error here.
        const _exhaustive: never = capability.kind;
        return _exhaustive;
      }
    }
  })();
  const confinesLabel = capability.confines
    ? ` confines[net:${capability.confines.network ? "✓" : "✗"} ` +
      `fs:${capability.confines.filesystem ? "✓" : "✗"} ` +
      `proc:${capability.confines.process ? "✓" : "✗"}]`
    : "";
  return (
    `executionSandbox=${kindLabel} (${capability.confidence}, ${capability.platform})` +
    `${confinesLabel} — ${capability.reason}`
  );
}

// Returns true when the capability is "weak" — i.e. the LLM reviewer MUST NOT downgrade a rule-based MEDIUM/HIGH verdict to LOW on this invocation. Centralised here so the reviewer + audit + UI agree. - `kind === "none"` → weak (no isolation) - `kind === "partial"` → weak (partial isolation = evidence gap) - `confidence === "assumed"` → weak (unverified isolation = no isolation) `fs-only` is NOT weak — it is strong-for-fs. The composition rule handles network egress separately for fs-only runners. Anything else (verified `os-sandbox`) is "strong".
export function isWeakSandbox(cap: SandboxCapability): boolean {
  if (cap.kind === "none") return true;
  if (cap.kind === "partial") return true;
  if (cap.confidence === "assumed" || isPosixRelayCapability(cap)) return true;
  return false;
}

// Relax only the dimension covering the category: network needs network isolation, read/write/meta need filesystem, shell needs filesystem plus process. Partial confinement cannot inherit full-runtime relaxation.
export function sandboxRelaxesCategory(
  cap: SandboxCapability,
  category: ToolCategory,
): boolean {
  // none/partial/assumed never relax — unchanged from the binary gate.
  if (isWeakSandbox(cap)) return false;
  // LEGACY: a verified non-none capability WITHOUT a declared `confines` field keeps the old all-or-nothing behaviour, so existing fixtures and mac/linux-verified the sandbox runtime (published with full confines) are unaffected.
  if (!cap.confines) return true;
  if (category === "network") return cap.confines.network === true;
  if (category === "shell") {
    return cap.confines.filesystem === true && cap.confines.process === true;
  }
  // write / read / meta — filesystem-bearing effects.
  return cap.confines.filesystem === true;
}

// Foreground plugin relaxation requires filesystem containment because off-API writes lose their pre-exec ask; active-runtime status alone is insufficient. This is the shell snapshot only, so workers need narrower proofs; read published state without importing main-only runtime dependencies.
export function isActiveSandboxFilesystemContained(): boolean {
  return detectShellSandboxCapability().confines?.filesystem === true;
}

// Whether the active sandbox is strong enough for an arbitrary interactive shell surface. A shell can create subprocesses and persistence hooks, so it follows the same category rule as sandboxRelaxesCategory: filesystem AND process confinement must both be true.
export function isActiveSandboxShellContained(): boolean {
  return sandboxRelaxesCategory(detectShellSandboxCapability(), "shell");
}

export interface PluginEffectContainmentLookup {
  readonly source?: ToolSource;
  readonly name?: string;
  readonly toolName?: string;
  readonly pluginId?: string;
  readonly workerId?: string;
}

// Whether the foreground plugin effect-boundary can stand in for the removed pre-exec ask for THIS plugin tool call. The generic host-shell capability is deliberately not enough here. Plugin effect-boundary relaxation is valid only when the call is tied to a host-owned `Tool.workerId` and that exact `pluginId/workerId` is currently marked as sandbox-wrapped by spawnWorker. This keeps ordinary in-process plugin tools on the pre-exec ask path until their execution substrate is actually worker-backed.
export function isActiveSandboxFilesystemContainedForPluginEffects(
  input?: PluginEffectContainmentLookup,
): boolean {
  if (input?.source !== "plugin" || !input.pluginId || !input.workerId) {
    return false;
  }
  const capability = resolveReviewerSandboxCapability(
    "plugin",
    input.toolName ?? input.name ?? "",
    undefined,
    input.workerId,
    input.pluginId,
  );
  return sandboxRelaxesCategory(capability, "read");
}
