// Main-owned print transport. Ave retains history and executes host tools.
import { SubscriptionProxyError, subscriptionProxyEnvironment } from "./subscription-proxy.js";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { TextDecoder } from "node:util";
import type { StreamEvent, ToolSchema } from "../engine/llm/types.js";
import { JsonLineReader } from "../lib/json-line-reader.js";
import { CLAUDE_CODE_SUBSCRIPTION_PROVIDER_ID, type ClaudeCodeSubscriptionErrorCode } from "../shared/claude-code-subscription.js";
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
  CLAUDE_CODE_MAX_PROMPT_BYTES,
  CLAUDE_CODE_MCP_SERVER_NAME,
  claudeCodePrintArgs,
  ClaudeCodeStream,
  ClaudeCodeStreamError,
} from "./claude-code-stream.js";
import { forceKillManagedChildProcess, spawnManaged } from "./managed-child-processes.js";
import { writeFileAtomicAtPath } from "./storage/feature-namespace.js";
import { SubscriptionAttachmentTransportError } from "./subscription-attachment-input.js";
import { CodexExecutableLocationError } from "./codex-executable-location.js";
import type { SubscriptionToolBridge } from "./subscription-tool-bridge.js";

import type { ClaudeCodeExecutable } from "./claude-code-executable.js";
import type { SubscriptionPlanUsageWindow } from "../shared/subscription-plan-usage.js";

const MAX_QUEUED_EVENTS = 256;
const ARGUMENT_ERROR_MARKERS = ["error: unknown option ", "error: unknown argument ", "error: too many arguments"] as const;

export interface ClaudeCodeConversationRuntimeOptions {
  readonly onPlanUsage?: (windows: readonly SubscriptionPlanUsageWindow[]) => void;
  readonly resolveRuntime: () => Promise<ClaudeCodeExecutable>;
  readonly runtimeHome: string;
  readonly workspaceDir: string;
  readonly runtimeTempDir: string;
  readonly bridge: SubscriptionToolBridge;
  // A model the service validated against `listModels`; absent: the CLI's default.
  readonly model?: string;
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

  async *streamTurn(text: string, signal?: AbortSignal, attachments?: readonly unknown[]): AsyncIterable<StreamEvent> {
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
    let wake: (() => void) | null = null;
    const queue: StreamEvent[] = [];
    const notify = () => { const next = wake; wake = null; next?.(); };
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
      queue.length = 0;
      notify();
      kill();
    };
    const push = (event: StreamEvent) => {
      if (ended || failure) return;
      if (queue.length >= MAX_QUEUED_EVENTS) { fail(operationFailed()); return; }
      queue.push(event);
      notify();
    };
    const onAbort = () => {
      if (failure) return;
      failure = abortError();
      queue.length = 0;
      notify();
      kill();
    };
    this.activeCancel = onAbort;
    signal?.addEventListener("abort", onAbort, { once: true });
    const assertActive = () => {
      if (failure) throw failure;
      if (this.stopped || signal?.aborted) throw abortError();
    };

    try {
      const runtime = await this.options.resolveRuntime();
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
      bridge.setHandler((call) => {
        if (!stream.initialized || toolBoundary || failure || ended || this.stopped || signal?.aborted) throw operationFailed();
        stream.acceptHostCall();
        toolBoundary = true;
        boundaryTask = setImmediate(() => {
          if (failure || ended || this.stopped || signal?.aborted) return;
          push({ type: "tool_call", id: call.id, name: call.name, input: call.input });
          push({ type: "message_complete", stopReason: "tool_use" });
          if (failure) return;
          ended = true;
          notify();
          kill();
        });
        // An answer would let the CLI start another paid model request before it ends. The call stays open until its connection closes.
        return new Promise<never>(() => undefined);
      });
      const proxy = await subscriptionProxyEnvironment("claude");
      await validateClaudeCodeRuntimeDirectories([runtimeHome, workspaceDir, runtimeTempDir]);
      await runtime.verify();
      assertActive();
      const spawned = this.spawn(runtime.executable, claudeCodePrintArgs(configPath, toolNames, this.options.model), {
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
        onMessage: (message) => {
          if (failure || ended) return;
          try {
            for (const value of stream.accept(message)) {
              if (!toolBoundary && value) push({ type: "text_delta", text: value });
            }
          } catch (error) { fail(streamFailure(error)); }
        },
        onError: () => fail(operationFailed("output")),
      });
      const consume = (chunk: Buffer | string) => {
        if (failure || ended) return;
        try {
          outputBytes += Buffer.byteLength(chunk);
          if (outputBytes > CLAUDE_CODE_MAX_OUTPUT_BYTES) throw operationFailed();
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
          push({ type: "message_complete", stopReason: stream.stopReason });
          ended = true;
          notify();
        } catch (error) { fail(error instanceof ClaudeCodeSubscriptionError ? error : streamFailure(error)); }
      });
      if (!spawned.stdin || !spawned.stdout || !spawned.stderr) fail(operationFailed());
      assertActive();
      spawned.stdin!.end(text, (error?: Error | null) => { if (error) fail(operationFailed()); });
      while (true) {
        if (failure) throw failure;
        const next = queue.shift();
        if (next) { yield next; continue; }
        if (ended) break;
        await new Promise<void>((resolveNext) => { wake = resolveNext; });
      }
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
