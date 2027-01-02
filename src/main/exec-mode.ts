// One-shot headless actions use normal host services and shutdown; retained turns wait for explicit release. Keep heavy imports dynamic.
import { statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import { basename, isAbsolute, resolve } from "node:path";
import { ownAddressesIn } from "../shared/typed-own-address.js";
import {
  issueUnattendedTurnAuthority,
} from "../shared/authorization-required.js";
import { errorMessage } from "../shared/error-message.js";
import type { ApprovalGate } from "../permissions/approval-gate.js";
import type { PermissionManager } from "../permissions/permission-manager.js";
import type { SettingsService } from "../data/settings-store.js";
import type { ConversationLoop, TurnResult } from "../engine/conversation-loop.js";
import type { TurnStopReason } from "../engine/turn/types.js";
import type { PlatformConversationEvent } from "../engine/conversation-platform-protocol.js";
import type { ExecutionMode } from "../shared/permission-mode.js";

// Exit code for a malformed command line, matching the `EX_USAGE` convention.
export const EXEC_USAGE_EXIT_CODE = 64;

// Exit code when another Ave process already holds the single-instance lock. `EX_TEMPFAIL`: the request was well-formed and may succeed once that
// process exits, so a runner must not read it as an empty successful turn.
export const EXEC_LOCKED_EXIT_CODE = 75;

// Exit code for a turn that ended asking the operator a question.
const EXEC_INPUT_REQUIRED_EXIT_CODE = 2;

// Exit code when nothing could run at all: every tool call was refused, at least one because nobody could approve it (`EX_NOPERM`).
export const EXEC_NOTHING_ALLOWED_EXIT_CODE = 77;

// Exit code for a turn that failed, or a boot that never reached the turn.
export const EXEC_FAILURE_EXIT_CODE = 1;

// Exit code when an interactive launch fails before boot completes.
export const GUI_BOOT_FAILURE_EXIT_CODE = 1;

// round-cap, max_tokens, and interrupted return partial work; they must not be classified as crashes.
const FAILED_TURN_STOP_REASONS: ReadonlySet<TurnStopReason> = new Set<TurnStopReason>([
  "context-error",
  "stream-error",
  "blocked",
]);

type ExecOutputFormat = "stream-json" | "json";

// The `--exec` request: one conversation turn on a machine-readable stream.
/** `--exec-approve`: keep the configured mode (`default`) or apply Allow (`allow`). */
type ExecApproveChoice = "default" | Extract<ExecutionMode, "allow">;

interface ExecTurnRequest {
  // Inline prompt, or `null` when the prompt is the whole of stdin.
  readonly prompt: string | null;
  readonly cwd: string;
  // The permission choice the run asked for. `"default"` is not a permission mode: it leaves the host's own configured mode alone (it never
  // named the retired Allow writes mode). Only `"allow"` is applied, and it still runs every
  // Layer 0 check (sensitive paths, allowed directories) that the interactive app runs.
  readonly approveMode: ExecApproveChoice;
  readonly output: ExecOutputFormat;
  readonly maxRounds?: number;
  readonly compactTools?: true;
  // Retain this session after a successful turn until the caller releases it.
  readonly keepAlive?: boolean;
}

// The `--set-secret` request. The value never appears here — it is on stdin.
interface ExecSecretRequest {
  readonly key: string;
}

interface ExecWorkloadBrokerRequest {
  readonly socketPath: string;
  readonly capabilityPath: string;
}

export interface ExecRequest {
  readonly secret: ExecSecretRequest | null;
  readonly turn: ExecTurnRequest | null;
  // Absolute signed evidence path; only valid for a turn and verified before boot.
  readonly operatorAttestationPath?: string;
  // Exclusive controller-to-workload transport, verified before the host boots.
  readonly workloadBroker?: ExecWorkloadBrokerRequest;
}

export interface ExecDeps {
  readonly conversationLoop: ConversationLoop;
  // Required for inline prompts when the conversation loop has skill memory.
  readonly runWithSkillMemoryOwnerInput?: (prompt: string, run: () => Promise<TurnResult>) => Promise<TurnResult>;
  readonly permissionManager: PermissionManager | undefined;
  readonly approvalGate: ApprovalGate | undefined;
  readonly settingsService: SettingsService;
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly readStdin: () => Promise<string>;
  // Headless projects must be explicitly authorized, including the exact broker cwd; refuse silent session re-rooting.
  readonly isAuthorizedProjectRoot: (projectRoot: string) => boolean;
  // Required for --exec-keep-alive; the caller owns the session's release.
  readonly waitForRelease?: () => Promise<void>;
  // Required before publishing completion for a retained session.
  readonly flushTelemetry?: () => Promise<void>;
}

export { execModeRequested } from "./exec-mode-request.js";

// Turn detection excludes secret-writing mode, which has no model, prompt, or conversation.
export function execTurnRequested(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === "--exec" || arg.startsWith("--exec="));
}

function usageError(message: string): { error: string } {
  return { error: `exec: ${message}` };
}

function parseMaxRounds(raw: string): number | { error: string } {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    return usageError(`--exec-max-rounds must be a positive integer, got "${raw}"`);
  }
  return value;
}

// A relative `--exec-cwd` is the caller's, so it resolves against the launch directory — never against wherever the process has been re-anchored to.
function parseCwd(
  raw: string,
  launchCwd: string | null,
  requireLocalDirectory: boolean,
): string | { error: string } {
  if (raw.length === 0) return usageError("--exec-cwd must name a directory");
  if (launchCwd === null) return usageError("--exec-cwd needs --exec");
  const path = resolve(launchCwd, raw);
  if (!requireLocalDirectory) return path;
  try {
    if (!statSync(path).isDirectory()) {
      return usageError(`--exec-cwd is not a directory: ${path}`);
    }
  } catch {
    return usageError(`--exec-cwd does not exist: ${path}`);
  }
  return path;
}

// Capture launchCwd before workspace anchoring to resolve the requested root; native Windows refuses Linux broker flags.
export function parseExecFlags(
  argv: readonly string[],
  launchCwd: string | null,
  platform: NodeJS.Platform = process.platform,
): ExecRequest | { error: string } | null {
  let execRequested = false;
  let prompt: string | null = null;
  let cwdArgument: string | null = null;
  let approveMode: ExecApproveChoice = "default";
  let output: ExecOutputFormat = "stream-json";
  let maxRounds: number | undefined;
  let keepAlive = false;
  let compactTools = false;
  let secretKey: string | null = null;
  let operatorAttestationPath: string | null = null;
  let workloadBrokerPath: string | null = null;
  let workloadCapabilityPath: string | null = null;

  for (const arg of argv) {
    if (arg === "--exec" || arg === "--exec=-") {
      execRequested = true;
      prompt = null;
      continue;
    }
    if (arg.startsWith("--exec=")) {
      const value = arg.slice("--exec=".length);
      if (value.length === 0) return usageError("--exec was given an empty prompt");
      execRequested = true;
      prompt = value;
      continue;
    }
    if (arg.startsWith("--exec-cwd=")) {
      cwdArgument = arg.slice("--exec-cwd=".length);
      continue;
    }
    if (arg.startsWith("--exec-approve=")) {
      const value = arg.slice("--exec-approve=".length);
      if (value !== "default" && value !== "allow") {
        return usageError(`--exec-approve must be "default" or "allow", got "${value}"`);
      }
      approveMode = value;
      continue;
    }
    if (arg.startsWith("--exec-output=")) {
      const value = arg.slice("--exec-output=".length);
      if (value !== "stream-json" && value !== "json") {
        return usageError(`--exec-output must be "stream-json" or "json", got "${value}"`);
      }
      output = value;
      continue;
    }
    if (arg.startsWith("--exec-max-rounds=")) {
      const parsed = parseMaxRounds(arg.slice("--exec-max-rounds=".length));
      if (typeof parsed !== "number") return parsed;
      maxRounds = parsed;
      continue;
    }
    if (arg === "--exec-compact-tools") {
      compactTools = true;
      continue;
    }
    if (arg === "--exec-keep-alive") {
      keepAlive = true;
      continue;
    }
    if (arg === "--exec-operator-attestation") {
      return usageError(
        "--exec-operator-attestation needs an absolute path, as --exec-operator-attestation=<path>",
      );
    }
    if (arg.startsWith("--exec-operator-attestation=")) {
      const value = arg.slice("--exec-operator-attestation=".length);
      if (value.length === 0) {
        return usageError("--exec-operator-attestation was given an empty path");
      }
      if (!isAbsolute(value)) {
        return usageError("--exec-operator-attestation must be an absolute path");
      }
      if (operatorAttestationPath !== null) {
        return usageError("--exec-operator-attestation may be specified only once");
      }
      operatorAttestationPath = value;
      continue;
    }
    if (
      platform === "win32"
      && (arg === "--exec-workload-broker" || arg.startsWith("--exec-workload-broker=")
        || arg === "--exec-workload-capability" || arg.startsWith("--exec-workload-capability="))
    ) {
      return usageError(
        `${arg.split("=")[0]} selects the workload broker, which is the Linux route and is not supported on native Windows`,
      );
    }
    if (arg === "--exec-workload-broker") {
      return usageError(
        "--exec-workload-broker needs an absolute Unix socket path, as --exec-workload-broker=<path>",
      );
    }
    if (arg.startsWith("--exec-workload-broker=")) {
      const value = arg.slice("--exec-workload-broker=".length);
      if (!value) return usageError("--exec-workload-broker was given an empty path");
      if (!isAbsolute(value)) return usageError("--exec-workload-broker must be an absolute path");
      if (workloadBrokerPath !== null) {
        return usageError("--exec-workload-broker may be specified only once");
      }
      workloadBrokerPath = value;
      continue;
    }
    if (arg === "--exec-workload-capability") {
      return usageError(
        "--exec-workload-capability needs an absolute file path, as --exec-workload-capability=<path>",
      );
    }
    if (arg.startsWith("--exec-workload-capability=")) {
      const value = arg.slice("--exec-workload-capability=".length);
      if (!value) return usageError("--exec-workload-capability was given an empty path");
      if (!isAbsolute(value)) {
        return usageError("--exec-workload-capability must be an absolute path");
      }
      if (workloadCapabilityPath !== null) {
        return usageError("--exec-workload-capability may be specified only once");
      }
      workloadCapabilityPath = value;
      continue;
    }
    if (arg === "--set-secret") {
      return usageError("--set-secret needs a key, as --set-secret=<key>");
    }
    if (arg.startsWith("--set-secret=")) {
      const value = arg.slice("--set-secret=".length);
      if (value.length === 0) return usageError("--set-secret was given an empty key");
      secretKey = value;
      continue;
    }
    if (arg.startsWith("--exec-")) {
      return usageError(`unknown flag ${arg}`);
    }
  }

  if (compactTools && !execRequested) {
    return usageError("--exec-compact-tools requires --exec");
  }
  if (keepAlive && (!execRequested || output !== "stream-json")) {
    return usageError("--exec-keep-alive requires --exec with --exec-output=stream-json");
  }
  if (operatorAttestationPath !== null && !execRequested) {
    return usageError("--exec-operator-attestation requires --exec");
  }
  if (operatorAttestationPath !== null && secretKey !== null) {
    return usageError("--exec-operator-attestation cannot be combined with --set-secret");
  }
  const workloadBrokerRequested = workloadBrokerPath !== null || workloadCapabilityPath !== null;
  if (workloadBrokerRequested && (workloadBrokerPath === null || workloadCapabilityPath === null)) {
    return usageError(
      "--exec-workload-broker and --exec-workload-capability must be specified together",
    );
  }
  if (workloadBrokerRequested && !execRequested) {
    return usageError("workload broker flags require --exec");
  }
  if (workloadBrokerRequested && secretKey !== null) {
    return usageError("workload broker flags cannot be combined with --set-secret");
  }
  if (workloadBrokerRequested && operatorAttestationPath !== null) {
    return usageError(
      "workload broker flags cannot be combined with --exec-operator-attestation",
    );
  }
  if (!execRequested && secretKey === null) return null;
  // Both requests read the WHOLE of stdin, so a run that combines them has to give the prompt inline. Refusing here beats consuming stdin for the secret
  // and then running a turn on an empty prompt.
  if (execRequested && prompt === null && secretKey !== null) {
    return usageError("--set-secret consumes stdin, so --exec needs an inline prompt");
  }

  const cwd = cwdArgument === null
    ? null
    : parseCwd(cwdArgument, launchCwd, !workloadBrokerRequested);
  if (cwd !== null && typeof cwd !== "string") return cwd;
  const sessionRoot = cwd ?? launchCwd;
  if (execRequested && sessionRoot === null) {
    return usageError("the launch directory was not captured for this run");
  }

  return {
    secret: secretKey === null ? null : { key: secretKey },
    turn: execRequested && sessionRoot !== null
      ? {
        prompt,
        cwd: sessionRoot,
        approveMode,
        output,
        ...(maxRounds === undefined ? {} : { maxRounds }),
        ...(compactTools ? { compactTools: true as const } : {}),
        ...(keepAlive ? { keepAlive: true } : {}),
      }
      : null,
    ...(operatorAttestationPath === null ? {} : { operatorAttestationPath }),
    ...(workloadBrokerPath === null || workloadCapabilityPath === null
      ? {}
      : {
        workloadBroker: {
          socketPath: workloadBrokerPath,
          capabilityPath: workloadCapabilityPath,
        },
      }),
  };
}

// Read the whole of stdin as UTF-8. A terminal with no piped input reads empty.
export async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  process.stdin.setEncoding("utf-8");
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

// Drop the single trailing newline a shell heredoc or `echo` adds.
function stripOneTrailingNewline(text: string): string {
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  if (text.endsWith("\n")) return text.slice(0, -1);
  return text;
}

function exitCodeForTurnResult(result: TurnResult, unanswered: boolean): number {
  if (result.inputRequired !== undefined || result.stopReason === "input-required") {
    return EXEC_INPUT_REQUIRED_EXIT_CODE;
  }
  if (result.stopReason !== undefined && FAILED_TURN_STOP_REASONS.has(result.stopReason)) {
    return EXEC_FAILURE_EXIT_CODE;
  }
  return unanswered && result.allToolCallsRefused ? EXEC_NOTHING_ALLOWED_EXIT_CODE : 0;
}

async function applySecret(deps: ExecDeps, request: ExecSecretRequest): Promise<number> {
  const value = stripOneTrailingNewline(await deps.readStdin());
  if (value.length === 0) {
    deps.stderr.write("exec: --set-secret read an empty value from stdin\n");
    return EXEC_USAGE_EXIT_CODE;
  }
  const { SecretDocumentValidationError, SecretEncryptionUnavailableError } =
    await import("../data/secret-document-store.js");
  try {
    await deps.settingsService.setSecret(request.key, value);
    return 0;
  } catch (err) {
    if (err instanceof SecretDocumentValidationError) {
      deps.stderr.write(`exec: --set-secret rejected the key: ${err.message}\n`);
      return EXEC_USAGE_EXIT_CODE;
    }
    if (err instanceof SecretEncryptionUnavailableError) {
      deps.stderr.write(
        "exec: this machine cannot encrypt stored secrets; an OS keyring the app can reach is required\n",
      );
      return EXEC_FAILURE_EXIT_CODE;
    }
    deps.stderr.write(`exec: --set-secret failed: ${errorMessage(err)}\n`);
    return EXEC_FAILURE_EXIT_CODE;
  }
}

async function runTurnRequest(deps: ExecDeps, request: ExecTurnRequest): Promise<number> {
  const { approvalGate, permissionManager } = deps;
  if (!approvalGate || !permissionManager) {
    deps.stderr.write(
      "exec: boot produced no approval gate or permission manager; refusing to run a turn without them\n",
    );
    return EXEC_FAILURE_EXIT_CODE;
  }
  if (!approvalGate.isHeadlessExec) {
    deps.stderr.write("exec: approval gate is not configured for headless execution; refusing to run\n");
    return EXEC_FAILURE_EXIT_CODE;
  }
  const prompt = request.prompt ?? stripOneTrailingNewline(await deps.readStdin());
  if (prompt.trim().length === 0) {
    deps.stderr.write("exec: --exec read an empty prompt\n");
    return EXEC_USAGE_EXIT_CODE;
  }
  if (!deps.isAuthorizedProjectRoot(request.cwd)) {
    deps.stderr.write(
      `exec: ${request.cwd} is not an authorized workspace project; add it to `
      + "permissions.additionalDirectories in ~/.ave/config/settings.json or run from the default workspace\n",
    );
    return EXEC_USAGE_EXIT_CODE;
  }
  if (request.approveMode === "allow") permissionManager.setMode("allow");
  try {
    // Stdin may carry arbitrary external text. Only an inline prompt can supply owner input.
    const ownerInput = request.prompt !== null;
    const skillMemory = !ownerInput ? undefined : deps.conversationLoop.deps?.skillMemory;
    const { runWithSkillMemoryOwnerInput } = deps;
    if (skillMemory && !runWithSkillMemoryOwnerInput) {
      throw new Error("skill memory owner-input hook is missing");
    }
    await deps.conversationLoop.newConversation("main", {
      projectRoot: request.cwd,
      projectName: basename(request.cwd),
    });
    // Recheck the session’s actual root before the turn so silent fallback cannot run tools elsewhere.
    // Import its resolver dynamically to avoid the logger/settings cycle.
    const { sessionBoundProjectRootMatches } = await import("./project-root-authorization.js");
    const boundProjectRoot = deps.conversationLoop.getSessionProjectRoot();
    if (!sessionBoundProjectRootMatches(boundProjectRoot, request.cwd)) {
      deps.stderr.write(
        "exec: the session did not bind to the requested project root; refusing to run elsewhere\n",
      );
      return EXEC_FAILURE_EXIT_CODE;
    }
    const { runStreamedTurn } =
      await import("../ipc/handlers/chat-stream.js");
    const { HEADLESS_HOST_RULE_REQUIRED_CODE, HEADLESS_HOST_RULE_REQUIRED_MESSAGE } = await import("../permissions/decision-pipeline.js");
    const { headlessNoApproverNotice } = await import("../tools/headless-denial-notice.js");
    let unanswered = false;
    const refusalNotices = new Set<string>();
    const sink = (event: PlatformConversationEvent) => {
      if (request.output === "stream-json") {
        deps.stdout.write(`${JSON.stringify(event)}\n`);
      } else if (event.kind === "privacy.redacted") {
        deps.stderr.write(`exec: personal data redaction replaced ${event.count} item(s) in the prompt\n`);
      }
      // The turn goes on after a refusal and may still end well, so the refusals are listed here for either output.
      if (event.kind === "tool.completed" && event.hostDenial === HEADLESS_HOST_RULE_REQUIRED_CODE) {
        unanswered = true;
        deps.stderr.write(`${HEADLESS_HOST_RULE_REQUIRED_MESSAGE}\n`);
      } else if (event.kind === "tool.completed" && event.hostDenial === "no-approver") {
        unanswered = true;
        const { hostDenialReason, result } = event.ownerDetail;
        deps.stderr.write(`${hostDenialReason ? result : headlessNoApproverNotice(event.tool.name, event.tool.source)}\n`);
      } else if (event.kind === "tool.completed" && event.ownerDetail.refusalNotice !== undefined && !refusalNotices.has(event.ownerDetail.refusalNotice)) {
        refusalNotices.add(event.ownerDetail.refusalNotice);
        deps.stderr.write(`${event.ownerDetail.refusalNotice}\n`);
      }
    };
    const run = () => runStreamedTurn(deps.conversationLoop, prompt, sink, {
      settingsService: deps.settingsService,
      // The owner typed this prompt on the command line. Its proof is the single-use unattended authority below, which run-turn
      // accepts in place of a renderer gesture; it never grants host terminal typing.
      inputOrigin: "user-keyboard",
      typedAddresses: ownerInput ? ownAddressesIn(prompt) : [],
      // The owner started this turn from the command line with nobody to ask. The authority is minted per turn: a retained session's later turns arrive
      // through remote surfaces and never inherit it.
      unattendedAuthority: issueUnattendedTurnAuthority({ commandLineAllow: request.approveMode === "allow" }),
      ...(request.compactTools ? { compactTools: true } : {}),
      ...(request.maxRounds === undefined ? {} : { maxRounds: request.maxRounds }),
    });
    const result = skillMemory && runWithSkillMemoryOwnerInput
      ? await runWithSkillMemoryOwnerInput(prompt, run)
      : await run();
    if (request.output === "json") {
      deps.stdout.write(`${JSON.stringify(result)}\n`);
    }
    if (skillMemory && boundProjectRoot && result.stopReason === "end_turn"
      && !result.inputRequired) {
      await skillMemory.queueUnattended({
        sessionId: deps.conversationLoop.getSessionId(),
        projectRoot: boundProjectRoot,
        completionId: `exec:${randomUUID()}`,
        runKind: "headless",
        flushBeforeExit: !request.keepAlive,
      });
    }
    return exitCodeForTurnResult(result, unanswered);
  } catch (err) {
    deps.stderr.write(`exec: turn failed: ${errorMessage(err)}\n`);
    return EXEC_FAILURE_EXIT_CODE;
  }
}

// Perform the headless request and return the process exit code. A combined run applies the secret first: a container that starts the app once needs the
// credential in place before the turn asks a provider for anything.
export async function runExecTurn(deps: ExecDeps, request: ExecRequest): Promise<number> {
  if (request.turn?.keepAlive && !deps.waitForRelease) {
    throw new Error("exec: retained session has no release owner");
  }
  if (request.turn?.keepAlive && !deps.flushTelemetry) {
    throw new Error("exec: retained session has no telemetry flush owner");
  }
  if (request.secret) {
    const code = await applySecret(deps, request.secret);
    if (code !== 0) return code;
  }
  const turn = request.turn;
  if (!turn) return 0;
  const code = await runTurnRequest(deps, turn);
  if (code === 0 && turn.keepAlive) {
    try {
      await deps.flushTelemetry!();
    } catch (err) {
      deps.stderr.write(`exec: telemetry flush failed: ${errorMessage(err)}\n`);
      return EXEC_FAILURE_EXIT_CODE;
    }
    // Register release before publishing completion. This is a CLI lifecycle record, not another conversation event or a process-exit notification.
    const released = deps.waitForRelease!();
    deps.stdout.write(`${JSON.stringify({ kind: "exec.completed", exitCode: code })}\n`);
    await released;
  }
  return code;
}

// Release an explicitly retained session through the ordinary app quit path.
export function waitForExecRelease(signals: EventEmitter = process): Promise<void> {
  return new Promise((resolveRelease) => {
    const keepAlive = setInterval(() => {}, 60_000);
    const release = () => {
      clearInterval(keepAlive);
      signals.removeListener("SIGTERM", release);
      signals.removeListener("SIGINT", release);
      resolveRelease();
    };
    signals.once("SIGTERM", release);
    signals.once("SIGINT", release);
  });
}
