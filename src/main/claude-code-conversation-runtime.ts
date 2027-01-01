// Main-owned print transport. Ave retains history and executes host tools.
import { SubscriptionEventQueue } from "./subscription-event-queue.js";
import { SubscriptionProxyError, subscriptionProxyEnvironment } from "./subscription-proxy.js";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { TextDecoder } from "node:util";
import type { StreamEvent, ToolSchema } from "../engine/llm/types.js";
import { JsonLineReader } from "../lib/json-line-reader.js";
import { CLAUDE_CODE_MAX_PROMPT_BYTES, CLAUDE_CODE_SUBSCRIPTION_PROVIDER_ID, type ClaudeCodeSubscriptionErrorCode } from "../shared/claude-code-subscription.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import {
  ClaudeCodeSubscriptionError,
  claudeCodeAccount,
  claudeCodeLocationError,
  sanitizedClaudeCodeEnvironment,
  validateClaudeCodeRuntimeDirectories,
} from "./claude-code-subscription-client.js";
import {
  CLAUDE_CODE_MAX_OUTPUT_BYTES,
  CLAUDE_CODE_MCP_SERVER_NAME,
  claudeCodeBlockInput,
  type ClaudeCodeCacheMarks,
  claudeCodePrintArgs,
  ClaudeCodeStream,
  ClaudeCodeStreamError,
} from "./claude-code-stream.js";
import { forceKillManagedChildProcess, spawnManaged } from "./managed-child-processes.js";
import { writeFileAtomicAtPath } from "./storage/feature-namespace.js";
import { SubscriptionAttachmentTransportError } from "./subscription-attachment-input.js";
import { CodexExecutableLocationError } from "./codex-executable-location.js";
import type { SubscriptionToolBridge } from "./subscription-tool-bridge.js";

import type { SubscriptionPlanUsageWindow } from "../shared/subscription-plan-usage.js";

const ARGUMENT_ERROR_MARKERS = ["error: unknown option ", "error: unknown argument ", "error: too many arguments"] as const;

export interface ClaudeCodeConversationRuntimeOptions {
  readonly onPlanUsage?: (windows: readonly SubscriptionPlanUsageWindow[]) => void;
  // Called right before the start, so it names a file that is still the checked one.
  readonly resolveRuntime: () => Promise<string>;
  readonly runtimeHome: string;
  readonly workspaceDir: string;
  readonly runtimeTempDir: string;
  readonly bridge: SubscriptionToolBridge;
  // A model the service validated against `listModels`; absent: the CLI's default.
  readonly model?: string;
  // Shared by the conversations of one service; absent: the chat is sent without a cache marker.
  readonly cacheMarks?: ClaudeCodeCacheMarks;
  readonly spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  readonly platform?: NodeJS.Platform;
}

function operationFailed(reason = "runtime"): ClaudeCodeSubscriptionError {
  return new ClaudeCodeSubscriptionError("claude-code-operation-failed", reason);
}

const STREAM_FAILURE_CODES = Object.freeze({
  refused: "claude-code-runtime-incompatible",
  unfinished: "claude-code-operation-failed",
  "sign-in": "claude-code-sign-in-rejected",
  "usage-limit": "claude-code-usage-limit",
  model: "claude-code-model-unavailable",
  "model-change": "claude-code-model-changed",
  declined: "claude-code-request-declined",
  "too-long": "claude-code-input-too-long",
  request: "claude-code-request-rejected",
  service: "claude-code-operation-failed",
} as const satisfies Record<ClaudeCodeStreamError["failure"], ClaudeCodeSubscriptionErrorCode>);

function streamFailure(error: unknown): ClaudeCodeSubscriptionError {
  return error instanceof ClaudeCodeStreamError
    ? new ClaudeCodeSubscriptionError(STREAM_FAILURE_CODES[error.failure], error.reason) : operationFailed("output");
}

// CLIs before 2.1.300 report a refused request only as an unspecified service failure.
function mayRefuseMarker(error: unknown): boolean {
  return error instanceof ClaudeCodeSubscriptionError && (error.code === "claude-code-request-rejected"
    || (error.code === "claude-code-operation-failed" && error.reason === "service-unknown"));
}

function abortError(): Error {
  const error = new Error("subscription-runtime-aborted");
  error.name = "AbortError";
  return error;
}

export class ClaudeCodeConversationRuntime {
  readonly provider = CLAUDE_CODE_SUBSCRIPTION_PROVIDER_ID;
  private readonly spawn: NonNullable<ClaudeCodeConversationRuntimeOptions["spawn"]>;
  private activeCancel: (() => void) | null = null;
  private running = false;
  private stopped = false;
  private termination: void | Promise<void> = undefined;

  constructor(private readonly options: ClaudeCodeConversationRuntimeOptions) {
    this.spawn = options.spawn ?? ((command, args, spawnOptions) =>
      spawnManaged(command, args, spawnOptions, { label: "claude-code-conversation" }));
  }

  /** `blocks` join to `text`. They let the service reuse the unchanged part of the chat; when that is not possible, `text` is sent as before. */
  async *streamTurn(
    text: string, signal?: AbortSignal, attachments?: readonly unknown[], blocks?: readonly string[],
  ): AsyncIterable<StreamEvent> {
    const marks = this.options.cacheMarks;
    const lifetime = blocks && blocks.length > 1 && !attachments?.length ? marks?.take() : undefined;
    if (blocks && marks && lifetime) {
      let began = false;
      try {
        for await (const event of this.sendTurn(text, signal, attachments, claudeCodeBlockInput(blocks, lifetime))) {
          if (!began) marks.accepted();
          began = true;
          yield event;
        }
        return;
      } catch (error) {
        if (began || !mayRefuseMarker(error)) throw error;
      }
      marks.retrying();
      for await (const event of this.sendTurn(text, signal, attachments)) {
        if (event.type === "message_complete") marks.refused();
        yield event;
      }
      return;
    }
    yield* this.sendTurn(text, signal, attachments);
  }

  private async *sendTurn(
    text: string, signal?: AbortSignal, attachments?: readonly unknown[], blockInput?: string,
  ): AsyncIterable<StreamEvent> {
    if (attachments?.length) throw new SubscriptionAttachmentTransportError("subscription-attachment-not-supported");
    if (this.stopped || this.running || typeof text !== "string" || !text.trim()
      || Buffer.byteLength(text, "utf8") > CLAUDE_CODE_MAX_PROMPT_BYTES) throw operationFailed();
    if (signal?.aborted) throw abortError();
    this.running = true;
    const { bridge, runtimeHome, workspaceDir, runtimeTempDir } = this.options;
    let configPath: string | null = null;
    let child: ChildProcess | null = null;
    let termination: void | Promise<void>;
    let timer: NodeJS.Timeout | undefined;
    let boundaryTask: NodeJS.Immediate | undefined;
    let ended = false;
    let toolBoundary = false;
    let failure: Error | null = null;
    const queue = new SubscriptionEventQueue(() => operationFailed("output"));
    const kill = () => {
      const active = child;
      child = null;
      if (active) {
        termination = forceKillManagedChildProcess(active, "claude-code-turn-cancel");
        this.termination = termination;
      }
      return termination;
    };
    const fail = (error: Error) => {
      if (failure || ended) return;
      failure = error;
      queue.fail(error);
      kill();
    };
    const push = (event: StreamEvent) => {
      if (ended || failure) return;
      if (!queue.push(event)) fail(operationFailed("output"));
    };
    const onAbort = () => {
      if (failure) return;
      failure = abortError();
      queue.fail(failure);
      kill();
    };
    this.activeCancel = onAbort;
    signal?.addEventListener("abort", onAbort, { once: true });
    const assertActive = () => {
      if (failure) throw failure;
      if (this.stopped || signal?.aborted) throw abortError();
    };

    try {
      await validateClaudeCodeRuntimeDirectories([runtimeHome, workspaceDir, runtimeTempDir]);
      assertActive();
      const mcpServers = bridge.tools.length ? {
        [CLAUDE_CODE_MCP_SERVER_NAME]: await bridge.startMcpServer().then((mcp) => ({
          command: mcp.command, args: [...mcp.args], env: { ...mcp.env },
        })),
      } : {};
      assertActive();
      configPath = join(runtimeTempDir, `mcp-${randomUUID()}.json`);
      await writeFileAtomicAtPath(configPath, `${JSON.stringify({ mcpServers })}\n`);
      assertActive();
      const toolNames = claudeCodeMcpToolNames(bridge.tools);
      const stream = new ClaudeCodeStream(toolNames, this.options.onPlanUsage);
      const completed = (stopReason: "tool_use" | "end_turn" | "max_tokens"): StreamEvent => {
        this.options.cacheMarks?.learn(stream.cacheLifetime);
        return { type: "message_complete", stopReason, ...(stream.context ? { subscriptionContext: stream.context } : {}) };
      };
      const endAtCall = (call?: StreamEvent) => {
        toolBoundary = true;
        boundaryTask = setImmediate(() => {
          if (failure || ended || this.stopped || signal?.aborted) return;
          for (const refused of stream.refusedCalls) push({ type: "tool_call", id: `subscription_${randomUUID()}`, input: {}, ...refused });
          if (call) push(call);
          push(completed("tool_use"));
          if (failure) return;
          ended = true;
          queue.finish();
          kill();
        });
      };
      bridge.setHandler((call) => {
        if (!stream.initialized || toolBoundary || failure || ended || this.stopped || signal?.aborted) throw operationFailed();
        stream.acceptHostCall();
        endAtCall({ type: "tool_call", id: call.id, name: call.name, input: call.input });
        // An answer would let the CLI start another paid model request before it ends. The call stays open until its connection closes.
        return new Promise<never>(() => undefined);
      });
      const proxy = await subscriptionProxyEnvironment("claude");
      const executable = await this.options.resolveRuntime();
      assertActive();
      const spawned = this.spawn(executable, claudeCodePrintArgs(configPath, toolNames, this.options.model, blockInput !== undefined), {
        cwd: workspaceDir,
        env: { ...sanitizedClaudeCodeEnvironment(runtimeHome, process.env, this.options.platform, runtimeTempDir,
          claudeCodeAccount(this.options.platform)), ...proxy },
        stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true,
        detached: (this.options.platform ?? process.platform) !== "win32",
      });
      child = spawned;
      timer = setTimeout(() => fail(operationFailed()), TOOL_TIMEOUT_POLICY.subAgentCeilingFloorMs);
      timer.unref();
      let outputBytes = 0;
      const argumentErrorOffsets = ARGUMENT_ERROR_MARKERS.map(() => 0);
      let rejectedArguments = false;
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const reader = new JsonLineReader({
        maxLineBytes: CLAUDE_CODE_MAX_OUTPUT_BYTES,
        onMessage: (message, bytes) => {
          if (failure || ended) return;
          try {
            const values = stream.accept(message);
            // Partial records repeat what the complete ones hold, with a frame around every few characters. Only the text kept from them counts.
            outputBytes += (message as { type?: unknown }).type === "stream_event" ? values.reduce((total, { text }) => total + Buffer.byteLength(text), 0) : bytes;
            if (outputBytes > CLAUDE_CODE_MAX_OUTPUT_BYTES) throw operationFailed();
            if (!toolBoundary) for (const value of values) push(value);
            if (!toolBoundary && stream.refusalsDue) endAtCall();
          } catch (error) { fail(streamFailure(error)); }
        },
        onError: () => fail(operationFailed("output")),
      });
      const consume = (chunk: Buffer | string) => {
        if (failure || ended) return;
        try {
          decoder.decode(typeof chunk === "string" ? Buffer.from(chunk) : chunk, { stream: true });
          reader.write(chunk);
        } catch { fail(operationFailed("output")); }
      };
      spawned.on("error", () => fail(new ClaudeCodeSubscriptionError("claude-code-runtime-unavailable")));
      spawned.stdout?.on("error", () => fail(operationFailed()));
      spawned.stderr?.on("error", () => fail(operationFailed()));
      spawned.stdin?.on("error", () => fail(operationFailed()));
      spawned.stdout?.on("data", consume);
      spawned.stderr?.on("data", (chunk: Buffer | string) => {
        if (failure || ended) return;
        outputBytes += Buffer.byteLength(chunk);
        if (outputBytes > CLAUDE_CODE_MAX_OUTPUT_BYTES) { fail(operationFailed()); return; }
        // Match fixed parser diagnostics across chunks without retaining stderr.
        if (!rejectedArguments) {
          for (const value of typeof chunk === "string" ? Buffer.from(chunk) : chunk) {
            const byte = value >= 65 && value <= 90 ? value + 32 : value;
            for (let index = 0; index < ARGUMENT_ERROR_MARKERS.length; index++) {
              const marker = ARGUMENT_ERROR_MARKERS[index]!;
              const offset = argumentErrorOffsets[index]!;
              argumentErrorOffsets[index] = byte === marker.charCodeAt(offset) ? offset + 1 : byte === marker.charCodeAt(0) ? 1 : 0;
              if (argumentErrorOffsets[index] === marker.length) rejectedArguments = true;
            }
            if (rejectedArguments) break;
          }
        }
      });
      spawned.once("close", (code, exitSignal) => {
        // Keep the exact handle through finally: a settled root can still own a live MCP descendant group in the managed-child registry.
        if (failure || ended) return;
        try {
          decoder.decode();
          // EOF supplies a delimiter to validate a final un-terminated frame.
          reader.write("\n");
          reader.close();
          if (failure) return;
          if (exitSignal) throw operationFailed("exit-signal");
          if (code !== 0) {
            throw !stream.initialized && code !== null && rejectedArguments
              ? new ClaudeCodeSubscriptionError("claude-code-runtime-incompatible", "arguments") : operationFailed("exit-code");
          }
          if (toolBoundary) return;
          stream.assertComplete();
          push(completed(stream.stopReason));
          ended = true;
          queue.finish();
        } catch (error) { fail(error instanceof ClaudeCodeSubscriptionError ? error : streamFailure(error)); }
      });
      if (!spawned.stdin || !spawned.stdout || !spawned.stderr) fail(operationFailed());
      assertActive();
      spawned.stdin!.end(blockInput ?? text, (error?: Error | null) => { if (error) fail(operationFailed()); });
      yield* queue;
    } catch (error) {
      if (error instanceof CodexExecutableLocationError) throw claudeCodeLocationError();
      if (error instanceof ClaudeCodeSubscriptionError || error instanceof SubscriptionProxyError || (error instanceof Error && error.name === "AbortError")) throw error;
      throw operationFailed();
    } finally {
      ended = true;
      this.activeCancel = null;
      bridge.setHandler(null);
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      if (boundaryTask) clearImmediate(boundaryTask);
      try { await kill(); } finally {
        try { if (configPath) await fs.rm(configPath, { force: true }); }
        finally { this.running = false; }
      }
    }
  }

  async cancelActiveTurn(): Promise<void> {
    this.activeCancel?.();
    await this.termination;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.activeCancel?.();
    await this.termination;
    await this.options.bridge.stop();
  }
}

export function claudeCodeMcpToolNames(tools: readonly ToolSchema[]): string[] {
  return tools.map((tool) => `mcp__${CLAUDE_CODE_MCP_SERVER_NAME}__${tool.name}`);
}
