import { closedSecretNotices } from "../permissions/unattended-secret-files.js";
import { nobodyToAsk, startedOnCommandLine } from "../shared/turn-start.js";
import { turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { isHostExitAbort } from "../shared/host-exit-abort.js";
import { isPathAllowed } from "../permissions/allowed-directories.js";
import { runUnattendedGitLine, type UnattendedGitRun } from "./unattended-git.js";
import { BASH_COMMAND_HELP } from "./bash-help.js";
import { onDemandBuiltins } from "./on-demand-builtins.js";
import { MAX_OUTPUT_CHARS, ShellOutputTail } from "./shell-output-tail.js";
import { hostExecutable } from "../main/host-resources.js";
import { proveLocalShellExecutable, sameShellExecutable } from "../permissions/rules/windows-shell-executable.js";
import { assertWindowsNativeInvocationCurrent, holdWindowsNativeInvocation, windowsNativeInvocationFor, type WindowsNativeInvocation } from "../permissions/windows-native-invocation.js";
import { discoverEnclosingRepository, type EnclosingRepositoryGrant } from "../permissions/enclosing-repository-discovery.js";
import { ConversationShellRouteChangedError } from "../permissions/host-shell-execution-plan-issuance.js";
import { inspectPowerShellPermissionPaths, mayDiscardToPowerShellNull, POWERSHELL_PROVIDER_VARIABLE_REASON, powerShellProviderVariable, readPowerShellTextCommands, refusedPowerShellProgram } from "../permissions/rules/powershell-exfiltration.js";
import { redactTerminalOutput, redactTerminalText } from "../observation/terminal-adapter.js";
import { TERMINAL_OBSERVATION_LIMITS } from "../shared/agent-observation.js";
import { gitChildTrace, gitShNotStarted } from "../sandbox/git-sh-not-started.js";
import { installedRuntimeNotStartedNote, resolveShellPathRuntimes, type ShellPathRuntimes } from "../sandbox/contained-path-runtime.js";
import type { CommandNotRunReason, CommandRoute } from "../shared/agent-observation.js";
import { currentAgentObservationIdentity, requireObservedCommandRoute } from "./agent-observation-context.js";
import { raceWithAbort } from "../shared/abortable-deadline.js";
import { refreshRemoteControllerBoundToSession, isRemoteControllerBoundToSession } from "../shared/chat-origin.js";
import { attachSandboxBlock, sandboxBlockForResult, issueFilesystemSandboxBlock } from "../shared/sandbox-block.js";
import { openCommandClock, runWithCeiling, type ToolApprovalWait } from "./executor-ceiling.js";
import type {
  ToolOutputArtifactInfo,
  ToolOutputCapture,
} from "../shared/tool-output-artifact.js";
import { MAX_TOOL_RESULT_ARTIFACT_BYTES, normalizeToolOutputArtifactInfo } from "../shared/tool-output-artifact.js";
import { isUnicodeBoundary, readBoundedTextWindow, TOOL_RESULT_WIRE_PREVIEW_CHARS } from "../shared/bounded-tool-output.js";
import type { ConversationShellTask, ShellTask, ShellTaskAction, ShellTaskActionResult, ShellTaskEndReason } from "../shared/shell-tasks.js";
import { SHELL_TASK_OUTPUT_PREVIEW_CHARS } from "../shared/shell-tasks.js";
import { createDlpSafeUuid } from "../shared/dlp-safe-id.js";
import { isValidSessionId } from "../shared/session-id.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createLogger, logger } from "../lib/logger.js";
import { beginShellCommandObservation, type AgentTerminalObservationLease, type ObservedCommandExit, type ObservedCommandOutcome } from "./agent-terminal-observation.js";
import { errorMessage } from "../shared/error-message.js";
import { redactHomePathsInText } from "../audit/dlp-filter.js";
import { scrubDiagnosticSecrets } from "../shared/dlp.js";
import { checkWindowsWorkbookAccess, hostScriptInvocationReadPaths, isWindowsWorkbookScript, WINDOWS_WORKBOOK_LITERAL_REQUIRED } from "../main/host-script-runtime.js";
import { WINDOWS_WORKBOOK_IDENTITY_ENV } from "../shared/xlsx-edit.js";
import { raceWithTimeout } from "../shared/abortable-deadline.js";
import { win32SystemBinary, windowsSystemRoot } from "../shared/windows-system-path.js";
/**
 * Host shell tool family: the `bash` and `powershell` execution tools, the
 * session-scoped background-shell registry, and the `bash_output` /
 * `bash_kill` tools that read from and stop shells `bash` started in the
 * background. The two shell dialects share one authorization preamble shape
 * (§691 plan sealing + one-shot fallback permit), one output-formatting
 * contract, and one spawn skeleton; colocating them keeps those in lockstep.
 *
 * Portions (the bash tool sections below) adapted from OpenHarness (MIT License)
 * https://github.com/HKUDS/OpenHarness/blob/main/src/openharness/tools/bash_tool.py
 * Copyright (c) 2025 OpenHarness Contributors
 */

import { spawn, type ChildProcess, type ChildProcessByStdio, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { isAbsolute, resolve as pathResolve, win32 as win32Path } from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";

import { spawnWindowsJobProcess, withWindowsJobImage } from "../main/windows-job-launcher.js";
import { t } from "../i18n/index.js";
import { type HeldWindowsPolicy, type HeldWindowsRun, type WindowsHoldVerdict, windowsPathKey } from "../shared/windows-path-facts.js";
import {
  createDynamicTool,
  ZodTool,
  type Tool,
  type ToolCategory,
  type ToolExecutionContext,
  type ToolExecutionResult,
} from "./base.js";
import { buildHostShellChildEnv, buildSafeChildEnv, isolatedShellNpmEnv } from "./safe-env.js";
import { assertPreparedShellAvailable, preparedWaitingShell, type ReservedShell, holdPreparedWindowsNativeImages, prepareShellInvocation, matchesPreparedShellInvocation, preparedShellFacts, preparedShellToolUseId, preparedShellCommand, preparedShellCwdProbe, bindPreparedShellExecutableReadPaths, preparedShellExecutableReadPaths, disposePreparedShellInvocation, claimPreparedShellInvocation, transferPreparedShellInvocation, type PreparedShellInvocation } from "./prepared-shell-invocation.js";
import { POWER_SHELL_AST_PARSER, containedPowerShellAstParser, normalizePowerShellAstSummary, type PowerShellArgument, type PowerShellAstSummary } from "./powershell-ast.js";
import { resolveShellFilesystemPath } from "../shared/shell-filesystem-path.js";
import { powerShellProviderPathReadings } from "../shared/shell-native-path.js";
import { codeArgumentPlaces, codeNamesKeptFile } from "../permissions/rules/project-work.js";
import { bindsPowerShellProviderPaths } from "../permissions/rules/powershell-command-policy.js";
import { withLocalityDecision, withLookupsSharedOnce, withSharedLookups } from "../shared/local-path-io.js";
import {
  isDefinitePowerShellRecursion,
  isPowerShellParameterPrefix,
  isPowerShellRecursionParameter,
  isPowerShellSwitchEnabled,
  POWERSHELL_RECURSIVE_TRAVERSAL_REASON,
} from "../shared/powershell-recursive-traversal.js";
import { getPolicyHome } from "../shared/policy-home.js";
import { getCachedBashInterpreter, hostPathForShellPath, shellPathForHostPath, shellQuote } from "../lib/shell-resolver.js";
import { ShellCwdProbeFilter, type ShellCwdProbe } from "./shell-cwd-probe.js";
import { createShellExecutableGuard, markShellExecutableRefusal, SHELL_EXECUTABLE_REFUSAL_MESSAGE } from "./shell-executable-guard.js";
import { clearShellSessionCwd, recordShellSessionCwd } from "./shell-session-cwd.js";
import { queryWindowsOemCodePage } from "../main/windows-paths/path-kind-launcher.js";
import { cmdRunText, cmdTextCommands, isWindowsProgramSwitch } from "../shared/windows-native-command-operands.js";
import { isWindowsNativeHost } from "../shared/windows-native-host.js";
import { resolveOemLabel } from "./windows-output-decoder.js";
import { WindowsOutputTranscript } from "./windows-output-transcript.js";
import { createLiveOutputStream, toolOutputProgressFromMetadata, type ToolOutputProgressSink } from "./tool-output-progress.js";
import {
  createShellPathCanonicalizer,
  findResolvedShellPathViolation,
  findShellPathPolicyViolation,
  isGitSshRepository,
  isNetworkUrlOperand,
  isNonPathColonOperand,
  nativeArchiveWriteTargets,
  type FolderListings,
  findProgramTextViolation,
  isWindowsProgramText,
  nativeNameParts,
  protectedFilesFound,
  wildcardFilePattern,
  type ShellPathPolicyViolation,
} from "./shell-path-policy.js";
export type { PowerShellAstSummary } from "./powershell-ast.js";
import { createSandboxProcessHome } from "../permissions/sandbox-process-home.js";
import { preparePowerShellLaunch, retainPowerShellLaunchUntilExit } from "./powershell-launch.js";
import { createPowerShellParserResponse, writePowerShellParserText, type PowerShellParserResponse } from "./powershell-parser-response.js";
import { containedCommandLengthRefusal } from "./contained-command-length.js";
import { hasVerifiedHostRead, holdVerifiedShellInputs, verifiedShellEnvironment, verifiedShellExecution, verifiedShellLaunchRefusal, verifiedShellRequiresResultCheck, verifiedShellResultRefusal, type VerifiedShellCommand, type VerifiedShellIdentity } from "../permissions/verified-shell-command.js";
import { resolveTrustedPowerShellExecutable } from "../shared/powershell-executable.js";
import { adoptOfferedWindowsInstallation } from "../shared/verified-executable.js";
import { isPowerShellStartupPinned, POWERSHELL_STARTUP_UNPROVEN_REASON } from "../shared/powershell-startup-policy.js";
import {
  validateShellWorkingDirectory,
} from "./shell-path-policy.js";
import { closedFilesNamedByCommand, heldFolderNotices, mayTellTranslated, ruleClosingFolder, rulesBehindRefusals, unfinishedLookUpNotices, savedRulesNotHeldReason, type SavedFileDenies } from "../permissions/rules/scoped-rule-matcher.js";
import { absentGitMarkerNote, annotateWithSandboxViolations, getBuiltinShellReadPolicy, getDefaultSensitiveWriteDenyPaths, getUserReadDenies, runWithSandboxWritePreflight, userReadDenyCovering } from "../permissions/os-sandbox.js";
import { canonicalizePathForMatch, createSensitivePathMatcher, protectedControlEntryFor } from "../permissions/sensitive-paths.js";
import { createAveHomeBoundarySnapshot } from "../permissions/ave-home-boundary-snapshot.js";
import { mayParseFromWorkingDirectory, parserContainerRules } from "./parser-container-rules.js";
import { openEgressInvocation, type ShellEgressContext } from "../permissions/egress-invocations.js";
import { isWindowsPathAtOrUnder, mayIndicateMxcShellStartupFailure, mxcLauncherBackendCause, MXC_BASH_UNAVAILABLE_MESSAGE, MxcProtectedReadCoverageError, type MxcProtectedReadScan, parseMxcLauncherBackendError, powerShellMxcCommandLine } from "../permissions/mxc-windows.js";
import { recheckParserStart, recheckWindowsContainerBackendAfterShellFailure, type WindowsBackendObservation } from "../permissions/windows-confinement-evidence.js";
import { prepareMxcPosixShellLaunch, type WaitingPosixShell } from "./mxc-posix-shell-launch.js";
import { isReleasableCommand } from "../permissions/mxc-extension-protocol.js";
import { MxcCwdChangedError } from "../permissions/mxc-shell-supervisor-client.js";
import { isSeatbeltProfileTooLarge } from "../permissions/seatbelt-profile.js";
import { MxcRuntimeRootError, MxcRuntimeRootRemovedError, MxcRuntimeRootUnsupportedFilesystemError } from "../permissions/mxc-runtime-root.js";
import type { PrivateReadGrant } from "../permissions/sandbox-home-registry.js";
import { observeMxcShellFilesystem, prepareMxcShellLaunch, type MxcParserPreparationStage, type MxcShellLaunch, type MxcShellPreparationStage } from "./mxc-shell-launch.js";
import { deferWatchedReceipt } from "../permissions/windows-watched-rows.js";
import { createContainedShellLifecycle, WaitingShellLostError } from "./contained-shell-lifecycle.js";
import { buildMandatorySandboxWritePolicy, createSandboxWriteTest, SANDBOX_LOADER_ENTRIES, SANDBOX_NAMED_ENTRIES } from "../permissions/sandbox-write-policy.js";
import { captureEffectNoApprover, currentEffectGateContext } from "../permissions/effect-enforcement.js";
import { currentToolExecutionCwd } from "./execution-context.js";
import {
  getHostShellExecutionPlan,
  isIssuedHostShellExecutionPlan,
  detectMxcShellCapability,
  isShellSandboxRequestedAtBoot,
  isWindowsShellRoutePending,
  type SandboxCapability,
} from "../permissions/sandbox-capability.js";
import {
  getHostShellExecutionPlanAuditProjection,
  blockedShellPlanDenial,
  isWindowsContainerShell,
  requiresExplicitHostShellApproval,
  usesWindowsGitBashHost,
  type HostShellExecutionPlan,
} from "../permissions/host-shell-execution-plan.js";
import {
  consumeExecutionGrantForBuiltinToolInvocation,
  consumeExecutionGrantForShellInvocation,
  disposableGrantRelaxesPathPolicy,
} from "../permissions/execution-router.js";
import {
  canonicalizeHostShellAllowedDirectories,
  consumeHostShellExecutionPermitForSpawn,
  HOST_SHELL_AUTHORIZATION_REVOKED_ERROR,
  resolveHostShellWorkingDirectory,
  withHostShellExecutionHandoff,
  holdHostShellSpawnDirectory,
  hostShellPermitDirectoryIdentity,
  HostShellDirectoryHoldError,
  HeadlessHostRuleRequiredError,
  assertHostShellSpawnDirectory,
  assertHostShellSpawnDirectoryCurrent,
  type HostShellSpawnAuthorization,
  type HostShellSpawnDirectoryHold,
} from "../permissions/host-shell-execution-permit.js";
import { admitMxcGitDiscoveryProject } from "../permissions/mxc-git-discovery.js";
import { captureShellWorkingDirectoryIdentity, matchesShellWorkingDirectoryIdentity, type ShellWorkingDirectoryIdentity } from "../permissions/shell-working-directory-identity.js";
import { withWindowsShellDirectory } from "../permissions/admitted-obligation.js";
import { withSharedWindowsPathFacts, withWindowsRuntimePathFacts } from "../shared/windows-boot-path-facts.js";
import { hostShellWorkingDirectoryPrelude } from "./host-shell-cwd-guard.js";
import { attachHostShellControlChannel, authorizeShellStart, hostShellGrantAuthorizer } from "./host-shell-control-channel.js";
import { spawnWithImageHold } from "./shell-image-hold.js";
import { containerShellAllowedDirectories, deriveSandboxWritePaths } from "../permissions/sandbox-write-jail.js";
import { linkedWorktreeGitReads } from "../permissions/linked-worktree-gitdir.js";
import { UnattendedShellIsolationError, unattendedShellProfileOf } from "../permissions/unattended-lane-registry.js";
import { commandQuestionWaitMs, containerLimitBehindQuestions, resolveShellTimeoutMs, TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import {
  assertManagedChildProcessAdmissionOpen,
  forceKillManagedChildProcess,
  trackManagedChildProcess,
} from "../main/managed-child-processes.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import type {
  BrokeredWorkloadCapability,
  BrokeredWorkloadExecutionResult,
  WorkloadBackgroundActor,
  WorkloadBackgroundParent,
  WorkloadToolCorrelationAuthority,
} from "../workload/runtime.js";
import { isWorkloadBrokerActive } from "../workload/runtime.js";
import type { ApprovalMemoryScope } from "../shared/permissions-events.js";
import { hostPlatform } from "../shared/platform.js";
import {
  WORKLOAD_BROKER_LIMITS,
  type WorkloadBrokerSuccessResults,
} from "../workload/protocol.js";

type PipedChild = ChildProcessByStdio<null, Readable, Readable>;
type ManagedPowerShellChild = ChildProcessByStdio<Writable | null, Readable, Readable>;

// Output-formatting contract shared verbatim by both shell dialects.
const OUTPUT_CAP = 12_000;
const TERMINAL_TAB_HINT = "The user can open this command in a terminal tab.";
const TRUNCATION_MARKER = "\n...[truncated]...";
const shellTaskLog = createLogger("shell-tasks");

function shellTaskOutputPreview(output: string | ShellOutputTail, truncated: boolean, includeOutput: boolean, completion?: string): Pick<ShellTask, "output" | "outputTruncated" | "hasOutput"> {
  const suffix = completion === undefined ? "" : `\n${completion}`;
  const length = output.length + suffix.length;
  const hasOutput = length > 0;
  const masked = hasOutput && includeOutput ? redactTerminalOutput((typeof output === "string" ? output : output.read()) + suffix) : "";
  return { output: masked.slice(-SHELL_TASK_OUTPUT_PREVIEW_CHARS),
    outputTruncated: truncated || length > SHELL_TASK_OUTPUT_PREVIEW_CHARS,
    ...(hasOutput && !includeOutput ? { hasOutput: true } : {}) };
}

function maskShellTaskCommand(command: string): string {
  return redactTerminalText(command, TERMINAL_OBSERVATION_LIMITS.maxCommandChars);
}

function formatOutput(raw: string, captureTruncated = false): string {
  const text = raw.replace(/\r\n/g, "\n").trim();
  if (text.length === 0) return captureTruncated ? TRUNCATION_MARKER.trimStart() : "(no output)";
  if (text.length > OUTPUT_CAP || captureTruncated) {
    const end = isUnicodeBoundary(text, OUTPUT_CAP) ? OUTPUT_CAP : OUTPUT_CAP - 1;
    return text.slice(0, end) + TRUNCATION_MARKER;
  }
  return text;
}

interface ShellCompletion {
  code: number | null;
  signal: NodeJS.Signals | null;
}

function shellProcessOutcome(child: ChildProcess | undefined, refusal: CommandNotRunReason, exit: ObservedCommandExit): ObservedCommandOutcome {
  if (child?.pid === undefined) return { kind: "not-run", reason: exit.status === "cancelled" ? "cancelled-before-start" : refusal };
  return { kind: "ran", ...exit };
}

type HostShellControl = ReturnType<typeof attachHostShellControlChannel>;

function hostProcessOutcome(child: ChildProcess | undefined, control: HostShellControl | undefined, exit: ObservedCommandExit): ObservedCommandOutcome {
  return control?.rejected ? { kind: "not-run", reason: "denied" } : shellProcessOutcome(child, "denied", exit);
}

function observedShellExit(exitCode: number | null, signal: NodeJS.Signals | null,
  lifetime: { aborted: boolean; timedOut: boolean }, failed: boolean): ObservedCommandExit {
  return { exitCode, status: lifetime.aborted ? "cancelled" : lifetime.timedOut || signal !== null || failed ? "failed" : undefined,
    timedOut: lifetime.timedOut ? true : undefined, signal: signal ?? undefined };
}

/** Observations started while a checked shell result is pending ({@link checkedShellResult}); their output is released only with that result. */
const shellObservations = new AsyncLocalStorage<{ held: boolean; attemptedObservation: boolean; leases: AgentTerminalObservationLease[] }>();

function startShellObservation(command: string, cwd: string, token?: string) {
  const scope = shellObservations.getStore();
  if (scope) scope.attemptedObservation = true;
  const observation = beginShellCommandObservation({ command, cwd,
    ...(scope?.held ? { outputAvailability: "on-completion" as const, outputHeld: true as const } : {}) });
  if (observation) scope?.leases.push(observation);
  if (token !== undefined) observation?.bindEgress(token);
  return observation;
}

function consumeShellExecutionRoute(input: {
  context: ToolExecutionContext;
  legacyPlan: HostShellExecutionPlan;
  toolName: "bash" | "powershell";
  command: string;
  cwd: string;
  timeoutSeconds: number;
  background: boolean;
}) {
  if (input.context.executionRouteGrant === undefined) return null;
  return consumeExecutionGrantForShellInvocation({
    grant: input.context.executionRouteGrant,
    legacyPlan: input.legacyPlan,
    toolName: input.toolName,
    command: input.command,
    cwd: input.cwd,
    timeoutSeconds: input.timeoutSeconds,
    background: input.background,
  });
}

type WorkloadRuntime = typeof import("../workload/runtime.js");

interface BrokeredShellAuthority {
  readonly runtime: WorkloadRuntime;
  readonly capability: BrokeredWorkloadCapability;
  readonly correlationAuthority: WorkloadToolCorrelationAuthority;
}

/**
 * An active broker launch is exclusive. Once configured, a missing disposable
 * grant, a cwd binding mismatch, or handshake failure must never degrade to a
 * local child on the host that owns the broker socket.
 */
async function acquireBrokeredShellAuthority(
  executionAuthority: ReturnType<typeof consumeShellExecutionRoute>,
  requestedGrant: ToolExecutionContext["executionRouteGrant"],
): Promise<BrokeredShellAuthority | null> {
  const runtime = await import("../workload/runtime.js");
  if (executionAuthority?.disposableAuthority === "workload-broker") {
    if (
      executionAuthority.route !== "disposable-container" ||
      executionAuthority.brokeredWorkloadCapability === undefined ||
      executionAuthority.workloadCorrelationAuthority === undefined ||
      !runtime.isWorkloadBrokerActive()
    ) {
      throw new Error("workload-broker:grant-binding-unavailable");
    }
    return Object.freeze({
      runtime,
      capability: executionAuthority.brokeredWorkloadCapability,
      correlationAuthority: executionAuthority.workloadCorrelationAuthority!,
    });
  }
  if (
    runtime.isWorkloadBrokerActive() ||
    requestedGrant?.disposableAuthority === "workload-broker"
  ) {
    throw new Error("workload-broker:disposable-grant-required");
  }
  return null;
}

function brokerFailureResult(error: unknown): ToolExecutionResult {
  const reason = error instanceof Error ? error.message : "workload-broker:unexpected-failure";
  return {
    output: `Workload broker refused execution (${reason}).`,
    isError: true,
    metadata: {
      source: "workload-broker",
      executionTransport: "workload-broker",
      sandboxed: true,
      isolation: "disposable-container",
    },
  };
}

/** Termination belongs in shell content, which every provider receives. */
function formatShellCompletion(output: string, empty: boolean, completion: ShellCompletion): string {
  if (completion.code === 0 && completion.signal === null) return output;
  const cause = completion.signal !== null
    ? `terminated by signal ${completion.signal}`
    : completion.code !== null
      ? `exited with code ${completion.code}`
      : "failed with no reported exit code or signal";
  return empty ? `Shell command ${cause} without output.` : `Shell command ${cause}.\n${output}`;
}

/** The job launcher's verdict on a held run, kept outside the command's output: the reason a lost or unconfirmed hold
 * fails the run, or the notice that background processes were stopped when an ordinary run ended. */
function cwdPinCompletion(pin: WindowsHoldVerdict | undefined, stoppedEarly: boolean): { text: string; metadata?: Record<string, true> } | undefined {
  if (pin === undefined) return undefined;
  if (pin.kind === "lost") return { text: t("shellExecution.cwdPinLost"), metadata: { cwdPinLost: true } };
  if (pin.kind !== "ok") return { text: t("shellExecution.cwdPinUnconfirmed"), metadata: { cwdPinUnconfirmed: true } };
  return pin.stopped && !stoppedEarly ? { text: t("shellExecution.cwdPinStoppedBackground") } : undefined;
}

/** The notice ends the output and is also carried as `notice`, which a reader that cuts the output keeps whole.
 * `stoppedEarly`: the run was cancelled or timed out, so its own result already says it was stopped. */
function withCwdPinOutcome<T extends { output: string; isError: boolean; metadata?: Record<string, unknown> }>(result: T, pin: WindowsHoldVerdict | undefined, stoppedEarly = false): T & { notice?: string } {
  const completion = cwdPinCompletion(pin, stoppedEarly);
  if (completion === undefined) return result;
  const noted = { ...result, output: `${result.output}\n${completion.text}`, notice: completion.text };
  return completion.metadata === undefined ? noted : { ...noted, isError: true, metadata: { ...result.metadata, ...completion.metadata } };
}

const failedPin = (pin: WindowsHoldVerdict | undefined): boolean => pin !== undefined && pin.kind !== "ok";

function heldCommandExit(child: ChildProcess, pin: WindowsHoldVerdict): ShellCompletion {
  return pin.kind === "ok" ? { code: child.exitCode, signal: child.signalCode } : { code: null, signal: null };
}

function commandExitMetadata(code: number | null, pin: WindowsHoldVerdict | undefined): { returncode?: number | null } {
  return failedPin(pin) ? {} : { returncode: code };
}

/** Keep a bounded UTF-8 prefix while continuing to drain both child pipes. */
type BoundOutputCaptureFactory = () => ToolOutputCapture;

function captureFactoryFromContext(ctx: ToolExecutionContext): BoundOutputCaptureFactory | undefined {
  const factory = ctx.metadata.toolOutputCaptureFactory;
  return typeof factory === "function" ? factory as BoundOutputCaptureFactory : undefined;
}

let windowsOemLabel: string | undefined;
let windowsOemLookup: Promise<string | undefined> | undefined;

function prefetchShellOemLabel(): Promise<string | undefined> | undefined {
  if (!isWindowsNativeHost()) return undefined;
  windowsOemLookup ??= Promise.resolve().then(queryWindowsOemCodePage).then((page) => {
    windowsOemLabel = resolveOemLabel(() => page ?? 0);
    return windowsOemLabel;
  }, () => undefined);
  return windowsOemLookup;
}

interface OutputCollectorOptions {
  readonly captureFactory?: BoundOutputCaptureFactory;
  readonly cwdProbe?: Pick<ShellCwdProbe, "start" | "end">;
  /** Display-only live output; the formatted result stays bounded. */
  readonly progress?: ToolOutputProgressSink;
  readonly retainForHandoff?: boolean;
  readonly observation?: AgentTerminalObservationLease;
}

function createOutputCollector(child: Pick<PipedChild, "stdout" | "stderr">, options: OutputCollectorOptions = {}) {
  const factory = options.captureFactory;
  const cwdProbe = options.cwdProbe;
  // Four bytes cover any UTF-8 code point. The display cap remains in UTF-16
  // characters; raw whitespace also counts against this capture budget.
  const buffer = Buffer.alloc(OUTPUT_CAP * 4);
  const oemLookup = process.platform === "win32" ? prefetchShellOemLabel() : undefined;
  const native = oemLookup === undefined ? undefined : new WindowsOutputTranscript(() => windowsOemLabel,
    factory ? MAX_TOOL_RESULT_ARTIFACT_BYTES : options.retainForHandoff ? MAX_OUTPUT_CHARS * 4 : buffer.length, buffer.length);
  let size = 0;
  let truncated = false;
  let capture: ToolOutputCapture | undefined;
  let finalized = false;
  let paused = false;
  let backgroundOutput: ((chunk: string) => void) | undefined;
  const handoff = new ShellOutputTail();
  const handoffStdoutDecoder = new StringDecoder("utf8");
  const handoffStderrDecoder = new StringDecoder("utf8");
  const observationDecoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  let observationFinished = false;
  let nativeFinish: Promise<Record<string, unknown>> | undefined;
  let nativePreview: string | undefined;
  let resolveBackgroundReplay: ((replay: BackgroundOutputReplay | undefined) => void) | undefined;
  const backgroundReplay = native && options.retainForHandoff
    ? new Promise<BackgroundOutputReplay | undefined>((resolve) => { resolveBackgroundReplay = resolve; })
    : undefined;
  const observe = (stream: "stdout" | "stderr", chunk: Buffer): void => {
    if (observationFinished || !options.observation) return;
    const text = observationDecoders[stream].write(chunk);
    if (text.length > 0) options.observation.write(text);
  };
  const retainHandoffOutput = (decoded: string): void => {
    if (!options.retainForHandoff) return;
    handoff.append(decoded);
  };
  // The probe reports on stderr; its bytes never reach the display buffer,
  // the output artifact, or live progress.
  const probeFilter = cwdProbe === undefined ? undefined : new ShellCwdProbeFilter(cwdProbe);
  const live = options.progress === undefined ? undefined : createLiveOutputStream(options.progress);
  const append = (chunk: Buffer): void => {
    if (!capture || capture.append(chunk) || paused) return;
    paused = true;
    child.stdout.pause();
    child.stderr.pause();
    void capture.waitForDrain().then(() => {
      paused = false;
      if (!finalized) {
        child.stdout.resume();
        child.stderr.resume();
      }
    });
  };
  const collect = (chunk: Buffer): void => {
    if (finalized || chunk.length === 0) return;
    // Reserve only when output can exceed the bounded display. The prefix
    // accumulated before reservation is replayed once, in observed order.
    if (!capture && factory && size + chunk.length > OUTPUT_CAP) {
      capture = factory();
      if (backgroundOutput) capture.retainForShellTask?.();
      if (size > 0) append(buffer.subarray(0, size));
    }
    append(chunk);
    const retained = Math.min(chunk.length, buffer.length - size);
    if (retained > 0) chunk.copy(buffer, size, 0, retained);
    size += retained;
    if (retained < chunk.length) truncated = true;
  };
  const sendText = (text: string): void => {
    if (!observationFinished && text.length > 0) options.observation?.write(text);
    if (backgroundOutput) backgroundOutput(text);
    else {
      retainHandoffOutput(text);
      live?.writeText(text);
    }
  };
  const collectNative = (stream: "stdout" | "stderr", chunk: Buffer): void => {
    if (!native || finalized || chunk.length === 0) return;
    const text = native.write(stream, chunk);
    if (!capture && factory && native.length > OUTPUT_CAP) {
      capture = factory();
      if (backgroundOutput) capture.retainForShellTask?.();
    }
    sendText(text);
  };
  const collectStderrBytes = (chunk: Buffer): void => {
    if (native) { collectNative("stderr", chunk); return; }
    observe("stderr", chunk);
    collect(chunk);
    if (chunk.length > 0) live?.write("stderr", chunk);
  };
  return {
    collect(chunk: Buffer): void {
      if (native) { collectNative("stdout", chunk); return; }
      observe("stdout", chunk);
      if (backgroundOutput) {
        backgroundOutput(handoffStdoutDecoder.write(chunk));
        collect(chunk);
        return;
      }
      if (finalized) return;
      retainHandoffOutput(handoffStdoutDecoder.write(chunk));
      collect(chunk);
      live?.write("stdout", chunk);
    },
    collectStderr(chunk: Buffer): void {
      if (native) {
        if (!finalized) collectNative("stderr", probeFilter === undefined ? chunk : probeFilter.push(chunk));
        return;
      }
      if (backgroundOutput) {
        const filtered = probeFilter === undefined ? chunk : probeFilter.push(chunk);
        observe("stderr", filtered);
        backgroundOutput(handoffStderrDecoder.write(filtered));
        collect(filtered);
        return;
      }
      if (finalized) return;
      const filtered = probeFilter === undefined ? chunk : probeFilter.push(chunk);
      retainHandoffOutput(handoffStderrDecoder.write(filtered));
      collectStderrBytes(filtered);
    },
    async finish(interrupted: boolean): Promise<Record<string, unknown>> {
      if (native && oemLookup) {
        nativeFinish ??= (async () => {
          try {
            if (probeFilter && !finalized) collectNative("stderr", probeFilter.flush());
            sendText(native.end());
            live?.close();
            finalized = true;
            await native.resolveEncoding(oemLookup);
            nativePreview = native.text(buffer.length);
            resolveBackgroundReplay?.(native.switched ? native.backgroundTail(MAX_OUTPUT_CHARS) : undefined);
            return capture ? { outputArtifact: await native.publish(capture, interrupted) } : {};
          } finally {
            resolveBackgroundReplay?.(undefined);
            native.dispose();
          }
        })();
        return nativeFinish;
      }
      if (probeFilter !== undefined && !finalized && !backgroundOutput) collectStderrBytes(probeFilter.flush());
      live?.close();
      finalized = true;
      return capture ? { outputArtifact: await capture.finish(interrupted) } : {};
    },
    handOffOutput(sink: (chunk: string) => void): void {
      backgroundOutput = sink;
      live?.close();
      // Finalizing a foreground artifact must not leave the continuing pipes paused.
      child.stdout.resume();
      child.stderr.resume();
    },
    finishBackground(): void {
      if (native) {
        if (probeFilter && !finalized) collectNative("stderr", probeFilter.flush());
        sendText(native.end());
        backgroundOutput = undefined;
        return;
      }
      if (backgroundOutput) {
        if (probeFilter) {
          const rest = probeFilter.flush();
          observe("stderr", rest);
          backgroundOutput(handoffStderrDecoder.write(rest));
          collect(rest);
        }
        backgroundOutput(handoffStdoutDecoder.end());
        backgroundOutput(handoffStderrDecoder.end());
      }
      backgroundOutput = undefined;
    },
    retainCaptureForShellTask(): void { capture?.retainForShellTask?.(); },
    outputCapture(): ToolOutputCapture | undefined { return capture; },
    finishObservation(outcome: ObservedCommandOutcome): void {
      if (observationFinished) return;
      observationFinished = true;
      if (!options.observation) return;
      const rest = native?.end() ?? (observationDecoders.stdout.end() + observationDecoders.stderr.end());
      if (rest.length > 0) options.observation.write(rest);
      options.observation.finish(outcome);
    },
    backgroundReplay,
    abandonCapture(): void { capture?.abandon?.(); },
    handoff,
    handoffPreview(includeOutput: boolean) {
      return shellTaskOutputPreview(handoff, handoff.start > 0, includeOutput);
    },
    /** The shell's final directory as it reported it, when the probe completed. */
    reportedCwd(): string | undefined {
      return probeFilter?.reportedCwd;
    },
    format(completion?: ShellCompletion): string {
      const prefix = buffer.subarray(0, size);
      // An incomplete final code point belongs to the discarded suffix.
      const text = nativePreview ?? native?.text(buffer.length) ?? (truncated ? new StringDecoder("utf8").write(prefix) : prefix.toString("utf8"));
      const clipped = native ? native.isTruncated(buffer.length) : truncated;
      const output = formatOutput(text, clipped);
      return completion === undefined ? output : formatShellCompletion(output, text.trim().length === 0 && !clipped, completion);
    },
  };
}

export { createOutputCollector as _createOutputCollectorForTest };

/** Checked output cannot be validated while its child may still read metadata. */
function checkedShellClose(child: ChildProcess, required: boolean, held?: HeldWindowsRun): Promise<void> | undefined {
  // A held run's verdict follows its close, or stands in for one that never comes.
  return required ? new Promise((resolve) => { child.once("close", () => resolve()); void held?.verdict.then(() => resolve()); }) : undefined;
}

/** A held run publishes nothing before its launcher's verdict: stop, close and a started child's error all wait for it.
 * A launcher that never started ran nothing, so it ends as the route's spawn failure carrying that verdict.
 * Any other run settles on the first of them. */
function onShellEnd(
  child: ChildProcess, lifetime: { stopped: Promise<void> }, held: HeldWindowsRun | undefined,
  finish: (code: number | null, signal: NodeJS.Signals | null, pin?: WindowsHoldVerdict) => Promise<void>,
  failed: (err: Error, pin?: WindowsHoldVerdict) => void, fault: (err: unknown) => void,
): void {
  if (held !== undefined) {
    let unstarted: Error | undefined;
    child.once("error", (err) => { if (child.pid === undefined) unstarted = err; });
    void held.verdict.then((pin) => {
      if (unstarted !== undefined) return failed(unstarted, pin);
      const { code, signal } = heldCommandExit(child, pin);
      return finish(code, signal, pin);
    }).catch(fault);
    return;
  }
  void lifetime.stopped.then(() => finish(child.exitCode, null)).catch(fault);
  child.once("close", (code, signal) => { void finish(code, signal).catch(fault); });
  child.on("error", failed);
}

/** What the result says about a host nobody answered for or was asked about: most programs do not print why their connection was refused. */
function unansweredNotice(host: string, why: "person" | "wait-used-up"): string {
  return why === "person" ? t("sandboxPolicy.connectionUnanswered", { host })
    : t("sandboxPolicy.connectionWaitUsedUp", { host, minutes: TOOL_TIMEOUT_POLICY.commandQuestionWaitMs / 60_000 });
}

/** Own the deadline and cancellation subscription until the child settles. */
function watchShellLifetime(
  child: ChildProcess,
  timeoutSeconds: number,
  signal?: AbortSignal,
  abortSandbox?: () => void,
  held?: HeldWindowsRun,
  { clock } = openCommandClock(),
) {
  let timedOut = false;
  let aborted = false;
  let termination: void | Promise<void>;
  let notifyStopped: () => void;
  const stopped = new Promise<void>((resolve) => { notifyStopped = resolve; });
  const stop = (): void => {
    abortSandbox?.();
    // A held run is asked to stop and answers with its verdict within the stop deadline; a kill would end its launcher unheard.
    if (held !== undefined) termination = held.stop().then(() => {});
    else {
      termination = forceKillManagedChildProcess(child, timedOut ? "shell-timeout" : "shell-cancelled");
      // An exited root can leave inherited pipes open in a detached descendant.
      // Interruption releases our pipe ends and settles without waiting for close.
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
    if (termination) void termination.then(() => notifyStopped());
    else notifyStopped();
  };
  const cancel = (): void => {
    if (timedOut || aborted) return;
    aborted = true;
    stop();
  };
  const limit = clock.limit(resolveShellTimeoutMs(timeoutSeconds), () => {
    if (aborted) return;
    timedOut = true;
    stop();
  }, commandQuestionWaitMs());
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  return {
    stopped,
    get termination() { return termination; },
    get timedOut() { return timedOut; },
    get aborted() { return aborted; },
    releaseSignal(): void { signal?.removeEventListener("abort", cancel); },
    dispose(): void {
      limit.stop();
      signal?.removeEventListener("abort", cancel);
    },
    output(text: string): string {
      return aborted ? `Shell command cancelled.\n${text}` : text;
    },
    metadata(): { aborted?: true } {
      return aborted ? { aborted: true } : {};
    },
  };
}

const SHELL_DEFAULT_TIMEOUT_SECONDS = TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000;
const shellTimeoutValueSchema = z.number().int().min(1)
  .describe(
    "Seconds to wait before the command is killed. Positive integer; defaults to " +
    `${TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000}. Start with the default and only pass a ` +
    "larger value when a previous call timed out. Brokered disposable workloads accept at most " +
    `${WORKLOAD_BROKER_LIMITS.maximumTimeoutMs / 1000} seconds; local execution has no schema maximum.`,
  );

const shellTimeoutSchema = shellTimeoutValueSchema.default(SHELL_DEFAULT_TIMEOUT_SECONDS);

/**
 * Session-scoped registry for background shell processes started by the `bash`
 * tool with `run_in_background: true`. Mirrors the module-singleton shape of
 * {@link ../main/managed-child-processes.js} (which this also registers each
 * child with, so background shells are force-killed on app quit).
 *
 * Isolation: every entry is tagged with the `sessionId` that started it, and
 * `bash_output` / `bash_kill` reject a `shellId` that belongs to a different
 * session. Shell ids are unguessable UUIDs, so the session tag is defense in
 * depth on top of an already-unforgeable handle.
 *
 * Output model: stdout and stderr are appended to a single combined buffer in
 * arrival order, retaining the newest {@link MAX_OUTPUT_CHARS} characters in memory.
 * `truncated` latches true — so the read cursor is never invalidated and
 * incremental reads stay correct.
 */
export { MAX_OUTPUT_CHARS };
const BROKER_BACKGROUND_KILL_TIMEOUT_MS =
  TOOL_TIMEOUT_POLICY.workloadBrokerBackgroundCleanupEffectMs;
/**
 * A background command must reach its broker-owned deadline while the exact
 * capability is still live, with enough time left for a fresh handshake and
 * a bounded terminal cleanup request. This prevents an accepted command from
 * predictably outliving the only authority that can terminate it.
 */
const BROKER_BACKGROUND_LIFETIME_GUARD_MS =
  (2 * WORKLOAD_BROKER_LIMITS.handshakeTimeoutMs) +
  BROKER_BACKGROUND_KILL_TIMEOUT_MS +
  TOOL_TIMEOUT_POLICY.workloadBrokerTransportGraceMs;
/** Terminal statuses a background shell can settle into. */
type BackgroundShellStatus = "running" | "exited" | "killed" | "failed";
type BackgroundShellWaitFor = z.infer<typeof backgroundOutputWaitForSchema>;

interface BackgroundShellSpill {
  capture: ToolOutputCapture;
  artifact: ToolOutputArtifactInfo;
  unread: { start: number; end: number }[];
}

function backgroundShellSpill(capture: ToolOutputCapture, artifact: ToolOutputArtifactInfo): BackgroundShellSpill {
  return { capture, artifact, unread: artifact.capturedChars > 0 ? [{ start: 0, end: artifact.capturedChars }] : [] };
}

interface BackgroundShellEntry {
  releaseOwner?: () => void;
  shellId: string;
  sessionId: string;
  command: string;
  contained?: ContainedBackgroundShell;
  nativeExitVerified?: boolean;
  cleanupVerified?: boolean;
  terminal?: ContainedBackgroundExit;
  endedBy?: ShellTaskEndReason;
  status: BackgroundShellStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  output: ShellOutputTail;
  spill?: BackgroundShellSpill;
  outputSettled?: boolean;
  awaitingOutputReplay?: boolean;
  abandonSpill?: () => void;
  writeSpill?: (text: string) => void;
  outputTruncated: boolean;
  readCursor: number;
  startedAt: string;
  stopTracking: (() => void) | undefined;
  terminate: () => void;
  waiters: Set<() => void>;
  observation?: AgentTerminalObservationLease;
  /** A held run stays running until its launcher's verdict, which is kept here, outside the output. */
  held?: HeldWindowsRun;
  stopRequested: boolean;
  pin?: WindowsHoldVerdict;
  /** Resolves when the entry leaves "running". */
  settled: Promise<void>;
  /** A reader has been given the terminal state, and with it the verdict's notice. */
  delivered: boolean;
}

interface ContainedBackgroundExit {
  status: Exclude<BackgroundShellStatus, "running">;
  exitCode: number | null;
  cleanupUnverified: boolean;
  nativeExitVerified?: boolean;
  startRefused?: boolean;
  routeChanged?: boolean;
  endedBy?: ShellTaskEndReason;
  completion?: string;
  metadata?: Record<string, unknown>;
}

interface ContainedBackgroundShell {
  ownerSignal?: AbortSignal;
  sessionId: string;
  command: string;
  cwd: string;
  route?: CommandRoute;
  startedAt: string;
  completion: Promise<ContainedBackgroundExit>;
  stop: () => void;
  retryStop?: () => Promise<boolean>;
  checkBackend?: () => void;
  outputCapture?: () => ToolOutputCapture | undefined;
  initialOutput: string | ShellOutputTail;
  outputStart: number;
}

interface BackgroundShellReadResult {
  shellId: string;
  status: BackgroundShellStatus;
  exitCode?: number | null;
  signal?: string | null;
  /** New output since the previous read (advances the cursor). */
  output: string;
  skipped?: number;
  spillAvailable?: true;
  /** True when output fell outside the retained tail. */
  truncated: boolean;
  command: string;
  workloadStatus?: WorkloadBrokerSuccessResults["shell.kill"]["status"] | "running";
  completion?: string;
  isError?: boolean;
  metadata?: Record<string, unknown>;
  /** Set by `kill` on a held run that is still stopping: its state once the launcher's verdict is in. */
  final?: Promise<BackgroundShellReadResult>;
}

interface BrokerBackgroundShellEntry {
  releaseOwner?: () => void;
  readonly shellId: string;
  readonly sessionId: string;
  readonly command: string;
  readonly executionId: string;
  readonly capability: BrokeredWorkloadCapability;
  readonly parent: WorkloadBackgroundParent;
  offset: number;
  status: BackgroundShellStatus;
  exitCode: number | null;
  signal: string | null;
  truncated: boolean;
  capturedChars: number;
  terminalReceipt?: Record<string, unknown>;
  workloadStatus?: WorkloadBrokerSuccessResults["shell.kill"]["status"];
  completion?: string;
  isError?: boolean;
  observation?: AgentTerminalObservationLease;
}

type BrokerSessionCleanupState = "pending" | "complete" | "cleanup-unproven";

interface BrokerBackgroundCleanupOutcome {
  readonly shellId: string;
  readonly executionId: string;
  readonly state: Exclude<BrokerSessionCleanupState, "pending">;
  readonly ownedResourcesZero: boolean;
  readonly requiresExternalRelease: boolean;
  readonly workloadStatus?: WorkloadBrokerSuccessResults["shell.kill"]["status"];
  readonly receipt?: Readonly<Record<string, unknown>>;
  readonly failure?: string;
}

interface BrokerSessionCleanupReport {
  readonly sessionId: string;
  readonly state: BrokerSessionCleanupState;
  readonly requested: number;
  readonly settled: number;
  readonly pending: number;
  readonly cleanupUnproven: number;
  readonly outcomes: readonly BrokerBackgroundCleanupOutcome[];
}

interface MutableBrokerSessionCleanup {
  readonly sessionId: string;
  requested: number;
  readonly pending: Map<string, Promise<void>>;
  readonly outcomes: Map<string, BrokerBackgroundCleanupOutcome>;
}

type BackgroundOutputReplay = ReturnType<WindowsOutputTranscript["backgroundTail"]>;

interface SettledBackgroundOutput {
  capture?: ToolOutputCapture;
  artifact?: ToolOutputArtifactInfo;
}

interface AdoptedBackgroundOutput {
  replay: Promise<BackgroundOutputReplay | undefined>;
  publication: Promise<SettledBackgroundOutput>;
}

export interface BackgroundShellManager {
  register(input: {
    ownerSignal?: AbortSignal;
    sessionId: string;
    command: string;
    child: ChildProcess;
    startedAt: string;
    /** True only when this child was spawned as a detached POSIX group leader. */
    killProcessGroup?: boolean;
    /** An adopted foreground pipe keeps its existing filter and forwards output. */
    captureOutput?: boolean;
    initialOutput?: string | ShellOutputTail;
    initialOutputStart?: number;
    initialOutputTruncated?: boolean;
    outputCaptureFactory?: BoundOutputCaptureFactory;
    adoptedOutput?: AdoptedBackgroundOutput;
    observation?: AgentTerminalObservationLease;
    control?: HostShellControl;
    /** The working-directory hold's report, read once the child closes. */
    held?: HeldWindowsRun;
  }): string;
  registerContained(input: ContainedBackgroundShell, shellId?: string): string;
  capacityRefusal(sessionId: string, contained: boolean): string | undefined;
  stopSessionContainedShells(sessionId: string): Promise<boolean>;
  stopAllContainedBackground(signal: AbortSignal): Promise<void>;
  reconcileContainedShells(): void;
  registerBroker(input: {
    ownerSignal?: AbortSignal;
    sessionId: string;
    command: string;
    executionId: string;
    capability: BrokeredWorkloadCapability;
    parent: WorkloadBackgroundParent;
    offset: number;
    observation?: AgentTerminalObservationLease;
  }): string;
  isBrokerShell(sessionId: string, shellId: string): boolean;
  isOwnedContainedShell(sessionId: string, shellId: string): boolean;
  readBroker(
    sessionId: string,
    shellId: string,
    waitMs: number,
    actor: WorkloadBackgroundActor,
    signal?: AbortSignal,
    waitFor?: BackgroundShellWaitFor,
  ): Promise<BackgroundShellReadResult | ToolExecutionResult | undefined>;
  killBroker(
    sessionId: string,
    shellId: string,
    actor: WorkloadBackgroundActor,
    signal?: AbortSignal,
  ): Promise<BackgroundShellReadResult | ToolExecutionResult | undefined>;
  read(sessionId: string, shellId: string): BackgroundShellReadResult | undefined;
  readSpill(sessionId: string, shellId: string, offset: number): ToolExecutionResult;
  list(sessionId?: string, outputFor?: string | null): ConversationShellTask[];
  appendOutput(sessionId: string, shellId: string, chunk: string): void;
  waitForOutput(sessionId: string, shellId: string, waitMs: number, signal?: AbortSignal, waitFor?: BackgroundShellWaitFor): Promise<void>;
  kill(sessionId: string, shellId: string): BackgroundShellReadResult | undefined;
  /** User lifecycle cancellation does not consume the model's output cursor. */
  stop(sessionId: string, shellId: string): boolean;
  waitForLocalCleanup(sessionId: string): Promise<void>;
  registerHeldLauncher(sessionId: string | undefined, child: ChildProcess, held: HeldWindowsRun, terminate?: () => void, shellId?: string): void;
  stopSessionHeldShells(sessionId: string): Promise<void>;
  hasPendingHeldShells(sessionId: string): boolean;
  /** Kill + drop every shell owned by a session (call on session end). */
  disposeSession(sessionId: string): number;
  /** Stop held launchers before shutdown reaches the generic child drain. */
  stopAllHeldShells(signal: AbortSignal): Promise<void>;
  /** Begin cleanup for every still-live broker shell during process shutdown. */
  disposeAllBrokerShells(signal?: AbortSignal): number;
  /** Observe cleanup without treating fire-and-forget transport as success. */
  getBrokerCleanupReport(sessionId: string): BrokerSessionCleanupReport | undefined;
  /** Resolve once every broker cleanup request for this session has settled. */
  waitForBrokerCleanup(sessionId: string): Promise<BrokerSessionCleanupReport | undefined>;
  /**
   * Wait for the current cleanup generation and consume its evidence only when
   * cleanup is proven complete. Unproven evidence remains available for
   * shutdown diagnostics and prevents a later transition from forgetting it.
   */
  settleSessionCleanup(sessionId: string): Promise<BrokerSessionCleanupReport | undefined>;
  /** Wait for every tracked broker cleanup and return its final release proof. */
  waitForAllBrokerCleanup(): Promise<readonly BrokerSessionCleanupReport[]>;
  /** Test-only reset. */
  _resetForTest(): void;
  _size(): number;
}

function isBrokerTransportToolResult<K extends "shell.start" | "shell.read" | "shell.kill">(
  result: BrokeredWorkloadExecutionResult<K>,
): result is ToolExecutionResult {
  return !("executionId" in result);
}

function brokerTerminalStatus(
  status: WorkloadBrokerSuccessResults["shell.read"]["status"] |
    WorkloadBrokerSuccessResults["shell.kill"]["status"],
): BackgroundShellStatus {
  if (status === "running") return "running";
  if (status === "exited") return "exited";
  if (status === "transport-failed" || status === "cleanup-unproven") return "failed";
  return "killed";
}

function brokerTerminalReceipt(
  result: WorkloadBrokerSuccessResults["shell.read"] |
    WorkloadBrokerSuccessResults["shell.kill"],
): Record<string, unknown> | undefined {
  if (result.status === "running") return undefined;
  return {
    status: result.status,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
    oomDelta: result.oomDelta,
    ownedResourcesZero: result.ownedResourcesZero,
    receiptDigest: result.receiptDigest,
  };
}

function workloadCompletionSentence(input: {
  status: WorkloadBrokerSuccessResults["shell.run"]["status"];
  exitCode: number | null;
  signal: string | null;
  oomDelta: number;
  ownedResourcesZero: boolean;
}): string | undefined {
  switch (input.status) {
    case "exited":
      return input.exitCode === 0
        ? undefined
        : `Workload shell exited with code ${input.exitCode ?? "unknown"}.`;
    case "signaled":
      return `Workload shell was terminated by signal ${input.signal ?? "unknown"}.`;
    case "timed-out":
      return `Workload shell timed out and the broker completed its termination sequence. ${TERMINAL_TAB_HINT}`;
    case "cancelled":
      return "Workload shell was cancelled and the broker completed its termination sequence.";
    case "oom-killed":
      return `Workload shell was OOM-killed (cgroup OOM delta ${input.oomDelta}).`;
    case "transport-failed":
      return "Workload shell transport failed before a successful completion was proven.";
    case "cleanup-unproven":
      return `Workload shell cleanup was not proven (owned resources zero: ${input.ownedResourcesZero}).`;
  }
}

function workloadTerminalIsError(input: {
  status: WorkloadBrokerSuccessResults["shell.run"]["status"];
  exitCode: number | null;
  isError: boolean;
  ownedResourcesZero: boolean;
}): boolean {
  return input.isError || input.status !== "exited" || input.exitCode !== 0 ||
    !input.ownedResourcesZero;
}

function brokerBackgroundSnapshot(
  entry: BrokerBackgroundShellEntry,
  output: string,
): BackgroundShellReadResult {
  return {
    shellId: entry.shellId,
    status: entry.status,
    exitCode: entry.exitCode,
    signal: entry.signal,
    output,
    truncated: entry.truncated,
    command: entry.command,
    ...(entry.workloadStatus === undefined ? {} : { workloadStatus: entry.workloadStatus }),
    ...(entry.completion === undefined ? {} : { completion: entry.completion }),
    ...(entry.isError === undefined ? {} : { isError: entry.isError }),
    metadata: {
      source: "workload-broker",
      executionTransport: "workload-broker",
      ...(entry.terminalReceipt === undefined
        ? {}
        : { workloadReceipt: entry.terminalReceipt }),
    },
  };
}

function captureBrokerBackgroundOutput(
  entry: BrokerBackgroundShellEntry,
  raw: string,
): string {
  const remaining = Math.max(0, MAX_OUTPUT_CHARS - entry.capturedChars);
  const output = raw.slice(0, remaining);
  entry.capturedChars += output.length;
  if (raw.length > remaining) entry.truncated = true;
  return output;
}

function isWellFormedUnicode(value: string): boolean {
  return Buffer.from(value, "utf8").toString("utf8") === value;
}

function isExactBrokerReadRange(input: {
  offset: number;
  nextOffset: number;
  output: string;
  maxBytes: number;
}): boolean {
  if (!isWellFormedUnicode(input.output)) return false;
  const outputBytes = Buffer.byteLength(input.output, "utf8");
  return outputBytes <= input.maxBytes &&
    input.nextOffset === input.offset + outputBytes;
}

/**
 * shell.kill returns the complete retained transcript. Split it at the last
 * consumed UTF-8 byte cursor so the user sees only unread output.
 */
function brokerKillUnreadSuffix(
  output: string,
  consumedBytes: number,
  nextOffset: number,
): string | null {
  if (!isWellFormedUnicode(output)) return null;
  const encoded = Buffer.from(output, "utf8");
  if (nextOffset !== encoded.byteLength || consumedBytes > nextOffset) return null;
  const consumed = encoded.subarray(0, consumedBytes);
  const unread = encoded.subarray(consumedBytes);
  const consumedText = consumed.toString("utf8");
  const unreadText = unread.toString("utf8");
  if (!Buffer.from(consumedText, "utf8").equals(consumed) ||
      !Buffer.from(unreadText, "utf8").equals(unread)) {
    return null;
  }
  return unreadText;
}

function withBrokerTransportMetadata(result: ToolExecutionResult): ToolExecutionResult {
  return {
    ...result,
    metadata: {
      ...(result.metadata ?? {}),
      source: "workload-broker",
      executionTransport: "workload-broker",
      sandboxed: true,
      isolation: "disposable-container",
    },
  };
}

interface HeldShellLauncher {
  sessionId: string | undefined;
  terminate: () => void;
  shellId: string | undefined;
  unconfirmedReported?: boolean;
}

// Normal shutdown already has a deadline and a separate cleanup protocol.
// A delayed handoff must also retire a command whose owner was lost mid-start.
function watchShellOwner(entry: BackgroundShellEntry | BrokerBackgroundShellEntry, signal: AbortSignal, stop: () => void): void {
  const lost = () => {
    entry.releaseOwner = undefined;
    if (!isHostExitAbort(signal.reason)) stop();
  };
  if (signal.aborted) {
    lost();
    return;
  }
  signal.addEventListener("abort", lost, { once: true });
  entry.releaseOwner = () => {
    signal.removeEventListener("abort", lost);
    entry.releaseOwner = undefined;
  };
}

function createManager(): BackgroundShellManager {
  const shells = new Map<string, BackgroundShellEntry>();
  const heldShells = new Map<HeldWindowsRun, HeldShellLauncher>();
  const localCleanup = new Map<string, Set<Promise<void>>>();
  const brokerShells = new Map<string, BrokerBackgroundShellEntry>();
  const brokerCleanup = new Map<string, MutableBrokerSessionCleanup>();
  let brokerRuntimeImport: Promise<typeof import("../workload/runtime.js")> | undefined;
  const loadBrokerRuntime = () =>
    brokerRuntimeImport ??= import("../workload/runtime.js");

  const reportUnconfirmed = (entry: HeldShellLauncher): void => {
    if (entry.unconfirmedReported) return;
    entry.unconfirmedReported = true;
    shellTaskLog.warn({ shellId: entry.shellId }, "cwd-pin-unconfirmed");
  };

  const registerHeldLauncher = (
    sessionId: string | undefined, child: ChildProcess, held: HeldWindowsRun,
    terminate?: () => void, shellId?: string,
  ): void => {
    let verdictSettled = false;
    const requestStop = terminate ?? (() => { if (!verdictSettled) void held.stop(); });
    const existing = heldShells.get(held);
    if (existing !== undefined) {
      existing.terminate = requestStop;
      existing.shellId = shellId;
      return;
    }
    let exitObserved = false;
    const entry: HeldShellLauncher = { sessionId, terminate: requestStop, shellId };
    heldShells.set(held, entry);
    const onExit = (): void => {
      exitObserved = true;
      if (verdictSettled) heldShells.delete(held);
    };
    child.once("exit", onExit);
    void held.verdict.then((pin) => {
      verdictSettled = true;
      if (pin.kind === "unconfirmed") reportUnconfirmed(entry);
      // The stop deadline settles the result even when the launcher is still alive.
      if (pin.kind !== "unconfirmed" || exitObserved || child.pid === undefined || child.exitCode != null || child.signalCode != null) {
        heldShells.delete(held);
        child.off("exit", onExit);
      }
    });
  };

  const cleanupReport = (
    cleanup: MutableBrokerSessionCleanup,
  ): BrokerSessionCleanupReport => {
    const outcomes = [...cleanup.outcomes.values()];
    const cleanupUnproven = outcomes.filter(
      (outcome) => outcome.state === "cleanup-unproven",
    ).length;
    return Object.freeze({
      sessionId: cleanup.sessionId,
      state: cleanup.pending.size > 0
        ? "pending"
        : cleanupUnproven > 0
          ? "cleanup-unproven"
          : "complete",
      requested: cleanup.requested,
      settled: outcomes.length,
      pending: cleanup.pending.size,
      cleanupUnproven,
      outcomes: Object.freeze(outcomes),
    });
  };

  const unprovenCleanup = (
    entry: BrokerBackgroundShellEntry,
    failure: string,
  ): BrokerBackgroundCleanupOutcome => Object.freeze({
    shellId: entry.shellId,
    executionId: entry.executionId,
    state: "cleanup-unproven" as const,
    ownedResourcesZero: false,
    requiresExternalRelease: true,
    failure,
  });

  const cleanTerminalOutcome = (
    entry: BrokerBackgroundShellEntry,
    result: WorkloadBrokerSuccessResults["shell.kill"],
  ): BrokerBackgroundCleanupOutcome => {
    const receipt = brokerTerminalReceipt(result);
    return Object.freeze({
      shellId: entry.shellId,
      executionId: entry.executionId,
      state: result.ownedResourcesZero ? "complete" as const : "cleanup-unproven" as const,
      ownedResourcesZero: result.ownedResourcesZero,
      requiresExternalRelease: !result.ownedResourcesZero,
      workloadStatus: result.status,
      ...(receipt === undefined ? {} : { receipt: Object.freeze(receipt) }),
      ...(!result.ownedResourcesZero
        ? { failure: "workload-broker:cleanup-unproven" }
        : {}),
    });
  };

  const cleanupBrokerEntry = async (
    entry: BrokerBackgroundShellEntry,
    reason: "session-disposal" | "application-shutdown",
    signal?: AbortSignal,
  ): Promise<BrokerBackgroundCleanupOutcome> => {
    if (entry.terminalReceipt?.ownedResourcesZero === true) {
      return Object.freeze({
        shellId: entry.shellId,
        executionId: entry.executionId,
        state: "complete" as const,
        ownedResourcesZero: true,
        requiresExternalRelease: false,
        ...(entry.workloadStatus === undefined
          ? {}
          : { workloadStatus: entry.workloadStatus }),
        receipt: Object.freeze({ ...entry.terminalReceipt }),
      });
    }
    try {
      const runtime = await loadBrokerRuntime();
      const result = await runtime.executeBrokeredWorkloadRequest(
        entry.capability,
        "shell.kill",
        {
          executionId: entry.executionId,
          signal: "SIGKILL",
          timeoutMs: BROKER_BACKGROUND_KILL_TIMEOUT_MS,
        },
        { parent: entry.parent, actor: { kind: "host-cleanup", reason } },
        signal,
      );
      // Runtime transport/capability failures resolve as ToolExecutionResult;
      // they are not promise rejections and must remain cleanup-unproven.
      if (isBrokerTransportToolResult(result)) {
        const code = typeof result.metadata?.code === "string"
          ? result.metadata.code
          : undefined;
        return unprovenCleanup(
          entry,
          code === undefined ? result.output : `workload-broker:${code}`,
        );
      }
      if (result.executionId !== entry.executionId ||
          brokerKillUnreadSuffix(result.output, entry.offset, result.nextOffset) === null) {
        return unprovenCleanup(entry, "workload-broker:background-binding-mismatch");
      }
      return cleanTerminalOutcome(entry, result);
    } catch (error) {
      return unprovenCleanup(
        entry,
        error instanceof Error ? error.message : "workload-broker:unexpected-failure",
      );
    }
  };

  const trackBrokerCleanup = (
    cleanup: MutableBrokerSessionCleanup,
    entry: BrokerBackgroundShellEntry,
    reason: "session-disposal" | "application-shutdown",
    signal?: AbortSignal,
  ): void => {
    const request = cleanupBrokerEntry(entry, reason, signal).then((outcome) => {
      // Test reset or a future lifecycle owner may replace the report. A late
      // request must not mutate a different session generation's evidence.
      if (brokerCleanup.get(cleanup.sessionId) !== cleanup) return;
      cleanup.outcomes.set(entry.shellId, outcome);
      cleanup.pending.delete(entry.shellId);
    });
    cleanup.pending.set(entry.shellId, request);
    void request;
  };

  const disposeBrokerEntry = (
    entry: BrokerBackgroundShellEntry,
    reason: "session-disposal" | "application-shutdown",
    signal?: AbortSignal,
  ): void => {
    if (brokerShells.get(entry.shellId) !== entry) return;
    brokerShells.delete(entry.shellId);
    entry.releaseOwner?.();
    entry.observation?.revoke();
    const { sessionId } = entry;
    let cleanup = brokerCleanup.get(sessionId);
    if (cleanup === undefined) {
      cleanup = { sessionId, requested: 0, pending: new Map(), outcomes: new Map() };
      brokerCleanup.set(sessionId, cleanup);
    }
    cleanup.requested += 1;
    trackBrokerCleanup(cleanup, entry, reason, signal);
  };

  const disposeBrokerSession = (
    sessionId: string,
    reason: "session-disposal" | "application-shutdown",
    signal?: AbortSignal,
  ): number => {
    let disposed = 0;
    for (const entry of [...brokerShells.values()]) {
      if (entry.sessionId !== sessionId) continue;
      disposeBrokerEntry(entry, reason, signal);
      disposed += 1;
    }
    return disposed;
  };

  const notify = (entry: BackgroundShellEntry): void => {
    for (const wake of [...entry.waiters]) wake();
  };

  const append = (entry: BackgroundShellEntry, chunk: string): void => {
    entry.observation?.write(chunk);
    entry.writeSpill?.(chunk);
    entry.output.append(chunk);
    entry.outputTruncated ||= entry.output.start > 0;
    if (entry.output.end > entry.readCursor) notify(entry);
  };

  const reapReadEntry = (entry: BackgroundShellEntry): void => {
    if (shells.get(entry.shellId) !== entry || !entry.delivered || !entry.outputSettled || entry.terminal?.cleanupUnverified ||
      entry.readCursor !== entry.output.end) return;
    if (entry.spill) {
      if (entry.spill.unread.length > 0) return;
      entry.spill.capture.abandon?.();
    }
    shells.delete(entry.shellId);
  };

  const snapshot = (entry: BackgroundShellEntry): BackgroundShellReadResult => {
    const skipped = Math.max(0, entry.output.start - entry.readCursor);
    const output = entry.output.read(entry.readCursor);
    entry.readCursor = entry.output.end;
    const pin = entry.status === "running" ? undefined : cwdPinCompletion(entry.pin, entry.stopRequested);
    entry.delivered ||= entry.status !== "running";
    const result: BackgroundShellReadResult = {
      shellId: entry.shellId,
      status: entry.status,
      ...(failedPin(entry.pin) ? {} : { exitCode: entry.exitCode, signal: entry.signal }),
      output,
      ...(skipped > 0 ? { skipped } : {}),
      ...(entry.spill?.capture.read && entry.spill.unread.length > 0 ? { spillAvailable: true } : {}),
      truncated: entry.outputTruncated,
      command: entry.command,
      ...(entry.terminal?.completion === undefined ? {} : { completion: entry.terminal.completion }),
      ...(entry.terminal?.metadata === undefined ? {} : { metadata: entry.terminal.metadata }),
      ...(entry.terminal?.status === "failed" || entry.terminal?.cleanupUnverified ? { isError: true } : {}),
      ...(pin === undefined ? {} : { completion: pin.text }),
      ...(pin?.metadata === undefined ? {} : { isError: true, metadata: pin.metadata }),
    };
    if (entry.spill) reapReadEntry(entry);
    return result;
  };

  const owned = (sessionId: string, shellId: string): BackgroundShellEntry | undefined => {
    const entry = shells.get(shellId);
    if (!entry || entry.sessionId !== sessionId) return undefined;
    return entry;
  };

  const ownedBroker = (
    sessionId: string,
    shellId: string,
  ): BrokerBackgroundShellEntry | undefined => {
    const entry = brokerShells.get(shellId);
    return entry?.sessionId === sessionId ? entry : undefined;
  };

  const holdsCapacity = (entry: BackgroundShellEntry): boolean => entry.contained === undefined
    ? entry.status === "running" : entry.nativeExitVerified !== true;

  const stopOwned = (sessionId: string, shellId: string, reason: ShellTaskEndReason): BackgroundShellEntry | undefined => {
    const entry = owned(sessionId, shellId);
    if (!entry) return undefined;
    if (entry.contained && entry.status === "running" && !entry.stopRequested) entry.endedBy = reason;
    if (entry.held === undefined && entry.contained === undefined && entry.status === "running") entry.status = "killed";
    entry.terminate();
    notify(entry);
    return entry;
  };

  const bindLocalOwner = (entry: BackgroundShellEntry, signal?: AbortSignal): void => {
    if (!signal) return;
    watchShellOwner(entry, signal, () => {
      if (shells.get(entry.shellId) !== entry || !holdsCapacity(entry)) return;
      stopOwned(entry.sessionId, entry.shellId, "backend-lost");
    });
  };

  const applyBrokerTerminal = (
    entry: BrokerBackgroundShellEntry,
    result: WorkloadBrokerSuccessResults["shell.read"] |
      WorkloadBrokerSuccessResults["shell.kill"],
  ): void => {
    entry.offset = result.nextOffset;
    entry.truncated ||= result.truncated;
    entry.status = brokerTerminalStatus(result.status);
    if (result.status !== "running") {
      entry.exitCode = result.exitCode;
      entry.signal = result.signal;
      entry.terminalReceipt = brokerTerminalReceipt(result);
      if (entry.terminalReceipt?.ownedResourcesZero === true) entry.releaseOwner?.();
      entry.workloadStatus = result.status;
      entry.completion = workloadCompletionSentence(result);
      entry.isError = workloadTerminalIsError(result);
      entry.observation?.finish({ kind: "ran", exitCode: result.exitCode, status: result.cancelled ? "cancelled" : workloadTerminalIsError(result) ? "failed" : "completed" });
    }
  };

  return {
    register({ ownerSignal, sessionId, command, child, startedAt, killProcessGroup = false, captureOutput = true, initialOutput = "", initialOutputStart = 0, initialOutputTruncated = false, outputCaptureFactory, adoptedOutput, observation, control, held }): string {
      for (const entry of shells.values()) if (entry.sessionId === sessionId) reapReadEntry(entry);
      const shellId = randomUUID();
      // Held launchers belong to the hold's stop protocol, including during emergency shutdown.
      const stopTracking = held === undefined ? trackManagedChildProcess(child, {
        label: "tool:bash:background",
        killProcessGroup,
      }) : undefined;
      let terminationRequested = false;
      let settled!: () => void;
      const terminate = (): void => {
        // Never re-signal a released handle: its numeric PID may be reused.
        if (terminationRequested) return;
        terminationRequested = true;
        // A held run is asked to stop and answers with its verdict; a kill would end its launcher unheard.
        if (held !== undefined) entry.stopRequested = entry.status === "running";
        const termination = held === undefined ? forceKillManagedChildProcess(child, "background-shell-ended") : held.stop().then(() => {});
        if (termination) {
          const pending = localCleanup.get(sessionId) ?? new Set<Promise<void>>();
          localCleanup.set(sessionId, pending);
          pending.add(termination);
          void termination.then(() => {
            pending.delete(termination);
            if (pending.size === 0 && localCleanup.get(sessionId) === pending) localCleanup.delete(sessionId);
          });
        }
      };
      const output = new ShellOutputTail(initialOutput, initialOutputStart);
      const entry: BackgroundShellEntry = {
        shellId,
        sessionId,
        command,
        status: "running",
        exitCode: null,
        signal: null,
        output,
        outputTruncated: initialOutputTruncated || output.start > 0,
        readCursor: 0,
        startedAt,
        stopTracking,
        terminate,
        waiters: new Set(),
        observation,
        held,
        stopRequested: false,
        settled: new Promise((resolve) => { settled = resolve; }),
        delivered: false,
      };
      shells.set(shellId, entry);

      const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
      const oemLookup = captureOutput && process.platform === "win32" ? prefetchShellOemLabel() : undefined;
      const native = oemLookup === undefined ? undefined : new WindowsOutputTranscript(() => windowsOemLabel,
        outputCaptureFactory ? MAX_TOOL_RESULT_ARTIFACT_BYTES : MAX_OUTPUT_CHARS * 4);
      let capture: ToolOutputCapture | undefined;
      let pipesPaused = false;
      if (native && outputCaptureFactory) entry.abandonSpill = () => capture?.abandon?.();
      if (!native && outputCaptureFactory) {
        entry.abandonSpill = () => capture?.abandon?.();
        entry.writeSpill = (chunk) => {
          try {
            if (!capture && entry.output.length + chunk.length > MAX_OUTPUT_CHARS) {
              capture = outputCaptureFactory();
              capture.retainForShellTask?.();
              capture.append(Buffer.from(entry.output.read()));
            }
            if (!capture || capture.append(Buffer.from(chunk)) || pipesPaused) return;
            pipesPaused = true;
            child.stdout?.pause();
            child.stderr?.pause();
            const resume = () => {
              pipesPaused = false;
              child.stdout?.resume();
              child.stderr?.resume();
            };
            void capture.waitForDrain().then(resume, resume);
          } catch (err) {
            shellTaskLog.warn({ err }, "background shell output spill could not be captured");
            entry.abandonSpill?.();
            entry.writeSpill = undefined;
          }
        };
      }
      const collectOutput = (stream: "stdout" | "stderr", chunk: Buffer): void => {
        const text = native ? native.write(stream, chunk) : decoders[stream].write(chunk);
        if (native && !capture && outputCaptureFactory && native.length > MAX_OUTPUT_CHARS) {
          try {
            capture = outputCaptureFactory();
            capture.retainForShellTask?.();
          } catch (err) {
            shellTaskLog.warn({ err }, "background shell output spill could not be captured");
          }
        }
        append(entry, text);
      };
      const onStdout = (chunk: Buffer): void => collectOutput("stdout", chunk);
      const onStderr = (chunk: Buffer): void => collectOutput("stderr", chunk);
      if (captureOutput) {
        child.stdout?.on("data", onStdout);
        child.stderr?.on("data", onStderr);
      }
      // A descendant may retain the output pipes after its parent exits, so
      // close is too late to own cleanup. End the owned group at root exit.
      child.once("exit", () => {
        if (held !== undefined) return;
        if (killProcessGroup) terminate();
        else terminationRequested = true;
      });
      const settle = (code: number | null, signal: NodeJS.Signals | null, pin?: WindowsHoldVerdict): void => {
        entry.releaseOwner?.();
        if (captureOutput) append(entry, native?.end() ?? (decoders.stdout.end() + decoders.stderr.end()));
        entry.exitCode = code;
        entry.signal = signal;
        entry.pin = pin;
        if (failedPin(pin)) entry.status = "failed";
        else if (entry.status === "running") entry.status = signal === null && !entry.stopRequested ? "exited" : "killed";
        entry.awaitingOutputReplay = adoptedOutput !== undefined || native?.needsOem === true;
        observation?.finish(hostProcessOutcome(child, control, { exitCode: code,
          status: entry.status === "killed" ? "cancelled" : entry.status === "failed" || code !== 0 ? "failed" : "completed",
        }));
        const finish = () => {
          entry.awaitingOutputReplay = false;
          entry.outputSettled = true;
          settled();
          notify(entry);
        };
        const completeOutputReplay = (replay: BackgroundOutputReplay | undefined): void => {
          if (replay !== undefined && entry.readCursor === 0) {
            entry.outputTruncated = replay.truncated;
            entry.output = new ShellOutputTail(replay.output, replay.outputStart);
          }
          if (entry.awaitingOutputReplay) {
            entry.awaitingOutputReplay = false;
            notify(entry);
          }
        };
        if (native && !native.needsOem && !capture && !adoptedOutput) {
          native.dispose();
          finish();
          return;
        }
        if (adoptedOutput || (native && oemLookup)) {
          const finalize = async (): Promise<SettledBackgroundOutput> => {
            if (adoptedOutput) {
              completeOutputReplay(await adoptedOutput.replay);
              return adoptedOutput.publication;
            }
            if (native && oemLookup) {
              await native.resolveEncoding(oemLookup);
              completeOutputReplay(native.switched ? native.backgroundTail(MAX_OUTPUT_CHARS) : undefined);
            }
            return { capture, artifact: capture ? await native?.publish(capture, false) : undefined };
          };
          void finalize().then((output) => {
            if (output.capture && output.artifact && output.artifact.status !== "unavailable") {
              entry.spill = backgroundShellSpill(output.capture, output.artifact);
            }
          }).catch((err: unknown) => {
            shellTaskLog.warn({ err }, "background shell output spill could not be published");
            capture?.abandon?.();
          }).finally(() => { native?.dispose(); finish(); });
        }
        else if (capture === undefined) finish();
        else {
          const spill = capture;
          entry.writeSpill = undefined;
          void spill.finish().then((artifact) => {
            if (artifact.status !== "unavailable") entry.spill = backgroundShellSpill(spill, artifact);
          }).catch((err: unknown) => {
            shellTaskLog.warn({ err }, "background shell output spill could not be published");
            spill.abandon?.();
          }).finally(finish);
        }
      };
      // A held run has one end, its verdict: close, a started child's error and a stop all wait for it.
      if (held !== undefined) {
        registerHeldLauncher(sessionId, child, held, terminate, shellId);
        void held.verdict.then((pin) => {
          const { code, signal } = heldCommandExit(child, pin);
          settle(code, signal, pin);
        });
        bindLocalOwner(entry, ownerSignal);
        return shellId;
      }
      child.on("close", (code, signal: NodeJS.Signals | null = null) => settle(code, signal));
      child.on("error", (err) => {
        entry.releaseOwner?.();
        native?.dispose();
        entry.outputSettled = true;
        settled();
        if (entry.status === "running") {
          entry.status = "failed";
          append(entry, `\n[spawn error] ${err.message}\n`);
        }
        observation?.finish(hostProcessOutcome(child, control, { exitCode: null, status: "failed" }));
        notify(entry);
      });
      bindLocalOwner(entry, ownerSignal);
      return shellId;
    },

    registerContained({ ownerSignal, ...input }, shellId = createDlpSafeUuid()) {
      for (const entry of shells.values()) if (entry.sessionId === input.sessionId) reapReadEntry(entry);
      if (shells.has(shellId)) throw new Error("Contained background shell already registered");
      const output = new ShellOutputTail(input.initialOutput, input.outputStart);
      let settle!: () => void;
      const entry: BackgroundShellEntry = {
        shellId,
        sessionId: input.sessionId,
        command: input.command,
        startedAt: input.startedAt,
        contained: input,
        status: "running",
        exitCode: null,
        signal: null,
        output,
        outputTruncated: output.start > 0,
        readCursor: 0,
        stopTracking: undefined,
        stopRequested: false,
        terminate: () => {
          if (entry.stopRequested || !holdsCapacity(entry)) return;
          entry.stopRequested = true;
          if (entry.terminal === undefined) {
            input.stop();
          } else if (input.retryStop) {
            entry.settled = input.retryStop().then((verified) => {
              if (verified) {
                entry.releaseOwner?.();
                entry.nativeExitVerified = true;
                entry.cleanupVerified = true;
              }
            }).catch((err: unknown) => {
              shellTaskLog.warn({ err }, "contained shell stop retry failed");
            }).finally(() => {
              entry.stopRequested = false;
              notify(entry);
            });
          } else {
            entry.stopRequested = false;
          }
        },
        waiters: new Set(),
        abandonSpill: () => input.outputCapture?.()?.abandon?.(),
        settled: new Promise((resolve) => { settle = resolve; }),
        delivered: false,
      };
      shells.set(shellId, entry);
      bindLocalOwner(entry, ownerSignal);
      void input.completion.catch((err: unknown): ContainedBackgroundExit => {
        shellTaskLog.warn({ err }, "contained shell completion failed");
        return { status: "failed", exitCode: null, cleanupUnverified: true,
          completion: t("sandboxPolicy.containerShellCleanupUnverified") };
      }).then((exit) => {
        if ((exit.routeChanged || exit.startRefused) && !exit.cleanupUnverified) {
          entry.releaseOwner?.();
          shells.delete(shellId);
          settle();
          notify(entry);
          input.outputCapture?.()?.abandon?.();
          return;
        }
        // The spill belongs to this handle, not to a later bash_output invocation's transcript row.
        const { outputArtifact, ...metadata } = exit.metadata ?? {};
        entry.terminal = { ...exit, metadata };
        entry.nativeExitVerified = exit.nativeExitVerified ?? !exit.cleanupUnverified;
        // An unconfirmed supervisor still owns capacity and its stop handle.
        if (entry.nativeExitVerified || !input.retryStop) entry.releaseOwner?.();
        entry.cleanupVerified = !exit.cleanupUnverified;
        entry.stopRequested = false;
        const capture = input.outputCapture?.();
        const artifact = normalizeToolOutputArtifactInfo(outputArtifact);
        if (capture && artifact && artifact.status !== "unavailable") entry.spill = backgroundShellSpill(capture, artifact);
        entry.exitCode = exit.exitCode;
        entry.status = exit.cleanupUnverified ? "failed" : exit.status;
        entry.endedBy = exit.cleanupUnverified ? "cleanup-unverified" : entry.endedBy ?? exit.endedBy;
        entry.outputSettled = true;
        settle();
        notify(entry);
      });
      return shellId;
    },

    capacityRefusal(sessionId, isContained) {
      const running = [...shells.values()].filter(holdsCapacity);
      const brokers = [...brokerShells.values()].filter((entry) => entry.status === "running");
      const local = [...running, ...brokers].filter((entry) => entry.sessionId === sessionId);
      const contained = running.filter((entry) => entry.contained !== undefined);
      const blocked = local.length >= 4 ? local : isContained && contained.length >= 12 ? contained : undefined;
      if (blocked) return "Background command limit reached. Stop a background command first: " +
        blocked.map((entry) => entry.shellId).join(", ") + ".";
    },

    async stopSessionContainedShells(sessionId) {
      const entries = [...shells.values()].filter((entry) => entry.contained !== undefined && entry.sessionId === sessionId);
      for (const entry of entries) stopOwned(sessionId, entry.shellId, "conversation-closed");
      await Promise.all(entries.map((entry) => entry.settled));
      for (const entry of entries) {
        if (entry.cleanupVerified) {
          entry.abandonSpill?.();
          shells.delete(entry.shellId);
        }
      }
      return entries.every((entry) => entry.cleanupVerified === true);
    },

    async stopAllContainedBackground(signal) {
      const entries = [...shells.values()].filter((entry) => entry.contained !== undefined);
      for (const entry of entries) stopOwned(entry.sessionId, entry.shellId, "app-quit");
      try {
        await raceWithAbort(Promise.all(entries.map((entry) => entry.settled)), signal);
      } finally {
        for (const entry of entries) {
          if (!entry.cleanupVerified) {
            shellTaskLog.warn({ shellId: entry.shellId }, "contained shell exit was not confirmed");
          }
        }
      }
    },

    reconcileContainedShells() {
      for (const entry of shells.values()) {
        if (entry.status !== "running" || entry.stopRequested || entry.contained === undefined) continue;
        try { entry.contained.checkBackend?.(); } catch {
          stopOwned(entry.sessionId, entry.shellId, "backend-lost");
        }
      }
    },

    registerBroker({ ownerSignal, sessionId, command, executionId, capability, parent, offset, observation }): string {
      for (const entry of [...brokerShells.values()]) {
        if (
          entry.sessionId === sessionId &&
          entry.status !== "running" &&
          entry.terminalReceipt?.ownedResourcesZero === true
        ) {
          brokerShells.delete(entry.shellId);
        }
      }
      const shellId = randomUUID();
      const entry: BrokerBackgroundShellEntry = {
        shellId,
        sessionId,
        command,
        executionId,
        capability,
        parent,
        offset,
        status: "running",
        exitCode: null,
        signal: null,
        truncated: false,
        capturedChars: 0,
        observation,
      };
      brokerShells.set(shellId, entry);
      if (ownerSignal) watchShellOwner(entry, ownerSignal, () => {
        disposeBrokerEntry(entry, "session-disposal");
      });
      return shellId;
    },

    isBrokerShell(sessionId, shellId): boolean {
      return ownedBroker(sessionId, shellId) !== undefined;
    },
    isOwnedContainedShell(sessionId, shellId) { return owned(sessionId, shellId)?.contained !== undefined; },

    async readBroker(sessionId, shellId, waitMs, actor, signal, waitFor) {
      const entry = ownedBroker(sessionId, shellId);
      if (!entry) return undefined;
      signal?.throwIfAborted();
      const condition = backgroundOutputWaitForSchema.parse(waitFor);
      const boundedWaitMs = backgroundOutputWaitSchema.parse(waitMs);
      let output = "";
      if (entry.status === "running") {
        const maximumReadBytes = MAX_OUTPUT_CHARS * 4;
        const runtime = await loadBrokerRuntime();
        const result = await runtime.executeBrokeredWorkloadRequest(
          entry.capability,
          "shell.read",
          {
            executionId: entry.executionId,
            offset: entry.offset,
            maxBytes: maximumReadBytes,
            waitMs: boundedWaitMs,
            waitFor: condition,
          },
          { parent: entry.parent, actor },
          signal,
        );
        if (isBrokerTransportToolResult(result)) {
          return withBrokerTransportMetadata(result);
        }
        if (
          result.executionId !== entry.executionId ||
          result.offset !== entry.offset ||
          !isExactBrokerReadRange({
            offset: result.offset,
            nextOffset: result.nextOffset,
            output: result.output,
            maxBytes: maximumReadBytes,
          })
        ) {
          return brokerFailureResult(new Error("workload-broker:background-binding-mismatch"));
        }
        entry.observation?.write(result.output, { truncated: result.truncated });
        applyBrokerTerminal(entry, result);
        output += captureBrokerBackgroundOutput(entry, result.output);
      }
      return brokerBackgroundSnapshot(entry, output);
    },

    async killBroker(sessionId, shellId, actor, signal) {
      const entry = ownedBroker(sessionId, shellId);
      if (!entry) return undefined;
      const runtime = await loadBrokerRuntime();
      const result = await runtime.executeBrokeredWorkloadRequest(
        entry.capability,
        "shell.kill",
        {
          executionId: entry.executionId,
          signal: "SIGKILL",
          timeoutMs: BROKER_BACKGROUND_KILL_TIMEOUT_MS,
        },
        { parent: entry.parent, actor },
        signal,
      );
      if (isBrokerTransportToolResult(result)) {
        return withBrokerTransportMetadata(result);
      }
      const unreadOutput = brokerKillUnreadSuffix(
        result.output,
        entry.offset,
        result.nextOffset,
      );
      if (result.executionId !== entry.executionId || unreadOutput === null) {
        return brokerFailureResult(new Error("workload-broker:background-binding-mismatch"));
      }
      entry.observation?.write(unreadOutput, { truncated: result.truncated });
      applyBrokerTerminal(entry, result);
      return brokerBackgroundSnapshot(
        entry,
        captureBrokerBackgroundOutput(entry, unreadOutput),
      );
    },

    read(sessionId, shellId): BackgroundShellReadResult | undefined {
      const entry = owned(sessionId, shellId);
      return entry === undefined ? undefined : snapshot(entry);
    },

    readSpill(sessionId, shellId, offset) {
      const entry = owned(sessionId, shellId);
      const spill = entry?.spill;
      const text = spill?.capture.read?.(spill.artifact);
      if (!entry || !spill || text == null) return { output: "Background shell output spill is unavailable.", isError: true };
      if (offset > text.length || !isUnicodeBoundary(text, offset)) return { output: "Invalid background shell spill offset.", isError: true };
      const window = readBoundedTextWindow(text, offset, TOOL_RESULT_WIRE_PREVIEW_CHARS);
      spill.unread = spill.unread.flatMap((range) => {
        if (range.end <= offset || range.start >= window.endOffset) return [range];
        const remaining: BackgroundShellSpill["unread"] = [];
        if (range.start < offset) remaining.push({ start: range.start, end: offset });
        if (range.end > window.endOffset) remaining.push({ start: window.endOffset, end: range.end });
        return remaining;
      });
      reapReadEntry(entry);
      return { output: JSON.stringify({ shellId, ...window, partial: spill.artifact.status === "partial" }), isError: false };
    },

    list(sessionId, outputFor): ConversationShellTask[] {
      const accepts = (entry: { sessionId: string }) => sessionId === undefined || entry.sessionId === sessionId;
      const local = [...shells.values()].filter(accepts).map((entry): ConversationShellTask => {
        const completion = entry.terminal?.completion ?? (entry.status === "running" ? undefined : cwdPinCompletion(entry.pin, entry.stopRequested)?.text);
        return {
          shellId: entry.shellId, command: maskShellTaskCommand(entry.command), startedAt: entry.startedAt, sessionId: entry.sessionId,
          cwd: entry.contained && redactTerminalText(entry.contained.cwd, TERMINAL_OBSERVATION_LIMITS.maxCwdChars), route: entry.contained?.route,
          endedBy: entry.status === "running" ? undefined : entry.endedBy,
          status: entry.status, backgrounded: true, canBackground: false, canStop: holdsCapacity(entry),
          ...shellTaskOutputPreview(entry.output, entry.outputTruncated, outputFor === undefined || outputFor === entry.shellId, completion),
        };
      });
      // Broker lifecycle actions require a fresh tool authority; the UI does not mint one.
      return [...local, ...[...brokerShells.values()].filter(accepts).map((entry): ConversationShellTask => ({
        shellId: entry.shellId, command: maskShellTaskCommand(entry.command), startedAt: "", status: entry.status, sessionId: entry.sessionId,
        backgrounded: true, canBackground: false, canStop: false, output: "", outputTruncated: false,
      }))];
    },

    appendOutput(sessionId, shellId, chunk): void {
      const entry = owned(sessionId, shellId);
      if (entry) append(entry, chunk);
    },

    async waitForOutput(sessionId, shellId, waitMs, signal, waitFor): Promise<void> {
      const delay = backgroundOutputWaitSchema.parse(waitMs);
      const condition = backgroundOutputWaitForSchema.parse(waitFor);
      signal?.throwIfAborted();
      const entry = owned(sessionId, shellId);
      if (!entry || delay === 0) return;
      const completionPending = () => entry.status === "running" || entry.awaitingOutputReplay;
      if (condition === "completion" ? !completionPending()
        : entry.status !== "running" || entry.output.end > entry.readCursor) return;
      await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          clearTimeout(timer);
          entry.waiters.delete(wake);
          signal?.removeEventListener("abort", abort);
        };
        const finish = (): void => {
          cleanup();
          resolve();
        };
        const wake = (): void => {
          if (condition === "completion" && completionPending() && owned(sessionId, shellId) === entry) return;
          finish();
        };
        const abort = (): void => {
          cleanup();
          reject(signal?.reason);
        };
        const timer = setTimeout(finish, delay);
        entry.waiters.add(wake);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
    },

    kill(sessionId, shellId): BackgroundShellReadResult | undefined {
      const entry = stopOwned(sessionId, shellId, "stopped-by-agent");
      if (!entry) return undefined;
      const result = snapshot(entry);
      // The stopped entry itself answers, so the verdict reaches this caller whatever happens to the registry meanwhile.
      return (result.status === "running" || entry.contained !== undefined && entry.stopRequested) ? { ...result, final: entry.settled.then(() => snapshot(entry)) } : result;
    },

    stop(sessionId, shellId): boolean { return stopOwned(sessionId, shellId, "stopped-by-user") !== undefined; },

    async waitForLocalCleanup(sessionId): Promise<void> {
      while (localCleanup.has(sessionId)) await Promise.all([...localCleanup.get(sessionId)!]);
    },

    registerHeldLauncher,

    async stopSessionHeldShells(sessionId): Promise<void> {
      const pending = [...heldShells].filter(([, entry]) => entry.sessionId === sessionId);
      for (const [, entry] of pending) entry.terminate();
      await Promise.all(pending.map(([held]) => held.verdict));
    },

    hasPendingHeldShells(sessionId): boolean {
      return [...heldShells.values()].some((entry) => entry.sessionId === sessionId);
    },

    disposeSession(sessionId): number {
      let disposed = 0;
      for (const entry of [...shells.values()]) {
        if (entry.sessionId !== sessionId) continue;
        if (entry.contained !== undefined) continue;
        entry.releaseOwner?.();
        entry.terminate();
        entry.abandonSpill?.();
        entry.observation?.revoke();
        shells.delete(entry.shellId);
        notify(entry);
        disposed += 1;
      }
      return disposed + disposeBrokerSession(sessionId, "session-disposal");
    },

    async stopAllHeldShells(signal): Promise<void> {
      const pending = [...heldShells];
      for (const [, entry] of pending) entry.terminate();
      const reportPending = (): void => {
        for (const [held, entry] of pending) {
          if (heldShells.has(held)) reportUnconfirmed(entry);
        }
      };
      signal.addEventListener("abort", reportPending, { once: true });
      if (signal.aborted) reportPending();
      try {
        await Promise.all(pending.map(([held]) => held.verdict));
      } finally {
        signal.removeEventListener("abort", reportPending);
      }
    },

    disposeAllBrokerShells(signal?: AbortSignal): number {
      const sessionIds = new Set(
        [...brokerShells.values()].map((entry) => entry.sessionId),
      );
      let disposed = 0;
      for (const sessionId of sessionIds) {
        disposed += disposeBrokerSession(sessionId, "application-shutdown", signal);
      }
      return disposed;
    },

    getBrokerCleanupReport(sessionId): BrokerSessionCleanupReport | undefined {
      const cleanup = brokerCleanup.get(sessionId);
      return cleanup === undefined ? undefined : cleanupReport(cleanup);
    },

    async waitForBrokerCleanup(sessionId): Promise<BrokerSessionCleanupReport | undefined> {
      const cleanup = brokerCleanup.get(sessionId);
      if (cleanup === undefined) return undefined;
      while (cleanup.pending.size > 0) {
        await Promise.all([...cleanup.pending.values()]);
      }
      return cleanupReport(cleanup);
    },

    async settleSessionCleanup(sessionId): Promise<BrokerSessionCleanupReport | undefined> {
      const cleanup = brokerCleanup.get(sessionId);
      if (cleanup === undefined) return undefined;
      while (cleanup.pending.size > 0) {
        await Promise.all([...cleanup.pending.values()]);
      }
      const report = cleanupReport(cleanup);
      // Object identity is the cleanup-generation binding. A late waiter must
      // never consume a newer generation installed under the same session id.
      if (report.state === "complete" && brokerCleanup.get(sessionId) === cleanup) {
        brokerCleanup.delete(sessionId);
      }
      return report;
    },

    async waitForAllBrokerCleanup(): Promise<readonly BrokerSessionCleanupReport[]> {
      // Admission is sealed before app shutdown calls this method, but loop in
      // case a session-dispose microtask registered cleanup immediately before
      // the seal became visible to its caller.
      while (true) {
        const pending = [...brokerCleanup.values()].flatMap(
          (cleanup) => [...cleanup.pending.values()],
        );
        if (pending.length === 0) break;
        await Promise.all(pending);
      }
      return Object.freeze(
        [...brokerCleanup.values()].map((cleanup) => cleanupReport(cleanup)),
      );
    },

    _resetForTest(): void {
      for (const entry of heldShells.values()) entry.terminate();
      heldShells.clear();
      for (const entry of [...shells.values()]) {
        entry.releaseOwner?.();
        entry.stopTracking?.();
        entry.observation?.revoke();
      }
      for (const entry of brokerShells.values()) {
        entry.releaseOwner?.();
        entry.observation?.revoke();
      }
      const entries = [...shells.values()];
      shells.clear();
      localCleanup.clear();
      brokerShells.clear();
      brokerCleanup.clear();
      for (const entry of entries) notify(entry);
    },
    _size(): number {
      return shells.size + brokerShells.size;
    },
  };
}

/** Process-wide singleton, mirroring managed-child-processes.ts. */
export const backgroundShellManager = createManager();

function bindForegroundShellHold(
  hold: HostShellSpawnDirectoryHold | undefined, child: ChildProcess, sessionId: string | undefined,
  policy?: HeldWindowsPolicy,
): HeldWindowsRun | undefined {
  const held = policy === undefined ? hold?.bind(child) : hold?.bind(child, policy);
  if (held !== undefined) backgroundShellManager.registerHeldLauncher(sessionId, child, held);
  return held;
}

const foregroundShellTasks = new Map<string, {
  sessionId: string;
  snapshot: (includeOutput: boolean) => ShellTask;
  background: () => ShellTaskActionResult;
}>();

export function listShellTasks(sessionId: string, outputFor?: string | null): ShellTask[] {
  return [
    ...[...foregroundShellTasks].filter(([, task]) => task.sessionId === sessionId).map(([id, task]) => task.snapshot(outputFor === undefined || outputFor === id)),
    ...backgroundShellManager.list(sessionId, outputFor),
  ];
}

export function listAllShellTasks(outputFor?: string | null): ConversationShellTask[] {
  return backgroundShellManager.list(undefined, outputFor);
}

export function stopAllShellTasks(sessionId?: string): void {
  for (const task of backgroundShellManager.list(sessionId, null)) {
    if (task.canStop) backgroundShellManager.stop(task.sessionId, task.shellId);
  }
}

export function controlShellTask(sessionId: string, action: ShellTaskAction, shellId?: string): ShellTaskActionResult {
  if (action === "background") {
    const task = shellId === undefined
      ? [...foregroundShellTasks.values()].reverse().find((task) => task.sessionId === sessionId)
      : foregroundShellTasks.get(shellId);
    if (!task || task.sessionId !== sessionId) return { ok: false, error: "shell-not-found" };
    return task.background();
  }
  if (shellId === undefined || backgroundShellManager.isBrokerShell(sessionId, shellId)) {
    return { ok: false, error: "shell-not-found" };
  }
  // Stopping cancels this session's existing child; it never starts another execution.
  return backgroundShellManager.stop(sessionId, shellId)
    ? { ok: true, shellId }
    : { ok: false, error: "shell-not-found" };
}

/**
 * The one shell teardown for an ending session, parent or sub-agent: stop its
 * background shells and held launchers, forget its saved working directory, and settle any
 * brokered cleanup. The caller decides what an unproven cleanup means.
 */
export async function endShellSession(sessionId: string, options?: { forDeletion: true }): Promise<BrokerSessionCleanupReport | undefined> {
  backgroundShellManager.disposeSession(sessionId);
  const shellCleanup = Promise.all([
    backgroundShellManager.stopSessionHeldShells(sessionId), backgroundShellManager.waitForLocalCleanup(sessionId),
  ]);
  const containedCleanup = raceWithTimeout(
    backgroundShellManager.stopSessionContainedShells(sessionId),
    TOOL_TIMEOUT_POLICY.containedBackgroundStopWaitMs,
    () => new ShellSessionCleanupError("shell-cleanup-unproven"),
  ).catch((error: unknown) => {
    if (options?.forDeletion) throw error;
    shellTaskLog.warn({ err: error }, "contained background shell stop is awaiting confirmation");
    return false;
  });
  const shellsStopped = options?.forDeletion === true
    ? raceWithTimeout(shellCleanup, TOOL_TIMEOUT_POLICY.windowsHoldStopMs, () => new ShellSessionCleanupError("shell-cleanup-unproven"))
    : shellCleanup;
  const [, containedStopped] = await Promise.all([shellsStopped, containedCleanup]);
  if (options?.forDeletion === true && (!containedStopped || backgroundShellManager.hasPendingHeldShells(sessionId))) {
    throw new ShellSessionCleanupError("shell-cleanup-unproven");
  }
  clearShellSessionCwd(sessionId);
  return await backgroundShellManager.settleSessionCleanup(sessionId);
}

export class ShellSessionCleanupError extends Error {
  constructor(readonly code: "shell-cleanup-unproven") {
    super("Background shell exit was not observed");
  }
}

/**
 * SafeBashExecutor (Tier A1) — non-interactive shell execution with
 * preflight detection for interactive scaffolds, timeout handling with
 * partial-output drain, graceful terminate→kill ladder, and output cap.
 *
 * AF3: the `cwd` sandbox check in `execute()` is a **heuristic hint**,
 * not a sandbox boundary. A user-supplied `input.cwd` that points outside
 * the session cwd is rejected before spawn, but the real enforcement of
 * which commands may run lives in {@link ../main/bash-ast-validator.ts}.
 * Do not rely on this function to stop shell escapes — only BashAstValidator
 * (Step 2.5 of the tool executor pipeline) prevents dangerous syntax.
 */

const hostShellExecutionFields = {
  executionMode: z.enum(["default", "host"]).optional().describe(
    "Use default execution, or explicitly request one foreground execution as the current user without OS sandboxing. Host execution follows the current permission mode and approval rules.",
  ),
  justification: z.string().optional().describe("Required nonblank reason for explicit host execution"),
};

/**
 * Opt-in memory scope shared by bash and powershell: the command and its cwd
 * override. Background and host requests keep the complete input identity;
 * reusable rules and approval persistence are decided by the permission pipeline.
 */
function shellApprovalMemoryScope(input: unknown): ApprovalMemoryScope | undefined {
  const args = input && typeof input === "object" ? input as Record<string, unknown> : {};
  if (typeof args.command !== "string" || args.command.length === 0) return undefined;
  if (args.run_in_background === true || args.executionMode === "host") return undefined;
  return { kind: "command", commandSha256: sha256Hex(args.command), cwd: typeof args.cwd === "string" ? args.cwd : null };
}

function validateHostShellExecutionRequest(
  input: { executionMode?: "default" | "host"; justification?: string; run_in_background?: boolean },
  ctx: z.RefinementCtx,
): void {
  if (input.executionMode !== "host") return;
  if (!input.justification?.trim()) {
    ctx.addIssue({ code: "custom", path: ["justification"], message: "Host execution requires a nonblank justification" });
  }
  if (input.run_in_background === true) {
    ctx.addIssue({ code: "custom", path: ["run_in_background"], message: "Host execution must run in the foreground" });
  }
}

export const BashToolInputSchema = z.object({
  ...hostShellExecutionFields,
  command: z.string().min(1).describe("Shell command to execute"),
  cwd: z.string().optional().describe(
    "Working directory for this call only; a relative path resolves from the session directory. " +
      "A `cd` in a foreground command carries into later bash calls of this session while the " +
      "directory stays inside the workspace or an allowed directory. Environment variables, " +
      "functions, and shell options do not persist between calls.",
  ),
  timeoutSeconds: shellTimeoutValueSchema.optional(),
  run_in_background: z
    .boolean()
    .optional()
    .describe(
      "Start a background command and return a session-bound shellId once it starts. " +
        "Read incremental output with bash_output and stop it with bash_kill. Available for eligible plain host, " +
        "brokered disposable, and isolated command blocks on macOS and Linux. An isolated block started in an " +
        "attended conversation has no fixed deadline. It stops on request, conversation close, app exit, or loss " +
        "of its container. Headless isolated starts default to 30 minutes and cap timeoutSeconds at 7200 seconds. " +
        "A running foreground command moved to the background keeps its original deadline. " +
        "Brokered workloads accept timeoutSeconds up to 3600 seconds. Plain local background shells run until " +
        "they exit, are stopped, or the session ends. On routes without background support, Bash waits " +
        "for completion and sets backgroundUnavailable.",
    ),
}).superRefine(validateHostShellExecutionRequest);

const INTERACTIVE_SCAFFOLDS = [
  "create-next-app",
  "npm create ",
  "pnpm create ",
  "yarn create ",
  "bun create ",
  "pnpm dlx ",
  "npm init ",
  "pnpm init ",
  "yarn init ",
  "bunx create-",
  "npx create-",
];

const NON_INTERACTIVE_MARKERS = [
  "--yes",
  " -y",
  "--skip-install",
  "--defaults",
  "--non-interactive",
  "--ci",
];

const canonicalBashTools = new WeakSet<object>();

export function isCanonicalBashTool(tool: unknown): tool is BashTool {
  return typeof tool === "object" && tool !== null && canonicalBashTools.has(tool);
}

function hasWindowsGitBashHostGuidance(): boolean {
  if (process.platform !== "win32") return false;
  // The boot probe publishes the Bash interpreter and MXC route together. Keep
  // conditional guidance stable across that publication without delaying the turn.
  const bashInterpreter = getCachedBashInterpreter();
  if (isWindowsShellRoutePending()) return !bashInterpreter || bashInterpreter.windowsFlavor === "msys";
  const activeCapability = detectMxcShellCapability();
  return activeCapability !== undefined && usesWindowsGitBashHost({
    platform: process.platform,
    requestedSandbox: isShellSandboxRequestedAtBoot(),
    activeCapability,
    shellSubstrate: "mxc",
    bashInterpreter,
  });
}

export class BashTool extends ZodTool<typeof BashToolInputSchema> {
  readonly awaitCancellationSettlement = true;
  constructor() {
    super();
    if (new.target === BashTool) canonicalBashTools.add(this);
  }

  readonly name = "bash";
  readonly unattendedEffect = "safe";
  private readonly baseDescription = BASH_COMMAND_HELP +
    "Recursive copying and archive creation/extraction remain blocked in this shell: use copy_path for files or " +
    "directory trees and extract_archive for tar or gzip-compressed tar extraction. Both require an absent exact " +
    "destination with an existing parent; no overwrite or merge. ZIP extraction and archive creation have no " +
    "built-in equivalent.";

  get description(): string {
    return this.baseDescription + (hasWindowsGitBashHostGuidance() ?
        " If Git Bash runs on the host, prefer PowerShell. Host commands usually need approval." : "");
  }
  readonly inputSchema = BashToolInputSchema;
  override readonly category: ToolCategory = "shell";

  override isReadOnly(_input: unknown): boolean {
    return false;
  }

  approvalCacheKey(input: unknown): string {
    const parsed = BashToolInputSchema.parse(input);
    return sha256Hex(JSON.stringify({ command: parsed.command, cwd: parsed.cwd ?? null }));
  }

  // The executor appends the sealed execution plan (host vs sandboxed) to the
  // memory key, so a sandboxed approval never answers for another substrate.
  approvalMemoryScope(input: unknown): ApprovalMemoryScope | undefined {
    return shellApprovalMemoryScope(input);
  }

  protected async executeTyped(
    input: z.infer<typeof BashToolInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    ctx.abortSignal?.throwIfAborted();
    const timeoutSeconds = input.timeoutSeconds ?? SHELL_DEFAULT_TIMEOUT_SECONDS;
    const suppliedHostShellPlan = ctx.hostShellExecutionPlan;
    if (suppliedHostShellPlan === undefined && ctx.metadata.sessionId !== undefined && isCanonicalBashTool(this)) {
      throw new Error("Conversation shell execution requires a host-issued plan.");
    }
    // Preflight: interactive scaffolds would hang on stdin.
    const preflightError = preflightInteractiveCommand(input.command);
    if (preflightError !== null) {
      const plan = ctx.hostShellExecutionPlan;
      if (plan !== undefined && isIssuedHostShellExecutionPlan(plan)) {
        startShellObservation(input.command, resolveHostShellWorkingDirectory(ctx.cwd, input.cwd))
          ?.finish({ kind: "not-run", reason: "denied" });
      }
      return {
        output: preflightError,
        isError: true,
        metadata: { interactiveRequired: true },
      };
    }

    let resolvedCwd: string;
    try {
      if (isWorkloadBrokerActive()) {
        const runtime = await import("../workload/runtime.js");
        const capability = await runtime.acquireBrokeredWorkloadCapability(ctx.abortSignal);
        resolvedCwd = runtime.resolveBrokeredWorkloadPath(capability, input.cwd ?? ".");
      } else {
        resolvedCwd = resolveHostShellWorkingDirectory(ctx.cwd, input.cwd);
      }
    } catch (error) {
      return brokerFailureResult(error);
    }
    // §691: the executor seals the host-shell substrate before permission
    // routing. The supplied plan must come from the live host provider; a
    // structural lookalike cannot downgrade an active the sandbox runtime route to plain spawn.
    if (
      suppliedHostShellPlan !== undefined &&
      !isIssuedHostShellExecutionPlan(suppliedHostShellPlan)
    ) {
      return {
        output: "spawn failed: shell execution plan was not issued by the host.",
        isError: true,
        metadata: { sandboxed: false, isolation: "none" },
      };
    }
    const hostShellPlan = suppliedHostShellPlan ?? getHostShellExecutionPlan(input.executionMode, "bash");
    if (hostShellPlan.executionRequest !== (input.executionMode ?? "default")) {
      return { output: "Shell execution request does not match the host plan.", isError: true };
    }
    const executionAuthority = consumeShellExecutionRoute({
      context: ctx,
      legacyPlan: hostShellPlan,
      toolName: "bash",
      command: input.command,
      cwd: resolvedCwd,
      timeoutSeconds,
      background: input.run_in_background ?? false,
    });
    const disposableExecution = executionAuthority?.route === "disposable-container";
    let brokeredAuthority: BrokeredShellAuthority | null;
    try {
      brokeredAuthority = await acquireBrokeredShellAuthority(
        executionAuthority,
        ctx.executionRouteGrant,
      );
    } catch (error) {
      return brokerFailureResult(error);
    }
    const identity = { command: input.command, requestedCwd: input.cwd, executionCwd: ctx.cwd, resolvedCwd,
      toolUseId: typeof ctx.metadata.toolUseId === "string" ? ctx.metadata.toolUseId : undefined, plan: hostShellPlan,
      verifiedShellCommand: ctx.verifiedShellCommand };
    if (brokeredAuthority !== null) {
      if (ctx.verifiedShellCommand !== undefined) return brokerFailureResult(new Error("workload-broker:unexpected-native-shell-proof"));
      if (ctx.preparedShellInvocation !== undefined) {
        disposePreparedShellInvocation(ctx.preparedShellInvocation);
        return brokerFailureResult(new Error("workload-broker:unexpected-host-shell-preparation"));
      }
      try {
        return input.run_in_background === true
          ? await startBrokeredBash(brokeredAuthority, input, resolvedCwd, ctx, hostShellPlan)
          : await runBrokeredBash(brokeredAuthority, input, resolvedCwd, ctx, hostShellPlan);
      } catch (error) {
        if (error instanceof ConversationShellRouteChangedError) throw error;
        return brokerFailureResult(error);
      }
    }
    if (disposableExecution && ctx.verifiedShellCommand !== undefined) {
      return { output: "Verified shell commands require a native host execution route.", isError: true };
    }
    if (ctx.unattendedGit !== undefined && !disposableExecution && hostShellPlan.mode === "os-sandbox") {
      if (ctx.preparedShellInvocation !== undefined) disposePreparedShellInvocation(ctx.preparedShellInvocation);
      return runUnattendedGitLine(ctx.unattendedGit.line, unattendedGitRun(ctx, ctx.unattendedGit, resolvedCwd, timeoutSeconds, "bash",
        (command, cwd, partContext) => this.executeTyped({ ...input, command, cwd }, partContext)));
    }
    const cwdViolation = withSharedWindowsPathFacts(() => validateShellWorkingDirectory(
      resolvedCwd,
      ctx.cwd,
      ctx.extraAllowedDirectories,
    ));
    if (cwdViolation) {
      const kind = cwdViolation.startsWith("Sensitive")
        ? "sensitive-path"
        : "sandbox-boundary";
      if (!disposableGrantRelaxesPathPolicy(executionAuthority, kind)) {
        return { output: cwdViolation, isError: true };
      }
    }
    if (
      !disposableExecution &&
      requiresExplicitHostShellApproval(hostShellPlan) &&
      !ctx.hostShellExecutionPermit
    ) {
      return { output: "spawn failed: this host shell execution requires a one-shot host approval permit.", isError: true, metadata: { sandboxed: false, isolation: "none" } };
    }
    let prepared: PreparedShellInvocation;
    try { prepared = ctx.preparedShellInvocation ?? prepareShellInvocation(identity, ctx.abortSignal); }
    catch (error) {
      ctx.abortSignal?.throwIfAborted();
      return { output: `spawn failed: shell preparation failed: ${(error as Error).message}`, isError: true,
        metadata: { sandboxed: false, isolation: "unavailable" } };
    }
    if (!matchesPreparedShellInvocation(prepared, identity)) {
      return { output: "spawn failed: shell preparation does not match this invocation.", isError: true };
    }
    const verifiedIdentity: VerifiedShellIdentity = { command: input.command, dialect: "bash", cwd: resolvedCwd };
    if (ctx.verifiedHostRead) {
      if (!ctx.hostShellExecutionPermit || !hasVerifiedHostRead(ctx.verifiedShellCommand, verifiedIdentity, hostShellPlan)) {
        return { output: "Verified host read lost its execution proof.", isError: true };
      }
    }
    const holdsOutput = verifiedShellRequiresResultCheck(ctx.verifiedShellCommand, verifiedIdentity);
    // Checked native reads release only bounded final output after reinspection.
    const outputCapture = holdsOutput ? undefined : captureFactoryFromContext(ctx);
    const outputProgress = holdsOutput ? undefined : toolOutputProgressFromMetadata(ctx.metadata);
    try {
    const enclosingRepository = hostShellPlan.substrate === "mxc" && hostShellPlan.platform === "darwin"
      ? await discoverEnclosingRepository(ctx.cwd, resolvedCwd, ctx.abortSignal) : undefined;
    const commandPathViolation = withSharedWindowsPathFacts(() => findShellPathPolicyViolation(
      input.command,
      resolvedCwd,
      ctx.cwd,
      checkedShellFolders(ctx),
      ctx.blockReadsOutsideWorkingDirectories === true,
      { ...preparedShellFacts(prepared), enclosingReadRoot: enclosingRepository?.root, answeredRoots: ctx.answeredRoots },
    ));
    if (
      commandPathViolation &&
      !(commandPathViolation.kind === "analysis-limit" && ctx.shellAnalysisLimitAdmitted === true) &&
      !(commandPathViolation.kind === "recursive-traversal" && ctx.verifiedHostRead) &&
      !disposableGrantRelaxesPathPolicy(executionAuthority, commandPathViolation.kind)
    ) {
      return { output: commandPathViolation.reason, isError: true };
    }


    // Explicit host requests and the Windows Plan B select a plain host child.
    // Its opaque permit follows the current policy decision for this exact
    // command/cwd/tool-use tuple and is consumed before spawn.
    let hostSpawnAuthorization: HostShellSpawnAuthorization | undefined;
    if (ctx.hostShellExecutionPermit || !disposableExecution && requiresExplicitHostShellApproval(hostShellPlan)) {
      const spawnAuthorization = consumeHostShellExecutionPermitForSpawn({
        permit: ctx.hostShellExecutionPermit,
        plan: hostShellPlan,
        toolName: "bash",
        toolUseId:
          typeof ctx.metadata.toolUseId === "string"
            ? ctx.metadata.toolUseId
            : undefined,
        command: input.command,
        requestedCwd: input.cwd,
        executionCwd: ctx.cwd,
        resolvedCwd,
        timeoutSeconds,
        executionMode: input.executionMode ?? "default",
        justification: input.justification,
        runInBackground: input.run_in_background ?? false,
        shellEnvironment: preparedShellFacts(prepared).environment,
        allowedDirectories: process.platform === "win32"
          ? () => canonicalizeHostShellAllowedDirectories(ctx.extraAllowedDirectories)
          : canonicalizeHostShellAllowedDirectories(ctx.extraAllowedDirectories),
      });
      if (spawnAuthorization === undefined) {
        if (authorizeShellStart(hostShellPlan) === "route-changed") throw new ConversationShellRouteChangedError();
        return {
          output: `spawn failed: ${HOST_SHELL_AUTHORIZATION_REVOKED_ERROR}`,
          isError: true,
          metadata: { sandboxed: false, isolation: "none" },
        };
      }
      hostSpawnAuthorization = spawnAuthorization;
    }
    if (!disposableExecution && hostShellPlan.mode === "blocked") {
      return {
        output: blockedShellPlanDenial(hostShellPlan) !== undefined
          ? `spawn failed: ${blockedShellPlanDenial(hostShellPlan)?.reason}`
          : "spawn failed: the sandbox runtime shell tools require filesystem and process isolation; " +
            "the active sandbox is only partially confined.",
        isError: true,
        metadata: { sandboxed: false, isolation: "none" },
      };
    }
    if (!disposableExecution && hostShellPlan.mode === "os-sandbox" && isWindowsContainerShell(hostShellPlan)) {
      // Git Bash (MSYS2) cannot start inside an MXC container: its runtime is
      // denied the named-object directory it creates at startup (measured,
      // 0xC0000022, in every session). The PowerShell tool runs contained;
      // an explicit host request still runs Bash after approval.
      startShellObservation(input.command, resolvedCwd)
        ?.finish({ kind: "not-run", reason: "container-refused" });
      return {
        output: MXC_BASH_UNAVAILABLE_MESSAGE,
        isError: true,
        metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" },
      };
    }
    if (hostShellPlan.mode === "os-sandbox") {
      const spawnCwd = hostSpawnAuthorization?.cwdIdentity.realpath ?? resolvedCwd;
      const sessionId = boundarySessionOf(ctx);
      const contained = hostShellPlan.substrate === "mxc" &&
        (hostShellPlan.platform === "darwin" || hostShellPlan.platform === "linux");
      const backgroundable = contained && sessionId !== undefined && !holdsOutput &&
        hostSpawnAuthorization === undefined && !hostShellPlan.requiresExplicitUserApproval;
      const startInBackground = backgroundable && input.run_in_background === true;
      // The executor binds before approval. Direct tool callers bind after the
      // same path check; an existing binding never consults ambient state again.
      bindPreparedShellExecutableReadPaths(prepared);
      // Write-jail = canonicalized union of the owner plugin sandbox root
      // (when plugin-owned) and the in-scope allowed directories
      // (cwd ∪ user-authorized extras). cwd stays readable but is no
      // longer the write boundary.
      const writePaths = deriveSandboxWritePaths({
        ...(ctx.ownerPluginSandboxRoot !== undefined
          ? { ownerPluginSandboxRoot: ctx.ownerPluginSandboxRoot }
          : {}),
        allowedDirectories: [spawnCwd, ...ctx.extraAllowedDirectories],
      }, sessionId);
      const checked = await checkedShellResult(() => spawnWithSandbox(
        input.command,
        spawnCwd,
        writePaths,
        input.timeoutSeconds, prepared, ctx.savedFileDenies, ctx.secretsClosedIn, ctx.abortSignal, outputCapture,
        outputProgress, sessionId, hostSpawnAuthorization, hostShellPlan,
        backgroundable ? { start: startInBackground,
          headless: ctx.headless === true || startedOnCommandLine(currentEffectGateContext()?.permissionContext?.start) } : undefined,
        ctx.cwd, enclosingRepository, ctx.newRepositories, ctx.privateRead,
      ), ctx.verifiedShellCommand, verifiedIdentity, ctx.abortSignal,
        { command: input.command, cwd: spawnCwd, plan: hostShellPlan });
      if (checked.refused) return checked.result;
      return withBackgroundUnavailable(
        trackSessionCwd(checked.result, resolvedCwd, ctx, checked.observation),
        input.run_in_background === true && !startInBackground,
      );
    }

    // The plain host route can detach only when no one-shot approval is spent.
    if (
      input.run_in_background === true &&
      !holdsOutput &&
      ((!hostShellPlan.requiresExplicitUserApproval && hostSpawnAuthorization === undefined) || disposableExecution)
    ) {
      await refreshShellRemoteAuthority();
      assertShellRemoteAuthority();
      const result = await spawnBackground(input.command, hostSpawnAuthorization?.cwdIdentity.realpath ?? resolvedCwd,
        sessionIdFromContext(ctx), prepared, hostShellPlan, hostSpawnAuthorization, ctx.abortSignal, outputCapture);
      return disposableExecution ? withDisposableExecutionMetadata(result) : withUnsandboxedExecutionPlan(result, hostShellPlan);
    }

    const checked = await checkedShellResult((validateInputs) => spawnWithTimeout(
      input.command, hostSpawnAuthorization?.cwdIdentity.realpath ?? resolvedCwd, timeoutSeconds, prepared, hostShellPlan, ctx.abortSignal,
      outputCapture, outputProgress, hostSpawnAuthorization,
      sessionIdFromContext(ctx), !holdsOutput && !hostShellPlan.requiresExplicitUserApproval && hostSpawnAuthorization === undefined &&
        !disposableExecution && process.platform !== "win32",
      holdsOutput, validateInputs,
    ), ctx.verifiedShellCommand, verifiedIdentity, ctx.abortSignal,
      { command: input.command, cwd: resolvedCwd, plan: hostShellPlan, disposable: disposableExecution }, ctx.verifiedHostRead);
    if (checked.refused) return checked.result;
    if (checked.result.preExecutionRefusal === "executable-changed") {
      return markShellExecutableRefusal({ ...checked.result, metadata: { ...checked.result.metadata,
        sandboxed: false, isolation: "none", sandboxExecutionPlan: getHostShellExecutionPlanAuditProjection(hostShellPlan) } });
    }
    // A disposable route's directory belongs to its own lifecycle, not the
    // host session's.
    const plainResult = disposableExecution
      ? withoutReportedCwd(checked.result)
      : trackSessionCwd(checked.result, resolvedCwd, ctx, checked.observation);
    if (disposableExecution) {
      return withBackgroundUnavailable(
        withDisposableExecutionMetadata(plainResult),
        input.run_in_background === true,
      );
    }
    return withBackgroundUnavailable(withUnsandboxedExecutionPlan(plainResult, hostShellPlan), input.run_in_background === true);
    } finally {
      disposePreparedShellInvocation(prepared);
    }
  }
}

/**
 * A plain child that ran without the OS isolation the user asked for, or by
 * explicit request, carries its public plan projection in the result so the
 * chat and audit can name why ("sandbox unavailable", "explicit host"). An
 * ordinary sandbox-off run does not: the user chose it.
 */
function recordsUnsandboxedExecutionPlan(plan: HostShellExecutionPlan): boolean {
  if (plan.requiresExplicitUserApproval) return true;
  // Not requested (setting off, or no sandbox on this platform) is the
  // ordinary sandbox-off run; every other reason is a degradation to name.
  return plan.fallbackReason !== "none"
    && plan.fallbackReason !== "disabled-by-setting"
    && plan.fallbackReason !== "platform-unsupported";
}

function withUnsandboxedExecutionPlan<T extends ToolExecutionResult>(result: T, plan: HostShellExecutionPlan): T {
  if (!recordsUnsandboxedExecutionPlan(plan)) return result;
  return {
    ...result,
    metadata: {
      ...result.metadata,
      sandboxed: false,
      isolation: "none",
      sandboxExecutionPlan: getHostShellExecutionPlanAuditProjection(plan),
    },
  };
}

function withoutReportedCwd(result: SpawnResult): SpawnResult {
  const { reportedCwd: _reportedCwd, ...rest } = result;
  return carrySandboxBlock(result, rest);
}

/**
 * Carry a foreground command's final directory into the session. Only a
 * directory change made by the command itself moves the session: a per-call
 * `cwd` override that the command did not leave stays per-call. Only a run
 * that exited 0 moves it; any other run keeps the session where it was. A directory
 * outside the workspace and allowed directories resets the session to the
 * workspace root and says so in the result.
 */
function trackSessionCwd(result: SpawnResult, startCwd: string, ctx: ToolExecutionContext, observation?: AgentTerminalObservationLease): SpawnResult {
  const reported = result.reportedCwd;
  const rest = withoutReportedCwd(result);
  if (reported === undefined || result.metadata.returncode !== 0 || result.metadata.timedOut === true || result.metadata.aborted === true) return rest;
  const finalCwd = pathResolve(reported);
  if (finalCwd === pathResolve(startCwd)) return rest;
  const sessionId = ctx.metadata.sessionId;
  const violation = validateShellWorkingDirectory(finalCwd, ctx.cwd, ctx.extraAllowedDirectories);
  if (violation === null) {
    recordShellSessionCwd(sessionId, ctx.cwd, finalCwd);
    observation?.setNextCwd?.(finalCwd);
    return rest;
  }
  recordShellSessionCwd(sessionId, ctx.cwd, ctx.cwd);
  observation?.setNextCwd?.(pathResolve(ctx.cwd));
  return carrySandboxBlock(rest, {
    ...rest,
    output: `${rest.output}\n\nShell working directory reset to ${pathResolve(ctx.cwd)}: ` +
      `${finalCwd} is outside the workspace and allowed directories.`,
    metadata: { ...rest.metadata, cwdReset: true },
  });
}

/** Post-run clamp seam: path policy keeps real commands from reaching it. */
export const _trackShellSessionCwdForTest = trackSessionCwd;

/** Session id threaded by the executor in ctx.metadata; used to scope background shells. */
function sessionIdFromContext(ctx: ToolExecutionContext): string {
  const raw = ctx.metadata["sessionId"];
  return typeof raw === "string" && raw !== "" ? raw : "unknown";
}

/**
 * Flag a synchronous result that was produced because backgrounding was
 * requested but unavailable on the active execution path (the OS sandbox or a
 * requested-sandbox approval fallback). The command still ran; the caller just
 * did not get a background handle. (The `blocked` plan returns its error before
 * this wrap, so it never carries the flag — nothing ran to background.)
 */
function withBackgroundUnavailable(result: SpawnResult, requested: boolean): SpawnResult {
  if (!requested) return result;
  return carrySandboxBlock(result, { ...result, metadata: { ...result.metadata, backgroundUnavailable: true } });
}

function withDisposableExecutionMetadata<
  T extends { readonly metadata?: Record<string, unknown> },
>(result: T): T & { metadata: Record<string, unknown> } {
  return carrySandboxBlock(result, {
    ...result,
    metadata: {
      ...(result.metadata ?? {}),
      sandboxed: true,
      isolation: "disposable-container",
    },
  });
}

async function captureBrokerForegroundOutput(
  raw: string,
  ctx: ToolExecutionContext,
): Promise<{ output: string; outputArtifact?: ToolOutputArtifactInfo }> {
  const truncated = raw.replace(/\r\n/g, "\n").trim().length > OUTPUT_CAP;
  if (!truncated) return { output: formatOutput(raw) };
  const factory = captureFactoryFromContext(ctx);
  if (!factory) return { output: formatOutput(raw) };
  const capture = factory();
  const bytes = Buffer.from(raw, "utf8");
  if (!capture.append(bytes)) await capture.waitForDrain();
  return {
    output: formatOutput(raw, true),
    outputArtifact: await capture.finish(false),
  };
}

function workloadTerminalReceipt(
  result: WorkloadBrokerSuccessResults["shell.run"],
): Record<string, unknown> {
  return {
    status: result.status,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
    oomDelta: result.oomDelta,
    ownedResourcesZero: result.ownedResourcesZero,
    receiptDigest: result.receiptDigest,
  };
}

function brokerShellFailureOutcome(sent: boolean, signal?: AbortSignal): ObservedCommandOutcome {
  return sent
    ? { kind: "ran", exitCode: null, status: signal?.aborted ? "cancelled" : "failed" }
    : { kind: "not-run", reason: signal?.aborted ? "cancelled-before-start" : "container-refused" };
}

async function runBrokeredBash(
  authority: BrokeredShellAuthority,
  input: z.infer<typeof BashToolInputSchema>,
  resolvedCwd: string,
  ctx: ToolExecutionContext,
  plan: HostShellExecutionPlan,
): Promise<ToolExecutionResult> {
  const timeoutMs = resolveShellTimeoutMs(input.timeoutSeconds ?? SHELL_DEFAULT_TIMEOUT_SECONDS);
  if (timeoutMs > WORKLOAD_BROKER_LIMITS.maximumTimeoutMs) {
    return brokerFailureResult(new Error(
      `workload-broker:timeout-limit: brokered execution accepts at most ${WORKLOAD_BROKER_LIMITS.maximumTimeoutMs / 1000} seconds; retry with a smaller timeoutSeconds`,
    ));
  }
  const observation = beginShellCommandObservation({ command: input.command, cwd: resolvedCwd, outputAvailability: "on-completion" });
  let completed = false;
  let sent = false;
  try {
  await raceWithAbort(refreshShellRemoteAuthority(), ctx.abortSignal);
  ctx.abortSignal?.throwIfAborted();
  assertShellRemoteAuthority();
  if (authorizeShellStart(plan) === "route-changed") throw new ConversationShellRouteChangedError();
  const result = await authority.runtime.executeBrokeredWorkloadRequest(
    authority.capability,
    "shell.run",
    {
      command: input.command,
      cwd: resolvedCwd,
      timeoutMs,
    },
    authority.correlationAuthority,
    ctx.abortSignal,
    () => { sent = true; },
  );
  if (!("status" in result)) return withBrokerTransportMetadata(result);
  observation?.write(result.output);
  observation?.finish({ kind: "ran", exitCode: result.exitCode, status: result.cancelled ? "cancelled" : workloadTerminalIsError(result) ? "failed" : "completed" });
  completed = true;
  const captured = await captureBrokerForegroundOutput(result.output, ctx);
  const completion = workloadCompletionSentence(result);
  const output = completion === undefined
    ? captured.output
    : captured.output === "(no output)"
      ? completion
      : `${captured.output}\n${completion}`;
  return {
    output,
    isError: workloadTerminalIsError(result),
    metadata: {
      source: "workload-broker",
      executionTransport: "workload-broker",
      sandboxed: true,
      isolation: "disposable-container",
      workloadReceipt: workloadTerminalReceipt(result),
      returncode: result.exitCode,
      ...(result.timedOut ? { timedOut: true } : {}),
      ...(result.cancelled ? { aborted: true } : {}),
      ...(captured.outputArtifact === undefined
        ? {}
        : { outputArtifact: captured.outputArtifact }),
    },
  };
  } finally {
    // A transport failure after dispatch does not prove the broker withheld the start.
    if (!completed) observation?.finish(brokerShellFailureOutcome(sent, ctx.abortSignal));
  }
}

async function startBrokeredBash(
  authority: BrokeredShellAuthority,
  input: z.infer<typeof BashToolInputSchema>,
  resolvedCwd: string,
  ctx: ToolExecutionContext,
  plan: HostShellExecutionPlan,
): Promise<ToolExecutionResult> {
  const timeoutMs = resolveShellTimeoutMs(input.timeoutSeconds ?? SHELL_DEFAULT_TIMEOUT_SECONDS);
  const capabilityExpiresAt = Date.parse(authority.capability.expiresAt);
  const requiredOperations = ["shell.start", "shell.read", "shell.kill"] as const;
  if (requiredOperations.some(
    (operation) => !authority.capability.allowedOperations.includes(operation),
  )) {
    return brokerFailureResult(
      new Error("workload-broker:background-lifecycle-operations-unavailable"),
    );
  }
  if (
    timeoutMs > WORKLOAD_BROKER_LIMITS.maximumTimeoutMs
  ) {
    return brokerFailureResult(new Error(
      `workload-broker:timeout-limit: brokered execution accepts at most ${WORKLOAD_BROKER_LIMITS.maximumTimeoutMs / 1000} seconds; retry with a smaller timeoutSeconds`,
    ));
  }
  if (
    !Number.isFinite(capabilityExpiresAt) ||
    capabilityExpiresAt - Date.now() < timeoutMs + BROKER_BACKGROUND_LIFETIME_GUARD_MS
  ) {
    return brokerFailureResult(
      new Error("workload-broker:background-capability-lifetime-insufficient"),
    );
  }
  const observation = beginShellCommandObservation({ command: input.command, cwd: resolvedCwd, outputAvailability: "on-completion" });
  let registered = false;
  let sent = false;
  try {
  ctx.abortSignal?.throwIfAborted();
  if (authorizeShellStart(plan) === "route-changed") throw new ConversationShellRouteChangedError();
  const result = await authority.runtime.executeBrokeredWorkloadRequest(
    authority.capability,
    "shell.start",
    {
      command: input.command,
      cwd: resolvedCwd,
      timeoutMs,
    },
    authority.correlationAuthority,
    ctx.abortSignal,
    () => { sent = true; },
  );
  if (isBrokerTransportToolResult(result)) return withBrokerTransportMetadata(result);
  if (result.isError) {
    return withBrokerTransportMetadata({ output: result.output, isError: true });
  }
  const brokerReceipt = authority.runtime.getWorkloadBrokerResponseReceipt(result);
  if (brokerReceipt === undefined) {
    return brokerFailureResult(new Error("workload-broker:start-correlation-receipt-missing"));
  }
  const shellId = backgroundShellManager.registerBroker({
    ownerSignal: turnExtensionPolicyContext.getStore()?.ownerSignal,
    sessionId: sessionIdFromContext(ctx),
    command: input.command,
    executionId: result.executionId,
    capability: authority.capability,
    parent: authority.runtime.issueWorkloadBackgroundParent(result),
    offset: result.offset,
    observation,
  });
  registered = true;
  return {
    output: JSON.stringify({
      backgrounded: true,
      shellId,
      status: "running",
      hint:
        "Read output with bash_output({ shellId }); stop it with bash_kill({ shellId }). " +
        "This shell is managed by the session and is stopped when the session ends.",
    }),
    isError: false,
    metadata: {
      backgrounded: true,
      shellId,
      source: "workload-broker",
      executionTransport: "workload-broker",
      sandboxed: true,
      isolation: "disposable-container",
    },
  };
  } finally {
    if (!registered) observation?.finish(brokerShellFailureOutcome(sent, ctx.abortSignal));
  }
}

/**
 * Spawn a plain host-shell child that outlives this call and hand it to the
 * background-shell manager (which tracks it for quit-kill and owns its output
 * buffer). Returns immediately with the shell id. Uses the same secret-stripped
 * environment as {@link spawnWithTimeout}; `timeoutSeconds` does not apply — a
 * background shell runs until it exits, bash_kill, session end, or app quit.
 */
async function spawnBackground(command: string, cwd: string, sessionId: string, prepared: PreparedShellInvocation,
  plan: HostShellExecutionPlan, authorization?: HostShellSpawnAuthorization, signal?: AbortSignal, outputCaptureFactory?: BoundOutputCaptureFactory): Promise<SpawnResult> {
  const releaseClaim = claimPreparedShellInvocation(prepared);
  try {
   const prelude = authorization === undefined ? undefined : hostShellWorkingDirectoryPrelude(authorization.cwdIdentity, "bash", process.platform);
   const { shell, argv, environment: env } = preparedShellCommand(prepared, prelude);
  if (process.platform === "win32" && shell.windowsFlavor !== "msys") {
    return {
      output: "Background Bash requires a confirmed native Windows shell. Process ownership is unavailable for this interpreter; this command was not started.",
      isError: true,
      metadata: { backgroundUnavailable: true },
    };
  }
  if (process.platform !== "win32") {
    const refusal = backgroundShellManager.capacityRefusal(sessionId, false);
    if (refusal !== undefined) {
      startShellObservation(command, cwd)?.finish({ kind: "not-run", reason: "denied" });
      return { output: refusal, isError: true, metadata: {} };
    }
  }
  let observation: AgentTerminalObservationLease | undefined;
  let shellId: string | undefined;
  let spawned: ChildProcess | undefined;
  let control: HostShellControl | undefined;
  const assertNativeRelease = preparedShellFacts(prepared).windowsNativeInvocation === undefined ? undefined : () => assertPreparedShellAvailable(prepared);
  try {
    const launch = (hold?: HostShellSpawnDirectoryHold) => {
      signal?.throwIfAborted();
      assertManagedChildProcessAdmissionOpen("tool:bash:background");
      observation = startShellObservation(command, cwd);
      if (prelude === undefined && authorizeShellStart(plan) === "route-changed") throw new ConversationShellRouteChangedError();
      try { assertPreparedShellAvailable(prepared); }
      catch (error) {
        observation?.finish({ kind: "not-run", reason: "denied" });
        observation = undefined;
        throw error;
      }
      const releaseImages = holdPreparedWindowsNativeImages(prepared);
      const child = spawnWithImageHold(releaseImages, (): ChildProcess => process.platform === "win32"
        ? spawnWindowsJobProcess(shell.cmd, [...argv], { cwd, env }, hold)
        : spawn(shell.cmd, [...argv], {
          cwd,
          stdio: prelude === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", "pipe"],
          env,
          shell: false,
          detached: true,
        }));
      spawned = child;
      const held = hold?.bind(child);
      const cleanup = transferPreparedShellInvocation(prepared);
      if (held === undefined) child.once("close", cleanup);
      else void held.verdict.then(cleanup);
      control = prelude === undefined || authorization === undefined ? undefined : attachHostShellControlChannel(
        child, authorization, plan, AbortSignal.any([AbortSignal.timeout(TOOL_TIMEOUT_POLICY.shellCeilingGraceMs), ...(signal ? [signal] : [])]),
        undefined, assertNativeRelease,
      );
      return backgroundShellManager.register({
        ownerSignal: turnExtensionPolicyContext.getStore()?.ownerSignal,
        sessionId,
        command,
        child,
        held,
        startedAt: new Date().toISOString(),
        killProcessGroup: hostPlatform.spawn.killGroup,
        observation,
        control,
        outputCaptureFactory,
      });
    };
    signal?.throwIfAborted();
    shellId = authorization === undefined || prelude !== undefined ? launch()
      : await withHostShellExecutionHandoff(authorization, (hold) => {
          assertShellRemoteAuthority();
          return launch(hold);
        }, refreshShellRemoteAuthority);
    if (shellId === undefined) throw new Error(HOST_SHELL_AUTHORIZATION_REVOKED_ERROR);
  } catch (error) {
    control?.dispose();
    observation?.finish(hostProcessOutcome(spawned, control, { exitCode: null, status: signal?.aborted ? "cancelled" : "failed" }));
    throw error;
  }
  if (control !== undefined) {
    const start = await control.ready;
    if (start !== "start") {
      control.dispose();
      observation?.finish({ kind: "not-run", reason: "denied" });
      signal?.throwIfAborted();
      if (start === "route-changed") throw new ConversationShellRouteChangedError();
      throw control.ruleRefusal ?? control.releaseRefusal ?? new Error(HOST_SHELL_AUTHORIZATION_REVOKED_ERROR);
    }
  }
  observation?.markBackground?.(shellId);
  return {
    output: JSON.stringify({
      backgrounded: true,
      shellId,
      status: "running",
      // The lifetime belongs in the result, not only in the schema: this is the
      // last thing the model reads before it decides whether the process is
      // still there later. Saying only how to read and stop it left the model
      // free to assume it outlives the session -- on a benchmark it reported a
      // gRPC server as "still running for the client to connect to" after the
      // turn had already killed it.
      hint:
        "Read output with bash_output({ shellId }); stop it with bash_kill({ shellId }). " +
        "This shell is managed by the session and is stopped when the session ends. " +
        "Descendants that leave the owned process group may survive its cleanup.",
    }),
    isError: false,
    metadata: { backgrounded: true, shellId },
  };
  } finally { releaseClaim(); }
}

function preflightInteractiveCommand(command: string): string | null {
  const lowered = command.toLowerCase();
  const hasScaffold = INTERACTIVE_SCAFFOLDS.some((marker) => lowered.includes(marker));
  const hasNonInteractive = NON_INTERACTIVE_MARKERS.some((marker) =>
    lowered.includes(marker),
  );
  if (hasScaffold && !hasNonInteractive) {
    return (
      "This command appears to require interactive input before it can continue. " +
      "The bash tool is non-interactive, so it cannot answer installer/scaffold prompts live. " +
      "Prefer non-interactive flags (for example --yes, -y, --skip-install, --defaults, --non-interactive), " +
      "or open the command in a terminal tab for interactive input."
    );
  }
  return null;
}

interface SpawnResult {
  output: string;
  isError: boolean;
  metadata: Record<string, unknown>;
  notice?: string;
  preExecutionRefusal?: "executable-changed";
  /**
   * Host path of the directory a completed foreground command ended in, from
   * the cwd probe. Absent after a timeout, cancellation, spawn failure, or a
   * shell that never reached the probe. Never forwarded to the model as-is.
   */
  reportedCwd?: string;
}

async function verifiedShellOutputRefusal(handle: VerifiedShellCommand | undefined, identity: VerifiedShellIdentity): Promise<SpawnResult | undefined> {
  const refusal = await verifiedShellResultRefusal(handle, identity);
  return refusal === undefined ? undefined : { output: refusal, isError: true, metadata: {} };
}

/** Reinspect checked executions whether they return a result or fail to spawn. */
async function checkedShellResult<T extends ToolExecutionResult>(
  execute: (validateInputs?: () => Promise<boolean>) => Promise<T>,
  handle: VerifiedShellCommand | undefined,
  identity: VerifiedShellIdentity,
  signal: AbortSignal | undefined,
  attempt: { command: string; cwd: string; plan: HostShellExecutionPlan; disposable?: boolean },
  validateAtHandoff = false,
): Promise<{ result: T | SpawnResult; refused: boolean; observation?: AgentTerminalObservationLease }> {
  const requiresResultCheck = verifiedShellRequiresResultCheck(handle, identity);
  // Agent observation of a checked execution follows the same quarantine as its result: no output before revalidation, none at all on refusal.
  const leases: AgentTerminalObservationLease[] = [];
  const observationScope = { held: requiresResultCheck, attemptedObservation: false, leases };
  let launchRefusal: SpawnResult | undefined;
  const inputs: { hold?: Awaited<ReturnType<typeof holdVerifiedShellInputs>> } = {};
  const validateInputs = validateAtHandoff ? async () => {
    inputs.hold ??= await holdVerifiedShellInputs(handle, identity);
    const refusal = await verifiedShellLaunchRefusal(handle, identity)
      ?? (inputs.hold?.isHeld() === false ? "Verified read refused: the inspected directory hold was lost." : undefined);
    launchRefusal = refusal === undefined ? undefined : { output: refusal, isError: true, metadata: {} };
    return launchRefusal === undefined;
  } : undefined;
  let result: T | SpawnResult;
  try {
    result = await shellObservations.run(observationScope, () => execute(validateInputs));
  } catch (error) {
    if (error instanceof HeadlessHostRuleRequiredError) {
      if (!observationScope.attemptedObservation && !attempt.disposable) {
        startShellObservation(attempt.command, attempt.cwd)?.finish({ kind: "not-run", reason: "denied" });
      }
      for (const observation of leases) observation.releaseHeldOutput(false);
      throw error;
    }
    if (!requiresResultCheck || error instanceof ConversationShellRouteChangedError) throw error;
    const prefix = identity.dialect === "powershell" ? "PowerShell " : "";
    result = { output: `${prefix}spawn failed: ${errorMessage(error)}`, isError: true, metadata: {} };
  } finally {
    if (inputs.hold?.isHeld() === false) {
      launchRefusal = { output: "Verified read refused: the inspected directory hold was lost.", isError: true, metadata: {} };
    }
    await inputs.hold?.release();
  }
  if (!observationScope.attemptedObservation && result.isError && !attempt.disposable) {
    const reason = signal?.aborted ? "cancelled-before-start" : attempt.plan.sandboxed ? "container-refused" : "denied";
    startShellObservation(attempt.command, attempt.cwd)?.finish({ kind: "not-run", reason });
  }
  const abortedBeforeCheck = signal?.aborted === true;
  const refusal = launchRefusal ?? await verifiedShellOutputRefusal(handle, identity);
  // A call cancelled while its repository evidence was re-read releases no held output.
  // Cancellation observed earlier keeps the execution's own result, as before.
  if (!abortedBeforeCheck && signal?.aborted) {
    if (requiresResultCheck) for (const observation of leases) observation.releaseHeldOutput(false);
    signal.throwIfAborted();
  }
  if (requiresResultCheck) for (const observation of leases) observation.releaseHeldOutput(refusal === undefined);
  return refusal === undefined ? { result, refused: false, observation: leases.at(-1) } : { result: refusal, refused: true };
}

async function refreshShellRemoteAuthority(): Promise<void> {
  const gate = currentEffectGateContext();
  if (!await refreshRemoteControllerBoundToSession(gate?.permissionContext?.remoteControllerAuthority, gate?.sessionId)) throw new Error("remote-controller-revoked");
}

function assertShellRemoteAuthority(): void {
  const gate = currentEffectGateContext();
  gate?.assertShellAttendance?.();
  if (!isRemoteControllerBoundToSession(gate?.permissionContext?.remoteControllerAuthority, gate?.sessionId)) throw new Error("remote-controller-revoked");
}

function ambientShellEgressContext(toolApprovalWait: ToolApprovalWait, onUnanswered: NonNullable<ShellEgressContext["onUnanswered"]>): ShellEgressContext {
  const gate = currentEffectGateContext();
  return {
    sessionId: gate?.sessionId,
    headless: gate?.headless === true,
    toolApprovalWait,
    onUnanswered,
    onNoApprover: captureEffectNoApprover(),
    permissionContext: gate?.permissionContext,
    onNetworkContact: gate?.onNetworkContact,
    workspaceRoot: currentToolExecutionCwd(),
    approvalSurface: gate !== undefined && !nobodyToAsk(gate) ? "interactive" : "unavailable",
  };
}


// Failure text copied into a result or log: at most four messages from up to two aggregate levels, each redacted and cut to 500 bytes.
// A message too long to redact whole is left out, since a cut could split what a redactor must see whole.
const SHOWN_FAILURES = 4;
const FAILURE_DEPTH = 2;
const FAILURE_SCAN_CHARS = 4096;
const FAILURE_MESSAGE_BYTES = 500;
const FAILURE_UNAVAILABLE = "failure details unavailable";

function clipUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes - 3;
  // Back up to the start of a character; the `…` takes the last three bytes.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return `${bytes.subarray(0, end).toString("utf8")}…`;
}

function validatedErrorCode(error: unknown): string | undefined {
  try {
    const code: unknown = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    return typeof code === "string" && /^(?:E[A-Z0-9]{1,31}|ERR_[A-Z0-9_]{1,60})$/u.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

// "shown" keeps a system error's message; "code" keeps only its validated code, since a Node spawn, spawnSync or fs error names host
// paths in its message, `syscall`, `path` and `spawnargs`. Only a `syscall` or `spawnargs` marks one: Ave's own errors may carry a `path`.
type SystemErrorText = "shown" | "code";

// The text of a string or a verified Error, bounded before anything reads it further; any other value has none.
function boundedFailureText(error: unknown, systemErrors: SystemErrorText): string | undefined {
  if (systemErrors === "code" && error instanceof Error && ("syscall" in error || "spawnargs" in error)) {
    const code = validatedErrorCode(error);
    return code === undefined ? "host system error" : `host system error ${code}`;
  }
  const raw: unknown = typeof error === "string" ? error : error instanceof Error ? error.message : undefined;
  if (typeof raw !== "string") return undefined;
  if (raw.length > FAILURE_SCAN_CHARS) return `failure message omitted (${raw.length} characters)`;
  return redactHomePathsInText(scrubDiagnosticSecrets(raw));
}

// A failure followed by up to two causes its text does not already carry. Each read stands alone, so an unreadable cause never erases its error.
function failureMessage(error: unknown, systemErrors: SystemErrorText): string {
  let text: string;
  try {
    text = boundedFailureText(error, systemErrors) ?? FAILURE_UNAVAILABLE;
  } catch {
    return FAILURE_UNAVAILABLE;
  }
  const seen: unknown[] = [error];
  for (let depth = 0; depth < FAILURE_DEPTH; depth++) {
    try {
      const current = seen.at(-1);
      const cause: unknown = current instanceof Error ? current.cause : undefined;
      if (cause === undefined || seen.includes(cause)) break;
      seen.push(cause);
      const causeText = boundedFailureText(cause, systemErrors);
      if (causeText !== undefined && !text.includes(causeText)) text = `${text}: ${causeText}`;
    } catch {
      break;
    }
  }
  return clipUtf8(text, FAILURE_MESSAGE_BYTES);
}

function aggregateMembers(error: unknown): readonly unknown[] | undefined {
  try {
    const members: unknown = error instanceof AggregateError ? error.errors : undefined;
    return Array.isArray(members) && members.length > 0 ? members : undefined;
  } catch {
    return undefined;
  }
}

// Never throws. An aggregate already on the path is shown by its message, so a member shared by two branches still shows in both.
// Every member is read on its own: one that cannot be read shows as unavailable and leaves the others standing.
function shellFailureText(errors: readonly unknown[], systemErrors: SystemErrorText = "shown"): string {
  const shown: string[] = [];
  let more = 0;
  const visit = (list: readonly unknown[], ancestors: readonly unknown[]): void => {
    let length: number;
    try {
      length = list.length;
    } catch {
      length = Number.NaN;
    }
    if (!Number.isSafeInteger(length) || length < 0) {
      shown.push(FAILURE_UNAVAILABLE);
      return;
    }
    let index = 0;
    for (; index < length && shown.length < SHOWN_FAILURES; index++) {
      try {
        const error = list[index];
        const members = ancestors.length < FAILURE_DEPTH && !ancestors.includes(error) ? aggregateMembers(error) : undefined;
        if (members === undefined) shown.push(failureMessage(error, systemErrors));
        else visit(members, [...ancestors, error]);
      } catch {
        shown.push(FAILURE_UNAVAILABLE);
      }
    }
    more += length - index;
  };
  visit(errors, []);
  return more > 0 ? `${shown.join("; ")} (+${more} more)` : shown.join("; ");
}

// Every step runs in order even after an earlier one throws or rejects. Failures come back raw and are formatted only after every step.
// Only a returned promise is awaited, so leading sync steps stay synchronous.
async function runReleaseSteps(steps: ReadonlyArray<() => void | Promise<void>>): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      const pending = step();
      if (pending instanceof Promise) await pending;
    } catch (err) { failures.push(err); }
  }
  return failures;
}

function carrySandboxBlock<T extends object>(source: object, target: T): T {
  const block = sandboxBlockForResult(source);
  if (block !== undefined) attachSandboxBlock(target, block);
  return target;
}

function withReleaseFailures<T extends ToolExecutionResult>(result: T, failures: readonly unknown[], systemErrors: SystemErrorText = "shown"): T {
  if (failures.length === 0) return result;
  return carrySandboxBlock(result, {
    ...result,
    output: `${result.output}\nShell resource release failed: ${shellFailureText(failures, systemErrors)}`,
    isError: true,
    metadata: { ...result.metadata, sandboxCleanupFailed: true },
  });
}

// For a release that runs after the result has already settled.
function logReleaseFailures(label: string, failures: readonly unknown[]): void {
  if (failures.length > 0) shellTaskLog.error({ label, failures: shellFailureText(failures) }, "shell resource release failed after the result settled");
}

// A fault inside finalization still settles the spawn, as an error result.
function finalizationFault(label: string, settle: (result: SpawnResult) => void, prefix = "",
  held?: () => HeldWindowsRun | undefined, finishFailedObservation?: () => void): (err: unknown) => void {
  return (err) => {
    const details = shellFailureText([err]);
    shellTaskLog.error({ label, err: details }, "shell finalization failed");
    const result = { output: `${prefix}spawn failed: ${details}`, isError: true, metadata: {} };
    const complete = (completion: SpawnResult): void => {
      try { finishFailedObservation?.(); }
      catch (error) { logReleaseFailures(label, [error]); }
      settle(completion);
    };
    const run = held?.();
    if (run === undefined) complete(result);
    else void run.stop().then((pin) => complete(withCwdPinOutcome(result, pin, true)));
  };
}

const MXC_SHELL_LABEL = "tool:powershell:mxc";
const POWERSHELL_INSTALLATION_UNAVAILABLE = "trusted system installation is unavailable";

function mxcSpawnFailure(details: string): ToolExecutionResult {
  return { output: `PowerShell spawn failed: ${details}`, isError: true, metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" } };
}

// The contained route's host helpers and disposers name their install paths in system errors: the result keeps their codes, the log
// their redacted full text.
function withContainedReleaseFailures<T extends ToolExecutionResult>(result: T, failures: readonly unknown[]): T {
  if (failures.length > 0) shellTaskLog.error({ label: MXC_SHELL_LABEL, failures: shellFailureText(failures) }, "contained shell resource release failed");
  return withReleaseFailures(result, failures, "code");
}

// Node's launcher errors name the launcher's absolute path (message, `syscall`, `path`, `spawnargs`): only a validated code is kept.
function launcherError(error: unknown): Error {
  const code = validatedErrorCode(error);
  return new Error(code === undefined ? "container launcher error" : `container launcher error ${code}`);
}

function confirmContainerAfterLauncherError(error: unknown, dispatch: WindowsBackendObservation): void {
  const code = validatedErrorCode(error);
  if (code === "ENOENT" || code === "ENOEXEC" || code === "EACCES" || code === "EPERM") {
    void recheckWindowsContainerBackendAfterShellFailure(dispatch);
  }
}

// The parser's output and stderr are never shown: how it ended is reported in fixed words.
function powerShellParserEnding(aborted: boolean, timedOut: boolean, timeoutSeconds: number, code: number | null): string {
  if (aborted) return "Shell command cancelled.";
  if (timedOut) return `PowerShell parser timed out after ${resolveShellTimeoutMs(timeoutSeconds) / 1000} seconds.`;
  return code === null ? "PowerShell parser ended without an exit code." : `PowerShell parser exited with code ${code}.`;
}

interface PosixBackgroundOptions {
  start: boolean;
  headless: boolean;
}

/** The one command that fetches from Ave's private repository reads that folder, which every other isolated command is denied. */
/** The folders beside the project that a command's text may name. The isolation still keeps the one private folder of this command read-only. */
export function checkedShellFolders({ extraAllowedDirectories, privateRead }: Pick<ToolExecutionContext, "extraAllowedDirectories" | "privateRead">): readonly string[] {
  return privateRead === undefined ? extraAllowedDirectories : [...extraAllowedDirectories, privateRead.folder];
}

/** Why a command cannot run in the shell that waits for it. These keep a start of their own. */
function waitingShellMisfit(input: Parameters<typeof runPosixContainerShell>[0]): string | undefined {
  return input.spawnAuthorization !== undefined ? "one-time permit" : input.background?.start ? "background" : input.newRepositories?.length
    ? "new repository" : input.privateRead !== undefined ? "private folder" : isReleasableCommand(input.commandLine) ? undefined : "too long";
}

/** About the time of an ordinary start: a waiting shell that takes longer has no gain left to give. */
const WAITING_SHELL_START_LIMIT_MS = 300;

/** A shell already on its way holds the warm supervisor, so that a short wait for it is quicker than a start from cold. */
function standingShell(reserved: ReservedShell, signal: AbortSignal | undefined): Promise<WaitingPosixShell | undefined> {
  return new Promise((resolve) => {
    const settle = (shell: WaitingPosixShell | undefined): void => {
      clearTimeout(limit);
      signal?.removeEventListener("abort", giveUp);
      resolve(shell);
    };
    const giveUp = (): void => {
      reserved.release();
      settle(undefined);
    };
    const limit = setTimeout(giveUp, WAITING_SHELL_START_LIMIT_MS);
    signal?.addEventListener("abort", giveUp, { once: true });
    void reserved.ready.then(settle, giveUp);
  });
}

async function runPosixContainerShell(input: {
  readonly command: string;
  readonly commandLine: string;
  readonly plan: HostShellExecutionPlan;
  readonly cwd: string;
  readonly writePaths: readonly string[];
  readonly readPaths: readonly string[];
  readonly project?: string;
  readonly enclosingRepository?: EnclosingRepositoryGrant;
  readonly newRepositories?: readonly string[];
  readonly privateRead?: PrivateReadGrant;
  readonly savedFileDenies: SavedFileDenies | undefined;
  readonly secretsClosedIn: string | undefined;
  readonly homePath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutSeconds: number | undefined;
  readonly toolName: "bash" | "powershell";
  readonly toolUseId: string | undefined;
  readonly sessionId: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly outputCaptureFactory: BoundOutputCaptureFactory | undefined;
  readonly progress: ToolOutputProgressSink | undefined;
  readonly cwdProbe?: ShellCwdProbe;
  readonly spawnAuthorization: HostShellSpawnAuthorization | undefined;
  readonly background?: PosixBackgroundOptions;
  readonly transferPreparation?: () => () => void | Promise<void>;
  readonly assertLaunchAvailable?: () => void;
  readonly waiting?: ReservedShell;
  /** Among `readPaths`: the programs the command names. */
  readonly programReads?: readonly string[];
}): Promise<SpawnResult> {
  const lifecycle = createContainedShellLifecycle();
  const label = `tool:${input.toolName}:mxc-posix`;
  const { sessionId, signal } = input;
  // An interactive handoff runs in the UI caller's context, outside this turn.
  const ownerSignal = turnExtensionPolicyContext.getStore()?.ownerSignal;
  let publishHandoff!: (result: SpawnResult) => void;
  const handoff = new Promise<SpawnResult>((resolve) => { publishHandoff = resolve; });
  const callLifetime = new AbortController();
  const cancelCall = (): void => callLifetime.abort(signal?.reason);
  signal?.addEventListener("abort", cancelCall, { once: true });
  lifecycle.defer(() => signal?.removeEventListener("abort", cancelCall));
  const taskId = randomUUID();
  const backgroundShellId = input.background === undefined ? undefined : createDlpSafeUuid();
  const startedAt = new Date().toISOString();
  let shellId: string | undefined;
  let detached = false;
  let ready = false;
  let routeChanged = false;
  let nativeExit: ContainedBackgroundExit | undefined;
  let nativeSettled = false;
  const commandClock = openCommandClock();
  const unansweredNotices: string[] = [];
  const execute = async (): Promise<SpawnResult> => {
    let result: SpawnResult;
    let observation: AgentTerminalObservationLease | undefined;
    let collector: ReturnType<typeof createOutputCollector> | undefined;
    let started = false;
    let observedOutcome: ObservedCommandOutcome | undefined;
    let launchAvailabilityFailure: unknown;
    try {
      input.signal?.throwIfAborted();
      const misfit = input.waiting === undefined ? undefined : waitingShellMisfit(input);
      if (misfit !== undefined) {
        shellTaskLog.debug({ reason: misfit }, "waiting shell not used");
        input.waiting?.release();
      }
      const waiting = misfit === undefined && input.waiting !== undefined ? await standingShell(input.waiting, input.signal) : undefined;
      input.signal?.throwIfAborted();
      const writePaths = [...input.writePaths, input.homePath];
      const boundary = createAveHomeBoundarySnapshot(input.sessionId);
      const read = withSharedLookups(() => getBuiltinShellReadPolicy(
        [input.cwd, ...writePaths, ...input.readPaths], getPolicyHome(), input.homePath, boundary, "mxc",
      ));
      const context = ambientShellEgressContext(commandClock.approvalWait, (host, why) => { if (unansweredNotices.length === 0) unansweredNotices.push(unansweredNotice(host, why)); });
      const egress = openEgressInvocation({
        kind: "shell", toolName: input.toolName, toolUseId: input.toolUseId,
        requiresListener: true, context: {
          ...context,
          get onNoApprover() { return detached ? undefined : context.onNoApprover; },
        },
      }, { abortSignal: callLifetime.signal });
      lifecycle.onRevoke(() => egress.release());
      const requestedTimeoutMs = resolveShellTimeoutMs(input.timeoutSeconds ?? SHELL_DEFAULT_TIMEOUT_SECONDS);
      const timeoutMs = input.background?.start !== true ? requestedTimeoutMs : input.background.headless
        ? Math.min(input.timeoutSeconds === undefined
          ? TOOL_TIMEOUT_POLICY.containedHeadlessBackgroundDefaultMs : requestedTimeoutMs,
          TOOL_TIMEOUT_POLICY.containedHeadlessBackgroundMaxMs)
        : 0;
      // The macOS container runs a command in a closed folder; the Linux one has no such folder to start in.
      const closing = process.platform === "linux" ? ruleClosingFolder(input.savedFileDenies, input.cwd) : undefined;
      if (closing !== undefined) {
        return withReleaseFailures({ output: t("sandboxPolicy.savedRuleClosesFolder", { rule: closing }), isError: true, metadata: {} }, await lifecycle.dispose(), "code");
      }
      const launch = await boundary.run(() => prepareMxcPosixShellLaunch({
        ...(waiting === undefined ? {} : { waiting, programReads: input.programReads ?? [] }),
        egressToken: egress.token, commandLine: input.commandLine, cwd: input.cwd,
        ...(input.project === undefined ? {} : { project: input.project }),
        ...(input.enclosingRepository === undefined ? {} : { enclosingRepository: input.enclosingRepository }),
        ...(input.newRepositories === undefined ? {} : { newRepositories: input.newRepositories }),
        ...(input.privateRead === undefined ? {} : { privateRead: input.privateRead }),
        allowRead: read.allowRead, floorPierces: read.floorPierces, allowWrite: writePaths, denyRead: read.denyRead,
        env: input.env, startTimeoutMs: timeoutMs, timeoutMs: containerLimitBehindQuestions(timeoutMs, !nobodyToAsk(context)), ownHome: input.homePath,
        savedFileDenies: input.savedFileDenies,
        secretsClosedIn: input.secretsClosedIn,
        backgroundable: input.background !== undefined,
        ...(backgroundShellId !== undefined && isValidSessionId(sessionId)
          ? { backgroundHandle: { sessionId, shellId: backgroundShellId } } : {}),
        ...(input.spawnAuthorization === undefined ? {} : { cwdIdentity: input.spawnAuthorization.cwdIdentity }),
      }, lifecycle));
      if (launch.unheldRules.length > 0) {
        return withReleaseFailures({ output: savedRulesNotHeldReason(launch.unheldRules), isError: true, metadata: {} }, await lifecycle.dispose(), "code");
      }
      await refreshShellRemoteAuthority();
      input.signal?.throwIfAborted();
      if (input.background?.start && sessionId !== undefined) {
        const refusal = backgroundShellManager.capacityRefusal(sessionId, true);
        if (refusal !== undefined) {
          return withReleaseFailures({ output: refusal, isError: true, metadata: {} }, await lifecycle.dispose(), "code");
        }
      }
      if (!launch.fromWaiting) observation = startShellObservation(input.command, input.cwd, egress.token);
      const route = currentAgentObservationIdentity() === undefined ? undefined : requireObservedCommandRoute();
      assertShellRemoteAuthority();
      assertManagedChildProcessAdmissionOpen(label);
      // macOS spends the permit's execution handoff at the grant, after the workload has checked the cwd it inherited;
      // Linux spends it here, before the start.
      if (launch.spendsPermitAtGrant) assertHostShellSpawnDirectoryCurrent(input.spawnAuthorization);
      else assertHostShellSpawnDirectory(input.spawnAuthorization);
      const authorize = hostShellGrantAuthorizer(input.spawnAuthorization, input.plan);
      const assertLaunchAvailable = (): void => {
        try { input.assertLaunchAvailable?.(); }
        catch (error) {
          launchAvailabilityFailure = error;
          throw error;
        }
      };
      let limit: ReturnType<typeof commandClock.clock.limit> | undefined;
      // Counts from the moment the command may run. The container's own limit only stands behind it.
      const startLimit = (): void => {
        if (timeoutMs === 0) return;
        limit = commandClock.clock.limit(timeoutMs, () => lifecycle.revoke(), commandQuestionWaitMs());
        lifecycle.onRevoke(limit.stop);
      };
      const run = launch.start(label, async grant => {
        const decision = await authorize(() => {
          assertLaunchAvailable();
          return grant();
        });
        routeChanged = decision === "route-changed";
        if (decision === "start") startLimit();
        return decision === "start";
      }, () => {
        routeChanged = authorizeShellStart(input.plan) === "route-changed";
        if (routeChanged) return false;
        assertLaunchAvailable();
        startLimit();
        return true;
      });
      const { child, completion, readiness } = run;
      if ("granted" in run) {
        // A waiting shell that failed before its go ran nothing: the command starts a shell of its own, and shows one block.
        void completion.catch(() => {});
        if (await run.granted === "lost") {
          input.signal?.throwIfAborted();
          throw new WaitingShellLostError();
        }
        observation = startShellObservation(input.command, input.cwd, egress.token);
      }
      if (input.transferPreparation) lifecycle.defer(input.transferPreparation());
      started = child.pid !== undefined;
      // Own the spawned supervisor even when output setup throws.
      void completion.catch(() => {});
      const outputCollector = createOutputCollector(child, {
        captureFactory: input.outputCaptureFactory, progress: input.background?.start ? undefined : input.progress,
        observation, cwdProbe: input.cwdProbe, retainForHandoff: input.background !== undefined,
      });
      collector = outputCollector;
      child.stdout.on("data", collector.collect);
      child.stderr.on("data", collector.collectStderr);
      if (input.background !== undefined && sessionId !== undefined && !routeChanged) {
        const publish = (id: string): void => {
          detached = true;
          commandClock.clock.detach();
          signal?.removeEventListener("abort", cancelCall);
          observation?.markBackground?.(id, launch.holdsHostGit);
          publishHandoff({
            output: JSON.stringify({ backgrounded: true, shellId: id, status: "running",
              hint: "Read output with bash_output and stop with bash_kill. Closing this conversation stops the command." }),
            isError: false,
            metadata: { backgrounded: true, shellId: id, sandboxed: true },
          });
        };
        const moveToBackground = (atLaunch: boolean): ShellTaskActionResult => {
          if (!started || nativeSettled || lifecycle.signal.aborted || shellId !== undefined ||
            (!atLaunch && !ready) ||
            backgroundShellManager.capacityRefusal(sessionId, true) !== undefined) {
            return { ok: false, error: "background-unavailable" };
          }
          shellId = backgroundShellManager.registerContained({
            ownerSignal, sessionId, command: input.command, cwd: input.cwd, startedAt, route,
            stop: () => lifecycle.revoke(),
            retryStop: launch.retryStop,
            checkBackend: () => { if (!nativeSettled) launch.checkBackend(); },
            outputCapture: outputCollector.outputCapture,
            initialOutput: outputCollector.handoff, outputStart: outputCollector.handoff.start,
            completion: settled.then((final) => {
              if (nativeExit === undefined) throw new Error("Contained shell completed without an exit verdict");
              if (final.metadata.sandboxCleanupFailed === true) {
                return { ...nativeExit, status: "failed", cleanupUnverified: true, nativeExitVerified: !nativeExit.cleanupUnverified,
                  completion: t("sandboxPolicy.containerShellCleanupUnverified"), metadata: final.metadata };
              }
              return { ...nativeExit, metadata: final.metadata };
            }),
          }, backgroundShellId);
          const id = shellId;
          foregroundShellTasks.delete(taskId);
          outputCollector.retainCaptureForShellTask();
          outputCollector.handOffOutput((chunk) => backgroundShellManager.appendOutput(sessionId, id, chunk));
          if (!atLaunch) publish(id);
          return { ok: true, shellId: id };
        };
        void readiness.then((confirmed) => {
          ready = confirmed;
          if (input.background?.start && ready && shellId !== undefined && !lifecycle.signal.aborted) publish(shellId);
        });
        if (input.background.start) {
          const move = moveToBackground(true);
          if (!move.ok) lifecycle.revoke();
        }
        else foregroundShellTasks.set(taskId, {
          sessionId,
          snapshot: (includeOutput) => ({
            shellId: taskId, command: maskShellTaskCommand(input.command), startedAt, status: "running", backgrounded: false,
            cwd: redactTerminalText(input.cwd, TERMINAL_OBSERVATION_LIMITS.maxCwdChars), route,
            canBackground: ready && !nativeSettled && !lifecycle.signal.aborted, canStop: false,
            ...outputCollector.handoffPreview(includeOutput),
          }),
          background: () => moveToBackground(false),
        });
      }
      const nativeEnd = await completion;
      limit?.stop();
      // The clock ends the command by stopping it, which the container reports as a cancellation.
      const exit = nativeEnd.cancelled && limit?.reached === true ? { ...nativeEnd, cancelled: false, timedOut: true } : nativeEnd;
      const timeoutNotice = t("sandboxPolicy.containerShellTimedOut", { seconds: timeoutMs / 1000 });
      nativeSettled = true;
      collector.finishBackground();
      if ("environmentReleaseFailure" in exit && exit.environmentReleaseFailure !== undefined) {
        nativeExit = { status: "failed", exitCode: null, cleanupUnverified: exit.cleanupUnverified, startRefused: true };
        observedOutcome = { kind: "not-run", reason: "container-refused" };
        throw exit.environmentReleaseFailure.error;
      }
      if (launchAvailabilityFailure !== undefined) {
        nativeExit = { status: "failed", exitCode: null, cleanupUnverified: exit.cleanupUnverified, startRefused: true };
        observedOutcome = { kind: "not-run", reason: "container-refused" };
        throw launchAvailabilityFailure;
      }
      const failure = "failure" in exit ? exit.failure : undefined;
      const runFailed = "runFailed" in exit && exit.runFailed;
      const interrupted = exit.cancelled || exit.timedOut || exit.cleanupUnverified || runFailed || failure !== undefined;
      const startFailed = "startFailed" in exit && exit.startFailed;
      const refused = routeChanged || ("grantSent" in exit ? !exit.grantSent && (exit.rejected || startFailed || exit.cancelled) : exit.rejected);
      const cleanupNotice = "cleanupNotice" in exit && typeof exit.cleanupNotice === "string" ? exit.cleanupNotice : undefined;
      const completionNotice = exit.cleanupUnverified ? t("sandboxPolicy.containerShellCleanupUnverified")
        : exit.timedOut ? timeoutNotice
          : refused ? t("sandboxPolicy.containerShellNotStarted") : undefined;
      nativeExit = {
        status: interrupted || refused ? exit.cancelled && !exit.cleanupUnverified && !refused ? "killed" : "failed"
          : exit.code === -1 ? "failed" : "exited",
        exitCode: exit.code === -1 ? null : exit.code,
        cleanupUnverified: exit.cleanupUnverified,
        ...(routeChanged ? { routeChanged: true } : {}),
        endedBy: exit.timedOut ? "timed-out" : exit.cancelled && detached ? "backend-lost" : undefined,
        completion: [completionNotice, cleanupNotice, ...unansweredNotices].filter(Boolean).join("\n") || undefined,
      };
      observedOutcome = refused
        ? { kind: "not-run", reason: input.signal?.aborted ? "cancelled-before-start"
          : routeChanged ? "denied" : exit.cancelled ? "cancelled-before-start" : "container-refused" }
        : { kind: "ran", exitCode: exit.code === -1 ? null : exit.code,
          status: exit.cleanupUnverified ? "failed" : exit.cancelled ? "cancelled" : interrupted ? "failed" : undefined,
          timedOut: exit.timedOut ? true : undefined, cleanupUnverified: exit.cleanupUnverified ? true : undefined };
      const artifact = await collector.finish(interrupted);
      if (detached) {
        const failures = await lifecycle.dispose();
        if (failures.length > 0 && observedOutcome.kind === "ran") {
          observedOutcome = { ...observedOutcome, status: "failed", cleanupUnverified: true };
        }
        collector.finishObservation(observedOutcome);
        return withReleaseFailures({
          output: "",
          isError: nativeExit.status === "failed",
          metadata: { ...artifact, returncode: exit.code, timedOut: exit.timedOut, sandboxed: true },
        }, failures, "code");
      }
      collector.finishObservation(observedOutcome);
      if (routeChanged || ("cwdChanged" in exit && exit.cwdChanged) || ("grantWithheld" in exit && exit.grantWithheld)) {
        // Nothing ran. A permit's refusal reads as the host route's revoked approval.
        result = input.spawnAuthorization === undefined
          ? { output: t("sandboxPolicy.containerShellNotStarted"), isError: true, metadata: { sandboxed: false, sandboxAttempted: true } }
          : { output: `spawn failed: ${HOST_SHELL_AUTHORIZATION_REVOKED_ERROR}`, isError: true, metadata: { sandboxed: false, sandboxAttempted: true } };
      } else if (exit.rejected) {
        result = {
          output: ["environmentFailed" in exit && exit.environmentFailed ? t("sandboxPolicy.linuxContainerEnvironmentFailed")
            : process.platform === "linux" ? t("sandboxPolicy.linuxContainerStartRefused") : t("sandboxPolicy.containerStartRefused"),
            // A launcher that failed after the command began still had its writes quarantined; say so.
            ...(cleanupNotice === undefined ? [] : [cleanupNotice])].join("\n"), isError: true,
          metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" },
        };
      } else {
        const translated = mayTellTranslated(exit.code !== 0, input.env);
        const told = collector.format();
        const closed = [
          ...rulesBehindRefusals(told, input.cwd, input.savedFileDenies, translated).map(rule => t("sandboxPolicy.savedRuleRefused", { rule })),
          ...launch.heldFolders.flatMap(held => heldFolderNotices(told, input.cwd, held, translated)),
        ];
        const policyNotices = [...read.policyNotices,
          ...(launch.carvedReadLimitedAt?.map(folder => t("sandboxPolicy.carvedReadLimited", { folder })) ?? []),
          ...withheldWriteNotices(launch.narrowedWriteRoots),
          ...new Set([
            ...(input.secretsClosedIn === undefined ? [] : closedSecretNotices(told, input.cwd, input.secretsClosedIn, exit.code !== 0, translated)),
            ...(closed.length > 0 ? closed : launch.heldFolders.flatMap(held =>
              closedFilesNamedByCommand(told, input.commandLine, input.cwd, held, { failed: exit.code !== 0, translated }))),
          ]),
          ...unfinishedLookUpNotices(launch.heldFolders[0]),
          ...(cleanupNotice === undefined ? [] : [cleanupNotice]),
          ...unansweredNotices,
        ];
        // The SDK reports a shell ended by a signal, or a child lost before exec, as -1; 255 is a literal exit status.
        const noExitCode = exit.code === -1;
        const format = interrupted || noExitCode
          ? collector.format() : collector.format({ code: exit.code, signal: null });
        const ending = exit.cancelled ? t("sandboxPolicy.containerShellCancelled")
          : exit.timedOut ? `${timeoutNotice} ${TERMINAL_TAB_HINT}`
            : startFailed ? t("sandboxPolicy.containerShellStartFailed")
              : runFailed ? t("sandboxPolicy.linuxContainerRunFailed")
                : exit.cleanupUnverified ? t("sandboxPolicy.containerShellCleanupUnverified")
                  : "transportFailed" in exit && exit.transportFailed ? t("sandboxPolicy.containerShellTransportFailed")
                    : failure ? t("sandboxPolicy.containerShellRefused", { reason: failure.code })
                      : noExitCode ? t("sandboxPolicy.containerShellNoExitCode") : "";
        const output = await annotateWithSandboxViolations(egress.token, [format, ending].filter(Boolean).join("\n"), undefined, policyNotices,
          interrupted ? undefined : exit.code);
        result = {
          output, isError: interrupted || exit.code !== 0,
          reportedCwd: collector.reportedCwd(),
          metadata: { ...artifact, returncode: exit.code, timedOut: exit.timedOut, sandboxed: true,
            ...(exit.cancelled ? { aborted: true } : {}) },
        };
      }
    } catch (error) {
      lifecycle.revoke();
      if (error instanceof WaitingShellLostError) {
        logReleaseFailures(label, await lifecycle.dispose());
        throw error;
      }
      const failures = await runReleaseSteps([
        async () => { await collector?.finish(true); },
        () => {
          const outcome: ObservedCommandOutcome = observedOutcome ?? (started
            ? { kind: "ran", exitCode: null, status: "failed" }
            : { kind: "not-run", reason: input.signal?.aborted ? "cancelled-before-start"
              : error instanceof MxcRuntimeRootUnsupportedFilesystemError ? "container-runtime-unsupported-filesystem"
              : error instanceof MxcRuntimeRootRemovedError ? "container-runtime-removed"
              : error instanceof MxcRuntimeRootError ? "container-runtime-unavailable" : "container-refused" });
          if (collector) collector.finishObservation(outcome);
          // A launch refused before its block opened names its own cause; other refusals keep the caller's generic block.
          else (observation ?? (error instanceof MxcRuntimeRootError ? startShellObservation(input.command, input.cwd) : undefined))?.finish(outcome);
        },
      ]);
      logReleaseFailures(label, failures);
      if (error instanceof MxcRuntimeRootError) shellTaskLog.warn(`${label}: container runtime root unavailable: ${shellFailureText([error], "code")}`);
      if (error instanceof ConversationShellRouteChangedError || error instanceof Error && error.message === "remote-controller-revoked") {
        logReleaseFailures(label, await lifecycle.dispose());
        throw error;
      }
      // A revoked approval is a refused spawn, worded as the wrap route words it. The container was not what failed,
      // and nothing ran, so the result claims no isolation either way.
      const cwdChanged = error instanceof MxcCwdChangedError;
      const revoked = (error instanceof Error && error.message === HOST_SHELL_AUTHORIZATION_REVOKED_ERROR) || (cwdChanged && input.spawnAuthorization !== undefined);
      result = input.signal?.aborted
        ? { output: t("sandboxPolicy.containerShellCancelled"), isError: true, metadata: { aborted: true, sandboxed: false } }
        : revoked ? { output: `spawn failed: ${HOST_SHELL_AUTHORIZATION_REVOKED_ERROR}`, isError: true, metadata: { sandboxed: false, sandboxAttempted: true } }
          : cwdChanged ? { output: t("sandboxPolicy.containerShellNotStarted"), isError: true, metadata: { sandboxed: false, sandboxAttempted: true } }
          : isSeatbeltProfileTooLarge(error) ? { output: t("sandboxPolicy.containerShellProfileTooLarge"), isError: true,
            metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" } }
          // The cause and its fix in plain words; the internal reason stays in the log.
          : error instanceof MxcRuntimeRootError ? { output: t(error instanceof MxcRuntimeRootUnsupportedFilesystemError
            ? "sandboxPolicy.containerRuntimeUnsupportedFilesystem" : error instanceof MxcRuntimeRootRemovedError
              ? "sandboxPolicy.containerRuntimeRemoved" : "sandboxPolicy.containerRuntimeUnavailable"), isError: true,
            metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" } }
          : { output: t(process.platform === "linux" ? "sandboxPolicy.linuxContainerShellRefused" : "sandboxPolicy.containerShellRefused",
            { reason: shellFailureText([error], "code") }), isError: true,
            metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" } };
    }
    return withReleaseFailures(result, await lifecycle.dispose(), "code");
  };
  const settled = execute().finally(() => foregroundShellTasks.delete(taskId));
  let result: SpawnResult;
  try { result = await Promise.race([settled, handoff]); }
  catch (error) {
    if (!(error instanceof WaitingShellLostError)) throw error;
    return runPosixContainerShell({ ...input, waiting: undefined });
  }
  if (routeChanged) {
    signal?.throwIfAborted();
    throw new ConversationShellRouteChangedError();
  }
  return result;
}

export async function spawnWithSandbox(
  command: string,
  resolvedCwd: string,
  writePaths: readonly string[],
  requestedTimeoutSeconds: number | undefined,
  prepared: PreparedShellInvocation,
  savedFileDenies: SavedFileDenies | undefined,
  secretsClosedIn: string | undefined,
  signal?: AbortSignal,
  outputCaptureFactory?: BoundOutputCaptureFactory,
  progress?: ToolOutputProgressSink,
  sessionId?: string,
  spawnAuthorization?: HostShellSpawnAuthorization,
  suppliedPlan?: HostShellExecutionPlan,
  background?: PosixBackgroundOptions,
  project?: string,
  enclosingRepository?: EnclosingRepositoryGrant,
  newRepositories?: readonly string[],
  privateRead?: PrivateReadGrant,
): Promise<SpawnResult> {
  const plan = suppliedPlan ?? getHostShellExecutionPlan();
  const releaseClaim = claimPreparedShellInvocation(prepared);
  let cwdHold: HostShellSpawnDirectoryHold | undefined;
  try {
    signal?.throwIfAborted();
    if (suppliedPlan === undefined || plan.substrate !== "mxc" || (plan.platform !== "linux" && plan.platform !== "darwin")) {
      return {
        output: t(plan.platform === "linux" ? "sandboxPolicy.linuxContainerShellRefused" : "sandboxPolicy.containerShellRefused",
          { reason: "POSIX container shell route is unavailable" }),
        isError: true,
        metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" },
      };
    }
    const directoryHold = await holdHostShellSpawnDirectory(spawnAuthorization).catch(directoryHoldRefusal);
    if (directoryHold instanceof HostShellDirectoryHoldError) return { output: `spawn failed: ${directoryHold.message}`, isError: true, metadata: {} };
    cwdHold = directoryHold;
    const { shell, homePath, environment } = preparedShellCommand(prepared);
    if (!homePath) throw new Error("Sandbox shell preparation has no owned HOME");
    const { argv, probe } = preparedShellCwdProbe(prepared);
    const waiting = preparedWaitingShell(prepared);
    return await runPosixContainerShell({
      command, plan, commandLine: `exec ${[shell.cmd, ...argv].map(shellQuote).join(" ")}`, cwd: resolvedCwd,
      ...(project === undefined ? {} : { project }),
      ...(enclosingRepository === undefined ? {} : { enclosingRepository }),
      ...(newRepositories === undefined ? {} : { newRepositories }),
      ...(privateRead === undefined ? {} : { privateRead }),
      savedFileDenies,
      secretsClosedIn,
      writePaths, readPaths: [...preparedShellExecutableReadPaths(prepared), shell.cmd], homePath, env: environment,
      timeoutSeconds: requestedTimeoutSeconds, toolName: "bash", toolUseId: preparedShellToolUseId(prepared), sessionId,
      signal, outputCaptureFactory, progress, ...(probe === undefined ? {} : { cwdProbe: probe }), spawnAuthorization,
      assertLaunchAvailable: () => assertPreparedShellAvailable(prepared),
      ...(background === undefined ? {} : { background, transferPreparation: () => transferPreparedShellInvocation(prepared) }),
      ...(waiting === undefined ? {} : { waiting, programReads: preparedShellExecutableReadPaths(prepared).filter((path) => path !== shell.cmd) }),
    });
  } finally { await releaseClaim(); await cwdHold?.dispose(); }
}

function directoryHoldRefusal(error: unknown): HostShellDirectoryHoldError {
  if (error instanceof HostShellDirectoryHoldError) return error;
  throw error;
}

function shellResultDuringHandoff<T extends ToolExecutionResult>(result: Promise<T>): { result: Promise<T> } {
  // The handoff awaits hold disposal before returning. Observe early rejections while preserving the caller's result.
  void result.catch(() => {});
  return { result };
}

async function spawnWithTimeout(
  command: string,
  cwd: string,
  timeoutSeconds: number,
  prepared: PreparedShellInvocation,
  plan: HostShellExecutionPlan,
  signal?: AbortSignal,
  outputCaptureFactory?: BoundOutputCaptureFactory,
  progress?: ToolOutputProgressSink,
  spawnAuthorization?: HostShellSpawnAuthorization,
  sessionId?: string,
  backgroundable = false,
  waitForClose = false,
  validateInputs?: () => Promise<boolean>,
): Promise<SpawnResult> {
  const releaseClaim = claimPreparedShellInvocation(prepared);
  try {
  signal?.throwIfAborted();
  const { shell, environment } = preparedShellCommand(prepared);
  const assertNativeRelease = preparedShellFacts(prepared).windowsNativeInvocation === undefined ? undefined : () => assertPreparedShellAvailable(prepared);
  const prelude = spawnAuthorization === undefined ? undefined : hostShellWorkingDirectoryPrelude(spawnAuthorization.cwdIdentity, "bash", process.platform);
  const executable = spawnAuthorization?.gitBashExecutable;
  const guard = executable === undefined ? undefined : (() => {
    const program = shellQuote(executable.program);
    const path = shellQuote(shellPathForHostPath(shell, executable.executable.path));
    const pin = executable.program.includes("/") ? "" : ` && builtin hash -p ${path} -- ${program}`;
    return createShellExecutableGuard(program, path, pin);
  })();
  const { argv, probe } = preparedShellCwdProbe(prepared, guard?.script ?? prelude);
  let launchHold: HostShellSpawnDirectoryHold | undefined;
  const launch = (): Promise<SpawnResult> => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    assertShellRemoteAuthority();
    assertManagedChildProcessAdmissionOpen("tool:bash");
    const observation = startShellObservation(command, cwd);
    let child: PipedChild;
    try {
      const target = launchHold?.command(shell.cmd, argv) ?? { executable: shell.cmd, args: [...argv] };
      if (prelude === undefined && authorizeShellStart(plan) === "route-changed") throw new ConversationShellRouteChangedError();
      assertPreparedShellAvailable(prepared);
      const releaseImages = holdPreparedWindowsNativeImages(prepared);
      child = spawnWithImageHold(releaseImages, () => withWindowsJobImage(target, launchHold?.stdio !== undefined, job => spawn(job.executable, job.args, {
        windowsHide: true,
        detached: hostPlatform.spawn.detached,
        cwd,
        stdio: launchHold?.stdio ?? (prelude === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", "pipe"]),
        // Only generic shell and locale variables pass through.
        env: { ...environment },
        shell: false,
      }) as PipedChild));
    }
    catch (error) { observation?.finish({ kind: "not-run", reason: "denied" }); throw error; }
    const held = bindForegroundShellHold(launchHold, child, sessionId);
    const closed = checkedShellClose(child, waitForClose, held);
    const control = prelude === undefined || spawnAuthorization === undefined ? undefined : attachHostShellControlChannel(
      child, spawnAuthorization, plan, signal, validateInputs, assertNativeRelease,
    );
    const cleanupPreparedAfterTermination = transferPreparedShellInvocation(prepared);
    // Detached from the result, so a failure is logged.
    const releaseAfterClose = async (): Promise<void> => {
      if (lifetime.termination) await lifetime.termination;
      logReleaseFailures("tool:bash", await runReleaseSteps([cleanupPreparedAfterTermination]));
    };
    if (held === undefined) child.once("close", () => { void releaseAfterClose(); });
    else void held.verdict.then(releaseAfterClose);
    const stopTracking = held === undefined ? trackManagedChildProcess(child, { killProcessGroup: hostPlatform.spawn.killGroup, label: "tool:bash" }) : undefined;

    const outputCollector = createOutputCollector(child, { captureFactory: outputCaptureFactory, cwdProbe: probe, progress,
      retainForHandoff: backgroundable, observation });
    child.stdout.on("data", outputCollector.collect);
    child.stderr.on("data", (chunk: Buffer) => outputCollector.collectStderr(guard?.stderr(chunk) ?? chunk));

    let settled = false;

    const lifetime = watchShellLifetime(child, timeoutSeconds, signal, undefined, held);
    let backgrounded = false;
    let resolveAdoptedOutput!: (output: SettledBackgroundOutput | PromiseLike<SettledBackgroundOutput>) => void;
    const adoptedOutput = outputCollector.backgroundReplay === undefined ? undefined : {
      replay: outputCollector.backgroundReplay,
      publication: new Promise<SettledBackgroundOutput>((resolve) => { resolveAdoptedOutput = resolve; }),
    };
    const taskId = randomUUID();
    const startedAt = new Date().toISOString();
    const ownerSignal = turnExtensionPolicyContext.getStore()?.ownerSignal;
    if (sessionId !== undefined && !waitForClose) foregroundShellTasks.set(taskId, {
      sessionId,
      snapshot: (includeOutput) => ({
        shellId: taskId, command: maskShellTaskCommand(command), startedAt, status: "running", backgrounded: false,
        canBackground: backgroundable && control?.rejected !== true, canStop: false,
        ...(backgroundable ? outputCollector.handoffPreview(includeOutput) : shellTaskOutputPreview(outputCollector.format(), false, includeOutput)),
      }),
      background: () => {
        if (!backgroundable || control?.rejected === true || settled || lifetime.aborted || lifetime.timedOut || child.exitCode !== null || child.signalCode !== null ||
          backgroundShellManager.capacityRefusal(sessionId, false) !== undefined) {
          return { ok: false, error: "background-unavailable" };
        }
        let shellId: string;
        try {
          assertManagedChildProcessAdmissionOpen("tool:bash:background");
          shellId = backgroundShellManager.register({
            ownerSignal, sessionId, command, child, startedAt, killProcessGroup: true, captureOutput: false, held,
            initialOutput: outputCollector.handoff, adoptedOutput,
          });
        } catch (err) {
          shellTaskLog.warn({ err }, "shell handoff refused by lifecycle admission");
          return { ok: false, error: "background-unavailable" };
        }
        // Commit only after the new lifecycle owner accepts this exact admitted child.
        settled = true;
        backgrounded = true;
        foregroundShellTasks.delete(taskId);
        lifetime.releaseSignal();
        observation?.markBackground?.(shellId);
        stopTracking?.();
        outputCollector.handOffOutput((chunk) => backgroundShellManager.appendOutput(sessionId, shellId, chunk));
        if (adoptedOutput) outputCollector.retainCaptureForShellTask();
        const handoffMetadata = adoptedOutput ? Promise.resolve({}) : outputCollector.finish(true);
        void handoffMetadata.catch(() => {
          try { outputCollector.abandonCapture(); } catch { /* The continuing child still has its session owner. */ }
          return { outputCaptureFailed: true };
        }).then((artifactMetadata) => resolve({
          output: JSON.stringify({ backgrounded: true, shellId, status: "running", hint: "Read with bash_output; stop with bash_kill. The original deadline still applies and session end stops this command." }),
          isError: false,
          metadata: { ...artifactMetadata, backgrounded: true, shellId },
        }));
        return { ok: true, shellId };
      },
    });

    const finish = async (code: number | null, signal: NodeJS.Signals | null = null, pin?: WindowsHoldVerdict): Promise<void> => {
      if (closed !== undefined) await closed;
      if (lifetime.termination) await lifetime.termination;
      lifetime.dispose();
      foregroundShellTasks.delete(taskId);
      const remaining = guard?.flush();
      if (remaining?.length) outputCollector.collectStderr(remaining);
      const executableRefusal = lifetime.aborted || lifetime.timedOut || failedPin(pin) ? undefined : guard?.refusalOutcome(code);
      const outcome = executableRefusal ?? hostProcessOutcome(child, control, observedShellExit(code, signal, lifetime, failedPin(pin)));
      if (backgrounded) {
        outputCollector.finishBackground();
        outputCollector.finishObservation(outcome);
        if (adoptedOutput) {
          const capture = outputCollector.outputCapture();
          try {
            const metadata = await outputCollector.finish(lifetime.timedOut || lifetime.aborted || signal !== null);
            resolveAdoptedOutput({ capture,
              artifact: normalizeToolOutputArtifactInfo(metadata.outputArtifact) ?? undefined });
          } catch (error) {
            capture?.abandon?.();
            resolveAdoptedOutput(Promise.reject(error));
          }
        }
      }
      if (settled) return;
      settled = true;
      const rejected = control?.rejected === true;
      control?.dispose();
      const artifactMetadata = await outputCollector.finish(lifetime.timedOut || lifetime.aborted || signal !== null);
      outputCollector.finishObservation(outcome);
      if (control !== undefined && await control.ready === "route-changed") {
        reject(new ConversationShellRouteChangedError());
        return;
      }
      const refusal = control?.ruleRefusal ?? control?.releaseRefusal;
      if (refusal !== undefined) {
        reject(refusal);
        return;
      }
      const formatted = lifetime.output(outputCollector.format(
        lifetime.timedOut || lifetime.aborted || failedPin(pin) ? undefined : { code, signal },
      ));
      if (executableRefusal !== undefined) {
        resolve({ output: SHELL_EXECUTABLE_REFUSAL_MESSAGE, isError: true, metadata: artifactMetadata,
          preExecutionRefusal: "executable-changed" });
      } else if (lifetime.timedOut) {
        resolve(withCwdPinOutcome({
          output: formatTimeoutOutput(formatted, command, timeoutSeconds),
          isError: true,
          metadata: { ...artifactMetadata, ...lifetime.metadata(), ...commandExitMetadata(code, pin), timedOut: true },
        }, pin, true));
      } else {
        resolve(withCwdPinOutcome({
          output: rejected
            ? `spawn failed: ${HOST_SHELL_AUTHORIZATION_REVOKED_ERROR}` : formatted,
          isError: rejected || lifetime.aborted || code !== 0,
          metadata: { ...artifactMetadata, ...lifetime.metadata(), ...commandExitMetadata(code, pin) },
          ...reportedHostCwd(shell, lifetime.aborted ? undefined : outputCollector.reportedCwd()),
        }, pin, lifetime.aborted));
      }
    };

    const finishFailedObservation = () => outputCollector.finishObservation(hostProcessOutcome(child, control, { exitCode: null, status: "failed" }));
    const fault = finalizationFault("tool:bash", resolve, "", () => held, finishFailedObservation);
    onShellEnd(child, lifetime, held, finish, (err, pin) => {
      void (async () => {
        if (closed !== undefined) await closed;
        if (settled) return;
        settled = true;
        foregroundShellTasks.delete(taskId);
        lifetime.dispose();
        control?.dispose();
        const artifactMetadata = await outputCollector.finish(true);
        finishFailedObservation();
        resolve(withCwdPinOutcome({
          output: `spawn failed: ${err.message}`,
          isError: true,
          metadata: { ...artifactMetadata },
        }, pin, true));
      })().catch(fault);
    }, fault);
  });
  if (spawnAuthorization !== undefined && prelude === undefined) {
    // Keep listener registration in the synchronous handoff, without holding
    // the policy queue for the lifetime of the command's result promise.
    const handoff = await withHostShellExecutionHandoff(spawnAuthorization, (hold) => {
      launchHold = hold;
      return shellResultDuringHandoff(launch());
    }, refreshShellRemoteAuthority, validateInputs).catch(directoryHoldRefusal);
    if (handoff instanceof HostShellDirectoryHoldError) return { output: `spawn failed: ${handoff.message}`, isError: true, metadata: {} };
    return handoff === undefined
      ? { output: `spawn failed: ${HOST_SHELL_AUTHORIZATION_REVOKED_ERROR}`, isError: true, metadata: {} } : await handoff.result;
  }
  await refreshShellRemoteAuthority();
  return await launch();
  } finally { releaseClaim(); }
}

function reportedHostCwd(
  shell: Parameters<typeof hostPathForShellPath>[0],
  reported: string | undefined,
): { reportedCwd?: string } {
  if (reported === undefined || reported === "") return {};
  const hostPath = hostPathForShellPath(shell, reported);
  return hostPath === undefined || !isAbsolute(hostPath) ? {} : { reportedCwd: hostPath };
}

function formatTimeoutOutput(
  partial: string,
  command: string,
  timeoutSeconds: number,
): string {
  const effectiveSeconds = resolveShellTimeoutMs(timeoutSeconds) / 1000;
  const parts = [
    `Command timed out after ${effectiveSeconds} seconds. ` +
      (effectiveSeconds < timeoutSeconds
        ? "The native timer limit was reached; split the work into smaller steps."
        : "Retry with a larger `timeoutSeconds` if the command legitimately needs longer."),
  ];
  if (partial !== "(no output)") {
    parts.push("", "Partial output:", partial);
  }
  const hint = interactiveHint(command, partial);
  if (hint !== null) {
    parts.push("", hint);
  }
  return [...parts, TERMINAL_TAB_HINT].join("\n");
}

function interactiveHint(command: string, output: string): string | null {
  const lowered = command.toLowerCase();
  const outputLower = output.toLowerCase();
  const looksInteractive = INTERACTIVE_SCAFFOLDS.some((m) => lowered.includes(m));
  const looksPrompt = [
    "would you like",
    "ok to proceed",
    "select an option",
    "press enter",
  ].some((m) => outputLower.includes(m));
  if (looksInteractive || looksPrompt) {
    return (
      "This command appears to require interactive input. " +
      "The bash tool is non-interactive, so prefer non-interactive flags " +
      "(for example --yes, -y, --skip-install, or similar) or run the " +
      "command in a terminal tab to continue interactively."
    );
  }
  return null;
}

/** A part starts with no proof made for the line: those name the line's text. Only the identity of a folder serves a part too, when it runs in the line's folder; elsewhere its own is taken at its start. */
export function unattendedGitPartContext(ctx: ToolExecutionContext, lineCwd: string, folder: string, privateRead?: PrivateReadGrant): ToolExecutionContext {
  return { ...ctx, unattendedGit: undefined, preparedShellInvocation: undefined, verifiedShellCommand: undefined, preCardPowerShellParse: undefined, runningPowerShellParse: undefined,
    windowsNativeInvocation: undefined, verifiedHostRead: undefined, hostShellExecutionPermit: undefined,
    windowsContainerShellCwd: canonicalizePathForMatch(folder) === canonicalizePathForMatch(lineCwd) ? ctx.windowsContainerShellCwd : undefined,
    // For this one part alone: nothing comes from the line or another part.
    privateRead };
}

/** Each isolated part is a call of its own, so it passes every check of this tool again. */
export function unattendedGitRun(
  ctx: ToolExecutionContext, work: UnattendedGitRun["work"], cwd: string, timeoutSeconds: number, dialect: "bash" | "powershell",
  execute: (command: string, cwd: string, ctx: ToolExecutionContext) => Promise<ToolExecutionResult>,
): UnattendedGitRun {
  // A folder the command was sent to is a write root of that command alone: an earlier one may have written its settings from the folder above.
  const roots = [ctx.cwd, ...ctx.extraAllowedDirectories], gate = currentEffectGateContext();
  const written = deriveSandboxWritePaths({ allowedDirectories: isPathAllowed(canonicalizePathForMatch(cwd), { directories: roots.map(path => canonicalizePathForMatch(path)) }) ? roots : [cwd, ...roots] }, boundarySessionOf(ctx));
  return {
    cwd, dialect, work: { runBegan: work.runBegan, addressRule: work.addressRule }, timeoutMs: resolveShellTimeoutMs(timeoutSeconds), signal: ctx.abortSignal,
    folderViolation: folder => validateShellWorkingDirectory(folder, ctx.cwd, ctx.extraAllowedDirectories),
    isolatedCanWrite: createSandboxWriteTest(written),
    contacts: () => gate?.onNetworkContact?.(),
    execute: (command, folder, privateRead) => execute(command, folder, unattendedGitPartContext(ctx, cwd, folder, privateRead)),
  };
}

/** The session a sandboxed command is composed for: its Ave home read boundary re-opens that session's own stage workspace and no other. */
function boundarySessionOf(ctx: ToolExecutionContext): string | undefined {
  const raw = ctx.metadata.sessionId;
  return typeof raw === "string" && raw !== "" ? raw : undefined;
}

function sessionIdOf(ctx: ToolExecutionContext | undefined): string {
  const raw = ctx?.metadata?.["sessionId"];
  return typeof raw === "string" && raw !== "" ? raw : "unknown";
}

function shellIdOf(rawInput: unknown): string {
  const args = (rawInput ?? {}) as Record<string, unknown>;
  return typeof args.shellId === "string" ? args.shellId.trim() : "";
}

function present(result: BackgroundShellReadResult): ToolExecutionResult {
  return {
    output: JSON.stringify({
      shellId: result.shellId,
      command: result.command,
      status: result.status,
      exitCode: result.exitCode,
      signal: result.signal,
      output: result.output,
      ...(result.skipped === undefined ? {} : { skipped: result.skipped }),
      ...(result.spillAvailable ? { spillAvailable: true } : {}),
      truncated: result.truncated,
      ...(result.workloadStatus === undefined
        ? {}
        : { workloadStatus: result.workloadStatus }),
      ...(result.completion === undefined
        ? {}
        : { completion: result.completion }),
    }),
    isError: result.isError ?? false,
    ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
    ...(result.completion === undefined ? {} : { notice: result.completion }),
  };
}

const NOT_FOUND =
  "no background shell with that id is running in this session (it may have already been reaped, or belongs to another session)";

const canonicalBrokerLifecycleTools = new WeakSet<object>();

export function isCanonicalBrokerLifecycleTool(tool: unknown): tool is Tool {
  return typeof tool === "object" && tool !== null && canonicalBrokerLifecycleTools.has(tool);
}

function consumeBrokerLifecycleActor(
  toolName: "bash_output" | "bash_kill",
  rawInput: unknown,
  ctx: ToolExecutionContext,
): WorkloadBackgroundActor | null {
  const authority = consumeExecutionGrantForBuiltinToolInvocation({
    grant: ctx.executionRouteGrant,
    toolName,
    normalizedInput: rawInput,
    cwd: ctx.cwd,
  });
  return authority?.disposableAuthority === "workload-broker" &&
    authority.workloadCorrelationAuthority !== undefined
    ? Object.freeze({
        kind: "tool-invocation" as const,
        authority: authority.workloadCorrelationAuthority,
      })
    : null;
}

// Leave room for the executor to deliver the result before its existing ceiling.
const backgroundOutputWaitSchema = z.number().int().min(0)
  .max(Math.min(30_000, TOOL_TIMEOUT_POLICY.globalCeilingMs - TOOL_TIMEOUT_POLICY.shellCeilingGraceMs))
  .default(0)
  .describe("Maximum milliseconds to wait for the waitFor condition; 0 returns immediately. Does not extend the command's lifetime.");

const backgroundOutputWaitForSchema = z.enum(["output", "completion"])
  .default("output")
  .describe("output returns on unread/new output or completion. completion keeps waiting through progress output until the shell ends or waitMs expires, then returns accumulated output and current status.");

const backgroundSpillOffsetSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
  .describe("Read a page from a completed shell's output spill at this character offset. Start at 0 and use nextOffset for later pages.");

/**
 * `bash_output` — read newly-accumulated output (and current status/exit code)
 * from a background shell started by `bash` with `run_in_background: true`.
 * Returns only the output produced since the previous call. Read-only.
 */
export function createBashOutputTool(
  manager: BackgroundShellManager = backgroundShellManager,
): Tool {
  const tool = createDynamicTool({
    name: "bash_output",
    description:
      "Read output produced since your last check from a background shell started by `bash` " +
      "with run_in_background: true. Returns the new output plus the shell's status " +
      "(running | exited | killed | failed), exit code and observed termination signal. " +
      "To stop it, use bash_kill. If it is not listed, look it up with tool_search. " +
      "Set waitMs to wait for new output or completion. Set waitFor: 'completion' to keep waiting " +
      "through progress output within that same waitMs limit. If spillAvailable is true, use spillOffset to read the retained full-output artifact.",
    source: "builtin",
    category: "read",
    isReadOnly: () => true,
    jsonSchema: {
      type: "object",
      required: ["shellId"],
      properties: {
        shellId: { type: "string", description: "The shell id returned by the background bash call." },
        waitMs: z.toJSONSchema(backgroundOutputWaitSchema),
        waitFor: z.toJSONSchema(backgroundOutputWaitForSchema),
        spillOffset: z.toJSONSchema(backgroundSpillOffsetSchema),
      },
    },
    execute: async (rawInput, ctx) => {
      const shellId = shellIdOf(rawInput);
      if (shellId === "") {
        return { output: "bash_output: `shellId` is required.", isError: true };
      }
      const wait = backgroundOutputWaitSchema.safeParse((rawInput as Record<string, unknown>)?.waitMs);
      if (!wait.success) {
        return { output: `bash_output: invalid waitMs: ${wait.error.message}`, isError: true };
      }
      const waitFor = backgroundOutputWaitForSchema.safeParse((rawInput as Record<string, unknown>)?.waitFor);
      if (!waitFor.success) {
        return { output: `bash_output: invalid waitFor: ${waitFor.error.message}`, isError: true };
      }
      const spillOffset = backgroundSpillOffsetSchema.safeParse((rawInput as Record<string, unknown>)?.spillOffset);
      if (!spillOffset.success) return { output: "bash_output: invalid spillOffset.", isError: true };
      const brokerGrantPresented = ctx.executionRouteGrant?.disposableAuthority === "workload-broker";
      const actor = consumeBrokerLifecycleActor("bash_output", rawInput, ctx);
      if (brokerGrantPresented || isWorkloadBrokerActive()) {
        if (spillOffset.data !== undefined) return { output: "bash_output: spill is unavailable for this shell route.", isError: true };
        try {
          if (actor === null) {
            return brokerFailureResult(new Error("workload-broker:disposable-grant-required"));
          }
          if (!manager.isBrokerShell(sessionIdOf(ctx), shellId)) {
            return brokerFailureResult(new Error("workload-broker:background-handle-not-found"));
          }
          const result = await manager.readBroker(
            sessionIdOf(ctx),
            shellId,
            wait.data,
            actor,
            ctx?.abortSignal,
            waitFor.data,
          );
          if (!result) return { output: `bash_output: ${NOT_FOUND}.`, isError: true };
          return "shellId" in result ? present(result) : result;
        } catch (error) {
          if (ctx?.abortSignal?.aborted) {
            return { output: "bash_output: wait cancelled.", isError: true, metadata: { aborted: true } };
          }
          return brokerFailureResult(error);
        }
      }
      if (spillOffset.data !== undefined) return manager.readSpill(sessionIdOf(ctx), shellId, spillOffset.data);
      try {
        await manager.waitForOutput(sessionIdOf(ctx), shellId, wait.data, ctx?.abortSignal, waitFor.data);
        ctx?.abortSignal?.throwIfAborted();
      } catch (error) {
        if (!ctx?.abortSignal?.aborted) throw error;
        return { output: "bash_output: wait cancelled.", isError: true, metadata: { aborted: true } };
      }
      const result = manager.read(sessionIdOf(ctx), shellId);
      if (!result) {
        return { output: `bash_output: ${NOT_FOUND}.`, isError: true };
      }
      return present(result);
    },
  });
  canonicalBrokerLifecycleTools.add(tool);
  return tool;
}

/**
 * `bash_kill` — terminate a background shell started by `bash` with
 * `run_in_background: true`. Terminates the shell and its managed descendants, returning its final
 * status plus any remaining unread output.
 */
export function createBashKillTool(
  manager: BackgroundShellManager = backgroundShellManager,
): Tool {
  const tool = createDynamicTool({
    name: "bash_kill",
    onDemand: onDemandBuiltins.bash_kill(),
    description:
      "Terminate a background shell started by `bash` with run_in_background: true, by its shell id. " +
      "Returns the shell's final status and any remaining unread output.",
    source: "builtin",
    category: "shell",
    // An owned contained stop can only revoke the existing lifecycle.
    categoryForInput: (input, ctx) => ctx?.sessionId !== undefined && !isWorkloadBrokerActive()
      && manager.isOwnedContainedShell(ctx.sessionId, shellIdOf(input)) ? "read" : "shell",
    jsonSchema: {
      type: "object",
      required: ["shellId"],
      properties: {
        shellId: { type: "string", description: "The shell id returned by the background bash call." },
      },
    },
    execute: async (rawInput, ctx) => {
      const shellId = shellIdOf(rawInput);
      if (shellId === "") {
        return { output: "bash_kill: `shellId` is required.", isError: true };
      }
      const brokerGrantPresented = ctx.executionRouteGrant?.disposableAuthority === "workload-broker";
      const actor = consumeBrokerLifecycleActor("bash_kill", rawInput, ctx);
      if (brokerGrantPresented || isWorkloadBrokerActive()) {
        try {
          if (actor === null) {
            return brokerFailureResult(new Error("workload-broker:disposable-grant-required"));
          }
          if (!manager.isBrokerShell(sessionIdOf(ctx), shellId)) {
            return brokerFailureResult(new Error("workload-broker:background-handle-not-found"));
          }
          const result = await manager.killBroker(
            sessionIdOf(ctx),
            shellId,
            actor,
            ctx?.abortSignal,
          );
          if (!result) return { output: `bash_kill: ${NOT_FOUND}.`, isError: true };
          return "shellId" in result ? present(result) : result;
        } catch (error) {
          return brokerFailureResult(error);
        }
      }
      const result = manager.kill(sessionIdOf(ctx), shellId);
      if (!result) {
        return { output: `bash_kill: ${NOT_FOUND}.`, isError: true };
      }
      await manager.waitForLocalCleanup(sessionIdOf(ctx));
      // A held run reports stopped only with its launcher's verdict, which the stop deadline bounds.
      if (result.final === undefined) return present(result);
      const final = await raceWithTimeout(result.final, TOOL_TIMEOUT_POLICY.containedBackgroundStopWaitMs,
        () => new ShellSessionCleanupError("shell-cleanup-unproven")).catch((error: unknown) => {
          if (!(error instanceof ShellSessionCleanupError)) throw error;
          return undefined;
        });
      if (final === undefined) return present({ ...result, completion: t("sandboxPolicy.containerShellCleanupUnverified"), isError: true });
      const skipped = (result.skipped ?? 0) + (final.skipped ?? 0);
      return present({ ...final, output: result.output + final.output, ...(skipped > 0 ? { skipped } : {}) });
    },
  });
  canonicalBrokerLifecycleTools.add(tool);
  return tool;
}

/**
 * Native PowerShell tool.
 *
 * This is a distinct shell surface, not a bash alias. The executable is
 * selected only from a verified absolute installation. Missing or writable
 * installations are refused before the parser or caller source can start.
 */
type PowerShellParser = (command: string) => Promise<PowerShellAstSummary>;

export const PowerShellToolInputSchema = z.object({
  ...hostShellExecutionFields,
  run_in_background: z.boolean().optional().describe("PowerShell runs in the foreground; host requests must not set this to true"),
  command: z.string().min(1).describe("PowerShell command to execute"),
  cwd: z.string().optional().describe("Working directory override"),
  timeoutSeconds: shellTimeoutSchema,
}).superRefine(validateHostShellExecutionRequest);

const POWERSHELL_ALIASES = new Map<string, string>([
  // Windows-only aliases (mount, icim; gwmi and iwmi in Windows PowerShell) are mapped on every platform.
  ["ac", "add-content"],
  ["cat", "get-content"],
  ["clc", "clear-content"],
  ["copy", "copy-item"],
  ["cvpa", "convert-path"],
  ["cp", "copy-item"],
  ["cpi", "copy-item"],
  ["del", "remove-item"],
  ["dir", "get-childitem"],
  ["erase", "remove-item"],
  ["gc", "get-content"],
  ["gci", "get-childitem"],
  ["gi", "get-item"],
  ["gwmi", "get-wmiobject"],
  ["icim", "invoke-cimmethod"],
  ["gcim", "get-ciminstance"],
  ["gv", "get-variable"],
  ["sv", "set-variable"],
  ["set", "set-variable"],
  ["nv", "new-variable"],
  ["clv", "clear-variable"],
  ["rv", "remove-variable"],
  ["gcls", "get-cimclass"],
  ["gcai", "get-cimassociatedinstance"],
  ["ncim", "new-ciminstance"],
  ["scim", "set-ciminstance"],
  ["rcim", "remove-ciminstance"],
  ["gcms", "get-cimsession"],
  ["ncms", "new-cimsession"],
  ["rcms", "remove-cimsession"],
  ["ncso", "new-cimsessionoption"],
  ["rcie", "register-cimindicationevent"],
  ["icm", "invoke-command"],
  ["iex", "invoke-expression"],
  ["ipal", "import-alias"],
  ["ipmo", "import-module"],
  ["iwmi", "invoke-wmimethod"],
  ["swmi", "set-wmiinstance"],
  ["rwmi", "remove-wmiobject"],
  ["ls", "get-childitem"],
  ["mkdir", "new-item"],
  ["md", "new-item"],
  ["mount", "new-psdrive"],
  ["ndr", "new-psdrive"],
  ["mi", "move-item"],
  ["nal", "new-alias"],
  ["move", "move-item"],
  ["mv", "move-item"],
  ["ni", "new-item"],
  ["rd", "remove-item"],
  ["ren", "rename-item"],
  ["ri", "remove-item"],
  ["rm", "remove-item"],
  ["rmdir", "remove-item"],
  ["rmo", "remove-module"],
  ["rni", "rename-item"],
  ["rvpa", "resolve-path"],
  ["sajb", "start-job"],
  ["sal", "set-alias"],
  ["saps", "start-process"],
  ["sc", "set-content"],
  ["si", "set-item"],
  ["sp", "set-itemproperty"],
  ["start", "start-process"],
  ["type", "get-content"],
  ["%", "foreach-object"],
  ["foreach", "foreach-object"],
  ["?", "where-object"],
]);

const BLOCKED_COMMANDS = new Map<string, string>([
  ["invoke-expression", "Invoke-Expression is not allowed"],
  ["set-executionpolicy", "execution policy changes are not allowed"],
  ["start-process", "process detachment is not allowed"],
  ["read-host", "interactive prompts are not allowed"],
  ["pause", "interactive prompts are not allowed"],
  ["set-alias", "alias mutation is not allowed"],
  ["new-alias", "alias mutation is not allowed"],
  ["import-alias", "alias mutation is not allowed"],
  ["join-path", "dynamic path composition is not allowed"],
  ["resolve-path", "dynamic path resolution is not allowed"],
  ["convert-path", "dynamic path resolution is not allowed"],
  ["new-psdrive", "dynamic filesystem drive mapping is not allowed"],
  ["start-job", "background jobs are not allowed"],
  ["start-threadjob", "background jobs are not allowed"],
  ["invoke-command", "remote command invocation is not allowed"],
  ["get-wmiobject", "WMI command invocation is not allowed"],
  ["invoke-wmimethod", "WMI command invocation is not allowed"],
  ["invoke-cimmethod", "CIM command invocation is not allowed"],
  ["set-wmiinstance", "WMI command invocation is not allowed"],
  ["remove-wmiobject", "WMI command invocation is not allowed"],
  ["register-wmievent", "WMI command invocation is not allowed"],
  ["get-cimassociatedinstance", "CIM command invocation is not allowed"],
  ["new-ciminstance", "CIM command invocation is not allowed"],
  ["set-ciminstance", "CIM command invocation is not allowed"],
  ["remove-ciminstance", "CIM command invocation is not allowed"],
  ["get-cimsession", "CIM command invocation is not allowed"],
  ["new-cimsession", "CIM command invocation is not allowed"],
  ["remove-cimsession", "CIM command invocation is not allowed"],
  ["new-cimsessionoption", "CIM command invocation is not allowed"],
  ["register-cimindicationevent", "CIM command invocation is not allowed"],
  ["export-binarymilog", "CIM command invocation is not allowed"],
  ["import-binarymilog", "CIM command invocation is not allowed"],
  ["powershell", "nested PowerShell shells are not allowed"],
  ["powershell.exe", "nested PowerShell shells are not allowed"],
  ["pwsh", "nested PowerShell shells are not allowed"],
  ["pwsh.exe", "nested PowerShell shells are not allowed"],
  ["pwsh-preview", "nested PowerShell shells are not allowed"],
]);

const ENCODED_COMMAND_FLAGS = new Set(["-encodedcommand", "-enc"]);
const REMOVE_ITEM_COMMANDS = new Set(["remove-item"]);
const FILESYSTEM_COMMANDS = new Set([
  "add-content",
  "clear-content",
  "clear-item",
  "clear-itemproperty",
  "copy-itemproperty",
  "copy-item",
  "get-childitem",
  "get-content",
  "get-item",
  "move-item",
  "move-itemproperty",
  "new-item",
  "new-itemproperty",
  "out-file",
  "remove-item",
  "remove-itemproperty",
  "rename-item",
  "rename-itemproperty",
  "set-content",
  "set-item",
  "set-itemproperty",
  "test-path",
]);

// Cmdlets bind provider paths; a native command receives its arguments as spelled.
function namesProviderPaths(name: string): boolean {
  return FILESYSTEM_COMMANDS.has(name) || bindsPowerShellProviderPaths(name);
}

/**
 * How a command's operands are read. `provider`: a cmdlet, with PowerShell's drives and home folder. `windows-program`: a program that gets the words as
 * they are, where a colon may belong to a name. `plain`: a path in every case, for a script that may hand its words to cmdlets and off Windows, where a colon is part of a file name.
 */
function operandGrammar(program: string, inCmdText: boolean): "provider" | "windows-program" | "plain" {
  if (!inCmdText && namesProviderPaths(program)) return "provider";
  return process.platform !== "win32" || program.endsWith(".ps1") ? "plain" : "windows-program";
}

const canonicalPowerShellTools = new WeakSet<object>();

export function isCanonicalPowerShellTool(tool: unknown): tool is Tool & PowerShellTool {
  return typeof tool === "object" && tool !== null && canonicalPowerShellTools.has(tool);
}

export class PowerShellTool extends ZodTool<typeof PowerShellToolInputSchema> {
  readonly awaitCancellationSettlement = true;
  constructor() {
    super();
    if (new.target === PowerShellTool) canonicalPowerShellTools.add(this);
  }

  readonly name = "powershell";
  /** On Windows it is the everyday shell and stays in the list. */
  readonly onDemand: Tool["onDemand"] = process.platform === "win32" ? undefined : {
    when: t("be_onDemand.powershell"),
    searchWords: "pwsh ps1 cmdlet script 파워셸 파워쉘 스크립트",
  };
  readonly unattendedEffect = "safe";
  private readonly baseDescription = "Run a non-interactive PowerShell command in the local repository under the host's permission checks. " +
    "Prefer the dedicated tools when one fits: grep_files, glob_files or list_files to search and list, read_file " +
    "to read, edit_file or apply_patch to edit, write_file to create a file. Quote paths that contain spaces. " +
    `The command runs in the foreground until it exits or timeoutSeconds (default ${SHELL_DEFAULT_TIMEOUT_SECONDS}) ` +
    "elapses. PowerShell always runs in the foreground, so leave run_in_background unset.";

  get description(): string {
    return `${this.baseDescription}${hasWindowsGitBashHostGuidance() ?
      " When isolated, PowerShell may run project reads like Get-Location without approval." : ""}`;
  }
  readonly inputSchema = PowerShellToolInputSchema;
  override readonly category: ToolCategory = "shell";

  override isReadOnly(): boolean {
    return false;
  }

  approvalCacheKey(input: unknown): string {
    const parsed = PowerShellToolInputSchema.parse(input);
    return sha256Hex(JSON.stringify({ command: parsed.command, cwd: parsed.cwd ?? null }));
  }

  // The executor appends the sealed execution plan (host vs sandboxed) to the
  // memory key, so a sandboxed approval never answers for another substrate.
  approvalMemoryScope(input: unknown): ApprovalMemoryScope | undefined {
    return shellApprovalMemoryScope(input);
  }

  protected async executeTyped(
    input: z.infer<typeof PowerShellToolInputSchema>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    ctx.abortSignal?.throwIfAborted();
    const suppliedHostShellPlan = ctx.hostShellExecutionPlan;
    if (suppliedHostShellPlan === undefined && ctx.metadata.sessionId !== undefined && isCanonicalPowerShellTool(this)) {
      throw new Error("Conversation shell execution requires a host-issued plan.");
    }
    const resolvedCwd = resolveHostShellWorkingDirectory(ctx.cwd, input.cwd);
    // §691: the executor seals the host-shell substrate before permission
    // routing. The supplied plan must come from the live host provider; a
    // structural lookalike cannot downgrade an active the sandbox runtime route to plain spawn.
    if (
      suppliedHostShellPlan !== undefined &&
      !isIssuedHostShellExecutionPlan(suppliedHostShellPlan)
    ) {
      return {
        output: "PowerShell spawn failed: shell execution plan was not issued by the host.",
        isError: true,
        metadata: { sandboxed: false, isolation: "none" },
      };
    }
    const hostShellPlan = suppliedHostShellPlan ?? getHostShellExecutionPlan(input.executionMode);
    if (hostShellPlan.executionRequest !== (input.executionMode ?? "default")) {
      return { output: "Shell execution request does not match the host plan.", isError: true };
    }
    const executionAuthority = consumeShellExecutionRoute({
      context: ctx,
      legacyPlan: hostShellPlan,
      toolName: "powershell",
      command: input.command,
      cwd: resolvedCwd,
      timeoutSeconds: input.timeoutSeconds,
      background: input.run_in_background ?? false,
    });
    const disposableExecution = executionAuthority?.route === "disposable-container";
    // Before parsing, which needs a trusted PowerShell: the blocked plan's own notice is the refusal.
    const blockedDenial = disposableExecution ? undefined : blockedShellPlanDenial(hostShellPlan);
    if (blockedDenial !== undefined) {
      return { output: `PowerShell spawn failed: ${blockedDenial.reason}`, isError: true, metadata: { sandboxed: false, isolation: "none" } };
    }
    try {
      const brokeredAuthority = await acquireBrokeredShellAuthority(
        executionAuthority,
        ctx.executionRouteGrant,
      );
      if (brokeredAuthority !== null) {
        return brokerFailureResult(new Error("workload-broker:powershell-unsupported"));
      }
    } catch (error) {
      return brokerFailureResult(error);
    }
    if (disposableExecution && ctx.verifiedShellCommand !== undefined) {
      return { output: "Verified shell commands require a native host execution route.", isError: true };
    }
    if (ctx.unattendedGit !== undefined && !disposableExecution && hostShellPlan.mode === "os-sandbox") {
      if (isWindowsContainerShell(hostShellPlan)) {
        // The isolated steps of the line need this installation, as when Ave runs as administrator. Without it the remote is not asked.
        await adoptOfferedWindowsInstallation(ctx.abortSignal);
        if (resolveTrustedPowerShellExecutable() === null) return mxcSpawnFailure(POWERSHELL_INSTALLATION_UNAVAILABLE);
      }
      return runUnattendedGitLine(ctx.unattendedGit.line, unattendedGitRun(ctx, ctx.unattendedGit, resolvedCwd, input.timeoutSeconds, "powershell",
        (command, cwd, partContext) => this.executeTyped({ ...input, command, cwd }, partContext)));
    }
    const cwdViolation = withWindowsRuntimePathFacts(() => validateShellWorkingDirectory(
      resolvedCwd,
      ctx.cwd,
      ctx.extraAllowedDirectories,
    ));
    if (cwdViolation) {
      const kind = cwdViolation.startsWith("Sensitive")
        ? "sensitive-path"
        : "sandbox-boundary";
      if (!disposableGrantRelaxesPathPolicy(executionAuthority, kind)) {
        return { output: cwdViolation, isError: true };
      }
    }
    if (
      !disposableExecution &&
      requiresExplicitHostShellApproval(hostShellPlan, "powershell") &&
      !ctx.hostShellExecutionPermit
    ) {
      return { output: "PowerShell spawn failed: this host shell execution requires a one-shot host approval permit.", isError: true, metadata: { sandboxed: false, isolation: "none" } };
    }
    let verified: VerifiedPowerShellExecution | undefined;
    const verifiedIdentity: VerifiedShellIdentity = { command: input.command, dialect: "powershell", cwd: resolvedCwd };
    if (ctx.verifiedShellCommand !== undefined) {
      const execution = verifiedShellExecution(ctx.verifiedShellCommand, verifiedIdentity);
      if (execution === undefined) return { output: "PowerShell spawn failed: verified shell command does not match this invocation.", isError: true };
      verified = { ...execution, identity: verifiedIdentity, handle: ctx.verifiedShellCommand };
    }
    if (ctx.verifiedHostRead) {
      if (!ctx.hostShellExecutionPermit || !hasVerifiedHostRead(ctx.verifiedShellCommand, verifiedIdentity, hostShellPlan)) {
        return { output: "Verified host read lost its execution proof.", isError: true };
      }
    }
    const holdsOutput = verified !== undefined && verifiedShellRequiresResultCheck(verified.handle, verified.identity);
    const outputCapture = holdsOutput ? undefined : captureFactoryFromContext(ctx);
    const outputProgress = holdsOutput ? undefined : toolOutputProgressFromMetadata(ctx.metadata);
    let hostSpawnAuthorization: HostShellSpawnAuthorization | undefined;
    const authorizeHostSpawn = (): void => {
      if (ctx.hostShellExecutionPermit || !disposableExecution && requiresExplicitHostShellApproval(hostShellPlan, "powershell")) {
        const spawnAuthorization = withWindowsRuntimePathFacts(() => consumeHostShellExecutionPermitForSpawn({
          permit: ctx.hostShellExecutionPermit,
          plan: hostShellPlan,
          toolName: "powershell",
          toolUseId:
            typeof ctx.metadata.toolUseId === "string"
              ? ctx.metadata.toolUseId
              : undefined,
          command: input.command,
          requestedCwd: input.cwd,
          executionCwd: ctx.cwd,
          resolvedCwd,
          timeoutSeconds: input.timeoutSeconds,
          executionMode: input.executionMode ?? "default",
          justification: input.justification,
          runInBackground: input.run_in_background ?? false,
          allowedDirectories: process.platform === "win32"
            ? () => canonicalizeHostShellAllowedDirectories(ctx.extraAllowedDirectories)
            : canonicalizeHostShellAllowedDirectories(ctx.extraAllowedDirectories),
        }));
        if (spawnAuthorization === undefined) {
          if (authorizeShellStart(hostShellPlan) === "route-changed") throw new ConversationShellRouteChangedError();
          throw new Error(HOST_SHELL_AUTHORIZATION_REVOKED_ERROR);
        }
        hostSpawnAuthorization = spawnAuthorization;
      }

    };
    const startupPinned = isPowerShellStartupPinned(hostShellPlan.platform, hostShellPlan);
    if (!startupPinned) {
      try { authorizeHostSpawn(); } catch (error) {
        if (error instanceof ConversationShellRouteChangedError || error instanceof HeadlessHostRuleRequiredError) throw error;
        return { output: `PowerShell spawn failed: ${(error as Error).message}`, isError: true, metadata: { sandboxed: false, isolation: "none" } };
      }
    }
    const parsesInMxc = hostShellPlan.mode === "os-sandbox" && isWindowsContainerShell(hostShellPlan);
    if (ctx.windowsNativeInvocation !== undefined && (!parsesInMxc
      || !windowsNativeInvocationFor(ctx.windowsNativeInvocation, input.command, resolvedCwd, "powershell"))) {
      return mxcSpawnFailure("native invocation changed before launch");
    }
    const mxcCwdIdentity = parsesInMxc && process.platform === "win32"
      ? ctx.windowsContainerShellCwd !== undefined ? ctx.windowsContainerShellCwd
        : ctx.hostShellExecutionPermit !== undefined ? hostShellPermitDirectoryIdentity(ctx.hostShellExecutionPermit)
          : await withWindowsShellDirectory(resolvedCwd, () => captureShellWorkingDirectoryIdentity(resolvedCwd), ctx.abortSignal)
      : undefined;
    const markMxcTiming = parsesInMxc ? startMxcPowerShellTiming() : undefined;
    // A command that ends before its own launch still gets its row in the chat.
    const notStarted = <T extends ToolExecutionResult>(result: T, reason: CommandNotRunReason): T => {
      if (!disposableExecution) {
        startShellObservation(input.command, resolvedCwd)?.finish({ kind: "not-run", reason });
      }
      return result;
    };
    // The admission scan needs no parser, so its refusal does not wait on the parser or its installation.
    if (powerShellProviderVariable(input.command) !== undefined) {
      return notStarted({ output: `PowerShell command blocked: ${POWERSHELL_PROVIDER_VARIABLE_REASON}`, isError: true }, "denied");
    }
    let commandAst: PowerShellAstSummary;
    let protectedReadPayload: PreparedPowerShellVariableRead | undefined;
    try {
      if (parsesInMxc && mxcCwdIdentity == null) return notStarted(mxcSpawnFailure("working directory admission is unavailable"), "container-refused");
      // The parser's summary depends only on the text, so a pre-card parse of the same text, cwd and plan stands in for a second launch.
      const preCardParse = ctx.preCardPowerShellParse;
      const preCardAst = takePreCardPowerShellParse(ctx, input.command, resolvedCwd, hostShellPlan)
        ?? await takeRunningPowerShellParse(ctx, input.command, resolvedCwd, hostShellPlan);
      const protectedRead = preCardParse === undefined ? undefined : protectedReadPayloads.get(preCardParse);
      if (protectedRead !== undefined) {
        protectedReadPayloads.delete(protectedRead.parse);
        if (preCardAst === undefined || protectedRead.sessionId !== boundarySessionOf(ctx)
          || protectedRead.capability !== detectMxcShellCapability()) {
          return notStarted(mxcSpawnFailure("protected read scope changed"), "container-refused");
        }
        protectedReadPayload = protectedRead;
      }
      if (preCardAst === undefined && mxcCwdIdentity != null) await adoptOfferedWindowsInstallation(ctx.abortSignal);
      const parsed = preCardAst ?? (mxcCwdIdentity != null
        ? await parsePowerShellAstInMxc(input.command, resolvedCwd, mxcCwdIdentity, ctx, input.timeoutSeconds, hostShellPlan, markMxcTiming)
        : await parsePowerShellAst(input.command, startupPinned || hostSpawnAuthorization !== undefined));
      if ("failure" in parsed) return notStarted(parsed.failure, "container-refused");
      commandAst = parsed;
    } catch (error) {
      if (error instanceof UnattendedShellIsolationError || error instanceof ConversationShellRouteChangedError) throw error;
      return notStarted({ output: `PowerShell parser failed: ${(error as Error).message}`, isError: true,
        metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" } }, ctx.abortSignal?.aborted ? "cancelled-before-start" : parsesInMxc ? "container-refused" : "denied");
    }
    const structuralViolation = validatePowerShellAstStructure(commandAst);
    if (structuralViolation !== null) {
      return notStarted({ output: `PowerShell command blocked: ${structuralViolation}`, isError: true }, "denied");
    }
    const commandReadPaths: string[] = [];
    const policyCwd = mxcCwdIdentity?.realpath ?? resolvedCwd;
    // A shell held to its folder never gets the repository around it.
    const enclosingRepository = protectedReadPayload !== undefined ? protectedReadPayload.enclosingRepository
      : hostShellPlan.substrate === "mxc" && !unattendedShellProfileOf(boundarySessionOf(ctx)) ? await discoverEnclosingRepository(ctx.cwd, policyCwd, ctx.abortSignal) : undefined;
    const commandPathViolation = withWindowsRuntimePathFacts(() => findPowerShellAstPathViolation(
      protectedReadPayload?.resolvedAst ?? commandAst,
      policyCwd,
      ctx.cwd,
      checkedShellFolders(ctx),
      ctx.blockReadsOutsideWorkingDirectories === true,
      input.command,
      hostShellPlan.mode === "os-sandbox" && hostShellPlan.platform === "win32"
        ? (path) => { commandReadPaths.push(path); }
        : undefined,
      enclosingRepository?.root,
      ctx.windowsNativeInvocation,
      ctx.answeredRoots,
    ));
    // The host preflight raised an unknown operand or analysis limit to the floor, and the user admitted it.
    const floorAdmitted = hostShellPlan.mode === "plain" && hostShellPlan.platform === "win32" && ctx.shellAnalysisLimitAdmitted === true &&
      (commandPathViolation?.kind === "analysis-limit" || commandPathViolation?.unresolvedOperand === true);
    if (
      commandPathViolation && !floorAdmitted &&
      !disposableGrantRelaxesPathPolicy(executionAuthority, commandPathViolation.kind)
    ) {
      return notStarted({ output: commandPathViolation.reason, isError: true }, "denied");
    }
    markMxcTiming?.("ast-checks-done");
    if (verified !== undefined && verifiedShellExecution(verified.handle, verified.identity) === undefined) {
      return notStarted({ output: "PowerShell spawn failed: verified shell command is no longer available for this invocation.", isError: true }, "denied");
    }
    // Explicit host requests and the Windows Plan B select a plain host child.
    // Its opaque permit follows the current policy decision for this exact
    // command/cwd/tool-use tuple and is consumed before spawn.
    // A pinned parser precedes permit consumption. An unpinned host parser may
    // start only after the exact one-shot authority was verified and consumed.
    if (startupPinned) {
      try { authorizeHostSpawn(); } catch (error) {
        if (error instanceof ConversationShellRouteChangedError || error instanceof HeadlessHostRuleRequiredError) throw error;
        return { output: `PowerShell spawn failed: ${(error as Error).message}`, isError: true, metadata: { sandboxed: false, isolation: "none" } };
      }
    }
    markMxcTiming?.("permit-checked");
    if (!disposableExecution && hostShellPlan.mode === "blocked") {
      return {
        output:
          "PowerShell spawn failed: the sandbox runtime shell tools require filesystem and process isolation; " +
          "the active sandbox is only partially confined.",
        isError: true,
        metadata: { sandboxed: false, isolation: "none" },
      };
    }
    const runtimeReads = powerShellHostScriptReadPaths(commandAst, input.command);
    const spawnCwd = mxcCwdIdentity?.realpath ?? hostSpawnAuthorization?.cwdIdentity.realpath ?? resolvedCwd;
    let workbookIdentity: string | undefined;
    if (commandAst.commands.some(command => isPowerShellWindowsWorkbook(command))) {
      const operand = commandAst.commands[0]?.arguments[2];
      if (verified !== undefined || runtimeReads.length === 0 || operand?.kind !== "literal") {
        return notStarted({ output: WINDOWS_WORKBOOK_LITERAL_REQUIRED, isError: true }, "denied");
      }
      const access = checkWindowsWorkbookAccess(win32Path.resolve(spawnCwd, operand.value));
      if ("reason" in access) return notStarted({ output: access.reason, isError: true }, "denied");
      workbookIdentity = access.identity;
    }
    if (hostShellPlan.mode === "os-sandbox") {
      const sessionId = boundarySessionOf(ctx);
      // Namespace-scoped write-jail (owner plugin sandbox root ∪ allowed
      // directories), not the bare cwd. cwd stays readable. A container shell's
      // roots leave out the host temp directory.
      const writePaths = deriveSandboxWritePaths({
        ...(ctx.ownerPluginSandboxRoot !== undefined
          ? { ownerPluginSandboxRoot: ctx.ownerPluginSandboxRoot }
          : {}),
        allowedDirectories: hostShellPlan.substrate === "mxc"
          ? containerShellAllowedDirectories(spawnCwd, ctx.extraAllowedDirectories)
          : [spawnCwd, ...ctx.extraAllowedDirectories],
      }, sessionId);
      const command = runtimeReads.length > 0 ? awaitedHostScriptCommand(input.command, commandAst.commands[0]!) : input.command;
      if (command === null) return notStarted({ output: "PowerShell command blocked: host script runtime has no parser extent", isError: true }, "denied");
      if (isWindowsContainerShell(hostShellPlan)) {
        if (mxcCwdIdentity == null) return notStarted(mxcSpawnFailure("working directory admission is unavailable"), "container-refused");
        if (protectedReadPayload && (command !== input.command || verified !== undefined)) {
          return notStarted(mxcSpawnFailure("protected read command changed before launch"), "container-refused");
        }
        if (protectedReadPayload && (mxcCwdIdentity.realpath !== protectedReadPayload.cwdIdentity.realpath
          || !withWindowsRuntimePathFacts(() => matchesShellWorkingDirectoryIdentity(resolvedCwd, protectedReadPayload.cwdIdentity)))) {
          return notStarted({ output: protectedReadPayload.refusal, isError: true }, "denied");
        }
        const currentGit = powerShellMxcLinkedReadScope(containerShellAllowedDirectories(spawnCwd, ctx.extraAllowedDirectories), protectedReadPayload !== undefined);
        if (protectedReadPayload && JSON.stringify(currentGit.layouts) !== JSON.stringify(protectedReadPayload.scan.gitLayouts)) {
          return notStarted({ output: protectedReadPayload.refusal, isError: true }, "denied");
        }
        const checked = await checkedShellResult(() => spawnPowerShellInMxc(
          command,
          resolvedCwd,
          mxcCwdIdentity,
          writePaths,
          input.timeoutSeconds, hostShellPlan, ctx.abortSignal, outputCapture,
          outputProgress,
          typeof ctx.metadata.toolUseId === "string" ? ctx.metadata.toolUseId : undefined,
          undefined, [...runtimeReads, ...currentGit.reads], verified, sessionId, hostSpawnAuthorization, commandReadPaths, markMxcTiming, workbookIdentity,
          ctx.cwd, protectedReadPayload, enclosingRepository, ctx.windowsNativeInvocation, input.command, ctx.privateRead,
        ), ctx.verifiedShellCommand, verifiedIdentity, ctx.abortSignal,
          { command: input.command, cwd: spawnCwd, plan: hostShellPlan });
        const block = sandboxBlockForResult(checked.result);
        if (block !== undefined && block.command !== input.command) attachSandboxBlock(checked.result, issueFilesystemSandboxBlock(input.command, resolvedCwd));
        return checked.result;
      }
      const checked = await checkedShellResult(() => spawnPowerShellWithSandbox(
        command,
        spawnCwd,
        writePaths,
        input.timeoutSeconds, hostShellPlan, ctx.savedFileDenies, ctx.secretsClosedIn, ctx.abortSignal, outputCapture,
        outputProgress,
        typeof ctx.metadata.toolUseId === "string" ? ctx.metadata.toolUseId : undefined,
        runtimeReads, verified, sessionId, hostSpawnAuthorization, ctx.cwd, enclosingRepository, ctx.privateRead,
      ), ctx.verifiedShellCommand, verifiedIdentity, ctx.abortSignal,
        { command: input.command, cwd: spawnCwd, plan: hostShellPlan });
      const block = sandboxBlockForResult(checked.result);
      if (block !== undefined && block.command !== input.command) attachSandboxBlock(checked.result, issueFilesystemSandboxBlock(input.command, resolvedCwd));
      return checked.result;
    }

    const command = workbookIdentity === undefined ? input.command : awaitedHostScriptCommand(input.command, commandAst.commands[0]);
    if (command === null) return { output: "PowerShell command blocked: host script runtime has no parser extent", isError: true };
    const checked = await checkedShellResult((validateInputs) => spawnPowerShell(
      command, spawnCwd, input.timeoutSeconds, hostShellPlan, ctx.abortSignal,
      outputCapture, outputProgress, hostSpawnAuthorization, verified,
      sessionIdFromContext(ctx), workbookIdentity, validateInputs,
    ), ctx.verifiedShellCommand, verifiedIdentity, ctx.abortSignal,
      { command: input.command, cwd: spawnCwd, plan: hostShellPlan, disposable: disposableExecution }, ctx.verifiedHostRead);
    if (checked.refused) return checked.result;
    const plainResult = checked.result;
    if (disposableExecution) return withDisposableExecutionMetadata(plainResult);
    return withUnsandboxedExecutionPlan(plainResult, hostShellPlan);
  }
}

export async function validatePowerShellCommand(
  command: string,
  parser: PowerShellParser = parsePowerShellAst,
): Promise<string | null> {
  const ast = await parser(command);
  const astError = validatePowerShellAst(ast);
  return astError ? `PowerShell command blocked: ${astError}` : null;
}

export async function validatePowerShellCommandStructure(
  command: string,
  parser: PowerShellParser = parsePowerShellAst,
): Promise<string | null> {
  return validatePowerShellAstStructure(await parser(command));
}

const DYNAMIC_COMMAND_INVOCATION = "dynamic command invocation is not allowed";

export function validatePowerShellAstStructure(ast: PowerShellAstSummary): string | null {
  if (ast.unsupported.includes("ProviderVariable")) return POWERSHELL_PROVIDER_VARIABLE_REASON;
  if (ast.errors.length > 0) {
    return `parse error: ${ast.errors[0]}`;
  }
  for (const command of ast.commands) {
    const names = gatedPowerShellCommandNames(command.name ?? "");
    if (!names[0]) {
      return DYNAMIC_COMMAND_INVOCATION;
    }
    for (const name of names) {
      const blocked = BLOCKED_COMMANDS.get(name);
      if (blocked) return blocked;
    }
    const refused = refusedPowerShellProgram(names[0], command.piped === true, command.arguments);
    if (refused !== undefined) return refused;

    const parameters = command.arguments.filter((argument) => argument.kind === "parameter");
    for (const name of names) {
      if (name !== "get-ciminstance" && name !== "get-cimclass") continue;
      const refused = cimReadRefusal(name, command.arguments);
      if (refused) return refused;
    }
    if (names.some((name) => POWERSHELL_VARIABLE_COMMANDS.has(name))) {
      const variable = powerShellOperand(command.arguments, (name) => "name".startsWith(name));
      if (variable?.kind !== "literal" || /[*?[\]]/u.test(variable.value)) return "a variable must be named literally";
    }
    if (parameters.some((parameter) => ENCODED_COMMAND_FLAGS.has("-" + parameter.name.toLowerCase()))) {
      return "encoded commands are not allowed";
    }
    if (names.some((name) => REMOVE_ITEM_COMMANDS.has(name) && parameters.some((parameter) => isPowerShellRecursionParameter(name, parameter)))
      && parameters.some(isPowerShellForce)) {
      return "recursive forced deletion is not allowed";
    }
  }
  if (ast.unsupported.length) return `unsupported PowerShell execution state: ${ast.unsupported[0]}`;
  // A type the script compiles or loads can shadow an allowlisted name at run time.
  const loadsTypes = ast.commands.some((command) => command.name !== null && gatedPowerShellCommandNames(command.name).some((name) => name === "add-type" || name === "import-module"));
  if (ast.members?.some((member) => loadsTypes || !isPurePowerShellMember(member))) return "unsupported PowerShell execution state: InvokeMemberExpressionAst";
  return null;
}

// Static members of types that compute values only; none returns a type, assembly or delegate.
const PURE_POWERSHELL_MEMBERS = new Map<string, ReadonlySet<string> | "all">([
  ["System.Math", "all"],
  ["System.String", new Set(["join", "isnullorempty", "isnullorwhitespace", "compare", "equals"])],
  ["System.DateTime", new Set(["parse", "parseexact", "daysinmonth", "isleapyear"])],
  ["System.TimeSpan", new Set(["fromdays", "fromhours", "fromminutes", "fromseconds", "frommilliseconds", "parse"])],
]);

function isPurePowerShellMember({ type, member }: { type: string | null; member: string | null }): boolean {
  const members = type === null || member === null ? undefined : PURE_POWERSHELL_MEMBERS.get(type);
  return members === "all" || (member !== null && members?.has(member.toLowerCase()) === true);
}

export function validatePowerShellAst(ast: PowerShellAstSummary): string | null {
  return powerShellAstRefusal(ast, false)?.reason ?? null;
}

/**
 * Whether an operand binds a path: a named -Path or -LiteralPath value, or a positional operand. A value that
 * follows another parameter name (-TotalCount $k, -Filter $f) does not.
 */
function bindsPowerShellPath(argument: PowerShellArgument, previous: PowerShellArgument | undefined): boolean {
  const pathName = (name: string) => {
    const lower = name.toLowerCase();
    return lower === "lp" || lower === "pspath" || (lower.length >= 2 && "path".startsWith(lower)) || (lower.length >= 3 && "literalpath".startsWith(lower));
  };
  if (argument.kind === "parameter") return pathName(argument.name);
  return previous?.kind !== "parameter" || previous.argument !== undefined || pathName(previous.name);
}

/** A dynamic filesystem operand is an unknown effect, reported only after every conclusive refusal. */
function powerShellAstRefusal(ast: PowerShellAstSummary, blockReadsOutsideWorkingDirectories: boolean): { reason: string; unresolvedOperand?: true } | null {
  const structural = validatePowerShellAstStructure(ast);
  if (structural) return { reason: structural };
  const names = ast.commands.map((command) => gatedPowerShellCommandNames(command.name ?? ""));
  // As in Bash, a listing of subfolders is refused only where reading keeps to the working folders.
  if (ast.commands.some((command, index) => (names[index] ?? []).some((name) => (blockReadsOutsideWorkingDirectories || name !== "get-childitem")
    && isDefinitePowerShellRecursion(name, command.arguments.slice(1))))) {
    return { reason: POWERSHELL_RECURSIVE_TRAVERSAL_REASON };
  }
  const value = (argument: PowerShellArgument) => argument.kind === "parameter" ? argument.argument : argument;
  for (const [index, command] of ast.commands.entries()) {
    if (!(names[index] ?? []).some((name) => FILESYSTEM_COMMANDS.has(name))) continue;
    const operands = command.arguments.slice(1);
    const at = operands.findIndex((argument) => { const operand = value(argument); return operand?.kind === "dynamic" && (operand.elements === undefined || operand.partial === true); });
    const dynamic = operands[at];
    if (dynamic) {
      const kind = bindsPowerShellPath(dynamic, operands[at - 1]) ? "dynamic path argument" : "dynamic argument";
      return { reason: `${kind} is not allowed: ${dynamic.text}`, unresolvedOperand: true };
    }
  }
  return null;
}

// Blocking gates read the command leaf: whatever a module or path qualifier
// selects, a gated leaf is refused. Win32 drops trailing dots and spaces from
// a file name, so the leaf does too. An unresolved name without `-` or `\`
// is retried by PowerShell as `Get-<name>` (CommandDiscovery TryNormalSearch),
// so that spelling is gated as well. Every candidate can only tighten.
function gatedPowerShellCommandNames(name: string): string[] {
  const lowered = name.trim().toLowerCase();
  const rawLeaf = lowered.slice(Math.max(lowered.lastIndexOf("\\"), lowered.lastIndexOf("/")) + 1);
  const leaf = rawLeaf.replace(/[. ]+$/, "") || rawLeaf;
  const alias = POWERSHELL_ALIASES.get(leaf);
  if (alias) return [alias];
  return leaf && !/[-\\]/.test(lowered) ? [leaf, `get-${leaf}`] : [leaf];
}

// Modules in both the Microsoft Learn PowerShell 7.5 and 5.1 module references
// (the Windows runtime is Windows PowerShell 5.1, so ThreadJob is excluded). Only these
// qualifiers are known to select the built-in cmdlet; any other module may
// export a same-named function, so it keeps the unknown-command write effect.
const POWERSHELL_BUILTIN_MODULES = new Set([
  "cimcmdlets",
  "microsoft.powershell.archive",
  "microsoft.powershell.core",
  "microsoft.powershell.diagnostics",
  "microsoft.powershell.host",
  "microsoft.powershell.management",
  "microsoft.powershell.security",
  "microsoft.powershell.utility",
  "microsoft.wsman.management",
  "psdiagnostics",
  "psreadline",
]);

// Switch parameters of the filesystem, variable and CIM read cmdlets and the common ones: none takes the next operand.
const POWERSHELL_SWITCH_PARAMETERS = new Set(["force", "recurse", "confirm", "whatif", "passthru", "verbose", "debug", "container",
  "nonewline", "append", "noclobber", "usetransaction", "asbytestream", "raw", "wait", "followsymlink", "directory", "file", "hidden",
  "readonly", "system", "valueonly", "keyonly", "shallow", "amended"]);

type PowerShellCommandArguments = PowerShellAstSummary["commands"][number]["arguments"];

// The operand a parameter names (any unambiguous prefix, colon form included) or else the first positional operand. Every
// other parameter that is not a switch consumes the next operand as its value.
function powerShellOperand(args: PowerShellCommandArguments, isTarget: (name: string) => boolean): PowerShellArgument | undefined {
  let pending: "target" | "value" | undefined;
  for (const argument of args.slice(1)) {
    if (argument.kind !== "parameter") {
      if (pending !== "value") return argument;
      pending = undefined;
      continue;
    }
    const name = argument.name.toLowerCase();
    const target = isTarget(name);
    if (argument.argument !== undefined) {
      if (target) return argument.argument;
      pending = undefined;
    } else {
      pending = target ? "target" : POWERSHELL_SWITCH_PARAMETERS.has(name) ? undefined : "value";
    }
  }
  return undefined;
}

// The target is -Path, -LiteralPath or Out-File's -FilePath, by prefix or alias, or the first positional operand.
const isPowerShellTargetParameter = (name: string): boolean => ["pspath", "lp", "literalpath"].includes(name)
  || (name.length >= 3 && ("path".startsWith(name) || "literalpath".startsWith(name)))
  || (name.length >= 2 && "filepath".startsWith(name));

function hasPowerShellTargetOperand(args: PowerShellCommandArguments): boolean {
  return powerShellOperand(args, isPowerShellTargetParameter) !== undefined;
}

const isNewItemValueParameter = (name: string): boolean => name.length >= 2 && ["value", "target"].some((parameter) => parameter.startsWith(name));

/** Whether -Value or -Target names the link target in the command itself; New-Item never takes it by position. */
function hasNamedNewItemValue(args: PowerShellCommandArguments): boolean {
  return args.some((argument, index) => index > 0 && argument.kind === "parameter" && isNewItemValueParameter(argument.name.toLowerCase())
    && (argument.argument !== undefined || (args[index + 1]?.kind ?? "parameter") !== "parameter"));
}

/**
 * Whether New-Item may create a link, whose -Value or -Target is then a path. The provider matches -ItemType by prefix,
 * so only a literal prefix of File or Directory is known not to link.
 */
function newItemMayLink(args: PowerShellCommandArguments): boolean {
  const index = newItemTypeParameter(args);
  const parameter = args[index];
  if (parameter?.kind !== "parameter") return false;
  const value = parameter.argument ?? args[index + 1];
  if (value?.kind !== "literal") return true;
  const type = value.value.toLowerCase();
  return type === "" || !("file".startsWith(type) || "directory".startsWith(type));
}

/** Where New-Item's -ItemType or its -Type alias is given, or -1; PowerShell takes any unambiguous prefix of either. */
function newItemTypeParameter(args: PowerShellCommandArguments): number {
  return args.findIndex((argument, at) => at > 0 && argument.kind === "parameter"
    && argument.name.length >= 2 && ["type", "itemtype"].some((name) => name.startsWith(argument.name.toLowerCase())));
}

interface NewItemNameOperand { readonly indices: readonly number[]; readonly value: PowerShellArgument | undefined }

/** New-Item's `-Name` and the argument positions it takes; no other New-Item parameter begins with "n". */
function newItemNameOperand(args: PowerShellCommandArguments): NewItemNameOperand | undefined {
  const index = args.findIndex((argument, at) => at > 0 && argument.kind === "parameter" && argument.name.length > 0
    && "name".startsWith(argument.name.toLowerCase()));
  const parameter = args[index];
  if (parameter?.kind !== "parameter") return undefined;
  if (parameter.argument !== undefined) return { indices: [index], value: parameter.argument };
  const next = args[index + 1];
  return next === undefined || next.kind === "parameter" ? { indices: [index], value: undefined } : { indices: [index, index + 1], value: next };
}

/**
 * New-Item creates `-Name` under its `-Path`, or under the working directory without one, so the joined path is the
 * target. A rooted name is also checked as written.
 */
function inspectNewItemTarget(
  name: PowerShellArgument, nameIndices: readonly number[], args: PowerShellCommandArguments,
  inspect: (argument: PowerShellArgument, effect: "read" | "write") => ShellPathPolicyViolation | null,
): ShellPathPolicyViolation | null {
  if (name.kind !== "literal") return inspect(name, "write");
  const parent = powerShellOperand(args.filter((_, index) => !nameIndices.includes(index)), isPowerShellTargetParameter);
  // A constant list names one parent per element; any other dynamic parent stays unresolved.
  const parents = parent === undefined ? undefined
    : parent.kind === "literal" ? [parent.value]
    : parent.kind === "dynamic" && parent.elements !== undefined && parent.partial !== true ? parent.elements
    : null;
  if (parents === null) return parent === undefined ? null : inspect(parent, "write");
  const separator = process.platform === "win32" ? "\\" : "/";
  const joined = parents === undefined ? [name.value] : parents.map(value => `${value.replace(/[\\/]+$/u, "")}${separator}${name.value}`);
  const rooted = isAbsolute(name.value) || /^[\\/]/u.test(name.value) || /^[a-z]:/iu.test(name.value);
  for (const value of rooted && parents !== undefined ? [...joined, name.value] : joined) {
    const violation = inspect({ kind: "literal", text: name.text, value }, "write"); if (violation) return violation;
  }
  return null;
}

const POWERSHELL_VARIABLE_COMMANDS = new Set(["get-variable", "set-variable", "new-variable", "clear-variable", "remove-variable"]);

// The root/cimv2 classes whose instances Get-CimInstance may read: disk, volume, memory, processor, firmware, network
// configuration and system facts. Any other class, a superclass included, is refused by construction.
const CIM_READ_CLASSES = new Set(["win32_logicaldisk", "win32_operatingsystem", "win32_computersystem", "win32_processor", "win32_volume",
  "win32_diskdrive", "win32_physicalmemory", "win32_bios", "win32_networkadapterconfiguration"]);
const CIM_READ_QUERY = /^\s*select\s+(?:\*|[a-z_][a-z0-9_]*(?:\s*,\s*[a-z_][a-z0-9_]*)*)\s+from\s+([a-z_][a-z0-9_]*)(?:\s+where\s[\s\S]*)?$/iu;

// The named parameters an admitted local CIM read may bind (true: a switch), beyond the common ones below.
const CIM_READ_PARAMETERS: Readonly<Record<"get-ciminstance" | "get-cimclass", ReadonlyMap<string, boolean>>> = {
  "get-ciminstance": new Map([["classname", false], ["namespace", false], ["filter", false], ["query", false], ["querydialect", false],
    ["property", false], ["keyonly", true], ["shallow", true], ["operationtimeoutsec", false]]),
  "get-cimclass": new Map([["classname", false], ["namespace", false], ["methodname", false], ["propertyname", false],
    ["qualifiername", false], ["operationtimeoutsec", false]]),
};
const CIM_COMMON_PARAMETERS = new Map([["verbose", true], ["debug", true], ["erroraction", false], ["warningaction", false],
  ["informationaction", false], ["outbuffer", false]]);
const CIM_COMMON_ALIASES = new Map([["ea", "erroraction"], ["wa", "warningaction"], ["infa", "informationaction"], ["ob", "outbuffer"], ["vb", "verbose"], ["db", "debug"]]);

// The admitted CIM reads stay on this computer and off the file system. Only the named parameters above bind, each by an
// unambiguous prefix and at most once; one positional operand, the class name, is admitted and every other positional is
// refused (Get-CimClass binds its second to -Namespace). Every operand is a literal; none is a UNC or device spelling,
// the namespace is root/cimv2, and Get-CimInstance reads only an allowlisted class, by name or as the one class a plain WQL
// SELECT names. Get-CimClass reads class definitions only, never instances.
function cimReadRefusal(name: "get-ciminstance" | "get-cimclass", args: PowerShellCommandArguments): string | null {
  const isRemote = (parameter: string): boolean => parameter === "cn" || ["computername", "servername", "cimsession", "resourceuri"].some((remote) => remote.startsWith(parameter));
  const known = new Map([...CIM_READ_PARAMETERS[name], ...CIM_COMMON_PARAMETERS]);
  const bound = new Map<string, PowerShellArgument>();
  let positionals = 0;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === undefined) break;
    if (argument.kind !== "parameter") {
      if (argument.text.startsWith("@")) return "remote CIM access is not allowed";
      positionals += 1;
      if (argument.kind !== "literal" || positionals > 1 || !/^[a-z_][a-z0-9_]*$/iu.test(argument.value)) return "a CIM read takes one literal class name";
      bound.set("classname", argument);
      continue;
    }
    const lowered = argument.name.toLowerCase();
    if (lowered.length === 0) return "a CIM read parameter is not allowed";
    if (isRemote(lowered) && ![...known.keys()].some((candidate) => candidate.startsWith(lowered))) return "remote CIM access is not allowed";
    const alias = CIM_COMMON_ALIASES.get(lowered);
    const matches = alias === undefined ? [...known.keys()].filter((candidate) => candidate.startsWith(lowered)) : [alias];
    const parameter = matches.length === 1 ? matches[0] : matches.includes(lowered) ? lowered : undefined;
    if (parameter === undefined) return isRemote(lowered) ? "remote CIM access is not allowed" : `a CIM read parameter is not allowed: -${argument.name}`;
    if (bound.has(parameter)) return `a CIM read parameter is bound twice: -${argument.name}`;
    const value = known.get(parameter) ? argument.argument : argument.argument ?? args[++index];
    if (!known.get(parameter) && (value === undefined || value.kind === "parameter")) return `a CIM read parameter has no value: -${argument.name}`;
    if (value !== undefined) bound.set(parameter, value);
    else bound.set(parameter, argument);
  }
  for (const [parameter, value] of bound) {
    if (value.kind === "parameter") continue;
    if (value.kind !== "literal") return "CIM read operands must be literal";
    if (/^[\\/]{2}/u.test(value.value)) return "remote CIM access is not allowed";
    if (parameter === "namespace" && !/^[a-z0-9_]+(?:[\\/][a-z0-9_]+)*$/iu.test(value.value)) return "remote CIM access is not allowed";
    if (parameter === "namespace" && !/^root[\\/]cimv2$/iu.test(value.value)) return "a CIM read stays in the root/cimv2 namespace";
    if (parameter === "query" && /\b(?:associators|references)\s+of\b/iu.test(value.value)) return "CIM association queries are not allowed";
    if (parameter === "querydialect" && value.value.toLowerCase() !== "wql") return "a CIM query is plain WQL";
  }
  if (name === "get-cimclass") return null;
  const classValue = bound.get("classname");
  const queryValue = bound.get("query");
  const className = classValue?.kind === "literal" ? classValue.value
    : queryValue?.kind === "literal" ? CIM_READ_QUERY.exec(queryValue.value)?.[1] : undefined;
  if (classValue !== undefined && queryValue !== undefined) return "a CIM read names its class once";
  if (className === undefined || !CIM_READ_CLASSES.has(className.toLowerCase())) return "only disk, memory, processor and system CIM classes may be read";
  return null;
}

function effectPowerShellCommandName(name: string): string {
  const lowered = name.trim().toLowerCase();
  const separator = lowered.indexOf("\\");
  const bare = separator > 0 && POWERSHELL_BUILTIN_MODULES.has(lowered.slice(0, separator)) && !/[\\/]/.test(lowered.slice(separator + 1))
    ? lowered.slice(separator + 1)
    : lowered;
  return POWERSHELL_ALIASES.get(bare) ?? bare;
}

type PowerShellParameter = Extract<PowerShellArgument, { kind: "parameter" }>;

// -f is ambiguous with -Filter on Remove-Item.
function isPowerShellForce(parameter: PowerShellParameter): boolean {
  return isPowerShellParameterPrefix(parameter, "force", 2) && isPowerShellSwitchEnabled(parameter);
}

/** The word pwsh hands a native program for one static command element; a runtime value has none. */
function nativeArgumentWord(argument: PowerShellArgument): string | undefined {
  if (argument.kind === "literal") return argument.value;
  if (argument.kind !== "parameter") return undefined;
  if (argument.argument === undefined) return argument.text;
  return argument.argument.kind === "literal" ? `-${argument.name}:${argument.argument.value}` : undefined;
}

export function findPowerShellAstPathViolation(
  ast: PowerShellAstSummary, cwd: string, sandboxRoot: string, extraAllowedDirectories: readonly string[],
  blockReadsOutsideWorkingDirectories: boolean,
  source?: string,
  onReadPath?: (path: string) => void,
  enclosingReadRoot?: string,
  windowsNativeInvocation?: WindowsNativeInvocation,
  answeredRoots?: ReadonlySet<string>,
): ShellPathPolicyViolation | null {
  return withLocalityDecision(() => findPowerShellAstPathViolationInDecision(ast, cwd, sandboxRoot, extraAllowedDirectories, blockReadsOutsideWorkingDirectories, source, onReadPath, enclosingReadRoot, windowsNativeInvocation, answeredRoots));
}

/**
 * What a variable operand names when the script proves it: "~" (refused as home) for a home or environment root, or
 * the path when the variable is assigned one literal once in the same script. Null when anything about it is unknown.
 */
function knownPowerShellVariableTarget(text: string, source: string | undefined): string | null {
  const operand = /^"([^"`]*)"$/u.exec(text)?.[1] ?? text;
  if (/^\$(?:home|\{home\})(?![\w:])/iu.test(operand) || /^\$\{?env:/iu.test(operand)) return "~";
  const variable = /^\$(?:([a-z_]\w*)|\{([a-z_]\w*)\})(?![\w:])([^$`]*)$/iu.exec(operand);
  const name = variable?.[1] ?? variable?.[2];
  if (name === undefined || source === undefined) return null;
  const assignments = source.match(new RegExp(`\\$(?:${name}|\\{${name}\\})\\s*[-+*/]?=(?!=)`, "giu")) ?? [];
  const literal = new RegExp(`(?:^|[;\\n])\\s*\\$(?:${name}|\\{${name}\\})\\s*=\\s*(?:'([^']*)'|"([^"$\`]*)")\\s*(?=;|\\r?\\n|$)`, "iu").exec(source);
  if (assignments.length !== 1 || !literal || rebindsPowerShellVariable(name, source)) return null;
  return (literal[1] ?? literal[2] ?? "") + (variable?.[3] ?? "");
}

/** Anything besides a plain `$name =` that can set the variable: variable cmdlets, the variable drive, scope names, loops, output-variable parameters. */
function rebindsPowerShellVariable(name: string, source: string): boolean {
  return /(?:^|[^\w-])(?:set-variable|new-variable|sv|nv)(?![\w-])|(?:^|[^\w])variable:/iu.test(source)
    || new RegExp(`(?:^|[^\\w])(?:script|global|local|private|using|workflow):\\{?${name}(?!\\w)`, "iu").test(source)
    || new RegExp(`\\bforeach\\s*\\(\\s*\\$\\{?${name}\\b`, "iu").test(source)
    || new RegExp(`\\$\\{?${name}\\}?\\s*(?:\\+\\+|--)|(?:\\+\\+|--)\\s*\\$\\{?${name}\\b`, "iu").test(source)
    || /(?:^|\s)-(?:ov|pv|ev|wv|iv|outv\w*|pipelinev\w*|errorv\w*|warningv\w*|informationv\w*)(?![\w-])/iu.test(source);
}

export function findPowerShellAstPathViolationInDecision(
  ast: PowerShellAstSummary, cwd: string, sandboxRoot: string, extraAllowedDirectories: readonly string[],
  blockReadsOutsideWorkingDirectories: boolean,
  source?: string,
  onReadPath?: (path: string) => void,
  enclosingReadRoot?: string,
  windowsNativeInvocation?: WindowsNativeInvocation,
  answeredRoots?: ReadonlySet<string>,
): ShellPathPolicyViolation | null {
  return checkPowerShellAstPaths(createShellPathCanonicalizer(), ast, cwd, sandboxRoot, extraAllowedDirectories, blockReadsOutsideWorkingDirectories, source, onReadPath, enclosingReadRoot, windowsNativeInvocation, answeredRoots);
}

export function _findPowerShellAstPathViolationForTest(
  canonicalize: (path: string) => string,
  ...args: Parameters<typeof findPowerShellAstPathViolationInDecision>
): ShellPathPolicyViolation | null {
  return checkPowerShellAstPaths(canonicalize, ...args);
}

function checkPowerShellAstPaths(
  canonicalize: (path: string) => string,
  ast: PowerShellAstSummary, cwd: string, sandboxRoot: string, extraAllowedDirectories: readonly string[],
  blockReadsOutsideWorkingDirectories: boolean,
  source?: string,
  onReadPath?: (path: string) => void,
  enclosingReadRoot?: string,
  windowsNativeInvocation?: WindowsNativeInvocation,
  answeredRoots?: ReadonlySet<string>,
): ShellPathPolicyViolation | null {
  const cwdError = validateShellWorkingDirectory(cwd, sandboxRoot, extraAllowedDirectories, canonicalize);
  if (cwdError) return { kind: cwdError.startsWith("Sensitive") ? "sensitive-path" : "sandbox-boundary", reason: cwdError, path: cwd };
  const refusal = powerShellAstRefusal(ast, blockReadsOutsideWorkingDirectories);
  if (refusal && !refusal.unresolvedOperand) {
    const variableCommand = refusal.reason === DYNAMIC_COMMAND_INVOCATION && ast.commands.some((command) => command.name === null
      && command.arguments[0]?.kind === "dynamic" && command.arguments[0].scriptBlock !== true);
    return { kind: "dynamic-path", reason: `PowerShell command blocked: ${refusal.reason}`, ...(ast.parserFailed ? { parserFailed: true as const } : {}),
      ...(variableCommand ? { fromVariable: true as const } : {}) };
  }
  // Every literal operand is still checked, so a conclusive violation outranks an unresolved one.
  const listings: FolderListings = new Map();
  const WILDCARD_REFUSAL = "PowerShell provider, home or wildcard path requires an explicit ordinary path. A wildcard may stand only in the last part of a written path; otherwise name the files";
  const LOCATION_REFUSAL = "PowerShell location or command-identity changes require a separate invocation";
  let unresolved: ShellPathPolicyViolation | null = refusal
    ? { kind: "dynamic-path", reason: `PowerShell command blocked: ${refusal.reason}`, unresolvedOperand: true } : null;
  // The effect below is "write" for every command not known to read; only a redirection or a cmdlet that writes each path it names is a certain write.
  let writesOperands = true;
  // Removing or moving takes a link itself, never its target.
  let takesLinks = false;
  // Code for an interpreter is text: its `*` is no pattern and its `~` no home folder. Every other answer about it stays.
  const inspectCode = (argument: PowerShellArgument, effect: "read" | "write"): ShellPathPolicyViolation | null => {
    if (argument.kind !== "literal" || codeNamesKeptFile(argument.value, cwd, sandboxRoot)) return inspect(argument, effect, false, true, false);
    // No Windows file name holds `*` or `?`; the check answers for the code as if an operator without that meaning stood there.
    return inspect({ ...argument, value: argument.value.replace(/^~|[*?]/g, "+") }, effect, true, true, false);
  };
  const inspect = (argument: PowerShellArgument, effect: "read" | "write", literalPath = false, networkUrls = false, providerPath = true): ShellPathPolicyViolation | null => {
    if (argument.kind === "parameter") return argument.argument ? inspect(argument.argument, effect, literalPath, networkUrls, providerPath) : null;
    // Each constant element of an array literal is checked as its own literal operand; any other element stays unresolved.
    if (argument.kind === "dynamic" && argument.elements !== undefined) {
      for (const element of argument.elements) {
        const violation = inspect({ kind: "literal", text: element, value: element }, effect, literalPath, networkUrls, providerPath); if (violation) return violation;
      }
      if (argument.partial) unresolved ??= { kind: "dynamic-path", reason: "PowerShell path argument is unresolved", candidate: argument.text, unresolvedOperand: true };
      return null;
    }
    if (argument.kind !== "literal") {
      // An operand whose target is proven is refused as its literal form; only a truly unknown target takes the floor.
      const target = knownPowerShellVariableTarget(argument.text, source);
      if (target !== null) {
        const violation = inspect({ kind: "literal", text: argument.text, value: target }, effect, literalPath, networkUrls, providerPath);
        if (violation) return violation;
      }
      unresolved ??= { kind: "dynamic-path", reason: "PowerShell path argument is unresolved", candidate: argument.text, unresolvedOperand: true };
      return null;
    }
    const path = argument.value;
    if (isWindowsProgramText(path)) return findProgramTextViolation(path, cwd, argument.text, sandboxRoot, extraAllowedDirectories, effect, blockReadsOutsideWorkingDirectories, canonicalize, enclosingReadRoot, answeredRoots);
    // A wildcard in a written folder is a file of that folder, and each protected name it finds there. A native program reads it in its own way.
    const pattern = (effect === "read" || providerPath) && !literalPath && !/^(?:~|[a-z][a-z0-9_-]*:(?![\\/]))/i.test(path) ? wildcardFilePattern(path) : undefined;
    if (pattern && !(networkUrls && isNetworkUrlOperand(path))) {
      for (const file of [pattern.folder + pattern.name, ...protectedFilesFound(pattern, cwd, listings, effect === "write" && !takesLinks)]) {
        const violation = inspect({ kind: "literal", text: argument.text, value: file }, effect, true, false, providerPath);
        if (violation) return violation;
      }
      return null;
    }
    // A network URL names a destination the egress proxy and its card govern. `file:`, UNC and empty-authority forms stay paths.
    if (networkUrls && isNetworkUrlOperand(path)) return null;
    if (path.startsWith("~") || (!literalPath && /[*?\[\]]/.test(path)) || /^[a-z][a-z0-9_-]*:(?![\\/])/i.test(path)) {
      return { kind: "dynamic-path", reason: WILDCARD_REFUSAL, candidate: argument.text };
    }
    // pwsh on a POSIX host reads `\` as a provider path separator; a mixed spelling is checked under both of its readings.
    // A native command receives its argument as spelled (see bindsPowerShellProviderPaths).
    for (const reading of providerPath ? powerShellProviderPathReadings(path) : [path]) {
      let absolute: string;
      try { absolute = resolveShellFilesystemPath(reading, cwd); }
      catch (error) {
        if (!(error instanceof Error) || !("code" in error)) throw error;
        return { kind: "invalid-path", reason: "PowerShell path cannot be resolved", candidate: argument.text };
      }
      if (effect === "read") onReadPath?.(absolute);
      const violation = findResolvedShellPathViolation(absolute, argument.text, sandboxRoot, extraAllowedDirectories, effect, blockReadsOutsideWorkingDirectories, canonicalize, undefined, enclosingReadRoot, answeredRoots);
      if (violation) return writesOperands && effect === "write" && violation.kind === "sandbox-boundary" ? { ...violation, outsideWrite: true } : violation;
    }
    return null;
  };
  // A word that is a name for a Windows program is judged by its parts, every other one as a path.
  const inspectOperand = (program: string, argument: PowerShellArgument, effect: "read" | "write", inCmdText = false): ShellPathPolicyViolation | null => {
    const grammar = operandGrammar(program, inCmdText);
    const parts = grammar === "windows-program" && argument.kind === "literal" && !isNetworkUrlOperand(argument.value) ? nativeNameParts(program, argument.value, cwd) : undefined;
    for (const part of parts ?? []) {
      let violation = findProgramTextViolation(part, cwd, argument.text, sandboxRoot, extraAllowedDirectories, effect, blockReadsOutsideWorkingDirectories, canonicalize, enclosingReadRoot, answeredRoots);
      if (violation) return violation;
      try {
        violation = findResolvedShellPathViolation(resolveShellFilesystemPath(part, cwd), argument.text, sandboxRoot, extraAllowedDirectories, effect, blockReadsOutsideWorkingDirectories, canonicalize,
          part.replaceAll("\\", "/"), enclosingReadRoot, answeredRoots);
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error)) throw error;
        return { kind: "invalid-path", reason: "PowerShell path cannot be resolved", candidate: argument.text };
      }
      // A part without folders that is no valid file name is text, such as the end of a sentence.
      if (violation && (violation.kind !== "invalid-path" || /[\\/]/u.test(part))) return violation;
    }
    return parts === undefined ? inspect(argument, effect, false, inCmdText || !FILESYSTEM_COMMANDS.has(program), grammar === "provider") : null;
  };
  const inspectCmdText = (given: readonly (string | undefined)[], candidate: string): ShellPathPolicyViolation | null => {
    const known = given.filter((word) => word !== undefined);
    const commands = known.length < given.length ? undefined : cmdTextCommands(known);
    if (commands === undefined) return { kind: "dynamic-path", reason: "PowerShell path argument is unresolved", candidate };
    const text = known.join(" ");
    let others = ` ${text} `;
    for (const words of commands) {
      if (words.some((word) => /^(?:cd|chdir|pushd|popd)$/iu.test(word))) return { kind: "dynamic-path", reason: LOCATION_REFUSAL, candidate };
      const [program, ...rest] = words;
      // These run another command behind words of their own, and a name that keeps a slash may end at it.
      if (/^(?:call|for|if)$|\//iu.test(program ?? "")) return { kind: "dynamic-path", reason: "PowerShell path argument is unresolved", candidate };
      // What a PowerShell line may not start, its cmd text may not start either.
      const refused = program === undefined ? null : validatePowerShellAstStructure({ errors: [], unsupported: [], redirections: [], commands: [{ name: program, text: program,
        ...(text.includes("|") ? { piped: true as const } : {}), arguments: rest.map((word) => word.startsWith("-") ? { kind: "parameter", text: word, name: word.slice(1) } : { kind: "literal", text: word, value: word }) }] })
        ?? (isDefinitePowerShellRecursion(program.toLowerCase(), rest.map((value) => ({ kind: "literal", value }))) ? POWERSHELL_RECURSIVE_TRAVERSAL_REASON : null);
      if (refused !== null) return { kind: "dynamic-path", reason: `PowerShell command blocked: ${refused}`, candidate };
      for (const [index, word] of words.entries()) {
        if (/^nul$/iu.test(word) || isWindowsProgramSwitch(words, index, true)) {
          others = others.replace(/^nul$/iu.test(word) ? /[012]?>{1,2}\s*nul(?=[\s&|)])/iu : ` ${word} `, " ");
          continue;
        }
        const violation = inspectOperand(program ?? "", { kind: "literal", text: word, value: word }, "write", true); if (violation) return violation;
      }
    }
    // Code inside the text is read as in any other program text, without the words judged above.
    return isWindowsProgramText(others) ? inspect({ kind: "literal", text: candidate, value: others.trim() }, "write", false, true, false) : null;
  };
  const native = windowsNativeInvocationFor(windowsNativeInvocation, source, cwd, "powershell");
  const nullRedirects = ast.redirections.length > 0 && source !== undefined && mayDiscardToPowerShellNull(source);
  for (const redirect of ast.redirections) {
    if (nullRedirects && redirect.kind === "dynamic" && redirect.text.toLowerCase() === "$null") continue;
    if (redirect.kind === "literal" && wildcardFilePattern(redirect.value)) return { kind: "dynamic-path", reason: WILDCARD_REFUSAL, candidate: redirect.text };
    const violation = inspect(redirect, "write"); if (violation) return violation;
  }
  for (const command of ast.commands) {
    const name = effectPowerShellCommandName(command.name!);
    takesLinks = name === "remove-item" || name === "move-item";
    writesOperands = FILESYSTEM_COMMANDS.has(name) && name !== "copy-item" && name !== "copy-itemproperty";
    const runtimeReads = powerShellHostScriptReadPaths(ast, source);
    if (isPowerShellWindowsWorkbook(command) && runtimeReads.length === 0) {
      return { kind: "dynamic-path", reason: WINDOWS_WORKBOOK_LITERAL_REQUIRED };
    }
    if (runtimeReads.length > 0) {
      const violation = inspect(command.arguments[0]!, "read", true);
      if (violation) return violation;
    }
    if (["set-location", "cd", "chdir", "sl", "push-location", "pushd", "pop-location", "popd", "set-alias", "new-alias", "import-module", "remove-module"].includes(name)) {
      return { kind: "dynamic-path", reason: LOCATION_REFUSAL, candidate: command.arguments[0]?.text };
    }
    if (["write-output", "echo", "write-host", "write-error", "write-warning", "write-verbose", "write-debug", "write-information", "start-sleep", "select-object", "measure-object", "format-list", "format-table", "out-string"].includes(name)) continue;
    // Property names, filters and script blocks only; each block's own commands and members are checked where they appear.
    if (["group-object", "sort-object", "where-object", "get-ciminstance", "get-cimclass", ...POWERSHELL_VARIABLE_COMMANDS].includes(name)) continue;
    if (name === "foreach-object") {
      const invocation = foreachObjectMemberInvocation(command.arguments);
      if (invocation) return { kind: "dynamic-path", reason: "PowerShell ForEach-Object member invocation is unresolved", candidate: invocation.text };
      continue;
    }
    if (name === "import-csv") {
      const violation = importCsvPathViolation(command.arguments, inspect); if (violation) return violation;
      continue;
    }
    const effect = ["get-content", "get-childitem", "get-item", "get-itemproperty", "test-path"].includes(name) ? "read" : "write";
    const itemName = name === "new-item" ? newItemNameOperand(command.arguments) : undefined;
    // Pipeline input binds New-Item's -Path, -Name and -ItemType by property name wherever the command leaves them unset.
    const piped = name === "new-item" && command.piped === true;
    if (piped && (itemName === undefined || powerShellOperand(command.arguments.filter((_, index) => !itemName?.indices.includes(index)), isPowerShellTargetParameter) === undefined)) {
      return { kind: "dynamic-path", reason: "PowerShell pipeline path is unresolved", candidate: command.text, ...(command.pipedVariable ? { fromVariable: true as const } : {}) };
    }
    const linkTarget = name === "new-item" && (newItemMayLink(command.arguments) || (piped && newItemTypeParameter(command.arguments) < 0));
    if (linkTarget && !hasNamedNewItemValue(command.arguments)) {
      return { kind: "dynamic-path", reason: "PowerShell New-Item link target is unresolved", candidate: command.text };
    }
    // The native archive grammar owns the archive programs' output options; pwsh passes each element as one argument.
    const nativeWords = [command.name ?? "", ...command.arguments.slice(1).map(nativeArgumentWord)];
    const archive = nativeArchiveWriteTargets(nativeWords);
    if (archive?.unresolved) return { kind: "dynamic-path", reason: `PowerShell ${archive.unresolved}`, candidate: command.text };
    for (const target of archive?.targets ?? []) {
      const violation = inspect({ kind: "literal", text: target, value: target }, "write"); if (violation) return violation;
    }
    const nativeRoles = native !== undefined && ast.commands.length === 1 && ast.redirections.length === 0
      && command.arguments.length === native.argv.length && command.arguments.every((argument, index) =>
        argument.text === native.argv[index] && nativeArgumentWord(argument) === native.argv[index])
      ? native : undefined;
    if (nativeRoles !== undefined) {
      const violation = inspect({ kind: "literal", text: nativeRoles.image.path, value: nativeRoles.image.path }, "read", true);
      if (violation) return violation;
      if (nativeRoles.directoryListing) {
        const cwdViolation = inspect({ kind: "literal", text: cwd, value: cwd }, "read", true);
        if (cwdViolation) return cwdViolation;
      }
    }
    const codePlaces = codeArgumentPlaces(nativeWords.map(word => word ?? ""));
    const cmdRun = process.platform === "win32" && /^cmd(?:\.(?:exe|com))?$/iu.test(nativeWords[0] ?? "") ? cmdRunText(nativeWords.slice(1)) : undefined;
    // `cmd /c` takes everything behind it as text. Its paths are judged word by word, and the text of a runtime value is unknown.
    if (cmdRun?.plain) {
      const violation = inspectCmdText(cmdRun.words, command.text); if (violation) return violation;
    }
    let positional = 0;
    for (let index = 1; index < command.arguments.length; index += 1) {
      if (nativeRoles?.nonPathIndices.includes(index)) continue;
      if (process.platform === "win32" && isWindowsProgramSwitch(nativeWords, index)) continue;
      if (cmdRun?.plain && index > cmdRun.at) continue;
      if (itemName?.indices.includes(index)) continue;
      if (process.platform === "win32" && (isGitSshRepository(nativeWords, index) || isNonPathColonOperand(nativeWords, index))) continue;
      const argument = command.arguments[index]!;
      // PowerShell itself expands a bare `~`, and `*` on a POSIX host.
      if (codePlaces.includes(index) && (/["']/.test(argument.text) || process.platform === "win32" && !argument.text.startsWith("~"))) {
        const violation = inspectCode(argument, effect); if (violation) return violation;
        continue;
      }
      if (argument.kind === "parameter" && argument.name.toLowerCase() === "literalpath" && FILESYSTEM_COMMANDS.has(name)) {
        const target = argument.argument ?? command.arguments[++index];
        if (!target || target.kind === "parameter") return { kind: "dynamic-path", reason: "PowerShell literal path argument is missing", candidate: argument.text };
        const violation = inspect(target, effect, true); if (violation) return violation;
        continue;
      }
      // A link's -Value is the path it points to, checked like any other write target.
      if (argument.kind === "parameter" && ["value", "encoding", "itemtype", "type", "filter", "include", "exclude"].includes(argument.name.toLowerCase()) && FILESYSTEM_COMMANDS.has(name)
          && !(linkTarget && argument.name.toLowerCase() === "value")) {
        if (!argument.argument) index += 1;
        continue;
      }
      if (argument.kind !== "parameter") {
        positional += 1;
        if (["set-content", "add-content", "set-item", "set-itemproperty"].includes(name) && positional > 1) continue;
      }
      const violation = inspectOperand(name, argument, index === 1 && runtimeReads.length > 0 ? "read" : effect); if (violation) return violation;
    }
    if (itemName !== undefined) {
      if (itemName.value === undefined) return { kind: "dynamic-path", reason: "PowerShell New-Item name argument is missing", candidate: command.text };
      const violation = inspectNewItemTarget(itemName.value, itemName.indices, command.arguments, inspect); if (violation) return violation;
      continue;
    }
    // A write cmdlet with no path operand takes its target from the pipeline.
    if (effect === "write" && FILESYSTEM_COMMANDS.has(name) && !hasPowerShellTargetOperand(command.arguments)) {
      return { kind: "dynamic-path", reason: "PowerShell pipeline path is unresolved", candidate: command.text, ...(command.pipedVariable ? { fromVariable: true as const } : {}) };
    }
  }
  return unresolved;
}

// The Windows runtime is a GUI-subsystem image: `&` returns before it exits unless its output is piped,
// and the sandbox then tears it down. Node's main-script realpath lstat()s the drive root, which MXC
// denies; the verified script is never a link, so preserving the main path is equivalent.
// The console decodes child output with the OEM code page unless told it is UTF-8.
export function awaitedHostScriptCommand(source: string, invocation: PowerShellAstSummary["commands"][number] | undefined): string | null {
  const runtime = invocation?.arguments[0];
  if (!runtime) return null;
  const { start, end, text } = runtime;
  if (start === undefined || end === undefined || source.slice(start, end) !== text) return null;
  // A runtime that never starts leaves $LASTEXITCODE unset; that must not read as success.
  return `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);${source.slice(0, end)} --preserve-symlinks-main` +
    `${source.slice(end).trimEnd()} | Microsoft.PowerShell.Core\\Out-Default; if ($null -eq $LASTEXITCODE) { exit 1 }; exit $LASTEXITCODE`;
}

function isPowerShellWindowsWorkbook(command: PowerShellAstSummary["commands"][number]): boolean {
  const runtime = command.arguments[0];
  const script = command.arguments[1];
  return runtime?.kind === "literal" && runtime.value === hostExecutable()
    && script?.kind === "literal" && isWindowsWorkbookScript(script.value);
}

// ForEach-Object runs its script blocks; any other value names a member it invokes on each input.
function foreachObjectMemberInvocation(args: readonly PowerShellArgument[]): PowerShellArgument | undefined {
  const blocks = ["begin", "process", "end", "remainingscripts"];
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === undefined) break;
    if (argument.kind !== "parameter") {
      if (argument.kind !== "dynamic" || argument.scriptBlock !== true) return argument;
      continue;
    }
    const name = argument.name.toLowerCase();
    if (name.length === 0 || blocks.filter((block) => block.startsWith(name)).length !== 1) return argument;
    const value = argument.argument ?? args[++index];
    if (value?.kind !== "dynamic" || value.scriptBlock !== true) return value ?? argument;
  }
  return undefined;
}

// Import-Csv reads its Path (position 0) or LiteralPath; Delimiter (position 1), Header, Encoding and UseCulture are not paths.
function importCsvPathViolation(
  args: readonly PowerShellArgument[],
  inspect: (argument: PowerShellArgument, effect: "read" | "write", literalPath?: boolean) => ShellPathPolicyViolation | null,
): ShellPathPolicyViolation | null {
  const unique = (name: string, candidates: readonly string[]) => candidates.filter((candidate) => candidate.startsWith(name));
  const parameters = ["path", "literalpath", "delimiter", "header", "encoding", "useculture"];
  const unresolved = (argument: PowerShellArgument): ShellPathPolicyViolation => ({ kind: "dynamic-path", reason: "PowerShell path argument is unresolved", candidate: argument.text });
  let positional = 0;
  let paths = 0;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === undefined) break;
    if (argument.kind !== "parameter") {
      positional += 1;
      if (positional === 1) {
        paths += 1;
        const violation = inspect(argument, "read"); if (violation) return violation;
      } else if (positional > 2) return unresolved(argument);
      continue;
    }
    const [match, ...others] = unique(argument.name.toLowerCase(), parameters);
    if (match === undefined || others.length > 0 && argument.name.toLowerCase() !== match) return unresolved(argument);
    if (match === "useculture") continue;
    const value = argument.argument ?? args[++index];
    if (!value || value.kind === "parameter") return { kind: "dynamic-path", reason: "PowerShell path argument is missing", candidate: argument.text };
    if (match === "path" || match === "literalpath") {
      paths += 1;
      const violation = inspect(value, "read", match === "literalpath"); if (violation) return violation;
    }
  }
  return paths === 0 ? { kind: "dynamic-path", reason: "PowerShell path argument is missing", candidate: args[0]?.text } : null;
}

export function powerShellHostScriptReadPaths(ast: PowerShellAstSummary, source?: string): readonly string[] {
  if (ast.commands.length !== 1 || source === undefined) return [];
  const command = ast.commands[0]!;
  const text = source.trim();
  if (!text.endsWith(command.text)) return [];
  const prefix = text.slice(0, text.length - command.text.length).trim();
  if (!/^\$env:ELECTRON_RUN_AS_NODE\s*=\s*(['"])1\1\s*;$/.test(prefix)) return [];
  const argv = command.arguments.map((argument) => argument.kind === "literal" ? argument.value : undefined);
  const workbook = ast.redirections.length === 0 ? argv[2] : undefined;
  return hostScriptInvocationReadPaths(argv, { ELECTRON_RUN_AS_NODE: "1" }, workbook);
}

export async function findPowerShellCommandPathViolation(
  input: string | readonly string[], cwd: string, sandboxRoot: string, extraAllowedDirectories: readonly string[],
  blockReadsOutsideWorkingDirectories: boolean, enclosingReadRoot?: string, answeredRoots?: ReadonlySet<string>,
): Promise<ShellPathPolicyViolation | null> {
  const commands = typeof input === "string" ? [input] : input;
  if (process.platform !== "win32") {
    for (const command of commands) {
      const violation = findPowerShellAstPathViolation(await parsePowerShellAst(command), cwd, sandboxRoot, extraAllowedDirectories, blockReadsOutsideWorkingDirectories, command, undefined, enclosingReadRoot, undefined, answeredRoots);
      if (violation) return violation;
    }
    return null;
  }
  const parsed: { command: string; ast: PowerShellAstSummary }[] = [];
  for (const command of commands) parsed.push({ command, ast: await parsePowerShellAst(command) });
  return withLocalityDecision(() => {
    for (const { command, ast } of parsed) {
      const violation = findPowerShellAstPathViolationInDecision(ast, cwd, sandboxRoot, extraAllowedDirectories, blockReadsOutsideWorkingDirectories, command,
        undefined, undefined, undefined, answeredRoots);
      if (violation) return violation;
    }
    return null;
  });
}

function savedSessionReadNotices(root: string | undefined, readPaths: readonly string[]): readonly string[] {
  return root !== undefined && readPaths.some((path) => isWindowsPathAtOrUnder(path, root))
    ? [t("sandboxPolicy.savedSessionReadWithheld")]
    : [];
}

/** Parser and execution select the same verified absolute installation image. */
export function resolvePowerShellExecutable(): string {
  const installation = resolveTrustedPowerShellExecutable();
  if (installation === null) throw new Error("Trusted PowerShell installation is unavailable");
  return installation.executable;
}

type MxcPowerShellParserStage = MxcParserPreparationStage | "write-roots-ready" | "installation-ready" | "home-ready" | "cwd-hold-ready"
  | "powershell-ready" | "read-policy-ready" | "sensitive-write-floor-ready" | "write-policy-ready" | "launch";
type MxcPowerShellStage = MxcShellPreparationStage | `parser-${MxcPowerShellParserStage}`
  | "parser-exit" | "ast-checks-done" | "permit-checked" | "cwd-hold-ready" | "write-policy-ready" | "launch";
type MxcPowerShellTiming = (stage: MxcPowerShellStage) => void;

let mxcTimingId = 0;

function startMxcPowerShellTiming(): MxcPowerShellTiming | undefined {
  if (process.platform !== "win32" || !logger.isLevelEnabled("debug")) return undefined;
  const id = ++mxcTimingId;
  const started = performance.now();
  return (stage) => {
    logger.debug({ id, stage, elapsedMs: Math.round(performance.now() - started) }, "Windows PowerShell launch timing");
  };
}

/** The answer of a parser launched for `command`, whose text waits in its HOME before its container starts. */
function parserResponseTo(command: string): PowerShellParserResponse {
  return { ...createPowerShellParserResponse(), inHome: !mayParseFromWorkingDirectory(command), homeReady: (home) => writePowerShellParserText(home, command) };
}

async function parsePowerShellAstInMxc(command: string, cwd: string, identity: ShellWorkingDirectoryIdentity, ctx: ToolExecutionContext, timeoutSeconds: number, plan: HostShellExecutionPlan, markTiming?: MxcPowerShellTiming): Promise<PowerShellAstSummary | { failure: ToolExecutionResult }> {
  const sessionId = boundarySessionOf(ctx);
  const response = parserResponseTo(command);
  // Derived for every text, because it also refuses what may not run; a parser in its HOME is given none of them.
  const writePaths = withLocalityDecision(() => deriveSandboxWritePaths({
    ...(ctx.ownerPluginSandboxRoot !== undefined ? { ownerPluginSandboxRoot: ctx.ownerPluginSandboxRoot } : {}),
    allowedDirectories: containerShellAllowedDirectories(identity.realpath, ctx.extraAllowedDirectories),
  }, sessionId));
  markTiming?.("parser-write-roots-ready");
  const result = await spawnPowerShellInMxc(containedPowerShellAstParser(), cwd, identity, response.inHome === true ? [] : writePaths, timeoutSeconds, plan, ctx.abortSignal, undefined, undefined,
    typeof ctx.metadata.toolUseId === "string" ? ctx.metadata.toolUseId : undefined, response, [], undefined, sessionId,
    undefined, [], markTiming);
  if (result.isError) return { failure: result };
  const text = response.read();
  let summary: unknown;
  // What the container wrote is never echoed into the result.
  try { summary = JSON.parse(text); } catch { throw new Error("PowerShell parser response is not valid JSON"); }
  return normalizePowerShellAstSummary(summary);
}

/** A parse made before the card, kept for the execution that follows it only while text, cwd and plan stay the same. */
export interface PreCardPowerShellParse {
  readonly command: string;
  readonly cwd: string;
  readonly plan: HostShellExecutionPlan;
  readonly ast: PowerShellAstSummary;
}

/** A contained parse that outlasted the wait before the card. It goes on, and the tool takes its answer instead of starting a second one. */
export interface RunningPowerShellParse {
  readonly command: string;
  readonly cwd: string;
  readonly plan: HostShellExecutionPlan;
  readonly capability: SandboxCapability;
  readonly sessionId: string | undefined;
  /** Undefined when the parse ended without an answer. Never rejects. */
  readonly answer: Promise<PowerShellAstSummary | undefined>;
  stop(): void;
}

interface PinnedContainerParse {
  readonly parse: PreCardPowerShellParse;
  readonly capability: NonNullable<ReturnType<typeof detectMxcShellCapability>>;
  readonly sessionId: string | undefined;
}

const pinnedContainerParses = new WeakMap<PreCardPowerShellParse, PinnedContainerParse>();
const protectedReadPayloads = new WeakMap<PreCardPowerShellParse, PreparedPowerShellVariableRead>();

const POWERSHELL_PATH_READS = new Set(["get-content", "get-childitem", "get-item", "get-itemproperty", "test-path"]);

function powerShellMxcLinkedReadScope(roots: readonly string[], verifyMarkers: boolean) {
  const layouts: NonNullable<MxcProtectedReadScan["gitLayouts"]>[number][] = [];
  const reads = linkedWorktreeGitReads(roots, verifyMarkers ? (worktree, gitdir, common) => {
    layouts.push({ marker: win32Path.join(worktree, ".git"), gitdir, common });
  } : undefined);
  return { layouts, reads };
}

function quotePowerShellPath(path: string): string {
  return `'${path.replace(/['\u2018\u2019\u201a\u201b]/gu, char => char + char)}'`;
}

export function proveContainedVariableReads(parse: PreCardPowerShellParse, project: string, enclosingReadRoot?: string) {
  const { ast, command, cwd } = parse;
  const assignments = ast.literalAssignments;
  const end = assignments?.at(-1)?.end;
  if (!assignments || end === undefined || ast.redirections.length !== 0 || validatePowerShellAstStructure(ast)) return;
  const bindings = new Map(assignments.map(({ name, value }) => [name.toLowerCase(), value]));
  if (bindings.size !== assignments.length) return;
  const usedBindings = new Set<string>();
  const resolvedCommands: PowerShellAstSummary["commands"] = [];
  const analysisCommands: string[] = [];
  const guards = new Map<string, string>();
  const targets: Array<{ value: string; label: string }> = [];
  for (const statement of ast.commands) {
    const name = statement.name?.toLowerCase();
    const [head, first, second, ...rest] = statement.arguments;
    if (!name || !POWERSHELL_PATH_READS.has(name) || statement.piped || !head || head.text.toLowerCase() !== name || rest.length) return;
    const parameter = first?.kind === "parameter" ? first : undefined;
    const parameterName = parameter?.name.toLowerCase();
    const operand = parameter ? second : first;
    if (!operand || operand.kind === "parameter" || (parameter ? parameter.argument || (parameterName !== "path" && parameterName !== "literalpath") : second)) return;
    let value: string;
    if (operand.kind === "literal") value = operand.value;
    else {
      const variable = /^\$(?:([a-zA-Z_]\w*)|\{([a-zA-Z_]\w*)\})$/u.exec(operand.text);
      const binding = (variable?.[1] ?? variable?.[2])?.toLowerCase();
      if (binding === undefined) return;
      const match = bindings.get(binding);
      if (match === undefined) return;
      value = match;
      usedBindings.add(binding);
      guards.set(operand.text, value);
    }
    targets.push({ value, label: operand.text });
    resolvedCommands.push({ ...statement, arguments: [head, ...(parameter ? [parameter] : []), { ...operand, kind: "literal", value }] });
    analysisCommands.push(`${name}${parameter ? ` -${parameterName}` : ""} ${quotePowerShellPath(value)}`);
  }
  if (usedBindings.size !== bindings.size) return;
  const resolvedAst = { ...ast, commands: resolvedCommands };
  const enclosingReads = new Set<string>();
  let aliased = false;
  const pathJudgment = withLocalityDecision(() => {
    const violation = findPowerShellAstPathViolationInDecision(resolvedAst, cwd, project, [], true, command, undefined, enclosingReadRoot);
    if (violation) return { violation };
    const configured = userReadDenyCovering(getUserReadDenies());
    const sensitive = createSensitivePathMatcher("read", undefined, canonicalizePathForMatch, { inspectKeyMaterial: false, keyMaterialByName: true });
    for (const { value, label } of targets) {
      const absolute = resolveShellFilesystemPath(value, cwd);
      const canonical = canonicalizePathForMatch(absolute);
      const within = (root: string) => isWindowsPathAtOrUnder(absolute, root) && isWindowsPathAtOrUnder(canonical, root);
      if (!within(project)) {
        if (enclosingReadRoot === undefined || !within(enclosingReadRoot)) {
          return { violation: { kind: "sandbox-boundary", reason: "PowerShell path is outside the project", candidate: label } satisfies ShellPathPolicyViolation };
        }
        // The command opens its own spelling, and only the target is granted: a link or short name on the way refuses before any scan.
        aliased ||= windowsPathKey(win32Path.resolve(canonicalizePathForMatch(cwd), value)) !== windowsPathKey(canonical);
        enclosingReads.add(canonical);
      }
      const protectedName = [absolute, canonical].some(path => {
        const spelling = `/${path.replaceAll("\\", "/").toLowerCase()}/`;
        return sensitive(path) || configured(path) || protectedControlEntryFor(path)
          || [".git", ...SANDBOX_LOADER_ENTRIES, ...SANDBOX_NAMED_ENTRIES].some(entry => spelling.includes(`/${entry}/`));
      });
      if (protectedName) return { violation: { kind: "sensitive-path", reason: `Sensitive path: PowerShell operand ${label}`, candidate: label } satisfies ShellPathPolicyViolation };
    }
  });
  if (pathJudgment) return { violation: pathJudgment.violation };
  if (aliased) return;
  // Pin the expected variable values before the child issues any read.
  const guard = [...guards].map(([name, value]) => `(${name} -isnot [string] -or ${name} -cne ${quotePowerShellPath(value)})`).join(" -or ");
  const guardedCommand = `${command.slice(0, end)}; if (${guard}) { throw 'PowerShell path value changed' }${command.slice(end)}`;
  return { resolvedAst, guardedCommand, enclosingReads: [...enclosingReads], analysisCommand: analysisCommands.join("; ") };
}

interface PreparedPowerShellVariableRead extends PinnedContainerParse {
  readonly guardedCommand: string;
  readonly resolvedAst: PowerShellAstSummary;
  readonly analysisCommand: string;
  readonly cwdIdentity: ShellWorkingDirectoryIdentity;
  readonly scan: MxcProtectedReadScan;
  readonly filesystem: ReturnType<typeof powerShellMxcFilesystem>["filesystem"];
  readonly boundary: ReturnType<typeof createAveHomeBoundarySnapshot>;
  readonly policy: ReturnType<typeof observeMxcShellFilesystem>;
  readonly enclosingRepository?: EnclosingRepositoryGrant;
  readonly refusal: string;
  claimHome(): ReturnType<typeof createSandboxProcessHome>;
  dispose(): void;
}

export async function prepareContainedPowerShellVariableRead(parse: PreCardPowerShellParse, project: string,
  extraAllowedDirectories: readonly string[], timeoutSeconds: number | undefined, refusal: string, signal?: AbortSignal,
): Promise<Pick<PreparedPowerShellVariableRead, "analysisCommand" | "dispose"> | { violation: ShellPathPolicyViolation } | undefined> {
  const deadline = performance.now() + resolveShellTimeoutMs(timeoutSeconds ?? SHELL_DEFAULT_TIMEOUT_SECONDS);
  let home: ReturnType<typeof createSandboxProcessHome> | undefined;
  try {
    const pinned = pinnedContainerParses.get(parse);
    if (pinned === undefined || pinned.capability !== detectMxcShellCapability()) return;
    const cwdIdentity = await withWindowsShellDirectory(parse.cwd, () => captureShellWorkingDirectoryIdentity(parse.cwd), signal);
    if (cwdIdentity === undefined) return;
    const cwd = cwdIdentity.realpath;
    const physicalProject = withWindowsRuntimePathFacts(() => admitMxcGitDiscoveryProject(project, cwd));
    let proof = proveContainedVariableReads(parse, project);
    // Only a read outside the project pays for the enclosing repository and its scan.
    const enclosingRepository = proof?.violation?.kind === "sandbox-boundary" && !unattendedShellProfileOf(pinned.sessionId)
      ? await discoverEnclosingRepository(physicalProject, cwd, signal) : undefined;
    if (enclosingRepository !== undefined) proof = proveContainedVariableReads(parse, project, enclosingRepository.root);
    if (!proof || proof.violation) return proof?.violation ? { violation: proof.violation } : undefined;
    const assertWorkingDirectory = () => {
      if (!matchesShellWorkingDirectoryIdentity(parse.cwd, cwdIdentity)) throw new HostShellDirectoryHoldError();
    };
    const roots = containerShellAllowedDirectories(cwd, extraAllowedDirectories);
    const writePaths = deriveSandboxWritePaths({ allowedDirectories: roots }, pinned.sessionId);
    const linked = powerShellMxcLinkedReadScope(roots, true);
    const scan = { deadline, signal, gitLayouts: linked.layouts };
    const sandboxHome = createSandboxProcessHome();
    home = sandboxHome;
    const boundary = createAveHomeBoundarySnapshot(pinned.sessionId);
    const readPolicy = withWindowsRuntimePathFacts(() =>
      getBuiltinShellReadPolicy([cwd, ...writePaths, sandboxHome.path, ...linked.reads], undefined, sandboxHome.path, boundary, "mxc"));
    const sensitiveDenyWrite = await runWithSandboxWritePreflight(signal, () => withWindowsRuntimePathFacts(() => withLocalityDecision(getDefaultSensitiveWriteDenyPaths)));
    const { filesystem, vacantWriteDenies } = withWindowsRuntimePathFacts(() =>
      powerShellMxcFilesystem([...writePaths, sandboxHome.path], readPolicy, sensitiveDenyWrite, project));
    const policy = withWindowsRuntimePathFacts(() => boundary.run(() => observeMxcShellFilesystem({ cwd, filesystem, sandboxHome: sandboxHome.path,
      ...(physicalProject === undefined ? {} : { gitDiscovery: { project: physicalProject, vacantWriteDenies } }),
      ...(enclosingRepository === undefined ? {} : { enclosingRepository, enclosingReads: proof.enclosingReads }),
      protectedReadScan: scan, assertWorkingDirectory })));
    const prepared: PreparedPowerShellVariableRead = {
      ...pinned, ...proof, cwdIdentity, filesystem, scan, boundary, policy, refusal,
      ...(enclosingRepository === undefined ? {} : { enclosingRepository }),
      claimHome() {
        if (home === undefined) throw new Error("Contained read policy home is unavailable");
        const claimed = home;
        home = undefined;
        return claimed;
      },
      dispose() { home?.cleanup(); home = undefined; },
    };
    pinnedContainerParses.delete(parse);
    protectedReadPayloads.set(parse, prepared);
    return prepared;
  } catch (error) {
    home?.cleanup();
    signal?.throwIfAborted();
    shellTaskLog.error({ err: shellFailureText([error]) }, "Contained read admission could not be proved");
    return undefined;
  }
}

// This textual check selects the wait budget. Only the pinned AST can prove a read.
function isContainedVariableReadCandidate(command: string): boolean {
  const assignment = /[ \t;\r\n]*\$([a-z_]\w*)[ \t]*=[ \t]*'(?:[^'\r\n]|'')*'[ \t]*(?:;|\r?\n)/iuy;
  const read = /[ \t;\r\n]*([a-z]+-[a-z]+)[ \t]+(?:-(?:literal)?path[ \t]+)?\$(?:([a-z_]\w*)|\{([a-z_]\w*)\})(?:[ \t]*(?:;|\r?\n)[ \t;\r\n]*|[ \t]*$)/iuy;
  const bindings = new Set<string>();
  let offset = 0;
  for (let match = assignment.exec(command); match; match = assignment.exec(command)) {
    const [, name = ""] = match;
    bindings.add(name.toLowerCase());
    offset = assignment.lastIndex;
  }
  if (bindings.size === 0 || offset === command.length) return false;
  const unused = new Set(bindings);
  read.lastIndex = offset;
  for (let match = read.exec(command); match; match = read.exec(command)) {
    const [, verb = "", plain, braced = ""] = match;
    const name = (plain ?? braced).toLowerCase();
    if (!POWERSHELL_PATH_READS.has(verb.toLowerCase()) || !bindings.has(name)) return false;
    unused.delete(name);
    offset = read.lastIndex;
  }
  return offset === command.length && unused.size === 0;
}

/**
 * Parses a host-plan PowerShell command in the contained parser before its card. The container works
 * in its own fresh HOME and gets no write root, so nothing of the command's own directory is granted. Undefined
 * when no container is available or the parse fails; the caller keeps today's path then.
 */
export async function parsePowerShellAstBeforeCard(
  command: string, cwd: string, plan: HostShellExecutionPlan, sessionId: string | undefined, signal?: AbortSignal,
  outlasting?: { readonly timeoutSeconds: number | undefined; keep(running: RunningPowerShellParse): void },
): Promise<PreCardPowerShellParse | undefined> {
  if (process.platform !== "win32") return undefined;
  const capability = detectMxcShellCapability();
  if (capability === undefined) return undefined;
  const contained = isWindowsContainerShell(plan);
  // This parse runs in a container on either plan. The installation check comes before its budget.
  await adoptOfferedWindowsInstallation(signal);
  // Non-candidates keep the three-second budget and may settle earlier than an abort-and-wait parse.
  const budgetMs = contained
    ? preCardParseBudgetForTestMs ?? (isContainedVariableReadCandidate(command)
      ? TOOL_TIMEOUT_POLICY.windowsPowerShellVariableReadPreCardParseMs
      : TOOL_TIMEOUT_POLICY.windowsPowerShellPreCardParseMs)
    : HOST_PRE_CARD_PARSE_BUDGET_MS;
  // The tool reads a text that may load from the project in that folder, so this parse in a HOME does not stand in for it.
  const keep = contained && !mayParseFromWorkingDirectory(command) ? outlasting : undefined;
  const parserSeconds = keep === undefined ? budgetMs / 1000 : keep.timeoutSeconds ?? SHELL_DEFAULT_TIMEOUT_SECONDS;
  const parse = async (parseSignal: AbortSignal | undefined) => {
    // The parser starts in the HOME its launch gets anyway, so it needs no other folder.
    const home = createSandboxProcessHome();
    const parseCwd = home.path;
    try {
      const identity = await withWindowsShellDirectory(parseCwd, () => captureShellWorkingDirectoryIdentity(parseCwd), parseSignal);
      if (identity == null) return undefined;
      const response = { ...parserResponseTo(command), home };
      const result = await spawnPowerShellInMxc(containedPowerShellAstParser(), parseCwd, identity, [], parserSeconds, plan, parseSignal,
        undefined, undefined, undefined, response, [], undefined, sessionId, undefined, [], startMxcPowerShellTiming());
      parseSignal?.throwIfAborted();
      if (result.isError) {
        logger.debug({ reason: result.output }, "PowerShell pre-card parse unavailable");
        return undefined;
      }
      return normalizePowerShellAstSummary(JSON.parse(response.read()));
    } finally {
      await home.cleanup();
    }
  };
  try {
    let ast: PowerShellAstSummary | undefined;
    if (contained) {
      // Include directory admission, launch, response decoding and cleanup in the elapsed budget.
      const cutoff = performance.now() + budgetMs;
      const ended = new AbortController();
      let answer: ReturnType<typeof parse> | undefined;
      const outcome = await runWithCeiling((waiting) => {
        if (keep === undefined) return parse(waiting);
        answer = parse(signal === undefined ? ended.signal : AbortSignal.any([signal, ended.signal]));
        return answer;
      }, budgetMs, signal, "PowerShell pre-card parse");
      if (!outcome.ok && outcome.reason !== "ceiling") throw outcome.error;
      signal?.throwIfAborted();
      if (!outcome.ok || performance.now() >= cutoff) {
        logger.debug({ reason: "budget" }, "PowerShell pre-card parse unavailable");
        if (answer !== undefined) {
          keep?.keep({ command, cwd, plan, capability, sessionId, answer: answer.catch(() => undefined), stop: () => { ended.abort(); } });
        }
        return undefined;
      }
      ast = outcome.value;
    } else {
      ast = await parse(signal);
    }
    if (ast === undefined) return undefined;
    const parsed = { command, cwd, plan, ast };
    if (contained && detectMxcShellCapability() === capability) {
      pinnedContainerParses.set(parsed, { parse: parsed, capability, sessionId });
    }
    return parsed;
  } catch (error) {
    if (error instanceof UnattendedShellIsolationError || error instanceof ConversationShellRouteChangedError || signal?.aborted === true) throw error;
    logger.debug({ reason: (error as Error).message }, "PowerShell pre-card parse unavailable");
    return undefined;
  }
}

/** The host route's parse before its card raises an unknown operand to ask-human, so it keeps the longer budget. */
const HOST_PRE_CARD_PARSE_BUDGET_MS = 30_000;
let preCardParseBudgetForTestMs: number | undefined;

/** Launch-count tests measure a parse that runs to completion, whatever the machine load. */
export function _setPreCardParseBudgetForTest(ms?: number): void {
  preCardParseBudgetForTestMs = ms;
}

/**
 * Every non-literal PowerShell argument (variable, splat, subexpression, script block, array) needs one of
 * `$ @ ( { ,`. Such a character counts in a command's own elements and after a redirect. A plain variable in an
 * expression statement (`"pid=$PID"`, `$x = …`) does not, unless the statement pipes into a command. Text outside
 * printable ASCII is scanned without regard to quoting, so a stray hit only costs a parse.
 */
const POWERSHELL_NUMBER = /^(?:0x[\da-f]+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(?:[dl]|u[ly]?|[sy]|us|n)?(?:[kmgtp]b)?(?=$|[\s;|&(){}<>,=+*%!/-])/iu;

function powerShellTextMayHoldExpression(command: string): boolean {
  if (!/^[\x20-\x7e\t\r\n]*$/u.test(command)) return /[$@({,]/u.test(command);
  let context: "start" | "command" | "expression" = "start";
  let pipedVariable = false;
  const variableEnd = (at: number): number | undefined => {
    if (command[at + 1] === "{") { const close = command.indexOf("}", at + 2); return close < 0 ? undefined : close + 1; }
    const name = /^[\w:?^$]+/u.exec(command.slice(at + 1));
    return name === null ? undefined : at + 1 + name[0].length;
  };
  for (let index = 0; index < command.length;) {
    const char = command[index] ?? "";
    const tokenStart = index === 0 || /[\s;|]/u.test(command[index - 1] ?? "");
    if (char === "\n" || char === ";" || char === "|" || (char === "&" && command[index + 1] === "&")) {
      if (char === "|" && pipedVariable) return true;
      context = "start"; pipedVariable = false; index += 1; continue;
    }
    if (char === "#" && tokenStart) { const end = command.indexOf("\n", index); index = end < 0 ? command.length : end; continue; }
    // `<#` after anything but a separator may be text or a comment by rules this scan does not follow; the parser decides.
    if (char === "<" && command[index + 1] === "#") {
      if (!/[\s;|({]/u.test(command[index - 1] ?? " ")) return true;
      const end = command.indexOf("#>", index + 2); index = end < 0 ? command.length : end + 2; continue;
    }
    if (/\s/u.test(char)) { index += 1; continue; }
    if (char === "`") { index += 2; continue; }
    // A statement starting with a digit is a number only when its first word is a whole numeric literal (`2to3`, `1.exe` are commands).
    if (context === "start") context = /[\w.&\\/~]/u.test(char) && !POWERSHELL_NUMBER.test(command.slice(index)) ? "command" : "expression";
    if (char === "'") { const end = command.indexOf("'", index + 1); index = end < 0 ? command.length : end + 1; continue; }
    if (char === "\"") {
      for (index += 1; index < command.length && command[index] !== "\""; index += 1) {
        if (command[index] === "`") { index += 1; continue; }
        if (command[index] !== "$") continue;
        if (context === "command" || command[index + 1] === "(") return true;
        pipedVariable = true;
      }
      index += 1; continue;
    }
    if (context === "command" && /[$@({,]/u.test(char)) return true;
    if (char === "$") {
      const end = variableEnd(index);
      if (end === undefined) return true;
      pipedVariable = true; index = end; continue;
    }
    if (/[@({,]/u.test(char)) return true;
    // A redirect target is read as a command element; an assignment starts a new pipeline.
    if (char === ">") context = "command";
    else if (char === "=" && context === "expression") { context = "start"; pipedVariable = false; }
    index += 1;
  }
  return false;
}

/** A contained command is parsed before its card only when its text may hold an expression operand the text check cannot prove. */
export function containedPreCardParseWanted(command: string, cwd: string): boolean {
  return powerShellTextMayHoldExpression(command) && inspectPowerShellPermissionPaths(command, cwd, {}).unproven;
}

const PLAIN_POWERSHELL_VARIABLE = /^\$(?:(\w+)|\{(\w+)\})$/u;

/**
 * The refusal the tool gives a variable path operand after consent, when the text alone proves it, so it does not depend
 * on how soon the parser answers. Undefined for a read the parser may still admit and for text that is not read exactly.
 */
export function containedVariableOperandViolation(
  command: string, cwd: string, sandboxRoot: string, extraAllowedDirectories: readonly string[], blockReadsOutsideWorkingDirectories: boolean,
): ShellPathPolicyViolation | undefined {
  const read = readPowerShellTextCommands(command);
  if (read === undefined) return undefined;
  const variableOf = (text: string) => { const match = PLAIN_POWERSHELL_VARIABLE.exec(text); return (match?.[1] ?? match?.[2])?.toLowerCase(); };
  const { commands, assigned } = read;
  if (assigned !== undefined && assigned.length > 0) {
    const operands = new Set(commands.flatMap((words) => words.slice(1).flatMap(({ text }) => variableOf(text) ?? [])));
    const reads = commands.filter((words) => words[0]?.literal !== undefined);
    if (reads.every(([head, first, ...rest]) => POWERSHELL_PATH_READS.has(head?.literal?.toLowerCase() ?? "")
      && (rest.length === 0 || (rest.length === 1 && /^-(?:literal)?path$/iu.test(first?.text ?? ""))))
      && assigned.every((name) => operands.has(name))
      && [...operands].every((name) => assigned.includes(name))) return undefined;
  }
  for (const words of commands) {
    const name = words[0]?.literal;
    if (name === undefined || !gatedPowerShellCommandNames(name).some((leaf) => FILESYSTEM_COMMANDS.has(leaf))) continue;
    // An array operand and text after the stop-parsing token bind differently.
    if (words.some(({ text }) => text === "," || text === "--%")) continue;
    const operand = words.slice(1).find(({ text, literal }) => literal === undefined && !/^-[a-z]\w*$/iu.test(text));
    const variable = operand && variableOf(operand.text);
    if (variable === undefined || variable === "true" || variable === "false") continue;
    const ast: PowerShellAstSummary = { errors: [], redirections: [], unsupported: [], commands: [{
      name, text: words.map(({ text }) => text).join(" "), arguments: words.map(({ text, literal }): PowerShellArgument =>
        /^-[a-z]\w*$/iu.test(text) ? { kind: "parameter", text, name: text.slice(1) }
          : literal === undefined ? { kind: "dynamic", text } : { kind: "literal", text, value: literal }),
    }] };
    const violation = withLocalityDecision(() => findPowerShellAstPathViolationInDecision(
      ast, cwd, sandboxRoot, extraAllowedDirectories, blockReadsOutsideWorkingDirectories, command));
    if (violation?.unresolvedOperand === true) return violation;
  }
  return undefined;
}

/** The pre-card parse when it was made for exactly this text, cwd and plan; consumed either way. */
export function takePreCardPowerShellParse(ctx: ToolExecutionContext, command: string, cwd: string, plan: HostShellExecutionPlan): PowerShellAstSummary | undefined {
  const parse = ctx.preCardPowerShellParse;
  if (parse === undefined) return undefined;
  ctx.preCardPowerShellParse = undefined;
  return parse.command === command && parse.cwd === cwd && parse.plan === plan ? parse.ast : undefined;
}

/** The answer of a parse that was still running at the card, only while text, folder, plan, conversation and route are the same when it is used. */
async function takeRunningPowerShellParse(ctx: ToolExecutionContext, command: string, cwd: string, plan: HostShellExecutionPlan): Promise<PowerShellAstSummary | undefined> {
  const running = ctx.runningPowerShellParse;
  if (running === undefined) return undefined;
  ctx.runningPowerShellParse = undefined;
  const current = (): boolean => running.command === command && running.cwd === cwd && running.plan === plan
    && running.sessionId === boundarySessionOf(ctx) && running.capability === detectMxcShellCapability();
  if (!current()) {
    running.stop();
    return undefined;
  }
  const stop = (): void => { running.stop(); };
  ctx.abortSignal?.addEventListener("abort", stop, { once: true });
  try {
    if (ctx.abortSignal?.aborted === true) stop();
    const ast = await running.answer;
    ctx.abortSignal?.throwIfAborted();
    return current() ? ast : undefined;
  } finally {
    ctx.abortSignal?.removeEventListener("abort", stop);
  }
}

interface VerifiedPowerShellExecution {
  readonly command: string;
  readonly powerShellExecutable?: string;
  readonly executable: string;
  readonly identity: VerifiedShellIdentity;
  readonly handle: VerifiedShellCommand;
}

function powerShellExecutionEnvironment(
  verified: VerifiedPowerShellExecution | undefined, base: Record<string, string>, workbookIdentity?: string,
): Record<string, string> {
  const env = verified === undefined ? base : verifiedShellEnvironment(verified.handle, verified.identity, base);
  return workbookIdentity === undefined ? env : { ...env, [WINDOWS_WORKBOOK_IDENTITY_ENV]: workbookIdentity };
}

function spawnManagedPowerShell(
  executable: string, command: string, options: SpawnOptions & { env: Record<string, string> }, verified?: VerifiedPowerShellExecution,
  hold?: HostShellSpawnDirectoryHold,
): ManagedPowerShellChild {
  const launch = preparePowerShellLaunch(command, options.env, undefined, { hostShell: true });
  try {
    const target = hold?.command(executable, launch.args) ?? { executable, args: launch.args };
    const child = withWindowsJobImage(target, hold?.stdio !== undefined, job =>
      spawn(job.executable, job.args, { ...options, env: powerShellExecutionEnvironment(verified, launch.env) }) as ManagedPowerShellChild);
    retainPowerShellLaunchUntilExit(launch, child);
    return child;
  } catch (error) { launch.cleanup(); throw error; }
}

async function parsePowerShellAst(command: string, authorized = false): Promise<PowerShellAstSummary> {
  if (!isPowerShellStartupPinned() && !authorized) throw new Error(POWERSHELL_STARTUP_UNPROVEN_REASON);
  return new Promise<PowerShellAstSummary>((resolve, reject) => {
    const executable = resolvePowerShellExecutable();
    assertManagedChildProcessAdmissionOpen("tool:powershell-parser");
    const parser = spawnManagedPowerShell(
      executable, POWER_SHELL_AST_PARSER,
      {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: buildSafeChildEnv(),
      },
    );
    trackManagedChildProcess(parser, { label: "tool:powershell-parser" });
    const response = createPowerShellParserResponse();
    const stderr: Buffer[] = [];
    parser.stdout.on("data", response.collect);
    parser.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    parser.on("error", (err) => {
      const message = err && "code" in err && err.code === "ENOENT"
        ? `PowerShell executable not found: ${executable}`
        : `PowerShell parser failed: ${err.message}`;
      reject(new Error(message));
    });
    parser.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`PowerShell parser exited with ${code}: ${Buffer.concat(stderr).toString("utf-8").trim()}`));
        return;
      }
      try {
        resolve(normalizePowerShellAstSummary(JSON.parse(response.read())));
      } catch (err) {
        reject(new Error(`PowerShell parser returned invalid JSON: ${(err as Error).message}`));
      }
    });
    parser.stdin!.end(command);
  }).catch((err) => ({
    errors: [(err as Error).message],
    commands: [], redirections: [], unsupported: [], parserFailed: true as const,
  }));
}

/**
 * POSIX single-quote escape one argument so it survives the `<shell> -c <wrap>`
 * layer that the sandbox runtime's `wrapWithSandboxArgv` returns on macOS/Linux. Wrap in single
 * quotes and replace each embedded `'` with `'\''`. Self-contained (no
 * shell-quote dependency, which is only transitively present).
 */
function posixSingleQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Execute a PowerShell command under the OS sandbox — parity with bash.ts's
 * {@link spawnWithSandbox}.
 *
 * Windows wrapping receives the command and an explicit absolute shell image
 * with its argument prefix. The wrapper renders one inner shell, without
 * another executable lookup or a nested command interpreter.
 *
 *   On mac/linux sandbox wraps a SHELL COMMAND STRING (argv `[<shell>, -c,
 *   <wrapped>]`). pwsh is invoked there only as a `-Command` payload of the
 *   POSIX shell, so we still render the pwsh invocation as a single POSIX-quoted
 *   command line for that path (preserving the established mac/linux behaviour).
 *
 * Filesystem jail mirrors bash.ts: `allowWrite` = the derived write-jail, and
 * reads keep the existing sensitive and private-session floors.
 * Windows the sandbox runtime is not shell-contained and the sandbox runtime 0.0.80 cannot accept the
 * per-exec allowRead/allowWrite grants this path needs, so executeTyped refuses
 * before this function on win32; the win32 binShell branch remains defensive
 * for future sandbox capability changes.
 *
 * @internal — called only when the host has verified active OS confinement.
 */
async function spawnPowerShellWithSandbox(
  command: string,
  cwd: string,
  writePaths: readonly string[],
  timeoutSeconds: number,
  plan: HostShellExecutionPlan,
  savedFileDenies: SavedFileDenies | undefined,
  secretsClosedIn: string | undefined,
  signal?: AbortSignal,
  outputCaptureFactory?: BoundOutputCaptureFactory,
  progress?: ToolOutputProgressSink,
  toolUseId?: string,
  runtimeReadPaths: readonly string[] = [],
  verified?: VerifiedPowerShellExecution,
  sessionId?: string,
  spawnAuthorization: HostShellSpawnAuthorization | undefined = undefined,
  project?: string,
  enclosingRepository?: EnclosingRepositoryGrant,
  privateRead?: PrivateReadGrant,
): Promise<ToolExecutionResult> {
  if (plan.substrate !== "mxc" || (plan.platform !== "linux" && plan.platform !== "darwin")) {
    return {
      output: t(plan.platform === "linux" ? "sandboxPolicy.linuxContainerShellRefused" : "sandboxPolicy.containerShellRefused",
        { reason: "POSIX container shell route is unavailable" }),
      isError: true,
      metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" },
    };
  }
  signal?.throwIfAborted();
  const cwdHold = await holdHostShellSpawnDirectory(spawnAuthorization).catch(directoryHoldRefusal);
  if (cwdHold instanceof HostShellDirectoryHoldError) return { output: `PowerShell spawn failed: ${cwdHold.message}`, isError: true };
  try {
  // Resolve before allocating the temporary profile so a missing PowerShell
  // executable cannot leave an orphaned sandbox HOME behind.
  const executable = resolvePowerShellExecutable();
  let sandboxHome: ReturnType<typeof createSandboxProcessHome>;
  try {
    sandboxHome = createSandboxProcessHome();
  } catch (err) {
    return {
      output: `PowerShell spawn failed: could not create isolated HOME: ${(err as Error).message}`,
      isError: true,
      metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" },
    };
  }
  let powerShellLaunch: ReturnType<typeof preparePowerShellLaunch>;
  try { powerShellLaunch = preparePowerShellLaunch(verified?.command ?? command, powerShellExecutionEnvironment(verified, buildSafeChildEnv({ ...sandboxHome.env, ...isolatedShellNpmEnv() })), sandboxHome); }
  catch (error) { sandboxHome.cleanup(); throw error; }
  const sandboxCommand = [executable, ...powerShellLaunch.args].map(posixSingleQuote).join(" ");
  try {
    return await runPosixContainerShell({
      command, plan, commandLine: `exec ${sandboxCommand}`, cwd, writePaths,
      ...(privateRead === undefined ? {} : { privateRead }),
      savedFileDenies, secretsClosedIn,
      ...(project === undefined ? {} : { project }),
      ...(enclosingRepository === undefined ? {} : { enclosingRepository }),
      readPaths: [executable, ...runtimeReadPaths, ...(verified === undefined ? [] : [verified.executable])],
      homePath: sandboxHome.path, env: powerShellExecutionEnvironment(verified, powerShellLaunch.env),
      timeoutSeconds, toolName: "powershell", toolUseId, sessionId, signal, outputCaptureFactory, progress, spawnAuthorization,
    });
  } finally {
    await sandboxHome.cleanup();
  }
  } finally { await cwdHold.dispose(); }
}

/**
 * Execute a PowerShell command in its own Microsoft Execution Containers
 * container (Windows hosts whose OS offers MXC's BaseContainer tier; see
 * `permissions/mxc-windows.ts`).
 *
 * The container runs System32 Windows PowerShell 5.1 with the command
 * `-EncodedCommand`-encoded. Its filesystem lists are the same per-command
 * policy {@link spawnPowerShellWithSandbox} hands the sandbox runtime, ranked for MXC. Its
 * proxy traffic goes through this invocation's listener, which stamps the
 * invocation's identity on every request it forwards to the sandbox proxy, so a
 * refused host is recorded under this call's token exactly as on macOS and
 * Linux. `wxc-exec.exe` relays stdout, stderr and the exit code; killing it on
 * timeout or abort ends the container and every process in it.
 *
 * @internal — called only for a plan whose substrate is `mxc`.
 */
function powerShellMxcFilesystem(writePaths: readonly string[], readPolicy: ReturnType<typeof getBuiltinShellReadPolicy>,
  sensitiveDenyWrite: Awaited<ReturnType<typeof getDefaultSensitiveWriteDenyPaths>>, project?: string) {
  const mandatory = withLookupsSharedOnce(() => buildMandatorySandboxWritePolicy(writePaths, undefined, sensitiveDenyWrite, [], undefined, project));
  return {
    filesystem: {
      allowWrite: [...mandatory.allowWrite, ...mandatory.closedGitContainers.flatMap(({ openStores }) => openStores)],
      allowRead: [...readPolicy.allowRead, ...mandatory.closedGitContainers.map(({ path }) => path)],
      denyRead: readPolicy.denyRead,
      denyWrite: [...new Set(mandatory.denyWrite.map((entry) => typeof entry === "string" ? entry : entry.path))],
      independentWriteDenies: sensitiveDenyWrite,
      requiredWriteDenies: mandatory.windowsRequiredWriteDenies,
      ownWorktreeConfigs: mandatory.windowsOwnWorktreeConfigs,
      floorPierces: readPolicy.floorPierces,
    },
    vacantWriteDenies: mandatory.windowsVacantGitMarkers,
    narrowedWriteRoots: mandatory.narrowedWriteRoots,
  };
}

export { powerShellMxcFilesystem as _powerShellMxcFilesystemForTest };

function withheldWriteNotices(withheld: readonly { readonly root: string; readonly reason: string; readonly link?: string }[]): string[] {
  return withheld.map(({ root, reason, link }) => link !== undefined
    ? t("sandboxPolicy.containerWriteWithheldLink", { root, link })
    : t(reason === "git-stores" ? "sandboxPolicy.containerWriteWithheldGit" : "sandboxPolicy.containerWriteWithheld", { root }));
}

async function spawnPowerShellInMxc(
  command: string,
  requestedCwd: string,
  cwdIdentity: ShellWorkingDirectoryIdentity,
  writePaths: readonly string[],
  timeoutSeconds: number,
  plan: HostShellExecutionPlan,
  signal?: AbortSignal,
  outputCaptureFactory?: BoundOutputCaptureFactory,
  progress?: ToolOutputProgressSink,
  toolUseId?: string,
  parserResponse?: PowerShellParserResponse,
  runtimeReadPaths: readonly string[] = [],
  verified?: VerifiedPowerShellExecution,
  sessionId?: string,
  spawnAuthorization: HostShellSpawnAuthorization | undefined = undefined,
  commandReadPaths: readonly string[] = [],
  markTiming?: MxcPowerShellTiming,
  workbookIdentity?: string,
  projectDirectory?: string,
  protectedRead?: PreparedPowerShellVariableRead,
  enclosingRepository?: EnclosingRepositoryGrant,
  windowsNativeInvocation?: WindowsNativeInvocation,
  /** What the model wrote, when `command` already carries Ave's additions. */
  modelCommand = command,
  privateRead?: PrivateReadGrant,
): Promise<ToolExecutionResult> {
  if (detectMxcShellCapability() === undefined) {
    return mxcSpawnFailure("container shell route is no longer available");
  }
  const launchedText = protectedRead?.guardedCommand ?? verified?.command ?? command;
  if (parserResponse === undefined) {
    const tooLong = containedCommandLengthRefusal(modelCommand, cwdIdentity.realpath, launchedText);
    if (tooLong !== undefined) return { output: `PowerShell command blocked: ${tooLong}`, isError: true };
  }
  const waitForClose = verified !== undefined && verifiedShellRequiresResultCheck(verified.handle, verified.identity);
  signal?.throwIfAborted();
  const systemRoot = windowsSystemRoot();
  const installation = resolveTrustedPowerShellExecutable();
  const systemExecutable = win32SystemBinary("WindowsPowerShell/v1.0/powershell.exe");
  if (installation === null || installation.kind !== "windows-powershell"
    || installation.assertStillValid === undefined || win32Path.normalize(installation.executable).toLowerCase() !== systemExecutable.toLowerCase()) {
    return mxcSpawnFailure(POWERSHELL_INSTALLATION_UNAVAILABLE);
  }
  const assertInterpreter = installation.assertStillValid;
  const interpreterWriteRoots = [requestedCwd, ...writePaths];
  let interpreterImage: ReturnType<typeof proveLocalShellExecutable>;
  const nativeImageRefusal = "The selected Windows native invocation changed before launch";
  let nativeImagesChanged = false;
  const assertNativeImages = (): void => {
    if (windowsNativeInvocation === undefined) return;
    try {
      assertInterpreter();
      if (interpreterImage === undefined || !sameShellExecutable(
        proveLocalShellExecutable(systemExecutable, interpreterWriteRoots, { require64Bit: true }), interpreterImage,
      )) throw new Error(nativeImageRefusal);
      assertWindowsNativeInvocationCurrent(windowsNativeInvocation, command, requestedCwd, "powershell");
    } catch {
      nativeImagesChanged = true;
      throw new Error(nativeImageRefusal);
    }
  };
  const markParserTiming = parserResponse === undefined || markTiming === undefined ? undefined
    : (stage: MxcPowerShellParserStage) => markTiming(`parser-${stage}`);
  markParserTiming?.("installation-ready");
  // The invocation's one owner: each resource below registers with it as it is allocated, and every
  // failure is formatted only after disposal, from the raw errors.
  const lifecycle = createContainedShellLifecycle();
  const controllerRevoked = new Error("remote-controller-revoked");
  const gate = currentEffectGateContext();
  const assertController = () => {
    if (!isRemoteControllerBoundToSession(gate?.permissionContext?.remoteControllerAuthority, gate?.sessionId)) {
      throw new Error("remote-controller-revoked");
    }
  };
  let failurePrefix = "could not create isolated HOME: ";
  let observation: AgentTerminalObservationLease | undefined;
  let collector: ReturnType<typeof createOutputCollector> | undefined;
  let observationEnded = false;
  let launcherSpawned = false;
  const endObservation = (outcome: ObservedCommandOutcome): void => {
    if (observationEnded) return;
    observationEnded = true;
    if (collector !== undefined) collector.finishObservation(outcome);
    else observation?.finish(outcome);
  };
  let token: string;
  let launch: MxcShellLaunch;
  let child: ChildProcessByStdio<Writable, Readable, Readable> | undefined;
  let backendObservation: WindowsBackendObservation;
  let held: HeldWindowsRun | undefined;
  let policyNotices: readonly string[];
  const unansweredNotices: string[] = [];
  let deniedWriteRows: readonly string[] = [];
  let pathRuntimes: ShellPathRuntimes | undefined;
  let gitTrace: ReturnType<typeof gitChildTrace>;
  let launchPath: string | undefined;
  let withoutSh: ReturnType<typeof gitShNotStarted>;
  let cwd = cwdIdentity.realpath;
  const commandClock = openCommandClock();
  const assertWorkingDirectory = (): void => {
    // Each synchronous check of this launch asks afresh, in the process's one path-facts session.
    if (!withWindowsRuntimePathFacts(() => matchesShellWorkingDirectoryIdentity(requestedCwd, cwdIdentity))) throw new HostShellDirectoryHoldError();
  };
  try {
    const sandboxHome = protectedRead?.claimHome() ?? parserResponse?.home ?? createSandboxProcessHome();
    failurePrefix = "";
    lifecycle.defer(() => sandboxHome.cleanup());
    const physicalProject = parserResponse === undefined && projectDirectory !== undefined
      ? withWindowsRuntimePathFacts(() => admitMxcGitDiscoveryProject(projectDirectory, cwd)) : undefined;
    parserResponse?.homeReady?.(sandboxHome.path);
    // The admitted folder stays held and checked; its parser only does not work in it.
    if (parserResponse?.inHome === true) cwd = sandboxHome.path;
    markParserTiming?.("home-ready");
    assertWorkingDirectory();
    const cwdHold = parserResponse !== undefined && signal !== undefined
      ? await holdHostShellSpawnDirectory(spawnAuthorization, cwdIdentity, signal)
      : await holdHostShellSpawnDirectory(spawnAuthorization, cwdIdentity);
    lifecycle.defer(() => cwdHold.dispose());
    signal?.throwIfAborted();
    const holdStdio = cwdHold.stdio;
    if (holdStdio === undefined) throw new HostShellDirectoryHoldError();
    assertWorkingDirectory();
    cwdHold.assertHeld();
    if (parserResponse === undefined) markTiming?.("cwd-hold-ready");
    else markParserTiming?.("cwd-hold-ready");
    if (parserResponse === undefined && protectedRead === undefined && verified === undefined) gitTrace = gitChildTrace(sandboxHome.path);
    const powerShellLaunch = preparePowerShellLaunch(launchedText, powerShellExecutionEnvironment(verified, buildSafeChildEnv({ ...sandboxHome.env, ...isolatedShellNpmEnv(), ...gitTrace?.env })), sandboxHome);
    launchPath = Object.entries(powerShellLaunch.env).find(([name]) => name.toUpperCase() === "PATH")?.[1];
    markParserTiming?.("powershell-ready");
    const sandboxWritePaths = [...writePaths, sandboxHome.path];
    const hostHome = process.env["USERPROFILE"] ?? process.env["HOME"];
    // A parser runs no program, and a scanned read keeps the roots it was scanned with.
    if (parserResponse === undefined) {
      pathRuntimes = await resolveShellPathRuntimes([requestedCwd, cwd, ...writePaths,
        ...(projectDirectory === undefined ? [] : [projectDirectory]), ...(enclosingRepository === undefined ? [] : [enclosingRepository.root])]);
      signal?.throwIfAborted();
    }
    const runtimeFolders = protectedRead === undefined ? pathRuntimes?.folders ?? [] : [];
    const runtimeRoots = runtimeFolders.map(({ folder }) => folder);
    // One Ave home boundary snapshot serves this command's read policy and its container grants.
    const boundarySnapshot = protectedRead?.boundary ?? createAveHomeBoundarySnapshot(sessionId);
    const composeReads = () => withWindowsRuntimePathFacts(() =>
      getBuiltinShellReadPolicy([cwd, ...sandboxWritePaths, ...runtimeReadPaths, ...runtimeRoots, ...(verified === undefined ? [] : [verified.executable])], hostHome, sandboxHome.path, boundarySnapshot, "mxc", runtimeRoots));
    const composeWrites = async (reads: ReturnType<typeof getBuiltinShellReadPolicy>, floorReady?: () => void) => {
      // MXC bypasses the sandbox wrap, so it takes the same mandatory write floor
      // the per-command the sandbox runtime config restates: workspace control files (.git
      // controls, .vscode, .husky, .envrc, …) and Ave's permission,
      // approval and egress grant stores. Ranking keeps a deny inside a granted
      // directory as read-only (existing) or denied (absent).
      const sensitiveDenyWrite = await runWithSandboxWritePreflight(signal, () =>
        withWindowsRuntimePathFacts(() => withLocalityDecision(getDefaultSensitiveWriteDenyPaths)));
      floorReady?.();
      return withWindowsRuntimePathFacts(() => powerShellMxcFilesystem(sandboxWritePaths, reads, sensitiveDenyWrite, projectDirectory));
    };
    const ownRules = parserResponse === undefined || cwd !== sandboxHome.path || writePaths.length > 0 || unattendedShellProfileOf(sessionId) !== undefined ? undefined
      : await parserContainerRules(sandboxHome.path, async () => {
        const reads = composeReads();
        return { reads, writes: await composeWrites(reads) };
      }, signal);
    const composedReads = ownRules?.reads ?? composeReads();
    const runtimeDenies = runtimeFolders.flatMap(({ folder, denyRead }) => composedReads.allowRead.includes(folder) ? denyRead : []);
    const readPolicy = runtimeDenies.length === 0 ? composedReads : { ...composedReads, denyRead: [...composedReads.denyRead, ...runtimeDenies] };
    markParserTiming?.("read-policy-ready");
    policyNotices = [...readPolicy.policyNotices, ...savedSessionReadNotices(readPolicy.withheldSessionReadRoot, commandReadPaths)];
    const egressContext = ambientShellEgressContext(commandClock.approvalWait, (host, why) => { if (unansweredNotices.length === 0) unansweredNotices.push(unansweredNotice(host, why)); });
    const egress = openEgressInvocation(
      { kind: "shell", toolName: "powershell", toolUseId, requiresListener: true, context: egressContext },
      signal ? { abortSignal: signal } : {},
    );
    lifecycle.onRevoke(() => egress.release());
    token = egress.token;
    const floorReady = () => markParserTiming?.("sensitive-write-floor-ready");
    if (ownRules !== undefined) floorReady();
    const { filesystem, vacantWriteDenies, narrowedWriteRoots } = ownRules?.writes ?? await composeWrites(readPolicy, floorReady);
    policyNotices = [...policyNotices, ...withheldWriteNotices(narrowedWriteRoots)];
    if (protectedRead && JSON.stringify(filesystem) !== JSON.stringify(protectedRead.filesystem)) {
      throw new MxcProtectedReadCoverageError(new Error("Container read scope changed"));
    }
    deniedWriteRows = [...filesystem.denyWrite];
    if (parserResponse === undefined) markTiming?.("write-policy-ready");
    else markParserTiming?.("write-policy-ready");
    launch = await boundarySnapshot.run(() => prepareMxcShellLaunch({
      egressToken: token,
      commandLine: powerShellMxcCommandLine(systemRoot, powerShellLaunch.args.at(-1)!, cwd),
      cwd,
      filesystem,
      sandboxHome: sandboxHome.path,
      env: powerShellExecutionEnvironment(verified, powerShellLaunch.env, workbookIdentity),
      timeoutMs: containerLimitBehindQuestions(resolveShellTimeoutMs(timeoutSeconds), parserResponse === undefined && !nobodyToAsk(egressContext)),
      directoryHeld: true,
      onEnclosingHoldLoss: () => { void held?.stop(); },
      ...(privateRead === undefined ? {} : { privateRead }),
      ...(enclosingRepository === undefined ? {} : { enclosingRepository }),
      exists: existsSync,
      assertWorkingDirectory,
      assertCommand: () => {
        assertInterpreter();
        if (verified !== undefined && verifiedShellExecution(verified.handle, verified.identity) === undefined) {
          throw new Error("Verified shell command is no longer available for this invocation");
        }
      },
      assertDelivery: () => {
        assertController();
        assertManagedChildProcessAdmissionOpen(MXC_SHELL_LABEL);
        cwdHold.assertHeld();
        assertNativeImages();
      },
      ...(parserResponse === undefined && markTiming !== undefined ? { markTiming } : {}),
      ...(markParserTiming !== undefined ? { markParserTiming } : {}),
      ...(protectedRead === undefined ? {} : { protectedReadScan: protectedRead.scan, preparedReadPolicy: protectedRead.policy }),
      // A parser launch runs no command code, so its rows are scoped to its working directory and HOME. They are
      // one folder, unless the text may load from the project while it is parsed (write roots outside the project are left out of that scope).
      ...(parserResponse !== undefined ? { rowScope: [cwd, sandboxHome.path] } : {}),
      matchedFolders: runtimeFolders.flatMap(({ matched }) => matched ?? []),
      ...(physicalProject === undefined ? {} : { gitDiscovery: { project: physicalProject, vacantWriteDenies } }),
    }, lifecycle));
    signal?.throwIfAborted();
    if (!await refreshRemoteControllerBoundToSession(gate?.permissionContext?.remoteControllerAuthority, gate?.sessionId)) throw controllerRevoked;
    observation = parserResponse === undefined ? startShellObservation(command, cwd, token) : undefined;
    assertController();
    assertManagedChildProcessAdmissionOpen(MXC_SHELL_LABEL);
    if (detectMxcShellCapability() === undefined) throw new Error("Container shell route is no longer available");
    const [cmd, ...args] = launch.argv;
    if (cmd === undefined) throw new Error("Container launcher is missing");
    const launcherEnv = buildSafeChildEnv({});
    const bindHeldPolicy = launch.bindHeldPolicy;
    const target = bindHeldPolicy === undefined ? cwdHold.command(cmd, args) : cwdHold.command(cmd, args, true);
    backendObservation = boundarySnapshot.run(() => launch.activate(() => {
      try {
        assertHostShellSpawnDirectory(spawnAuthorization);
        assertWorkingDirectory();
        cwdHold.assertHeld();
      } catch (error) {
        throw error instanceof HostShellDirectoryHoldError ? error : launcherError(error);
      }
    }));
    try {
      if (parserResponse === undefined) markTiming?.("launch");
      else markParserTiming?.("launch");
      if (authorizeShellStart(plan) === "route-changed") throw new ConversationShellRouteChangedError();
      if (windowsNativeInvocation !== undefined) {
        try { interpreterImage = proveLocalShellExecutable(systemExecutable, interpreterWriteRoots, { require64Bit: true }); }
        catch { /* Unavailable image evidence is refused by the release check. */ }
      }
      assertNativeImages();
      let releaseNativeImages: (() => void) | undefined;
      try {
        releaseNativeImages = holdWindowsNativeInvocation(windowsNativeInvocation, command, requestedCwd, "powershell", interpreterImage);
      } catch (error) {
        nativeImagesChanged = true;
        throw error;
      }
      child = spawnWithImageHold(releaseNativeImages, () => withWindowsJobImage(target, true, job => spawn(job.executable, job.args, {
        // The launcher runs from its own (per-machine, admin-only) directory, so
        // nothing in the workspace sits beside it; the container's working
        // directory travels in the request.
        cwd: win32Path.dirname(cmd),
        stdio: bindHeldPolicy === undefined ? holdStdio : [...holdStdio, "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        // The launcher's own environment: the container's is in the request.
        env: launcherEnv,
      })));
      launcherSpawned = child.pid !== undefined;
      const launcher = child;
      held = bindForegroundShellHold(cwdHold, launcher, sessionId, bindHeldPolicy === undefined ? undefined : {
        bindReader: (pid, onFailure) => bindHeldPolicy(launcher, pid, onFailure),
        onFailure: () => lifecycle.revoke(),
      });
    } catch (error) {
      if (error instanceof HostShellDirectoryHoldError || error instanceof ConversationShellRouteChangedError) throw error;
      confirmContainerAfterLauncherError(error, backendObservation);
      throw launcherError(error);
    }
  } catch (error) {
    lifecycle.revoke();
    const cancelled = signal?.aborted === true && error === signal.reason;
    const ended = await runReleaseSteps([() => endObservation(launcherSpawned
      ? { kind: "ran", exitCode: null, status: "failed" }
      : { kind: "not-run", reason: cancelled ? "cancelled-before-start" : "container-refused" })]);
    const released = [...ended, ...await lifecycle.dispose()];
    if (error === controllerRevoked || error instanceof ConversationShellRouteChangedError) {
      logReleaseFailures(MXC_SHELL_LABEL, released);
      throw error;
    }
    if (cancelled) {
      return withContainedReleaseFailures({ output: "Shell command cancelled.", isError: true, metadata: { aborted: true, sandboxed: false } }, released);
    }
    if (protectedRead !== undefined && error instanceof MxcProtectedReadCoverageError) {
      return withContainedReleaseFailures({ output: protectedRead.refusal, isError: true }, released);
    }
    if (nativeImagesChanged) return withContainedReleaseFailures(mxcSpawnFailure(nativeImageRefusal), released);
    if (error instanceof HostShellDirectoryHoldError) return withContainedReleaseFailures(mxcSpawnFailure(`${failurePrefix}${error.message}`), released);
    // Pre-spawn steps run host helpers (path facts, the policy pipe) whose system errors name their install paths.
    shellTaskLog.error({ label: MXC_SHELL_LABEL, err: shellFailureText([error]) }, "contained shell failed before its job started");
    return withContainedReleaseFailures(mxcSpawnFailure(`${failurePrefix}${shellFailureText([error], "code")}`), released);
  }
  const spawned = child;
  if (parserResponse !== undefined && markTiming !== undefined) spawned.once("exit", () => markTiming("parser-exit"));
  const egressToken = token;
  const run = held;

  return await new Promise<ToolExecutionResult>((resolveResult) => {
    let verdict: WindowsHoldVerdict | undefined;
    // The launcher's exit ends the container job, and with it everything the command started. A held
    // launcher is over only at its verdict, which also covers one that never exits.
    const jobLive = (): boolean => run !== undefined ? verdict === undefined
      : spawned.pid !== undefined && spawned.exitCode === null && spawned.signalCode === null;
    // The job's exit revokes the invocation and starts disposal; a result formatted after the job exited
    // joins that disposal, while one that settles first carries generic details and the outcome is logged.
    const release = async (result: () => ToolExecutionResult, failures: readonly unknown[]): Promise<ToolExecutionResult> => {
      if (!jobLive()) {
        const released = await lifecycle.dispose();
        const completed = result();
        const notice = launch.watchedNotice;
        if (notice !== undefined) completed.output = `${completed.output}\n${scrubDiagnosticSecrets(notice)}`;
        return withContainedReleaseFailures(completed, [...failures, ...released]);
      }
      void lifecycle.dispose().then((released) => {
        logReleaseFailures(MXC_SHELL_LABEL, released);
        // A background job's result is already returned: the next sandboxed command's result carries the receipt.
        if (launch.watchedNotice !== undefined) {
          shellTaskLog.warn(launch.watchedNotice);
          deferWatchedReceipt(launch.watchedNotice);
        }
      });
      return withContainedReleaseFailures(result(), failures);
    };
    // A failure's redacted full text is logged; the result withholds it while the job is live and shows system errors by code after.
    const spawnFailure = (error: unknown): ToolExecutionResult => {
      const live = jobLive();
      try {
        shellTaskLog.error({ label: MXC_SHELL_LABEL, err: shellFailureText([error]) },
          live ? "contained shell failed while its job was live" : "contained shell failed with no live job");
      } catch {
        // A failing log sink still leaves the call its result and the job its release.
      }
      return mxcSpawnFailure(live ? FAILURE_UNAVAILABLE : shellFailureText([error], "code"));
    };
    // A fault inside finalization still settles, ends the observation, and still disposes.
    const fault = (error: unknown): void => {
      void (async () => {
        verdict = await run?.stop();
        const pin = verdict;
        const failures = await runReleaseSteps([() => endObservation(shellProcessOutcome(spawned, "container-refused", { exitCode: null, status: "failed" }))]);
        resolveResult(await release(() => withCwdPinOutcome(spawnFailure(error), pin, true), failures));
      })();
    };
    let settled = false;
    const settle = (produce: () => Promise<ToolExecutionResult>): void => {
      if (settled) return;
      settled = true;
      void produce().then(resolveResult, fault);
    };
    let lifetime: ReturnType<typeof watchShellLifetime> | undefined;
    let shellDiagnostics = "";
    let stdoutBytes = 0;
    let closed: Promise<void> | undefined;
    let unstartedLauncher: Error | undefined;
    const finishSpawnFailure = async (err: Error, pin?: WindowsHoldVerdict): Promise<void> => {
      verdict = pin;
      if (closed !== undefined) await closed;
      // A running child keeps its timeout and abort watch until its job ends.
      if (spawned.pid === undefined) lifetime?.dispose();
      settle(async () => {
        let artifactMetadata = {};
        const failures = await runReleaseSteps([
          async () => { artifactMetadata = await collector?.finish(true) ?? {}; },
          () => endObservation(shellProcessOutcome(spawned, "container-refused", { exitCode: null, status: "failed" })),
        ]);
        return release(() => {
          const failed = withCwdPinOutcome(spawnFailure(launcherError(err)), pin, true);
          return { ...failed, metadata: { ...artifactMetadata, ...failed.metadata } };
        }, failures);
      });
    };
    spawned.on("error", (err) => {
      if (spawned.pid === undefined) confirmContainerAfterLauncherError(err, backendObservation);
      if (run !== undefined) {
        if (spawned.pid === undefined) unstartedLauncher = err;
        else shellTaskLog.error({ label: MXC_SHELL_LABEL, err: shellFailureText([launcherError(err)]) }, "held contained shell reported an error");
      } else void finishSpawnFailure(err).catch(fault);
    });
    try {
      // A confirmed exit, or a spawn that failed with no pid, revokes the invocation and starts its disposal
      // at once; output finalization never holds its authority.
      lifecycle.jobStarted(new Promise<void>((resolve) => {
        const ended = (): void => {
          resolve();
          void lifecycle.dispose();
          // Authority has ended; the run's folder goes in a later microtask.
          withoutSh = gitShNotStarted(gitTrace?.file, spawned.exitCode, launchPath);
        };
        if (run !== undefined) void run.verdict.then(ended);
        else {
          spawned.once("exit", ended);
          spawned.once("error", () => { if (spawned.pid === undefined) ended(); });
        }
      }));
      closed = checkedShellClose(spawned, waitForClose, run);
      if (run === undefined) trackManagedChildProcess(spawned, { killProcessGroup: false, label: MXC_SHELL_LABEL });
      if (launch.bindHeldPolicy === undefined) launch.bindChild(spawned);
      if (parserResponse === undefined) {
        collector = createOutputCollector(spawned, { captureFactory: outputCaptureFactory, progress, observation });
        spawned.stdout.on("data", collector.collect);
      } else {
        spawned.stdout.on("data", parserResponse.collect);
      }
      spawned.stdout.on("data", (chunk: Buffer) => { stdoutBytes += chunk.length; });
      spawned.stderr.on("data", (chunk: Buffer) => {
        // This is launcher protocol input for startup verification, separate from captured output.
        if (shellDiagnostics.length < 4096) shellDiagnostics += chunk.toString().slice(0, 4096 - shellDiagnostics.length);
        collector?.collectStderr(chunk);
      });
      // Timeout and cancellation revoke the invocation before the kill starts.
      lifetime = watchShellLifetime(spawned, timeoutSeconds, signal, () => lifecycle.revoke(), run, commandClock);
    } catch (error) {
      lifecycle.revoke();
      const termination = run?.stop() ?? forceKillManagedChildProcess(spawned, "shell-spawn-failed");
      spawned.stdout.destroy();
      spawned.stderr.destroy();
      settle(async () => {
        verdict = await termination ?? undefined;
        const pin = verdict;
        return release(() => withCwdPinOutcome(spawnFailure(error), pin, true), await runReleaseSteps([() => endObservation(shellProcessOutcome(spawned, "container-refused", { exitCode: null, status: "failed" }))]));
      });
      return;
    }
    const output = collector;
    const watch = lifetime;

    const finish = async (code: number | null, exitSignal: NodeJS.Signals | null = null, pin?: WindowsHoldVerdict): Promise<void> => {
      verdict = pin;
      if (closed !== undefined) await closed;
      watch.dispose();
      settle(async () => {
        if (!watch.aborted && !watch.timedOut && exitSignal === null && !failedPin(pin) && mayIndicateMxcShellStartupFailure(code, shellDiagnostics)) {
          await recheckWindowsContainerBackendAfterShellFailure(backendObservation);
        }
        // Only a parser starts without a proxy entry. One that wrote nothing may never have started, whatever it ended with;
        // the fixed check decides, so a text can cause a check and never its result.
        if (launch.proxyPort === 0 && stdoutBytes === 0 && !watch.aborted && !failedPin(pin)) void recheckParserStart();
        const metadata = { ...watch.metadata(), ...commandExitMetadata(code, pin), timedOut: watch.timedOut, sandboxed: true };
        let completed: SpawnResult = { output: "", isError: true, metadata };
        const failures = await runReleaseSteps([
          async () => {
            const artifactMetadata = await output?.finish(watch.timedOut || watch.aborted || exitSignal !== null) ?? {};
            const backendError = watch.aborted || watch.timedOut ? undefined : parseMxcLauncherBackendError(code, shellDiagnostics, stdoutBytes);
            const backendCause = backendError === undefined ? "" : `${mxcLauncherBackendCause(backendError.hresult)}\n`;
            if (backendError !== undefined) {
              try {
                logger.warn({ hresult: backendError.hresult, backendMessage: backendError.message, exitCode: code }, "MXC shell launcher backend error");
              } catch { /* Preserve the shell result if the log sink fails. */ }
            }
            if (parserResponse !== undefined) {
              completed = { output: backendCause + powerShellParserEnding(watch.aborted, watch.timedOut, timeoutSeconds, code),
                isError: watch.aborted || watch.timedOut || code !== 0, metadata: { ...artifactMetadata, ...metadata } };
              return;
            }
            // The refusals recorded under this call's token outlive its release.
            const exitCode = watch.timedOut || watch.aborted || failedPin(pin) || exitSignal !== null ? undefined : code;
            if (!output) throw new Error("PowerShell output collector was not initialized");
            const formatted = watch.output(output.format(
              watch.timedOut || watch.aborted || failedPin(pin) ? undefined : { code, signal: exitSignal }));
            const gitNote = absentGitMarkerNote(formatted, exitCode, deniedWriteRows, path => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
            const runtimeNote = installedRuntimeNotStartedNote(formatted, exitCode, pathRuntimes?.installed ?? []);
            const attended = gate !== undefined && !gate.headless && gate.approvalSurface !== "unavailable" && !startedOnCommandLine(gate.permissionContext?.start);
            const shNote = withoutSh === undefined || exitCode === undefined ? undefined
              : `${t(withoutSh === "ssh" ? "sandboxPolicy.gitNeedsSsh" : withoutSh === "proven" ? "sandboxPolicy.gitNeedsSh" : "sandboxPolicy.gitProbablyNeedsSh")} ${t(attended ? "sandboxPolicy.gitShThroughBash" : "sandboxPolicy.gitShNobodyThere")}`;
            const text = await annotateWithSandboxViolations(egressToken, formatted, undefined,
              [...policyNotices, ...unansweredNotices, ...[gitNote, runtimeNote, shNote].filter(note => note !== undefined)], exitCode);
            completed = {
              output: watch.timedOut
                ? `PowerShell command timed out after ${resolveShellTimeoutMs(timeoutSeconds) / 1000} seconds. ${TERMINAL_TAB_HINT}\n${text}`
                : backendCause + text,
              isError: watch.aborted || watch.timedOut || code !== 0,
              metadata: { ...artifactMetadata, ...metadata },
            };
          },
          () => endObservation(shellProcessOutcome(spawned, "container-refused", observedShellExit(code, exitSignal, watch, failedPin(pin)))),
        ]);
        if (nativeImagesChanged) return release(() => mxcSpawnFailure(nativeImageRefusal), failures);
        const pinned = withCwdPinOutcome(completed, pin, watch.aborted || watch.timedOut);
        return release(() => pinned, failures);
      });
    };
    if (run !== undefined) {
      void run.verdict.then((pin) => {
        if (unstartedLauncher !== undefined) return finishSpawnFailure(unstartedLauncher, pin);
        const { code, signal } = heldCommandExit(spawned, pin);
        return finish(code, signal, pin);
      }).catch(fault);
    }
    else {
      void watch.stopped.then(() => finish(spawned.exitCode)).catch(fault);
      spawned.once("close", (code, exitSignal) => { void finish(code, exitSignal).catch(fault); });
    }
  });
}

async function spawnPowerShell(
  command: string,
  cwd: string,
  timeoutSeconds: number,
  plan: HostShellExecutionPlan,
  signal?: AbortSignal,
  outputCaptureFactory?: BoundOutputCaptureFactory,
  progress?: ToolOutputProgressSink,
  spawnAuthorization?: HostShellSpawnAuthorization,
  verified?: VerifiedPowerShellExecution,
  sessionId?: string,
  workbookIdentity?: string,
  validateInputs?: () => Promise<boolean>,
): Promise<ToolExecutionResult> {
  const waitForClose = verified !== undefined && verifiedShellRequiresResultCheck(verified.handle, verified.identity);
  signal?.throwIfAborted();
  const executable = verified?.powerShellExecutable ?? resolvePowerShellExecutable();
  const prelude = spawnAuthorization === undefined ? undefined : hostShellWorkingDirectoryPrelude(spawnAuthorization.cwdIdentity, "powershell", process.platform);
  let launchHold: HostShellSpawnDirectoryHold | undefined;
  const launch = (): Promise<ToolExecutionResult> => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    assertShellRemoteAuthority();
    assertManagedChildProcessAdmissionOpen("tool:powershell");
    const observation = startShellObservation(command, cwd);
    let child: PipedChild;
    try {
      if (prelude === undefined && authorizeShellStart(plan) === "route-changed") throw new ConversationShellRouteChangedError();
      child = spawnManagedPowerShell(
      executable, (prelude ?? "") + (verified?.command ?? command),
      {
        windowsHide: true,
        detached: hostPlatform.spawn.detached,
        cwd,
        stdio: launchHold?.stdio ?? (prelude === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", "pipe"]),
        env: powerShellExecutionEnvironment(verified, buildHostShellChildEnv(), workbookIdentity),
        shell: false,
      }, verified, launchHold,
    ) as PipedChild; }
    catch (error) { observation?.finish({ kind: "not-run", reason: "denied" }); throw error; }
    const held = bindForegroundShellHold(launchHold, child, sessionId);
    const closed = checkedShellClose(child, waitForClose, held);
    const control = prelude === undefined || spawnAuthorization === undefined ? undefined : attachHostShellControlChannel(child, spawnAuthorization, plan, signal, validateInputs);
    if (held === undefined) trackManagedChildProcess(child, { killProcessGroup: hostPlatform.spawn.killGroup, label: "tool:powershell" });

    const outputCollector = createOutputCollector(child, { captureFactory: outputCaptureFactory, progress, observation });
    child.stdout.on("data", outputCollector.collect);
    child.stderr.on("data", outputCollector.collectStderr);

    let settled = false;

    const lifetime = watchShellLifetime(child, timeoutSeconds, signal, undefined, held);

    const finish = async (code: number | null, signal: NodeJS.Signals | null = null, pin?: WindowsHoldVerdict): Promise<void> => {
      if (closed !== undefined) await closed;
      if (lifetime.termination) await lifetime.termination;
      lifetime.dispose();
      if (settled) return;
      settled = true;
      const rejected = control?.rejected === true;
      control?.dispose();
      const artifactMetadata = await outputCollector.finish(lifetime.timedOut || lifetime.aborted || signal !== null);
      outputCollector.finishObservation(hostProcessOutcome(child, control, observedShellExit(code, signal, lifetime, failedPin(pin))));
      if (control !== undefined && await control.ready === "route-changed") {
        reject(new ConversationShellRouteChangedError());
        return;
      }
      if (control?.ruleRefusal !== undefined) {
        reject(control.ruleRefusal);
        return;
      }
      const output = lifetime.output(outputCollector.format(
        lifetime.timedOut || lifetime.aborted || failedPin(pin) ? undefined : { code, signal },
      ));
      resolve(withCwdPinOutcome({
        output: lifetime.timedOut
          ? `PowerShell command timed out after ${resolveShellTimeoutMs(timeoutSeconds) / 1000} seconds. ${TERMINAL_TAB_HINT}\n${output}`
          : rejected
            ? `PowerShell spawn failed: ${HOST_SHELL_AUTHORIZATION_REVOKED_ERROR}` : output,
        isError: rejected || lifetime.aborted || lifetime.timedOut || code !== 0,
        metadata: { ...artifactMetadata, ...lifetime.metadata(), ...commandExitMetadata(code, pin), timedOut: lifetime.timedOut },
      }, pin, lifetime.aborted || lifetime.timedOut));
    };

    const finishFailedObservation = () => outputCollector.finishObservation(hostProcessOutcome(child, control, { exitCode: null, status: "failed" }));
    const fault = finalizationFault("tool:powershell", resolve, "PowerShell ", () => held, finishFailedObservation);
    onShellEnd(child, lifetime, held, finish, (err, pin) => {
      void (async () => {
        if (closed !== undefined) await closed;
        if (settled) return;
        settled = true;
        control?.dispose();
        const artifactMetadata = await outputCollector.finish(true);
        finishFailedObservation();
        resolve(withCwdPinOutcome({
          output: err && "code" in err && err.code === "ENOENT"
            ? `PowerShell executable not found: ${executable}`
            : `PowerShell spawn failed: ${err.message}`,
          isError: true,
          metadata: { ...artifactMetadata },
        }, pin, true));
      })().catch(fault);
    }, fault);
  });
  if (spawnAuthorization !== undefined && prelude === undefined) {
    const handoff = await withHostShellExecutionHandoff(spawnAuthorization, (hold) => {
      launchHold = hold;
      return shellResultDuringHandoff(launch());
    }, refreshShellRemoteAuthority, validateInputs).catch(directoryHoldRefusal);
    if (handoff instanceof HostShellDirectoryHoldError) return { output: `PowerShell spawn failed: ${handoff.message}`, isError: true };
    return handoff === undefined
      ? { output: `PowerShell spawn failed: ${HOST_SHELL_AUTHORIZATION_REVOKED_ERROR}`, isError: true } : handoff.result;
  }
  await refreshShellRemoteAuthority();
  return launch();
}

/** @internal Native process lifetime seam; public calls must pass AST admission. */
export const _spawnPowerShellForTest = spawnPowerShell;
