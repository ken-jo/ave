import type { ChatInputOrigin } from "../../shared/chat-origin.js";
import { boundedReviewIntent } from "../../permissions/reviewer/review-intent.js";
import { raceWithTimeout } from "../../shared/abortable-deadline.js";
import { containerHolderStopMs } from "../../shared/tool-timeout-policy.js";
import { isOwnComputerJob, isOwnersConnection, isRemoteConnection, isRemoteUserOrigin, isUntaintedToolTrustOrigin, isUserKeyboardOrigin, type RemoteControllerAuthority } from "../../shared/chat-origin.js";
import { isIssuedUnattendedTurnAuthority, type ApprovalSurface } from "../../shared/authorization-required.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { nobodyToAsk, startedOnCommandLine, type TurnStart } from "../../shared/turn-start.js";
import type { RunTurnOptions } from "./types.js";
import { isStagedTurnSource, parseStagedEnvelope, stagedOriginForInput } from "../../shared/staged-origins.js";
import type { MemoryCaptureTaintReason } from "../../memory/memory-capture-service.js";
import { MCP_RESOURCE_FENCE_OPEN } from "../../shared/mcp-resource-bounds.js";
import type { ToolTrustOrigin } from "../../tools/types.js";
import type { RationaleEligibilityProvenance } from "../../tools/pipeline/rationale-control.js";
import type { ExecuteOptions, ToolPermissionContext, ToolResult, ToolUseBlock } from "../../tools/executor-contract.js";
import type { Tool } from "../../tools/base.js";
import { isTurnStartMessage, toolResultRowsWithId, type GenericMessage } from "../llm/types.js";

// Derive taint from pasted and fenced resource material after replay folds attachments into text.
// Otherwise server-authored content enters the untainted reviewer and cache partition.
const INLINE_PASTED_TEXT_RE = /(^|\n)-{5} Pasted text #\d+ \(\d+ lines\) -{5}\n/;

const FILE_CONTENT_RESULT_TOOLS = new Set([
  "read_file",
  "grep_files",
]);

function holdsFencedText(text: string): boolean {
  return INLINE_PASTED_TEXT_RE.test(text) || text.includes(MCP_RESOURCE_FENCE_OPEN);
}

export function initialToolTrustOrigin(inputOrigin: ChatInputOrigin, turnInput: string): ToolTrustOrigin {
  if (inputOrigin === "file-content" || holdsFencedText(turnInput)) {
    return "file-content";
  }
  if (inputOrigin === "agent-message") {
    return "agent-message";
  }
  // Preserve staged-origin provenance through tools; it never becomes keyboard-authored input.
  if (inputOrigin === "surface-user" || isRemoteUserOrigin(inputOrigin)) {
    return inputOrigin;
  }
  // Resolve registered origins centrally so newly added kinds cannot default to untainted arguments.
  if (stagedOriginForInput(inputOrigin)) {
    return inputOrigin as ToolTrustOrigin;
  }
  return "llm-tool-arg";
}

/** A turn with attachments starts as file-content; otherwise the origin and input decide. */
export function turnStartToolTrustOrigin(
  inputOrigin: ChatInputOrigin,
  turnInput: string,
  attachments: readonly unknown[],
): ToolTrustOrigin {
  return attachments.length > 0 ? "file-content" : initialToolTrustOrigin(inputOrigin, turnInput);
}

/** The one place that says who started a turn and who can answer in it, from what its starter handed in. `runTurn` refuses a starter whose proof does not hold. */
export function turnStartOf({ sessionId, subagent, host, options }: {
  sessionId: string; subagent: boolean; host: { headless?: boolean; approvalSurface?: ApprovalSurface };
  options: Pick<RunTurnOptions, "unattendedAuthority" | "routineScope" | "watchedSchedule"> | undefined;
}): TurnStart {
  const around = turnExtensionPolicyContext.getStore();
  const commandLine = options?.unattendedAuthority !== undefined || subagent && startedOnCommandLine(around?.start);
  // Only the host's wake of an open chat gives a scope; a run with nobody there is named by its session.
  const schedule = options?.routineScope !== undefined || around?.routineProjectApprovalSessionId === sessionId;
  return Object.freeze({
    startedBy: commandLine ? "command-line" : schedule ? "schedule" : "message",
    answers: commandLine || around?.withholdSessionAuthority === true ? "window" : nobodyToAsk(host) ? "nobody"
      : schedule && options?.watchedSchedule !== true ? "window" : "person",
    ...(isIssuedUnattendedTurnAuthority(options?.unattendedAuthority) && options.unattendedAuthority.commandLineAllow ? { commandLineAllow: true as const } : {}),
  });
}

export function rationaleProvenanceFor(
  startedFromUserKeyboard: boolean,
  current: ToolTrustOrigin,
): RationaleEligibilityProvenance {
  const taint = current === "llm-tool-arg" || current === "user-keyboard"
    ? "none"
    : current;
  return { startedFromUserKeyboard, taint };
}

export function summarizePermissionUserIntent(
  inputOrigin: ChatInputOrigin,
  turnInput: string,
): string | undefined {
  if (!isUserKeyboardOrigin(inputOrigin) && inputOrigin !== "queue-auto") {
    return undefined;
  }
  const cleaned = turnInput
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.startsWith("/")) return undefined;
  return boundedReviewIntent(cleaned);
}

export function otherPrincipalOf(origin: ToolTrustOrigin, approvalReasonPrefix?: string): boolean {
  return origin === "file-content" || origin === "agent-message" || approvalReasonPrefix !== undefined;
}

/**
 * Rule "Work after reading" (docs/architecture/permission-decision-tree.md): the one place that says a turn the user sent, here or as a job from
 * their own computer, has no
 * other principal in it than the content its own built-in file reads returned. Pasted text and attachments make the turn start
 * tainted. Web and extension results count when their tool ran: a call the host refused first brought nothing in. The memory rule still counts it.
 */
export function onlyFileReadsAddedContent(turn: PersonsTurn & {
  startTrustOrigin: ToolTrustOrigin;
  trustOrigin: ToolTrustOrigin;
  taintReasons: ReadonlySet<MemoryCaptureTaintReason>;
  /** Web or extension content, saved memory, a command that contacted a host or ran without isolation, or such content in a turn this one resumes. */
  tookOtherContent: boolean;
}): boolean {
  const helps = isHelpersTurn(turn);
  return (helps || isPersonsTurn(turn)) && isUntaintedToolTrustOrigin(turn.startTrustOrigin === "queue-auto" ? "llm-tool-arg" : turn.startTrustOrigin)
    && turn.trustOrigin === "file-content"
    && [...turn.taintReasons].every((reason) => reason === "external-tool-result" || (helps || turn.inputOrigin === "queue-auto") && reason === "non-keyboard-origin") && !turn.tookOtherContent;
}

/**
 * Whether what the person allowed for the conversation still holds in this turn, whatever files, pages or extensions it read (owner decision
 * 2026-12-24). Not in a turn another agent, a phone or a job started, nor once an agent's message is in it.
 */
export function conversationAnswersHold(turn: PersonsTurn & {
  trustOrigin: ToolTrustOrigin;
}): boolean {
  const afar = turn.remoteControllerAuthority;
  return (isHelpersTurn(turn) || isPersonsTurn(turn)) && (afar === undefined || isRemoteConnection(afar)) && turn.trustOrigin !== "agent-message";
}

interface PersonsTurn {
  inputOrigin: ChatInputOrigin;
  keyboardVerified: boolean;
  /** A run under owner-away or routine authority, or the turn of a sub-agent that is not itself such a job. */
  delegated: boolean;
  /** A sub-agent that such a turn started works for the same conversation. */
  helper: boolean;
  /** The host woke the conversation with the report of its own helper, which took in nothing but files (owner decision 2026-12-25), or with the
   * task of a schedule whose chat a window showed at the start (owner decision 2027-01-01). */
  wokenForPerson?: boolean;
  remoteControllerAuthority: RemoteControllerAuthority | undefined;
  approvalReasonPrefix: string | undefined;
  stagedOrigin: string | null;
}

function isHelpersTurn(turn: PersonsTurn): boolean {
  return turn.helper && turn.inputOrigin === "llm-tool-arg" && turn.remoteControllerAuthority === undefined
    && turn.approvalReasonPrefix === undefined && !isStagedTurnSource(turn.stagedOrigin);
}

function isPersonsTurn(turn: PersonsTurn): boolean {
  // The user wrote the job on another of their computers, or sent the turn over their own connection; any other remote controller keeps the floor.
  const ownComputer = isOwnComputerJob(turn.remoteControllerAuthority) || isOwnersConnection(turn.remoteControllerAuthority);
  // A queued message is the user's own and carries no fresh keyboard proof.
  return (turn.keyboardVerified || turn.inputOrigin === "queue-auto" || ownComputer || turn.wokenForPerson === true) && !turn.delegated && (turn.remoteControllerAuthority === undefined || ownComputer)
    && turn.approvalReasonPrefix === undefined && !isStagedTurnSource(turn.stagedOrigin);
}

/**
 * Rule "Reading in Allow mode" (same file): whether what the turn's own built-in file reads returned is the only thing that makes it another
 * principal's, whoever started it and whether or not a person is here. Command output does not count: it raises no floor without a read either.
 */
export function floorComesFromFileReads(turn: Pick<Parameters<typeof onlyFileReadsAddedContent>[0],
  "startTrustOrigin" | "trustOrigin" | "approvalReasonPrefix" | "stagedOrigin" | "taintReasons"> & {
  /** The turn resumes one that began with, was sent or took in content of another principal. */
  resumesOtherInput: boolean;
  /** A web or extension call ran in this turn. */
  tookExternalContent: boolean;
}): boolean {
  return turn.trustOrigin === "file-content" && !otherPrincipalOf(turn.startTrustOrigin, turn.approvalReasonPrefix)
    && !isStagedTurnSource(turn.stagedOrigin) && !turn.resumesOtherInput && !turn.tookExternalContent
    // The memory rule marks a web or extension call the host refused too; `tookExternalContent` counts only those that ran.
    && [...turn.taintReasons].every((reason) => reason === "non-keyboard-origin" || reason === "external-tool-result");
}

/**
 * Rule "Files of a schedule" (same file): whether the task of its schedule woke this conversation and no other agent, app or suggestion speaks in
 * the turn. What the run reads, files, pages or extension answers, does not count.
 */
export function onlyScheduleSpeaks(turn: {
  wokenBySchedule: boolean;
  /** Another agent's message joined the turn. */
  agentMessageJoined: boolean;
  approvalReasonPrefix: string | undefined;
  stagedOrigin: string | null;
  taintReasons: ReadonlySet<MemoryCaptureTaintReason>;
}): boolean {
  return turn.wokenBySchedule && !turn.agentMessageJoined && turn.approvalReasonPrefix === undefined && !isStagedTurnSource(turn.stagedOrigin)
    && [...turn.taintReasons].every((reason) => reason === "non-keyboard-origin" || reason === "external-tool-result");
}

const MEMORY_CONTENT_TOOLS = new Set(["memory_search", "memory_read"]);
const COMMAND_TOOLS = new Set(["bash", "powershell", "bash_output"]);

/** The rows of the turn at the end of the history, with the interrupted turns it resumes. */
function continuedTurnRows(messages: readonly GenericMessage[]): readonly GenericMessage[] {
  return messages.slice(Math.max(0, messages.findLastIndex((message) => isTurnStartMessage(message) && message.meta?.resumesInterruptedTurn !== true)));
}

/** Whether the running turn, with the interrupted turns it resumes, called a tool that returns saved memory. */
export function turnTookMemoryContent(messages: readonly GenericMessage[]): boolean {
  return continuedTurnRows(messages).some((message) => message.role === "assistant" && message.toolCalls?.some((call) => MEMORY_CONTENT_TOOLS.has(call.name)) === true);
}

/** Whether a user-role row holds only what the user typed or a fixed text of the host. */
function isUserOrHostRow({ content, meta }: Extract<GenericMessage, { role: "user" }>): boolean {
  if (meta?.resumesInterruptedTurn || meta?.reasoningNudge || meta?.hostInputKind === "stop-hook-feedback") return true;
  if (meta?.compactBoundary || meta?.hostInputKind || meta?.importedTrigger || meta?.withinTurn && !meta.userGuidance) return false;
  return typeof content === "string" && parseStagedEnvelope(content) === null && !holdsFencedText(content);
}

/**
 * For "Work after reading": whether the interrupted turns a resumed turn continues held content of another principal in their input.
 * No row records what a command contacted, so a command counts, and so does a start that compaction removed.
 */
export function continuedTurnHeldOtherContent(messages: readonly GenericMessage[]): boolean {
  return continuedTurnHeldOtherInput(messages) || continuedTurnRows(messages).some((message) =>
    message.role === "assistant" && message.toolCalls?.some((call) => COMMAND_TOOLS.has(call.name)) === true);
}

/** Whether the interrupted turns a resumed turn continues began with, or were sent, text of another principal; so does a start that is gone. */
export function continuedTurnHeldOtherInput(messages: readonly GenericMessage[]): boolean {
  const rows = continuedTurnRows(messages);
  return rows[0] === undefined || !isTurnStartMessage(rows[0]) || rows[0].meta?.resumesInterruptedTurn === true
    || rows.some((message) => message.role === "user" && !isUserOrHostRow(message));
}

const hostRunResults = new WeakMap<ToolResult, { use: ToolUseBlock; origin: ToolTrustOrigin }>();

/** Only host decoration preserves evidence, bound to the same invocation even if ids repeat. */
export function decorateToolResult(result: ToolResult, changes: Pick<ToolResult, "content" | "is_error">): ToolResult {
  if (!("trustOriginAfter" in result)) return { ...result, ...changes };
  const evidence = hostRunResults.get(result);
  const { trustOriginAfter: _untrusted, ...rest } = result;
  if (!evidence) return { ...rest, ...changes };
  const decorated = { ...rest, ...changes, trustOriginAfter: evidence.origin };
  hostRunResults.set(decorated, evidence);
  return decorated;
}

export function nextToolTrustOrigin(
  current: ToolTrustOrigin,
  toolUses: readonly ToolUseBlock[],
  toolResults: readonly ToolResult[],
): ToolTrustOrigin {
  if (current === "agent-message") return current;
  const successful = new Set<string>();
  let next = current;
  for (const result of toolResults) {
    if (!result.is_error) successful.add(result.tool_use_id);
    // A command that fails may still have printed the secret.
    if (result.readSecretFile) next = "file-content";
    // A failed script can still contain completed reads. Only their host evidence survives the error.
    const evidence = hostRunResults.get(result);
    if (!evidence || evidence.use.id !== result.tool_use_id || !toolUses.includes(evidence.use)) continue;
    // Agent messages never qualify for the file-only project read exemption.
    if (evidence.origin === "agent-message") return "agent-message";
    if (evidence.origin === "file-content") next = "file-content";
  }
  return toolUses.some(use => successful.has(use.id) && FILE_CONTENT_RESULT_TOOLS.has(use.name))
    ? "file-content"
    : next;
}

type ReplayOptions = ExecuteOptions & { permissionContext: ToolPermissionContext };

/** One per script. Each call sees only the results already delivered when it starts. */
export class RunTrustCell {
  #current: ToolTrustOrigin;
  readonly #pending = new Set<{ name: string; result: Promise<ToolResult> }>();

  constructor(origin: ToolTrustOrigin) {
    this.#current = origin;
  }

  get current(): ToolTrustOrigin {
    return this.#current;
  }

  async replay(
    use: ToolUseBlock,
    options: ReplayOptions,
    executeReplay: (use: ToolUseBlock, options: ReplayOptions) => Promise<ToolResult>,
  ): Promise<ToolResult> {
    // A script's calls may include pages and extensions, so what it reads is never "file reads only".
    const { onlyFileReads: _onlyFileReads, readInPersonsTurn: _readInPersonsTurn, floorFromFileReads: _floorFromFileReads, ...base } = options.permissionContext;
    const trustOrigin = this.#current;
    const pending = executeReplay(use, {
      ...options,
      permissionContext: {
        ...base,
        ...(base.conversationAnswers && { conversationAnswers: { ...base.conversationAnswers, onlyFileReads: false, fileContent: trustOrigin === "file-content" ? "other" as const : undefined } }),
        trustOrigin,
        // The caller already decided the initial principal. Derive new evidence only after an inner advance.
        otherPrincipal: base.otherPrincipal === true || options.approvalReasonPrefix !== undefined ||
          (trustOrigin !== base.trustOrigin && otherPrincipalOf(trustOrigin)),
        ...(base.rationaleProvenance && {
          rationaleProvenance: rationaleProvenanceFor(base.rationaleProvenance.startedFromUserKeyboard, trustOrigin),
        }),
      },
    });
    const call = { name: use.name, result: pending };
    this.#pending.add(call);
    try {
      const result = await pending;
      // A sibling may have advanced while this call was in flight. Merge before the child can see the result.
      this.#current = nextToolTrustOrigin(this.#current, [use], [result]);
      return result;
    } finally {
      this.#pending.delete(call);
    }
  }

  /** Wait only for evidence when interruption wins. A returned handler already spent its stop budget. */
  async finish({ handlerPending }: { handlerPending: boolean }): Promise<void> {
    if (this.#pending.size === 0) return;
    if (handlerPending) {
      const deadline = new Error("Run evidence drain expired");
      try {
        const results = Array.from(this.#pending, call => call.result);
        await raceWithTimeout(Promise.allSettled(results), containerHolderStopMs(), () => deadline);
        return;
      } catch (error) {
        if (error !== deadline) throw error;
      }
    }
    // Only a file source still pending at the deadline may have read local content without reporting it.
    if (this.#current !== "agent-message" && [...this.#pending].some(call => FILE_CONTENT_RESULT_TOOLS.has(call.name))) {
      this.#current = "file-content";
    }
  }

  markResult(result: ToolResult, use: ToolUseBlock): ToolResult {
    const marked = { ...result, trustOriginAfter: this.#current };
    hostRunResults.set(marked, { use, origin: this.#current });
    return marked;
  }
}

/**
 * Whether a tool's result is content Ave does not author (owner decision 2026-12-21, after Codex
 * `memories.disable_on_external_context`): every MCP and plugin tool, a builtin that reaches a model-chosen external URL (web search,
 * web fetch, the browser tools), a builtin surfacing MCP server data, and a builtin that declares an external-content result. A name
 * the registry does not know is treated as external, so a tool that cannot be classified never leaves memory writable. Local
 * builtins (file reads, edits, shells) are not external here: shell network access passes its own egress approval.
 */
export function isExternalContentTool(tool: Pick<Tool, "source" | "arbitraryEgress" | "requiresMcpScope" | "externalContentResult"> | undefined): boolean {
  if (tool === undefined || tool.source !== "builtin") return true;
  return tool.arbitraryEgress === true || tool.requiresMcpScope === true || tool.externalContentResult === true;
}

/**
 * Whether this round called an external-content tool. Every call counts, an error or refused one included: an error body can be the
 * server's text too, and failing closed here costs only a memory write the user can ask for in a fresh turn.
 */
export function roundTookExternalContent(
  toolUses: readonly ToolUseBlock[],
  findTool: (name: string) => Tool | undefined,
  producerOf: ToolResultProducer,
): boolean {
  return toolUses.some((toolUse) => callTookExternalContent(toolUse, findTool, producerOf));
}

/** The names recorded on every session tool result with this id (undefined where a row names none); empty when there is none. */
export type ToolResultProducer = (toolUseId: string) => ReadonlyArray<string | undefined>;

/**
 * Whether one call brings external content into the turn. A call that re-reads an earlier tool result (`rereadsToolResult`) is as
 * external as that result's producer. Ids can repeat, so every row with the id counts: the call is external when any of them came
 * from an external tool or another re-reader, names no producer, or when no row exists.
 */
function callTookExternalContent(
  call: { name: string; input?: Record<string, unknown> },
  findTool: (name: string) => Tool | undefined,
  producerOf: ToolResultProducer,
): boolean {
  const tool = findTool(call.name);
  if (tool?.source !== "builtin" || tool.rereadsToolResult !== true) return isExternalContentTool(tool);
  const toolUseId = call.input?.toolUseId;
  const producers = typeof toolUseId === "string" ? producerOf(toolUseId) : [];
  if (producers.length === 0) return true;
  return producers.some((name) => {
    if (name === undefined) return true;
    const producer = findTool(name);
    return producer?.rereadsToolResult === true || isExternalContentTool(producer);
  });
}

/** Which switch of the safety filter an outside result belongs to. A re-read of an earlier result belongs to its producer. */
export function externalSourceOf(
  call: { name: string; input?: Record<string, unknown> },
  findTool: (name: string) => Tool | undefined,
  producerOf: ToolResultProducer,
): "web" | "extensions" | undefined {
  if (!callTookExternalContent(call, findTool, producerOf)) return undefined;
  const tool = findTool(call.name);
  const isWeb = (candidate: Tool | undefined): boolean => candidate?.source === "builtin" && candidate.arbitraryEgress === true;
  const isLocal = (candidate: Tool | undefined): boolean => candidate?.source === "builtin" && candidate.externalContentResult === true;
  const producers = tool?.source === "builtin" && tool.rereadsToolResult === true && typeof call.input?.toolUseId === "string"
    ? producerOf(call.input.toolUseId).map((name) => name === undefined ? undefined : findTool(name)) : [tool];
  // Reports of agents were filtered where they read; terminals, skills and agents are neither a page nor a server.
  if (producers.length > 0 && producers.every((producer) => isLocal(producer) && !isWeb(producer))) return undefined;
  return producers.some(isWeb) ? "web" : "extensions";
}

/** The producer lookup over a session history, through the same row lookup the chunk reader uses. */
export function toolResultProducerIn(messages: readonly GenericMessage[]): ToolResultProducer {
  return (toolUseId) => toolResultRowsWithId(messages, toolUseId).map((row) => row.toolName);
}

/**
 * Whether what came before the running turn may hold outside content: an external-content call or an attachment in any earlier turn, or
 * a summary, which no longer tells. The running turn has its own record. No permission and no memory rule reads this.
 */
export function earlierTurnsMayHoldOutsideContent(
  messages: readonly GenericMessage[],
  findTool: (name: string) => Tool | undefined,
): boolean {
  if (messages.some((message) => message.meta?.compactBoundary === true)) return true;
  const producerOf = toolResultProducerIn(messages);
  return messages.slice(0, Math.max(0, messages.findLastIndex(isTurnStartMessage))).some((message) =>
    message.role === "assistant" ? message.toolCalls?.some((call) => callTookExternalContent(call, findTool, producerOf)) === true
      : message.role === "user" && Array.isArray(message.content));
}

/**
 * Whether the turn a resumed turn continues already called an external-content tool: the assistant rows after the last turn-start
 * row that does not itself resume a turn. A resumed turn carries the interrupted turn's results in context, so it inherits the memory taint (owner decision 2026-12-21).
 */
export function continuedTurnTookExternalContent(
  messages: readonly GenericMessage[],
  findTool: (name: string) => Tool | undefined,
): boolean {
  const producerOf = toolResultProducerIn(messages);
  return continuedTurnRows(messages).some((message) =>
    message.role === "assistant" && message.toolCalls?.some((call) => callTookExternalContent(call, findTool, producerOf)) === true);
}
