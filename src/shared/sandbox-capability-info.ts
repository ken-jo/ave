import type { HostShellExecutionPlanAuditProjection } from "../permissions/host-shell-execution-plan.js";
import type { ContainerBackend } from "./container-platform.js";
import type { WindowsReadDenyPrincipal } from "./windows-read-deny-evidence.js";

/** Report actual confinement only: full filesystem/process/network on macOS/Linux; filesystem and egress on Windows.
 * Windows uses one sandbox account, so filesystem confinement protects the host and does not isolate plugins from each other. */

/** What the sandbox confines, by platform. `network` is false where egress is not contained. */
import type { AveHomePrincipal, AveHomePrivacyFailureCategory } from "./ave-home.js";

export interface SandboxConfinement {
  filesystem: boolean;
  process: boolean;
  network: boolean;
}

/** Windows readiness requires both the sandbox user and packet filters; shells may independently use containers.
 * Non-Windows or unobservable states are null; instructions preserve the runtime's install text. */
export interface SandboxWindowsStatusInfo {
  /** True only on win32. Non-win32 → false, with null state fields. */
  applicable: boolean;
  /** `absent` | `incomplete` | `ready`, or null when not observed. */
  userState: "absent" | "incomplete" | "ready" | null;
  /** `absent` | `installed` | `cannot-read`, or null when not observed. */
  wfpState: "absent" | "installed" | "cannot-read" | null;
  /** Inclusive loopback permit bounds observed in the installed WFP state. */
  wfpPortRange?: readonly [number, number];
  /** True when the sandbox user is ready and WFP is either directly observed as installed or
   * `cannot-read` plus ASRT behavioral egress verification succeeds. Always false off-win32. */
  ready: boolean;
  /** Expected helper resolution failure; never a readiness or provisioning claim. */
  helperError?: "srt-win-not-found" | "srt-win-integrity-mismatch";
  /** Confinement is refused until this private directory verifies at restart. */
  homePrivacyError?: {
    path: string;
    category: AveHomePrivacyFailureCategory;
    extraPrincipals?: AveHomePrincipal[];
  };
  profileReadDenyWarnings?: readonly {
    path: string;
    principals?: readonly WindowsReadDenyPrincipal[];
  }[];
  /** Verbatim ASRT install instructions. Empty off-win32. */
  instructions: string;
}

/** Validate gesture before status or elevation; skip elevation when already ready.
 * Successful setup still needs verification; cancellation changes nothing, timeout may leave partial setup, and failures carry stable codes. */
type SandboxWindowsInstallOutcome =
  | "ready"
  | "installed-unverified"
  | "already-ready"
  | "cancelled"
  | "timed-out"
  | "failed";

/** Result of the user-consented Windows install (one self-elevating UAC). `outcome` is always set; the other fields add detail to it. It carries
 * no free-text diagnostic: ASRT's messages hold srt-win output and local paths (including the user name), so they stay in the main-process log. */
export interface SandboxWindowsInstallResult {
  outcome: SandboxWindowsInstallOutcome;
  /** Set with `outcome: "cancelled"` (kept for older readers). */
  cancelled?: true;
  /** Sandbox user state after the install (or the pre-check, for `already-ready`). */
  userState?: "absent" | "incomplete" | "ready";
  /** WFP state after the install (or the pre-check, for `already-ready`). */
  wfpState?: "absent" | "installed" | "cannot-read";
  /** Readiness, using the same WFP verification rule as status. */
  ready?: boolean;
  /** With `outcome: "failed"`: a stable machine code. */
  errorCode?: string;
}

/** Which branch the boot-time sandbox gate took. */
export type SandboxGateAction = "skip" | "activate" | "degrade" | "abort";

/** Stable machine reason for the branch the boot gate took. */
export type SandboxGateReason =
  | "degrade-ave-home-privacy-failed"
  /** Windows: the Ave home read boundary cannot be projected (a link or unlistable entry); extensions refuse until approved, as for a privacy failure. */
  | "degrade-ave-home-boundary-unverified"
  | "gate-off"
  | "deps-present"
  /** Windows: srt-win not installed, ASRT runs as the proxy for agent shells in MXC containers. */
  | "activate-windows-mxc-proxy-only"
  | "degrade-windows-not-installed"
  /** Windows: the sandbox passed its startup check but failed to start (the cause is in `dependencyErrors`). */
  | "degrade-windows-init-failed"
  | "degrade-default-cannot-activate"
  | "abort-explicit-cannot-activate"
  | "degrade-linux-runtime-probe-failed"
  | "abort-linux-runtime-probe-failed"
  | "degrade-macos-runtime-probe-failed"
  | "abort-macos-runtime-probe-failed";

/** Classify activation causes once for localization; keep free-text dependency diagnostics and local paths in main-process logs.
 * Distinguish missing setup, missing or untrusted helper, missing dependencies, runtime probe failure, and other initialization failures. */
export type SandboxStartFailureCause =
  | "ave-home-privacy-failed"
  | "missing-bwrap"
  | "missing-socat"
  | "missing-ripgrep"
  | "dependency-check-failed"
  | "windows-setup-incomplete"
  | "windows-sandbox-missing"
  | "windows-sandbox-integrity-failed"
  | "linux-runtime-probe-failed"
  | "windows-deny-unenforceable"
  | "windows-deny-path-unenforceable"
  | "init-failed";

/** Why the shell sandbox is requested for this session but host shells still run without it: a start failure, a platform without a sandbox, a Windows sandbox that is active
 * but cannot contain one-shot shells, or (`shell-not-contained`) an active sandbox that cannot contain shells at all, in which case shell commands ask for approval and run without it. */
export type ShellSandboxUnavailableCause =
  | SandboxStartFailureCause
  | "platform-unsupported"
  | "windows-shell-not-contained"
  | "shell-not-contained";

/** Report requested versus effective shell confinement; setting changes take effect only after restart.
 * Unknown boot state makes no effectiveness claim, and contradictory observations fault only this snapshot row. */
type ShellSandboxState =
  | "on"
  | "off"
  | "unavailable"
  | "pending-on"
  | "pending-off"
  | "unsupported"
  | "unknown"
  | "error";

/** The shell-scope status the sandboxCapability snapshot carries for the permission card. */
export interface ShellSandboxStatusInfo {
  readonly state: ShellSandboxState;
  /** The stored `features.osToolSandbox` value; what the checkbox writes. */
  readonly setting: boolean;
  /** `AVE_SANDBOX_ENABLED=1` turns the shell sandbox on for this run whatever is stored. */
  readonly envForced: boolean;
  /** Non-empty exactly when `state` is `unavailable` or `unsupported`. */
  readonly causes: readonly ShellSandboxUnavailableCause[];
}

/** What {@link describeShellSandboxStatus} reads. Every field is host-observed. */
export interface ShellSandboxStatusInput {
  /** The platform can run an OS sandbox at all (`SandboxCapabilityInfo.available`). */
  readonly platformSupported: boolean;
  readonly setting: boolean;
  readonly envForced: boolean;
  /** The shell intent sealed at boot (`isShellSandboxRequestedAtBoot`). */
  readonly requestedAtBoot: boolean;
  readonly boot: SandboxBootOutcomeView | null;
  /** The route the host shell execution plan selects for a default shell. */
  readonly shellPlanMode: "asrt" | "plain" | "blocked";
  /** That plan's fallback reason. */
  readonly shellPlanFallback:
    | "none"
    | "disabled-by-setting"
    | "disabled-for-conversation"
    | "platform-unsupported"
    | "windows-partial-shell-acl-unsafe"
    | "git-bash-host"
    | "requested-sandbox-unavailable"
    | "active-sandbox-not-shell-contained"
    | "home-privacy-helper-unavailable";
}

/** Decide the shell sandbox state from what the host observed. The one place that decides it: the IPC snapshot calls it, the renderer only renders
 * the result. Throws on a combination the boot and plan contracts rule out, so a drift between them fails here rather than showing a made-up state. */
export function describeShellSandboxStatus(input: ShellSandboxStatusInput): ShellSandboxStatusInfo {
  const base = { setting: input.setting, envForced: input.envForced };
  if (!input.platformSupported) {
    return { ...base, state: "unsupported", causes: ["platform-unsupported"] };
  }
  const requestedNow = input.setting || input.envForced;
  if (input.boot === null) return { ...base, state: "unknown", causes: [] };
  // The gate runs once per process, so a setting changed after boot is a restart away from taking effect, whatever the plan says now.
  if (requestedNow && !input.requestedAtBoot) return { ...base, state: "pending-on", causes: [] };
  if (!requestedNow && input.requestedAtBoot) {
    // Pending only when a restart changes something for shells: a sandbox that never contained them (a
    // degraded boot, Windows Plan B) is already off for shells, and saying it "stays on" would be false.
    return { ...base, state: input.shellPlanMode === "asrt" ? "pending-off" : "off", causes: [] };
  }
  if (!requestedNow) return { ...base, state: "off", causes: [] };
  if (input.shellPlanMode === "asrt") return { ...base, state: "on", causes: [] };
  if (input.boot.action === "degrade" || input.boot.action === "abort") {
    if (input.boot.causes.length === 0) {
      throw new Error(`describeShellSandboxStatus: boot ${input.boot.action} (${input.boot.reason}) recorded no cause`);
    }
    return { ...base, state: "unavailable", causes: [...input.boot.causes] };
  }
  if (input.shellPlanFallback === "windows-partial-shell-acl-unsafe") {
    return { ...base, state: "unavailable", causes: ["windows-shell-not-contained"] };
  }
  if (input.shellPlanFallback === "home-privacy-helper-unavailable") {
    return { ...base, state: "unavailable", causes: ["ave-home-privacy-failed"] };
  }
  if (input.shellPlanFallback === "active-sandbox-not-shell-contained") {
    return { ...base, state: "unavailable", causes: ["shell-not-contained"] };
  }
  throw new Error(
    `describeShellSandboxStatus: shell sandbox requested at boot, gate ${input.boot.action}, ` +
      `but the shell plan is ${input.shellPlanMode}/${input.shellPlanFallback}`,
  );
}

/** What the sandbox gate actually decided for THIS process, sealed at boot. The runtime snapshot cannot answer this. When the gate degrades, no capability is ever registered, so the runtime SOT falls back to its "no OS sandbox configured" default; the same answer it gives when the user never
 * turned the sandbox on. Those two states are not the same thing to the person using the app: one is a setting they chose, the other is a setting they chose that did not take effect. Without this, the reason the gate degraded lived only in the boot log, which a packaged app's user has no way to read. */
export interface SandboxBootOutcome {
  readonly action: SandboxGateAction;
  readonly reason: SandboxGateReason;
  /** Which on-signal drove the gate: the env override, the setting, or neither. */
  readonly onSignal: "explicit-env" | "default-settings" | "home-trust-pending" | "off";
  /** Why the sandbox could not activate, verbatim from the dependency check; these carry the install command the user has to run. Empty when the gate did not fail on dependencies. */
  readonly dependencyErrors: readonly string[];
  /** The same failure as stable codes, classified once at the gate. Non-empty exactly when `action` is `degrade` or `abort`. */
  readonly causes: readonly SandboxStartFailureCause[];
}

/** The boot outcome as the renderer receives it: everything but the raw dependency messages. Those are ASRT's English free text and can carry local
 * paths (a binary location, the user name), so they stay in the main-process log; `causes` carries the same failure as codes the renderer can localize. */
export type SandboxBootOutcomeView = Omit<SandboxBootOutcome, "dependencyErrors">;

/** Project a sealed boot outcome onto what crosses into the renderer. */
export function sandboxBootOutcomeView(outcome: SandboxBootOutcome): SandboxBootOutcomeView {
  return {
    action: outcome.action,
    reason: outcome.reason,
    onSignal: outcome.onSignal,
    causes: [...outcome.causes],
  };
}

/** How strongly the egress proxy knows which invocation opened a connection. - `kernel-channel`: the OS pins each confined process to its own proxy listener, so the port a connection arrives on names the invocation (Windows MXC per-container WFP;
 * `egress-invocation-listener.ts`). A process cannot present another invocation's identity. - `shared`: confined processes share one proxy endpoint and the identity is a label the client presents (ASRT's proxy username). Attribution, not a boundary between concurrent invocations. */
export type EgressIdentityStrength = "kernel-channel" | "shared";

/** Protocol coverage is independent of proxy endpoint scoping and identity. */
export interface EgressProtocolCoverage {
  readonly dns: "host-resolver" | "brokered" | "blocked" | "unknown";
  /** Every platform's boot measurement checks UDP by arrival only (`MxcRawIpProbeVerdict`). */
  readonly rawIp: "unknown" | "blocked";
}

const MXC_EGRESS_PROTOCOL_COVERAGE: EgressProtocolCoverage = Object.freeze({ dns: "host-resolver", rawIp: "unknown" });
const MEASURED_MXC_EGRESS_PROTOCOL_COVERAGE: EgressProtocolCoverage = Object.freeze({ dns: "host-resolver", rawIp: "blocked" });
const UNKNOWN_EGRESS_PROTOCOL_COVERAGE: EgressProtocolCoverage = Object.freeze({ dns: "unknown", rawIp: "unknown" });

export function egressProtocolCoverageFor(substrate: "mxc" | "asrt" | "srt-win" | "approved-host" | "none"): EgressProtocolCoverage {
  return substrate === "mxc" ? MXC_EGRESS_PROTOCOL_COVERAGE : UNKNOWN_EGRESS_PROTOCOL_COVERAGE;
}

// No constant `blocked`: a POSIX container's raw IP is `blocked` only when this boot's canary measured it
// (`acceptMeasuredContainerEgress`). Neither the seatbelt nor the bubblewrap canary measures DNS, so it stays `unknown`.
const MEASURED_POSIX_EGRESS_PROTOCOL_COVERAGE: EgressProtocolCoverage = Object.freeze({ dns: "unknown", rawIp: "blocked" });

/**
 * A container start's own measured coverage, accepted only in the exact shape its platform's probe publishes:
 * Windows MXC (`dns` from the host resolver), or the macOS seatbelt and Linux bubblewrap containers (`dns` unmeasured).
 * Only the host's own backend counts; anything else is not a measurement and the backend's unmeasured
 * coverage applies.
 */
export function acceptMeasuredContainerEgress(
  platform: NodeJS.Platform, backend: ContainerBackend, coverage: EgressProtocolCoverage | undefined,
): EgressProtocolCoverage | undefined {
  const accepted = platform === "win32" && backend === "process-container" ? MEASURED_MXC_EGRESS_PROTOCOL_COVERAGE
    : (platform === "darwin" && backend === "seatbelt") || (platform === "linux" && backend === "bubblewrap")
      ? MEASURED_POSIX_EGRESS_PROTOCOL_COVERAGE : undefined;
  if (accepted === undefined || typeof coverage !== "object" || coverage === null
      || Reflect.ownKeys(coverage).length !== 2 || !Object.hasOwn(coverage, "dns") || !Object.hasOwn(coverage, "rawIp")
      || coverage.dns !== accepted.dns || coverage.rawIp !== accepted.rawIp) return undefined;
  return accepted;
}

/** A container backend's coverage before any measurement: nothing about it is `blocked` until a start measured it. */
export function containerEgressProtocolCoverage(backend: ContainerBackend): EgressProtocolCoverage {
  return backend === "process-container" ? MXC_EGRESS_PROTOCOL_COVERAGE : UNKNOWN_EGRESS_PROTOCOL_COVERAGE;
}

/**
 * The coverage a POSIX container start's raw-IP verdict measured, in the shape `acceptMeasuredContainerEgress` takes,
 * or undefined when it measured no `blocked` raw IP.
 */
export function posixContainerMeasuredEgress(rawIpProbe: ContainerRawIpProbeVerdict | undefined): EgressProtocolCoverage | undefined {
  return rawIpProbe?.rawIp === "blocked" ? MEASURED_POSIX_EGRESS_PROTOCOL_COVERAGE : undefined;
}

/** The raw-IP probe's targets: an IPv4 and an IPv6 documentation address, and a closed port on the host's own IPv4. */
export type MxcRawIpTarget = "t4" | "t6" | "tl";
/** Whether the probe's UDP datagram reached the host-side listener (`mxc-raw-ip-udp.ts`). */
export type MxcRawIpUdpArrival = "arrived" | "absent" | "unmeasured";
/** Why a raw-IP verdict is not `blocked`, by the verdict rules the container platforms share. */
export type MxcRawIpUnknownReason = "listener-unavailable" | "no-evidence" | "control-failed" | "raw-ip-reachable"
  | "ipv6-unmeasured" | "udp-unmeasured" | "no-route" | "timeout" | "unclassified" | "cleanup-failed";

/**
 * What a `blocked` raw-IP verdict rests on, by the verdict rules the container platforms share:
 * - `measured`: every target was refused locally;
 * - `structural`: IPv6 had no route and the container's own structure stood in for its measurement;
 * - `arrival`: on a backend that drops direct connects, a host-side listener proven reachable by an unconfined control
 *   recorded nothing from the container, and the container's interfaces and firewall structure were read.
 */
export type ContainerRawIpEvidenceKind = "measured" | "structural" | "arrival";

/**
 * A container start's raw-IP verdict, in the shape the Windows MXC start probe gives (`mxc-windows.ts`):
 * `reachableTargets` names what reached a peer (a TCP target, or `udp` when the datagram arrived), and `blocked`
 * carries what its evidence rests on (`ContainerRawIpEvidenceKind`; only a drop-type backend has `arrival`).
 * Memory only, never persisted, re-measured every boot.
 */
export type MxcRawIpProbeVerdict<
  Reason extends string = MxcRawIpUnknownReason,
  Evidence extends ContainerRawIpEvidenceKind = Exclude<ContainerRawIpEvidenceKind, "arrival">,
  Target extends string = MxcRawIpTarget,
> = {
  readonly reachableTargets: readonly (Target | "udp")[];
  readonly udpArrival: MxcRawIpUdpArrival;
} & ({ readonly rawIp: "blocked"; readonly reason: "blocked"; readonly evidenceKind: Evidence }
  | { readonly rawIp: "unknown"; readonly reason: Reason });

/**
 * The reasons the macOS shell container's canary gives. It has no `listener-unavailable` or `cleanup-failed`:
 * a host-side bind failure drops the targets that needed it (`no-evidence`), and staging cleanup failing fails
 * the canary itself.
 */
export type MacRawIpUnknownReason = Exclude<MxcRawIpUnknownReason, "listener-unavailable" | "cleanup-failed">;
/** Whether a process in the macOS shell container can reach an IP address directly, as this boot's canary measured it. */
export type MacRawIpVerdict = MxcRawIpProbeVerdict<MacRawIpUnknownReason>;

/**
 * The reasons the Linux shell container's canary gives: the macOS ones. As on every POSIX backend, `blocked` needs the
 * UDP datagram measured and not arrived; an unmeasured one is `udp-unmeasured`.
 */
export type LinuxRawIpUnknownReason = MacRawIpUnknownReason
  /** The host's address lies in the backend's own network, so no arrival could have been delivered to its listener. */
  | "arrival-unprovable";
/** The Linux probe's targets: the shared ones plus `ta`, the TCP arrival listener on the host's primary IPv4. */
export type LinuxRawIpTarget = MxcRawIpTarget | "ta";
/** Whether a process in the Linux shell container can reach an IP address directly, as this boot's canary measured it. */
export type LinuxRawIpVerdict = MxcRawIpProbeVerdict<LinuxRawIpUnknownReason, ContainerRawIpEvidenceKind, LinuxRawIpTarget>;
/** A POSIX shell container's raw-IP verdict. */
export type ContainerRawIpProbeVerdict = MacRawIpVerdict | LinuxRawIpVerdict;

/** The scopes an egress grant can be given. A shell tool call's card offers Deny plus once, session, project, always (owner 2026-10-25, five-choice network card); a workspace terminal
 * tab's ladder is once, tab, always (`tab` takes the place of `session`: a terminal belongs to no conversation, design F). */
export type EgressGrantScope = "once" | "session" | "tab" | "project" | "always";

/** The widest egress-grant scope an identity strength can carry. With a shared identity another invocation of the same session can present the id a
 * grant was given to, so a grant must not outlive the session it was given in. The egress ask (proxy-egress PR 4) caps the scopes it offers with this. */
export function maxEgressGrantScope(strength: EgressIdentityStrength): EgressGrantScope {
  return strength === "kernel-channel" ? "always" : "session";
}

/** Why Microsoft Execution Containers cannot carry agent shells on this host (`mxc-windows.ts`). */
const MXC_UNAVAILABLE_REASONS = {
  "not-windows": true, "unsupported-arch": true, "binary-missing": true, "probe-failed": true,
  "container-unavailable": true, "request-rejected": true,
  /** The installed native launcher or shell library could not be verified against its pin. */
  "launcher-mismatch": true,
  "powershell-start-failed": true,
  /** An interactive runtime start has not been established. */
  "unverified-session": true,
  /** The container runtime root was not proved private, so no container starts. */
  "runtime-root-unproved": true,
} as const;
export type SandboxMxcUnavailableReason = keyof typeof MXC_UNAVAILABLE_REASONS;

export type SandboxContainerShellUnavailableReason = Extract<SandboxMxcUnavailableReason,
  "unsupported-arch" | "binary-missing" | "launcher-mismatch" | "runtime-root-unproved" | "request-rejected"
> | "shell-socket-unavailable" | "shell-start-failed" | "tools-missing" | "namespaces-unavailable";

export type SandboxContainerShellSupport =
  // An available shell container without a measurement has an unknown raw-IP verdict. The unavailable arm has no field.
  | { readonly state: "available"; readonly rawIpProbe?: ContainerRawIpProbeVerdict }
  | { readonly state: "unavailable"; readonly reason: SandboxContainerShellUnavailableReason; readonly detail?: readonly string[] };

/** Why the Linux holder route is not proven this app run (design 6.3). The canary reports the first failure. */
export type SandboxContainerHolderUnavailableReason = Extract<SandboxMxcUnavailableReason,
  "unsupported-arch" | "binary-missing" | "launcher-mismatch" | "runtime-root-unproved" | "request-rejected"
> | "capture-folder-untrusted" | "tools-missing" | "namespaces-unavailable" | "holder-socket-unavailable" | "holder-start-failed";

/** The Linux holder canary's result: extensions and hooks need only bwrap, so it is reported beside the shells'. */
export type SandboxContainerHolderSupport =
  | { readonly state: "checking" }
  // The holders' own raw-IP verdict; they never reuse the shells'.
  | { readonly state: "available"; readonly rawIpProbe?: ContainerRawIpProbeVerdict }
  | { readonly state: "unavailable"; readonly reason: SandboxContainerHolderUnavailableReason; readonly detail?: readonly string[] };

export type SandboxContainerShellInfo = SandboxContainerShellSupport & {
  readonly egressProtocolCoverage: EgressProtocolCoverage;
};

/** A plan is selection evidence, never proof that a particular process has started. */
export interface SandboxWindowsExtensionPlan {
  readonly requestedBackend: "mxc" | "none";
  readonly selectedBackend: "mxc" | "srt-win" | "none";
  readonly readiness: "off" | "checking" | "ready" | "fallback" | "unavailable" | "rejected";
  readonly reason: SandboxWindowsExtensionReason;
  readonly fallbackVersion: "0.0.80" | null;
  /** Requested container posture; UI/ancestor fields do not describe fallback confinement. */
  readonly uiPolicy: "ui-enabled";
  readonly egressIdentity: EgressIdentityStrength;
  /** Endpoint scoping does not authenticate the host process owning that endpoint. */
  readonly proxyOwnerVerified: false;
  readonly hostLoopback: "bidirectional";
  readonly inboundProtection: "host-firewall";
  readonly egressProtocolCoverage: EgressProtocolCoverage;
  readonly ancestorAccess: "query-enumerate-only";
  /** Enumeration may reveal profile sibling names; descendant reach needs native measurement. */
  readonly ancestorNameExposure: true;
}

const WINDOWS_EXTENSION_REASONS = {
  ...MXC_UNAVAILABLE_REASONS,
  "not-requested": true, "native-validation-required": true, checking: true, ready: true,
  "readiness-deadline": true, "ancestor-policy-unsupported": true, "runtime-start-failed": true,
  "endpoint-isolation-unverified": true, "bash-incompatible": true, "ancestor-already-admitted": true,
  "runtime-unavailable": true,
} as const;
export type SandboxWindowsExtensionReason = keyof typeof WINDOWS_EXTENSION_REASONS;

/** Validate snapshots before they cross the capability publication boundary. */
export function assertSandboxWindowsExtensionPlan(value: unknown): asserts value is SandboxWindowsExtensionPlan {
  const fail = (): never => { throw new Error("Invalid Windows extension backend plan"); };
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const plan = value as SandboxWindowsExtensionPlan;
  const keys: readonly (keyof SandboxWindowsExtensionPlan)[] = ["requestedBackend", "selectedBackend", "readiness", "reason", "fallbackVersion",
    "uiPolicy", "egressIdentity", "proxyOwnerVerified", "hostLoopback", "inboundProtection", "egressProtocolCoverage", "ancestorAccess", "ancestorNameExposure"];
  if (Object.keys(plan).length !== keys.length || Object.keys(plan).some(key => !keys.includes(key as keyof SandboxWindowsExtensionPlan))
      || !Object.hasOwn(WINDOWS_EXTENSION_REASONS, plan.reason)
      || plan.uiPolicy !== "ui-enabled" || plan.proxyOwnerVerified !== false || plan.hostLoopback !== "bidirectional"
      || plan.inboundProtection !== "host-firewall"
      || plan.ancestorAccess !== "query-enumerate-only" || plan.ancestorNameExposure !== true) fail();
  if (plan.readiness === "off") {
    if (plan.requestedBackend !== "none" || plan.selectedBackend !== "none" || plan.reason !== "not-requested") fail();
  } else {
    if (plan.requestedBackend !== "mxc") fail();
    switch (plan.readiness) {
      case "checking": if (plan.selectedBackend !== "none" || plan.reason !== "checking") fail(); break;
      case "ready": if (plan.selectedBackend !== "mxc" || plan.reason !== "ready") fail(); break;
      case "fallback": if (plan.selectedBackend !== "srt-win" || ["not-requested", "checking", "ready", "ancestor-already-admitted"].includes(plan.reason)) fail(); break;
      case "unavailable": if (plan.selectedBackend !== "none" || ["not-requested", "checking", "ready", "ancestor-already-admitted"].includes(plan.reason)) fail(); break;
      case "rejected": if (plan.selectedBackend !== "none" || !["ancestor-already-admitted", "request-rejected"].includes(plan.reason)) fail(); break;
      default: fail();
    }
  }
  const coverage = plan.egressProtocolCoverage;
  const expectedCoverage = egressProtocolCoverageFor(plan.selectedBackend);
  if (!coverage || typeof coverage !== "object" || Array.isArray(coverage)
      || Object.keys(coverage).length !== 2 || !Object.hasOwn(coverage, "dns") || !Object.hasOwn(coverage, "rawIp")
      || coverage.dns !== expectedCoverage.dns || coverage.rawIp !== expectedCoverage.rawIp
      || plan.fallbackVersion !== (plan.selectedBackend === "srt-win" ? "0.0.80" : null)
      || plan.egressIdentity !== (plan.selectedBackend === "mxc" ? "kernel-channel" : "shared")) fail();
}

/** Why the macOS holder route is not proven this app run. The container capability's own reasons, plus the holder
 * boot check's: the label sweep was not proven, the label watcher could not be kept running, or a holder start failed. */
export type SandboxMacExtensionReason =
  | "not-requested" | "checking" | "ready"
  | Extract<SandboxMxcUnavailableReason, "unsupported-arch" | "binary-missing" | "runtime-root-unproved" | "request-rejected">
  | "integrity" | "holder-start-failed" | "sweep-unproven" | "watcher-unavailable";

const MAC_EXTENSION_UNAVAILABLE_REASONS: ReadonlySet<SandboxMacExtensionReason> = new Set([
  "unsupported-arch", "binary-missing", "integrity", "runtime-root-unproved", "request-rejected",
  "holder-start-failed", "sweep-unproven", "watcher-unavailable",
]);

/** The macOS arm of the extension plan. There is one backend and no fallback; the Windows-only fields (UI policy,
 * ancestor access, host loopback) have no macOS meaning and are not given one. The proxy port is the identity. */
export interface SandboxMacExtensionPlan {
  readonly platform: "darwin";
  readonly requestedBackend: "mxc" | "none";
  readonly selectedBackend: "mxc" | "none";
  readonly readiness: "off" | "checking" | "ready" | "unavailable";
  readonly reason: SandboxMacExtensionReason;
  readonly egressIdentity: "shared";
}

/** One extension plan per platform whose extensions run in containers. The Windows arm is unchanged and has no
 * `platform` key; `isMacExtensionPlan` tells the arms apart. */
export type SandboxExtensionPlan = SandboxWindowsExtensionPlan | SandboxMacExtensionPlan;

export function isMacExtensionPlan(plan: SandboxExtensionPlan | undefined): plan is SandboxMacExtensionPlan {
  return plan !== undefined && "platform" in plan && plan.platform === "darwin";
}

/** The Windows extension plan, or undefined when the published plan is the macOS one: a Windows-only reader never takes
 * a macOS plan's container authority. */
export function windowsExtensionPlan(plan: SandboxExtensionPlan | undefined): SandboxWindowsExtensionPlan | undefined {
  return isMacExtensionPlan(plan) ? undefined : plan;
}

/** Validate a macOS plan before it is published. */
export function assertSandboxMacExtensionPlan(value: unknown): asserts value is SandboxMacExtensionPlan {
  const fail = (): never => { throw new Error("Invalid macOS extension backend plan"); };
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const plan = value as SandboxMacExtensionPlan;
  const keys: readonly (keyof SandboxMacExtensionPlan)[] = ["platform", "requestedBackend", "selectedBackend", "readiness", "reason", "egressIdentity"];
  if (Object.keys(plan).length !== keys.length || Object.keys(plan).some(key => !keys.includes(key as keyof SandboxMacExtensionPlan))
      || plan.platform !== "darwin" || plan.egressIdentity !== "shared") fail();
  switch (plan.readiness) {
    case "off": if (plan.requestedBackend !== "none" || plan.selectedBackend !== "none" || plan.reason !== "not-requested") fail(); break;
    case "checking": if (plan.requestedBackend !== "mxc" || plan.selectedBackend !== "none" || plan.reason !== "checking") fail(); break;
    case "ready": if (plan.requestedBackend !== "mxc" || plan.selectedBackend !== "mxc" || plan.reason !== "ready") fail(); break;
    case "unavailable": if (plan.requestedBackend !== "mxc" || plan.selectedBackend !== "none" || !MAC_EXTENSION_UNAVAILABLE_REASONS.has(plan.reason)) fail(); break;
    default: fail();
  }
}

/** Windows only: which substrate carries each kind of process this boot, and how strongly their egress is attributed. Sealed at boot, like the gate. */
export interface SandboxWindowsSubstrateInfo {
  /** Whether MXC can confine agent shells here, with the stable reason when not. `checking`: the boot-path
   * checks passed and the PowerShell start probe is still running; shells use the non-MXC route until it settles. */
  readonly mxc:
    | { readonly state: "available" }
    | { readonly state: "checking" }
    | { readonly state: "unavailable"; readonly reason: SandboxMxcUnavailableReason; readonly containerBackendAbsent?: true };
  /** `major.minor.build.ubr` of the host, for the reason text; null if unread. */
  readonly windowsBuild: string | null;
  /** Whether srt-win (the one-time administrator install) was ready at boot. */
  readonly srtWinReady: boolean;
  readonly accountBackendAbsent?: true;
  /** Bash/PowerShell tool commands: each in its own MXC container (`mxc`), or; with srt-win active and no MXC; as
   * an ordinary process after a per-command approval (`approved-host`), or without the sandbox at all (`none`). */
  readonly shells: "mxc" | "approved-host" | "none";
  /** Plugin processes: under srt-win's shared account, or not confined. */
  readonly extensions: "mxc" | "srt-win" | "none";
  /** Absent only in older snapshots; absence cannot establish MXC readiness. New boot producers always set it. */
  readonly extensionPlan?: SandboxWindowsExtensionPlan;
  readonly shellEgressIdentity: EgressIdentityStrength;
  /** Boot measurement for the Windows shell route, when published. */
  readonly shellEgressProtocolCoverage?: EgressProtocolCoverage;
  readonly extensionEgressIdentity: EgressIdentityStrength;
}

/** Runtime snapshot returned to the renderer for startup/runtime honesty. */
export interface SandboxRuntimeCapabilityInfo {
  /** Whether the current process has an active sandbox runner registered. */
  available: boolean;
  /** Runtime confinement strength observed in this process, not platform potential. */
  kind: "full" | "partial" | "none";
  /** Human-readable reason from the runtime SOT. */
  reason: string;
}

/** Capability snapshot returned to the renderer for the settings toggle. */
export interface SandboxCapabilityInfo {
  /** Host-issued default shell route, distinct from the platform potential. */
  shellExecutionPlan?: HostShellExecutionPlanAuditProjection;
  homePrivacyError?: SandboxWindowsStatusInfo["homePrivacyError"];
  profileReadDenyWarnings?: SandboxWindowsStatusInfo["profileReadDenyWarnings"];
  platform: NodeJS.Platform;
  /** Whether the shell sandbox setting (`features.osToolSandbox`, or its env escape-hatch `AVE_SANDBOX_ENABLED=1`) is currently enabled. */
  enabled: boolean;
  /** Whether THIS PLATFORM can confine tools (its potential), independent of whether a runner is currently
   * registered; so the toggle can be shown before the user opts in. macOS/Linux/Windows → true, others → false. */
  available: boolean;
  /** The platform's confinement strength ("full" macOS/Linux | "partial" Windows | "none"), derived from the platform, not from a registered runner. */
  kind: "full" | "partial" | "none";
  /** Back-compat summary. Prefer `potentialReason` and `runtime.reason`. */
  reason: string;
  /** Human-readable reason for this platform's potential capability. */
  potentialReason?: string;
  /** What host SHELLS run under in this process (the shell sandbox scope). */
  runtime?: SandboxRuntimeCapabilityInfo;
  /** What EXTENSION processes run under in this process (the plugin-worker confinement scope). ASRT is one runtime, so either scope can be active while the other reports none. */
  workerRuntime?: SandboxRuntimeCapabilityInfo;
  /** Effective extension readiness where the host selects a POSIX holder route. */
  extensionHolderReadiness?: SandboxMacExtensionPlan["readiness"];
  workerRestartPending: boolean;
  /** What the boot gate decided for this process. `null` when boot has not run the gate (tests, or a host
   * that never called sandbox init); absence is not "off", so the renderer must not render it as such. */
  boot?: SandboxBootOutcomeView | null;
  /** Windows: which substrate carries shells and extensions this boot, and how strongly their egress is attributed. `null` off Windows, and on Windows when boot never ran the gate. */
  windowsSubstrate?: SandboxWindowsSubstrateInfo | null;
  /** Boot accepted the explicit Windows developer switch for a run without a release record. */
  windowsDeveloperUnconfined?: true;
  /** Boot verification for the macOS shell container. */
  containerShell?: SandboxContainerShellInfo;
  /** Linux, once the holder route is on: the holder canary's result for extensions and hooks. */
  containerHolder?: SandboxContainerHolderSupport;
  /** Windows: no sandboxed process can start this run because the container runtime root is unproved; set whatever the sandbox setting. */
  sandboxHomesUnavailable?: boolean;
  /** The shell sandbox as the chat input's permission card shows it. */
  shell: ShellSandboxStatusInfo;
  /** What the sandbox actually confines on this platform when active. */
  confines: SandboxConfinement;
}

/** Compute the per-platform confinement profile; a pure (no-I/O) mapping of `(platform, kind)` to what is confined. `kind` is authoritative: `"full"` means every
 * dimension is confined, `"partial"` means a known weaker profile, and `"none"` reports nothing confined. Unsupported platforms fail closed even if a non-none kind is passed. */
export function sandboxConfinementForPlatform(
  platform: NodeJS.Platform,
  kind: "full" | "partial" | "none",
): SandboxConfinement {
  if (kind === "none") {
    return { filesystem: false, process: false, network: false };
  }
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    return { filesystem: false, process: false, network: false };
  }
  if (kind === "full") {
    return { filesystem: true, process: true, network: true };
  }
  if (platform === "win32") {
    // Windows confines host filesystem access through account ACLs and egress through packet filters and the proxy.
    // Process isolation and separation between plugins are unavailable because all confined processes share the account.
    return { filesystem: true, process: false, network: true };
  }
  // Generic partial profile for any future non-Windows partial backend: filesystem + network may be present, but process isolation is not claimed.
  return { filesystem: true, process: false, network: true };
}
