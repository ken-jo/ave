import type { CustomProviderWire } from "../../shared/custom-provider.js";





// ─── Vendor ─────────────────────────────────────────

// Single source of truth for the vendor union lives in
// `src/shared/llm-vendor-defaults.ts` — that's the same module the
// settings store uses to validate `provider` at IPC boundaries. We
// re-export here so existing engine-side callers keep their import
// path while the type definition cannot drift between modules.
import type { RequestGenerationControls, RunModelSettings } from "../../shared/run-model-settings.js";
import type { OutputCeilingSource, RouteModelCapabilities } from "../../shared/context-budget.js";
import type { ModelUsageSegment, ServedRouteEvidence } from "../../shared/model-pricing.js";
import {
  type LLMVendor } from "../../shared/llm-vendor-defaults.js";
import type { MarketplaceInstalledProviderPreset } from "../../shared/marketplace-package-assets.js";
import { serializeUserContentForEstimation } from "../../shared/multimodal-token-estimate.js";
import type {
  SubscriptionChatRuntimeSelection,
  SubscriptionContextReport,
  SubscriptionUsageTelemetry,
} from "../../shared/subscription-runtime.js";
import type { ToolCategory, ToolResultImage, ToolSource } from "../../tools/types.js";
import type { ProviderErrorDiagnostics } from "./provider-error-diagnostics.js";
import type { RetiredModelProbe } from "./model-wire-gate.js";
import type { RiskLevel } from "../../shared/permission-review-status.js";
export type { LLMVendor };
export { isLLMVendor } from "../../shared/llm-vendor-defaults.js";

/**
 * Optional per-message metadata for lifecycle bookkeeping (auto-compact, mark-stale,
 * boundary markers, etc.). All fields optional so existing callers remain unaffected.
 */
export interface MessageMeta {
  /** Host-owned foreground output reference; never a caller-supplied path. */
  outputArtifact?: import("../../shared/tool-output-artifact.js").ToolOutputArtifactInfo;
  /** Missing or invalid stored capture reference; no source recovery claim. */
  outputArtifactUnavailable?: true;
  /**
   * User-visible text for this message. The stored `content` may include
   * routing/provenance wrappers that are prompt-bearing but must not be
   * replayed as the user's own visible bubble.
   */
  displayText?: string;
  /**
   * The turn carrying this assistant message was aborted by the user before it
   * finished. Display state, not prose: the renderer shows it as a badge, so
   * the marker never contaminates the text that is replayed to the model.
   */
  interrupted?: boolean;
  /**
   * Why an interrupted row stopped, when it was not the user's Stop: the app
   * quit, crashed, or was killed mid-turn (`host-exit`). Rows recovered from a
   * crashed turn and rows of a turn aborted by a graceful quit carry it; the
   * renderer offers Continue for a session whose last turn ended this way.
   */
  interruptedBy?: "host-exit";
  /**
   * User row written by Continue after a host-exit interruption. Its content is
   * the host's resume instruction, so it never becomes the session's title.
   */
  resumesInterruptedTurn?: true;
  /** User guidance delivered within an existing host turn. */
  steering?: true;
  /** Host-minted nonce for rollbackable injected rows across history cloning. */
  hostInjectionId?: string;
  /**
   * A host-injected row of a turn that failed or was stopped after a request carrying it was sent. The model has seen it,
   * so it stays in history (the next request repeats the last one); a row that was never sent is removed instead.
   */
  failedTurn?: true;
  /** Local mailbox entries already carried by this retained, failed sub-agent guidance row. */
  resumeGuidanceReceipts?: readonly string[];
  /**
   * What a host-injected user row is, stamped where it is written, so a reload renders it as the live view did:
   * `guidance` (queued or initial guidance, hook context), `agent-message` (the input of a turn an agent started), or
   * `stop-hook-feedback` (a stop hook's reason the turn continues with; never shown in the transcript).
   */
  hostInputKind?: "guidance" | "agent-message" | "stop-hook-feedback";
  /** The guidance came from a hook of the person's own settings. */
  ownHook?: true;
  /** The host goes on with the goal of the chat. Shown like an agent's message, and not summarized as typed; nothing else reads it. */
  continuesGoal?: true;
  /**
   * The host's re-prompt after a round that ended with reasoning only. It is
   * stored so later requests repeat it; it is not the user's words, so the
   * transcript does not show it and turn context never attaches to it.
   */
  reasoningNudge?: true;
  /**
   * A user-role row the host added inside a running turn, after the turn's own
   * start row: guidance, hook context, stop-hook feedback, the re-prompt. Retry
   * finds the turn's start row by skipping these, never by crossing a turn.
   * Rows written before this field existed lack it and read as turn starts.
   */
  withinTurn?: true;
  /**
   * An in-turn row holding only the keyboard-verified composer guide, the
   * user's own words. Retry re-sends its content with the turn's own message;
   * other in-turn rows, a composer-queue flush included, are not re-sent.
   */
  userGuidance?: true;
  /** The person typed or pasted this row's text (`displayText`, or the first text of `content`) on this computer. */
  typedByUser?: true;
  /** The parts of this row a person typed, where the row holds other text too. */
  typedText?: readonly string[];
  /** This row starts with the preview (`shown` characters) of a longer message; the whole text is this file of the conversation's own `truncated` folder. */
  archivedText?: { file: string; sha256: string; shown: number; typed?: true };
  /** On a compaction boundary: the person's messages it covers, oldest first, as `content` shows them. */
  keptMessages?: Array<{ text: string; left?: { at: number; characters: number } }>;
  /**
   * Durable identity of ONE history row, minted where the row is created.
   *
   * Why this exists rather than an index: a row's position is not stable.
   * Compaction rewrites the prefix, so every index a surface captured earlier
   * silently points at a different row afterwards. Renderer-facing actions that
   * address a past message (rewind, edit-and-resend, fork) therefore carry this
   * id, and the host resolves the row by it — one rule, one implementation, and
   * a row that has been compacted away resolves to nothing instead of to its
   * neighbour.
   */
  messageId?: string;
  /** Structured provenance for plugin/proactive imported trigger turns. */
  importedTrigger?: {
    sessionId: string;
    source: string;
    prompt: string;
    summary: string;
    toolCallCount: number;
    importedAt: string;
  };
  /** Renderer display metadata for tool_result replay parity. */
  toolDisplay?: {
    durationMs?: number;
    source?: ToolSource;
    category?: ToolCategory;
    pluginId?: string;
    mcpServerId?: string;
    uiPayload?: import("../../mcp/types.js").McpUiPayload;
    /** What the safety filter says about the result, for the person only. */
    safetyFilter?: import("../../shared/safety-filter.js").SafetyFilterMark;
    /** Stopped by the user mid-flight — a deliberate halt, not a failure. */
    cancelled?: boolean;
  };
  /**
   * Final permission review verdict for the tool call this result answers.
   * Carried on the tool_result message so a reloaded transcript shows the same
   * verdict on the same tool row that the live stream showed.
   */
  permissionReview?: {
    status: import("../../shared/permission-review-status.js").PermissionReviewStatus;
    verdictLevel?: RiskLevel;
    reason?: string;
  };



  compactedAt?: string;
  /**
   * On an assistant row: its signed thinking is no longer sent. A model with preserved thinking binds each thinking block
   * to everything before it, so once the host rewrites an earlier row (the turn-start tool-result clear, the turn-boundary
   * image placeholder), the blocks after that row fail the provider's prefix check. Leaving out the newest blocks is
   * allowed; the row's text and tool calls stay.
   */
  replayedThinkingWithheld?: true;
  /**
   * On a read_file result: it stands in for an unchanged re-read and names this earlier read_file result (its toolUseId)
   * as still showing the text. Set by the loop from what read_file recorded, never from the text.
   */
  readPointerTo?: string;
  /**
   * The tool result carried an image when it was appended. Once the image is gone (the turn boundary, or a reload,
   * which never stores image bytes), the wire sends a text placeholder in its place, the same either way.
   */
  imageShown?: true;
  /** On a saved tool result: its image was still being sent when the row was saved, and image bytes are never saved. The
   * next restore stops sending the signed thinking after the row, which was produced with the image, and drops the mark. */
  imageNotSaved?: true;
  /**
   * How many of this user row's leading images the request sends as the text placeholder instead, because the
   * request reached its image bound. Metadata only: the row keeps its parts, the projection replaces them.
   */
  withheldImages?: number;
  /**
   * The row is projected into the request from records outside the history
   * (stored schedule runs); it is never appended to history.
   */
  requestOnly?: true;
  /** A user-role row that holds only text the host adds to a request, so it is never the message to answer. */
  hostText?: true;
  /** Identity of a stored schedule run projected into a provider request. */
  scheduleRunId?: string;
  /** On a compaction boundary from a session that used the former rolling window: the last run that window left out. */
  omittedScheduleRunsThrough?: string;
  /**
   * Host-written text sent after this row (turn context, a progress
   * notification, skill memory, browser hand-back). The round normally writes
   * it before sending; browser hand-back parts commit after a provider response.
   * Later requests replay committed parts. It lives in metadata, so the
   * transcript, titles and quote evidence see only what the row's author wrote.
   * On a user row the texts follow its own parts; after any other row they form
   * one host user row. See projectHostParts.
   */
  hostParts?: string[];
  /** Registry identities of browser hand-back notices stored in hostParts. */
  browserHandbackNoticeIds?: string[];
  /**
   * The value of each turn-context item this row's hostParts emitted, by item
   * key. A later turn emits an item only when it differs from the latest copy
   * still in history, so a compacted-away copy is emitted again.
   */
  hostContextState?: Record<string, string>;
  /**
   * SHA-256 of the system prompt and tool definitions a request ending on this row was sent with, written when it differs from the latest
   * one in history. A resumed session compares its first request against it.
   */
  systemPromptSha256?: string;
  /** Compact boundary marker (idempotency + revert anchor) */
  compactBoundary?: boolean;
  /** Schedule run IDs supplied to this recap or carried forward from an earlier recap. */
  compactedScheduleRunIds?: string[];
  /** Addresses of this computer (`host port`) that the user wrote in this message, or in the messages this summary stands for, and the conversation it was sent in. */
  typedOwnAddresses?: { sessionId: string; addresses: string[] };

  removedCount?: number;
  /** Compact boundary #N in the numbered checkpoint chain. */
  compactNum?: number;

  lock?: boolean;



  serializedStub?: boolean;



  systemNotice?: "context-error" | "stream-error" | "interrupted";
  /**
   * Directory instruction files appended to this tool_result on first touch
   * (`engine/turn/directory-instructions.ts`): each file's project-relative
   * path and the bytes its block added. A file counts as attached only while
   * a row naming it still reaches the provider, so compaction that drops or
   * stubs the row lets the next touch attach it again.
   */
  directoryInstructions?: { source: string; bytes: number }[];
  /**
   * Tool-result generic size cap marker (Issue #902).
   *
   * Set by `ConversationHistory.append`/`restore` on tool_result messages
   * whose raw content exceeds the history's cap: the model round's `toolResultTokenCap`, between
   * `MIN_TOOL_RESULT_TOKENS` and `MAX_TOOL_RESULT_TOKENS` (shared/tool-result-trim.ts). The in-memory
   * `content` stays raw verbatim; this field records the original size so
   * provider serialization can substitute a stub and session persistence can
   * keep the raw payload in a file-backed artifact.
   *
   * Why a separate marker from `compactedAt`: compactedAt means "the LLM
   * summarized this turn"; truncated means "host enforced a per-result
   * size cap because a single tool returned an outsized payload that
   * would blow the next-turn TPM/context window". Different lifecycle,
   * different recovery semantics.
   */
  truncated?: {
    originalLines: number;
    originalTokens: number;
    originalBytes: number;
    trimmedAt: string;
  };
  /**
   * Set when a host-truncated tool_result was too large to retain as a local
   * file-backed artifact. The JSONL stub remains small and explicit, but
   * read_tool_result_chunk cannot recover the original payload after reload.
   */
  artifactUnavailable?: {
    reason: "artifact-too-large";
    maxBytes: number;
  };
  /**
   * Per-turn Persona prompt selection selected by the user for this user
   * message. Stores only prompt-store identity metadata; retry/edit-resend
   * re-resolves the current prompt body from `PersonaPromptStore`.
   */
  activePersonaPrompt?: { id: string; name: string; origin?: { kind: "agent-plugin" | "plugin"; package: string; version: string } };



  boundary?: import("../structured-compact.js").CompactBoundary;
  /**
   * Wall-clock when the message was generated (Date.now() epoch ms). Stamped
   * by ConversationHistory.append() so every persisted message carries its
   * original creation time. Optional for backward compat — sessions written
   * before this field existed have no createdAt; UI must render *nothing*
   * rather than fake the current time.
   */
  createdAt?: number;
  /**
   * Turn-aggregate stats — present ONLY on the turn-final assistant message
   * (the one whose stopReason ended the turn). Carries the same payload the
   * live `onTurnSummary` callback emits so the renderer can rebuild the
   * `kind: "turn_summary"` ChatEntry on session reload without re-running the
   * conversation loop. Persisted alongside the message so TokenCostBadge +
   * TurnActionBar show real numbers (not zeros) on historical sessions.
   */
  turnSummary?: TurnSummary;
  /**
   * Checkpoint metrics — present ONLY on the compactBoundary user message
   * created by structured-compact. Lets historyToEntries reconstruct the
   * `kind: "checkpoint"` divider with the right counts on reload.
   * Trigger union matches CheckpointTrigger in `src/lib/chat-stream-state.ts`.
   */
  checkpointMeta?: {
    summaryCounts?: import("../../shared/compact-status.js").CompactSummaryCounts;
    removedMessages: number;
    freedTokens: number;
    /** Post-compact context-fill SOT attached to the compact boundary. */
    contextTokensAfter?: number;
    compactNum?: number;
    trigger?: "auto-compact" | "manual";
    compactStatus?:
      | "summarized" | "content_truncated" | "noop" | "reduced_insufficient_forced";
    summary?: string;
    truncatedDir?: string;
  };
  /**
   * Sub-agent report provenance — present ONLY on the user message a child's
   * A2A delivery injected. Lets historyToEntries rebuild the same distinct
   * report box on reload that the live guidance frame drew.
   */
  subAgentReport?: {
    /** Sanitized child title; absent when one batch mixed several children. */
    title?: string;
  };
}

/**
 * Claude extended-thinking block preserved verbatim. Both the thinking text and
 * its signature MUST be echoed back in the next request when tool use is still
 * in-flight — otherwise Anthropic rejects the message as tampered.
 */
export interface ThinkingBlock {
  thinking: string;
  signature?: string;
  /** Encrypted payload of a `redacted_thinking` block, which has neither text nor a signature. */
  redactedData?: string;
  /**
   * How much of the row's text (characters) and how many of its tool calls the response held before this block; omitted
   * when none. The provider checks a block against what came before it, so it goes back in the same place.
   */
  textBefore?: number;
  callsBefore?: number;
}

/**
 * Multimodal user-message content. The string form is retained as a fast path
 * for plain text turns; the array form carries multimodal parts (images, files)
 * that are mapped to vendor-specific content blocks at send time. Image and
 * file payloads are passed as data URLs (`data:<mime>;base64,<...>`) — the
 * renderer/host reads files from disk before populating these parts.
 */
export type UserContentPart =
  | { type: "text"; text: string }
  | { type: "image"; image: string; mimeType?: string; width?: number; height?: number; bytes?: number;
    }
  | { type: "file"; data: string; mimeType: string };

export type GenericMessage =
  | { role: "user"; content: string | UserContentPart[]; meta?: MessageMeta }
  | { role: "assistant"; content: string; thought?: string; /** Who wrote `thought`, when that vendor wants it back (see `replayedReasoningContent`). */ thoughtVendor?: LLMVendor; thinkingBlocks?: ThinkingBlock[]; toolCalls?: ToolCallBlock[]; meta?: MessageMeta;
    }
  | { role: "tool_result"; toolUseId: string; toolName?: string; content: string; isError?: boolean; image?: ToolResultImage; meta?: MessageMeta;
    };

/** Wire-only context and the host's stored re-prompt use a user-role envelope without becoming the latest prompt. */
export function latestUserPromptIndex(messages: readonly GenericMessage[]): number {
  return messages.findLastIndex((message) =>
    message.role === "user" && message.meta?.requestOnly !== true && message.meta?.hostText !== true && message.meta?.reasoningNudge !== true);
}

/** What `messageToAnswerIndex` and `latestUserPromptIndex` read, for a projection that drops the rest of the metadata. */
export function answerMeta(meta: MessageMeta | undefined): MessageMeta | undefined {
  if (!meta) return undefined;
  const kept: MessageMeta = {
    ...(meta.requestOnly ? { requestOnly: true } : {}),
    ...(meta.hostText ? { hostText: true } : {}),
    ...(meta.reasoningNudge ? { reasoningNudge: true } : {}),
    ...(meta.resumesInterruptedTurn ? { resumesInterruptedTurn: true } : {}),
    ...(meta.compactBoundary ? { compactBoundary: true } : {}),
    ...(meta.withinTurn ? { withinTurn: true } : {}),
    ...(meta.hostInputKind ? { hostInputKind: meta.hostInputKind } : {}),
    ...(meta.ownHook ? { ownHook: true } : {}),
    ...(meta.subAgentReport ? { subAgentReport: meta.subAgentReport } : {}),
    ...(meta.userGuidance ? { userGuidance: true } : {}),
    ...(meta.steering ? { steering: true } : {}),
    ...(meta.typedText ? { typedText: meta.typedText } : {}),
  };
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/**
 * The row a request asks the model to answer, whoever sent it, or -1 when the newest candidate cannot be told apart from
 * host text. Rows the host added are passed over; a compaction summary ends the search.
 */
export function messageToAnswerIndex(messages: readonly GenericMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const { role, meta } = messages[index];
    if (role !== "user") continue;
    if (meta?.compactBoundary) return -1;
    if (meta?.requestOnly || meta?.hostText || meta?.reasoningNudge || meta?.resumesInterruptedTurn
      || meta?.ownHook || meta?.hostInputKind === "stop-hook-feedback") continue;
    if (!meta?.withinTurn || meta.userGuidance || meta.steering || meta.typedText?.length) return index;
    if (!meta.subAgentReport) return -1;
  }
  return -1;
}

/** The row that starts a turn, whoever sent it (the user, an agent message): a user-role row that is not a compaction
 * marker and not a row the host added inside a running turn. */
export function isTurnStartMessage(message: GenericMessage): message is Extract<GenericMessage, { role: "user" }> {
  return message.role === "user" && message.meta?.compactBoundary !== true
    && message.meta?.withinTurn !== true && message.meta?.reasoningNudge !== true;
}

/**
 * Every tool_result row with this id, oldest first. Ids can repeat (OpenAI-compatible backends reuse `call_0`), so the chunk reader
 * and the memory taint both read this one lookup: the reader serves the first row, and the taint weighs every row.
 */
export function toolResultRowsWithId(
  messages: readonly GenericMessage[],
  toolUseId: string,
): Array<Extract<GenericMessage, { role: "tool_result" }>> {
  return messages.filter((message): message is Extract<GenericMessage, { role: "tool_result" }> =>
    message.role === "tool_result" && message.toolUseId === toolUseId);
}

/** A turn start the user typed: not a row the host injected (an agent message, guidance, reports, hook feedback, the
 * reasoning re-prompt). Every "last user turn" lookup reads this one rule. */
export function isUserTurnMessage(message: GenericMessage): message is Extract<GenericMessage, { role: "user" }> {
  return isTurnStartMessage(message) && message.meta?.hostInjectionId === undefined;
}

/**
 * Flatten a user-message `content` (string or multimodal parts) into a plain
 * text string for code paths that operate on textual content only — summary
 * extraction, exports, search indexing, etc. Image and file parts are
 * represented by a placeholder so downstream regex/length logic stays sane.
 */
export function userContentText(
  content: string | UserContentPart[]): string {
  if (typeof content === "string") return content;
  return content
    .map((p) =>
      p.type === "text"
        ? p.text
        : p.type === "image"
          ? `[image:${p.mimeType ?? "image"}]`
          : `[file:${p.mimeType}]`,
    )
    .join("\n");
}

/**
 * Serialized form of a message's raw textual fields, including generated
 * reasoning retained for local output estimates and history inspection.
 *
 * NOT a token estimator on its own, and not the answer to "what does this
 * message cost on the wire":
 *   - a `tool_result`'s `image` is deliberately absent here — it is not text,
 *     and `estimateMessageTokensForWire` adds its tile overhead separately
 *     (double-counting it here would inflate every caller);
 *   - a marked/stubbed `tool_result` keeps its content verbatim in memory, so
 *     this reads the RAW length while the wire carries only a short stub.
 * `estimateMessageTokensForWire` (auto-compact.ts) also projects assistant
 * reasoning onto the active route's replayable fields. Use that authority for
 * input cost; raw generated output can include reasoning absent from requests.
 */
export function serializeMessageForEstimation(message: GenericMessage): string {
  switch (message.role) {
    case "user": {
      return serializeUserContentForEstimation(message.content);
    }
    case "assistant":
      return JSON.stringify({
        role: message.role,
        content: message.content,
        thought: message.thought ?? "",
        thinkingBlocks: message.thinkingBlocks ?? [],
        // Only the three fields the wire mappers emit. A persisted call also
        // carries host-side registry origin, which no request ever sends, and
        // counting it here would inflate every caller's cost estimate.
        toolCalls: (message.toolCalls ?? []).map(projectToolCallForWire),
      });
    case "tool_result":
      return JSON.stringify({
        role: message.role,
        toolUseId: message.toolUseId,
        toolName: message.toolName ?? "",
        content: message.content,
        isError: message.isError ?? false,
      });
  }
}

/** Rebuild one model call from its independently authorized children. Keep field order, never a second copy of file contents. */
export interface FileBatchPart {
  id: string;
  name: string;
  index: number;
  count: number;
  keys: string[];
  nestedKeys?: string[][];
}

export interface ToolCallBlock {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /**
   * Registry origin of the called tool, recorded when the call is persisted.
   *
   * HOST-SIDE ONLY. No provider ever sees these fields: the wire mappers name
   * `id`/`name`/`input` explicitly rather than spreading the block, because a
   * provider that receives unknown keys inside a `tool_use` block rejects the
   * request. They exist so a reloaded transcript can still say a call came from
   * a plugin or an MCP server — live streaming carries the same facts on
   * `ToolCallMeta`, and without them the action panel's plugin/MCP counters
   * read zero after a session reload.
   */
  source?: ToolSource;
  category?: ToolCategory;
  pluginId?: string;
  mcpServerId?: string;
  /** The model-facing name of a forwarded call, restored on provider replay. Host-side only. */
  via?: "call_tool" | "read_file";
  /** Native history only. Imports cannot supply a provider replay mapping. */
  fileBatch?: FileBatchPart;
  /** What the model wrote to call_tool, when it was not `{ name, arguments: {…} }`. Host-side only. */
  viaInput?: Record<string, unknown>;
  /**
   * Present only when the provider's arguments for this call were not a usable
   * object. Host-side only, like the origin fields above. `input` is `{}` in
   * that case, so the transcript would otherwise lose the reason the call was
   * answered with an error instead of being executed.
   */
  invalidInput?: InvalidToolCallInput;
}

/** The request surface excludes persisted registry origin and host validation metadata. */
export function projectToolCallForWire(call: ToolCallBlock): Pick<ToolCallBlock, "id" | "name" | "input"> {
  return { id: call.id, name: call.name, input: call.input };
}

/**
 * A tool call the model emitted with arguments that are not an object.
 *
 * The AI SDK hands the raw argument text back verbatim when `JSON.parse` fails
 * on it: `parseToolCall`'s outer catch marks the part `invalid: true` and
 * leaves `input` a string. A string that reaches history poisons every later
 * round, because the wire mapper replays it and a provider whose chat template
 * iterates the argument object rejects the WHOLE request — one malformed call
 * would end the turn rather than just that call. Recording the defect lets the
 * loop answer the call with an error the model can act on, while history keeps
 * a real object.
 *
 * This marks a SHAPE defect only — arguments that are not an object. A call
 * whose arguments are a well-formed object that does not match the tool's
 * schema is NOT marked: it is dispatched as usual and the host's own tool
 * validation answers it. Nothing here is a schema verdict.
 */
export interface InvalidToolCallInput {
  /** Bounded excerpt of what the model actually emitted. */
  raw: string;
  /**
   * Machine-stable cause.
   *
   * `unparsable-json` — the arguments arrived as text that `JSON.parse` threw
   * on, which is the truncated-generation case.
   * `non-object` — the arguments were readable but are not an object. Covers
   * both a value that was never text (a number, a boolean, an array) and text
   * that parsed cleanly into a non-object such as `[1,2,3]`.
   * `unknown-tool` — the request did not offer a tool of this name.
   * `over-limit` — the answer held more calls than one round may run.
   * `not-run` — a connected program announced the call but did not hand it over whole.
   */
  reason: "unparsable-json" | "non-object" | "unknown-tool" | "over-limit" | "not-run";
  /** Length of the emitted arguments before bounding. */
  rawChars: number;
}

// ─── 도구 스키마 ────────────────────────────────────

export interface ToolSchema {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    additionalProperties?: boolean;
    required?: string[];
  };
}

// ─── 스트리밍 이벤트 ────────────────────────────────

export type StreamEvent =
  | { type: "text_delta"; text: string }
  /** The whole answer text of this request so far; the provider took back a part it had already sent. */
  | { type: "text_replaced"; text: string }
  | { type: "reasoning_delta"; text: string }
  | {
      type: "tool_call";
      id: string;
      name: string;
      input: Record<string, unknown>;
      /** Present only when the provider's arguments were not a usable object. */
      invalidInput?: InvalidToolCallInput;
    }
  | {
      type: "message_complete";
      stopReason: "end_turn" | "tool_use" | "max_tokens";
      /** A connected program did not say that these are all calls of its answer. */
      callsMayBeMissing?: true;
      usage?: TokenUsage;
      /** Separate non-billable subscription telemetry for this provider round. */
      subscriptionUsage?: SubscriptionUsageTelemetry;
      /** How full the context was in the last request of this round, when the runtime states it outside of usage. */
      subscriptionContext?: SubscriptionContextReport;
      thinkingBlocks?: ThinkingBlock[];
      /** Set when this vendor wants the response's plain reasoning back with later requests. */
      thoughtVendor?: LLMVendor;
    }
  | {
      type: "error";
      error: string;
      /** A host capability refusal or a provider's policy decline, translated by the stream collector. */
      code?: "image-input-unsupported" | "provider-refusal";
      classification?: string;
      /** Billed usage of a response that completed but is not an answer (a provider decline). */
      usage?: TokenUsage;
      /** A previous attempt in this call was not a verified, unbilled 503. Never sent to the provider. */
      uncertainPriorAttempt?: true;
      providerError?: ProviderErrorDiagnostics;
    };

export interface TokenUsage {
  /**
   * AI SDK-normalized provider usage. In AI SDK v6 this is total prompt input,
   * including cached tokens; callers that persist cost records must normalize
   * through `normalizeAiSdkUsageForCost` before using `computeCost`.
   */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /**
   * The part of `cacheWriteTokens` written with a one-hour lifetime, when the provider splits the write by lifetime
   * (Anthropic `cache_creation.ephemeral_1h_input_tokens`). It is what proves a requested one-hour entry was written.
   */
  cacheWrite1hTokens?: number;
  /**
   * The reasoning part of `outputTokens` (AI SDK
   * `outputTokenDetails.reasoningTokens`), when the provider reported it.
   * Priced apart only where the model's rates state a reasoning price.
   */
  reasoningTokens?: number;
  /**
   * Dispatch evidence for pricing: what the transport established about where this
   * request was served. Engine-internal; the request's recorded price is resolved from
   * it, and it is never persisted or sent to a window.
   */
  servedRoute?: ServedRouteEvidence;
}

export type TokenUsageByModel = ModelUsageSegment<LLMVendor>;

/**
 * Turn-aggregate stats. Emitted live through `TurnCallbacks.onTurnSummary`
 * and persisted byte-for-byte as `MessageMeta.turnSummary` on the turn-final
 * assistant message, so the renderer can rebuild the `kind: "turn_summary"`
 * ChatEntry on session reload without re-running the conversation loop.
 */
export interface TurnSummary {
  /**
   * Present only when the turn reached the provider's natural `end_turn`.
   * A summary can also record useful usage for an input wait or an output cap,
   * but those incomplete paths must not be displayed as completed work.
   */
  endedByEndTurn?: true;
  turnDurationMs: number;
  toolCount: number;
  cumulativeToolMs: number;
  /**
   * `tokensIn` = engine-projected next request input. This is the
   * provider-calibrated input size the next request would carry after the
   * final assistant output/tool results have been appended, including the
   * system prompt and exposed tool schemas. TokenProgressRing and the turn
   * footer both use this same context-fill SOT.
   */
  tokensIn: number;
  /**
   * `freshInputTokens` = turn-aggregate fresh input (sum across rounds of
   * `inputTokens − cacheReadTokens − cacheWriteTokens`). This is the
   * billing-weight number the TokenCostBadge needs — fresh tokens are
   * billed at full input price, while cached reads are billed at 10%.
   * Splitting `tokensIn` (context-fill SOT) from `freshInputTokens`
   * (turn-aggregate fresh, for billing) keeps the ring/footer context number
   * separate from cost arithmetic. Always set by the live emit, so required
   * for any persisted turnSummary.
   */
  freshInputTokens: number;
  tokensOut: number;
  /** Older summaries may omit whether usage was measured. */
  usageReported?: boolean;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /**
   * Provider/model that actually served this turn after fallback resolution.
   * Persisted with turn_summary so historical cost badges never re-price old
   * turns with the user's current settings.
   */
  vendorProvider?: LLMVendor;
  vendorModel?: string;
  /**
   * Per provider request usage segments. Kept unmerged so prompt-size-tier
   * pricing (for example OpenAI long-context request tiers) is computed at
   * the same granularity the provider bills.
   */
  usageByModel?: TokenUsageByModel[];
  /** Non-billable subscription telemetry; never enters API-key pricing. */
  subscriptionUsage?: SubscriptionUsageTelemetry[];
  /**
   * What the turn's API route resolved about its model — the catalog it read,
   * the window, the output limit and the reasoning level with their sources,
   * and the output the remaining context would still have fit (diagnostics
   * only). Absent for subscription runtimes and when the last request used a fallback.
   */
  modelSettings?: RunModelSettings;
  /**
   * How many times each loop branch fired this turn. Carried on the turn
   * summary so the persisted transcript answers "which path produced this
   * answer" without a tracing backend attached; omitted when the turn made
   * no branch worth counting.
   */
  decisionCounts?: Partial<Record<
    import("../turn/types.js").TurnDecisionKind, number>>;
  /** `{ count, ms }` per tool name; omitted when no tools ran. */
  breakdown?: Record<string, { count: number; ms: number }>;
}


// ─── Provider 인터페이스 ────────────────────────────

/** Stream-delta smoothing mode (word/char chunking via Vercel smoothStream). */
export type StreamSmoothing = "none" | "word" | "char";

/**
 * CTRL simplification: removed temperature / seed / responseFormat /
 * stopSequences / maxOutputTokens / maxTokens. Modern frontier models
 * (GPT-5+, Claude 4+) deprecate fine-grained sampling — the vendor SDK
 * defaults are the policy. Re-introducing any of these requires a
 * documented architectural reason.
 *
 * `outputTokenLimit` below is deliberately not a sampling control: it is a
 * host-owned ceiling for API chat and bounded one-shot generation. API-key
 * transports map it to their native total output limit. Background callers
 * additionally enforce their own returned-text bound.
 */
/** A prompt-cache entry lifetime the provider accepts. */
export type PromptCacheLifetime = "5m" | "1h";
/**
 * "1h": the tools, system and older message breakpoints ask for one hour; the newest message breakpoint keeps five
 * minutes. The newest moves every round and is read within seconds, and the provider requires 1h entries before 5m ones.
 */
export type PromptCacheTtl = "1h";

export interface StreamTurnParams {
  model: string;
  systemPrompt: string;
  messages: GenericMessage[];
  tools?: ToolSchema[];
  /** The route's resolved input/tool facts. An empty object preserves unknown facts without matching again by name. */
  modelCapabilities?: RouteModelCapabilities;
  /** Host-owned total output ceiling, projected into the native request. */
  outputTokenLimit?: number;
  /** Original request before the primary model's ceiling, retained for fallback attempts. */
  requestedOutputTokenLimit?: number;
  /**
   * The positive, validated output ceiling the caller already resolved for this route
   * (endpoint report, else catalog) and clamped `outputTokenLimit` to. When
   * present the transport clamps to this and nothing else, so the request
   * carries the limit the turn records; when absent (purpose-specific
   * callers) the transport clamps to the catalog's ceiling. `null` means the
   * route resolved an unknown ceiling and must not be resolved again by name.
   */
  outputCeiling?: number | null;
  /**
   * Who stated `outputCeiling`. An endpoint's own report outranks the native
   * SDK's model-name table, so a Claude request carries the effective limit
   * even where that table is lower; a catalog ceiling still meets the table.
   */
  outputCeilingSource?: OutputCeilingSource;
  /** Host observation of serialized numeric controls; never a model request field. */
  onRequestControls?: (controls: RequestGenerationControls) => void;
  /** Explicit catalog identity used by this route's reasoning decision. */
  catalogModel?: string;
  /** The first try of a caller that goes elsewhere when no connection comes about, so the client must not repeat it by itself. */
  singleTry?: true;
  /** Client-side stream smoothing (word/char chunking via Vercel smoothStream). */
  streamSmoothing?: StreamSmoothing;
  /** Enable extended thinking / reasoning (Claude Sonnet 4.5+, Opus 4+). */
  enableThinking?: boolean;
  /** Token budget for Claude extended thinking (1024–32000). Defaults to 10 000 when enableThinking is true. */
  thinkingBudgetTokens?: number;
  /** Thinking budget before the primary output ceiling, re-bounded for a fallback. */
  requestedThinkingBudgetTokens?: number;
  /**
   * Qualitative intent selected before numeric budgets meet output ceilings. Explicit runtime speed choices
   * use the same field. The model's accepted levels still decide what is sent.
   */
  reasoningEffort?: import("../../shared/reasoning-effort.js").ReasoningEffort;
  /**
   * finish_reason=length CONTINUATION. When true, the FINAL message in
   * `messages` is a partial assistant turn the model must CONTINUE verbatim
   * (not restart). Only the openai-compatible (vLLM) path acts on it today —
   * it sets `continue_final_message:true` + `add_generation_prompt:false` so
   * vLLM re-opens the trailing assistant message with zero seam tokens. Other
   * vendors ignore it (see vendorSupportsLengthContinuation).
   */
  continuationPrefill?: boolean;
  /**
   * Stable key that groups requests sharing one reusable prompt prefix (the
   * conversation's session id). Transports whose provider routes cached
   * prefixes by a caller key forward it; the rest ignore it.
   */
  promptCacheKey?: string;
  /**
   * Cache lifetimes the explicit breakpoints ask for, on the route that places them (the Claude slot). Absent: the
   * provider's default 5 minutes on every breakpoint. See PromptCacheTtl.
   */
  promptCacheTtl?: PromptCacheTtl;
  /**
   * The call class this request belongs to (chat round, reviewer, compaction...). It names the
   * SDK telemetry span and the per-request usage record. Absent is recorded as `ave.unclassified`,
   * never as a chat round; a guard test keeps every production caller naming one.
   */
  functionId?: import("../telemetry/model-call-ids.js").ModelCallFunctionId;
  /** Caller-side identity and projection for the usage record; read only while telemetry records. */
  usageContext?: import("../telemetry/model-call-usage.js").ModelCallUsageContext;
  /** Abort signal to cancel the streaming request. Providers forward to the underlying SDK when supported. */
  abortSignal?: AbortSignal;
}

/**
 * Provider-owned request projection input. Most API-key providers use the
 * engine's generic wire estimator; transports with a distinct native envelope
 * may return their own projection through LLMProvider.
 */
export interface ProviderRequestInputProjectionParams {
  systemPrompt: string;
  messages: GenericMessage[];
  toolSchemas: ToolSchema[];
  /** The image tokenizer of the route this request goes to (`resolveImageTokenRoute`). */
  imageTokenRoute: import("../../shared/multimodal-token-estimate.js").ImageTokenRoute;
  continuationPrefill?: boolean;
  enableThinking?: boolean;
  thinkingBudgetTokens?: number;
}

/** Cross-provider context-pressure projection; it is never billing usage. */
export interface ProviderRequestInputProjection {
  totalTokens: number;
  systemPromptTokens: number;
  messageTokens: number;
  toolSchemaTokens: number;
}

export interface StructuredOutputRequest {
  model: string;
  catalogModel?: string;
  systemPrompt: string;
  prompt: string;
  schema: import("ai").JSONSchema7;
  outputTokenLimit: number;
  abortSignal: AbortSignal;
  onUsage: (usage: TokenUsage) => void;
  /** The call class; see `StreamTurnParams.functionId`. */
  functionId: import("../telemetry/model-call-ids.js").ModelCallFunctionId;
  /**
   * The highest reasoning level the call wants; the adapter sends the least the model's catalog entry allows
   * (`planStructuredReasoning`), `none` where the model accepts it. Absent: no reasoning setting at all.
   */
  reasoningEffort?: import("../../shared/reasoning-effort.js").ReasoningEffort;
}

export interface LLMProvider {
  readonly vendor: LLMVendor;
  /**
   * Host-owned marker for a subscription-authenticated runtime.
   *
   * The marker identifies the credential/runtime selection only. Once the
   * factory returns a provider, it follows the same host prompt, tool,
   * approval, persistence, and compaction contracts as an API-key provider.
   * Subscription usage is intentionally kept out of API-key pricing.
   */
  readonly subscriptionRuntime?: SubscriptionChatRuntimeSelection;
  /**
   * The model ids the subscription runtime's live catalog offers right now —
   * the list its own session start re-checks a model against. Present only on
   * a runtime with a selectable model; rejects when the catalog is unreachable.
   */
  listSubscriptionModels?(): Promise<readonly string[]>;
  /**
   * Optional transport-native input projection. Returning undefined preserves
   * the engine's generic estimator instead of widening provider failures into
   * preflight/compaction control flow.
   */
  projectRequestInput?(
    input: ProviderRequestInputProjectionParams,
  ): ProviderRequestInputProjection | undefined;
  streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent>;
  /** Undefined output means this route has no native schema mode or returned no valid object. */
  /** Throws `TransientStructuredOutputError` only for a failure a retry may fix. */
  generateStructured?(request: StructuredOutputRequest): Promise<unknown>;
}

export interface ProviderConfig {
  vendor: LLMVendor;
  /** API key. Optional for vendor="vertex-ai" (uses service account / ADC). */
  apiKey: string;
  model?: string;
  baseUrl?: string;
  /** The host transport every model call goes through; a call without it is refused. */
  fetch?: typeof fetch;
  /**
   * Live retirement evidence for this route, reread on every wire attempt. A route with no listing that could prove
   * retirement passes `noRetirementEvidence` by name.
   */
  getRetiredModelId: RetiredModelProbe;
  /** Vertex AI — GCP project ID (required for vendor="vertex-ai"). */
  vertexProject?: string;
  /** Vertex AI — GCP region (default "us-central1"). */
  vertexLocation?: string;
  /** Pins vendor="openai" to the Responses wire regardless of model family. */
  openaiWire?: "responses";
  wire?: CustomProviderWire;
  /**
   * Marketplace/provider-package metadata selected at settings time. Runtime
   * adapters can use this to honor catalog-owned base URLs, auth policy,
   * model discovery, capability flags, and trust metadata without branching on
   * static OpenAI-compatible preset ids.
   */
  providerMetadata?: MarketplaceInstalledProviderPreset;
}
