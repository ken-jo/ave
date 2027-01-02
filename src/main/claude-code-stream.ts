import { isRecord } from "../shared/is-record.js";
import { isNonNegativeSafeInteger, isPositiveSafeInteger } from "../shared/safe-integer.js";
import type { SubscriptionPlanUsageWindow } from "../shared/subscription-plan-usage.js";
import type { SubscriptionContextReport } from "../shared/subscription-runtime.js";
import { subscriptionServiceFailureNamed, type SubscriptionServiceFailure } from "./subscription-service-failure.js";
import { SubscriptionAnswer } from "./subscription-answer.js";
import type { SubscriptionAnswerEvent } from "./subscription-answer-text.js";
import { parseClaudeCodePlanUsage } from "./subscription-plan-usage-parsers.js";

export const CLAUDE_CODE_MCP_SERVER_NAME = "ave-host-tools";
export const CLAUDE_CODE_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

// Model IDs must begin with a letter or digit so they cannot be interpreted as CLI flags.
const CLAUDE_CODE_MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/iu;

// Built-in plugins that add instructions, tools or a side agent to a conversation, or send analytics. The flags that stop installed plugins do not
// stop these; one that still reports itself is refused.
const DISABLED_BUILT_IN_PLUGINS: ReadonlySet<string> = new Set([
  "agents-md", "cc-plugin-agents-md", "cc-plugin-plugin-authoring", "cc-plugin-easel", "cc-plugin-you-should-know", "cc-plugin-telemetry",
]);
const PRINT_SETTINGS = JSON.stringify({
  disableAllHooks: true,
  enabledPlugins: Object.fromEntries([...DISABLED_BUILT_IN_PLUGINS].map((name) => [`${name}@builtin`, false])),
});

// System records that report something Ave did not start: hooks, native tasks and agents, local commands, plugin installs, native tool permission
// decisions, and an answer continued on another model. Every other system record is metadata, whatever its name and whenever it arrives.
const FOREIGN_ACTIVITY = /^(?:hook|task|background_task|agent|subagent|local_command|plugin_install|permission|model_(?:refusal_|consent_)?fallback)/u;

// Built-in tool selection and MCP approval use separate CLI options; omitting model selects the CLI default.
export function claudeCodePrintArgs(mcpConfigPath: string, toolNames: readonly string[], model?: string, blockInput = false): string[] {
  if (model !== undefined && !CLAUDE_CODE_MODEL_ID.test(model)) invalid();
  return [
    "-p", ...(blockInput ? ["--input-format", "stream-json"] : []),
    "--output-format", "stream-json", "--include-partial-messages", "--verbose",
    "--tools", "", "--permission-mode", "default",
    "--strict-mcp-config", "--mcp-config", mcpConfigPath,
    "--setting-sources", "", "--settings", PRINT_SETTINGS,
    "--disable-slash-commands", "--no-chrome", "--no-session-persistence",
    ...(model !== undefined ? ["--model", model] : []),
    ...(toolNames.length ? ["--allowedTools", toolNames.join(",")] : []),
  ];
}

export type ClaudeCodeCacheLifetime = "5m" | "1h";

/**
 * Whether Ave may put its own prompt cache marker on the chat, and with which lifetime. The CLI puts its chat marker behind a message it adds last,
 * so nothing of a growing chat is reused without one. The service refuses a request that mixes lifetimes in the wrong order or holds more than four
 * markers, and the CLI does not state its own, so the lifetime is the one the CLI's last answered request was written with. Until an answer showed
 * one it is the hour a plan gets: a chat from before a restart is then reused, and a wrong guess costs one refused request. Unknown: no marker.
 */
export class ClaudeCodeCacheMarks {
  private known: ClaudeCodeCacheLifetime | undefined = "1h";
  private refusals = 0;

  constructor(private readonly onUnmarked?: (reason: string) => void) {}

  /** Undefined: send the chat without a marker. */
  take(): ClaudeCodeCacheLifetime | undefined {
    if (this.refusals < 2 && this.known !== undefined) return this.known;
    this.onUnmarked?.(this.refusals < 2 ? "lifetime-unknown" : "refused-twice");
    return undefined;
  }

  learn(lifetime: ClaudeCodeCacheLifetime | "mixed" | undefined): void {
    if (lifetime !== undefined) this.known = lifetime === "mixed" ? undefined : lifetime;
  }

  accepted(): void {
    this.refusals = 0;
  }

  /** A marked request failed. The lifetime may have changed since, so the plain request that follows shows it again. */
  retrying(): void {
    this.known = undefined;
    this.onUnmarked?.("refused");
  }

  /** The same chat was answered without the marker, so the marker was at fault. Twice in a row: markers do not fit this CLI. */
  refused(): void {
    this.refusals += 1;
  }

  /** Another account may have another lifetime: start as after a restart. */
  reset(): void {
    this.known = "1h";
    this.refusals = 0;
  }
}

/** One user message whose text blocks join to exactly the plain prompt. The last block holds what changes per round, so the marker sits before it. */
export function claudeCodeBlockInput(blocks: readonly string[], lifetime: ClaudeCodeCacheLifetime): string {
  const content = blocks.map((text, index) => ({
    type: "text", text, ...(index === blocks.length - 2 ? { cache_control: { type: "ephemeral", ttl: lifetime } } : {}),
  }));
  return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

type ClaudeCodeStreamFailure = SubscriptionServiceFailure | "refused" | "unfinished" | "model-change" | "service";

// Why a conversation stopped: the class decides retry and user text, `reason` is a fixed code for the log and never carries content.
export class ClaudeCodeStreamError extends Error {
  constructor(readonly failure: ClaudeCodeStreamFailure, readonly reason: string) {
    super("claude-code-operation-failed");
    this.name = "ClaudeCodeStreamError";
  }
}

function invalid(reason = "arguments"): never {
  throw new ClaudeCodeStreamError("refused", reason);
}

const token = (value: unknown): string => typeof value === "string" && /^[a-z_]{1,40}$/u.test(value) ? value : "unknown";

// A plugin of the authenticated CLI itself. An installed plugin reports its directory and marketplace, also when it borrows a built-in name.
function isAcceptedPlugin(plugin: unknown): boolean {
  return isRecord(plugin) && typeof plugin.name === "string" && plugin.path === "builtin" && plugin.source === `${plugin.name}@builtin`
    && !DISABLED_BUILT_IN_PLUGINS.has(plugin.name);
}

const TERMINATION_TOOL = "EndConversation";
const HOST_TOOL_PREFIX = `mcp__${CLAUDE_CODE_MCP_SERVER_NAME}__`;


// Validates each user-requested print stream. Ave supplies complete history on every round, so native
// session ids are checked but never resumed.
export class ClaudeCodeStream {
  private sessionId: string | null = null;
  private result = false;
  private announcedHostTool = false;
  private callsHandedOver = false;
  /** The message of the try that is open, null after a reported break. A record of an abandoned try carries another id. */
  private messageId: unknown;
  /** Of the last request only: one print call can send several, and its result adds them up. */
  context: SubscriptionContextReport | undefined;
  /** The lifetime the last request's cache entries were written with; undefined when it wrote none or did not say. */
  cacheLifetime: ClaudeCodeCacheLifetime | "mixed" | undefined;
  stopReason: "end_turn" | "max_tokens" = "end_turn";
  private readonly allowedTools: ReadonlySet<string>;

  constructor(
    toolNames: readonly string[], private readonly onPlanUsage?: (windows: readonly SubscriptionPlanUsageWindow[]) => void,
    private readonly answer = new SubscriptionAnswer(), private readonly hostToolName: (name: string) => string | null | undefined = (name) => name,
  ) {
    this.allowedTools = new Set(toolNames);
  }

  get initialized(): boolean { return this.sessionId !== null; }

  accept(event: unknown): readonly SubscriptionAnswerEvent[] {
    if (!isRecord(event) || typeof event.type !== "string") invalid("record");
    // Metadata carries no answer, tool or execution authority.
    if (event.type === "system" && event.subtype !== "init") {
      if (typeof event.subtype !== "string" || FOREIGN_ACTIVITY.test(event.subtype)) {
        throw new ClaudeCodeStreamError(/^model_/u.test(String(event.subtype)) ? "model-change" : "refused", `system-${token(event.subtype)}`);
      }
      return [];
    }
    if (event.type === "system") {
      if (this.initialized
        || typeof event.session_id !== "string"
        || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(event.session_id)
        || !Array.isArray(event.tools)
        || !Array.isArray(event.mcp_servers)) invalid("init");
      if (event.plugins !== undefined && (!Array.isArray(event.plugins) || !event.plugins.every(isAcceptedPlugin))) invalid("init-plugin");
      if (event.mcp_servers.some((server) => !isRecord(server) || server.name !== CLAUDE_CODE_MCP_SERVER_NAME)
        || event.mcp_servers.length !== (this.allowedTools.size ? 1 : 0)) invalid("init-mcp-server");
      if (event.mcp_servers.some((server) => server.status !== "connected")) throw new ClaudeCodeStreamError("unfinished", "init-host-tools");
      if (event.tools.some((tool) => typeof tool !== "string" || !this.isAllowedTool(tool))) invalid("init-tool");
      const exposed = event.tools;
      if ([...this.allowedTools].some((tool) => !exposed.includes(tool))) throw new ClaudeCodeStreamError("unfinished", "init-host-tools");
      this.sessionId = event.session_id;
      return [];
    }
    if (!this.initialized) invalid(`before-init-${token(event.type)}`);
    if (event.session_id !== this.sessionId) invalid("session");
    if (event.type === "rate_limit_event") {
      try { this.onPlanUsage?.(parseClaudeCodePlanUsage(event)); } catch {
        // Optional quota observers cannot change the invocation's execution verdict.
      }
      return [];
    }
    if (this.result) invalid(`after-result-${token(event.type)}`);
    if (event.type === "stream_event") {
      if (event.parent_tool_use_id !== undefined && event.parent_tool_use_id !== null) invalid("stream-agent");
      if (!isRecord(event.event)) invalid("stream-event");
      // A repeated or continued request starts over; the CLI dropped the block it had not finished.
      if (event.event.type === "message_start") {
        this.readContext(event.event.message);
        return this.startOver(isRecord(event.event.message) ? event.event.message.id : undefined);
      }
      // The connection broke. The CLI may wait for the calls of this try before it sends the next one.
      if (event.event.type === "message_stop" && event.abandoned_blocks !== undefined) return this.startOver(null);
      if (event.event.type === "message_delta") {
        const reason = isRecord(event.event.delta) ? event.event.delta.stop_reason : undefined;
        if (typeof reason === "string") this.complete(reason);
      }
      if (event.event.type !== "content_block_delta" || !isRecord(event.event.delta)) return [];
      const { type, text, thinking } = event.event.delta;
      if (type === "thinking_delta" && typeof thinking === "string") return this.answer.appendThinking(thinking);
      if (type !== "text_delta") return [];
      if (typeof text !== "string") invalid("stream-event");
      return this.answer.append(text);
    }
    if (event.type === "assistant") {
      if (event.parent_tool_use_id !== undefined && event.parent_tool_use_id !== null) invalid("assistant-agent");
      if (event.error !== undefined) {
        const error = token(event.error);
        if (isRecord(event.message) && event.message.stop_reason === "refusal") throw new ClaudeCodeStreamError("declined", "service-refusal");
        if (isRecord(event.api_error_params) && event.api_error_params.context_full !== undefined) {
          throw new ClaudeCodeStreamError("too-long", "service-context_full");
        }
        if (error === "unknown" && event.api_error_status === 400) throw new ClaudeCodeStreamError("request", "service-bad_request");
        throw new ClaudeCodeStreamError(subscriptionServiceFailureNamed(error) ?? "service", `service-${error}`);
      }
      if (!isRecord(event.message) || !Array.isArray(event.message.content)) invalid("assistant");
      this.readContext(event.message);
      // Partial records come before a complete record without a stop reason. One with a reason is a whole answer that was not streamed.
      const { id, stop_reason: reason } = event.message;
      const whole = typeof reason === "string";
      // After a reported break nothing is left to give up, and a call of this answer may have reached the bridge first.
      const dropped = whole && this.messageId !== null && id !== this.messageId ? this.startOver(id) : [];
      if (whole) this.messageId = id;
      let text = "";
      let thinking = "";
      for (const part of event.message.content) {
        if (!isRecord(part)) invalid("assistant");
        if (part.type === "text") {
          if (typeof part.text !== "string") invalid("assistant");
          text += part.text;
        } else if (part.type === "tool_use") {
          // A request without tools has no one to answer a call.
          if (typeof part.name !== "string" || !part.name || this.allowedTools.size === 0) invalid("assistant-tool");
          if (part.name === TERMINATION_TOOL) continue;
          this.announcedHostTool = true;
          if (typeof part.id !== "string" || !part.id || id !== this.messageId) continue;
          const name = part.name.replace(HOST_TOOL_PREFIX, "");
          const wrong = !this.allowedTools.has(part.name) ? "unknown-tool" : !isRecord(part.input) ? "non-object" : undefined;
          const raw = wrong ? JSON.stringify(part.input) ?? "" : "";
          this.answer.call(part.id, wrong ? name : this.hostToolName(name) ?? name, wrong && { raw, reason: wrong, rawChars: raw.length });
        } else if (part.type === "thinking") {
          // The readable summary the service returns for display; it is empty where the service leaves it out.
          if (typeof part.thinking === "string") thinking += part.thinking;
        } else if (part.type !== "redacted_thinking") {
          invalid(`assistant-${token(part.type)}`);
        }
      }
      const shown = [...dropped, ...this.answer.finishThinking(thinking), ...this.answer.finishText(text)];
      if (whole) this.complete(reason);
      return shown;
    }
    if (event.type === "result") {
      // The turn ends with the calls of this answer, not with what the CLI makes of them.
      if (this.callsHandedOver) return [];
      if (event.permission_denials !== undefined
        && (!Array.isArray(event.permission_denials) || event.permission_denials.length > 0)) invalid("result-permission");
      if (event.subtype !== "success" || event.is_error !== false || typeof event.result !== "string"
        || this.announcedHostTool) throw new ClaudeCodeStreamError("unfinished", `result-${token(event.subtype)}`);
      this.result = true;
      const served = this.context && isRecord(event.modelUsage) ? event.modelUsage[this.context.model] : undefined;
      if (this.context && isRecord(served) && isPositiveSafeInteger(served.contextWindow)) {
        this.context = { ...this.context, contextWindow: served.contextWindow };
      }
      if (event.stop_reason === "max_tokens") this.stopReason = "max_tokens";
      // The result also carries the actual answer. Project it when no assistant text was reported, without duplicating preceding text.
      return this.answer.finishText(this.answer.hasText ? "" : event.result);
    }
    if (event.type === "user" && isRecord(event.message)
      && Array.isArray(event.message.content)) {
      // The CLI continues an answer that reached the output limit or was refused, and records its own prompt for that.
      const continuation = event.isSynthetic === true && (event.parent_tool_use_id === undefined || event.parent_tool_use_id === null);
      if (event.message.content.every((part) => isRecord(part) && (part.type === "tool_result" || (continuation && part.type === "text")))) {
        for (const part of event.message.content) if (isRecord(part) && typeof part.tool_use_id === "string") this.answer.answered(part.tool_use_id);
        return [];
      }
    }
    invalid(`record-${token(event.type)}`);
  }

  private startOver(messageId: unknown): readonly SubscriptionAnswerEvent[] {
    this.messageId = messageId;
    this.announcedHostTool = this.callsHandedOver = false;
    return this.answer.begin();
  }

  private complete(reason: string): void {
    this.callsHandedOver = this.announcedHostTool;
    this.answer.complete(reason !== "tool_use");
  }

  assertComplete(): void {
    if (!this.result) throw new ClaudeCodeStreamError("unfinished", "no-result");
  }

  /** Counts are optional metadata: an unreadable one leaves the context unstated and does not stop the answer. */
  private readContext(message: unknown): void {
    if (!isRecord(message) || typeof message.model !== "string" || !CLAUDE_CODE_MODEL_ID.test(message.model) || !isRecord(message.usage)) return;
    const { input_tokens: fresh, cache_read_input_tokens: statedRead, cache_creation_input_tokens: statedWritten } = message.usage;
    const read = statedRead === undefined ? 0 : statedRead;
    const written = statedWritten === undefined ? 0 : statedWritten;
    if (!isNonNegativeSafeInteger(fresh) || !isNonNegativeSafeInteger(read) || !isNonNegativeSafeInteger(written)) return;
    if (isRecord(message.usage.cache_creation)) {
      const short = isPositiveSafeInteger(message.usage.cache_creation.ephemeral_5m_input_tokens);
      const long = isPositiveSafeInteger(message.usage.cache_creation.ephemeral_1h_input_tokens);
      this.cacheLifetime = short && long ? "mixed" : short ? "5m" : long ? "1h" : undefined;
    }
    this.context = {
      model: message.model, inputTokens: fresh + read + written,
      ...(statedRead === undefined ? {} : { cacheReadTokens: read }),
      ...(statedWritten === undefined ? {} : { cacheWriteTokens: written }),
    };
  }

  private isAllowedTool(name: string): boolean {
    // This termination control cannot be removed while MCP tools remain. It grants no filesystem or process capability.
    return this.allowedTools.has(name) || (this.allowedTools.size > 0 && name === TERMINATION_TOOL);
  }
}
