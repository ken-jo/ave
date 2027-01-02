import { deferred } from "../../__tests__/support/deferred.js";
import { describe, expect, it, vi } from "vitest";
import type { StreamEvent, ToolSchema } from "../../engine/llm/types.js";
import {
  MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH,
  isSubscriptionRuntimeUsable,
} from "../../shared/subscription-runtime.js";
import type { AcpSubscriptionStatus } from "../../shared/acp-subscription.js";
import type { CodexSubscriptionStatus } from "../../shared/codex-subscription.js";
import { CodexAppServerError, type CodexAppServerClient, type CodexAppServerClientOptions } from "../codex-app-server-client.js";
import { CodexUserRuntimeError } from "../codex-user-runtime.js";
import { ClaudeCodeSubscriptionError } from "../claude-code-subscription-client.js";
import {
  CodexConversationRuntimeError,
  type CodexConversationRuntime,
  type CodexRawAnswerEvent,
  type CodexConversationRuntimeOptions,
} from "../codex-conversation-runtime.js";
import type { AcpSubscriptionRuntimeRegistry } from "../subscription-runtime-service.js";
import { type AcpSubscriptionAnswerNotes, AcpSubscriptionSessionError } from "../acp-subscription-session-client.js";
import { MAX_ACP_SUBSCRIPTION_IMAGE_BYTES } from "../acp-subscription-session-client.js";
import { DEFAULT_SUBSCRIPTION_IMAGE_ATTACHMENT_LIMITS } from "../subscription-attachment-input.js";
import {
  onSubscriptionRuntimeStatusChanged,
  SubscriptionRuntimeService,
  subscriptionRuntimeErrorCode,
} from "../subscription-runtime-service.js";
import {
  SubscriptionToolBridgeClient,
  readSubscriptionToolMcpServerConfig,
} from "../subscription-tool-mcp-server.js";
import { CALL_REPLY_MS } from "../subscription-call-round.js";
import { SubscriptionToolBridge } from "../subscription-tool-bridge.js";
import { CodexExecutableLocationError } from "../codex-executable-location.js";
import { claimFakeRuntimeDirectories, createSubscriptionRuntimeNamespace as namespace } from "../../__tests__/support/subscription-runtime-namespace.js";

// Release metadata is fetched only by real Linux publisher verification; these services never reach it.
const RELEASE_FETCH = (async () => { throw new Error("Unexpected release metadata request"); }) as unknown as typeof fetch;

const CODEX_CONNECTED: CodexSubscriptionStatus = {
  runtime: "ready",
  connection: "connected",
  planType: "plus",
  pendingLogin: null,
  pendingDeviceCode: null,
  version: "0.153.4",
};

const KIMI_CONNECTED: AcpSubscriptionStatus = {
  provider: "kimi-code",
  runtime: "ready",
  connection: "connected",
  pendingLogin: null,
  pendingDeviceCode: null,
  canOpenVerificationUrl: false,
  version: "test",
  promptCapabilities: { image: false, embeddedContext: false },
};

const GROK_CONNECTED: AcpSubscriptionStatus = {
  provider: "grok-build",
  runtime: "ready",
  connection: "connected",
  pendingLogin: null,
  pendingDeviceCode: null,
  canOpenVerificationUrl: false,
  version: "test",
  promptCapabilities: { image: false, embeddedContext: false },
};

const HOST_TOOL: ToolSchema = {
  name: "read_project_file",
  description: "Read one project file through the normal Ave tool loop.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  },
};

it("projects account quota updates through cached status and clears them at sign-out", async () => {
  let accountOptions: CodexAppServerClientOptions | undefined;
  const client = fakeCodexClient();
  const registry = { stopAll: vi.fn(async () => undefined) } as unknown as AcpSubscriptionRuntimeRegistry;
  const service = await SubscriptionRuntimeService.create(async () => undefined, {
    claudeCodeReleaseFetch: RELEASE_FETCH, namespace: namespace(), claimRuntimeDirectories: claimFakeRuntimeDirectories,
    acpRegistry: registry,
    createCodexAppServerClient: (options) => { accountOptions = options; return client; },
  });
  const announcements: string[] = [];
  const unsubscribe = onSubscriptionRuntimeStatusChanged((provider) => announcements.push(provider));
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    const publish = accountOptions?.onPlanUsage;
    if (!publish) throw new Error("Missing account quota observer");
    expect((await service.getStatus("codex", { allowCached: true })).planUsage).toBeUndefined();
    publish([{ id: "codex:primary", usedPercent: 20, resetsAt: start + 3_600_000 }]);
    await service.getStatus("codex", { allowCached: true });
    expect(client.getStatus).toHaveBeenLastCalledWith(false);
    clock.mockReturnValue(start + 60_000);
    publish([{ id: "codex:primary", usedPercent: 40, resetsAt: start + 3_600_000 }]);
    expect((await service.getStatus("codex", { allowCached: true })).planUsage?.windows[0])
      .toMatchObject({ usedPercent: 40, projectedLimitAt: start + 240_000 });
    expect(announcements).toEqual(["codex", "codex"]);
    publish([{ id: "codex:secondary", usedPercent: 20, resetsAt: start + 3_600_000 }]);
    clock.mockReturnValue(start + 120_000);
    publish([{ id: "codex:secondary", usedPercent: 40, resetsAt: start + 3_600_000 }]);
    expect((await service.getStatus("codex", { allowCached: true })).planUsage?.windows
      .find((row) => row.id === "codex:secondary")?.projectedLimitAt).toBeDefined();
    publish([{ id: "codex:secondary", removed: true }]);
    const remaining = (await service.getStatus("codex", { allowCached: true })).planUsage?.windows;
    expect(remaining?.find((row) => row.id === "codex:secondary")).toBeUndefined();
    expect(remaining?.find((row) => row.id === "codex:primary")?.usedPercent).toBe(40);
    expect(remaining?.some((row) => "removed" in row)).toBe(false);
    publish([]);
    expect((await service.getStatus("codex", { allowCached: true })).planUsage).toBeUndefined();
  } finally {
    clock.mockRestore();
    unsubscribe();
    await service.stop();
  }
});

function fakeCodexClient(): CodexAppServerClient {
  return {
    invalidatePlanUsageReads: vi.fn(),
    getStatus: vi.fn(async () => CODEX_CONNECTED),
    getCachedStatus: vi.fn(() => CODEX_CONNECTED),
    listModels: vi.fn(async () => ({
      status: CODEX_CONNECTED,
      models: [],
    })),
    stop: vi.fn(),
  } as unknown as CodexAppServerClient;
}

function isolationRuntime(): CodexConversationRuntime {
  return {
    verifyIsolation: vi.fn(async () => undefined),
    stop: vi.fn(),
  } as unknown as CodexConversationRuntime;
}

function nextRuntime(runtimes: CodexConversationRuntime[]): CodexConversationRuntime {
  const runtime = runtimes.shift();
  if (!runtime) throw new Error("missing-codex-test-runtime");
  return runtime;
}

function runtimeService(
  acpRegistry: AcpSubscriptionRuntimeRegistry,
  options: Partial<NonNullable<Parameters<typeof SubscriptionRuntimeService.create>[1]>> = {},
) {
  return SubscriptionRuntimeService.create(async () => undefined, { claudeCodeReleaseFetch: RELEASE_FETCH,
    namespace: namespace(), claimRuntimeDirectories: claimFakeRuntimeDirectories,
    codexClient: fakeCodexClient(),
    acpRegistry,
    ...options,
  });
}

describe("SubscriptionRuntimeService", () => {
  it("claims every persistent runtime directory for the current account when it starts", async () => {
    claimFakeRuntimeDirectories.mockClear();
    const service = await SubscriptionRuntimeService.create(async () => undefined, { claudeCodeReleaseFetch: RELEASE_FETCH,
      namespace: namespace(), claimRuntimeDirectories: claimFakeRuntimeDirectories, codexClient: fakeCodexClient(),
      acpRegistry: { stopAll: vi.fn(async () => undefined) } as unknown as AcpSubscriptionRuntimeRegistry,
    });
    try {
      expect(claimFakeRuntimeDirectories).toHaveBeenCalledOnce();
      const root = "C:\\isolated\\subscription-runtimes\\";
      expect(claimFakeRuntimeDirectories.mock.calls[0]![0]).toEqual([
        "codex-v3-home", "codex-v3-home/runtime", "codex-v3-sqlite", "codex-login-v2-workspace", "codex-login-v2-tmp",
        "codex-text-v2-workspace", "codex-text-v2-tmp", "claude-cli-v1-claude-code-home", "claude-cli-v1-claude-code-workspace",
        "claude-cli-v1-claude-code-tmp",
      ].map((name) => `${root}${name}`));
    } finally {
      await service.stop();
    }
  });

  it("refuses to build the Claude Code client without the host release transport instead of using the process-global fetch", async () => {
    // Boot configures the transport (configureClaudeCodeReleaseFetch); this worker never ran boot, so nothing is configured.
    await expect(SubscriptionRuntimeService.create(async () => undefined, {
      namespace: namespace(), claimRuntimeDirectories: claimFakeRuntimeDirectories, codexClient: fakeCodexClient(),
      acpRegistry: { stopAll: vi.fn(async () => undefined) } as unknown as AcpSubscriptionRuntimeRegistry,
    })).rejects.toThrow(/release verification transport is not configured/u);
  });

  it("refuses to start when a persistent runtime directory cannot be claimed", async () => {
    const refusal = new CodexExecutableLocationError("Runtime directory is owned by another account");
    const stopAll = vi.fn(async () => undefined);
    await expect(SubscriptionRuntimeService.create(async () => undefined, { claudeCodeReleaseFetch: RELEASE_FETCH,
      namespace: namespace(), claimRuntimeDirectories: vi.fn(async () => { throw refusal; }), codexClient: fakeCodexClient(),
      acpRegistry: { stopAll } as unknown as AcpSubscriptionRuntimeRegistry,
    })).rejects.toBe(refusal);
  });

  it.each(["kimi-code", "grok-build"] as const)("does not enable signed-out chat after verification (%s)", async (provider) => {
    const status: AcpSubscriptionStatus = { ...KIMI_CONNECTED, provider, connection: "signed-out" };
    const openTextSession = vi.fn();
    const registry = {
      getStatus: vi.fn(async () => status),
      verify: vi.fn(async () => status),
      openTextSession,
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry);
    try {
      expect((await service.verify(provider)).capabilities.chat).toBe(false);
      await expect(service.openTextSession({ kind: "subscription", provider }))
        .rejects.toMatchObject({ code: "subscription-chat-unavailable" });
      expect(openTextSession).not.toHaveBeenCalled();
    } finally {
      await service.stop();
    }
  });

  it("requires isolation verification and shares the fresh v3 Codex auth home with text chat", async () => {
    const clientOptions: CodexAppServerClientOptions[] = [];
    const runtimeOptions: CodexConversationRuntimeOptions[] = [];
    const runtime = isolationRuntime();
    const registry = { stopAll: vi.fn(async () => undefined) } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await SubscriptionRuntimeService.create(async () => undefined, { claudeCodeReleaseFetch: RELEASE_FETCH,
      namespace: namespace(), claimRuntimeDirectories: claimFakeRuntimeDirectories,
      acpRegistry: registry,
      createCodexAppServerClient: (options) => {
        clientOptions.push(options);
        return fakeCodexClient();
      },
      createCodexConversationRuntime: (options) => {
        runtimeOptions.push(options);
        return runtime;
      },
    });

    expect((await service.getStatus("codex")).capabilities.chat).toBe(false);
    const verified = await service.verify("codex");
    expect(verified.capabilities).toMatchObject({
      chat: true,
      images: true,
      imageAttachmentLimits: DEFAULT_SUBSCRIPTION_IMAGE_ATTACHMENT_LIMITS,
    });

    expect(runtime.verifyIsolation).toHaveBeenCalledOnce();
    expect(runtime.stop).toHaveBeenCalledOnce();
    expect(clientOptions).toHaveLength(1);
    expect(runtimeOptions).toHaveLength(1);
    expect(clientOptions[0]?.runtimeHome).toBe(runtimeOptions[0]?.runtimeHome);
    expect(clientOptions[0]?.sqliteHome).toBe(runtimeOptions[0]?.sqliteHome);
    expect(clientOptions[0]?.workspaceDir).not.toBe(runtimeOptions[0]?.workspaceDir);
    expect(clientOptions[0]?.runtimeHome).toContain("codex-v3-home");
    expect(clientOptions[0]?.sqliteHome).toContain("codex-v3-sqlite");
    expect(clientOptions[0]?.runtimeTempDir).not.toBe(runtimeOptions[0]?.runtimeTempDir);
    expect(clientOptions[0]?.runtimeTempDir).toContain("codex-login-v2-tmp");
  });
  it("projects the negotiated Kimi ACP image budget only after verification", async () => {
    const KIMI_WITH_IMAGES: AcpSubscriptionStatus = {
      ...KIMI_CONNECTED,
      promptCapabilities: { image: true, embeddedContext: false },
    };
    const registry = {
      getStatus: vi.fn(async () => KIMI_WITH_IMAGES),
      verify: vi.fn(async () => KIMI_WITH_IMAGES),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry);

    expect((await service.getStatus("kimi-code")).capabilities).toMatchObject({
      chat: false,
      images: false,
      imageAttachmentLimits: null,
    });
    expect((await service.verify("kimi-code")).capabilities).toMatchObject({
      chat: true,
      images: true,
      imageAttachmentLimits: {
        maxCount: 5,
        maxBytesPerImage: MAX_ACP_SUBSCRIPTION_IMAGE_BYTES,
        maxTotalBytes: MAX_ACP_SUBSCRIPTION_IMAGE_BYTES,
      },
    });
  });

  it("rejects model ids above the shared subscription cap before opening a runtime", async () => {
    const registry = { stopAll: vi.fn(async () => undefined) } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry);

    await expect(service.openTextSession({
      kind: "subscription",
      provider: "codex",
      model: "x".repeat(MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH + 1),
    })).rejects.toMatchObject({ code: "subscription-chat-unavailable" });
  });

  it("enables Grok Build after shared ACP verification and exposes negotiated image input", async () => {
    const GROK_WITH_IMAGES: AcpSubscriptionStatus = {
      ...GROK_CONNECTED,
      promptCapabilities: { image: true, embeddedContext: false },
    };
    const rawSession = {
      provider: "grok-build" as const,
      streamTurn: async function* (): AsyncGenerator<StreamEvent> {},
      cancelActiveTurn: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    const registry = {
      getStatus: vi.fn(async () => GROK_WITH_IMAGES),
      verify: vi.fn(async () => GROK_WITH_IMAGES),
      openTextSession: vi.fn(async () => rawSession),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry);

    const verified = await service.verify("grok-build");
    expect(verified).toMatchObject({
      provider: "grok-build",
      runtime: "ready",
      connection: "connected",
      capabilities: {
        chat: true,
        images: true,
        imageAttachmentLimits: {
          maxCount: 5,
          maxBytesPerImage: MAX_ACP_SUBSCRIPTION_IMAGE_BYTES,
        },
      },
    });
    expect((await service.getStatus("grok-build")).capabilities).toMatchObject({ chat: true, images: true });

    const session = await service.openTextSession({
      kind: "subscription",
      provider: "grok-build",
    });
    expect(session.provider).toBe("grok-build");
    expect(registry.openTextSession).toHaveBeenCalledWith("grok-build", expect.any(Object));
    await session.stop();
  });
  it("announces the proof a first turn makes after a restart, once", async () => {
    const rawSession = {
      provider: "grok-build" as const,
      streamTurn: async function* (): AsyncGenerator<StreamEvent> {},
      cancelActiveTurn: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    const registry = {
      getStatus: vi.fn(async () => GROK_CONNECTED),
      verify: vi.fn(async () => GROK_CONNECTED),
      openTextSession: vi.fn(async () => rawSession),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry);
    const announced: string[] = [];
    const unsubscribe = onSubscriptionRuntimeStatusChanged((provider) => announced.push(provider));
    try {
      expect((await service.getStatus("grok-build")).capabilities.chat).toBe(false);
      await (await service.openTextSession({ kind: "subscription", provider: "grok-build" })).stop();
      await (await service.openTextSession({ kind: "subscription", provider: "grok-build" })).stop();
      expect(announced).toEqual(["grok-build"]);
      expect(registry.verify).toHaveBeenCalledTimes(1);
    } finally { unsubscribe(); }
  });
  describe.each([KIMI_CONNECTED, GROK_CONNECTED])("a configured $provider after a restart", (connected) => {
    const { provider } = connected;
    const UNPROVEN: AcpSubscriptionStatus = { ...connected, runtime: "unverified", connection: "unknown", version: null };
    const restarted = async (proof: () => Promise<AcpSubscriptionStatus>) => {
      let status = UNPROVEN;
      const registry = {
        getStatus: vi.fn(async () => status),
        verify: vi.fn(async () => (status = await proof())),
        openTextSession: vi.fn(async () => ({
          provider, streamTurn: async function* (): AsyncGenerator<StreamEvent> {}, cancelActiveTurn: vi.fn(async () => undefined), stop: vi.fn(async () => undefined),
        })),
        stopAll: vi.fn(async () => undefined),
      };
      return { registry, service: await runtimeService(registry as unknown as AcpSubscriptionRuntimeRegistry) };
    };
    const selection = { kind: "subscription", provider } as const;

    it("is proven by the first turn, once for turns that start together", async () => {
      const { registry, service } = await restarted(async () => connected);
      expect(isSubscriptionRuntimeUsable(await service.getStatus(provider))).toBe(true);
      await Promise.all([service.openTextSession(selection), service.getStatus(provider), service.openTextSession(selection)]);
      await service.openTextSession(selection);
      expect(registry.verify).toHaveBeenCalledTimes(1);
      expect(registry.openTextSession).toHaveBeenCalledTimes(3);
    });

    it("opens nothing when the proof finds no sign-in, and no longer counts as usable", async () => {
      const { registry, service } = await restarted(async () => ({ ...connected, connection: "signed-out" }));
      await expect(service.openTextSession(selection)).rejects.toMatchObject({ code: "subscription-chat-unavailable" });
      expect(registry.openTextSession).not.toHaveBeenCalled();
      expect(isSubscriptionRuntimeUsable(await service.getStatus(provider))).toBe(false);
    });

    it("opens nothing when the check fails, and tries again with the next turn", async () => {
      const proof = vi.fn(async () => connected).mockRejectedValueOnce(new Error("no answer"));
      const { registry, service } = await restarted(proof);
      await expect(service.openTextSession(selection)).rejects.toThrow();
      expect(registry.openTextSession).not.toHaveBeenCalled();
      await service.openTextSession(selection);
      expect(registry.openTextSession).toHaveBeenCalledTimes(1);
    });
  });

  it("prevents a held service reference from opening an in-flight session after stop", async () => {
    const { promise: pendingStatus, resolve: resolveStatus } = deferred<AcpSubscriptionStatus>();
    const registry = {
      getStatus: vi.fn(() => pendingStatus),
      verify: vi.fn(async () => KIMI_CONNECTED),
      openTextSession: vi.fn(),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry);

    // The caller holds this instance while status is still resolving. Stopping the singleton must make that retained reference terminal before the pending
    // operation can reach verify/openTextSession.
    const opening = service.openTextSession({ kind: "subscription", provider: "kimi-code" });
    expect(registry.getStatus).toHaveBeenCalledOnce();
    const stopping = service.stop();
    resolveStatus(KIMI_CONNECTED);
    await stopping;

    await expect(opening).rejects.toMatchObject({ code: "subscription-operation-failed" });
    expect(registry.verify).not.toHaveBeenCalled();
    expect(registry.openTextSession).not.toHaveBeenCalled();
    await expect(service.getStatus("kimi-code")).rejects.toMatchObject({
      code: "subscription-operation-failed",
    });
  });

  it("stops a raw ACP session that resolves after the held service stops", async () => {
    const rawSession = {
      provider: "kimi-code" as const,
      streamTurn: async function* (): AsyncGenerator<StreamEvent> {},
      cancelActiveTurn: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    let resolveSession!: (session: typeof rawSession) => void;
    let markOpen!: () => void;
    const pendingSession = new Promise<typeof rawSession>((resolve) => {
      resolveSession = resolve;
    });
    const opened = new Promise<void>((resolve) => {
      markOpen = resolve;
    });
    const registry = {
      getStatus: vi.fn(async () => KIMI_CONNECTED),
      verify: vi.fn(async () => KIMI_CONNECTED),
      openTextSession: vi.fn(() => {
        markOpen();
        return pendingSession;
      }),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry);
    await service.verify("kimi-code");

    const opening = service.openTextSession({ kind: "subscription", provider: "kimi-code" });
    await opened;
    const stopping = service.stop();
    resolveSession(rawSession);
    await stopping;

    await expect(opening).rejects.toMatchObject({ code: "subscription-operation-failed" });
    expect(rawSession.stop).toHaveBeenCalledOnce();
  });

  it("does not restore verified availability when a pending ACP verification loses an executable mutation", async () => {
    let resolveVerification!: (status: AcpSubscriptionStatus) => void;
    let markVerificationStarted!: () => void;
    const pendingVerification = new Promise<AcpSubscriptionStatus>((resolve) => {
      resolveVerification = resolve;
    });
    const verificationStarted = new Promise<void>((resolve) => {
      markVerificationStarted = resolve;
    });
    const registry = {
      getStatus: vi.fn(async () => KIMI_CONNECTED),
      verify: vi.fn(() => {
        markVerificationStarted();
        return pendingVerification;
      }),
      setExecutable: vi.fn(async () => KIMI_CONNECTED),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry);

    const verifying = service.verify("kimi-code");
    await verificationStarted;
    await service.chooseExecutable("kimi-code", "C:\\approved\\kimi.exe");
    resolveVerification(KIMI_CONNECTED);

    await expect(verifying).resolves.toMatchObject({
      capabilities: { chat: false },
    });
    await expect(service.getStatus("kimi-code")).resolves.toMatchObject({
      capabilities: { chat: false },
    });
  });

  it("stops a raw ACP session that resolves after an executable mutation", async () => {
    const rawSession = {
      provider: "kimi-code" as const,
      streamTurn: async function* (): AsyncGenerator<StreamEvent> {},
      cancelActiveTurn: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    let resolveSession!: (session: typeof rawSession) => void;
    let markOpen!: () => void;
    const pendingSession = new Promise<typeof rawSession>((resolve) => {
      resolveSession = resolve;
    });
    const opened = new Promise<void>((resolve) => {
      markOpen = resolve;
    });
    const registry = {
      getStatus: vi.fn(async () => KIMI_CONNECTED),
      verify: vi.fn(async () => KIMI_CONNECTED),
      setExecutable: vi.fn(async () => KIMI_CONNECTED),
      openTextSession: vi.fn(() => {
        markOpen();
        return pendingSession;
      }),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry);
    await service.verify("kimi-code");

    const opening = service.openTextSession({ kind: "subscription", provider: "kimi-code" });
    await opened;
    await service.chooseExecutable("kimi-code", "C:\\approved\\kimi.exe");
    resolveSession(rawSession);

    await expect(opening).rejects.toMatchObject({ code: "subscription-chat-unavailable" });
    expect(rawSession.stop).toHaveBeenCalledOnce();
  });

  it("fails an open result if an executable mutation lands after tracking but before return", async () => {
    const rawSession = {
      provider: "kimi-code" as const,
      streamTurn: async function* (): AsyncGenerator<StreamEvent> {},
      cancelActiveTurn: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    let service!: SubscriptionRuntimeService;
    let markMutationDone!: () => void;
    const mutationDone = new Promise<void>((resolve) => {
      markMutationDone = resolve;
    });
    const registry = {
      getStatus: vi.fn(async () => KIMI_CONNECTED),
      verify: vi.fn(async () => KIMI_CONNECTED),
      setExecutable: vi.fn(async () => KIMI_CONNECTED),
      openTextSession: vi.fn(async () => {
        // The first queued microtask lets trackSession add the wrapper. The second invalidates it before trackVerifiedSession resumes its await.
        queueMicrotask(() => {
          queueMicrotask(() => {
            void service.chooseExecutable("kimi-code", "C:\\approved\\kimi.exe").then(markMutationDone);
          });
        });
        return rawSession;
      }),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    service = await runtimeService(registry);
    await service.verify("kimi-code");

    await expect(service.openTextSession({ kind: "subscription", provider: "kimi-code" }))
      .rejects.toMatchObject({ code: "subscription-chat-unavailable" });
    await mutationDone;
    expect(rawSession.stop).toHaveBeenCalledOnce();
  });

  it("rejects stale and unsupported persisted subscription model selections", async () => {
    const runtimeOptions: CodexConversationRuntimeOptions[] = [];
    const runtime = isolationRuntime();
    const listModels = vi.fn(async () => ({
      status: CODEX_CONNECTED,
      models: [{ id: "current-model", displayName: "Current model", isDefault: true }],
    }));
    const codexClient = {
      getStatus: vi.fn(async () => CODEX_CONNECTED),
      getCachedStatus: vi.fn(() => CODEX_CONNECTED),
      listModels,
      stop: vi.fn(),
    } as unknown as CodexAppServerClient;
    const registry = { stopAll: vi.fn(async () => undefined) } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await SubscriptionRuntimeService.create(async () => undefined, { claudeCodeReleaseFetch: RELEASE_FETCH,
      namespace: namespace(), claimRuntimeDirectories: claimFakeRuntimeDirectories,
      codexClient,
      acpRegistry: registry,
      createCodexConversationRuntime: (options) => {
        runtimeOptions.push(options);
        return runtime;
      },
    });

    expect((await service.verify("codex")).capabilities.chat).toBe(true);
    await expect(service.openTextSession({
      kind: "subscription",
      provider: "codex",
      model: "removed-model",
    })).rejects.toMatchObject({ code: "subscription-model-not-supported" });
    expect(listModels).toHaveBeenCalledOnce();
    expect(runtimeOptions).toHaveLength(1);

    await expect(service.openTextSession({
      kind: "subscription",
      provider: "kimi-code",
      model: "not-supported",
    })).rejects.toMatchObject({ code: "subscription-chat-unavailable" });
    expect(runtimeOptions).toHaveLength(1);
  });

  it("uses the active parent Codex model only when a sub-agent profile candidate is absent from the live catalog", async () => {
    type StartTurnInput = { readonly model?: string | null };
    type TurnCallbacks = {
      onTextDelta?: (event: {
        threadId: string;
        turnId: string;
        itemId: string;
        delta: string;
      }) => void;
    };
    const startTurnInputs: StartTurnInput[] = [];
    const listModels = vi.fn(async () => ({
      status: CODEX_CONNECTED,
      models: [
        { id: "parent-model", displayName: "Parent", isDefault: true },
        { id: "profile-model", displayName: "Profile", isDefault: false },
      ],
    }));
    const codexClient = {
      getStatus: vi.fn(async () => CODEX_CONNECTED),
      getCachedStatus: vi.fn(() => CODEX_CONNECTED),
      listModels,
      stop: vi.fn(),
    } as unknown as CodexAppServerClient;
    const verificationRuntime = isolationRuntime();
    const createTextRuntime = (): CodexConversationRuntime => ({
      startTurn: vi.fn(async (input: StartTurnInput, callbacks: TurnCallbacks) => {
        startTurnInputs.push(input);
        callbacks.onTextDelta?.({
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "item-1",
          delta: "ok",
        });
        return { threadId: "thread-1", turnId: "turn-1", status: "completed" };
      }),
      isTurnActive: vi.fn(() => false),
      interrupt: vi.fn(async () => undefined),
      stop: vi.fn(),
    }) as unknown as CodexConversationRuntime;
    let runtimeCalls = 0;
    const audit = vi.fn();
    const registry = { stopAll: vi.fn(async () => undefined) } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await SubscriptionRuntimeService.create(async () => undefined, { claudeCodeReleaseFetch: RELEASE_FETCH,
      namespace: namespace(), claimRuntimeDirectories: claimFakeRuntimeDirectories,
      codexClient,
      acpRegistry: registry,
      audit,
      createCodexConversationRuntime: () => {
        runtimeCalls += 1;
        return runtimeCalls === 1 ? verificationRuntime : createTextRuntime();
      },
    });

    try {
      await service.verify("codex");
      const parentSelection = {
        kind: "subscription" as const,
        provider: "codex" as const,
        model: "parent-model",
      };
      const staleProfileSession = await service.openTextSession(
        { kind: "subscription", provider: "codex", model: "removed-profile-model" },
        { fallbackSelection: parentSelection },
      );
      for await (const _event of staleProfileSession.streamTurn("Run the child task.")) {
      }
      await staleProfileSession.stop();

      const verifiedProfileSession = await service.openTextSession(
        { kind: "subscription", provider: "codex", model: "profile-model" },
        { fallbackSelection: parentSelection },
      );
      for await (const _event of verifiedProfileSession.streamTurn("Run the child task.")) {
      }
      await verifiedProfileSession.stop();

      expect(startTurnInputs.map((input) => input.model)).toEqual([
        "parent-model",
        "profile-model",
      ]);
      expect(listModels).toHaveBeenCalledTimes(2);
      expect(audit.mock.calls).toEqual([[
        { provider: "codex", outcome: "model-fallback" },
      ]]);

    } finally {
      await service.stop();
    }
  });

  it("emits completed Codex usage as separate non-billable subscription telemetry", async () => {
    const verificationRuntime = isolationRuntime();
    const textRuntime = {
      startTurn: vi.fn(async (
        _input: unknown,
        callbacks: { onTextDelta?: (event: { threadId: string; turnId: string; itemId: string; delta: string }) => void },
      ) => {
        callbacks.onTextDelta?.({
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "message-1",
          delta: "Reported answer",
        });
        return {
          threadId: "thread-1",
          turnId: "turn-1",
          status: "completed" as const,
          tokenUsage: {
            inputTokens: 71,
            outputTokens: 13,
            totalTokens: 96,
            cachedInputTokens: 47,
            cacheWriteInputTokens: 5,
            reasoningOutputTokens: 8,
            modelContextWindow: 128_000,
          },
        };
      }),
      isTurnActive: vi.fn(() => false),
      interrupt: vi.fn(async () => undefined),
      stop: vi.fn(),
    } as unknown as CodexConversationRuntime;
    const runtimes = [verificationRuntime, textRuntime];
    const registry = { stopAll: vi.fn(async () => undefined) } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry, {
      createCodexConversationRuntime: () => nextRuntime(runtimes),
    });

    try {
      await service.verify("codex");
      const textSession = await service.openTextSession({ kind: "subscription", provider: "codex" });
      const events: StreamEvent[] = [];
      for await (const event of textSession.streamTurn("Report this completed turn.")) events.push(event);

      expect(events).toEqual([
        { type: "text_delta", text: "Reported answer" },
        {
          type: "message_complete",
          stopReason: "end_turn",
          subscriptionUsage: {
            provider: "codex",
            model: "default",
            source: "provider-reported",
            billable: false,
            inputTokens: 71,
            outputTokens: 13,
            totalTokens: 96,
            cacheReadTokens: 47,
            cacheWriteTokens: 5,
            reasoningOutputTokens: 8,
            contextWindow: 128_000,
          },
        },
      ]);
      expect(events[1]).not.toHaveProperty("usage");
      await textSession.stop();
    } finally {
      await service.stop();
    }
  });

  it("invalidates safe availability when an ACP runtime requests a native host capability", async () => {
    let onHostRequest: ((request: { kind: "permission" | "tool" | "other" }) => void | Promise<void>) | undefined;
    const session = {
      provider: "kimi-code" as const,
      streamTurn: vi.fn(),
      cancelActiveTurn: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    const verify = vi.fn(async () => KIMI_CONNECTED);
    const registry = {
      getStatus: vi.fn(async () => KIMI_CONNECTED),
      verify,
      openTextSession: vi.fn(async (_provider: string, options?: {
        onHostRequest?: (request: { kind: "permission" | "tool" | "other" }) => void | Promise<void>;
      }) => {
        onHostRequest = options?.onHostRequest;
        return session;
      }),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry);

    await service.openTextSession({ kind: "subscription", provider: "kimi-code" });
    expect(verify).toHaveBeenCalledOnce();
    expect((await service.getStatus("kimi-code")).capabilities.chat).toBe(true);
    // Any auth/runtime mutation terminates an existing provider session first.
    await service.verify("kimi-code");
    expect(session.stop).toHaveBeenCalledOnce();
    await onHostRequest?.({ kind: "tool" });

    expect((await service.getStatus("kimi-code")).capabilities.chat).toBe(false);
  });
  it("fails closed before emitting a bridged tool call when a native ACP tool request races it", async () => {
    let onHostRequest: ((request: { kind: "permission" | "tool" | "other" }) => void | Promise<void>) | undefined;
    const { promise: transportStarted, resolve: signalTransportStarted } = deferred<void>();
    const session = {
      provider: "kimi-code" as const,
      streamTurn: vi.fn(async function* () {
        signalTransportStarted?.();
        await new Promise<void>(() => undefined);
      }),
      cancelActiveTurn: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    const registry = {
      getStatus: vi.fn(async () => KIMI_CONNECTED),
      verify: vi.fn(async () => KIMI_CONNECTED),
      openTextSession: vi.fn(async (_provider: string, options?: {
        onHostRequest?: (request: { kind: "permission" | "tool" | "other" }) => void | Promise<void>;
      }) => {
        onHostRequest = options?.onHostRequest;
        return session;
      }),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const setHandler = vi.spyOn(SubscriptionToolBridge.prototype, "setHandler");
    const service = await runtimeService(registry);

    try {
      const textSession = await service.openTextSession(
        { kind: "subscription", provider: "kimi-code" },
        { tools: [HOST_TOOL] },
      );
      const iterator = textSession.streamTurn("Use the Ave project tool.")[Symbol.asyncIterator]();
      const emitted: StreamEvent[] = [];
      const firstEvent = iterator.next().then((result) => {
        if (!result.done) emitted.push(result.value);
        return result;
      });
      await transportStarted;

      const bridgeHandler = setHandler.mock.calls[0]?.[0];
      expect(bridgeHandler).toBeTypeOf("function");
      expect(onHostRequest).toBeTypeOf("function");
      if (!bridgeHandler || !onHostRequest) throw new Error("test-bridge-handler-missing");

      // Do not await: this schedules the bridge emission, then the raw ACP host request arrives within the same event-loop turn.
      void bridgeHandler({
        id: "subscription_test_tool",
        name: HOST_TOOL.name,
        input: { path: "README.md" },
      });
      void onHostRequest({ kind: "tool" });

      await expect(firstEvent).rejects.toMatchObject({ code: "subscription-operation-failed" });
      expect(emitted).toEqual([]);
    } finally {
      await service.stop();
      setHandler.mockRestore();
    }
  });
  it("converts a safe ACP transport diagnostic into a generic stream event", async () => {
    const session = {
      provider: "kimi-code" as const,
      streamTurn: async function* () {
        throw new AcpSubscriptionSessionError("acp-session-operation-failed", {
          origin: "provider",
          statusCode: 400,
          providerCode: "invalid_function_parameters",
          classification: "unknown",
          messagePreview: "Invalid schema for function 'read_project_file'.",
        });
      },
      cancelActiveTurn: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    const registry = {
      getStatus: vi.fn(async () => KIMI_CONNECTED),
      verify: vi.fn(async () => KIMI_CONNECTED),
      openTextSession: vi.fn(async () => session),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry);

    try {
      await service.verify("kimi-code");
      const textSession = await service.openTextSession({ kind: "subscription", provider: "kimi-code" });
      const events: StreamEvent[] = [];
      for await (const event of textSession.streamTurn("read the project")) events.push(event);

      expect(events).toEqual([{
        type: "error",
        error: "Subscription runtime operation failed.",
        providerError: {
          origin: "provider",
          statusCode: 400,
          providerCode: "invalid_function_parameters",
          classification: "unknown",
          messagePreview: "Invalid schema for function 'read_project_file'.",
        },
      }]);
      await textSession.stop();
    } finally {
      await service.stop();
    }
  });

  it("turns an ACP MCP bridge call into the normal Ave tool boundary", async () => {
    const steps: string[] = [];
    let mcpServers: readonly {
      readonly env: Readonly<Record<string, string>>;
    }[] | undefined;
    const session = {
      provider: "kimi-code" as const,
      streamTurn: async function* () {
        const descriptor = mcpServers?.[0];
        if (!descriptor) throw new Error("missing-ave-mcp-bridge");
        const client = new SubscriptionToolBridgeClient(readSubscriptionToolMcpServerConfig({
          AVE_SUBSCRIPTION_TOOL_BRIDGE_URL: descriptor.env.AVE_SUBSCRIPTION_TOOL_BRIDGE_URL,
          AVE_SUBSCRIPTION_TOOL_BRIDGE_TOKEN: descriptor.env.AVE_SUBSCRIPTION_TOOL_BRIDGE_TOKEN,
        }));
        const { content } = await client.callTool(HOST_TOOL.name, { path: "README.md" });
        steps.push(JSON.stringify(content));
      },
      cancelActiveTurn: vi.fn(async () => { steps.push("cancelled"); }),
      stop: vi.fn(async () => undefined),
    };
    const registry = {
      getStatus: vi.fn(async () => KIMI_CONNECTED),
      verify: vi.fn(async () => KIMI_CONNECTED),
      openTextSession: vi.fn(async (_provider: string, options?: {
        mcpServers?: readonly { readonly env: Readonly<Record<string, string>> }[];
      }) => {
        mcpServers = options?.mcpServers;
        return session;
      }),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry);

    try {
      const textSession = await service.openTextSession(
        { kind: "subscription", provider: "kimi-code" },
        { tools: [HOST_TOOL] },
      );
      const events: StreamEvent[] = [];
      for await (const event of textSession.streamTurn("Read the project README.")) events.push(event);

      expect(events).toEqual([
        {
          type: "tool_call",
          id: expect.stringMatching(/^subscription_[A-Za-z0-9-]+$/u),
          name: "read_project_file",
          input: { path: "README.md" },
        },
        { type: "message_complete", stopReason: "tool_use", callsMayBeMissing: true },
      ]);
      // An answer could let the agent start another model request. The stop of the bridge releases the call.
      expect(steps).toEqual(["cancelled"]);
      await textSession.stop();
      expect(session.stop).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(steps).toEqual(["cancelled", expect.stringContaining("unavailable")]));
    } finally {
      await service.stop();
    }
  });
  describe.each([KIMI_CONNECTED, GROK_CONNECTED])("a prompt that rejects around a tool call ($provider)", (connected) => {
    // The prompt rejects as the real client's does: on the cancel that ends the tool round, or on its own before that.
    const toolTurn = async (run: (turn: {
      iterator: AsyncIterator<StreamEvent>;
      callTool: () => void;
      reject: (error: Error) => void;
      hostRequest: () => void;
      abort: () => void;
    }) => Promise<void>, onCancel: (turn: { reject: (error: Error) => void; hostRequest: () => void }) => void = ({ reject }) => {
      reject(Object.assign(new Error("cancelled"), { name: "AbortError" }));
    }) => {
      let rejectPrompt: (error: Error) => void = () => undefined;
      const prompt = new Promise<never>((_resolve, reject) => { rejectPrompt = reject; });
      const started = deferred<void>();
      let onHostRequest: ((request: { kind: "tool" }) => void) | undefined;
      const hostRequest = () => onHostRequest?.({ kind: "tool" });
      const session = {
        provider: connected.provider,
        streamTurn: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => {
          started.resolve();
          return await prompt;
        } }) }),
        cancelActiveTurn: vi.fn(async () => { onCancel({ reject: rejectPrompt, hostRequest }); }),
        stop: vi.fn(async () => undefined),
      };
      const registry = {
        getStatus: vi.fn(async () => connected), verify: vi.fn(async () => connected),
        openTextSession: vi.fn(async (_provider: string, options?: { onHostRequest?: typeof onHostRequest }) => {
          onHostRequest = options?.onHostRequest;
          return session;
        }),
        stopAll: vi.fn(async () => undefined),
      } as unknown as AcpSubscriptionRuntimeRegistry;
      const setHandler = vi.spyOn(SubscriptionToolBridge.prototype, "setHandler");
      const service = await runtimeService(registry);
      const controller = new AbortController();
      try {
        const textSession = await service.openTextSession({ kind: "subscription", provider: connected.provider }, { tools: [HOST_TOOL] });
        const iterator = textSession.streamTurn("Use the tool.", controller.signal)[Symbol.asyncIterator]();
        const first = iterator.next();
        await started.promise;
        const handler = setHandler.mock.calls[0]?.[0];
        if (!handler) throw new Error("test-bridge-handler-missing");
        await run({
          iterator: { next: vi.fn(() => iterator.next()).mockImplementationOnce(() => first) },
          callTool: () => { void handler({ id: "subscription_test_tool", name: HOST_TOOL.name, input: { path: "README.md" } }); },
          reject: rejectPrompt, hostRequest, abort: () => controller.abort(),
        });
      } finally {
        await service.stop();
        setHandler.mockRestore();
      }
    };
    const settled = () => new Promise<void>((resolve) => { setImmediate(() => setImmediate(resolve)); });

    it("keeps the delivered tool round when the cancel rejects the prompt before the round is read to its end", () => toolTurn(async ({ iterator, callTool }) => {
      callTool();
      await expect(iterator.next()).resolves.toMatchObject({ value: { type: "tool_call" } });
      await settled();
      await expect(iterator.next()).resolves.toMatchObject({ value: { type: "message_complete", stopReason: "tool_use" } });
      await expect(iterator.next()).resolves.toMatchObject({ done: true });
    }));

    it("fails the turn when the agent also asks for a capability of its own", () => toolTurn(async ({ iterator, callTool }) => {
      callTool();
      await expect(iterator.next()).rejects.toMatchObject({ code: "subscription-operation-failed" });
    }, ({ reject, hostRequest }) => { hostRequest(); reject(new Error("closed")); }));

    it("runs no tool call when the transport fails before the round is delivered, and names it", () => toolTurn(async ({ iterator, callTool, reject }) => {
      callTool();
      reject(new Error("closed"));
      await expect(iterator.next()).resolves.toMatchObject({ value: { type: "tool_call", input: {}, invalidInput: { reason: "not-run" } } });
      await expect(iterator.next()).rejects.toMatchObject({ code: "subscription-operation-failed" });
    }));

    it("delivers no tool call when the person stops the turn before the round is delivered", () => toolTurn(async ({ iterator, callTool, abort }) => {
      callTool();
      abort();
      await expect(iterator.next()).rejects.toMatchObject({ code: "subscription-operation-failed" });
    }));

    it("stays stopped when the person stops the turn after the round is delivered", () => toolTurn(async ({ iterator, callTool, abort }) => {
      callTool();
      await expect(iterator.next()).resolves.toMatchObject({ value: { type: "tool_call" } });
      abort();
      await expect(iterator.next()).rejects.toMatchObject({ code: "subscription-operation-failed" });
    }));
  });

  it("does not forward late ACP output after abort before cancellation settles", async () => {
    const { promise: transportStarted, resolve: signalTransportStarted } = deferred<void>();
    const { promise: lateOutputReleased, resolve: releaseLateOutput } = deferred<void>();
    const { promise: lateOutputConsumed, resolve: signalLateOutputConsumed } = deferred<void>();
    const { promise: cancellationStarted, resolve: signalCancellationStarted } = deferred<void>();
    const { promise: cancellationReleased, resolve: releaseCancellation } = deferred<void>();
    const session = {
      provider: "kimi-code" as const,
      streamTurn: async function* () {
        signalTransportStarted();
        await lateOutputReleased;
        yield { type: "text_delta", text: "late ACP output" } as StreamEvent;
        signalLateOutputConsumed();
      },
      cancelActiveTurn: vi.fn(async () => {
        signalCancellationStarted();
        await cancellationReleased;
      }),
      stop: vi.fn(async () => undefined),
    };
    const registry = {
      getStatus: vi.fn(async () => KIMI_CONNECTED),
      verify: vi.fn(async () => KIMI_CONNECTED),
      openTextSession: vi.fn(async () => session),
      stopAll: vi.fn(async () => undefined),
    } as unknown as AcpSubscriptionRuntimeRegistry;
    const audit = vi.fn();
    const service = await runtimeService(registry, {
      audit,
    });
    try {
      await service.verify("kimi-code");
      const textSession = await service.openTextSession({ kind: "subscription", provider: "kimi-code" });
      const controller = new AbortController();
      const iterator = textSession.streamTurn("Cancel before output.", controller.signal)[Symbol.asyncIterator]();
      const firstEvent = iterator.next();
      await transportStarted;

      controller.abort();
      await cancellationStarted;
      releaseLateOutput();
      await lateOutputConsumed;
      releaseCancellation();

      await expect(firstEvent).rejects.toMatchObject({ code: "subscription-operation-failed" });
      expect(session.cancelActiveTurn).toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
      expect((await service.getStatus("kimi-code")).capabilities.chat).toBe(true);
    } finally {
      releaseLateOutput();
      releaseCancellation();
      await service.stop();
    }
  });

  it("does not forward late Codex deltas after abort before interruption settles", async () => {
    type FakeTurnResult = {
      threadId: string;
      turnId: string;
      status: "completed" | "interrupted" | "failed";
    };
    type CallbackProbe = {
      onTextDelta?: (event: { delta: string }) => void;
      onReasoningDelta?: (event: { delta: string }) => void;
    };
    let callbacks: CallbackProbe | undefined;
    const { promise: turnStarted, resolve: signalTurnStarted } = deferred<void>();
    let resolveTurn: (result: FakeTurnResult) => void = () => {};
    const { promise: interruptStarted, resolve: signalInterruptStarted } = deferred<void>();
    const { promise: interruptReleased, resolve: releaseInterrupt } = deferred<void>();
    const verificationRuntime = isolationRuntime();
    const textRuntime = {
      startTurn: vi.fn((_input: unknown, nextCallbacks: CallbackProbe) => {
        callbacks = nextCallbacks;
        signalTurnStarted();
        return new Promise<FakeTurnResult>((resolve) => {
          resolveTurn = resolve;
        });
      }),
      isTurnActive: vi.fn(() => true),
      interrupt: vi.fn(async () => {
        signalInterruptStarted();
        await interruptReleased;
      }),
      stop: vi.fn(),
    } as unknown as CodexConversationRuntime;
    const runtimes = [verificationRuntime, textRuntime];
    const registry = { stopAll: vi.fn(async () => undefined) } as unknown as AcpSubscriptionRuntimeRegistry;
    const service = await runtimeService(registry, {
      createCodexConversationRuntime: () => nextRuntime(runtimes),
    });
    try {
      await service.verify("codex");
      const textSession = await service.openTextSession({ kind: "subscription", provider: "codex" });
      const controller = new AbortController();
      const iterator = textSession.streamTurn("Cancel before output.", controller.signal)[Symbol.asyncIterator]();
      const firstEvent = iterator.next();
      await turnStarted;
      expect(callbacks).toBeDefined();

      controller.abort();
      await interruptStarted;
      callbacks?.onTextDelta?.({ delta: "late text" });
      callbacks?.onReasoningDelta?.({ delta: "late reasoning" });
      releaseInterrupt();
      resolveTurn({ threadId: "thread-1", turnId: "turn-1", status: "interrupted" });

      await expect(firstEvent).rejects.toMatchObject({ code: "subscription-operation-failed" });
      expect(textRuntime.interrupt).toHaveBeenCalled();
    } finally {
      releaseInterrupt();
      await service.stop();
    }
  });

  it("drops late Codex text and reasoning deltas after the bridged tool boundary", async () => {
    type FakeTurnResult = {
      threadId: string;
      turnId: string;
      status: "completed" | "interrupted" | "failed";
    };
    type CallbackProbe = {
      onTextDelta?: (event: { delta: string }) => void;
      onReasoningDelta?: (event: { delta: string }) => void;
      onRawEvent?: (event: CodexRawAnswerEvent) => void;
    };
    let callbacks: CallbackProbe | undefined;
    const { promise: turnStarted, resolve: signalTurnStart } = deferred<void>();
    let resolveTurn: ((result: FakeTurnResult) => void) | undefined;
    const verificationRuntime = isolationRuntime();
    const textRuntime = {
      startTurn: vi.fn((_input: unknown, nextCallbacks: CallbackProbe) => {
        callbacks = nextCallbacks;
        signalTurnStart?.();
        return new Promise<FakeTurnResult>((resolve) => {
          resolveTurn = resolve;
        });
      }),
      isTurnActive: vi.fn(() => true),
      interrupt: vi.fn(async () => undefined),
      stop: vi.fn(),
    } as unknown as CodexConversationRuntime;
    const runtimes = [verificationRuntime, textRuntime];
    const registry = { stopAll: vi.fn(async () => undefined) } as unknown as AcpSubscriptionRuntimeRegistry;
    const setHandler = vi.spyOn(SubscriptionToolBridge.prototype, "setHandler");
    const service = await runtimeService(registry, {
      createCodexConversationRuntime: () => nextRuntime(runtimes),
    });

    try {
      const textSession = await service.openTextSession(
        { kind: "subscription", provider: "codex" },
        { tools: [HOST_TOOL] },
      );
      const iterator = textSession.streamTurn("Use the Ave project tool.")[Symbol.asyncIterator]();
      const firstEvent = iterator.next();
      await turnStarted;

      const bridgeHandler = setHandler.mock.calls.find(([handler]) => typeof handler === "function")?.[0];
      expect(bridgeHandler).toBeTypeOf("function");
      expect(callbacks).toBeDefined();
      expect(resolveTurn).toBeTypeOf("function");
      if (typeof bridgeHandler !== "function" || !callbacks || !resolveTurn) {
        throw new Error("test-bridge-handler-missing");
      }

      const answered = vi.fn();
      callbacks.onRawEvent?.({ kind: "call", callId: "call-1", tool: HOST_TOOL.name, input: "{}" });
      void Promise.resolve(bridgeHandler({
        id: "subscription_test_tool",
        name: HOST_TOOL.name,
        input: { path: "README.md" },
        programCallId: "call-1",
      })).then(answered, answered);
      callbacks.onRawEvent?.({ kind: "end" });
      await vi.waitFor(() => expect(textRuntime.interrupt).toHaveBeenCalled());
      callbacks.onTextDelta?.({ delta: "late text" });
      callbacks.onReasoningDelta?.({ delta: "late reasoning" });
      resolveTurn({ threadId: "thread-1", turnId: "turn-1", status: "interrupted" });

      const events: StreamEvent[] = [];
      const first = await firstEvent;
      const second = await iterator.next();
      if (!first.done) events.push(first.value);
      if (!second.done) events.push(second.value);
      expect(events).toEqual([
        {
          type: "tool_call",
          id: "subscription_test_tool",
          name: HOST_TOOL.name,
          input: { path: "README.md" },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ]);
      await expect(iterator.next()).resolves.toEqual({ value: undefined, done: true });
      // An answer could let the runtime start another model request.
      expect(answered).not.toHaveBeenCalled();
    } finally {
      await service.stop();
      setHandler.mockRestore();
    }
  });

  describe.each(["codex", "grok-build"] as const)("several calls of one answer (%s)", (provider) => {
    type Turn = {
      readonly iterator: AsyncIterator<StreamEvent>;
      readonly call: (id: string, path: unknown, announced?: boolean) => void;
      readonly announce: (id: string, tool?: string, complete?: boolean) => void;
      readonly complete: () => void;
      readonly retry: () => void;
      /** Grok Build only. */
      readonly begin: () => void;
      /** Codex only. */
      readonly codex: CodexCallbacks;
      readonly controller: AbortController;
      readonly cancel: ReturnType<typeof vi.fn>;
    };
    type CodexCallbacks = {
      onTextDelta(event: { itemId: string; delta: string }): void;
      onTextCompleted(event: { itemId: string; text: string }): void;
      onRequestRetried(): void;
      onDynamicToolCall(call: { callId: string; tool: string; arguments: unknown }): Promise<string>;
      onRawEvent(event: CodexRawAnswerEvent): void;
    };
    async function severalCalls(run: (turn: Turn) => Promise<void>) {
      const started = deferred<void>();
      let announce: (id: string, tool?: string, complete?: boolean) => void = () => undefined;
      let retry: () => void = () => undefined;
      let begin: () => void = () => undefined;
      let codex: Partial<CodexCallbacks> = {};
      let complete: () => void = () => undefined;
      const cancel = vi.fn(async () => undefined);
      const pending = new Promise<never>(() => undefined);
      const session = {
        provider: "grok-build" as const,
        streamTurn: (_text: string, _signal?: AbortSignal, _attachments?: unknown, notes?: AcpSubscriptionAnswerNotes) => {
          announce = (id, tool = `ave-host-tools__${HOST_TOOL.name}`, last = false) => notes?.announce(id, tool, last);
          begin = () => notes?.begin();
          started.resolve();
          return { [Symbol.asyncIterator]: () => ({ next: () => pending }) };
        },
        cancelActiveTurn: cancel, stop: vi.fn(async () => undefined),
      };
      const registry = {
        getStatus: vi.fn(async () => GROK_CONNECTED), verify: vi.fn(async () => GROK_CONNECTED),
        openTextSession: vi.fn(async () => session), stopAll: vi.fn(async () => undefined),
      } as unknown as AcpSubscriptionRuntimeRegistry;
      const textRuntime = {
        startTurn: vi.fn((_input: unknown, callbacks: CodexCallbacks) => {
          codex = callbacks;
          retry = () => callbacks.onRequestRetried();
          announce = (id, tool = HOST_TOOL.name) => callbacks.onRawEvent({ kind: "call", callId: id, tool, input: "{}" });
          complete = () => callbacks.onRawEvent({ kind: "end" });
          started.resolve();
          return pending;
        }),
        isTurnActive: vi.fn(() => true), interrupt: cancel, stop: vi.fn(),
      } as unknown as CodexConversationRuntime;
      const runtimes = [isolationRuntime(), textRuntime];
      const setHandler = vi.spyOn(SubscriptionToolBridge.prototype, "setHandler");
      const service = await runtimeService(registry, { createCodexConversationRuntime: () => nextRuntime(runtimes) });
      const controller = new AbortController();
      try {
        const textSession = await service.openTextSession({ kind: "subscription", provider }, { tools: [HOST_TOOL] });
        const iterator = textSession.streamTurn("Read.", controller.signal)[Symbol.asyncIterator]();
        const first = iterator.next();
        first.catch(() => undefined);
        await started.promise;
        const bridge = setHandler.mock.contexts[0] as SubscriptionToolBridge;
        await run({
          iterator: { next: vi.fn(() => iterator.next()).mockImplementationOnce(() => first) },
          call: (id, path, announced = true) => {
            if (announced) announce(id);
            const input = path === undefined ? "none" : { path };
            void (codex.onDynamicToolCall?.({ callId: id, tool: HOST_TOOL.name, arguments: input }) ?? bridge.invoke(HOST_TOOL.name, input)).catch(() => undefined);
          },
          announce: (id, tool, last) => announce(id, tool, last), complete: () => complete(), retry: () => retry(), begin: () => begin(), codex: codex as CodexCallbacks, controller, cancel,
        });
      } finally {
        await service.stop();
        setHandler.mockRestore();
      }
    }
    const read = async (iterator: AsyncIterator<StreamEvent>) => {
      const events: StreamEvent[] = [];
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) events.push(next.value);
      return events.map((event) => event.type === "tool_call" ? event.invalidInput?.reason ?? event.input.path : event.type);
    };

    it.each([1, 2, 3])("hands over %i calls once, in order", (count) => severalCalls(async ({ iterator, call, complete, cancel }) => {
      const paths = ["a", "b", "c"].slice(0, count);
      for (const path of paths) call(path, path);
      complete();
      expect(await read(iterator)).toEqual([...paths, "message_complete"]);
      expect(cancel).toHaveBeenCalledTimes(1);
    }));

    it("names a bad call between two good ones", () => severalCalls(async ({ iterator, call, complete }) => {
      call("1", "a"); call("2", undefined); call("3", "c");
      complete();
      expect(await read(iterator)).toEqual(["a", "not-run", "c", "message_complete"]);
    }));

    it.runIf(provider === "codex")("keeps the order of the answer and names what Codex would answer itself", () => severalCalls(async ({ iterator, call, announce, complete }) => {
      announce("1"); announce("2", "made up"); announce("3");
      complete();
      call("3", "c", false); call("1", "a", false);
      expect(await read(iterator)).toEqual(["a", "unknown-tool", "c", "message_complete"]);
    }));

    it("hands over nothing when the person stops between two calls", () => severalCalls(async ({ iterator, call, complete, controller }) => {
      call("1", "a");
      controller.abort();
      call("2", "b");
      complete();
      await expect(iterator.next()).rejects.toMatchObject({ code: "subscription-operation-failed" });
    }));

    it("runs calls that the program did not announce, and says that more may be missing", () => severalCalls(async ({ iterator, call }) => {
      call("1", "a", false); call("2", "b", false);
      const events: StreamEvent[] = [];
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) events.push(next.value);
      // A Codex without reports gets one call at a time.
      expect(events).toMatchObject([
        { input: { path: "a" } },
        provider === "codex" ? { input: {}, invalidInput: { reason: "not-run" } } : { input: { path: "b" } },
        { type: "message_complete", callsMayBeMissing: true },
      ]);
    }));

    it.runIf(provider === "codex")("waits for the end of the answer, however long the next call takes", () => severalCalls(async ({ iterator, call, complete, cancel }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        call("1", "a");
        await vi.advanceTimersByTimeAsync(31_000);
        expect(cancel).not.toHaveBeenCalled();
        call("2", "b");
        complete();
        expect(await read(iterator)).toEqual(["a", "b", "message_complete"]);
      } finally {
        vi.useRealTimers();
      }
    }));

    it.runIf(provider === "codex")("runs nothing of a try that Codex sends again", () => severalCalls(async ({ iterator, call, complete, retry }) => {
      call("1", "a"); retry(); call("2", "a");
      complete();
      expect(await read(iterator)).toEqual(["a", "message_complete"]);
    }));

    // The shapes of the recorded Claude Code answers, as Codex reports them. "old" belongs to the broken try, "new" to the answer that counts.
    it.runIf(provider === "codex").each([
      ["continued", "one two", ({ codex, announce, complete }: Turn) => {
        codex.onTextCompleted({ itemId: "m1", text: "one " });
        announce("x", "made up"); complete();
        codex.onRawEvent({ kind: "answered", callId: "x" });
      }],
      ["retried", "two", ({ codex, call, retry }: Turn) => {
        call("1", "old"); codex.onTextDelta({ itemId: "m1", delta: "one " }); retry();
      }],
      ["repeatedWhole", "two", ({ codex, call }: Turn) => {
        call("1", "old"); codex.onTextDelta({ itemId: "m1", delta: "one " });
      }],
      ["resumed", "one two", async ({ codex, call, announce }: Turn) => {
        codex.onTextCompleted({ itemId: "m1", text: "one " });
        call("1", "old"); announce("2", "made up");
        // The connection broke. Codex is silent until its calls are answered, and notes the results before it asks again.
        await vi.advanceTimersByTimeAsync(CALL_REPLY_MS);
        codex.onRawEvent({ kind: "answered", callId: "1" }); codex.onRawEvent({ kind: "answered", callId: "2" });
      }],
      ["toolCut", "one two", ({ codex, retry }: Turn) => { codex.onTextCompleted({ itemId: "m1", text: "one " }); retry(); }],
    ] as const)("runs each call of the valid answer once and none of a broken try (%s)", (_shape, text, broken) => severalCalls(async (turn) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await broken(turn);
        turn.codex.onTextDelta({ itemId: "m2", delta: "tw" }); turn.codex.onTextCompleted({ itemId: "m2", text: "two" });
        turn.call("3", "new"); turn.call("4", "new too"); turn.complete();
        const events: StreamEvent[] = [];
        for (let next = await turn.iterator.next(); !next.done; next = await turn.iterator.next()) events.push(next.value);
        expect(events.reduce((shown, event) => event.type === "text_delta" ? shown + event.text : event.type === "text_replaced" ? event.text : shown, "")).toBe(text);
        expect(events.filter(({ type }) => type === "tool_call")).toMatchObject([{ input: { path: "new" } }, { input: { path: "new too" } }]);
        expect(events.at(-1)).toEqual({ type: "message_complete", stopReason: "tool_use" });
      } finally {
        vi.useRealTimers();
      }
    }));

    it.runIf(provider === "codex")("gives up a try each time Codex shows that it broke", () => severalCalls(async ({ iterator, call, codex }) => {
      call("1", "old");
      codex.onRawEvent({ kind: "answered", callId: "1" });
      call("2", "new");
      codex.onTextDelta({ itemId: "m1", delta: "a" }); codex.onTextDelta({ itemId: "m2", delta: "b" });
      call("3", "last"); codex.onRawEvent({ kind: "end" });
      expect(await read(iterator)).toEqual(["text_delta", "text_replaced", "text_delta", "last", "message_complete"]);
    }));

    it.runIf(provider === "grok-build")("does not name a call of an earlier answer, which Grok Build refused itself", () => severalCalls(async ({ iterator, call, announce, begin }) => {
      begin(); announce("1", undefined, true);
      begin(); announce("2"); announce("3", undefined, true);
      call("2", "a", false); call("3", "b", false);
      expect(await read(iterator)).toEqual(["a", "b", "message_complete"]);
    }));

    it.runIf(provider === "grok-build")("runs no call of an answer that Grok Build starts again", () => severalCalls(async ({ iterator, call, announce, begin }) => {
      begin(); announce("1"); call("1", "old", false);
      begin(); announce("2", undefined, true); call("2", "new", false);
      expect(await read(iterator)).toEqual(["new", "message_complete"]);
    }));

    it.runIf(provider === "grok-build")("does not trust the reported end of an answer that names an unknown tool", () => severalCalls(async ({ iterator, call, announce }) => {
      announce("1", "other_name"); announce("2", undefined, true);
      call("1", "a", false); call("2", "b", false);
      const events: StreamEvent[] = [];
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) events.push(next.value);
      expect(events).toMatchObject([{ input: { path: "a" } }, { input: { path: "b" } }, { type: "message_complete", callsMayBeMissing: true }]);
    }));

    it.runIf(provider === "grok-build")("takes the end that Grok Build reports", () => severalCalls(async ({ iterator, call, announce }) => {
      announce("1"); announce("2", undefined, true);
      call("1", "a", false); call("2", "b", false);
      const events: StreamEvent[] = [];
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) events.push(next.value);
      expect(events).toMatchObject([{ input: { path: "a" } }, { input: { path: "b" } }, { type: "message_complete" }]);
      expect(events.at(-1)).not.toHaveProperty("callsMayBeMissing");
    }));
  });

  it.each(["codex", "claude-code"] as const)(
    "refuses to choose or forget a %s path: Ave finds that CLI itself",
    async (runtimeId) => {
      const locator = {
        resolve: vi.fn(),
        lastKnownVersion: vi.fn(() => "0.153.4"),
      };
      const codexClient = fakeCodexClient();
      const service = await SubscriptionRuntimeService.create(async () => undefined, { claudeCodeReleaseFetch: RELEASE_FETCH,
        namespace: namespace(), claimRuntimeDirectories: claimFakeRuntimeDirectories,
        codexClient,
        codexRuntimeLocator: locator,
        acpRegistry: { stopAll: vi.fn(async () => undefined) } as unknown as AcpSubscriptionRuntimeRegistry,
      });
      try {
        await expect(service.chooseExecutable(runtimeId, "/opt/tools/cli"))
          .rejects.toMatchObject({ code: "subscription-provider-not-supported" });
        await expect(service.forgetExecutable(runtimeId))
          .rejects.toMatchObject({ code: "subscription-provider-not-supported" });
        expect(codexClient.stop).not.toHaveBeenCalled();
      } finally {
        await service.stop();
      }
    },
  );

  it("keeps sandbox readiness detail out of renderer-facing verification errors", async () => {
    const runtime = {
      verifyIsolation: vi.fn(async () => {
        throw new CodexConversationRuntimeError("codex-runtime-start-failed", undefined,
          "Windows sandbox readiness: notConfigured");
      }),
      stop: vi.fn(),
    } as unknown as CodexConversationRuntime;
    const service = await SubscriptionRuntimeService.create(async () => undefined, { claudeCodeReleaseFetch: RELEASE_FETCH,
      namespace: namespace(), claimRuntimeDirectories: claimFakeRuntimeDirectories,
      codexClient: fakeCodexClient(),
      acpRegistry: { stopAll: vi.fn(async () => undefined) } as unknown as AcpSubscriptionRuntimeRegistry,
      createCodexConversationRuntime: () => runtime,
    });
    try {
      const error = await service.verify("codex").catch((failure: unknown) => failure);
      expect(error).toMatchObject({ code: "subscription-runtime-unavailable", message: "subscription-runtime-unavailable" });
      expect(JSON.stringify(error)).not.toContain("notConfigured");
      expect(error).not.toHaveProperty("detail");
      expect(error).not.toHaveProperty("providerError", expect.anything());
      expect(runtime.stop).toHaveBeenCalledOnce();
    } finally {
      await service.stop();
    }
  });

  it("gives each user-CLI failure its own renderer-safe code", () => {
    expect(subscriptionRuntimeErrorCode(new CodexUserRuntimeError("codex-runtime-unsafe-location")))
      .toBe("subscription-runtime-unsafe-location");
    expect(subscriptionRuntimeErrorCode(new CodexAppServerError("codex-runtime-unsafe-location")))
      .toBe("subscription-runtime-unsafe-location");
    expect(subscriptionRuntimeErrorCode(new ClaudeCodeSubscriptionError("claude-code-runtime-unsafe-location")))
      .toBe("subscription-runtime-unsafe-location");
    expect(subscriptionRuntimeErrorCode(new ClaudeCodeSubscriptionError("claude-code-runtime-native-required")))
      .toBe("subscription-runtime-native-required");
    expect(subscriptionRuntimeErrorCode(new ClaudeCodeSubscriptionError("claude-code-runtime-unauthenticated")))
      .toBe("subscription-runtime-unauthenticated");
    expect(subscriptionRuntimeErrorCode(new ClaudeCodeSubscriptionError("claude-code-runtime-release-metadata-unavailable")))
      .toBe("subscription-runtime-release-metadata-unavailable");
    expect(subscriptionRuntimeErrorCode(new ClaudeCodeSubscriptionError("claude-code-runtime-version-unsupported")))
      .toBe("subscription-runtime-version-unsupported");
    expect(subscriptionRuntimeErrorCode(new CodexUserRuntimeError("codex-runtime-not-installed")))
      .toBe("subscription-runtime-not-configured");
    expect(subscriptionRuntimeErrorCode(new CodexUserRuntimeError("codex-runtime-version-unsupported", "0.151.0")))
      .toBe("subscription-runtime-version-unsupported");
    expect(subscriptionRuntimeErrorCode(new CodexUserRuntimeError("codex-runtime-incompatible", "0.153.4", ["request turn/interrupt"])))
      .toBe("subscription-runtime-incompatible");
    expect(subscriptionRuntimeErrorCode(new CodexUserRuntimeError("codex-runtime-start-failed")))
      .toBe("subscription-runtime-unavailable");
    expect(subscriptionRuntimeErrorCode(new CodexAppServerError("codex-runtime-not-configured")))
      .toBe("subscription-runtime-not-configured");
    expect(subscriptionRuntimeErrorCode(new CodexAppServerError("codex-runtime-version-unsupported")))
      .toBe("subscription-runtime-version-unsupported");
    expect(subscriptionRuntimeErrorCode(new CodexAppServerError("codex-runtime-incompatible")))
      .toBe("subscription-runtime-incompatible");
    expect(subscriptionRuntimeErrorCode(new CodexAppServerError("codex-runtime-invalid-executable")))
      .toBe("subscription-runtime-unavailable");
    // A found `claude` that is not Claude Code, or lacks what Ave passes, is the same "update it" state as a too-old `codex`.
    expect(subscriptionRuntimeErrorCode(new ClaudeCodeSubscriptionError("claude-code-runtime-incompatible")))
      .toBe("subscription-runtime-incompatible");
    expect(subscriptionRuntimeErrorCode(new ClaudeCodeSubscriptionError("claude-code-runtime-not-configured")))
      .toBe("subscription-runtime-not-configured");
    // The CLI changed since it was verified: chat is not ready until it is verified again.
    expect(subscriptionRuntimeErrorCode(new ClaudeCodeSubscriptionError("claude-code-runtime-unverified")))
      .toBe("subscription-chat-unavailable");
  });
});
