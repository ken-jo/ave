import type { ChatInputOrigin } from "../../shared/chat-origin.js";
import { raceWithTimeout } from "../../shared/abortable-deadline.js";
import { containerHolderStopMs } from "../../shared/tool-timeout-policy.js";
import { isUserKeyboardOrigin } from "../../shared/chat-origin.js";
import { stagedOriginForInput } from "../../shared/staged-origins.js";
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

export function initialToolTrustOrigin(inputOrigin: ChatInputOrigin, turnInput: string): ToolTrustOrigin {
  if (
    inputOrigin === "file-content"
    || INLINE_PASTED_TEXT_RE.test(turnInput)
    || turnInput.includes(MCP_RESOURCE_FENCE_OPEN)
  ) {
    return "file-content";
  }
  if (inputOrigin === "agent-message") {
    return "agent-message";
  }
  // Preserve staged-origin provenance through tools; it never becomes keyboard-authored input.
  if (inputOrigin === "surface-user" || inputOrigin === "tailnet-surface" || inputOrigin === "platform-bridge") {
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
  return cleaned.length > 500 ? `${cleaned.slice(0, 499)}…` : cleaned;
}

export function otherPrincipalOf(origin: ToolTrustOrigin, approvalReasonPrefix?: string): boolean {
  return origin === "file-content" || origin === "agent-message" || approvalReasonPrefix !== undefined;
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
    const base = options.permissionContext;
    const trustOrigin = this.#current;
    const pending = executeReplay(use, {
      ...options,
      permissionContext: {
        ...base,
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
 * row. A resumed turn carries the interrupted turn's results in context, so it inherits the memory taint (owner decision 2026-12-21).
 */
export function continuedTurnTookExternalContent(
  messages: readonly GenericMessage[],
  findTool: (name: string) => Tool | undefined,
): boolean {
  const producerOf = toolResultProducerIn(messages);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) continue;
    if (isTurnStartMessage(message)) return false;
    if (message.role === "assistant" && message.toolCalls?.some((call) => callTookExternalContent(call, findTool, producerOf))) return true;
  }
  return false;
}
