import { refreshRemoteControllerBoundToSession, isRemoteControllerBoundToSession } from "../shared/chat-origin.js";
import { currentEffectGateContext } from "../permissions/effect-enforcement.js";
/** Type into the host terminal bound to the requesting pane chat.
 * Seal the target and cwd before approval and refuse changed targets at execution. A host terminal is never reached by fallback: an
 * unavailable bound host refuses. Host commands use the conversation's user-owned surface choice,
 * run under a main-owned control lease, and return only the output their own lease received.
 * Keep shell rules, protected-path floors, and ordinary exfiltration guardrails.
 * Require a fresh empty shell prompt before approval and execution; refuse busy, unmarked, edited, or exited terminals.
 * Accept only one plain command line with no control/invisible text, history expansion, comments, dialect-only syntax, or persistent shell-state changes. */
import { createDynamicTool, type Tool, type ToolPolicyContext } from "./base.js";
import { ToolUnavailableError, type ToolExecutionContext, type ToolExecutionResult } from "./types.js";
import { getWindowTerminalBlockTracker, type TerminalBlockTracker } from "../main/terminal/terminal-blocks.js";
import type { TerminalSessionRef, TerminalSessionInfo } from "../shared/terminal-session.js";
import type { ApprovalMemory, ApprovalMemoryScope } from "../shared/permissions-events.js";
import {
  MAX_TERMINAL_COMMAND_CHARS,
  MAX_TERMINAL_COMMAND_WHITESPACE_RUN,
  isPwshEditorCommand,
  terminalCommandTextProblem,
  type TerminalCommandTextProblem,
} from "../shared/terminal-command-text.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { literalStandalonePowerShellArgv, parsePowerShellCommand } from "../permissions/rules/powershell-exfiltration.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { caseFoldForMatch } from "../permissions/sensitive-paths.js";
import { t } from "../i18n/index.js";
import { authorizedApprovalMemoryScope } from "./approval-memory-context.js";
import { resolveSessionWindow, resolveSessionWindowId, type SessionWindowScopeDeps } from "./session-window-scope.js";
import { fenceTerminalData, hostSpanResult, terminalToolFailure } from "./terminal-read.js";
import { captureShellWorkingDirectoryIdentity, terminalDirectoryChange } from "../permissions/shell-working-directory-identity.js";
import { canonicalizePathForMatch } from "../permissions/sensitive-paths.js";
import type { HostTerminalControlState, TerminalLane } from "../shared/terminal-session.js";
import type { HostTerminalDisclosure } from "../main/terminal/host-terminal-control.js";
import type { typeHostTerminalCommand } from "../main/terminal/pty-manager.js";
import { currentHostTerminalTurn } from "./host-terminal-turn.js";
import { errorMessage } from "../shared/error-message.js";

const TERMINAL_RUN_TOOL_NAME = "terminal_run";

const DEFAULT_WAIT_SECONDS = TOOL_TIMEOUT_POLICY.terminalRunWaitDefaultMs / 1000;
const MAX_WAIT_SECONDS = TOOL_TIMEOUT_POLICY.terminalRunWaitMaxMs / 1000;

/** Check the host shell and its directory against the operating system. */
type VerifyTerminalShell = (
  ref: TerminalSessionRef,
  ownerWindowId: number,
  reportedCwd: string,
) => Promise<{ ok: true; cwd: string } | { ok: false; reason: string; message: string }>;

/** What the audit log keeps when a terminal ran something other than the approved command. */
export interface TerminalCommandMismatch {
  readonly sessionId: string | undefined;
  readonly tabId: string;
  readonly lane: TerminalLane;
  readonly terminalSessionId: string;
  readonly approvedSha256: string;
  readonly ranSha256: string;
}

export interface TerminalRunToolDeps extends SessionWindowScopeDeps {
  /** Main-owned pane binding for the actual requesting conversation, without parent substitution. */
  boundSurface: (windowId: number, hostSessionId: string) => { kind: "terminal" | "browser"; tabId: string } | undefined;
  /** Record, in the audit log, that a terminal ran a different command than approved. */
  auditMismatch: (mismatch: TerminalCommandMismatch) => void;
  /** The user's host terminals, reached only through a pane chat's main-owned binding (pty-manager). */
  host: HostTerminalDeps;
}

export interface HostTerminalDeps {
  /** The live host terminal of a workspace tab (never a side panel mount) in `windowId`. */
  session: (tabId: string, windowId: number) => TerminalSessionInfo | undefined;
  /** Where main's own layout record places the tab; only `workspace` may take agent commands, whatever the renderer's mount says. */
  placement: (windowId: number, tabId: string) => "workspace" | "side-panel" | undefined;
  shellName: (ref: TerminalSessionRef, windowId: number) => string | undefined;
  control: (ref: TerminalSessionRef, windowId: number) => HostTerminalControlState | undefined;
  verifyShell: VerifyTerminalShell;
  typeCommand: (
    ...args: [...Parameters<typeof typeHostTerminalCommand>, scope: HostTerminalCommandScope,
      rules: readonly import("../core-protocol/messages.js").TerminalRuleVersion[] | undefined]
  ) => ReturnType<typeof typeHostTerminalCommand>;
  waitDisclosure: (ref: TerminalSessionRef, windowId: number, sessionId: string, turnId: string, blockId: number, waitMs: number, signal?: AbortSignal) =>
    Promise<HostTerminalDisclosure | undefined>;
}

/** The tools this module created; the only ones the authorization step treats as terminal commands. */
const canonicalTerminalRunTools = new WeakSet<object>();

/** True for a `terminal_run` this module created (never a lookalike registered under the name). */
export function isCanonicalTerminalRunTool(tool: unknown): boolean {
  return typeof tool === "object" && tool !== null && canonicalTerminalRunTools.has(tool);
}

export type HostTerminalCommandScope = Extract<ApprovalMemoryScope, { kind: "terminal-command" }>;

/** The terminal target sealed into a `terminal_run` invocation's approval memory. Every canonical `terminal_run` invocation has
 * one (its `approvalMemoryScope` returns one or refuses the call), so its absence is a pipeline contract violation and throws. */
export function terminalCommandScopeOf(memory: ApprovalMemory | undefined): HostTerminalCommandScope {
  if (memory?.kind !== "key" || memory.scope.kind !== "terminal-command") {
    throw new Error("terminal_run reached authorization without its sealed terminal target");
  }
  return memory.scope;
}

interface TerminalRunInput {
  readonly command: string;
  readonly tabId?: string;
  readonly waitSeconds: number;
}

const TEXT_PROBLEM_MESSAGES: Record<TerminalCommandTextProblem, string> = {
  empty: "command is empty",
  "too-long": `command is longer than ${MAX_TERMINAL_COMMAND_CHARS} characters`,
  "multi-line": "command must be a single line; join steps with && or ; instead of newlines",
  "control-character": "command holds a control character (tab, escape or similar), which the terminal would act on as a key",
  "invisible-character": "command holds an invisible or blank-looking character (a format character, a non-ASCII space, a filler, a combining mark on ASCII), so the approval card would not show what the shell reads",
  "whitespace-run": `command holds more than ${MAX_TERMINAL_COMMAND_WHITESPACE_RUN} whitespace characters in a row, which would push the rest of it out of view`,
  "history-expansion": "command uses shell history expansion (a ! before a word, or a leading ^), which would run text nobody approved; quote or rephrase it",
  comment: "command holds a # comment, which some interactive shells run as text; remove it",
  "shell-divergent": "command uses a construct an interactive zsh and bash run differently (a word starting with =, a zsh parameter flag such as $=x or $+x, nocorrect, noglob, -, repeat, an assignment after command or builtin, a command of redirections alone, or the r/fc history re-run); rephrase it",
  "shell-state": "command would change the shell for the user's later commands (a function definition, an alias, trap, hook, option or key binding, sourced code, an edit or listing of the shell history, or an assignment to a prompt, hook, PATH or IFS variable); terminal_run does not do that",
  "shell-integration": "command refers to the terminal's own shell-integration names (__ave_*), which terminal_run does not expose",
  "shell-introspection": "command would print the shell's own state (prompt expansion with print -P or ${...@P}, the prompt, hook or line-editor variables such as PS1 or PROMPT_COMMAND, a listing of variables or declarations such as export -p or compgen, vared, or print -z/-s); terminal_run does not expose it",
  "unchecked-construct": "command uses a construct terminal_run cannot check (case, declare, typeset, local, let, ((...)), select, coproc, a glob with parentheses such as *(...), which zsh runs as glob qualifiers, a command name taken from a variable, or a parameter expansion with zsh flags or bash indirection such as ${(P)x} or ${!x}); rephrase it with plain commands",
  incomplete: "command is not one complete shell command (an open quote, here-document, trailing operator or backslash), so the shell would wait for more input",
};

/** Validate the input shape and text; throws with the reason (an input error). */
function parseInput(raw: unknown): TerminalRunInput {
  const input = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  for (const key of Object.keys(input)) {
    if (key !== "command" && key !== "tabId" && key !== "waitSeconds") throw new Error(`unknown argument ${JSON.stringify(key)}`);
  }
  if (typeof input.command !== "string") throw new Error("command must be a string");
  const problem = terminalCommandTextProblem(input.command);
  if (problem !== null) throw new Error(TEXT_PROBLEM_MESSAGES[problem]);
  if (input.tabId !== undefined && typeof input.tabId !== "string") throw new Error("tabId must be a string");
  const waitSeconds = input.waitSeconds ?? DEFAULT_WAIT_SECONDS;
  if (!Number.isInteger(waitSeconds) || (waitSeconds as number) < 0 || (waitSeconds as number) > MAX_WAIT_SECONDS) {
    throw new Error(`waitSeconds must be an integer from 0 to ${MAX_WAIT_SECONDS}`);
  }
  return {
    command: input.command,
    ...(input.tabId === undefined ? {} : { tabId: input.tabId as string }),
    waitSeconds: waitSeconds as number,
  };
}

/** How long a call waits for the shell to report starting the typed command, whatever its waitSeconds. */
const BLOCK_START_WAIT_MS = 3_000;

/** The call named a terminal it may not use. Unlike every other target failure, this one is in the arguments. */
class TerminalTargetArgumentError extends Error {}

export function createTerminalRunTool(deps: TerminalRunToolDeps): Tool {
  type HostTarget = {
    windowId: number;
    tabId: string;
    tracker: TerminalBlockTracker;
    session: TerminalSessionInfo;
    sessionId: string;
    turnId: string;
    shell: HostTerminalCommandScope["shell"];
    cwd: string;
    physicalCwd: string;
    cwdDevice: string;
    cwdInode: string;
    controlGeneration: number;
  };

  const notReady = (tabId: string, state: Exclude<ReturnType<TerminalBlockTracker["promptState"]>, "ready">): Error => new Error(
    `terminal ${tabId} is not waiting at an empty prompt: ${state === "not-found-handler" ? t("be_terminalRun.notFoundHandler") : NOT_READY_REASONS[state]}. `
      + "Nothing was typed; the arguments are fine — call again only after the terminal is idle",
  );

  /** The pane chat's own host terminal, from main-owned state only. Any missing piece refuses; it never falls through to another terminal. */
  const resolveHostTarget = async (input: TerminalRunInput, sessionId: string, windowId: number, tabId: string): Promise<HostTarget> => {
    if (input.tabId !== undefined && input.tabId !== tabId) throw new TerminalTargetArgumentError("terminal_run types only into this pane chat's own terminal");
    const turn = currentHostTerminalTurn(sessionId);
    if (turn === undefined) {
      throw new Error("Only a message the user typed in this pane's chat can run a command in its terminal; this turn did not come from the user. Nothing was typed.");
    }
    const session = deps.host.placement(windowId, tabId) === "workspace" ? deps.host.session(tabId, windowId) : undefined;
    if (session?.lane !== "manual") {
      throw new Error("This pane chat's terminal is not available for agent commands (closed, restarting, or shown in the side panel). Nothing was typed.");
    }
    const shellName = deps.host.shellName(session, windowId);
    if (shellName === "pwsh" && process.platform === "win32") {
      if (!isPwshEditorCommand(input.command) || !literalStandalonePowerShellArgv(parsePowerShellCommand(input.command))) {
        throw new Error("Use a single literal command with relative file paths in this PowerShell terminal. Choose Get-Location, Get-Date, Get-ChildItem, Get-Content, Write-Output or Start-Sleep. Nothing was typed.");
      }
    } else if (shellName !== "zsh" && shellName !== "bash") {
      throw new Error(`terminal ${tabId} runs ${JSON.stringify(shellName ?? "an unknown shell")}; agent commands need zsh or bash with shell integration. Nothing was typed.`);
    }
    const tracker = getWindowTerminalBlockTracker(session, windowId);
    if (shellName === "pwsh" && !tracker?.currentPwshEditor()) throw new Error("PowerShell has not confirmed a private PSReadLine editor at this prompt. Nothing was typed.");
    if (!tracker) throw new Error(`terminal ${tabId} is no longer open; nothing was typed`);
    const state = tracker.promptState();
    if (state === "no-shell-integration" || state === "shell-starting") {
      throw new Error(session.integrationUnavailableReason !== undefined
        ? `terminal ${tabId} has no shell integration (${session.integrationUnavailableReason}), so the agent cannot type into it. Nothing was typed.`
        : t("be_terminalRun.hostNoPromptYet", { tabId }));
    }
    if (state !== "ready") throw notReady(tabId, state);
    const control = deps.host.control(session, windowId);
    if (control?.mode !== "available") {
      throw new Error(control?.mode === "agent"
        ? `terminal ${tabId} is still running an earlier approved command; wait for it or ask the user. Nothing was typed.`
        : `the user has control of terminal ${tabId}; they must hand it back before the agent can type. Nothing was typed.`);
    }
    const cwd = tracker.currentCwd();
    if (cwd === null) throw new Error(`terminal ${tabId} has not reported its working directory yet`);
    const verified = await deps.host.verifyShell(session, windowId, cwd);
    if (!verified.ok) throw new Error(`terminal ${tabId} cannot take a command: ${verified.message}. Nothing was typed`);
    const identity = captureShellWorkingDirectoryIdentity(verified.cwd);
    if (!identity) throw new Error(`terminal ${tabId}'s directory could not be identified on disk; nothing was typed`);
    return {
      windowId, tabId, tracker, session, sessionId, turnId: turn.turnId, shell: shellName, cwd,
      physicalCwd: canonicalizePathForMatch(identity.realpath), cwdDevice: identity.dev.toString(), cwdInode: identity.ino.toString(),
      controlGeneration: control.generation,
    };
  };

  /** The host terminal pane bound to this conversation itself (never a parent's), with its window. */
  const boundTerminal = (sessionId: string | undefined): { windowId: number; tabId: string } | undefined => {
    const window = resolveSessionWindow(sessionId, deps);
    const bound = window && sessionId !== undefined ? deps.boundSurface(window.windowId, sessionId) : undefined;
    return window && bound?.kind === "terminal" ? { windowId: window.windowId, tabId: bound.tabId } : undefined;
  };

  const approvalMemoryScope = async (raw: unknown, ctx?: ToolPolicyContext): Promise<ApprovalMemoryScope> => {
    const input = parseInput(raw);
    const sessionId = ctx?.sessionId;
    const bound = boundTerminal(sessionId);
    if (sessionId === undefined || bound === undefined) {
      throw new ToolUnavailableError("terminal_run requires a bound host terminal pane. Use bash or powershell to run a command in this conversation.");
    }
    const target = await resolveHostTarget(input, sessionId, bound.windowId, bound.tabId).catch((err: unknown) => {
      throw err instanceof TerminalTargetArgumentError ? err : new ToolUnavailableError(errorMessage(err), { cause: err });
    });
    return {
      kind: "terminal-command",
      lane: "manual",
      commandSha256: sha256Hex(input.command),
      tabId: target.tabId,
      terminalSessionId: target.session.terminalSessionId,
      sessionId: target.sessionId,
      turnId: target.turnId,
      shell: target.shell,
      cwd: target.cwd,
      physicalCwd: target.physicalCwd,
      cwdDevice: target.cwdDevice,
      cwdInode: target.cwdInode,
      controlGeneration: target.controlGeneration,
      cwdForMatch: caseFoldForMatch(target.physicalCwd),
    };
  };

  /** Revalidate every sealed host field immediately before the first byte; type under the lease; return only the lease's own span. */
  const executeHost = async (input: TerminalRunInput, scope: HostTerminalCommandScope, ctx: ToolExecutionContext): Promise<ToolExecutionResult> => {
    const fail = (message: string): ToolExecutionResult => terminalToolFailure(message);
    const changed = (what: string): ToolExecutionResult => fail(`${what} after approval; nothing was typed. Call terminal_run again.`);
    const sessionId = typeof ctx?.metadata?.sessionId === "string" ? ctx.metadata.sessionId : undefined;
    if (sessionId !== scope.sessionId) return fail("this approval belongs to another conversation; nothing was typed");
    // The approval belongs to the user turn that asked: another turn, or one that is not the user's, cannot spend it.
    const turn = currentHostTerminalTurn(sessionId);
    if (turn === undefined || turn.turnId !== scope.turnId) return fail("this approval belongs to another turn of this conversation; nothing was typed");
    const route = ctx.hostTerminalRoute;
    if (route === undefined) throw new Error("terminal_run reached a host terminal without its sealed execution route");
    const windowId = resolveSessionWindowId(sessionId, deps);
    if (windowId === null) return fail(`terminal ${scope.tabId} is no longer open; nothing was typed`);
    const bound = (): boolean => {
      const surface = deps.boundSurface(windowId, scope.sessionId);
      return surface?.kind === "terminal" && surface.tabId === scope.tabId && deps.host.placement(windowId, scope.tabId) === "workspace";
    };
    if (!bound()) return changed("this conversation is no longer this terminal's pane chat");
    const live = deps.host.session(scope.tabId, windowId);
    if (live?.lane !== "manual" || live.terminalSessionId !== scope.terminalSessionId) return changed(`terminal ${scope.tabId} was replaced, closed or moved to the side panel`);
    if (deps.host.shellName(live, windowId) !== scope.shell) return changed(`terminal ${scope.tabId}'s shell changed`);
    const control = deps.host.control(live, windowId);
    if (control?.mode !== "available" || control.generation !== scope.controlGeneration) return changed(`control of terminal ${scope.tabId} changed`);
    const tracker = getWindowTerminalBlockTracker(live, windowId);
    const directoryChanged = () => terminalDirectoryChange(scope, tracker?.currentCwd());
    const before = directoryChanged();
    if (before !== undefined || !tracker) return changed(before ?? `terminal ${scope.tabId} moved to another directory`);
    const effectCheck = async (): Promise<{ ok: true } | { ok: false; message: string }> => {
      try {
        const gate = currentEffectGateContext();
        const authority = gate?.permissionContext?.remoteControllerAuthority;
        if (!await refreshRemoteControllerBoundToSession(authority, gate?.sessionId)) return { ok: false, message: "remote-controller-revoked" };
        await route.recheck();
        if (!isRemoteControllerBoundToSession(authority, gate?.sessionId)) return { ok: false, message: "remote-controller-revoked" };
      }
      catch (error) { return { ok: false, message: errorMessage(error) }; }
      const moved = directoryChanged();
      if (moved !== undefined) return { ok: false, message: `${moved} while the command was being prepared` };
      const refusal = route.refusal();
      return refusal === undefined ? { ok: true } : { ok: false, message: refusal };
    };
    ctx.abortSignal?.throwIfAborted();
    const typed = await deps.host.typeCommand(live, windowId, {
      requestingSessionId: scope.sessionId, turn, line: input.command, expectedCwd: scope.cwd, bound, effectCheck,
    }, ctx.abortSignal, scope, route.ruleVersions?.());
    if (!typed.ok) {
      if (typed.pasteUncleared) return fail(`no command was sent in terminal ${scope.tabId}: ${typed.message}`);
      if (typed.reason === "effect-refused") {
        let reapprovalPending = false;
        if (typed.abandonedControlGeneration !== undefined && !ctx.abortSignal?.aborted && bound()) {
          const released = deps.host.control(live, windowId);
          if (released?.mode === "available" && released.generation === typed.abandonedControlGeneration) {
            reapprovalPending = route.onLeaseAbandoned(typed.abandonedControlGeneration);
          }
        }
        const guidance = reapprovalPending ? "The host handles reapproval in a separate invocation." : "Call terminal_run again for a fresh decision.";
        return fail(`no command was sent in terminal ${scope.tabId}: ${typed.message} ${guidance}`);
      }
      return fail(t("be_terminalRun.hostCommandNotSubmitted", { tabId: scope.tabId, reason: typed.message }));
    }
    const waitMs = BLOCK_START_WAIT_MS + input.waitSeconds * 1000;
    const span = await deps.host.waitDisclosure(live, windowId, scope.sessionId, scope.turnId, typed.firstBlockId, waitMs, ctx.abortSignal);
    if (span === undefined) throw new Error("Host terminal disclosure is missing for a command its lease typed.");
    const ref = { tabId: scope.tabId, terminalSessionId: scope.terminalSessionId, terminal: "host" as const };
    if (span.interruption === "command-mismatch") {
      const ranCommand = tracker.get(typed.firstBlockId)?.command ?? "";
      deps.auditMismatch({
        sessionId, tabId: scope.tabId, lane: "manual", terminalSessionId: scope.terminalSessionId,
        approvedSha256: sha256Hex(input.command), ranSha256: sha256Hex(ranCommand),
      });
      return { ...fenceTerminalData({ ...ref, typed: true, error: t("be_terminalRun.hostRanDifferentCommand", { tabId: scope.tabId }) }), isError: true };
    }
    return fenceTerminalData({ ...ref, typed: true, ...hostSpanResult(span, scope.tabId, scope.terminalSessionId) });
  };

  const execute = async (raw: unknown, ctx: ToolExecutionContext): Promise<ToolExecutionResult> => {
    let input: TerminalRunInput;
    try {
      input = parseInput(raw);
    } catch (error) {
      return terminalToolFailure((error as Error).message);
    }
    const scope = authorizedApprovalMemoryScope(ctx);
    if (scope?.kind !== "terminal-command" || scope.commandSha256 !== sha256Hex(input.command)
      || (input.tabId !== undefined && input.tabId !== scope.tabId)) {
      return terminalToolFailure("this command was not authorized for a terminal; nothing was typed. Call terminal_run again.");
    }

    if (scope.lane !== "manual") throw new Error("terminal_run received a non-host terminal approval");
    return executeHost(input, scope, ctx);
  };

  const tool = createDynamicTool({
    name: TERMINAL_RUN_TOOL_NAME,
    // Its result is fenced terminal output Ave does not author: memory writes and capture stop for the turn (owner decision 2026-12-21).
    externalContentResult: true,
    description: t("be_terminalRun.toolDescription"),
    source: "builtin",
    category: "shell",
    isReadOnly: () => false,
    jsonSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          maxLength: MAX_TERMINAL_COMMAND_CHARS,
          description: t("be_terminalRun.commandDescription"),
        },
        tabId: { type: "string", description: t("be_terminalRun.tabIdDescription") },
        waitSeconds: {
          type: "integer",
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: t("be_terminalRun.waitSecondsDescription", { defaultWait: DEFAULT_WAIT_SECONDS, maxWait: MAX_WAIT_SECONDS }),
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
    // As for `bash`: the command carries the permission scope, so a bare tool-name allow never covers every command.
    approvalCacheKey: (raw) => sha256Hex(JSON.stringify({ command: parseInput(raw).command })),
    approvalMemoryScope,
    // Offered only where it can run: a conversation with its own bound host terminal pane. Read per request, so a pane bound later shows it next turn.
    offeredInSession: (sessionId) => boundTerminal(sessionId) !== undefined,
    execute,
  });
  canonicalTerminalRunTools.add(tool);
  return tool;
}

const NOT_READY_REASONS: Record<Exclude<ReturnType<TerminalBlockTracker["promptState"]>, "ready">, string> = {
  "no-shell-integration": "its shell reports no command markers, so whether it is at its prompt cannot be told",
  exited: "its shell has exited",
  "command-running": "a command or full-screen program is running in its foreground",
  "between-prompts": "its shell has not shown its next prompt yet",
  "pending-input": "the user is typing at the prompt, pressed a key since it was drawn, or it holds text they typed and have not run",
  "no-bracketed-paste": "its shell does not take bracketed paste, so typed text could be read as keys; terminal_run needs zsh 5.1 or bash 4.4 or later, and zsh without a right-hand prompt (RPROMPT)",
  "vi-editing-mode": "its shell uses vi key bindings, where typed text can be read as editing commands; terminal_run needs emacs key bindings",
  "not-found-handler": "command-not-found handler",
  "shell-starting": "its shell is still starting and has not finished its first prompt; retry in a moment",
  "no-prompt-end-marker": "its shell does not mark the end of its prompt (fish), so whether the user is typing there cannot be told; terminal_run needs zsh or bash",
};
