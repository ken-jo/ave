import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { collectPermissionEvents, watchPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { makeMockWebContents } from "../../../__tests__/test-helpers.js";
import { IPC_APPROVAL_REQUEST, type ApprovalRequest } from "../../../permissions/approval-gate.js";
import type { BootContext, ReadyBootContext } from "../../context.js";
import { TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";
import { PluginRuntimeDetachedOperationError } from "../../../plugins/runtime/detached-operation.js";

const mocks = vi.hoisted(() => ({
  dispatchAppOnlyRuntimeInvocation: vi.fn(),
  isAppOnlyRuntimeInvocation: vi.fn(),
  beginPluginAuthInvocation: vi.fn(),
  observePluginAuthResult: vi.fn(),
  invalidateFailedPluginAuthInvocation: vi.fn(),
  revokePluginOperationAccount: vi.fn(),
  executeAll: vi.fn(),
  resolvePluginOperationAccount: vi.fn(),
  revokePluginOperationSession: vi.fn(),
  issueInspectedPluginOperationGrant: vi.fn(() => ({ token: "issued-token", grantId: "issued-grant" })),
}));

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
}));

vi.mock("../../conversation.js", () => ({
  createHookRunner: vi.fn(() => ({})),
}));

vi.mock("../hook-system-wiring.js", () => ({
  wireHookSystem: vi.fn(async () => ({ manager: { setHttpHookRuntime: vi.fn() },
    policy: { allowedHttpHookUrls: [], httpHookAllowedEnvVars: [] } })),
}));

vi.mock("../../../tools/executor.js", () => ({
  ToolExecutor: class {
    setSkillAdmissionCheck = vi.fn();
    revokePluginOperationAccount = mocks.revokePluginOperationAccount;
    executeAll = mocks.executeAll;
    inspectPluginOperationGrant = vi.fn(() => ({ operation: "update", approvalArgs: {} }));
    issueInspectedPluginOperationGrant = mocks.issueInspectedPluginOperationGrant;
    revokePluginOperationSession = mocks.revokePluginOperationSession;
  },
}));

vi.mock("../../plugin-surface-permissions.js", () => ({
  createPluginSurfacePermissionScope: vi.fn(() => ({
    createPermissionContext: vi.fn(
      (_context: unknown, overrides: Record<string, unknown>) => overrides,
    ),
    revokeWorkspaceRoot: vi.fn(() => ({
      sessionDirectoriesRemoved: 0,
      turnDirectoriesRemoved: 0,
    })),
  })),
  setActivePluginSurfacePermissionScope: vi.fn(),
}));

vi.mock("../../../permissions/permission-settings-store.js", () => ({
  readPermissionSettings: vi.fn(() => ({
    permissions: { additionalDirectories: [] },
  })),
}));

vi.mock("../../../ipc/domains/permissions.js", () => ({
  broadcastPermissionConfigChanged: vi.fn(),
}));

vi.mock("../../../permissions/sandbox-capability.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../permissions/sandbox-capability.js")>(),
  isActiveSandboxFilesystemContainedForPluginEffects: vi.fn(() => false),
}));

vi.mock("../../plugin-tool-invocation.js", () => ({
  isAppOnlyRuntimeInvocation: mocks.isAppOnlyRuntimeInvocation,
  dispatchAppOnlyRuntimeInvocation:
    mocks.dispatchAppOnlyRuntimeInvocation,
}));

vi.mock("../plugin-operation-account.js", () => ({
  resolvePluginOperationAccount: mocks.resolvePluginOperationAccount,
}));

import { setupPluginToolExecutor } from "../plugin-tool-executor.js";

const pluginId = "sampleportal";
const activeGenerationId = "generation-2";
const predecessorGenerationId = "generation-1";

// A real gate (from the current module graph, after vi.resetModules) whose card the test answers, so the decision carries the gate's record of who decided.
async function answeringGate(choice: "allow-once" | "deny-once", answeredBy: "desk" | "platform-bridge" = "desk") {
  await import("../../../__tests__/vitest-approval-presentation.js");
  const { ApprovalGate } = await import("../../../permissions/approval-gate.js");
  const hostSurfaces = await import("../../../main/approval-surfaces.js");
  const card = deferred<ApprovalRequest>();
  const surface = makeMockWebContents();
  surface.send.mockImplementation((channel: string, request: ApprovalRequest) => {
    if (channel === IPC_APPROVAL_REQUEST) card.resolve(request);
  });
  const gate = new ApprovalGate(testSurface(surface, hostSurfaces));
  const answer = async () => {
    const asked = await card.promise;
    return gate.resolve(asked.id, { requestId: asked.id, choice, nonce: asked.nonce, hmac: asked.hmac }, answeredBy);
  };
  return { gate, answer };
}

function makeContext(options: {
  manifestTools?: unknown[];
  manifestAuth?: Record<string, string>;
} = {}): BootContext {
  const pluginRuntime = {
    beginPluginAuthInvocation: mocks.beginPluginAuthInvocation,
    observePluginAuthResult: mocks.observePluginAuthResult,
    invalidateFailedPluginAuthInvocation:
      mocks.invalidateFailedPluginAuthInvocation,
    setToolInvocationDelegate: vi.fn(),
  };
  return {
    host: {},
    toolRegistry: {},
    permissionManager: {},
    bashAstValidator: {},
    approvalGate: {},
    settingsService: { get: vi.fn(() => ({})) },
    pluginRuntime,
    lateBinding: {
      conversationLoopRef: {},
      pluginToolInvokerRef: {},
    },
    getMainWindow: vi.fn(),
    pluginBundleLifecycle: {
      getActive: vi.fn(() => ({
        generationId: activeGenerationId,
        manifest: {
          id: pluginId,
          version: "2.0.0",
          tools: options.manifestTools ?? [],
          auth: options.manifestAuth ?? {
            statusTool: "auth_status",
            loginTool: "auth_login",
            logoutTool: "auth_logout",
          },
        },
      })),
    },
  } as unknown as BootContext;
}

function invocationContext(
  authToolKind: "status" | "login" | "logout" = "login",
) {
  return {
    origin: "ui",
    ownerPluginId: pluginId,
    ownerGenerationId: activeGenerationId,
    authToolKind,
    appInvocation: { sessionId: "window-1" },
  } as const;
}

async function setupInvoker(ctx: BootContext) {
  await setupPluginToolExecutor(ctx);
  return ctx.lateBinding.pluginToolInvokerRef.fn!;
}

describe("setupPluginToolExecutor production auth wiring", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.isAppOnlyRuntimeInvocation.mockReturnValue(true);
    mocks.observePluginAuthResult.mockReturnValue({});
    mocks.invalidateFailedPluginAuthInvocation.mockReturnValue({});
    mocks.resolvePluginOperationAccount.mockReturnValue(undefined);
    mocks.executeAll.mockResolvedValue([{
      tool_use_id: "result",
      content: "ok",
      rawResult: { authenticated: true },
      durationMs: 1,
    }]);
    mocks.dispatchAppOnlyRuntimeInvocation.mockResolvedValue({
      authenticated: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("subtracts account-transition admission time from the app-only handler ceiling", async () => {
    const ctx = makeContext();
    mocks.beginPluginAuthInvocation.mockReturnValue({
      epoch: 1,
      accountTransitionScopeHash: "stable-account-scope",
    });
    await setupPluginToolExecutor(ctx);

    const held = await ctx.pluginOperationGrants!.acquireAccountTransitionLease({
      ownerPluginId: pluginId,
      generationId: predecessorGenerationId,
      appSessionId: "predecessor-window",
      accountScopeHash: "stable-account-scope",
    });
    const invoke = ctx.lateBinding.pluginToolInvokerRef.fn!;
    const resultPromise = invoke(
      "auth_login",
      {},
      invocationContext(),
    );

    await vi.advanceTimersByTimeAsync(
      TOOL_TIMEOUT_POLICY.globalCeilingMs - 50,
    );
    held.release();
    await expect(resultPromise).resolves.toEqual({ authenticated: true });

    const handlerCeiling = mocks.dispatchAppOnlyRuntimeInvocation.mock
      .calls[0]?.[4] as number | undefined;
    expect(handlerCeiling).toBeTypeOf("number");
    expect(handlerCeiling).toBeGreaterThan(0);
    expect(handlerCeiling).toBeLessThanOrEqual(50);
  });

  it("routes predecessor-generation revocation from auth start", async () => {
    const ctx = makeContext();
    mocks.beginPluginAuthInvocation.mockReturnValue({
      epoch: 2,
      invalidatedAccountHash: "predecessor-begin-principal",
      invalidatedAccountGenerationId: predecessorGenerationId,
    });
    const invoke = await setupInvoker(ctx);
    await expect(
      invoke("auth_login", {}, invocationContext()),
    ).resolves.toEqual({ authenticated: true });

    expect(mocks.revokePluginOperationAccount).toHaveBeenCalledTimes(1);
    expect(mocks.revokePluginOperationAccount).toHaveBeenCalledWith(
      pluginId,
      predecessorGenerationId,
      "predecessor-begin-principal",
    );
  });

  it("fails closed when auth invalidation lacks generation provenance", async () => {
    const ctx = makeContext();
    mocks.beginPluginAuthInvocation.mockReturnValue({
      epoch: 2,
      invalidatedAccountHash: "malformed-principal",
    });
    const invoke = await setupInvoker(ctx);
    await expect(
      invoke("auth_login", {}, invocationContext()),
    ).rejects.toThrow("plugin auth invalidation is missing generation provenance");
    expect(mocks.revokePluginOperationAccount).not.toHaveBeenCalled();
  });

  it("routes predecessor-generation revocation from auth result observation", async () => {
    const ctx = makeContext();
    mocks.beginPluginAuthInvocation.mockReturnValue({ epoch: 3 });
    mocks.observePluginAuthResult.mockReturnValue({
      invalidatedAccountHash: "predecessor-result-principal",
      invalidatedAccountGenerationId: predecessorGenerationId,
    });
    const invoke = await setupInvoker(ctx);
    await expect(
      invoke("auth_status", {}, invocationContext("status")),
    ).resolves.toEqual({ authenticated: true });

    expect(mocks.revokePluginOperationAccount).toHaveBeenCalledTimes(1);
    expect(mocks.revokePluginOperationAccount).toHaveBeenCalledWith(
      pluginId,
      predecessorGenerationId,
      "predecessor-result-principal",
    );
  });

  it("routes predecessor-generation revocation when an auth handler detaches", async () => {
    const ctx = makeContext();
    mocks.beginPluginAuthInvocation.mockReturnValue({ epoch: 4 });
    mocks.dispatchAppOnlyRuntimeInvocation.mockRejectedValue(
      new PluginRuntimeDetachedOperationError(
        new Error("auth handler ceiling"),
        Promise.resolve(),
      ),
    );
    mocks.invalidateFailedPluginAuthInvocation.mockReturnValue({
      invalidatedAccountHash: "predecessor-detached-principal",
      invalidatedAccountGenerationId: predecessorGenerationId,
    });
    const invoke = await setupInvoker(ctx);
    await expect(
      invoke("auth_login", {}, invocationContext()),
    ).rejects.toThrow("auth handler ceiling");

    expect(mocks.revokePluginOperationAccount).toHaveBeenCalledTimes(1);
    expect(mocks.revokePluginOperationAccount).toHaveBeenCalledWith(
      pluginId,
      predecessorGenerationId,
      "predecessor-detached-principal",
    );
  });

  it("fails closed before dispatch when pinned auth provenance cannot claim the active generation", async () => {
    const ctx = makeContext();
    mocks.beginPluginAuthInvocation.mockReturnValue(undefined);
    const invoke = await setupInvoker(ctx);
    await expect(
      invoke("auth_login", {}, invocationContext()),
    ).rejects.toThrow("plugin auth generation changed before transition admission");
    expect(mocks.dispatchAppOnlyRuntimeInvocation).not.toHaveBeenCalled();
  });

  it("rejects a manifest auth Tool without host-pinned trusted-panel provenance", async () => {
    const ctx = makeContext({
      manifestTools: [{
        name: "auth_login",
        _meta: { "ai.agent-connector.ave/operationPolicy": { discriminant: "operation" } },
      }],
    });
    const invoke = await setupInvoker(ctx);
    await expect(
      invoke("auth_login", {}, {
        origin: "ui",
        ownerPluginId: pluginId,
        ownerGenerationId: activeGenerationId,
        appInvocation: { sessionId: "window-1" },
      }),
    ).rejects.toThrow("manifest auth Tool requires host-pinned trusted-panel provenance");
    expect(mocks.beginPluginAuthInvocation).not.toHaveBeenCalled();
    expect(mocks.executeAll).not.toHaveBeenCalled();
    expect(mocks.dispatchAppOnlyRuntimeInvocation).not.toHaveBeenCalled();
  });

  it("rejects host-pinned auth provenance when it does not match the manifest role", async () => {
    const ctx = makeContext();
    const invoke = await setupInvoker(ctx);
    await expect(
      invoke("auth_login", {}, invocationContext("status")),
    ).rejects.toThrow("host-pinned plugin auth provenance does not match the active manifest");
    expect(mocks.beginPluginAuthInvocation).not.toHaveBeenCalled();
    expect(mocks.executeAll).not.toHaveBeenCalled();
    expect(mocks.dispatchAppOnlyRuntimeInvocation).not.toHaveBeenCalled();
  });

  it("routes an operation-governed auth Tool through the executor without taking an outer transition lease", async () => {
    const ctx = makeContext({
      manifestTools: [{
        name: "auth_login",
        _meta: { "ai.agent-connector.ave/operationPolicy": { discriminant: "operation" } },
      }],
    });
    mocks.beginPluginAuthInvocation.mockReturnValue({
      epoch: 5,
      accountTransitionScopeHash: "stable-account-scope",
      operationAccount: {
        accountScopeHash: "stable-account-scope",
        accountHash: "host-only-transition-principal",
      },
    });
    mocks.isAppOnlyRuntimeInvocation.mockReturnValue(false);
    await setupPluginToolExecutor(ctx);

    const transitionLease = vi.spyOn(
      ctx.pluginOperationGrants!,
      "acquireAccountTransitionLease",
    );
    mocks.executeAll.mockImplementation(async (_tools: unknown, options: {
      pluginAuthLifecycle?: {
        binding: Record<string, unknown>;
        completeSuccess(result: unknown): void;
      };
    }) => {
      expect(options.pluginAuthLifecycle?.binding).toMatchObject({
        pluginId,
        generationId: activeGenerationId,
        toolName: "auth_login",
        appSessionId: "window-1",
        accountScopeHash: "stable-account-scope",
      });
      options.pluginAuthLifecycle?.completeSuccess({ authenticated: true });
      return [{
        tool_use_id: "result",
        content: "ok",
        rawResult: { authenticated: true },
        durationMs: 1,
      }];
    });

    const invoke = ctx.lateBinding.pluginToolInvokerRef.fn!;
    await expect(
      invoke("auth_login", {}, invocationContext()),
    ).resolves.toEqual({ authenticated: true });
    expect(transitionLease).not.toHaveBeenCalled();
    expect(mocks.dispatchAppOnlyRuntimeInvocation).not.toHaveBeenCalled();
    // Observe lifecycle inside the executor boundary, before lease release.
    expect(mocks.observePluginAuthResult).toHaveBeenCalledTimes(1);
  });

  it("revokes an unsuccessful status refresh before releasing its transition lease", async () => {
    const ctx = makeContext();
    mocks.beginPluginAuthInvocation.mockReturnValue({
      epoch: 6,
      accountTransitionScopeHash: "stable-account-scope",
    });
    mocks.dispatchAppOnlyRuntimeInvocation.mockRejectedValue(
      new Error("status refresh failed"),
    );
    mocks.invalidateFailedPluginAuthInvocation.mockReturnValue({
      invalidatedAccountHash: "stale-status-principal",
      invalidatedAccountGenerationId: predecessorGenerationId,
    });
    const invoke = await setupInvoker(ctx);
    await expect(
      invoke("auth_status", {}, invocationContext("status")),
    ).rejects.toThrow("status refresh failed");

    expect(mocks.invalidateFailedPluginAuthInvocation).toHaveBeenCalledWith(
      pluginId,
      activeGenerationId,
      6,
    );
    expect(mocks.revokePluginOperationAccount).toHaveBeenCalledWith(
      pluginId,
      predecessorGenerationId,
      "stale-status-principal",
    );
  });

  it("passes a final session authorization assertion into app-only auth dispatch", async () => {
    const ctx = makeContext();
    mocks.beginPluginAuthInvocation.mockReturnValue({
      epoch: 7,
      accountTransitionScopeHash: "stable-account-scope",
    });
    mocks.dispatchAppOnlyRuntimeInvocation.mockImplementation(
      async (...args: unknown[]) => {
        ctx.pluginOperationGrants!.revokeSession("window-1");
        const beforeHandler = args[5];
        if (typeof beforeHandler !== "function") {
          throw new Error("missing auth transition assertion");
        }
        beforeHandler();
      },
    );
    const invoke = await setupInvoker(ctx);
    await expect(
      invoke("auth_login", {}, invocationContext()),
    ).rejects.toThrow("plugin operation session is revoked");
  });

  it("refuses a trusted-panel handler whose lease resolves after the shutdown seal", async () => {
    vi.resetModules();
    const { setupPluginToolExecutor: setup } = await import("../plugin-tool-executor.js");
    const ledger = await import("../../../tools/invocation-ledger.js");
    const ctx = makeContext();
    const lease = deferred<void>();
    const handler = vi.fn();
    mocks.dispatchAppOnlyRuntimeInvocation.mockImplementation(async (...args: unknown[]) => {
      await lease.promise;
      (args[5] as (() => void) | undefined)?.();
      handler();
      return { refreshed: true };
    });
    await setup(ctx);
    const invoke = ctx.lateBinding.pluginToolInvokerRef.fn;
    if (!invoke) throw new Error("Plugin invoker missing");
    const call = invoke("panel_refresh", {}, {
      origin: "ui",
      ownerPluginId: pluginId,
      ownerGenerationId: activeGenerationId,
      appInvocation: { surface: "trusted-panel", sessionId: "window-1" },
    });
    ledger.sealToolInvocations();
    lease.resolve();
    await expect(call).rejects.toThrow("application shutdown");
    expect(handler).not.toHaveBeenCalled();
    expect(ledger.pendingToolInvocationCount()).toBe(0);
  });

  it("refuses a trusted-panel handler after admission closes without failing the shutdown", async () => {
    vi.resetModules();
    const { setupPluginToolExecutor: setup } = await import("../plugin-tool-executor.js");
    const ledger = await import("../../../tools/invocation-ledger.js");
    const ctx = makeContext();
    const handler = vi.fn();
    mocks.dispatchAppOnlyRuntimeInvocation.mockImplementation(async () => { handler(); return { refreshed: true }; });
    await setup(ctx);
    const invoke = ctx.lateBinding.pluginToolInvokerRef.fn;
    if (!invoke) throw new Error("Plugin invoker missing");
    ledger.sealToolInvocations();
    await expect(ledger.closeToolInvocations()).resolves.toBe(0);
    await expect(invoke("panel_refresh", {}, {
      origin: "ui",
      ownerPluginId: pluginId,
      ownerGenerationId: activeGenerationId,
      appInvocation: { surface: "trusted-panel", sessionId: "window-1" },
    })).rejects.toThrow("application shutdown");
    expect(handler).not.toHaveBeenCalled();
  });

  it("releases the auth transition lease and invalidates the auth invocation when the seal refuses it", async () => {
    vi.resetModules();
    const { setupPluginToolExecutor: setup } = await import("../plugin-tool-executor.js");
    const ledger = await import("../../../tools/invocation-ledger.js");
    const ctx = makeContext();
    mocks.beginPluginAuthInvocation.mockReturnValue({
      epoch: 8,
      accountTransitionScopeHash: "stable-account-scope",
    });
    await setup(ctx);
    const invoke = ctx.lateBinding.pluginToolInvokerRef.fn;
    if (!invoke) throw new Error("Plugin invoker missing");
    ledger.sealToolInvocations();
    await expect(invoke("auth_login", {}, {
      ...invocationContext(),
      appInvocation: { surface: "trusted-panel", sessionId: "window-1" },
    })).rejects.toThrow("application shutdown");
    expect(mocks.dispatchAppOnlyRuntimeInvocation).not.toHaveBeenCalled();
    expect(mocks.invalidateFailedPluginAuthInvocation).toHaveBeenCalledWith(pluginId, activeGenerationId, 8);
    const grants = ctx.pluginOperationGrants;
    if (!grants) throw new Error("Plugin operation grants missing");
    let acquired = false;
    const next = grants.acquireAccountTransitionLease({
      ownerPluginId: pluginId,
      generationId: activeGenerationId,
      appSessionId: "next-window",
      accountScopeHash: "stable-account-scope",
    }).then((lease) => { acquired = true; return lease; });
    await vi.advanceTimersByTimeAsync(0);
    expect(acquired).toBe(true);
    (await next).release();
    expect(ledger.pendingToolInvocationCount()).toBe(0);
  });
});

/** The effective origin, including nested hops, selects interactive versus headless approval handling. */
describe("setupPluginToolExecutor approval lane by effective chain origin", () => {
  const okResult = [{ tool_use_id: "result", content: "ok", durationMs: 1 }];

  beforeEach(() => {
    vi.clearAllMocks();
    // Use the governed executor; the app-only bypass creates no permission context.
    mocks.isAppOnlyRuntimeInvocation.mockReturnValue(false);
    mocks.resolvePluginOperationAccount.mockReturnValue(undefined);
    mocks.observePluginAuthResult.mockReturnValue({});
    mocks.executeAll.mockResolvedValue(okResult);
  });

  function laneOfExecutorCall(index: number): unknown {
    const options = mocks.executeAll.mock.calls[index]?.[1] as
      | { permissionContext?: { headless?: unknown } }
      | undefined;
    return options?.permissionContext?.headless;
  }

  function dispatch(
    ctx: BootContext,
    origin: "ui" | "mcp-app" | "plugin",
    toolName = "governed_tool",
  ): Promise<unknown> {
    return ctx.lateBinding.pluginToolInvokerRef.fn!(toolName, {}, {
      origin,
      ownerPluginId: pluginId,
      ownerGenerationId: activeGenerationId,
    });
  }

  it("gives the plugin's trusted panel the foreground lane", async () => {
    const ctx = makeContext();
    await setupPluginToolExecutor(ctx);

    await expect(dispatch(ctx, "ui")).resolves.toBe("ok");

    expect(laneOfExecutorCall(0)).toBe(false);
  });

  it("gives an MCP App card the foreground lane", async () => {
    const ctx = makeContext();
    await setupPluginToolExecutor(ctx);

    await expect(dispatch(ctx, "mcp-app")).resolves.toBe("ok");

    expect(laneOfExecutorCall(0)).toBe(false);
  });

  it("keeps a plugin-origin chain with no foreground ancestor on the headless lane", async () => {
    const ctx = makeContext();
    await setupPluginToolExecutor(ctx);

    await expect(dispatch(ctx, "plugin")).resolves.toBe("ok");

    expect(laneOfExecutorCall(0)).toBe(true);
  });

  it("keeps a nested plugin-origin hop on the outer chain's foreground lane", async () => {
    const ctx = makeContext();
    await setupPluginToolExecutor(ctx);
    // The inner call says plugin; only the ambient chain retains the outer origin.
    mocks.executeAll.mockImplementationOnce(async () => {
      await dispatch(ctx, "plugin", "inner_tool");
      return okResult;
    });

    await expect(dispatch(ctx, "ui")).resolves.toBe("ok");

    expect(mocks.executeAll).toHaveBeenCalledTimes(2);
    expect(laneOfExecutorCall(0)).toBe(false);
    expect(laneOfExecutorCall(1)).toBe(false);
  });

  it("does not launder a nested hop out of the headless lane", async () => {
    const ctx = makeContext();
    await setupPluginToolExecutor(ctx);
    mocks.executeAll.mockImplementationOnce(async () => {
      await dispatch(ctx, "plugin", "inner_tool");
      return okResult;
    });

    await expect(dispatch(ctx, "plugin")).resolves.toBe("ok");

    expect(mocks.executeAll).toHaveBeenCalledTimes(2);
    expect(laneOfExecutorCall(0)).toBe(true);
    expect(laneOfExecutorCall(1)).toBe(true);
  });
});

it.each(["host-shutdown", "scope-before-quit", "refusal-before-quit"] as const)("logs one %s denial for a parked plugin operation grant during shutdown", async (settlement) => {
  // Each sealing case simulates its own process-wide ledger.
  vi.resetModules();
  await import("../../../__tests__/vitest-approval-presentation.js");
  const { setupPluginToolExecutor } = await import("../plugin-tool-executor.js");
  const { assembleAppServices } = await import("../../assemble-services.js");
  // The gate's host-decision markers live in its module, so it comes from the same fresh graph as the executor.
  const { ApprovalGate } = await import("../../../permissions/approval-gate.js");
  const hostSurfaces = await import("../../../main/approval-surfaces.js");
  const ctx = makeContext();
  const stop = () => {};
  const card = deferred<ApprovalRequest>();
  const capture = collectPermissionEvents();
  onTestFinished(capture.restore);
  const surface = makeMockWebContents();
  surface.send.mockImplementation((channel: string, request: ApprovalRequest) => {
    if (channel === IPC_APPROVAL_REQUEST) card.resolve(request);
  });
  const approvalGate = new ApprovalGate(testSurface(surface, hostSurfaces));
  const generationLease = {
    generation: { generationId: activeGenerationId, state: { runtime: { manifest: { version: "2.0.0" } } } },
    release: vi.fn(),
  };
  mocks.resolvePluginOperationAccount.mockReturnValue({
    accountScopeHash: "account-scope", accountHash: "account",
  });
  Object.assign(ctx, {
    toolRegistry: { findByName: () => ({ category: "write" }) },
    approvalGate,
    pluginBundleLifecycle: {
      acquire: async () => generationLease,
      runWithLease: async (_lease: unknown, run: () => Promise<unknown>) => run(),
    },
    disposeRefreshActiveLlmWildcard: stop,
    memoryMaintenanceCoordinator: { stop },
    memoryCaptureService: { stop },
    routinesScheduler: { stop },
    alertsService: { stop },
    conversationLoop: { abortCurrentTurn: stop, retirePromptCache: stop },
    listChatGroupLoops: () => [ctx.conversationLoop],
    sideChatConversationLoop: { abortCurrentTurn: stop, retirePromptCache: stop },
    rationaleHostWiring: { stop },
    paneChatLoops: { all: () => [] },
    askUserQuestionGate: { disposeAll: stop },
    mcpGovernance: { stopPolicyRefresh: stop },
    mcpManager: { disconnectAll: async () => {} },
    tracing: { shutdown: async () => {} },
  });
  Object.assign(ctx.pluginRuntime, { getPluginAuthOperationAccount: () => undefined });
  await setupPluginToolExecutor(ctx);
  if (!ctx.requestPluginOperationGrant) throw new Error("Plugin grant handler missing");
  const grant = ctx.requestPluginOperationGrant({
    pluginId, toolName: "update_record", input: {}, appSessionId: "grant-window",
  });
  const result = Promise.allSettled([grant]);
  const request = await Promise.race([
    card.promise,
    result.then(([outcome]) => {
      if (outcome.status === "rejected") throw outcome.reason;
      throw new Error("Grant issued before the approval card opened");
    }),
  ]);
  if (settlement === "scope-before-quit") expect(approvalGate.cancelPendingRequest(request.id, undefined, "project-scope-changed")).toBe(true);
  if (settlement === "refusal-before-quit") {
    expect(approvalGate.resolveFromDesktopRenderer(request.id, {
      requestId: request.id, choice: "allow-once", nonce: "invalid", hmac: request.hmac,
    }, testSurface(surface, hostSurfaces))?.choice).toBe("deny-once");
  }
  const reason = settlement === "scope-before-quit" ? "approval cancelled: project-scope-changed"
    : settlement === "refusal-before-quit" ? "approval rejected by host" : "host-shutdown";
  await expect(assembleAppServices(ctx as ReadyBootContext).shutdown?.()).resolves.toBeUndefined();
  expect(await result).toMatchObject([{
    status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining(`operation grant denied (${reason})`) }),
  }]);
  expect(capture.events.filter(({ event }) => event === "plugin_operation_decision")).toEqual([
    expect.objectContaining({ decision: "deny", trustOrigin: "unknown", pluginId, operation: "update", operationOutcome: "denied" }),
  ]);
  expect(generationLease.release).toHaveBeenCalledOnce();
});

it("refuses a plugin operation grant after admission closes without failing the shutdown", async () => {
  vi.resetModules();
  const { setupPluginToolExecutor } = await import("../plugin-tool-executor.js");
  const ledger = await import("../../../tools/invocation-ledger.js");
  const ctx = makeContext();
  const acquire = vi.fn();
  Object.assign(ctx, { pluginBundleLifecycle: { acquire, acquireExact: acquire, runWithLease: vi.fn() } });
  await setupPluginToolExecutor(ctx);
  const request = ctx.requestPluginOperationGrant;
  if (!request) throw new Error("Plugin grant handler missing");
  ledger.sealToolInvocations();
  await expect(ledger.closeToolInvocations()).resolves.toBe(0);
  const [outcome] = await Promise.allSettled([
    request({ pluginId, toolName: "update_record", input: {}, appSessionId: "late-window" }),
  ]);
  expect(outcome).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("application shutdown") }) });
  expect(acquire).not.toHaveBeenCalled();
});

it("revokes an issued plugin operation grant instead of delivering it after the shutdown seal", async () => {
  vi.resetModules();
  const { setupPluginToolExecutor } = await import("../plugin-tool-executor.js");
  const ledger = await import("../../../tools/invocation-ledger.js");
  const ctx = makeContext();
  const rows: Record<string, unknown>[] = [];
  const sink = watchPermissionEvents((event) => {
    if (event.event !== "plugin_operation_decision") return;
    rows.push(event);
    if (event.operationOutcome === "issued") ledger.sealToolInvocations();
  });
  onTestFinished(() => sink.mockRestore());
  const { gate, answer } = await answeringGate("allow-once");
  void answer();
  mocks.resolvePluginOperationAccount.mockReturnValue({ accountScopeHash: "account-scope", accountHash: "account" });
  Object.assign(ctx, {
    toolRegistry: { findByName: () => ({ category: "write" }) },
    approvalGate: gate,
    pluginBundleLifecycle: {
      acquire: async () => ({
        generation: { generationId: activeGenerationId, state: { runtime: { manifest: { version: "2.0.0" } } } },
        release: vi.fn(),
      }),
      runWithLease: async (_lease: unknown, run: () => Promise<unknown>) => run(),
    },
  });
  Object.assign(ctx.pluginRuntime, { getPluginAuthOperationAccount: () => undefined });
  await setupPluginToolExecutor(ctx);
  if (!ctx.requestPluginOperationGrant) throw new Error("Plugin grant handler missing");
  await expect(ctx.requestPluginOperationGrant({
    pluginId, toolName: "update_record", input: {}, appSessionId: "grant-window",
  })).rejects.toThrow("operation grant cancelled");
  expect(mocks.revokePluginOperationSession).toHaveBeenCalledWith("grant-window");
  expect(rows).toEqual([
    expect.objectContaining({ pluginId, operation: "update", operationOutcome: "issued", decision: "allow", trustOrigin: "user-keyboard" }),
    expect.objectContaining({ pluginId, operation: "update", operationOutcome: "denied", decision: "deny" }),
  ]);
});

it("closes a waiting plugin operation grant card when the person switches the extension off", async () => {
  vi.resetModules();
  await import("../../../__tests__/vitest-approval-presentation.js");
  const { setupPluginToolExecutor } = await import("../plugin-tool-executor.js");
  const { ApprovalGate, IPC_APPROVAL_SETTLED } = await import("../../../permissions/approval-gate.js");
  const { PluginGenerationCoordinator } = await import("../../../plugins/plugin-generation-coordinator.js");
  const hostSurfaces = await import("../../../main/approval-surfaces.js");
  const coordinator = new PluginGenerationCoordinator<{ runtime: { manifest: { version: string } } }>();
  await (await coordinator.commit({
    pluginId, pluginVersion: "2.0.0", artifactGenerationId: "c".repeat(64), generationId: activeGenerationId,
    manifestSha256: "1".repeat(64), receiptSha256: "a".repeat(64), contributions: [], state: { runtime: { manifest: { version: "2.0.0" } } },
  }, async () => undefined)).markDispatchReady();
  const ctx = makeContext();
  const capture = collectPermissionEvents();
  onTestFinished(capture.restore);
  const surface = makeMockWebContents();
  const sent = (channel: string) => surface.send.mock.calls.filter(([name]) => name === channel).map(([, body]) => body);
  mocks.issueInspectedPluginOperationGrant.mockClear();
  mocks.resolvePluginOperationAccount.mockReturnValue({ accountScopeHash: "account-scope", accountHash: "account" });
  Object.assign(ctx, {
    toolRegistry: { findByName: () => ({ category: "write" }) },
    approvalGate: new ApprovalGate(testSurface(surface, hostSurfaces)),
    pluginBundleLifecycle: coordinator,
  });
  Object.assign(ctx.pluginRuntime, { getPluginAuthOperationAccount: () => undefined });
  await setupPluginToolExecutor(ctx);
  if (!ctx.requestPluginOperationGrant) throw new Error("Plugin grant handler missing");
  const result = Promise.allSettled([ctx.requestPluginOperationGrant({
    pluginId, toolName: "update_record", input: {}, appSessionId: "grant-window",
  })]);
  await vi.waitFor(() => expect(sent(IPC_APPROVAL_REQUEST)).toHaveLength(1));
  await coordinator.commit(undefined, async () => undefined, undefined, pluginId, undefined, 20);

  await vi.waitFor(() => expect(sent(IPC_APPROVAL_SETTLED)).toEqual([
    expect.objectContaining({ requestId: sent(IPC_APPROVAL_REQUEST)[0].id }),
  ]));
  expect(await result).toMatchObject([{
    status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("operation grant denied (approval request cancelled)") }),
  }]);
  expect(mocks.issueInspectedPluginOperationGrant).not.toHaveBeenCalled();
  expect(capture.events.filter(({ event }) => event === "plugin_operation_decision")).toEqual([
    expect.objectContaining({ decision: "deny", trustOrigin: "unknown", operationOutcome: "denied" }),
  ]);
});

it("revokes a plugin operation grant that was issued as the extension was switched off", async () => {
  vi.resetModules();
  const { setupPluginToolExecutor } = await import("../plugin-tool-executor.js");
  const { ExtensionSwitchedOffAbortError } = await import("../../../shared/extension-switched-off-abort.js");
  const ctx = makeContext();
  const switchedOff = new AbortController();
  const rows: Record<string, unknown>[] = [];
  const sink = watchPermissionEvents((event) => {
    if (event.event !== "plugin_operation_decision") return;
    rows.push(event);
    if (event.operationOutcome === "issued") switchedOff.abort(new ExtensionSwitchedOffAbortError());
  });
  onTestFinished(() => sink.mockRestore());
  const { gate, answer } = await answeringGate("allow-once");
  void answer();
  mocks.revokePluginOperationSession.mockClear();
  mocks.resolvePluginOperationAccount.mockReturnValue({ accountScopeHash: "account-scope", accountHash: "account" });
  Object.assign(ctx, {
    toolRegistry: { findByName: () => ({ category: "write" }) },
    approvalGate: gate,
    pluginBundleLifecycle: {
      acquire: async () => ({
        generation: { generationId: activeGenerationId, state: { runtime: { manifest: { version: "2.0.0" } } } },
        switchedOff: switchedOff.signal,
        release: vi.fn(),
      }),
      runWithLease: async (_lease: unknown, run: () => Promise<unknown>) => run(),
    },
  });
  Object.assign(ctx.pluginRuntime, { getPluginAuthOperationAccount: () => undefined });
  await setupPluginToolExecutor(ctx);
  if (!ctx.requestPluginOperationGrant) throw new Error("Plugin grant handler missing");
  await expect(ctx.requestPluginOperationGrant({
    pluginId, toolName: "update_record", input: {}, appSessionId: "grant-window",
  })).rejects.toThrow("operation grant cancelled by the extension's switch-off");
  expect(mocks.revokePluginOperationSession).toHaveBeenCalledWith("grant-window");
  expect(rows.map(({ operationOutcome }) => operationOutcome)).toEqual(["issued", "denied"]);
});

it.each(["request", "action", "tool-use", "recordless", "matching"] as const)("requires the plugin operation's own one-time answer (%s)", async (binding) => {
  vi.resetModules();
  const { setupPluginToolExecutor } = await import("../plugin-tool-executor.js");
  const ctx = makeContext();
  const capture = collectPermissionEvents();
  onTestFinished(capture.restore);
  const { gate, answer } = await answeringGate("allow-once");
  const ask = gate.requestAndWait.bind(gate);
  vi.spyOn(gate, "requestAndWait").mockImplementation((card) => {
    if (binding === "recordless") return Promise.resolve({ requestId: card.id, choice: "allow-once" });
    if (binding === "request") return ask({ ...card, id: "foreign-request" });
    if (binding === "action") return ask({ ...card, toolName: "foreign-action" });
    if (binding === "tool-use") return ask({ ...card, invocationToolUseId: "foreign-tool-use" });
    return ask(card);
  });
  if (binding !== "recordless") void answer();
  mocks.issueInspectedPluginOperationGrant.mockClear();
  mocks.resolvePluginOperationAccount.mockReturnValue({ accountScopeHash: "account-scope", accountHash: "account" });
  Object.assign(ctx, {
    toolRegistry: { findByName: () => ({ category: "write" }) },
    approvalGate: gate,
    pluginBundleLifecycle: {
      acquire: async () => ({
        generation: { generationId: activeGenerationId, state: { runtime: { manifest: { version: "2.0.0" } } } },
        release: vi.fn(),
      }),
      runWithLease: async (_lease: unknown, run: () => Promise<unknown>) => run(),
    },
  });
  Object.assign(ctx.pluginRuntime, { getPluginAuthOperationAccount: () => undefined });
  await setupPluginToolExecutor(ctx);
  if (!ctx.requestPluginOperationGrant) throw new Error("Plugin grant handler missing");
  const result = ctx.requestPluginOperationGrant({ pluginId, toolName: "update_record", input: {}, appSessionId: "grant-window" });
  if (binding === "matching") {
    await expect(result).resolves.toMatchObject({ grantId: "issued-grant" });
    expect(mocks.issueInspectedPluginOperationGrant).toHaveBeenCalledOnce();
  } else {
    await expect.soft(result).rejects.toThrow("approval rejected by host");
    expect.soft(mocks.issueInspectedPluginOperationGrant).not.toHaveBeenCalled();
    expect(capture.events.filter(({ event }) => event === "plugin_operation_decision")).toEqual([
      expect.objectContaining({ decision: "deny", trustOrigin: "unknown" }),
    ]);
  }
});

it.each([
  ["desk", "user-keyboard"],
  ["platform-bridge", "platform-bridge"],
] as const)("records a plugin operation grant denied from the %s with that answerer's origin", async (answeredBy, origin) => {
  vi.resetModules();
  const { setupPluginToolExecutor } = await import("../plugin-tool-executor.js");
  const ctx = makeContext();
  const capture = collectPermissionEvents();
  onTestFinished(capture.restore);
  const rows = () => capture.events.filter(({ event }) => event === "plugin_operation_decision");
  const { gate, answer } = await answeringGate("deny-once", answeredBy);
  void answer();
  mocks.resolvePluginOperationAccount.mockReturnValue({ accountScopeHash: "account-scope", accountHash: "account" });
  Object.assign(ctx, {
    toolRegistry: { findByName: () => ({ category: "write" }) },
    approvalGate: gate,
    pluginBundleLifecycle: {
      acquire: async () => ({
        generation: { generationId: activeGenerationId, state: { runtime: { manifest: { version: "2.0.0" } } } },
        release: vi.fn(),
      }),
      runWithLease: async (_lease: unknown, run: () => Promise<unknown>) => run(),
    },
  });
  Object.assign(ctx.pluginRuntime, { getPluginAuthOperationAccount: () => undefined });
  await setupPluginToolExecutor(ctx);
  if (!ctx.requestPluginOperationGrant) throw new Error("Plugin grant handler missing");
  await expect(ctx.requestPluginOperationGrant({
    pluginId, toolName: "update_record", input: {}, appSessionId: "grant-window",
  })).rejects.toThrow("operation grant denied");
  expect(rows()).toEqual([expect.objectContaining({
    decision: "deny",
    trustOrigin: origin,
  })]);
});

it("keeps a user's grant denial when the seal lands before the handler resumes", async () => {
  vi.resetModules();
  const { setupPluginToolExecutor } = await import("../plugin-tool-executor.js");
  const ledger = await import("../../../tools/invocation-ledger.js");
  const ctx = makeContext();
  const capture = collectPermissionEvents();
  onTestFinished(capture.restore);
  const rows = () => capture.events.filter(({ event }) => event === "plugin_operation_decision");
  const { gate, answer } = await answeringGate("deny-once");
  mocks.resolvePluginOperationAccount.mockReturnValue({ accountScopeHash: "account-scope", accountHash: "account" });
  Object.assign(ctx, {
    toolRegistry: { findByName: () => ({ category: "write" }) },
    approvalGate: gate,
    pluginBundleLifecycle: {
      acquire: async () => ({
        generation: { generationId: activeGenerationId, state: { runtime: { manifest: { version: "2.0.0" } } } },
        release: vi.fn(),
      }),
      runWithLease: async (_lease: unknown, run: () => Promise<unknown>) => run(),
    },
  });
  Object.assign(ctx.pluginRuntime, { getPluginAuthOperationAccount: () => undefined });
  await setupPluginToolExecutor(ctx);
  if (!ctx.requestPluginOperationGrant) throw new Error("Plugin grant handler missing");
  const grant = ctx.requestPluginOperationGrant({
    pluginId, toolName: "update_record", input: {}, appSessionId: "grant-window",
  });
  // The person's answer settles the gate; the seal lands before the awaiting handler runs again.
  expect((await answer())?.choice).toBe("deny-once");
  ledger.sealToolInvocations();
  await expect(grant).rejects.toThrow("operation grant denied");
  expect(rows()).toEqual([expect.objectContaining({
    decision: "deny",
    trustOrigin: "user-keyboard",
  })]);
});
