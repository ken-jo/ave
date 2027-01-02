import { refuseNamespaceFileCreation } from "../../__tests__/support/feature-namespace.js";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpSubscriptionRuntimeConfigStore } from "../acp-subscription-runtime-config.js";
import { AcpSubscriptionRuntimeClient } from "../acp-subscription-runtime-client.js";
import type { CodexAppServerClient } from "../codex-app-server-client.js";
import { FallbackProvider } from "../../engine/llm/vercel/fallback-chain.js";
import type { GenericMessage } from "../../engine/llm/types.js";
import { SubscriptionToolBridgeClient, readSubscriptionToolMcpServerConfig } from "../subscription-tool-mcp-server.js";
import { createSubscriptionLlmProvider } from "../subscription-llm-provider.js";
import {
  AcpSubscriptionRuntimeRegistry,
  SubscriptionRuntimeService,
  type AcpSubscriptionSessionClientFactory,
  type AcpSubscriptionSessionTransport,
} from "../subscription-runtime-service.js";
import { AcpSubscriptionSessionClient, type AcpSubscriptionPromptHandle } from "../acp-subscription-session-client.js";
import type { AcpSubscriptionProviderId, AcpSubscriptionStatus } from "../../shared/acp-subscription.js";
import type { AcpSubscriptionMcpServerConfig } from "../acp-subscription-runtime-config.js";
import type { FeatureNamespaceHandle } from "../storage/feature-namespace.js";
import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { collectAsyncIterable } from "../../__tests__/test-helpers.js";
import { claimFakeRuntimeDirectories, createSubscriptionRuntimeNamespace } from "../../__tests__/support/subscription-runtime-namespace.js";
import { RuntimeProcessFixture } from "./support/runtime-process.js";
import { withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();

const roots: string[] = [];

function testNamespace(root: string): FeatureNamespaceHandle {
  return {
    get dir(): string {
      return root;
    },
    async readJson<T>(_name: string, fallback: T): Promise<T> {
      return fallback;
    },
    async writeJson<T>(_name: string, _value: T): Promise<void> {},
    createFile: refuseNamespaceFileCreation,
    async childDir(name: string): Promise<string> {
      const directory = join(root, name);
      mkdirSync(directory, { recursive: true });
      return directory;
    },
  };
}

function configuredClient(provider: AcpSubscriptionProviderId, root: string): AcpSubscriptionRuntimeClient {
  return new AcpSubscriptionRuntimeClient({
    provider,
    runtimeHome: join(root, `client-${provider}-home`),
    workspaceDir: join(root, `client-${provider}-workspace`),
    runtimeTempDir: join(root, `client-${provider}-tmp`),
    executablePath: `C:\\approved\\${provider}.exe`,
    platform: "win32",
  });
}

class FakeSession implements AcpSubscriptionSessionTransport {
  readonly start = vi.fn(async (): Promise<unknown> => ({}));
  readonly cancelActivePrompt = vi.fn(async (): Promise<void> => {});
  readonly stop = vi.fn(async (): Promise<void> => {});

  async startPrompt(_input: { readonly text: string; readonly abortSignal?: AbortSignal }): Promise<AcpSubscriptionPromptHandle> {
    return {
      events: (async function* () {
        yield { type: "text_delta", text: "connected answer" } as const;
        yield { type: "message_complete", stopReason: "end_turn" } as const;
      })(),
      completion: Promise.resolve({ stopReason: "end_turn" }),
      cancel: async (): Promise<void> => {},
    };
  }
}

// A child that signs in, opens a session and answers one prompt with the given session updates.
class AnsweringAcpChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = -1;
  readonly exitCode = null;
  readonly kill = vi.fn(() => true);
  prompt = "";
  prompts = 0;
  private input = "";

  constructor(
    private readonly commands: "before" | "after",
    private readonly answer: readonly object[],
    private readonly outcome: object = { result: { stopReason: "end_turn" } },
  ) {
    super();
    this.stdin.on("data", (chunk) => {
      this.input += String(chunk);
      const lines = this.input.split("\n");
      this.input = lines.pop() ?? "";
      for (const line of lines) this.reply(JSON.parse(line));
    });
  }

  private reply({ id, method, params }: { id: number; method: string; params: { prompt?: { text: string }[] } }): void {
    const send = (updates: readonly object[], outcome: object, resultFirst: boolean) => {
      const frames: object[] = updates.map((update) => ({ method: "session/update", params: { sessionId: "session-1", update } }));
      frames.splice(resultFirst ? 0 : frames.length, 0, { id, ...outcome });
      this.stdout.write(frames.map((frame) => `${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`).join(""));
    };
    if (method === "initialize") send([], { result: { protocolVersion: 1, authMethods: [{ id: "login" }, { id: "cached_token" }] } }, true);
    else if (method === "session/new") {
      send([{ sessionUpdate: "available_commands_update", availableCommands: [] }], { result: { sessionId: "session-1" } }, this.commands === "after");
    }
    else if (method === "session/prompt") {
      this.prompt = params.prompt?.[0]?.text ?? "";
      this.prompts += 1;
      send(this.answer, this.outcome, false);
    } else send([], { result: {} }, true);
  }
}

/** An agent that calls one Ave tool or answers. It ends a cancelled prompt as the protocol says, or with an error. */
class ToolCallingAcpChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = -1;
  exitCode: number | null = null;
  readonly kill = vi.fn(() => true);
  private input = "";
  private promptId: number | undefined;
  private bridge: SubscriptionToolBridgeClient | undefined;

  constructor(private readonly step: { path: string } | { answer: string }, private readonly onCancel: "cancelled" | "error") {
    super();
    this.stdin.on("data", (chunk) => {
      this.input += String(chunk);
      const lines = this.input.split("\n");
      this.input = lines.pop() ?? "";
      for (const line of lines) this.reply(JSON.parse(line));
    });
  }

  private send(frame: object): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  }

  private reply({ id, method, params }: {
    id: number; method: string; params: { mcpServers?: { env: Record<string, string> }[] };
  }): void {
    if (method === "initialize") {
      this.send({ id, result: { protocolVersion: 1, authMethods: [{ id: "login" }, { id: "cached_token" }] } });
    } else if (method === "session/new") {
      this.bridge = new SubscriptionToolBridgeClient(readSubscriptionToolMcpServerConfig(params.mcpServers?.[0]?.env));
      this.send({ id, result: { sessionId: "session-1" } });
    } else if (method === "session/prompt") {
      this.promptId = id;
      if ("path" in this.step) {
        void this.bridge?.callTool("read_project_file", { path: this.step.path }).catch(() => undefined);
        return;
      }
      this.send({ method: "session/update", params: { sessionId: "session-1", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: this.step.answer },
      } } });
      this.send({ id, result: { stopReason: "end_turn" } });
    } else if (method === "session/cancel") {
      this.send({ id: this.promptId, ...(this.onCancel === "cancelled"
        ? { result: { stopReason: "cancelled" } } : { error: { code: -32603, message: "Internal error" } }) });
    } else this.send({ id, result: {} });
  }
}

async function withProvider<T>(
  provider: AcpSubscriptionProviderId,
  spawn: () => EventEmitter | undefined,
  run: (llm: ReturnType<typeof createSubscriptionLlmProvider>) => Promise<T>,
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "ave-acp-answer-"));
  roots.push(root);
  const namespace = testNamespace(root);
  const clients = { "kimi-code": configuredClient("kimi-code", root), "grok-build": configuredClient("grok-build", root) };
  const connected: AcpSubscriptionStatus = {
    provider, runtime: "ready", connection: "connected", pendingLogin: null, pendingDeviceCode: null,
    canOpenVerificationUrl: false, version: "test", promptCapabilities: { image: false, embeddedContext: false },
  };
  vi.spyOn(clients[provider], "getStatus").mockResolvedValue(connected);
  vi.spyOn(clients[provider], "verify").mockResolvedValue(connected);
  const acpRegistry = await AcpSubscriptionRuntimeRegistry.create({
    namespace,
    configStore: new AcpSubscriptionRuntimeConfigStore(namespace),
    clients,
    sessionClientFactory: (options) => new AcpSubscriptionSessionClient({
      ...options, platform: "win32", clientVersion: "test",
      resolveExecutable: async () => "C:\\approved\\agent.exe", spawn: () => spawn() as unknown as ChildProcess,
    }),
  });
  const service = await SubscriptionRuntimeService.create(async () => undefined, {
    namespace: createSubscriptionRuntimeNamespace(), claimRuntimeDirectories: claimFakeRuntimeDirectories,
    claudeCodeReleaseFetch: async () => { throw new Error("Unexpected release metadata request"); },
    codexClient: { stop: vi.fn() } as unknown as CodexAppServerClient, acpRegistry,
  });
  try {
    return await run(createSubscriptionLlmProvider({ selection: { kind: "subscription", provider }, service }));
  } finally {
    await service.stop();
  }
}

// Goes through the repeats of the engine; each send starts the next child.
function answerFrom(provider: AcpSubscriptionProviderId, ...children: AnsweringAcpChild[]) {
  return withProvider(provider, () => (children.length > 1 ? children.shift() : children[0]), (llm) =>
    collectAsyncIterable(new FallbackProvider(llm, [], () => "").streamTurn({
      model: "default", systemPrompt: "Answer.", messages: [{ role: "user", content: "Show me\nan example." }],
    })));
}

afterEach(async () => {
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
  vi.restoreAllMocks();
});

// The clients are built for Windows, also on a runner of another system.
beforeEach(() => { vi.stubEnv("SystemRoot", "C:\\Windows"); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("AcpSubscriptionRuntimeRegistry text sessions", () => {
  it("prepares an isolated v6 Grok runtime, streams through one session, and stops it with the registry", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-acp-registry-"));
    roots.push(root);
    const namespace = testNamespace(root);
    const sessions: FakeSession[] = [];
    const receivedOptions: Parameters<AcpSubscriptionSessionClientFactory>[0][] = [];
    const sessionClientFactory: AcpSubscriptionSessionClientFactory = (options) => {
      receivedOptions.push(options);
      const session = new FakeSession();
      sessions.push(session);
      return session;
    };
    const registry = await AcpSubscriptionRuntimeRegistry.create({
      namespace,
      configStore: new AcpSubscriptionRuntimeConfigStore(namespace),
      clients: {
        "kimi-code": configuredClient("kimi-code", root),
        "grok-build": configuredClient("grok-build", root),
      },
      sessionClientFactory,
    });
    const onHostRequest = vi.fn();

    const mcpServers: readonly AcpSubscriptionMcpServerConfig[] = [{
      name: "ave-subscription-tools",
      command: process.execPath,
      args: ["--ave-acp-mcp", "--stdio"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    }];
    const session = await registry.openTextSession("grok-build", { onHostRequest, mcpServers });

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.start).toHaveBeenCalledOnce();
    expect(receivedOptions[0]).toMatchObject({
      provider: "grok-build",
      resolveExecutable: expect.any(Function),
      runtimeHome: join(root, "acp-v8-grok-build-home"),
      workspaceDir: join(root, "acp-v8-grok-build-workspace"),
      runtimeTempDir: join(root, "acp-v8-grok-build-tmp"),
      mcpServers,
    });
    expect(receivedOptions[0]?.onHostRequest).toBe(onHostRequest);
    expect(readFileSync(join(root, "acp-v8-grok-build-home", "requirements.toml"), "utf8"))
      .toContain('auto_update = false');

    const events = [];
    for await (const event of session.streamTurn("hello")) events.push(event);
    expect(events).toEqual([
      { type: "text_delta", text: "connected answer" },
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    await session.cancelActiveTurn();
    expect(sessions[0]?.cancelActivePrompt).toHaveBeenCalledOnce();

    await registry.stopAll();
    expect(sessions[0]?.stop).toHaveBeenCalledOnce();
  });

  it.each([
    ["kimi-code", "after"], ["kimi-code", "before"], ["grok-build", "after"],
  ] as const)("streams an answer of several lines past updates Ave does not show (%s, commands %s the session opens)", async (provider, commands) => {
    const child = new AnsweringAcpChild(commands, [
      { sessionUpdate: "plan", entries: [] },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "First,\nthink." } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Example:\r\n\n" } },
      { sessionUpdate: "a_later_protocol_update", detail: "not shown" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\tindented\n" } },
    ]);

    await expect(answerFrom(provider, child)).resolves.toEqual([
      { type: "reasoning_delta", text: "First,\nthink." },
      { type: "text_delta", text: "Example:\r\n\n" },
      { type: "text_delta", text: "\tindented\n" },
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    expect(child.prompt).toContain("an example.");
  });

  it.each([
    ["kimi-code", "a usage limit", { error: { code: -32_603, message: "You've reached your weekly usage limit.", data: { code: "provider.api_error" } } }, "subscription-usage-limit"],
    ["grok-build", "a usage limit", { error: { code: -32_603, message: "private detail", data: { status: 402 } } }, "subscription-usage-limit"],
    ["grok-build", "a spent free plan (text)", { error: { code: -32_003, message: "Rate limited", data: "429: subscription:free-usage-exhausted" } }, "subscription-usage-limit"],
    ["grok-build", "a spent free plan (object)", { error: { code: -32_003, message: "Rate limited", data: { message: "subscription:free-usage-exhausted" } } }, "subscription-usage-limit"],
    ["kimi-code", "a rejected sign-in", { error: { code: -32_000, message: "private detail" } }, "subscription-sign-in-rejected"],
    ["grok-build", "a rejected sign-in", { error: { code: -32_603, message: "private detail", data: { status: 401 } } }, "subscription-sign-in-rejected"],
    ["kimi-code", "a declined request", { result: { stopReason: "refusal" } }, "subscription-request-declined"],
  ] as const)("names %s's answer to %s and sends the message once", async (provider, _what, outcome, code) => {
    const child = new AnsweringAcpChild("after", [], outcome);
    const events = await answerFrom(provider, child);
    expect(events).toEqual([expect.objectContaining({
      type: "error", error: code, providerError: expect.objectContaining({ providerCode: code, isRetryable: false }),
    })]);
    expect(child.prompts).toBe(1);
  });

  it.each([
    ["kimi-code", { code: -32_603, message: "private detail", data: { code: "provider.rate_limit" } }],
    ["grok-build", { code: -32_603, message: "Too many requests" }],
    ["grok-build", { code: -32_003, message: "Rate limited", data: "Too many requests" }],
  ] as const)("sends the message again after a short rate limit of %s", async (provider, error) => {
    const limited = new AnsweringAcpChild("after", [], { error });
    const answering = new AnsweringAcpChild("after", [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } },
    ]);
    await expect(answerFrom(provider, limited, answering)).resolves.toEqual([
      { type: "text_delta", text: "answer" },
      { type: "message_complete", stopReason: "end_turn" },
    ]);
    expect([limited.prompts, answering.prompts]).toEqual([1, 1]);
  });

  it("keeps an answer that the program cut at its own request limit and reports that it ended early", async () => {
    const child = new AnsweringAcpChild("after", [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first part" } },
    ], { result: { stopReason: "max_turn_requests" } });
    await expect(answerFrom("kimi-code", child)).resolves.toEqual([
      { type: "text_delta", text: "first part" },
      { type: "message_complete", stopReason: "max_tokens" },
    ]);
  });

  it.each([
    ["kimi-code", "cancelled"], ["kimi-code", "error"], ["grok-build", "cancelled"], ["grok-build", "error"],
  ] as const)("completes a turn with two tool calls and a final answer (%s, cancel ends in %s)", async (provider, onCancel) => {
    const steps = [{ path: "README.md" }, { path: "LICENSE" }, { answer: "Both files are read." }];
    const children = steps.map((step) => new ToolCallingAcpChild(step, onCancel));
    const messages: GenericMessage[] = [{ role: "user", content: "Read both files." }];
    const rounds = await withProvider(provider, () => {
      const child = children.shift();
      if (!child) throw new Error("Unexpected runtime start");
      return child;
    }, async (llm) => {
      const seen = [];
      for (let round = 0; round < steps.length; round += 1) {
        const events = await collectAsyncIterable(llm.streamTurn({
          model: "default", systemPrompt: "Answer.", messages: [...messages],
          tools: [{ name: "read_project_file", description: "Read one project file.", inputSchema: {
            type: "object", properties: { path: { type: "string" } }, required: ["path"],
          } }],
        }));
        seen.push(events);
        const call = events.find((event) => event.type === "tool_call");
        if (call?.type !== "tool_call") break;
        messages.push(
          { role: "assistant", content: "", toolCalls: [{ id: call.id, name: call.name, input: call.input }] },
          { role: "tool_result", toolUseId: call.id, toolName: call.name, content: "file text" },
        );
      }
      return seen;
    });
    const toolRound = (path: string) => [
      { type: "tool_call", id: expect.any(String), name: "read_project_file", input: { path } },
      // This agent does not say that its answer is complete.
      { type: "message_complete", stopReason: "tool_use", callsMayBeMissing: true },
    ];
    expect(rounds).toEqual([
      toolRound("README.md"), toolRound("LICENSE"),
      [{ type: "text_delta", text: "Both files are read." }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
  });
});

describe.each(["kimi-code", "grok-build"] as const)("a %s program the person updates", (provider) => {
  const installed = (path: string, time: number) => {
    writeFileSync(path, `fixture ${time}`, { mode: 0o755 });
    utimesSync(path, time, time);
  };

  // Real clients and registry; only the program itself is a stand-in.
  async function service() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-acp-service-")));
    roots.push(root);
    const namespace = testNamespace(root);
    const program = join(root, process.platform === "win32" ? "cli.exe" : "cli");
    installed(program, 1_700_000_000);
    const checks: string[] = [];
    let signedIn = true;
    const client = (name: AcpSubscriptionProviderId): AcpSubscriptionRuntimeClient => {
      const folder = (part: string) => {
        const path = join(root, `client-${name}-${part}`);
        mkdirSync(path);
        return path;
      };
      return new AcpSubscriptionRuntimeClient({
        provider: name, runtimeHome: folder("home"), workspaceDir: folder("workspace"), runtimeTempDir: folder("tmp"),
        executablePath: name === provider ? program : null,
        spawn: (_command, args) => {
          const child = new RuntimeProcessFixture();
          if (args.includes("--version")) {
            checks.push("version");
            setImmediate(() => { child.stdout.write("cli 1.0.0\n"); setImmediate(() => child.emit("close", 0)); });
          }
          if (args[0] === "logout") setImmediate(() => child.emit("close", 0));
          child.stdin.on("data", (chunk: Buffer) => {
            for (const line of String(chunk).split("\n").filter(Boolean)) {
              const { id, method } = JSON.parse(line) as { id: number; method: string };
              if (method === "authenticate" && !signedIn) {
                child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } })}\n`);
              } else {
                const result = method === "initialize" ? { authMethods: [{ id: provider === "kimi-code" ? "login" : "cached_token" }] } : {};
                child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
              }
            }
          });
          return child as unknown as ChildProcess;
        },
      });
    };
    const registry = await AcpSubscriptionRuntimeRegistry.create({
      namespace, configStore: new AcpSubscriptionRuntimeConfigStore(namespace),
      clients: { "kimi-code": client("kimi-code"), "grok-build": client("grok-build") },
      sessionClientFactory: () => new FakeSession(),
    });
    const created = await SubscriptionRuntimeService.create(async () => undefined, {
      claudeCodeReleaseFetch: vi.fn<typeof fetch>(), namespace, claimRuntimeDirectories: async () => undefined,
      codexClient: { stop: () => undefined } as unknown as CodexAppServerClient, acpRegistry: registry,
    });
    const turn = async () => { await (await created.openTextSession({ kind: "subscription", provider })).stop(); };
    return { program, checks, turn, status: () => created.getStatus(provider), logout: () => created.logout(provider), signOut: () => { signedIn = false; } };
  }

  it("answers the first turn after a restart, and the next one without a new check", async () => {
    const { turn, checks } = await service();
    await turn();
    await turn();
    expect(checks).toHaveLength(1);
  });

  it("answers the next turn after its file was replaced, with one new check", async () => {
    const { turn, checks, program, status } = await service();
    await turn();
    installed(program, 1_700_000_100);
    await turn();
    await turn();
    expect(checks).toHaveLength(2);
    await expect(status()).resolves.toMatchObject({ runtime: "ready", connection: "connected" });
  });

  it.runIf(provider === "grok-build")("is not offered as merely unproven after a sign-out, until its file changes", async () => {
    const { turn, logout, program, status } = await service();
    await turn();
    await logout();
    await expect(status()).resolves.toMatchObject({ connection: "signed-out" });
    await expect(turn()).rejects.toMatchObject({ code: "subscription-chat-unavailable" });
    installed(program, 1_700_000_100);
    await expect(status()).resolves.toMatchObject({ runtime: "unverified", connection: "unknown" });
  });

  it("refuses the turn when the new program finds no sign-in", async () => {
    const { turn, program, signOut } = await service();
    await turn();
    installed(program, 1_700_000_100);
    signOut();
    await expect(turn()).rejects.toMatchObject({ code: "subscription-chat-unavailable" });
  });
});

it.runIf(canCreateSymlinks()).each(["kimi-code", "grok-build"] as const)("keeps the link the person picked for %s and follows it to a new version", async (provider) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-acp-picked-")));
  roots.push(root);
  const versions = ["1", "2"].map((name) => join(root, process.platform === "win32" ? `cli-${name}.exe` : `cli-${name}`)) as [string, string];
  for (const path of versions) writeFileSync(path, "fixture", { mode: 0o755 });
  const link = join(root, process.platform === "win32" ? "cli.exe" : "cli");
  symlinkSync(versions[0], link);
  for (const folder of ["home", "workspace", "tmp"]) mkdirSync(join(root, folder));
  const saved = new Map<string, unknown>();
  const namespace: FeatureNamespaceHandle = {
    ...testNamespace(root), dir: root,
    readJson: async <T>(name: string, fallback: T) => (saved.get(name) as T | undefined) ?? fallback,
    writeJson: async (name, value) => { saved.set(name, value); },
  };
  const client = (executablePath: string | null) => new AcpSubscriptionRuntimeClient({
    provider, executablePath, runtimeHome: join(root, "home"), workspaceDir: join(root, "workspace"), runtimeTempDir: join(root, "tmp"),
    spawn: () => {
      const child = new RuntimeProcessFixture();
      setImmediate(() => { child.stdout.write("cli 1.0.0\n"); setImmediate(() => child.emit("close", 0)); });
      return child as unknown as ChildProcess;
    },
  });
  const configStore = new AcpSubscriptionRuntimeConfigStore(namespace);
  const picked = client(null);
  const registry = await AcpSubscriptionRuntimeRegistry.create({
    namespace, configStore, sessionClientFactory: () => new FakeSession(),
    clients: { "kimi-code": picked, "grok-build": picked },
  });
  await registry.setExecutable(provider, link);
  const restarted = client(await configStore.getExecutable(provider));
  await expect(restarted.checkedExecutable()).resolves.toBe(versions[0]);
  rmSync(link);
  symlinkSync(versions[1], link);
  rmSync(versions[0]);
  await expect(restarted.checkedExecutable()).resolves.toBe(versions[1]);
});
