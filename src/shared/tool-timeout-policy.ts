/** Timeouts are milliseconds internally; convert only model-facing shell and terminal waits to whole seconds. Local shell budgets may grow on retry, broker budgets remain capability-bounded, and executor cancellation must stop underlying work. */
import { SUBAGENT_MAX_ROUNDS_DEFAULT } from "./subagent-policy.js";
import { unansweredCardCloseMs } from "./unanswered-card-close.js";

/** Clamp timer delays to signed 32-bit range; larger setTimeout delays overflow to approximately immediate expiry instead of a longer deadline. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function resolveShellTimeoutMs(timeoutSeconds: number): number {
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new Error("Shell timeout must be a positive finite number");
  }
  return Math.min(MAX_TIMER_DELAY_MS - TOOL_TIMEOUT_POLICY.shellCeilingGraceMs, Math.ceil(timeoutSeconds * 1000));
}

/** The limit a container is started with. It cannot wait for a person, so it stays behind the host's clock by what questions may add. */
export function containerLimitBehindQuestions(limitMs: number, mayAsk: boolean): number {
  if (limitMs === 0 || !mayAsk) return limitMs;
  return Math.min(MAX_TIMER_DELAY_MS - TOOL_TIMEOUT_POLICY.shellCeilingGraceMs, limitMs + commandQuestionWaitMs());
}

/**
 * How long the connection questions of one command may stay open, added up. Where the person's setting closes an unanswered
 * card after some minutes, a command asks for at most 15 minutes in all and then works on. Where cards never close, neither
 * does a command's question: it waits until the person answers or stops the command. Read when the command starts.
 */
export function commandQuestionWaitMs(): number {
  return unansweredCardCloseMs() === 0 ? Infinity : TOOL_TIMEOUT_POLICY.commandQuestionWaitMs;
}

export const TOOL_TIMEOUT_POLICY = {
  shellDefaultMs: 120_000,
  projectGitQueryMs: 2_000,
  stageWorkspaceGitMs: 120_000,
  // Reserve host-owned handshake, receipt, cleanup, and outer-timer headroom beyond semantic shell time on every route.
  shellCeilingGraceMs: 31_000,
  containedHeadlessBackgroundDefaultMs: 30 * 60 * 1_000,
  containedHeadlessBackgroundMaxMs: 2 * 60 * 60 * 1_000,
  containedBackgroundStopWaitMs: 30_000,
  globalCeilingMs: 120_000,
  // A glob_files or list_files walk ends itself here, below their ceiling, and answers with what it found.
  fileWalkMs: 100_000,
  browserResumeWaitMs: 90_000,
  browserLayoutWakeMs: 3_000,
  browserChallengeProbeMs: 750,
  browserLayoutIdleGraceMs: 1_500,
  // Main-document readiness excludes time spent awaiting site admission, not subresource completion.
  browserNavigationReadyMs: 10_000,
  // Let committed pages expose useful content without waiting for ads or open streams.
  browserContentSettleMs: 1_500,
  browserWaitMaxMs: 30_000,
  browserFocusMaxMs: 3_000,
  browserFocusReleaseMs: 1_000,
  browserCodeMaxMs: 120_000,
  browserCodeStartupMs: 10_000,
  // Allow MXC admission and bootstrap before the worker-ready clock starts.
  browserCodeMxcLaunchMs: 30_000,
  // A conversation's standby browser code child, started ahead of its next script, ends after this long unused.
  browserCodeStandbyIdleMs: 30_000,
  browserEvalMs: 10_000,
  browserFetchMs: 15_000,
  // A browser download file helper that says nothing for this long (holding its folders, between copy progress lines, or ending
  // after its outcome or a stop) is killed and its step fails. Startup awaits the boot sweep under the same bound.
  // A copy reports after each 1 MiB chunk and syncs every 16 MiB; a single slow chunk or flush can reach the stall bound.
  browserDownloadHelperStallMs: 30_000,
  // A fresh local identity probe bounds synchronous remote authority checks.
  tailnetIdentityProbeMs: 5_000,
  tailnetPortHintMs: 2_000,
  tailnetOwnComputerRequestMs: 15_000,
  // The path-kind helper answers drive and Documents queries from the OS in milliseconds; this bound only ends a stalled start.
  windowsPathKindQueryMs: 15_000,
  // One step of a search index update runs beside the saves. A huge index may take long; expiry drops only that update.
  windowsSessionIndexStepMs: 120_000,
  // Confirming a missing admin policy file is a few lstat calls; a healthy boot spends about 50 ms on the whole approval-gate step, helper
  // round trip included. Past this bound the file counts as unreadable (fail closed), never as absent.
  adminPolicyAbsenceProbeMs: 5_000,
  windowsCorpCaLookupMs: 20_000,
  windowsDriveLocalityMs: 5_000,
  // A held shell run reports within this long of its stop request; past it the hold is released, which stops its whole job.
  windowsHoldStopMs: 15_000,
  // Cold native startup includes module loading, compilation and account-provider initialization before READY.
  windowsAclHostStartupMs: 120_000,
  // Bound each serial native-location ACL check so a stalled host releases queued admissions before the global ceiling.
  windowsAclRequestMs: 15_000,
  // A single synchronous create-only operation during desktop startup.
  windowsSessionFolderCreateMs: 3_000,
  // One bounded .git evidence walk in the resident inspection worker; expiry refuses the verified read.
  gitRepositoryInspectionMs: 30_000,
  gitWorkspaceProbeMs: 15_000,
  // Bound mount enumeration and local metadata inspection for a verified host read.
  verifiedReadInspectionMs: 5_000,
  // Bound policy delivery even when the container launcher never connects.
  mxcRequestTransportMs: 15_000,
  // Only a silent Windows launcher capability check may restart once, within its original deadline.
  mxcStaticProbeStallMs: 1_500,
  // Process start identity for shell ownership markers.
  mxcProcessStartMs: 5_000,
  // The canary uses a short native request deadline before the shell watchdog.
  mxcMacShellProbeMs: 5_000,
  // The canary's raw-IP measurement: three seconds per target inside this whole-probe budget, added to the canary's deadline.
  mxcRawIpProbeMs: 12_000,
  mxcMacShellStopMs: 12_000,
  mxcMacShellOutputDrainMs: 1_000,
  // A macOS holder must write its ready byte from inside the sandbox within this bound, or it is stopped and refused.
  mxcMacHolderStartMs: 10_000,
  // SIGTERM to a macOS holder's group, then SIGKILL after this grace.
  mxcMacHolderTermGraceMs: 2_000,
  // One label sweep of a macOS holder (two clean passes, at most 50), and the watcher's exit at quit.
  mxcMacHolderSweepMs: 2_000,
  // At a macOS holder's stop, the tail of its output may drain this long before Ave lets go of its streams.
  mxcMacHolderOutputDrainMs: 1_000,
  mxcLinuxShellProbeMs: 5_000,
  mxcLinuxShellProbeConnectionMs: 750,
  mxcLinuxShellStopMs: 2_000,
  // A Linux holder's ready byte must arrive within this bound from the gate's release, or the start is stopped and refused.
  mxcLinuxHolderStartMs: 10_000,
  // At a Linux holder's stop: how long its own pid has after its SIGTERM before Ave signals the outer bwrap.
  mxcLinuxHolderTermGraceMs: 2_000,
  // The boot canary's raw-IP probe: each target's deadline, and the bound on the whole prober inside the container.
  mxcLinuxRawIpTargetMs: 3_000,
  mxcLinuxRawIpProbeMs: 12_000,
  // A holder's own start must report its ready-frame evidence inside this bound, from supervisor start, or it is refused.
  mxcExtensionReadinessMs: 30_000,
  // A slow static host check can continue behind a pending desktop shell route.
  windowsHostCheckForegroundMs: 600,
  // How long a shell, hook or terminal command waits for the Windows container start check (about 8 s measured) before a retry refusal.
  windowsShellRouteSettleWaitMs: 15_000,
  // Includes native directory admission, container startup, and parser completion before an approval decision.
  windowsPowerShellPreCardParseMs: 3_000,
  // Cold container startup can outlast the default budget for a candidate literal variable read.
  windowsPowerShellVariableReadPreCardParseMs: 15_000,
  // Share the exact workload-identity handshake budget with the protocol.
  workloadBrokerPreEffectHandshakeMs: 15_000,
  // Receipt transport grace does not extend the operation deadline.
  workloadBrokerTransportGraceMs: 15_000,
  // Canonical-file semantic time excludes additive handshake and receipt phases.
  workloadBrokerFileOperationMs: 105_000,
  // Background cleanup adds handshake and receipt phases to descendant-drain time.
  workloadBrokerBackgroundCleanupEffectMs: 5_000,
  // The executor timer must strictly outlast the complete broker phase budget.
  workloadBrokerOuterGuardMs: 1_000,
  // Includes admission, source reading and decoder process lifetime.
  imagePreparationMs: 30_000,
  // Includes layout and PNG encoding for browser captures.
  browserCaptureMs: 10_000,
  // A timed-out readback may finish draining, but its image is never returned.
  browserCaptureDrainMs: 1_000,
  // A panel request must be acknowledged by its originating visible renderer.
  documentPanelAckMs: 10_000,
  // Optional document engine download, provenance checks and bounded native conversion.
  documentEngineInstallMs: 900_000,
  documentEngineVerificationMs: 120_000,
  // Bound the combined integrity checks for each managed engine process launch.
  documentEngineLaunchVerificationMs: 30_000,
  documentEngineDownloadStallMs: 30_000,
  documentEngineStartupMs: 30_000,
  documentEngineConversionMs: 60_000,
  // A forwarding client exits after the resident prints its receipt; this bounds delivery of that already-written line.
  documentEngineReceiptMs: 2_000,
  // terminal_run wait expiry returns a running block without stopping the command; keep the wait below executor ceiling and expose whole seconds.
  terminalRunWaitDefaultMs: 15_000,
  terminalRunWaitMaxMs: 100_000,
  pluginImportMs: 10_000,
  pluginFactoryMs: 10_000,
  // A sandboxed Windows plugin child starts and announces its listener.
  windowsPluginChildConnectMs: 30_000,
  // Spacing between independent container confirmations that ambiguous shell completions trigger; it doubles up to the maximum while no loss is confirmed.
  windowsContainerConfirmationMinIntervalMs: 60_000,
  windowsContainerConfirmationMaxIntervalMs: 900_000,
  windowsInferenceChildConnectMs: 30_000,
  // Let a completed child leave its launcher naturally before escalating to a managed tree kill.
  windowsInferenceLauncherExitGraceMs: 1_000,
  windowsInferenceLauncherPipeDrainMs: 1_000,
  // Includes the graceful exit, managed tree kill, pipe drain and HOME removal budget.
  windowsInferenceLauncherStopMs: 15_000,
  // The child listener outlasts the host's announce and connect deadline.
  windowsInferenceChildAcceptMs: 60_000,
  windowsInferenceChildHandshakeMs: 10_000,
  windowsInferenceTargetExitMs: 5_000,
  windowsInferenceRelayStopMs: 10_000,
  windowsMemoryBuildCancelMs: 10_000,
  pluginStartupDefaultMs: 10_000,
  pluginStartupMaxMs: 60_000,
  // Allow retiring generations to drain existing calls before shutdown aborts their scope.
  pluginRetirementDrainMs: 5_000,
  // The person's switch-off waits this long for open calls, then ends them and runs the stop hook.
  pluginSwitchOffCallWaitMs: 1_000,
  // Let stdin EOF cleanup finish before the host terminates a surviving child.
  pluginShutdownKillGraceMs: 1_000,
  // The reference child can exit independently of its blocked plugin loop.
  pluginChildHostLossMs: 2_000,
  pluginChildForceKillMs: 3_000,
  // A stdio-control worker must answer the host's hello before spawnWorker resolves; cold interpreter start on Windows included.
  workerControlHelloMs: 60_000,
  // UI-resource hooks run on the render path with a tighter deadline than tools; expiry yields no card.
  pluginUiResourceReadMs: 10_000,
  // A small subagent round budget still receives the wall-clock floor.
  subAgentCeilingFloorMs: 600_000,
  // Scale subagent wall clock by the per-round allowance, preserving the floor at the default budget.
  subAgentPerRoundAllowanceMs: 10_000,
  // hostFetch bounds each hop to response headers; the caller owns body consumption so large downloads are not mistaken for hangs.
  pluginFetchResponseCeilingMs: 60_000,
  mcpRequestDefaultMs: 60_000,
  // Allow escalation and a final exit report without consuming the shutdown budget.
  mcpStdioStopMs: 5_000,
  // Promote a still-running plugin call after this foreground wait.
  mcpTaskPromotionMs: 1_000,
  mcpRequestMaxMs: 120_000,
  networkFetchDefaultMs: 15_000,
  // Marketplace health checks and catalog fetches share this deadline.
  marketplaceHttpTimeoutMs: 15_000,
  // Reviewer HTTP transport deadlines are separate from model-work budgets.
  reviewerHttpTimeoutMs: 15_000,
  // Provider header and streaming-idle waits share this budget; generation-only gateways may legitimately stay silent beyond page-fetch deadlines.
  modelStreamIdleCeilingMs: 300_000,
  suggestedRepliesMs: 15_000,
  // The connection test of a decision model; a server on this computer may first load several gigabytes.
  decisionModelCheckMs: 60_000,
  /** Judging how hard a task is, before the turn starts; the user never waits longer for it. */
  orchestratorMs: 1_000,
  /** Checking one tool result, before the model reads it. */
  safetyFilterMs: 2_000,
  /** Finding the passage to show the person; the turn does not wait for it. */
  safetyFilterPassageMs: 10_000,
  // Permission-rationale model work is separate from normal tool execution and interactive user waits.
  rationaleGenerationMs: 15_000,
  skillMemoryReviewMs: 60_000,
  rationaleScopeReviewMs: 15_000,
  approvalGateUserWaitMs: 5 * 60 * 1000,
  // How long the connection questions of one command may stay open, added up. After that it asks nothing more and works on.
  commandQuestionWaitMs: 15 * 60 * 1000,
  // On shutdown-cleanup expiry, kill tracked children and exit; AVE_SHUTDOWN_CLEANUP_TIMEOUT_MS may override.
  // Shutdown must outlast background broker cleanup; an exhausted reserve leaves cleanup unproven and external workload release authoritative.
  shutdownCleanupMs: 60_000,
  // Bounded wait for POSIX process group exit.
  processTreeKillMs: 1_000,
  processGroupExitPollMs: 25,
  // Allow loaded Windows hosts enough time to enumerate and terminate process trees.
  windowsProcessTreeKillMs: 10_000,
  // Outlast the pinned PTY dependency's five-second console lookup and allow exit cleanup.
  windowsPtyShutdownMs: 6_000,
  // Emergency sweeps share one budget sized for a slow tree pass.
  windowsEmergencyProcessSweepMs: 10_000,
  // Give an ACP prompt cancellation time to acknowledge before closing transport.
  acpAbortGraceMs: 1_000,
  // Unreferenced polling retains detached groups until absence is observed.
  processGroupPollMs: 1_000,
  // Warn on surviving groups without expiring cancellation or shutdown ownership.
  processGroupRetentionWarningMs: 5 * 60 * 1000,
} as const;

/** A container holder's start deadline on the platform it runs on: the Windows ACL host, or a macOS holder's ready byte. */
export function containerHolderStartMs(platform: NodeJS.Platform = process.platform): number {
  if (platform === "linux") return TOOL_TIMEOUT_POLICY.mxcLinuxHolderStartMs;
  return platform === "darwin" ? TOOL_TIMEOUT_POLICY.mxcMacHolderStartMs : TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs;
}

/** Disposing a container holder: Windows' process-tree kill, or a macOS holder's group stop with its grace, the group
 * confirmation, the output drain and the label sweep (`seatbelt-holder-launch.ts`). */
export function containerHolderStopMs(platform: NodeJS.Platform = process.platform): number {
  // A Linux holder: its own TERM grace, bwrap's TERM before the group kill, and the resident set's confirmation.
  if (platform === "linux") {
    return TOOL_TIMEOUT_POLICY.mxcLinuxHolderTermGraceMs + TOOL_TIMEOUT_POLICY.mxcLinuxShellStopMs + TOOL_TIMEOUT_POLICY.processTreeKillMs;
  }
  return platform === "darwin"
    ? TOOL_TIMEOUT_POLICY.mxcMacHolderTermGraceMs + TOOL_TIMEOUT_POLICY.mxcMacHolderOutputDrainMs
      + TOOL_TIMEOUT_POLICY.processTreeKillMs + TOOL_TIMEOUT_POLICY.mxcMacHolderSweepMs
    : TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs;
}

/** Stopping a native plugin child: optional stop hook, stdin EOF grace, then owned process disposal. */
export function nativePluginChildStopBudgetMs(): number {
  return TOOL_TIMEOUT_POLICY.pluginStartupDefaultMs + TOOL_TIMEOUT_POLICY.pluginShutdownKillGraceMs
    + containerHolderStopMs();
}

/** Ending a plugin child that runs no stop hook of its own: stdin EOF grace, the force signal's delay, then its exit. */
export function pluginChildTerminationBudgetMs(): number {
  return TOOL_TIMEOUT_POLICY.pluginShutdownKillGraceMs + TOOL_TIMEOUT_POLICY.pluginChildForceKillMs
    + TOOL_TIMEOUT_POLICY.processTreeKillMs;
}

/** Constructing a native plugin child: native startup, the construct request (import plus factory), and, after a
 * refused bring-up, the disposal deadline, so a termination verified in time never becomes a factory timeout.
 * Row-2 admission also runs inside this budget: the egress lease and the holder's own start with its `mxcExtensionReadinessMs` (30 s) deadline. */
export function nativePluginChildFactoryBudgetMs(): number {
  return containerHolderStartMs() + TOOL_TIMEOUT_POLICY.pluginImportMs
    + TOOL_TIMEOUT_POLICY.pluginFactoryMs + containerHolderStopMs();
}

/** Broker wall clock adds handshake, terminal receipt, and post-effect host work to semantic effect time. */
export function resolveWorkloadBrokerInvocationBudgetMs(
  effectMs: number,
  postEffectMs = 0,
): number {
  if (!Number.isFinite(effectMs) || effectMs <= 0
      || !Number.isFinite(postEffectMs) || postEffectMs < 0) {
    throw new Error("Workload broker phase budgets must be finite and non-negative");
  }
  return TOOL_TIMEOUT_POLICY.workloadBrokerPreEffectHandshakeMs
    + effectMs
    + TOOL_TIMEOUT_POLICY.workloadBrokerTransportGraceMs
    + postEffectMs;
}

/** Executor ceiling that strictly contains every broker phase. */
export function resolveWorkloadBrokerExecutorCeilingMs(
  effectMs: number,
  postEffectMs = 0,
): number {
  return Math.min(
    MAX_TIMER_DELAY_MS,
    resolveWorkloadBrokerInvocationBudgetMs(effectMs, postEffectMs)
      + TOOL_TIMEOUT_POLICY.workloadBrokerOuterGuardMs,
  );
}

/** Unusable shutdown values fall through to the next source, never disable deadlines; clamp oversized values to the timer range. */
export function normalizeShutdownCleanupTimeoutMs(value: unknown): number | undefined {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.min(Math.floor(parsed), MAX_TIMER_DELAY_MS);
}

/** Scale subagent ceiling with its actual host-assigned round budget and enforce a finite floor. */
export function resolveSubAgentCeilingMs(configuredRounds: number): number {
  const rounds = Number.isFinite(configuredRounds) ? Math.floor(configuredRounds) : 0;
  return Math.max(
    TOOL_TIMEOUT_POLICY.subAgentCeilingFloorMs,
    rounds * TOOL_TIMEOUT_POLICY.subAgentPerRoundAllowanceMs,
  );
}

// Whole-second shell defaults must remain divisible by 1000 or the integer schema rejects its own default.
for (const key of ["shellDefaultMs", "terminalRunWaitDefaultMs", "terminalRunWaitMaxMs"] as const) {
  if (TOOL_TIMEOUT_POLICY[key] % 1000 !== 0) {
    throw new Error(
      `TOOL_TIMEOUT_POLICY.${key} (${TOOL_TIMEOUT_POLICY[key]}) must be divisible by 1000 — ` +
        "the bash/powershell and terminal_run schemas do `/ 1000` to expose seconds to the model, " +
        "and a non-divisible ms value yields a fractional default the integer schema rejects.",
    );
  }
}
if (TOOL_TIMEOUT_POLICY.terminalRunWaitMaxMs >= TOOL_TIMEOUT_POLICY.globalCeilingMs) {
  throw new Error("TOOL_TIMEOUT_POLICY.terminalRunWaitMaxMs must stay below globalCeilingMs");
}

// Pin the per-round allowance to the default budget/ceiling ratio so retuning cannot silently break their agreement.
if (
  TOOL_TIMEOUT_POLICY.subAgentPerRoundAllowanceMs * SUBAGENT_MAX_ROUNDS_DEFAULT
  !== TOOL_TIMEOUT_POLICY.subAgentCeilingFloorMs
) {
  throw new Error(
    "TOOL_TIMEOUT_POLICY.subAgentPerRoundAllowanceMs "
      + `(${TOOL_TIMEOUT_POLICY.subAgentPerRoundAllowanceMs}) × SUBAGENT_MAX_ROUNDS_DEFAULT `
      + `(${SUBAGENT_MAX_ROUNDS_DEFAULT}) must equal subAgentCeilingFloorMs `
      + `(${TOOL_TIMEOUT_POLICY.subAgentCeilingFloorMs}) — the per-round allowance is derived `
      + "from that pair, so the scaled ceiling must agree with the floor at the default budget.",
  );
}

if (
  resolveWorkloadBrokerExecutorCeilingMs(
    TOOL_TIMEOUT_POLICY.workloadBrokerBackgroundCleanupEffectMs,
  ) >= TOOL_TIMEOUT_POLICY.shutdownCleanupMs
) {
  throw new Error(
    "The default shutdown window must strictly contain a complete broker background cleanup request.",
  );
}

if (resolveWorkloadBrokerInvocationBudgetMs(
  TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs,
) <= TOOL_TIMEOUT_POLICY.globalCeilingMs) {
  throw new Error(
    "The workload broker invocation budget must include protocol phases outside the global effect ceiling.",
  );
}

if (
  TOOL_TIMEOUT_POLICY.workloadBrokerPreEffectHandshakeMs
    + TOOL_TIMEOUT_POLICY.workloadBrokerTransportGraceMs
    + TOOL_TIMEOUT_POLICY.workloadBrokerOuterGuardMs
  !== TOOL_TIMEOUT_POLICY.shellCeilingGraceMs
) {
  throw new Error(
    "The shell ceiling grace must equal all host-owned broker phases plus the outer guard.",
  );
}
