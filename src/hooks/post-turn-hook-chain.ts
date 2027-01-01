import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";

import { loadBundledModelCatalog } from "../core/model-catalog/bundled.js";
import type { RunModelSettings } from "../shared/run-model-settings.js";
import { detectFromStream, type DetectorResult } from "../engine/checkpoint-detector.js";
import { isTurnStartMessage, type GenericMessage, type TokenUsage, type TokenUsageByModel } from "../engine/llm/types.js";
import type { MemoryManager } from "../memory/memory-manager.js";
import type { IdleSchedulerService } from "../main/idle-scheduler.js";
import type { SettingsService } from "../data/settings-store.js";
import { createLogger } from "../lib/logger.js";
import { EMPTY_ASSISTANT_RESPONSE_TEXT } from "../lib/chat-stream-state.js";
import { maskSensitiveData } from "../shared/dlp.js";
import { activeLlmRouteModel, isLLMVendor } from "../shared/llm-vendor-defaults.js";
import { catalogChatModelIds, vendorHasCatalogProvider } from "../shared/model-catalog/vendor-models.js";
import type { SubscriptionUsageTelemetry } from "../shared/subscription-runtime.js";
import type { ChatInputOrigin } from "../shared/chat-origin.js";
import type { Tool } from "../tools/base.js";
import { continuedTurnTookExternalContent } from "../engine/turn/trust-origin.js";
import type {
  AutomaticMemoryCaptureSubmitter,
  MemoryCaptureTaintReason,
} from "../memory/memory-capture-service.js";
const log = createLogger("post-turn");

export interface PostTurnHookContext {
  sessionId: string;
  /** The user row that opened this turn; automatic capture records it as where a memory was learned. */
  turnMessageId?: string;
  projectRoot?: string;
  projectName?: string;

  messages: GenericMessage[];
  input: string;
  // Provenance is supplied by runTurn; absence fails closed for capture.
  inputOrigin?: ChatInputOrigin;
  memoryCaptureTaint?: readonly MemoryCaptureTaintReason[];
  /** The tool registry lookup, so short-reply pairing can tell whether the paired question's turn took external content. */
  findTool?: (name: string) => Tool | undefined;
  output: string;
  toolCalls: Array<{ name: string; isError: boolean }>;
  // Provider input token totals can include cached tokens.
  tokenUsage?: TokenUsage;
  usageByModel?: TokenUsageByModel[];
  // Separate non-billable subscription telemetry; never enters price normalization.
  subscriptionUsage?: SubscriptionUsageTelemetry[];
  extensionToolsHeldBack?: boolean;
  toolExposure?: {
    loadedToolCount: number;
    loadedToolSourceCounts: { builtin: number; plugin: number; mcp: number };
    deferredCatalogCount: number;
    deferredCatalogSourceCounts: { plugin: number; mcp: number };
    lookedUpToolNames: string[];
    loadedPluginIds: string[];
    loadedMcpServerIds: string[];
    deferredPluginIds: string[];
    deferredMcpServerIds: string[];
    toolSchemaTokens: number;
    projectedRequestInputTokens: number | null;
    deferralEligibleLoadedCount: number;
    deferredLoadedRatio: number | null;
  };
  route: string;
  // Snapshot the serving model at runTurn entry so live setting changes cannot alter audit attribution; token-bearing skill routes also use provider/model.
  vendorProvider?: string;
  vendorModel?: string;
  modelSettings?: RunModelSettings;
  // A natural completion is required before automatic capture is eligible.
  stopReason?: string;
}

export interface PostTurnHookChainDeps {
  memoryManager?: MemoryManager;
  idleScheduler?: IdleSchedulerService;
  settingsService?: SettingsService;
  memoryCaptureService?: AutomaticMemoryCaptureSubmitter;
  // Checkpoint callbacks let the caller trigger summary handling.
  onCheckpointSuggested?: (sessionId: string, cleanedOutput: string) => void;
}

export interface PostTurnHookResult {
  detector: DetectorResult;
  // Canonical message array that this hook persisted for transcript replay. It carries the marker-stripped assistant output.
  messagesForPersistence: GenericMessage[];
  transcriptPersisted?: true;
}

export class PostTurnHookChain {
  constructor(private readonly deps: PostTurnHookChainDeps) {}

  async run(ctx: PostTurnHookContext): Promise<PostTurnHookResult> {
    let messagesForPersistence = ctx.messages;
    let transcriptPersisted: true | undefined;

    // Stub old results only during compaction; post-turn rewriting changes the next request's prefix and defeats cache reuse.

    // Strip markers before persistence so replay, callers and renderers receive the same output.
    let detector: DetectorResult = { cleanedText: ctx.output, newTitle: null, checkpointSuggested: false };
    try {
      detector = detectFromStream(ctx.output);
      if (detector.checkpointSuggested) {
        log.info(`detect-checkpoint: [checkpoint] marker stripped for session ${ctx.sessionId}`);
        try {
          this.deps.onCheckpointSuggested?.(ctx.sessionId, detector.cleanedText);
        } catch (cbErr) {
          log.warn("onCheckpointSuggested callback failed: %s", cbErr);
        }
      }
    } catch (err) {
      log.warn("detect-checkpoint failed: %s", err);
    }
    const outputForHooks = detector.cleanedText;
    const outputForPersistence =
      outputForHooks.trim().length > 0
        ? outputForHooks
        : ctx.output.trim().length > 0
          ? EMPTY_ASSISTANT_RESPONSE_TEXT
          : outputForHooks;

    try {
      const baseMessages = ctx.messages;
      messagesForPersistence =
        outputForPersistence !== ctx.output
          ? replaceLastAssistantOutput(baseMessages, ctx.output, outputForPersistence)
          : baseMessages;
      // saveSession owns JSONL stubbing and file-backed tool results; preserve the engine's in-memory verbatim messages.
      if (this.deps.memoryManager) {
        await this.deps.memoryManager.sessions.saveSession(ctx.sessionId, messagesForPersistence);
        transcriptPersisted = true;
      }
    } catch (err) {
      log.warn("saveSession failed: %s", err);
    }

    // Automatic capture is queued only after the durable session projection. It never consumes the assistant response: a separate model reviews the bounded user-authored input later, and the host remains the writer.
    try {
      if (ctx.inputOrigin) {
        this.deps.memoryCaptureService?.enqueueAutomatic({
          sessionId: ctx.sessionId,
          ...(ctx.turnMessageId !== undefined ? { turnMessageId: ctx.turnMessageId } : {}),
          input: ctx.input,
          inputOrigin: ctx.inputOrigin,
          ...(ctx.projectRoot ? { projectRoot: ctx.projectRoot } : {}),
          ...(ctx.projectName ? { projectName: ctx.projectName } : {}),
          ...(ctx.stopReason ? { stopReason: ctx.stopReason } : {}),
          ...(ctx.memoryCaptureTaint ? { taintReasons: ctx.memoryCaptureTaint } : {}),
          ...precedingAssistantAnswer(ctx.messages, ctx.turnMessageId, ctx.findTool),
        });
        if (!this.deps.idleScheduler) this.deps.memoryCaptureService?.scheduleFallbackDrain();
      }
    } catch (err) {
      log.warn("automatic memory capture enqueue failed: %s", err);
    }

    try {
      if (this.deps.memoryManager && (detector.newTitle || ctx.extensionToolsHeldBack)) {
        const sessions = this.deps.memoryManager.sessions;
        const { sessionId, extensionToolsHeldBack } = ctx;
        const { newTitle } = detector;
        await sessions.updateSessionMetadata(sessionId, (current) => {
          if (!newTitle && current?.extensionToolsHeldBack) return undefined;
          return {
            ...current,
            ...(newTitle ? { title: newTitle } : {}),
            ...(extensionToolsHeldBack ? { extensionToolsHeldBack: true } : {}),
          };
        });
        if (newTitle) {
          // No user content in logs: the id and the title's length only.
          log.info("update-title: session %s title set (%d chars)", sessionId, newTitle.length);
        }
      }
    } catch (err) {
      log.warn("update session metadata failed: %s", err);
    }

    // Use the captured route for token-bearing turns, with only validated model identifiers.
    try {
      const llmSettings = this.deps.settingsService?.get("llm");
      const provider = ctx.vendorProvider ?? llmSettings?.provider;
      const model =
        ctx.vendorModel ??
        (llmSettings ? activeLlmRouteModel(llmSettings) : undefined);
      const providerId = permissionLogId(provider, "token");
      const route = ctx.tokenUsage && providerId && model && isLLMVendor(provider)
        && vendorHasCatalogProvider(provider)
        && catalogChatModelIds(provider, await loadBundledModelCatalog()).includes(model)
        && maskSensitiveData(model).detections.length === 0
        ? `${providerId}/${model}`
        : permissionLogId(ctx.route);
      logPermissionEvent("post_turn_hook_finished", { sessionId: permissionLogId(ctx.sessionId, "session"), route });
    } catch (err) {
      log.warn("turn completion logging failed: %s", err);
    }

    try {
      this.deps.idleScheduler?.signalConversation();
    } catch (err) {
      log.warn("idle poke failed: %s", err);
    }

    return { detector, messagesForPersistence, ...(transcriptPersisted ? { transcriptPersisted } : {}) };
  }
}

function replaceLastAssistantOutput(
  messages: GenericMessage[],
  rawOutput: string,
  cleanedOutput: string,
): GenericMessage[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const next = [...messages];
    next[i] = {
      ...message,
      content: message.content === rawOutput ? cleanedOutput : message.content.replace(rawOutput, cleanedOutput),
    };
    return next;
  }
  return messages;
}

/**
 * The assistant answer the user was replying to: the last assistant text before the row that opened this turn, with the id of
 * the row that opened the question's own turn. Capture uses them only to pair a short reply ("yes", "그걸로") with the question
 * it answers, and pairs only when it admitted that earlier turn itself (no taint of any kind). Without the turn's own row id
 * the reply cannot be placed, so nothing is paired. A question from a turn that took external content (web, MCP, plugin or
 * other external tool output) is never offered: the memory taint is per turn, and pairing would carry that turn's content
 * into this one's capture. Without the tool lookup that check cannot run, so nothing is offered either.
 */
export function precedingAssistantAnswer(
  messages: readonly GenericMessage[],
  turnMessageId: string | undefined,
  findTool: ((name: string) => Tool | undefined) | undefined,
): { precedingAssistantText?: string; precedingTurnMessageId?: string } {
  if (turnMessageId === undefined || findTool === undefined) return {};
  const turnIndex = messages.findIndex((message) => message.role === "user" && message.meta?.messageId === turnMessageId);
  if (turnIndex <= 0) return {};
  if (continuedTurnTookExternalContent(messages.slice(0, turnIndex), findTool)) return {};
  for (let i = turnIndex - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === "user") return {};
    if (message.role !== "assistant" || message.meta?.systemNotice || message.meta?.failedTurn) continue;
    if (typeof message.content !== "string" || !message.content.trim()) continue;
    const opener = messages.slice(0, i).findLast((row) => isTurnStartMessage(row));
    const openerId = opener?.meta?.messageId;
    return openerId === undefined ? {} : { precedingAssistantText: message.content, precedingTurnMessageId: openerId };
  }
  return {};
}
