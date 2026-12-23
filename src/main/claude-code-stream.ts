import { isRecord } from "../shared/is-record.js";
import type { SubscriptionPlanUsageWindow } from "../shared/subscription-plan-usage.js";
import { parseClaudeCodePlanUsage } from "./subscription-plan-usage-parsers.js";

export const CLAUDE_CODE_MCP_SERVER_NAME = "ave-host-tools";
export const CLAUDE_CODE_MAX_PROMPT_BYTES = 512 * 1024;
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
export function claudeCodePrintArgs(mcpConfigPath: string, toolNames: readonly string[], model?: string): string[] {
  if (model !== undefined && !CLAUDE_CODE_MODEL_ID.test(model)) invalid();
  return [
    "-p", "--output-format", "stream-json", "--include-partial-messages", "--verbose",
    "--tools", "", "--permission-mode", "default",
    "--strict-mcp-config", "--mcp-config", mcpConfigPath,
    "--setting-sources", "", "--settings", PRINT_SETTINGS,
    "--disable-slash-commands", "--no-chrome", "--no-session-persistence",
    ...(model !== undefined ? ["--model", model] : []),
    ...(toolNames.length ? ["--allowedTools", toolNames.join(",")] : []),
  ];
}

type ClaudeCodeStreamFailure = "refused" | "unfinished" | "sign-in" | "usage-limit" | "model" | "model-change" | "declined" | "too-long" | "request" | "service";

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

const SERVICE_FAILURES: ReadonlyMap<string, ClaudeCodeStreamFailure> = new Map([
  ["authentication_failed", "sign-in"], ["oauth_org_not_allowed", "sign-in"], ["account_on_hold", "sign-in"],
  ["rate_limit", "usage-limit"], ["billing_error", "usage-limit"],
  ["model_not_found", "model"],
  ["invalid_request", "request"], ["max_output_tokens", "request"],
]);

// A plugin of the authenticated CLI itself. An installed plugin reports its directory and marketplace, also when it borrows a built-in name.
function isAcceptedPlugin(plugin: unknown): boolean {
  return isRecord(plugin) && typeof plugin.name === "string" && plugin.path === "builtin" && plugin.source === `${plugin.name}@builtin`
    && !DISABLED_BUILT_IN_PLUGINS.has(plugin.name);
}

interface ClaudeCodeText {
  readonly type: "text_delta" | "text_replaced" | "reasoning_delta";
  readonly text: string;
}

// Validates each user-requested print stream. Tool announcements never authorize a host call. Ave supplies complete history on every round, so native
// session ids are checked but never resumed.
export class ClaudeCodeStream {
  private sessionId: string | null = null;
  private result = false;
  private announcedHostTool = false;
  private hostToolAccepted = false;
  // The answer so far: what complete records confirmed, and what partial records showed of the block that is still being written.
  private confirmedText = "";
  private partialText = "";
  private partialThinking = "";
  stopReason: "end_turn" | "max_tokens" = "end_turn";
  private readonly allowedTools: ReadonlySet<string>;

  constructor(toolNames: readonly string[], private readonly onPlanUsage?: (windows: readonly SubscriptionPlanUsageWindow[]) => void) {
    this.allowedTools = new Set(toolNames);
  }

  get initialized(): boolean { return this.sessionId !== null; }

  acceptHostCall(): void {
    if (!this.initialized || this.result || this.hostToolAccepted) invalid("host-call");
    this.hostToolAccepted = true;
  }

  accept(event: unknown): readonly ClaudeCodeText[] {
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
        this.partialThinking = "";
        return this.settleText("");
      }
      if (event.event.type !== "content_block_delta" || !isRecord(event.event.delta)) return [];
      const { type, text, thinking } = event.event.delta;
      if (type === "thinking_delta" && typeof thinking === "string") {
        this.partialThinking += thinking;
        return thinking ? [{ type: "reasoning_delta", text: thinking }] : [];
      }
      if (type !== "text_delta") return [];
      if (typeof text !== "string") invalid("stream-event");
      this.partialText += text;
      return text ? [{ type: "text_delta", text }] : [];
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
        throw new ClaudeCodeStreamError(SERVICE_FAILURES.get(error) ?? "service", `service-${error}`);
      }
      if (!isRecord(event.message) || !Array.isArray(event.message.content)) invalid("assistant");
      let text = "";
      let thinking = "";
      for (const part of event.message.content) {
        if (!isRecord(part)) invalid("assistant");
        if (part.type === "text") {
          if (typeof part.text !== "string") invalid("assistant");
          text += part.text;
        } else if (part.type === "tool_use") {
          if (typeof part.name !== "string" || !this.isAllowedTool(part.name)
            || typeof part.id !== "string" || !part.id || !isRecord(part.input)) invalid("assistant-tool");
          if (this.allowedTools.has(part.name)) this.announcedHostTool = true;
        } else if (part.type === "thinking") {
          // The readable summary the service returns for display; it is empty where the service leaves it out.
          if (typeof part.thinking === "string") thinking += part.thinking;
        } else if (part.type !== "redacted_thinking") {
          invalid(`assistant-${token(part.type)}`);
        }
      }
      return [...this.settleThinking(thinking), ...this.settleText(text)];
    }
    if (event.type === "result") {
      if (event.permission_denials !== undefined
        && (!Array.isArray(event.permission_denials) || event.permission_denials.length > 0)) invalid("result-permission");
      if (event.subtype !== "success" || event.is_error !== false || typeof event.result !== "string"
        || (this.announcedHostTool && !this.hostToolAccepted)) throw new ClaudeCodeStreamError("unfinished", `result-${token(event.subtype)}`);
      this.result = true;
      if (event.stop_reason === "max_tokens") this.stopReason = "max_tokens";
      // The result also carries the actual answer. Project it when no assistant text was reported, without duplicating preceding text.
      return this.settleText(this.confirmedText ? "" : event.result);
    }
    if (event.type === "user" && isRecord(event.message)
      && Array.isArray(event.message.content)) {
      // The CLI continues an answer that reached the output limit or was refused, and records its own prompt for that.
      const continuation = event.isSynthetic === true && (event.parent_tool_use_id === undefined || event.parent_tool_use_id === null);
      if (event.message.content.every((part) => isRecord(part) && (part.type === "tool_result" || (continuation && part.type === "text")))) return [];
    }
    invalid(`record-${token(event.type)}`);
  }

  assertComplete(): void {
    if (!this.result) throw new ClaudeCodeStreamError("unfinished", "no-result");
  }

  // A complete record decides the text of its blocks. Partial text that it does not begin with was written for an answer the CLI gave up.
  private settleText(text: string): readonly ClaudeCodeText[] {
    const shown = this.partialText;
    this.partialText = "";
    this.confirmedText += text;
    if (!text.startsWith(shown)) return [{ type: "text_replaced", text: this.confirmedText }];
    return text.length > shown.length ? [{ type: "text_delta", text: text.slice(shown.length) }] : [];
  }

  // Thinking that was shown stays. A complete record adds only what the partial records did not have.
  private settleThinking(thinking: string): readonly ClaudeCodeText[] {
    const shown = this.partialThinking;
    if (!thinking) return [];
    this.partialThinking = "";
    return thinking.startsWith(shown) && thinking.length > shown.length ? [{ type: "reasoning_delta", text: thinking.slice(shown.length) }] : [];
  }

  private isAllowedTool(name: string): boolean {
    // This termination control cannot be removed while MCP tools remain. It grants no filesystem or process capability.
    return this.allowedTools.has(name) || (this.allowedTools.size > 0 && name === "EndConversation");
  }
}
