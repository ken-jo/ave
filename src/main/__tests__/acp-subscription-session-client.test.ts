import { configureSubscriptionProxy } from "../subscription-proxy.js";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import {
  AcpSubscriptionSessionClient,
  AcpSubscriptionSessionError,
  MAX_ACP_SUBSCRIPTION_IMAGE_BYTES,
  GROK_BUILD_GOVERNED_AGENT_PROFILE,
  type AcpSubscriptionSessionClientOptions,
  type AcpSubscriptionHostRequestObservation,
  ACP_SUBSCRIPTION_IMAGE_ATTACHMENT_LIMITS,
  MAX_ACP_SUBSCRIPTION_IMAGE_ATTACHMENTS,
  MAX_ACP_SUBSCRIPTION_IMAGE_TOTAL_BYTES,
} from "../acp-subscription-session-client.js";
import type { AcpSubscriptionMcpServerConfig } from "../acp-subscription-runtime-config.js";
import { MAX_SUBSCRIPTION_ATTACHMENT_BYTES } from "../subscription-attachment-input.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { collectAsyncIterable } from "../../__tests__/test-helpers.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();
vi.mock("../managed-child-processes.js", async original => (await import("../../__tests__/support/made-up-child.js")).withDirectTreeKill(await original()));

interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

type RequestHandler = (request: RpcMessage, agent: FakeAcpAgent) => void;
type Spawn = NonNullable<AcpSubscriptionSessionClientOptions["spawn"]>;

class FakeAcpAgent extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly requests: RpcMessage[] = [];
  exitCode: number | null = null;
  readonly pid = MADE_UP_PID;
  killed = false;
  private input = "";

  constructor(private readonly handler: RequestHandler) {
    super();
    this.stdin.on("data", (chunk: Buffer | string) => this.consume(String(chunk)));
  }

  kill = vi.fn((_signal?: NodeJS.Signals | number): boolean => {
    this.killed = true;
    return true;
  });

  dispose(): void {
    this.stdin.destroy();
    this.stdout.destroy();
    this.stderr.destroy();
  }

  respond(id: number, result: unknown): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  respondError(id: number, error: unknown): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error })}\n`);
  }

  sessionUpdate(sessionId: string, update: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    })}\n`);
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  hostRequest(id: number, method: string, params: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  }

  private consume(chunk: string): void {
    this.input += chunk;
    for (;;) {
      const newline = this.input.indexOf("\n");
      if (newline < 0) return;
      const line = this.input.slice(0, newline).trim();
      this.input = this.input.slice(newline + 1);
      if (!line) continue;
      const request = JSON.parse(line) as RpcMessage;
      this.requests.push(request);
      this.handler(request, this);
    }
  }
}

interface Harness {
  client: AcpSubscriptionSessionClient;
  agent: FakeAcpAgent;
  runtimeRoot: string;
  spawnCalls: Array<{ command: string; args: ReadonlyArray<string>; options: SpawnOptions }>;
}

const harnesses: Harness[] = [];
const TEST_RUNTIME_PARENT = tmpdir();
beforeEach(() => { vi.stubEnv("SystemRoot", "C:\\Windows"); });
afterEach(() => { vi.unstubAllEnvs(); });
const AVE_BRIDGE_MCP: readonly AcpSubscriptionMcpServerConfig[] = [{
  name: "ave-host-tools",
  command: process.execPath,
  args: ["--ave-acp-mcp", "--stdio"],
  env: {
    ELECTRON_RUN_AS_NODE: "1",
    AVE_SUBSCRIPTION_TOOL_BRIDGE_URL: "http://127.0.0.1:9",
    AVE_SUBSCRIPTION_TOOL_BRIDGE_TOKEN: "test-only-bridge-token",
  },
}];

function standardHandler(provider: "kimi-code" | "grok-build"): RequestHandler {
  const authMethod = provider === "kimi-code" ? "login" : "cached_token";
  return (request, agent) => {
    if (typeof request.id !== "number" || typeof request.method !== "string") return;
    switch (request.method) {
      case "initialize":
        agent.respond(request.id, {
          protocolVersion: 1,
          authMethods: [{ id: authMethod }],
        });
        return;
      case "authenticate":
        agent.respond(request.id, {});
        return;
      case "session/new":
        agent.respond(request.id, { sessionId: "session-123" });
        return;
      case "session/prompt":
        return;
      default:
        throw new Error(`Unexpected ACP request: ${request.method}`);
    }
  };
}

function createHarness(
  provider: "kimi-code" | "grok-build" = "kimi-code",
  options: {
    handler?: RequestHandler;
    onHostRequest?: (request: AcpSubscriptionHostRequestObservation) => void | Promise<void>;
    onPlanUsage?: AcpSubscriptionSessionClientOptions["onPlanUsage"];
    requestTimeoutMs?: number;
    promptTimeoutMs?: number;
    abortGraceMs?: number;
    runtimeArgs?: readonly string[];
    mcpServers?: readonly AcpSubscriptionMcpServerConfig[];
  } = {},
): Harness {
  const runtimeRoot = mkdtempSync(join(TEST_RUNTIME_PARENT, "ave-acp-session-client-"));
  const runtimeHome = join(runtimeRoot, "home");
  const workspaceDir = join(runtimeRoot, "workspace");
  const runtimeTempDir = join(runtimeRoot, "temporary");
  mkdirSync(runtimeHome);
  mkdirSync(workspaceDir);
  mkdirSync(runtimeTempDir);
  const agent = new FakeAcpAgent(options.handler ?? standardHandler(provider));
  const spawnCalls: Harness["spawnCalls"] = [];
  const spawn: Spawn = (command, args, spawnOptions) => {
    spawnCalls.push({ command, args, options: spawnOptions });
    return agent as unknown as ChildProcess;
  };
  let client: AcpSubscriptionSessionClient;
  try {
    client = new AcpSubscriptionSessionClient({
      provider,
      runtimeHome,
      workspaceDir,
      runtimeTempDir,
      resolveExecutable: async () => `C:\\approved\\${provider}.exe`,
      spawn,
      platform: "win32",
      clientVersion: "test-version",
      ...(options.onHostRequest ? { onHostRequest: options.onHostRequest } : {}),
      ...(options.onPlanUsage ? { onPlanUsage: options.onPlanUsage } : {}),
      ...(options.requestTimeoutMs ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
      ...(options.promptTimeoutMs ? { promptTimeoutMs: options.promptTimeoutMs } : {}),
      ...(options.abortGraceMs ? { abortGraceMs: options.abortGraceMs } : {}),
      ...(options.runtimeArgs ? { runtimeArgs: options.runtimeArgs } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
    });
  } catch (error) {
    agent.dispose();
    rmSync(runtimeRoot, { recursive: true, force: true });
    throw error;
  }
  const harness = { client, agent, runtimeRoot, spawnCalls };
  harnesses.push(harness);
  return harness;
}

function createImageHarness() {
  const respondNormally = standardHandler("kimi-code");
  return createHarness("kimi-code", {
    handler: (request, current) => {
      if (request.method === "initialize" && typeof request.id === "number") {
        current.respond(request.id, {
          protocolVersion: 1,
          authMethods: [{ id: "login" }],
          agentCapabilities: { promptCapabilities: { image: true } },
        });
        return;
      }
      respondNormally(request, current);
    },
  });
}

function requestFor(agent: FakeAcpAgent, method: string): RpcMessage {
  const request = agent.requests.find((candidate) => candidate.method === method);
  if (!request) throw new Error(`Missing ${method} request`);
  return request;
}

async function nextTurn(): Promise<void> {
  await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
}

function pngData(byteLength: number): string {
  const bytes = Buffer.alloc(byteLength);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  return bytes.toString("base64");
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.client.stop();
    harness.agent.dispose();
    await cleanupTmpDir(harness.runtimeRoot);
  }
  vi.restoreAllMocks();
});

describe("AcpSubscriptionSessionClient", () => {
  it("says that the configured proxy cannot be used instead of starting", async () => {
    configureSubscriptionProxy(async () => [{ kind: "http", host: "proxy.test", port: 8080, auth: { username: "someone", password: "s3cret" } }]);
    onTestFinished(() => configureSubscriptionProxy(async () => [{ kind: "direct" }]));
    const { client, spawnCalls } = createHarness();
    await expect(client.start()).rejects.toMatchObject({ code: "subscription-proxy-unusable" });
    expect(spawnCalls).toHaveLength(0);
  });

  it("keeps an inherited proxy out of the child when Ave resolves a direct route", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://inherited.test:1");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const { client, spawnCalls } = createHarness();
    await client.start();

    expect(Object.keys(spawnCalls[0]?.options.env ?? {}).filter((name) => /proxy/iu.test(name))).toEqual([]);
  });

  it("starts the child on the proxy Ave resolved, not the inherited one", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://inherited.test:1");
    configureSubscriptionProxy(async () => [{ kind: "http", host: "proxy.test", port: 8080 }]);
    onTestFinished(() => { vi.unstubAllEnvs(); configureSubscriptionProxy(async () => [{ kind: "direct" }]); });
    const { client, spawnCalls } = createHarness();
    await client.start();

    expect(spawnCalls[0]?.options.env).toMatchObject({ HTTPS_PROXY: "http://proxy.test:8080" });
  });

  it("uses JSONL stdin pipes for initialize/authenticate/session/new and streams text plus thought", async () => {
    const { client, agent, spawnCalls } = createHarness();

    await expect(client.start()).resolves.toEqual({ provider: "kimi-code", sessionId: "session-123" });

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]).toMatchObject({
      command: "C:\\approved\\kimi-code.exe",
      args: ["acp"],
      options: {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    });
    expect(agent.requests.slice(0, 3)).toEqual([
      expect.objectContaining({ method: "initialize", params: expect.objectContaining({
        protocolVersion: 1,
        clientInfo: { name: "ave", version: "test-version" },
      }) }),
      expect.objectContaining({ method: "authenticate", params: { method_id: "login" } }),
      expect.objectContaining({ method: "session/new", params: expect.objectContaining({ mcpServers: [] }) }),
    ]);

    const prompt = await client.startPrompt({ text: "hello" });
    const events = prompt.events[Symbol.asyncIterator]();
    agent.sessionUpdate("session-123", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "reasoning" },
    });
    agent.sessionUpdate("session-123", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "answer" },
    });

    expect(await events.next()).toEqual({ value: { type: "reasoning_delta", text: "reasoning" }, done: false });
    expect(await events.next()).toEqual({ value: { type: "text_delta", text: "answer" }, done: false });

    const promptRequest = requestFor(agent, "session/prompt");
    agent.respond(99_999, { stopReason: "end_turn" });
    agent.respond(promptRequest.id as number, { stopReason: "end_turn" });

    expect(await events.next()).toEqual({
      value: { type: "message_complete", stopReason: "end_turn" },
      done: false,
    });
    expect(await events.next()).toEqual({ value: undefined, done: true });
    await expect(prompt.completion).resolves.toEqual({ stopReason: "end_turn" });
  });

  it.each([
    { label: "keeps an answer of many small records", count: 5_000, text: "word ", fits: true },
    { label: "fails closed on more unread text than the limit", count: 40, text: "x".repeat(250_000), fits: false },
  ])("$label that waits to be read", async ({ count, text, fits }) => {
    const { client, agent } = createHarness();
    await client.start();
    const prompt = await client.startPrompt({ text: "write a long answer" });
    for (let index = 0; index < count; index += 1) {
      agent.sessionUpdate("session-123", { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    }
    agent.respond(requestFor(agent, "session/prompt").id as number, { stopReason: "end_turn" });

    if (fits) {
      await expect(prompt.completion).resolves.toEqual({ stopReason: "end_turn" });
      const events = await collectAsyncIterable(prompt.events);
      expect(events).toHaveLength(count + 1);
      expect(events.at(-1)).toEqual({ type: "message_complete", stopReason: "end_turn" });
    } else {
      await expect(prompt.completion).rejects.toMatchObject({ code: "acp-session-operation-failed" });
      await expect(collectAsyncIterable(prompt.events)).rejects.toMatchObject({ code: "acp-session-operation-failed" });
      expect(agent.kill).toHaveBeenCalledWith("SIGKILL");
    }
  });

  it("sends original image blocks only after ACP image capability negotiation", async () => {
    const { client, agent } = createImageHarness();

    await client.start();
    const prompt = await client.startPrompt({
      text: "Inspect the original image.",
      attachments: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    });
    const request = requestFor(agent, "session/prompt");
    expect(request.params).toEqual({
      sessionId: "session-123",
      prompt: [
        { type: "text", text: "Inspect the original image." },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      ],
    });
    agent.respond(request.id as number, { stopReason: "end_turn" });
    await expect(prompt.completion).resolves.toEqual({ stopReason: "end_turn" });
  });

  it("fails closed without ACP image capability and never writes session/prompt", async () => {
    const { client, agent } = createHarness();
    await client.start();

    await expect(client.startPrompt({
      text: "Do not send this image.",
      attachments: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    })).rejects.toMatchObject({ code: "subscription-attachment-not-supported" });
    expect(agent.requests.filter((request) => request.method === "session/prompt")).toHaveLength(0);
  });

  it("accepts an image at the negotiated 256KiB ACP budget", async () => {
    const { client, agent } = createImageHarness();
    await client.start();
    const data = pngData(MAX_ACP_SUBSCRIPTION_IMAGE_BYTES);

    const prompt = await client.startPrompt({
      text: "Fits the ACP native image budget.",
      attachments: [{ type: "image", mimeType: "image/png", data }],
    });
    const request = requestFor(agent, "session/prompt");
    expect(request.params).toMatchObject({
      sessionId: "session-123",
      prompt: [
        { type: "text", text: "Fits the ACP native image budget." },
        { type: "image", mimeType: "image/png", data },
      ],
    });
    agent.respond(request.id as number, { stopReason: "end_turn" });
    await expect(prompt.completion).resolves.toEqual({ stopReason: "end_turn" });
  });

  it("rejects a generic 25MiB image before writing an ACP prompt", async () => {
    const { client, agent } = createImageHarness();
    await client.start();
    const data = pngData(MAX_SUBSCRIPTION_ATTACHMENT_BYTES);

    await expect(client.startPrompt({
      text: "Do not write this oversized ACP image.",
      attachments: [{ type: "image", mimeType: "image/png", data }],
    })).rejects.toMatchObject({ code: "subscription-attachment-too-large" });
    expect(agent.requests.filter((request) => request.method === "session/prompt")).toHaveLength(0);
  });

  it("enforces the ACP aggregate image budget before writing", async () => {
    const { client, agent } = createImageHarness();
    await client.start();
    const eachImage = pngData((MAX_ACP_SUBSCRIPTION_IMAGE_BYTES / 2) + 1);

    await expect(client.startPrompt({
      text: "The total, not either image, exceeds the ACP budget.",
      attachments: [
        { type: "image", mimeType: "image/png", data: eachImage },
        { type: "image", mimeType: "image/png", data: eachImage },
      ],
    })).rejects.toMatchObject({ code: "subscription-attachment-too-large" });
    expect(agent.requests.filter((request) => request.method === "session/prompt")).toHaveLength(0);
  });

  it("forwards exactly one host-created Ave MCP launch descriptor to session/new", async () => {
    const mcpServers: readonly AcpSubscriptionMcpServerConfig[] = [{
      name: "ave-subscription-tools",
      command: process.execPath,
      args: ["--ave-acp-mcp", "--stdio"],
      env: { ELECTRON_RUN_AS_NODE: "1", AVE_ACP_SESSION: "host-created" },
    }];
    const { client, agent } = createHarness("kimi-code", { mcpServers });

    await client.start();

    expect(requestFor(agent, "session/new").params).toMatchObject({ mcpServers });
    expect((requestFor(agent, "session/new").params as { mcpServers: unknown }).mcpServers).toEqual(mcpServers);
  });

  it("rejects arbitrary or multiple MCP launch descriptors before starting an ACP process", () => {
    const trusted: AcpSubscriptionMcpServerConfig = {
      name: "ave-subscription-tools",
      command: process.execPath,
      args: ["--ave-acp-mcp", "--stdio"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };

    expect(() => createHarness("kimi-code", {
      mcpServers: [{ ...trusted, cwd: "C:\\untrusted" } as unknown as AcpSubscriptionMcpServerConfig],
    })).toThrow("invalid-acp-subscription-mcp-server-config");
    expect(() => createHarness("kimi-code", {
      mcpServers: [trusted, trusted],
    })).toThrow("invalid-acp-subscription-mcp-server-config");
  });

  it("keeps the Grok governed profile frozen with a complete MCP-only allowlist", () => {
    expect(GROK_BUILD_GOVERNED_AGENT_PROFILE).toEqual({
      name: "ave-governed-chat",
      description: "Ave governed subscription chat; use only the supplied Ave MCP bridge.",
      promptMode: "full",
      promptBody: "Use only the Ave host MCP bridge. Do not use native tools, external MCP servers, subagents, skills, project instructions, or web tools.",
      tools: ["mcp__ave-host-tools__workspace_read"],
      permissionMode: "dontAsk",
      agentsMd: false,
      discoverSkills: false,
      inheritSkills: false,
      injectDefaultTools: false,
      mcpInheritance: "none",
      skills: [],
    });
    expect(Object.isFrozen(GROK_BUILD_GOVERNED_AGENT_PROFILE)).toBe(true);
    expect(Object.isFrozen(GROK_BUILD_GOVERNED_AGENT_PROFILE.tools)).toBe(true);
    expect(Object.isFrozen(GROK_BUILD_GOVERNED_AGENT_PROFILE.skills)).toBe(true);
    expect(GROK_BUILD_GOVERNED_AGENT_PROFILE.tools).not.toHaveLength(0);
    expect(GROK_BUILD_GOVERNED_AGENT_PROFILE.tools.every((tool) => tool.startsWith("mcp__"))).toBe(true);
  });

  it("preserves the exact Kimi session/new payload without Grok metadata", async () => {
    const { client, agent, runtimeRoot } = createHarness("kimi-code", { mcpServers: AVE_BRIDGE_MCP });

    await client.start();

    const sessionParams = requestFor(agent, "session/new").params;
    expect(sessionParams).toEqual({
      cwd: join(runtimeRoot, "workspace"),
      mcpServers: AVE_BRIDGE_MCP,
    });
    expect(sessionParams).not.toHaveProperty("_meta");
  });

  it("injects the exact governed profile into Grok session/new only", async () => {
    const { client, agent, runtimeRoot } = createHarness("grok-build", { mcpServers: AVE_BRIDGE_MCP });

    await client.start();

    expect(requestFor(agent, "session/new").params).toEqual({
      cwd: join(runtimeRoot, "workspace"),
      mcpServers: AVE_BRIDGE_MCP,
      _meta: { agentProfile: GROK_BUILD_GOVERNED_AGENT_PROFILE },
    });
  });

  it("uses the shared Grok transport and authentication manifest", async () => {
    const { client, agent, spawnCalls } = createHarness("grok-build");

    await expect(client.start()).resolves.toEqual({ provider: "grok-build", sessionId: "session-123" });

    expect(spawnCalls[0]).toMatchObject({ args: ["--no-auto-update", "agent", "stdio"] });
    expect(requestFor(agent, "authenticate")).toMatchObject({
      params: { methodId: "cached_token", _meta: { headless: true } },
    });
  });

  it("reads reported account gauges after authentication and completed prompts", async () => {
    const onPlanUsage = vi.fn();
    const normally = standardHandler("grok-build");
    let usedPercent = 24;
    const { client, agent } = createHarness("grok-build", {
      onPlanUsage,
      handler: (request, current) => {
        if (request.method === "_x.ai/billing") {
          current.respond(request.id as number, { config: {
            creditUsagePercent: usedPercent,
            currentPeriod: { end: "2026-12-01T00:00:00Z" },
            accountId: "private-account",
          } });
        } else normally(request, current);
      },
    });
    await client.start();
    await new Promise<void>((done) => setImmediate(done));
    expect(onPlanUsage).toHaveBeenLastCalledWith([{ id: "current-period", usedPercent: 24,
      resetsAt: Date.parse("2026-12-01T00:00:00Z") }]);
    expect(agent.requests.map((request) => request.method)).toEqual([
      "initialize", "authenticate", "session/new", "_x.ai/billing",
    ]);
    usedPercent = 26;
    const prompt = await client.startPrompt({ text: "continue" });
    agent.respond(requestFor(agent, "session/prompt").id as number, { stopReason: "end_turn" });
    await prompt.completion;
    await new Promise<void>((done) => setImmediate(done));
    expect(onPlanUsage).toHaveBeenLastCalledWith([{ id: "current-period", usedPercent: 26,
      resetsAt: Date.parse("2026-12-01T00:00:00Z") }]);
    expect(JSON.stringify(onPlanUsage.mock.calls)).not.toContain("private-account");
  });

  it.each(["unsupported", "timeout"])("keeps prompts available when optional account telemetry is %s", async (failure) => {
    const onPlanUsage = vi.fn();
    const normally = standardHandler("grok-build");
    const { client, agent } = createHarness("grok-build", {
      onPlanUsage,
      requestTimeoutMs: 5,
      handler: (request, current) => {
        if (request.method === "_x.ai/billing") {
          if (failure === "unsupported") current.respondError(request.id as number, { code: -32601, message: "Method not found" });
        } else normally(request, current);
      },
    });
    await client.start();
    if (failure === "timeout") await new Promise<void>((done) => setTimeout(done, 10));
    const prompt = await client.startPrompt({ text: "continue" });
    agent.respond(requestFor(agent, "session/prompt").id as number, { stopReason: "end_turn" });
    await expect(prompt.completion).resolves.toEqual({ stopReason: "end_turn" });
    expect(agent.kill).not.toHaveBeenCalled();
    expect(onPlanUsage).toHaveBeenCalledWith([]);
  });

  it("ignores an older account response that arrives after a newer sample", async () => {
    const onPlanUsage = vi.fn();
    const normally = standardHandler("grok-build");
    const { client, agent } = createHarness("grok-build", {
      onPlanUsage,
      handler: (request, current) => { if (request.method !== "_x.ai/billing") normally(request, current); },
    });
    await client.start();
    const prompt = await client.startPrompt({ text: "continue" });
    agent.respond(requestFor(agent, "session/prompt").id as number, { stopReason: "end_turn" });
    await prompt.completion;
    const reads = agent.requests.filter((request) => request.method === "_x.ai/billing");
    expect(reads).toHaveLength(2);
    const [firstRead, secondRead] = reads;
    if (!firstRead || !secondRead) throw new Error("Missing overlapping billing requests");
    agent.respond(secondRead.id as number, { config: { creditUsagePercent: 32 } });
    agent.respond(firstRead.id as number, { config: { creditUsagePercent: 28 } });
    await new Promise<void>((done) => setImmediate(done));
    expect(onPlanUsage).toHaveBeenCalledExactlyOnceWith([{ id: "current-period", usedPercent: 32 }]);
  });

  it("never asks unsupported runtimes for account telemetry", async () => {
    const onPlanUsage = vi.fn();
    const { client, agent } = createHarness("kimi-code", { onPlanUsage });
    await client.start();
    expect(agent.requests.some((request) => request.method === "_x.ai/billing")).toBe(false);
    expect(onPlanUsage).not.toHaveBeenCalled();
  });

  it("sends session/cancel on AbortSignal and force-kills after the bounded grace period", async () => {
    const { client, agent } = createHarness("kimi-code", { abortGraceMs: 1 });
    await client.start();
    const abortController = new AbortController();
    const prompt = await client.startPrompt({ text: "cancel me", abortSignal: abortController.signal });
    const iterator = prompt.events[Symbol.asyncIterator]();
    const pendingEvent = iterator.next();

    abortController.abort();

    await expect(pendingEvent).rejects.toMatchObject({ name: "AbortError", code: "acp-session-aborted" });
    await expect(prompt.completion).rejects.toMatchObject({ name: "AbortError", code: "acp-session-aborted" });
    await nextTurn();
    expect(agent.requests).toContainEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "session-123" },
    });
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10));
    expect(agent.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("rejects reverse host permission requests without exposing params and tears down the transport", async () => {
    const onHostRequest = vi.fn();
    const { client, agent } = createHarness("kimi-code", { onHostRequest });
    await client.start();
    const prompt = await client.startPrompt({ text: "no host tools" });
    const iterator = prompt.events[Symbol.asyncIterator]();
    const pendingEvent = iterator.next();

    agent.hostRequest(77, "session/request_permission", {
      command: "do-not-run",
      token: "runtime-secret",
    });

    await expect(pendingEvent).rejects.toMatchObject({ code: "acp-session-host-request-rejected" });
    await nextTurn();
    expect(onHostRequest).toHaveBeenCalledWith({
      provider: "kimi-code",
      sessionId: "session-123",
      requestId: 77,
      method: "session/request_permission",
      kind: "permission",
    });
    expect(JSON.stringify(onHostRequest.mock.calls)).not.toContain("runtime-secret");
    expect(agent.requests).toContainEqual({
      jsonrpc: "2.0",
      id: 77,
      error: { code: -32601, message: "Host capabilities are unavailable" },
    });
    expect(agent.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("reports only the id and the title of an announced tool call", async () => {
    const notes = { begin: vi.fn(), announce: vi.fn() };
    const { client, agent } = createHarness("grok-build", { mcpServers: AVE_BRIDGE_MCP });
    await client.start();
    await client.startPrompt({ text: "read", notes });
    for (const update of [{ toolCallId: "a", title: "ave-host-tools__read", rawInput: { path: "x" } }, { toolCallId: "b" }, { toolCallId: "c", title: "x".repeat(300) }]) {
      agent.sessionUpdate("session-123", { sessionUpdate: "tool_call", ...update });
    }
    agent.sessionUpdate("another-session", { sessionUpdate: "tool_call", toolCallId: "d", title: "read" });
    await nextTurn();
    expect(notes.announce.mock.calls).toEqual([["a", "ave-host-tools__read", false]]);
  });

  it("knows the last call of an answer from what Grok Build reports", async () => {
    const order: string[] = [];
    const notes = { begin: vi.fn(() => { order.push("begin"); }), announce: vi.fn((id: string) => { order.push(id); }) };
    const { client, agent } = createHarness("grok-build", { mcpServers: AVE_BRIDGE_MCP });
    await client.start();
    await client.startPrompt({ text: "read", notes });
    const report = (update: Record<string, unknown>) => agent.notify("_x.ai/session_notification", { sessionId: "session-123", update });
    const streamed = (index: number, id?: string) => report({ sessionUpdate: "tool_call_delta_chunk", tool_index: index, ...(id ? { tool_call_id: id } : {}) });
    const announced = (id: string) => agent.sessionUpdate("session-123", {
      sessionUpdate: "tool_call", toolCallId: id, title: "use_tool", rawInput: { tool_name: "ave-host-tools__read", tool_input: {} },
    });
    report({ sessionUpdate: "response_started" }); streamed(0, "a"); streamed(1, "b"); report({ sessionUpdate: "response_completed" });
    announced("a"); announced("b");
    // No end reported, then a call without an id.
    report({ sessionUpdate: "response_started" }); streamed(0, "c"); announced("c");
    report({ sessionUpdate: "response_started" }); streamed(0, "d"); streamed(-1); report({ sessionUpdate: "response_completed" }); announced("d");
    await nextTurn();
    expect(notes.announce.mock.calls).toEqual([["a", false], ["b", true], ["c", false], ["d", false]].map(([id, last]) => [id, "ave-host-tools__read", last]));
    expect(order).toEqual(["begin", "a", "b", "begin", "c", "begin", "d"]);
  });

  it.each([
    ["without an Ave bridge MCP", undefined],
    ["with the Ave bridge MCP", AVE_BRIDGE_MCP],
  ] as const)("treats raw ACP tool updates as redacted no-ops %s", async (_scenario, mcpServers) => {
    const rawInput = "raw-tool-input-secret";
    const rawOutput = "raw-tool-output-secret";
    const onHostRequest = vi.fn();
    const { client, agent } = createHarness("kimi-code", { mcpServers, onHostRequest });
    await client.start();
    const prompt = await client.startPrompt({ text: "continue normally" });
    const iterator = prompt.events[Symbol.asyncIterator]();

    agent.sessionUpdate("session-123", {
      sessionUpdate: "tool_call",
      toolCallId: "native-tool-1",
      input: { command: "do-not-execute", token: rawInput },
    });
    agent.sessionUpdate("session-123", {
      sessionUpdate: "tool_call_update",
      toolCallId: "native-tool-1",
      status: "completed",
      output: { stdout: rawOutput, token: rawOutput },
    });
    await nextTurn();

    expect(agent.kill).not.toHaveBeenCalled();
    expect(onHostRequest).not.toHaveBeenCalled();
    expect(JSON.stringify(agent.requests)).not.toContain(rawInput);
    expect(JSON.stringify(agent.requests)).not.toContain(rawOutput);
    expect(agent.requests).not.toContainEqual(expect.objectContaining({ method: "session/cancel" }));

    agent.sessionUpdate("session-123", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "safe answer" },
    });
    const promptRequest = requestFor(agent, "session/prompt");
    agent.respond(promptRequest.id as number, { stopReason: "end_turn" });

    const streamed = [
      await iterator.next(),
      await iterator.next(),
      await iterator.next(),
    ];
    expect(streamed).toEqual([
      { value: { type: "text_delta", text: "safe answer" }, done: false },
      { value: { type: "message_complete", stopReason: "end_turn" }, done: false },
      { value: undefined, done: true },
    ]);
    const visible = JSON.stringify(streamed);
    expect(visible).not.toContain(rawInput);
    expect(visible).not.toContain(rawOutput);
    await expect(prompt.completion).resolves.toEqual({ stopReason: "end_turn" });
    expect(agent.kill).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", ""],
    ["oversized", "x".repeat(257)],
    ["non-string", 7],
  ])("rejects a %s method-bearing envelope before it can consume a pending response", async (_label, method) => {
    const { client, agent } = createHarness("kimi-code", {
      handler: (request, current) => {
        if (request.method !== "initialize" || typeof request.id !== "number") return;
        current.stdout.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          method,
          result: {
            protocolVersion: 1,
            authMethods: [{ id: "login" }],
          },
        })}\n`);
      },
    });

    await expect(client.start()).rejects.toMatchObject({ code: "acp-session-invalid-response" });
    expect(agent.requests).toHaveLength(1);
    expect(agent.requests[0]).toMatchObject({ id: 1, method: "initialize" });
    expect(agent.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("fails closed for a session update whose opaque session id does not match", async () => {
    const { client, agent } = createHarness();
    await client.start();
    const prompt = await client.startPrompt({ text: "stay in this session" });
    const iterator = prompt.events[Symbol.asyncIterator]();
    const pendingEvent = iterator.next();

    agent.sessionUpdate("different-session", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "must not leak" },
    });

    await expect(pendingEvent).rejects.toMatchObject({ code: "acp-session-invalid-response" });
    expect(agent.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("projects only a safe schema diagnostic from a session/prompt RPC error", async () => {
    const rawDetail = "Invalid schema for function 'read_project_file': endpoint=private.example token=secret";
    const { client, agent } = createHarness();
    await client.start();
    const prompt = await client.startPrompt({ text: "use a declared host tool" });
    const iterator = prompt.events[Symbol.asyncIterator]();
    const promptRequest = requestFor(agent, "session/prompt");

    agent.respondError(promptRequest.id as number, {
      code: -32_000,
      message: rawDetail,
      data: { statusCode: 400 },
    });

    const failure = await iterator.next().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      code: "acp-session-operation-failed",
      providerError: {
        providerCode: "invalid_function_parameters",
        messagePreview: "Invalid schema for function 'read_project_file'.",
      },
    });
    expect(JSON.stringify(failure)).not.toContain(rawDetail);
    expect(JSON.stringify(failure)).not.toContain("private.example");
    expect(JSON.stringify(failure)).not.toContain("secret");
  });

  it("rejects arbitrary runtime argv instead of allowing provider CLI flag injection", () => {
    expect(() => createHarness("grok-build", { runtimeArgs: ["agent", "stdio", "--unsafe"] })).toThrow(
      expect.objectContaining({
        code: "acp-session-runtime-args-not-allowed",
      }) as AcpSubscriptionSessionError,
    );
  });

  it.each(["initialize", "authenticate", "session/new"])(
    "retains the missing %s startup response and force-kills the managed process",
    async (operation) => {
      const respondNormally = standardHandler("kimi-code");
      const { client, agent } = createHarness("kimi-code", {
        requestTimeoutMs: 5,
        handler: (request, current) => {
          if (request.method !== operation) respondNormally(request, current);
        },
      });

      await expect(client.start()).rejects.toMatchObject({
        code: "acp-session-request-timeout",
        providerError: { transport: { phase: "rpc-timeout", kind: "timeout", operation } },
      });
      expect(agent.kill).toHaveBeenCalledWith("SIGKILL");
    },
  );

  it("preserves the prompt operation through timeout cancellation and its existing grace period", async () => {
    vi.useFakeTimers();
    const respondNormally = standardHandler("kimi-code");
    const { client, agent } = createHarness("kimi-code", {
      promptTimeoutMs: 50, abortGraceMs: 20,
      handler: (request, current) => {
        if (request.method !== "session/cancel") respondNormally(request, current);
      },
    });
    try {
      const prompt = await client.startPrompt({ text: "private-user-input" });
      const failure = prompt.events[Symbol.asyncIterator]().next().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(50);
      expect(await failure).toMatchObject({
        code: "acp-session-prompt-timeout",
        providerError: { transport: { phase: "rpc-timeout", kind: "timeout", operation: "session/prompt" } },
      });
      expect(agent.requests.filter((request) => request.method === "session/cancel")).toHaveLength(1);
      expect(agent.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20);
      expect(agent.kill).toHaveBeenCalledWith("SIGKILL");
      expect(JSON.stringify(await failure)).not.toContain("private-user-input");
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not send session/prompt when cancellation wins during ACP startup", async () => {
    let initializeRequest: RpcMessage | undefined;
    const respondNormally = standardHandler("kimi-code");
    const { client, agent } = createHarness("kimi-code", {
      handler: (request, current) => {
        if (request.method === "initialize") {
          initializeRequest = request;
          return;
        }
        respondNormally(request, current);
      },
    });
    const abortController = new AbortController();
    const pendingPrompt = client.startPrompt({
      text: "cancel before prompt",
      abortSignal: abortController.signal,
    });

    await vi.waitFor(() => expect(initializeRequest).toBeDefined());
    abortController.abort();
    if (typeof initializeRequest?.id !== "number") throw new Error("missing-initialize-request");
    agent.respond(initializeRequest.id, {
      protocolVersion: 1,
      authMethods: [{ id: "login" }],
    });

    await expect(pendingPrompt).rejects.toMatchObject({
      name: "AbortError",
      code: "acp-session-aborted",
    });
    expect(agent.requests.filter((request) => request.method === "session/prompt")).toHaveLength(0);
  });
});

describe("ACP_SUBSCRIPTION_IMAGE_ATTACHMENT_LIMITS", () => {
  it("is the frozen composition of the three exported bounds", () => {
    expect(ACP_SUBSCRIPTION_IMAGE_ATTACHMENT_LIMITS).toEqual({
      maxCount: MAX_ACP_SUBSCRIPTION_IMAGE_ATTACHMENTS,
      maxBytesPerImage: MAX_ACP_SUBSCRIPTION_IMAGE_BYTES,
      maxTotalBytes: MAX_ACP_SUBSCRIPTION_IMAGE_TOTAL_BYTES,
    });
    expect(Object.isFrozen(ACP_SUBSCRIPTION_IMAGE_ATTACHMENT_LIMITS)).toBe(true);
  });
});
