import type { ConversationShellRoute } from "../shared/conversation-shell-route.js";
import type { CommandRoute } from "../shared/agent-observation.js";
import { commandRouteOf } from "../shared/shell-execution-environment.js";
// Path-string ACL grants cannot make one-shot filesystem leases reparse-safe; until handle-bound/no-follow grants exist, the plain-host Windows route requires per-invocation consent.

import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { en } from "../i18n/messages/en.js";
import { containerPlatform } from "../shared/container-platform.js";
import type { DisposableSubstrate, SandboxCapability } from "./sandbox-capability.js";
import { acceptMeasuredContainerEgress, containerEgressProtocolCoverage, egressProtocolCoverageFor, type EgressProtocolCoverage, type SandboxConfinement, type SandboxStartFailureCause } from "../shared/sandbox-capability-info.js";
import { isRecord } from "../shared/is-record.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { isPowerShellStartupPinned } from "../shared/powershell-startup-policy.js";
import { ASK_EVERY_COMMAND_SUFFIX, EXACT_RULE_PASS_MARKER, requiresUnsandboxedShellAsk } from "../shared/unsandboxed-shell-ask.js";

export { exactRulePassesUnsandboxedShellAsk, requiresUnsandboxedShellAsk } from "../shared/unsandboxed-shell-ask.js";

export const HOST_SHELL_EXECUTION_PLAN_VERSION = "host-shell-execution-plan/v4" as const;

export type HostShellExecutionRequest = "default" | "host";

export type HostShellExecutionMode = "os-sandbox" | "plain" | "blocked";

// What confines the shell child: a runtime wrap, a per-command container, or no sandbox.
type HostShellSubstrate = "os-sandbox" | "mxc" | "none";

// Machine-readable, host-owned fallback state. Never derive authority from UI text.
export type HostShellFallbackReason =
  | "none"
  | "disabled-by-setting"
  | "disabled-for-conversation"
  | "platform-unsupported"
  | "git-bash-host"
  | "requested-sandbox-unavailable"
  | "active-sandbox-not-shell-contained"
  // Boot got no answer from the home privacy helper: every unconfined shell is denied until a restart.
  | "home-privacy-helper-unavailable"
  // The container start check is still running (tree U3): no route yet, so callers wait for it or refuse with a retry notice.
  | "sandbox-start-pending";

// Host packages whose installation restores the requested sandbox. Display only; no decision reads it.
type SandboxInstallHint = "bubblewrap";

const INSTALL_HINT_BY_CAUSE: Partial<Record<SandboxStartFailureCause, SandboxInstallHint>> = {
  "missing-bwrap": "bubblewrap",
};

export interface HostShellExecutionPlan {
  readonly version: typeof HOST_SHELL_EXECUTION_PLAN_VERSION;
  readonly platform: NodeJS.Platform;
  // Boot-sealed settings/env intent; never re-read from renderer settings.
  readonly requestedSandbox: boolean;
  // Explicit per-invocation request, separate from sandbox availability.
  readonly executionRequest: HostShellExecutionRequest;
  // Actual route selected before permission/reviewer processing.
  readonly mode: HostShellExecutionMode;
  // True only for the confined route this invocation will actually use.
  readonly sandboxed: boolean;
  // What confines the child when `mode` is `os-sandbox`; `none` otherwise.
  readonly substrate: HostShellSubstrate;
  readonly egressProtocolCoverage: EgressProtocolCoverage;
  // Honest capability of the child selected by this plan.
  readonly capability: SandboxCapability;
  readonly fallbackReason: HostShellFallbackReason;
  readonly bashInterpreter?: Readonly<import("../lib/shell-resolver.js").ResolvedShellCommand>;
  // True whenever this plain shell needs per-invocation host authorization before spawn, including explicit host requests and the no-confinement floor.
  readonly requiresExplicitUserApproval: boolean;
  // Stable identity for audit/cache consumers; contains no command or raw path.
  readonly identity: string;
  // Only on the requested-but-unavailable plan, and only when installing something restores the sandbox.
  readonly installHints?: readonly SandboxInstallHint[];
}

// The allowlist-only, serializable execution-plan view retained in audit data and shell result metadata. It deliberately excludes command arguments, directories, approval bindings, permits, nonces, HMACs, and free-form capability reasons.
export interface HostShellExecutionPlanAuditProjection {
  readonly version: typeof HOST_SHELL_EXECUTION_PLAN_VERSION;
  readonly identity: string;
  readonly route: CommandRoute;
  readonly platform: NodeJS.Platform;
  readonly requestedSandbox: boolean;
  // Explicit per-invocation request, separate from sandbox availability.
  readonly executionRequest: HostShellExecutionRequest;
  readonly mode: HostShellExecutionMode;
  // True only for the confined route this invocation will actually use.
  readonly sandboxed: boolean;
  readonly substrate: HostShellSubstrate;
  readonly fallbackReason: HostShellFallbackReason;
  readonly requiresExplicitUserApproval: boolean;
  readonly capability: Readonly<{
    kind: SandboxCapability["kind"];
    confidence: SandboxCapability["confidence"];
    platform: NodeJS.Platform;
    confines?: Readonly<SandboxConfinement>;
  }>;
  readonly installHints?: readonly SandboxInstallHint[];
}

const auditProjections = new WeakMap<
  HostShellExecutionPlan,
  HostShellExecutionPlanAuditProjection
>();
const issuedAuditProjections = new WeakSet<HostShellExecutionPlanAuditProjection>();

// Return the single immutable, public-safe projection for an issued plan. A WeakMap keeps the result identity stable through approval, audit, and the native shell result without retaining completed invocation plans.
export function getHostShellExecutionPlanAuditProjection(
  plan: HostShellExecutionPlan,
): HostShellExecutionPlanAuditProjection {
  const existing = auditProjections.get(plan);
  if (existing !== undefined) return existing;

  const confines = plan.capability.confines === undefined
    ? undefined
    : Object.freeze({ ...plan.capability.confines });
  const projection = Object.freeze({
    version: plan.version,
    identity: plan.identity,
    route: Object.freeze(commandRouteOf(plan)),
    platform: plan.platform,
    requestedSandbox: plan.requestedSandbox,
    executionRequest: plan.executionRequest,
    mode: plan.mode,
    sandboxed: plan.sandboxed,
    substrate: plan.substrate,
    fallbackReason: plan.fallbackReason,
    requiresExplicitUserApproval: plan.requiresExplicitUserApproval,
    capability: Object.freeze({
      kind: plan.capability.kind,
      confidence: plan.capability.confidence,
      platform: plan.capability.platform,
      ...(confines === undefined ? {} : { confines }),
    }),
    ...(plan.installHints === undefined ? {} : { installHints: plan.installHints }),
  });
  issuedAuditProjections.add(projection);
  auditProjections.set(plan, projection);
  return projection;
}

// Accept only an allowlist projection issued by this module. Approval payloads remain in-process until IPC serialization, so object identity gives the host a stronger boundary than trusting a structural lookalike with extra fields.
export function isIssuedHostShellExecutionPlanAuditProjection(
  projection: unknown,
): projection is HostShellExecutionPlanAuditProjection {
  return typeof projection === "object" &&
    projection !== null &&
    issuedAuditProjections.has(projection as HostShellExecutionPlanAuditProjection);
}

// Stable approval/reviewer-cache partition for a host shell execution plan. This deliberately hashes the complete renderer-safe projection instead of relying on HostShellExecutionPlan.identity alone. Requested intent, the actual sandboxed route and confinement dimensions must all partition approvals and reviewer verdicts.
export function getHostShellExecutionPlanCacheIdentity(
  projection: Omit<HostShellExecutionPlanAuditProjection, "route">,
): string {
  // Keep this explicit, ordered shape rather than relying on object insertion order. Every authority-relevant projection field participates, including the distinction between an omitted legacy `confines` value and all-false.
  const canonicalProjection = JSON.stringify({
    capability: {
      confidence: projection.capability.confidence,
      confines: projection.capability.confines === undefined
        ? null
        : {
            filesystem: projection.capability.confines.filesystem,
            network: projection.capability.confines.network,
            process: projection.capability.confines.process,
          },
      kind: projection.capability.kind,
      platform: projection.capability.platform,
    },
    fallbackReason: projection.fallbackReason,
    identity: projection.identity,
    // Omitted from the JSON when absent, so plans without hints keep their identity.
    installHints: projection.installHints,
    mode: projection.mode,
    sandboxed: projection.sandboxed,
    substrate: projection.substrate,
    platform: projection.platform,
    requestedSandbox: projection.requestedSandbox,
    executionRequest: projection.executionRequest,
    requiresExplicitUserApproval: projection.requiresExplicitUserApproval,
    version: projection.version,
  });
  return "host-shell-execution-plan-cache/v4:" +
    sha256Hex(canonicalProjection);
}

const NO_CONFINEMENT: Readonly<SandboxConfinement> = Object.freeze({
  filesystem: false,
  process: false,
  network: false,
});

function freezeCapability(capability: SandboxCapability): SandboxCapability {
  const confines = capability.confines === undefined
    ? undefined
    : Object.freeze({ ...capability.confines });
  return Object.freeze({
    ...capability,
    ...(confines === undefined ? {} : { confines }),
  });
}

function noneCapability(platform: NodeJS.Platform, reason: string): SandboxCapability {
  return Object.freeze({
    kind: "none" as const,
    confidence: "verified" as const,
    platform,
    reason,
    confines: NO_CONFINEMENT,
  });
}

function hasShellContainment(capability: SandboxCapability): boolean {
  if (capability.kind !== "os-sandbox" || capability.confidence !== "verified") return false;
  return capability.confines?.filesystem === true &&
    capability.confines.process === true && capability.confines.network === true;
}

interface WindowsGitBashHostInputs {
  platform: NodeJS.Platform;
  requestedSandbox: boolean;
  activeCapability: SandboxCapability;
  // `mxc` only when that route is live and provides activeCapability. Omission selects the sandbox wrap.
  shellSubstrate?: "os-sandbox" | "mxc" | "none";
  bashInterpreter?: HostShellExecutionPlan["bashInterpreter"];
}

export function usesWindowsGitBashHost(input: WindowsGitBashHostInputs): input is WindowsGitBashHostInputs & {
  bashInterpreter: NonNullable<HostShellExecutionPlan["bashInterpreter"]>;
} {
  return input.platform === "win32" && input.requestedSandbox && input.shellSubstrate === "mxc" &&
    hasShellContainment(input.activeCapability) && input.bashInterpreter?.windowsFlavor === "msys";
}

// Build the immutable plan once per invocation, after final tool category/input are known and before permission routing. It intentionally does not attempt Windows ACL grants or a sandbox wrapper for the Plan-B branch.
export function buildHostShellExecutionPlan(input: WindowsGitBashHostInputs & {
  // The container route's coverage as this boot measured it (Windows MXC probe, POSIX canary). It counts only through
  // `acceptMeasuredContainerEgress` for this platform's own backend; absent or rejected means unmeasured: `unknown` raw IP.
  measuredContainerEgress?: EgressProtocolCoverage;
  executionMode?: HostShellExecutionRequest;
  conversationRoute?: ConversationShellRoute;
  // Boot could not establish Ave home privacy (any category but helper-unavailable, which `unconfinedShellDenied` blocks): every plain host shell
  // then needs a human ask for every command.
  unavailableSandboxRequiresAsk?: boolean;
  // Why boot could not start the requested sandbox; read only for the unavailable plan's install hints.
  unavailableCauses?: readonly SandboxStartFailureCause[];
  // Boot got no answer from the home privacy helper: every route above that would run unconfined is blocked instead, so no approval runs it.
  unconfinedShellDenied?: boolean;
  // Boot published a positive Ave home privacy result. Only then may an exact saved rule pass the no-confinement floor (decision tree, "No-confinement floor"); absent means unverified.
  homePrivacyVerified?: boolean;
  // The container start check that decides the shell route has not settled.
  shellStartPending?: boolean;
}): HostShellExecutionPlan {
  const blocked = input.unconfinedShellDenied === true ? HOME_PRIVACY_HELPER_UNAVAILABLE_SHELL_DENIAL
    : input.shellStartPending === true ? SANDBOX_START_PENDING_SHELL_DENIAL : undefined;
  if (blocked !== undefined) {
    const route = buildHostShellExecutionPlan({ ...input, unconfinedShellDenied: false, shellStartPending: false });
    if (route.sandboxed) return route;
    const fallbackReason: HostShellFallbackReason = blocked.code;
    return Object.freeze({
      version: HOST_SHELL_EXECUTION_PLAN_VERSION,
      platform: route.platform,
      requestedSandbox: route.requestedSandbox,
      executionRequest: route.executionRequest,
      mode: "blocked" as const,
      sandboxed: false,
      substrate: "none" as const,
      egressProtocolCoverage: egressProtocolCoverageFor("none"),
      capability: noneCapability(route.platform, blocked.reason),
      fallbackReason,
      requiresExplicitUserApproval: false,
      identity: `${HOST_SHELL_EXECUTION_PLAN_VERSION}:${route.platform}:${route.executionRequest === "host" ? "explicit-host" : "default"}:${fallbackReason}`,
    });
  }
  const shellSubstrate = input.shellSubstrate ?? "os-sandbox";
  const container = shellSubstrate === "mxc" ? containerPlatform(input.platform) : undefined;
  if (shellSubstrate === "mxc" && container === undefined) {
    throw new Error(`No container backend exists on ${input.platform}`);
  }
  const executionRequest = input.executionMode ?? "default";
  if (executionRequest !== "default" && executionRequest !== "host") {
    throw new Error("Invalid host shell execution request");
  }
  const requestedSandbox = input.requestedSandbox;
  const askEveryCommand = input.unavailableSandboxRequiresAsk === true;
  const noConfinementAskSuffix = (input.homePrivacyVerified === true && !askEveryCommand ? EXACT_RULE_PASS_MARKER : "") + ASK_EVERY_COMMAND_SUFFIX;

  if (usesWindowsGitBashHost(input)) {
    const fallbackReason = "git-bash-host";
    return Object.freeze({
      version: HOST_SHELL_EXECUTION_PLAN_VERSION,
      platform: input.platform,
      requestedSandbox,
      executionRequest,
      mode: "plain" as const,
      sandboxed: false,
      substrate: "none" as const,
      egressProtocolCoverage: egressProtocolCoverageFor("none"),
      capability: noneCapability(input.platform, "The selected Bash interpreter cannot start in the Windows container."),
      fallbackReason,
      bashInterpreter: Object.freeze({ ...input.bashInterpreter }),
      requiresExplicitUserApproval: true,
      identity: `${HOST_SHELL_EXECUTION_PLAN_VERSION}:win32:${executionRequest}:${fallbackReason}${noConfinementAskSuffix}`,
    });
  }

  const forcedAsk = askEveryCommand || (requestedSandbox && (shellSubstrate === "none" || !hasShellContainment(input.activeCapability)));
  if (executionRequest === "host") {
    return Object.freeze({
      version: HOST_SHELL_EXECUTION_PLAN_VERSION,
      platform: input.platform,
      requestedSandbox,
      executionRequest,
      mode: "plain" as const,
      sandboxed: false,
      substrate: "none" as const,
      egressProtocolCoverage: egressProtocolCoverageFor("none"),
      capability: noneCapability(input.platform, "Explicit host execution runs as the current user without OS confinement."),
      fallbackReason: "none" as const,
      requiresExplicitUserApproval: true,
      identity: HOST_SHELL_EXECUTION_PLAN_VERSION + ":" + input.platform + ":explicit-host" + (forcedAsk ? noConfinementAskSuffix : ""),
    });
  }

  if (input.conversationRoute === "host" && (input.platform === "darwin" || input.platform === "linux")) {
    const fallbackReason = "disabled-for-conversation";
    return Object.freeze({
      version: HOST_SHELL_EXECUTION_PLAN_VERSION,
      platform: input.platform,
      requestedSandbox,
      executionRequest,
      mode: "plain" as const,
      sandboxed: false,
      substrate: "none" as const,
      egressProtocolCoverage: egressProtocolCoverageFor("none"),
      capability: noneCapability(input.platform, "Isolation is disabled for this conversation."),
      fallbackReason,
      requiresExplicitUserApproval: forcedAsk,
      identity: `${HOST_SHELL_EXECUTION_PLAN_VERSION}:${input.platform}:${fallbackReason}${forcedAsk ? noConfinementAskSuffix : ""}`,
    });
  }

  if (!requestedSandbox) {
    const fallbackReason: HostShellFallbackReason =
      input.platform === "darwin" || input.platform === "linux" || input.platform === "win32"
        ? "disabled-by-setting" : "platform-unsupported";
    return Object.freeze({
      version: HOST_SHELL_EXECUTION_PLAN_VERSION,
      platform: input.platform,
      requestedSandbox,
      executionRequest,
      mode: "plain" as const,
      sandboxed: false,
      substrate: "none" as const,
      egressProtocolCoverage: egressProtocolCoverageFor("none"),
      capability: noneCapability(input.platform, "The OS shell sandbox is disabled for this host."),
      fallbackReason,
      // Worker-only confinement can publish a home privacy failure with the shell scope off; that plain child asks every command too.
      requiresExplicitUserApproval: askEveryCommand,
      identity: HOST_SHELL_EXECUTION_PLAN_VERSION + ":" + input.platform + ":" + fallbackReason + (askEveryCommand ? noConfinementAskSuffix : ""),
    });
  }

  if (shellSubstrate === "none" || !hasShellContainment(input.activeCapability)) {
    const missing = input.activeCapability.kind === "none";
    const fallbackReason: HostShellFallbackReason = missing
      ? "requested-sandbox-unavailable"
      : "active-sandbox-not-shell-contained";
    const capability = noneCapability(input.platform, missing
      ? "The requested OS sandbox is unavailable, so this shell will run without OS isolation until it is restored."
      : "The active OS sandbox does not prove containment for this shell.");
    const installHints = missing
      ? [...new Set((input.unavailableCauses ?? []).flatMap((cause) => INSTALL_HINT_BY_CAUSE[cause] ?? []))]
      : [];
    return Object.freeze({
      version: HOST_SHELL_EXECUTION_PLAN_VERSION,
      platform: input.platform,
      requestedSandbox,
      executionRequest,
      mode: "plain" as const,
      sandboxed: false,
      substrate: "none" as const,
      egressProtocolCoverage: egressProtocolCoverageFor("none"),
      capability,
      fallbackReason,
      requiresExplicitUserApproval: true,
      identity: HOST_SHELL_EXECUTION_PLAN_VERSION + ":" + input.platform + ":" + fallbackReason + noConfinementAskSuffix,
      ...(installHints.length === 0 ? {} : { installHints: Object.freeze(installHints) }),
    });
  }

  const capability = freezeCapability(input.activeCapability);
  return Object.freeze({
    version: HOST_SHELL_EXECUTION_PLAN_VERSION,
    platform: input.platform,
    requestedSandbox,
    executionRequest,
    mode: "os-sandbox" as const,
    sandboxed: true,
    substrate: shellSubstrate,
    egressProtocolCoverage: container === undefined
      ? egressProtocolCoverageFor(shellSubstrate)
      : acceptMeasuredContainerEgress(input.platform, container.backend, input.measuredContainerEgress)
        ?? containerEgressProtocolCoverage(container.backend),
    capability,
    fallbackReason: "none" as const,
    requiresExplicitUserApproval: false,
    identity: HOST_SHELL_EXECUTION_PLAN_VERSION + ":" + input.platform + ":" + shellSubstrate,
  });
}

// The restart notice a "home-privacy-helper-unavailable" plan carries.
export const HOME_PRIVACY_HELPER_UNAVAILABLE_SHELL_DENIAL = Object.freeze({
  code: "home-privacy-helper-unavailable",
  reason: en["shellExecution.homePrivacyHelperUnavailable"],
} as const);

export const SANDBOX_START_PENDING_SHELL_DENIAL = Object.freeze({
  code: "sandbox-start-pending",
  reason: en["shellExecution.sandboxStartPending"],
} as const);

// The deny a blocked plan carries to every consumer: shells, hooks, terminal commands and their tool results.
export function blockedShellPlanDenial(plan: Pick<HostShellExecutionPlan, "mode" | "fallbackReason"> | undefined):
  typeof HOME_PRIVACY_HELPER_UNAVAILABLE_SHELL_DENIAL | typeof SANDBOX_START_PENDING_SHELL_DENIAL | undefined {
  if (plan?.mode !== "blocked") return undefined;
  return plan.fallbackReason === "home-privacy-helper-unavailable" ? HOME_PRIVACY_HELPER_UNAVAILABLE_SHELL_DENIAL
    : plan.fallbackReason === "sandbox-start-pending" ? SANDBOX_START_PENDING_SHELL_DENIAL : undefined;
}

// An unpinned native parser needs one-shot authority before startup. Existing
// explicit-host and partial-sandbox gates remain independent of startup proof.
// A plan marked for the unverifiable Ave home boundary (including shell scope off) needs the same one-shot authority.
export function isOrdinaryHostShellPlan(plan: HostShellExecutionPlan | undefined): plan is HostShellExecutionPlan {
  return plan?.mode === "plain" && !requiresUnsandboxedShellAsk(plan) &&
    (plan.executionRequest === "host" ||
      plan.fallbackReason === "disabled-by-setting" ||
      plan.fallbackReason === "disabled-for-conversation");
}

export function requiresExplicitHostShellApproval(plan: HostShellExecutionPlan, toolName?: string): boolean {
  return (plan.mode === "plain" && toolName === "powershell" && !isPowerShellStartupPinned(plan.platform, plan)) || (plan.mode === "plain" &&
    (plan.executionRequest === "host" || plan.requestedSandbox === true) &&
    plan.capability.kind === "none" &&
    plan.requiresExplicitUserApproval === true) || requiresUnsandboxedShellAsk(plan);
}

// Schema-relevant input normalization shared by the host approval surface and the final native shell permit. It lives in this leaf module (which imports neither approval-gate nor the permit module) so the two host boundaries never form a runtime cycle through their shared parser.
export interface ParsedHostShellExecutionInput {
  readonly command: string;
  readonly cwd: string | undefined;
  readonly timeoutSeconds: number;
  readonly executionMode: HostShellExecutionRequest;
  readonly justification: string | undefined;
  readonly runInBackground: boolean;
}

// Normalize exactly the execution-relevant subset shared by BashTool and PowerShellTool. Undefined means the value cannot represent a native spawn.
export function parseHostShellExecutionInput(
  input: unknown,
): ParsedHostShellExecutionInput | undefined {
  if (!isRecord(input) || typeof input.command !== "string" || input.command.length === 0) {
    return undefined;
  }
  const executionMode = input.executionMode ?? "default";
  if (executionMode !== "default" && executionMode !== "host") return undefined;
  const justification = input.justification;
  if (justification !== undefined && typeof justification !== "string") return undefined;
  const runInBackground = input.run_in_background ?? false;
  if (typeof runInBackground !== "boolean") return undefined;
  if (executionMode === "host" && (!justification?.trim() || runInBackground)) return undefined;
  const cwd = input.cwd;
  if (cwd !== undefined && typeof cwd !== "string") return undefined;
  const timeoutSeconds = input.timeoutSeconds ??
    TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000;
  // Type sanity only: a deadline must exist and be a positive integer, but it has no upper bound — a retry after a timeout escalates the budget, and the permit must not refuse the spawn that retry asks for.
  if (
    typeof timeoutSeconds !== "number" ||
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 1
  ) {
    return undefined;
  }
  return Object.freeze({ command: input.command, cwd, timeoutSeconds, executionMode, justification, runInBackground });
}

// Only the actual host-shell confinement plan establishes proxy-limited egress.
// A broker guest has its own network policy and cannot inherit this authority.
export { isWindowsContainerShell } from "../shared/container-platform.js";

export function isConfinedHostShellExecution(
  plan: HostShellExecutionPlan | undefined,
  disposableSubstrate: DisposableSubstrate | undefined,
): boolean {
  return disposableSubstrate === undefined && plan?.sandboxed === true && plan.mode === "os-sandbox"
    && (plan.substrate === "os-sandbox" || plan.substrate === "mxc");
}
