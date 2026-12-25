import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  SubscriptionRuntimeId,
  SubscriptionRuntimeStatus,
} from "../../../shared/subscription-runtime.js";
import { MAX_COMPOSER_ATTACHMENT_COUNT, MAX_COMPOSER_IMAGE_BYTES } from "../../../shared/composer-image-input.js";
import { SETTINGS } from "../../../shared/ipc-channels.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { deferred } from "../../../__tests__/test-helpers.js";
import { setupCommittedAveHome } from "../../../__tests__/support/committed-ave-home.js";
import { repairTestEncryption } from "../../../__tests__/support/package-repair-encryption.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import { SettingsService } from "../../../data/settings-store.js";
import { makeConversationLoopDeps } from "../../../engine/__tests__/conversation-loop-test-helpers.js";
import { ConversationLoop } from "../../../engine/conversation-loop.js";
import type { ProviderConfig, StreamTurnParams } from "../../../engine/llm/types.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { makeAppIpcInvoker } from "./test-helpers.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const runtimeServiceMock = vi.hoisted(() => ({
  get: vi.fn(),
  onAutoVerified: vi.fn((_listener: (provider: string) => void) => vi.fn()),
  errorCode: vi.fn((error: unknown) => {
    if (
      error !== null
      && typeof error === "object"
      && typeof (error as { code?: unknown }).code === "string"
    ) {
      return (error as { code: string }).code;
    }
    return "subscription-operation-failed";
  }),
  RuntimeError: class SubscriptionRuntimeServiceError extends Error {
    constructor(readonly code: string) {
      super(code);
      this.name = "SubscriptionRuntimeServiceError";
    }
  },
}));
const shellOpenExternal = vi.hoisted(() => vi.fn(async () => undefined));
const localeMock = vi.hoisted(() => ({
  normalizeLocale: vi.fn((value: unknown) => typeof value === "string" ? value : "en"),
  setLocale: vi.fn(),
  tryLoadLocaleMessages: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {},
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showMessageBox: vi.fn(async () => ({ response: 0 })),
  },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
  },
  shell: { openExternal: shellOpenExternal },
}));

vi.mock("../../../main/subscription-runtime-service.js", () => ({
  getSubscriptionRuntimeService: runtimeServiceMock.get,
  onSubscriptionRuntimeStatusChanged: runtimeServiceMock.onAutoVerified,
  subscriptionRuntimeErrorCode: runtimeServiceMock.errorCode,
  SubscriptionRuntimeServiceError: runtimeServiceMock.RuntimeError,
}));

vi.mock("../../../i18n/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../i18n/index.js")>()),
  normalizeLocale: localeMock.normalizeLocale,
  setLocale: localeMock.setLocale,
  tryLoadLocaleMessages: localeMock.tryLoadLocaleMessages,
}));

/** What the API provider of a real loop does with a request. */
const apiTurn = vi.hoisted(() => vi.fn());
vi.mock("../../../engine/llm/provider-factory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../engine/llm/provider-factory.js")>()),
  createProvider: ({ vendor }: ProviderConfig) => ({ vendor, streamTurn: apiTurn }),
}));

const invoke = makeAppIpcInvoker(handlers);

const READY_CAPABILITIES: SubscriptionRuntimeStatus["capabilities"] = Object.freeze({
  chat: true,
  images: true,
  imageAttachmentLimits: Object.freeze({
    maxCount: MAX_COMPOSER_ATTACHMENT_COUNT,
    maxBytesPerImage: MAX_COMPOSER_IMAGE_BYTES,
    maxTotalBytes: MAX_COMPOSER_IMAGE_BYTES,
  }),
  files: true,
  tools: true,
  projectAccess: true,
  plugins: true,
  mcp: true,
  generateText: true,
  compaction: true,
  routine: true,
  subagent: true,
});

function readyStatus(provider: SubscriptionRuntimeId): SubscriptionRuntimeStatus {
  return {
    provider,
    runtime: "ready",
    connection: "connected",
    planType: null,
    pendingLogin: null,
    pendingDeviceCode: null,
    canOpenVerificationUrl: false,
    version: "test",
    capabilities: READY_CAPABILITIES,
  };
}

const runtime = {
  getStatus: vi.fn(),
  getCachedStatus: vi.fn(),
  chooseExecutable: vi.fn(),
  forgetExecutable: vi.fn(),
  verify: vi.fn(),
  startLogin: vi.fn(),
  openPendingVerificationUrl: vi.fn(),
  cancelLogin: vi.fn(),
  logout: vi.fn(),
  listModels: vi.fn(),
  invalidateCachedReads: vi.fn(),
};

type TestLlm = {
  provider: "openai";
  vendors: { openai: { model: string; baseUrl: null } };
  activeChatRuntime:
    | { kind: "api" }
    | { kind: "subscription"; provider: SubscriptionRuntimeId; model?: string };
};

type TestLlmPatch = {
  activeChatRuntime?: TestLlm["activeChatRuntime"];
  vendors?: { openai?: Partial<TestLlm["vendors"]["openai"]> };
};

type TestAppWindow = {
  isDestroyed: () => boolean;
  webContents: {
    isDestroyed: () => boolean;
    send: (...args: unknown[]) => void;
  };
};

function makeDeps() {
  const paneLoop = { refreshProvider: vi.fn(), abortCurrentTurn: vi.fn() };
  const llm: TestLlm = {
    provider: "openai",
    vendors: { openai: { model: "gpt-5", baseUrl: null } },
    activeChatRuntime: { kind: "api" },
  };
  return {
    settingsService: {
      getAll: vi.fn(() => ({ appearance: { language: "en" }, llm })),
      get: vi.fn((key: string) => {
        if (key === "llm") return llm;
        if (key === "marketplace") return {};
        if (key === "shortcuts") return { toggleWindow: null, enabled: false };
        if (key === "system") return { launchAtStartup: false, launchMinimized: false };
        return {};
      }),
      patch: vi.fn(async (value: unknown) => {
        const patch = (value as { llm?: TestLlmPatch }).llm;
        if (patch?.activeChatRuntime) {
          llm.activeChatRuntime = structuredClone(patch.activeChatRuntime);
        }
        if (patch?.vendors?.openai) {
          llm.vendors.openai = { ...llm.vendors.openai, ...patch.vendors.openai };
        }
        return value;
      }),
      replaceLlm: vi.fn(async (value: unknown) => value),
      getSecret: vi.fn(() => null),
      hasStoredSecret: vi.fn(() => false),
      setSecret: vi.fn(async () => undefined),
      deleteSecret: vi.fn(async () => undefined),
    },
    conversationLoop: { refreshProvider: vi.fn(), abortCurrentTurn: vi.fn() },
    sideChatConversationLoop: { refreshProvider: vi.fn(), abortCurrentTurn: vi.fn() },
    paneChatLoops: { all: () => [paneLoop] },
    getAppWindows: vi.fn<() => TestAppWindow[]>(() => []),
    refreshActiveLlmWildcard: vi.fn(),
    rewireReviewerAgent: vi.fn(),
  };
}

function makeStatefulSelectionDeps(initialLlm: TestLlm) {
  let llm: TestLlm = structuredClone(initialLlm);
  const deps = makeDeps();
  const snapshot = () => ({ appearance: { language: "en" }, llm });
  deps.settingsService.getAll = vi.fn(snapshot);
  deps.settingsService.get = vi.fn((key: string) => {
    if (key === "llm") return llm;
    if (key === "marketplace") return {};
    if (key === "shortcuts") return { toggleWindow: null, enabled: false };
    if (key === "system") return { launchAtStartup: false, launchMinimized: false };
    return {};
  });
  const applyLlmPatch = (value: unknown) => {
    const patch = (value as { llm?: TestLlmPatch }).llm;
    if (patch?.activeChatRuntime) {
      llm = { ...llm, activeChatRuntime: structuredClone(patch.activeChatRuntime) };
    }
    if (patch?.vendors?.openai) {
      llm = {
        ...llm,
        vendors: {
          ...llm.vendors,
          openai: { ...llm.vendors.openai, ...patch.vendors.openai },
        },
      };
    }
    return snapshot();
  };
  deps.settingsService.patch = vi.fn(async (value: unknown) => applyLlmPatch(value));
  deps.settingsService.replaceLlm = vi.fn(async (replacement: unknown) => {
    llm = structuredClone(replacement as TestLlm);
    return snapshot();
  });
  return { deps, currentLlm: () => llm, applyLlmPatch };
}

beforeEach(async () => {
  handlers.clear();
  vi.clearAllMocks();
  localeMock.normalizeLocale.mockImplementation((value: unknown) => typeof value === "string" ? value : "en");
  localeMock.tryLoadLocaleMessages.mockResolvedValue(true);
  runtimeServiceMock.get.mockResolvedValue(runtime);
  runtime.getStatus.mockImplementation(async (provider: SubscriptionRuntimeId, options?: { onLiveRead?: () => void }) => {
    options?.onLiveRead?.();
    return readyStatus(provider);
  });
  runtime.getCachedStatus.mockReturnValue(undefined);
  runtime.chooseExecutable.mockImplementation(async (provider: SubscriptionRuntimeId) => readyStatus(provider));
  runtime.forgetExecutable.mockImplementation(async (provider: SubscriptionRuntimeId) => readyStatus(provider));
  runtime.verify.mockImplementation(async (provider: SubscriptionRuntimeId) => readyStatus(provider));
  runtime.startLogin.mockImplementation(async (provider: SubscriptionRuntimeId) => readyStatus(provider));
  runtime.openPendingVerificationUrl.mockImplementation(async (provider: SubscriptionRuntimeId) => readyStatus(provider));
  runtime.cancelLogin.mockImplementation(async (provider: SubscriptionRuntimeId) => readyStatus(provider));
  runtime.logout.mockImplementation(async (provider: SubscriptionRuntimeId) => readyStatus(provider));
  runtime.listModels.mockResolvedValue({
    status: readyStatus("codex"),
    models: [{ id: "gpt-5", displayName: "GPT-5", isDefault: true }],
  });
  vi.resetModules();
  const { configureHostResources } = await import("../../../main/host-resources.js");
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
});

describe("common subscription runtime IPC", () => {
  it("projects publisher authentication failure without raw diagnostics or selecting another route", async () => {
    const deps = makeDeps();
    const failure = Object.assign(new Error("private signature diagnostic"), { code: "subscription-runtime-unauthenticated" });
    runtime.getStatus.mockRejectedValueOnce(failure);
    runtime.verify.mockRejectedValueOnce(failure);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const expected = { ok: false, error: "subscription-runtime-unauthenticated" };
    await expect(invoke("ave:settings:subscription:status", "claude-code")).resolves.toEqual(expected);
    await expect(invoke("ave:settings:subscription:use-for-chat", "claude-code", "claude-sonnet-5-5")).resolves.toEqual(expected);
    expect(deps.settingsService.patch).not.toHaveBeenCalled();
    expect(deps.conversationLoop.refreshProvider).not.toHaveBeenCalled();
    expect(runtime.startLogin).not.toHaveBeenCalled();
  });

  it("uses the central service, verifies Codex, validates its exact model, and persists the chat selection", async () => {
    const deps = makeDeps();
    const rewire = vi.fn();
    deps.rewireReviewerAgent = rewire;
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const result = await invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5");

    expect(result).toMatchObject({ ok: true, status: { provider: "codex", capabilities: READY_CAPABILITIES } });
    expect(runtime.verify).toHaveBeenCalledWith("codex");
    expect(runtime.listModels).toHaveBeenCalledWith("codex", { allowCached: true });
    expect(deps.settingsService.patch).toHaveBeenCalledWith({
      llm: { activeChatRuntime: { kind: "subscription", provider: "codex", model: "gpt-5" } },
    });
    expect(deps.conversationLoop.refreshProvider).toHaveBeenCalledOnce();
    expect(deps.sideChatConversationLoop.refreshProvider).toHaveBeenCalledOnce();
    expect(rewire).toHaveBeenCalledOnce();
    expect(deps.refreshActiveLlmWildcard).toHaveBeenCalledOnce();
    expect(deps.settingsService.patch.mock.invocationCallOrder[0])
      .toBeLessThan(deps.conversationLoop.refreshProvider.mock.invocationCallOrder[0]!);
    expect(deps.sideChatConversationLoop.refreshProvider.mock.invocationCallOrder[0])
      .toBeLessThan(rewire.mock.invocationCallOrder[0]!);
  });

  it("binds every execution consumer before delayed subscription persistence resolves", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "api" },
    });
    const selectionApplied = deferred<void>();
    const releasePersistence = deferred<void>();
    const patch = vi.fn((value: unknown) => {
      const snapshot = state.applyLlmPatch(value);
      selectionApplied.resolve();
      return releasePersistence.promise.then(() => snapshot);
    });
    const rewire = vi.fn();
    const deps = { ...state.deps, rewireReviewerAgent: rewire };
    deps.settingsService.patch = patch;
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const pending = invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5");
    await selectionApplied.promise;

    expect(state.currentLlm().activeChatRuntime).toEqual({
      kind: "subscription",
      provider: "codex",
      model: "gpt-5",
    });
    // Rebinding awaits the async provider refresh, but persistence stays held until every consumer is bound.
    await vi.waitFor(() => expect(deps.refreshActiveLlmWildcard).toHaveBeenCalledOnce());
    expect(deps.conversationLoop.refreshProvider).toHaveBeenCalledOnce();
    expect(deps.sideChatConversationLoop.refreshProvider).toHaveBeenCalledOnce();
    expect(rewire).toHaveBeenCalledOnce();
    expect(deps.refreshActiveLlmWildcard).toHaveBeenCalledOnce();
    expect(deps.conversationLoop.abortCurrentTurn).toHaveBeenCalledOnce();
    expect(deps.sideChatConversationLoop.abortCurrentTurn).toHaveBeenCalledOnce();
    const [paneLoop] = deps.paneChatLoops.all();
    expect(paneLoop!.refreshProvider).toHaveBeenCalledOnce();
    expect(paneLoop!.abortCurrentTurn).toHaveBeenCalledOnce();

    releasePersistence.resolve();
    await expect(pending).resolves.toMatchObject({ ok: true, status: { provider: "codex" } });
  });

  it("lets a conversation on its own route keep its running turn when Settings switch", async () => {
    const deps = makeDeps();
    const [paneLoop] = deps.paneChatLoops.all();
    assert(paneLoop);
    Object.assign(paneLoop, { conversationRoute: { kind: "subscription", provider: "codex", model: "gpt-5" } });
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    await expect(invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5")).resolves.toMatchObject({ ok: true });
    expect(deps.conversationLoop.abortCurrentTurn).toHaveBeenCalledOnce();
    expect(deps.sideChatConversationLoop.abortCurrentTurn).toHaveBeenCalledOnce();
    expect(paneLoop.abortCurrentTurn).not.toHaveBeenCalled();
  });

  describe("with a real chat group", () => {
    setupCommittedAveHome("chat-group-switch-home-");

    it("stops the running turn of a chat group on a switch, and its next turn uses the new choice", async () => {
      const dir = mkdtempSync(join(tmpdir(), "chat-group-switch-"));
      try {
        const settingsService = new SettingsService({ userDataPath: dir, encryption: repairTestEncryption });
        await settingsService.setSecret("llm.apiKey.openai", "fixture-key");
        await settingsService.patch({ llm: { provider: "openai", vendors: { openai: { model: "gpt-5" } } } });
        const requested = deferred<void>();
        const finish = deferred<void>();
        apiTurn.mockImplementation(async function* ({ abortSignal }: StreamTurnParams) {
          yield { type: "text_delta", text: "Partial" };
          requested.resolve();
          await Promise.race([finish.promise, new Promise((stop) => abortSignal?.addEventListener("abort", stop))]);
          yield { type: "message_complete", stopReason: "end_turn" };
        });
        const group = new ConversationLoop(makeConversationLoopDeps({
          settingsService,
          toolRegistry: new ToolRegistry(),
          subscriptionProviderFactory: (selection) => ({
            vendor: "openai",
            subscriptionRuntime: selection,
            async *streamTurn() {
              yield { type: "text_delta", text: "From the subscription" };
              yield { type: "message_complete", stopReason: "end_turn" };
            },
          }) as never,
        }));
        await group.refreshProvider();
        const main = makeDeps();
        const deps = { ...main, settingsService, listChatGroupLoops: () => [main.conversationLoop, group] };
        const { registerSettingsHandlers } = await import("../settings.js");
        registerSettingsHandlers(deps as never);

        const running = group.runTurn("Hello.", undefined, undefined, userKeyboardTurn());
        await requested.promise;
        await expect(invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5")).resolves.toMatchObject({ ok: true });
        finish.resolve();
        await expect(running).resolves.toMatchObject({ stopReason: "interrupted", text: "Partial" });
        // The group list names the main chat too.
        expect(main.conversationLoop.abortCurrentTurn).toHaveBeenCalledOnce();

        await expect(group.runTurn("Again.", undefined, undefined, userKeyboardTurn()))
          .resolves.toMatchObject({ stopReason: "end_turn", text: "From the subscription" });
        expect(apiTurn).toHaveBeenCalledOnce();
      } finally {
        await cleanupTmpDir(dir);
      }
    });
  });

  it("keeps the running turn of a chat group when a save switches nothing", async () => {
    const group = { refreshProvider: vi.fn(), abortCurrentTurn: vi.fn() };
    const deps = { ...makeDeps(), listChatGroupLoops: () => [group] };
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    await expect(invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5")).resolves.toMatchObject({ ok: true });
    expect(group.abortCurrentTurn).toHaveBeenCalledOnce();
    group.abortCurrentTurn.mockClear();
    group.refreshProvider.mockClear();

    await expect(invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5")).resolves.toMatchObject({ ok: true });
    await invoke("ave:settings:update", { llm: { vendors: { openai: { model: "gpt-5-mini" } } } });
    expect(group.refreshProvider).toHaveBeenCalled();
    expect(group.abortCurrentTurn).not.toHaveBeenCalled();
  });

  it.each([true, false])("rolls a switch back on a failed provider rebuild only for a conversation that follows Settings (own route: %s)", async (ownRoute) => {
    const state = makeStatefulSelectionDeps({
      provider: "openai", vendors: { openai: { model: "gpt-5", baseUrl: null } }, activeChatRuntime: { kind: "api" },
    });
    const [paneLoop] = state.deps.paneChatLoops.all();
    assert(paneLoop);
    if (ownRoute) Object.assign(paneLoop, { conversationRoute: { kind: "api", vendor: "claude", model: "other-model" } });
    paneLoop.refreshProvider.mockRejectedValue(new Error("key read failed"));
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(state.deps as never);

    await expect(invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5")).resolves.toMatchObject({ ok: ownRoute });
    expect(state.currentLlm().activeChatRuntime.kind).toBe(ownRoute ? "subscription" : "api");
  });

  it("restores every execution binding before waiting for rollback persistence", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "api" },
    });
    const firstPersist = deferred<void>();
    const rollbackApplied = deferred<void>();
    const releaseRollbackPersist = deferred<void>();
    let patchCalls = 0;
    const patch = vi.fn((value: unknown) => {
      const snapshot = state.applyLlmPatch(value);
      patchCalls += 1;
      if (patchCalls === 1) return firstPersist.promise.then(() => snapshot);
      rollbackApplied.resolve();
      return releaseRollbackPersist.promise.then(() => snapshot);
    });
    const rewire = vi.fn()
      .mockImplementationOnce(() => { throw new Error("reviewer unavailable"); })
      .mockImplementationOnce(() => undefined);
    const deps = { ...state.deps, rewireReviewerAgent: rewire };
    deps.settingsService.patch = patch;
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const pending = invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5");
    await vi.waitFor(() => expect(state.currentLlm().activeChatRuntime).toEqual({
      kind: "subscription",
      provider: "codex",
      model: "gpt-5",
    }));
    expect(deps.conversationLoop.refreshProvider).toHaveBeenCalledOnce();
    expect(deps.sideChatConversationLoop.refreshProvider).toHaveBeenCalledOnce();

    firstPersist.resolve();
    await rollbackApplied.promise;
    await vi.waitFor(() => expect(rewire).toHaveBeenCalledTimes(2));

    expect(state.currentLlm().activeChatRuntime).toEqual({ kind: "api" });
    expect(deps.conversationLoop.refreshProvider).toHaveBeenCalledTimes(2);
    expect(deps.sideChatConversationLoop.refreshProvider).toHaveBeenCalledTimes(2);
    expect(rewire).toHaveBeenCalledTimes(2);
    expect(deps.refreshActiveLlmWildcard).toHaveBeenCalledOnce();

    releaseRollbackPersist.resolve();
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: "subscription-operation-failed",
    });
  });

  it("rebinds execution to the previous runtime when the failed save already restored it", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "api" },
    });
    // A failed settings save restores memory to the last persisted settings.
    const patch = vi.fn((value: unknown) => {
      state.applyLlmPatch(value);
      return Promise.resolve().then(() => {
        state.applyLlmPatch({ llm: { activeChatRuntime: { kind: "api" } } });
        throw new Error("disk full");
      });
    });
    const deps = { ...state.deps };
    deps.settingsService.patch = patch;
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    await expect(invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5")).resolves.toMatchObject({
      ok: false,
      error: "subscription-operation-failed",
    });
    expect(state.currentLlm().activeChatRuntime).toEqual({ kind: "api" });
    expect(patch).toHaveBeenCalledOnce();
    expect(deps.conversationLoop.refreshProvider).toHaveBeenCalledTimes(2);
    expect(deps.sideChatConversationLoop.refreshProvider).toHaveBeenCalledTimes(2);
    expect(deps.rewireReviewerAgent).toHaveBeenCalledTimes(2);
    expect(deps.refreshActiveLlmWildcard).toHaveBeenCalledTimes(2);
  });

  it("binds execution to the saved runtime when two overlapping switches fail to save", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "api" },
    });
    const saves = [deferred<boolean>(), deferred<boolean>()];
    const patch = vi.fn((value: unknown) => {
      const snapshot = state.applyLlmPatch(value);
      return saves[patch.mock.calls.length - 1]!.promise.then((landed) => {
        if (!landed) throw new Error("disk full");
        return snapshot;
      });
    });
    const bound: unknown[] = [];
    const deps = { ...state.deps };
    deps.settingsService.patch = patch;
    deps.conversationLoop.refreshProvider.mockImplementation(() => {
      bound.push(state.currentLlm().activeChatRuntime);
    });
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const first = invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5");
    await vi.waitFor(() => expect(state.currentLlm().activeChatRuntime).toMatchObject({ provider: "codex" }));
    const second = invoke("ave:settings:subscription:use-for-chat", "kimi-code");
    await vi.waitFor(() => expect(state.currentLlm().activeChatRuntime).toMatchObject({ provider: "kimi-code" }));

    state.applyLlmPatch({ llm: { activeChatRuntime: { kind: "api" } } });
    saves[0]!.resolve(false);
    saves[1]!.resolve(false);

    await expect(first).resolves.toMatchObject({ ok: false });
    await expect(second).resolves.toMatchObject({ ok: false });
    expect(patch).toHaveBeenCalledTimes(2);
    expect(bound.at(-1)).toEqual({ kind: "api" });
  });

  it("announces a status a chat turn proved", async () => {
    const send = vi.fn();
    const deps = { ...makeStatefulSelectionDeps({ provider: "openai", vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "subscription", provider: "codex" } }).deps };
    deps.getAppWindows = vi.fn(() => [{ isDestroyed: vi.fn(() => false), webContents: { isDestroyed: vi.fn(() => false), send } }]);
    const { registerSettingsHandlers } = await import("../settings.js");
    const dispose = registerSettingsHandlers(deps as never);
    const listener = runtimeServiceMock.onAutoVerified.mock.calls.at(-1)![0];
    listener("codex");
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith("ave:settings:subscription:status-updated", expect.objectContaining({ provider: "codex" })));
    // The registration hands back the service's own unsubscribe, so the listener can be removed.
    const unsubscribe = runtimeServiceMock.onAutoVerified.mock.results.at(-1)!.value as ReturnType<typeof vi.fn>;
    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("announces the subscription restored when overlapping switches fail to save", async () => {
    const saved = { kind: "subscription", provider: "kimi-code" } as const;
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: saved,
    });
    const saves = [deferred<boolean>(), deferred<boolean>()];
    const patch = vi.fn((value: unknown) => {
      const snapshot = state.applyLlmPatch(value);
      return saves[patch.mock.calls.length - 1]!.promise.then((landed) => {
        if (!landed) throw new Error("disk full");
        return snapshot;
      });
    });
    const send = vi.fn();
    const deps = { ...state.deps };
    deps.settingsService.patch = patch;
    deps.getAppWindows = vi.fn(() => [{
      isDestroyed: vi.fn(() => false),
      webContents: { isDestroyed: vi.fn(() => false), send },
    }]);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const first = invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5");
    await vi.waitFor(() => expect(state.currentLlm().activeChatRuntime).toMatchObject({ provider: "codex" }));
    const second = invoke("ave:settings:subscription:use-api-for-chat");
    await vi.waitFor(() => expect(state.currentLlm().activeChatRuntime).toEqual({ kind: "api" }));
    state.applyLlmPatch({ llm: { activeChatRuntime: saved } });
    saves[0]!.resolve(false);
    saves[1]!.resolve(false);
    await Promise.allSettled([first, second]);

    expect(state.currentLlm().activeChatRuntime).toEqual(saved);
    const announced = send.mock.calls
      .filter(([channel]) => channel === "ave:settings:subscription:status-updated")
      .map(([, event]) => (event as { provider: string }).provider);
    expect(announced).toContain("kimi-code");
  });

  it("binds execution to the saved runtime when the restoring save fails too", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "api" },
    });
    const patch = vi.fn(async (value: unknown) => {
      const snapshot = state.applyLlmPatch(value);
      if (patch.mock.calls.length === 1) return snapshot;
      await Promise.resolve();
      state.applyLlmPatch({ llm: { activeChatRuntime: { kind: "subscription", provider: "codex", model: "gpt-5" } } });
      throw new Error("disk full");
    });
    const bound: unknown[] = [];
    const deps = {
      ...state.deps,
      rewireReviewerAgent: vi.fn().mockImplementationOnce(() => { throw new Error("reviewer unavailable"); }),
    };
    deps.settingsService.patch = patch;
    deps.conversationLoop.refreshProvider.mockImplementation(() => {
      bound.push(state.currentLlm().activeChatRuntime);
    });
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    await expect(invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5")).resolves.toMatchObject({
      ok: false,
      error: "subscription-operation-failed",
    });
    expect(patch).toHaveBeenCalledTimes(2);
    expect(bound.at(-1)).toEqual({ kind: "subscription", provider: "codex", model: "gpt-5" });
  });

  it("refreshes to the new LLM settings when the reviewer-rewire rollback fails to save", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "api" },
    });
    const bound: unknown[] = [];
    const deps = {
      ...state.deps,
      rewireReviewerAgent: vi.fn().mockImplementationOnce(() => { throw new Error("reviewer unavailable"); }),
      refreshSandboxNetworkConfig: vi.fn(async () => undefined),
    };
    deps.settingsService.replaceLlm = vi.fn(async () => { throw new Error("disk full"); });
    deps.conversationLoop.refreshProvider.mockImplementation(() => {
      bound.push(state.currentLlm().vendors.openai.baseUrl);
    });
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    await expect(invoke("ave:settings:update", {
      llm: { vendors: { openai: { baseUrl: "https://gateway.example/v1" } } },
    })).resolves.toMatchObject({
      ok: false,
      error: "reviewer-rewire-failed",
      message: expect.stringContaining("rollback failed: disk full"),
    });
    expect(bound.at(-1)).toBe("https://gateway.example/v1");
    expect(deps.refreshActiveLlmWildcard).toHaveBeenCalled();
    expect(deps.refreshSandboxNetworkConfig).toHaveBeenCalled();
  });

  it("supports ACP subscriptions through the same verification-and-selection path", async () => {
    const deps = makeDeps();
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const result = await invoke("ave:settings:subscription:use-for-chat", "kimi-code");

    expect(result).toMatchObject({ ok: true, status: { provider: "kimi-code", capabilities: READY_CAPABILITIES } });
    expect(runtime.verify).toHaveBeenCalledWith("kimi-code");
    expect(runtime.listModels).not.toHaveBeenCalled();
    expect(deps.settingsService.patch).toHaveBeenCalledWith({
      llm: { activeChatRuntime: { kind: "subscription", provider: "kimi-code" } },
    });
  });
  it("emits revision-only status invalidations for runtime mutations, including failures", async () => {
    const deps = makeDeps();
    const send = vi.fn();
    deps.getAppWindows = vi.fn(() => [{
      isDestroyed: vi.fn(() => false),
      webContents: { isDestroyed: vi.fn(() => false), send },
    }]);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    await invoke("ave:settings:subscription:status", "codex");
    expect(send).not.toHaveBeenCalled();

    await expect(invoke("ave:settings:subscription:verify", "codex")).resolves.toMatchObject({
      ok: true,
      status: { provider: "codex" },
    });
    runtime.logout.mockRejectedValueOnce(
      new runtimeServiceMock.RuntimeError("subscription-operation-failed"),
    );
    await expect(invoke("ave:settings:subscription:logout", "codex")).resolves.toEqual({
      ok: false,
      error: "subscription-operation-failed",
    });

    const events = send.mock.calls
      .filter(([channel]) => channel === "ave:settings:subscription:status-updated")
      .map(([, event]) => event as { provider: string; revision: number });
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ provider: "codex", revision: expect.any(Number) });
    expect(events[1]).toEqual({ provider: "codex", revision: expect.any(Number) });
    expect(events[1]!.revision).toBeGreaterThan(events[0]!.revision);
  });

  it("publishes the saved model only after sign-in and ignores a status reply that predates logout", async () => {
    const selection = { kind: "subscription", provider: "codex", model: "example-model" } as const;
    const { deps, currentLlm } = makeStatefulSelectionDeps({
      provider: "openai", vendors: { openai: { model: "example-api-model", baseUrl: null } }, activeChatRuntime: selection,
    });
    const send = vi.fn();
    deps.getAppWindows.mockReturnValue([{
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send },
    }]);
    const signedOut = { ...readyStatus("codex"), connection: "signed-out" } as const;
    const noModel = { kind: "none", reason: "no-connected-provider" };
    const pending = { ...signedOut, connection: "pending", pendingLogin: "browser" } as const;
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);
    const readStatus = () => invoke(CHANNELS.settings.subscriptionRuntimeStatus, "codex");
    const readModels = () => send.mock.calls.filter(([channel]) => channel === SETTINGS.updated).map(([, snapshot]) => snapshot.activeChatModel);

    runtime.getStatus.mockResolvedValueOnce(signedOut);
    await readStatus();
    await vi.waitFor(() => expect(readModels()).toEqual([noModel]));
    runtime.startLogin.mockResolvedValueOnce(pending);
    await expect(invoke(CHANNELS.settings.subscriptionStartLogin, "codex", "browser")).resolves.toMatchObject({ ok: true, status: pending });
    runtime.cancelLogin.mockResolvedValueOnce(signedOut);
    await expect(invoke(CHANNELS.settings.subscriptionCancelLogin, "codex")).resolves.toMatchObject({ ok: true, status: signedOut });
    expect(readModels()).toEqual([noModel]);

    runtime.startLogin.mockResolvedValueOnce(pending);
    await invoke(CHANNELS.settings.subscriptionStartLogin, "codex", "browser");
    await readStatus();
    await vi.waitFor(() => expect(readModels()).toEqual([noModel, selection]));

    const oldRead = deferred<SubscriptionRuntimeStatus>();
    runtime.getStatus.mockReturnValueOnce(oldRead.promise);
    const staleReply = readStatus();
    runtime.logout.mockResolvedValueOnce(signedOut);
    await invoke(CHANNELS.settings.subscriptionLogout, "codex");
    await vi.waitFor(() => expect(readModels()).toEqual([noModel, selection, noModel]));
    oldRead.resolve(readyStatus("codex"));
    await staleReply;
    expect(readModels()).toEqual([noModel, selection, noModel]);
    expect(currentLlm().activeChatRuntime).toEqual(selection);
  });

  it.each([
    ["sign-out", "connected", "signed-out"],
    ["reconnect", "signed-out", "connected"],
  ] as const)("marks an opening status reply superseded after %s", async (change, before, after) => {
    const selection = { kind: "subscription", provider: "codex", model: "example-model" } as const;
    const { deps, currentLlm } = makeStatefulSelectionDeps({
      provider: "openai", vendors: { openai: { model: "example-api-model", baseUrl: null } }, activeChatRuntime: selection,
    });
    const send = vi.fn();
    deps.getAppWindows.mockReturnValue([{
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send },
    }]);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);
    const refresh = () => invoke(CHANNELS.settings.subscriptionRuntimeStatus, "codex", { refresh: true });
    const oldStatus = { ...readyStatus("codex"), connection: before };
    const newStatus = { ...oldStatus, connection: after };
    const noModel = { kind: "none", reason: "no-connected-provider" };
    const readModels = () => send.mock.calls.filter(([name]) => name === SETTINGS.updated).map(([, snapshot]) => snapshot.activeChatModel);
    const expectedModels = before === "connected" ? [selection, noModel] : [noModel, selection];
    runtime.getStatus.mockResolvedValueOnce(oldStatus);
    await refresh();
    await vi.waitFor(() => expect(readModels()).toEqual(expectedModels.slice(0, 1)));

    const live = deferred<SubscriptionRuntimeStatus>();
    runtime.getStatus.mockReturnValueOnce(live.promise);
    const opening = refresh();
    await vi.waitFor(() => expect(runtime.getStatus).toHaveBeenCalledTimes(2));
    if (change === "sign-out") {
      runtime.logout.mockResolvedValueOnce(newStatus);
      await invoke(CHANNELS.settings.subscriptionLogout, "codex");
    } else {
      runtime.getStatus.mockResolvedValueOnce(newStatus);
      await expect(refresh()).resolves.toEqual({ ok: true, status: newStatus });
    }
    await vi.waitFor(() => expect(readModels()).toEqual(expectedModels));
    live.resolve(oldStatus);

    await expect(opening).resolves.toMatchObject({ superseded: true });
    expect(readModels()).toEqual(expectedModels);
    expect(currentLlm().activeChatRuntime).toEqual(selection);
  });

  it("publishes a live disconnect even when a later read returns cached status", async () => {
    const selection = { kind: "subscription", provider: "codex", model: "example-model" } as const;
    const { deps } = makeStatefulSelectionDeps({
      provider: "openai", vendors: { openai: { model: "example-api-model", baseUrl: null } }, activeChatRuntime: selection,
    });
    const send = vi.fn();
    deps.getAppWindows.mockReturnValue([{
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send },
    }]);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);
    const channel = CHANNELS.settings.subscriptionRuntimeStatus;
    const connected = readyStatus("codex");
    const signedOut = { ...connected, connection: "signed-out" } as const;
    const live = deferred<SubscriptionRuntimeStatus>();
    const readModels = () => send.mock.calls.filter(([name]) => name === SETTINGS.updated).map(([, snapshot]) => snapshot.activeChatModel);

    runtime.getStatus.mockResolvedValueOnce(connected);
    await invoke(channel, "codex");
    await vi.waitFor(() => expect(readModels()).toEqual([selection]));
    runtime.getStatus.mockReturnValueOnce(live.promise).mockResolvedValueOnce(connected);
    const refresh = invoke(channel, "codex", { refresh: true });
    await vi.waitFor(() => expect(runtime.getStatus).toHaveBeenCalledTimes(2));
    await expect(invoke(channel, "codex")).resolves.toEqual({ ok: true, status: connected });
    live.resolve(signedOut);
    await expect(refresh).resolves.toEqual({ ok: true, status: signedOut });
    await vi.waitFor(() => expect(readModels()).toEqual([selection, { kind: "none", reason: "no-connected-provider" }]));

    runtime.getStatus.mockResolvedValueOnce(connected);
    await expect(invoke(channel, "codex")).resolves.toEqual({ ok: true, status: connected });
    expect(readModels()).toEqual([selection, { kind: "none", reason: "no-connected-provider" }]);
  });

  it("asks for a model once a subscription is signed in while no model is chosen, and for a provider after sign-out", async () => {
    const { deps, currentLlm } = makeStatefulSelectionDeps({
      provider: "openai", vendors: { openai: { model: "", baseUrl: null } }, activeChatRuntime: { kind: "api" },
    });
    const send = vi.fn();
    deps.getAppWindows.mockReturnValue([{
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send },
    }]);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);
    const readModels = () => send.mock.calls.filter(([name]) => name === SETTINGS.updated).map(([, snapshot]) => snapshot.activeChatModel);
    const signedOut = { ...readyStatus("codex"), connection: "signed-out" } as const;

    runtime.getStatus.mockResolvedValueOnce(signedOut);
    await invoke(CHANNELS.settings.subscriptionRuntimeStatus, "codex");
    runtime.getStatus.mockResolvedValueOnce(readyStatus("codex"));
    await invoke(CHANNELS.settings.subscriptionRuntimeStatus, "codex", { refresh: true });
    await vi.waitFor(() => expect(readModels()).toEqual([{ kind: "none", reason: "no-model-selected" }]));
    expect(currentLlm().activeChatRuntime).toEqual({ kind: "api" });

    runtime.logout.mockResolvedValueOnce(signedOut);
    await invoke(CHANNELS.settings.subscriptionLogout, "codex");
    await vi.waitFor(() => expect(readModels().at(-1)).toEqual({ kind: "none", reason: "no-connected-provider" }));
  });

  it("asks for a model when another subscription is signed in while the active one is signed out", async () => {
    const { deps } = makeStatefulSelectionDeps({
      provider: "openai", vendors: { openai: { model: "", baseUrl: null } },
      activeChatRuntime: { kind: "subscription", provider: "codex", model: "example-model" },
    });
    const send = vi.fn();
    deps.getAppWindows.mockReturnValue([{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }]);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers({ ...deps, isSubscriptionConnected: async () => false } as never);
    await invoke(CHANNELS.settings.subscriptionRuntimeStatus, "kimi-code");
    await vi.waitFor(() => expect(send.mock.calls.filter(([name]) => name === SETTINGS.updated).map(([, snapshot]) => snapshot.activeChatModel))
      .toEqual([{ kind: "none", reason: "no-model-selected" }]));
  });

  it("starts no subscription runtime for a settings read that finds no provider", async () => {
    const { deps } = makeStatefulSelectionDeps({
      provider: "openai", vendors: { openai: { model: "", baseUrl: null } }, activeChatRuntime: { kind: "api" },
    });
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);
    await expect(invoke(CHANNELS.settings.get)).resolves.toMatchObject({ activeChatModel: { reason: "no-connected-provider" } });
    // Longer than the lazy load of the runtime service takes.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(runtime.getStatus).not.toHaveBeenCalled();
  });

  it("serves settings status and catalog reads from the runtime cache unless the user asks to check again", async () => {
    const deps = makeDeps();
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    await invoke("ave:settings:subscription:status", "claude-code");
    expect(runtime.getStatus).toHaveBeenLastCalledWith("claude-code", expect.objectContaining({ allowCached: true }));
    await invoke("ave:settings:subscription:status", "claude-code", { refresh: true });
    expect(runtime.getStatus).toHaveBeenLastCalledWith("claude-code", expect.objectContaining({ allowCached: false }));
    await invoke("ave:settings:subscription:status", "claude-code", { refresh: "yes" });
    expect(runtime.getStatus).toHaveBeenLastCalledWith("claude-code", expect.objectContaining({ allowCached: true }));
    await invoke("ave:settings:subscription:list-models", "codex");
    expect(runtime.listModels).toHaveBeenLastCalledWith("codex", { allowCached: true });
  });

  it("drops cached runtime reads for both providers when the chat selection changes", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "subscription", provider: "codex", model: "gpt-5" },
    });
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(state.deps as never);

    await invoke("ave:settings:subscription:use-for-chat", "kimi-code");
    expect(runtime.invalidateCachedReads).toHaveBeenCalledWith("codex");
    expect(runtime.invalidateCachedReads).toHaveBeenCalledWith("kimi-code");
  });

  it("invalidates the prior active subscription after switching back to API keys", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "subscription", provider: "codex", model: "gpt-5" },
    });
    const send = vi.fn();
    const deps = state.deps;
    deps.getAppWindows = vi.fn(() => [{
      isDestroyed: vi.fn(() => false),
      webContents: { isDestroyed: vi.fn(() => false), send },
    }]);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    await expect(invoke("ave:settings:subscription:use-api-for-chat")).resolves.toEqual({ ok: true });

    const settingsUpdateIndex = send.mock.calls.findIndex(([channel]) => channel === SETTINGS.updated);
    const statusUpdateIndex = send.mock.calls.findIndex(
      ([channel]) => channel === "ave:settings:subscription:status-updated",
    );
    expect(settingsUpdateIndex).toBeGreaterThanOrEqual(0);
    expect(statusUpdateIndex).toBeGreaterThan(settingsUpdateIndex);
    expect(send.mock.calls[statusUpdateIndex]?.[1]).toEqual({
      provider: "codex",
      revision: expect.any(Number),
    });
  });

  it("rewires the reviewer when returning from subscription chat to the API-key runtime", async () => {
    const deps = makeDeps();
    const rewire = vi.fn();
    deps.rewireReviewerAgent = rewire;
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const result = await invoke("ave:settings:subscription:use-api-for-chat");

    expect(result).toEqual({ ok: true });
    expect(deps.settingsService.patch).toHaveBeenCalledWith({
      llm: { activeChatRuntime: { kind: "api" } },
    });
    expect(deps.conversationLoop.refreshProvider).toHaveBeenCalledOnce();
    expect(deps.sideChatConversationLoop.refreshProvider).toHaveBeenCalledOnce();
    expect(rewire).toHaveBeenCalledOnce();
    expect(deps.refreshActiveLlmWildcard).toHaveBeenCalledOnce();
  });

  it("restores API chat, both loops, and reviewer wiring when subscription rewire fails", async () => {
    const previousLlm: TestLlm = {
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "api" },
    };
    const state = makeStatefulSelectionDeps(previousLlm);
    const send = vi.fn();
    const rewire = vi.fn()
      .mockImplementationOnce(() => { throw new Error("reviewer unavailable"); })
      .mockImplementationOnce(() => undefined);
    const deps = { ...state.deps, rewireReviewerAgent: rewire };
    deps.getAppWindows = vi.fn(() => [{
      isDestroyed: vi.fn(() => false),
      webContents: { isDestroyed: vi.fn(() => false), send },
    }]);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const result = await invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5");

    expect(result).toMatchObject({
      ok: false,
      error: "subscription-operation-failed",
      status: { provider: "codex" },
    });
    expect(deps.settingsService.replaceLlm).not.toHaveBeenCalled();
    expect(deps.settingsService.patch).toHaveBeenNthCalledWith(2, {
      llm: { activeChatRuntime: { kind: "api" } },
    });
    expect(state.currentLlm().activeChatRuntime).toEqual({ kind: "api" });
    expect(deps.conversationLoop.refreshProvider).toHaveBeenCalledTimes(2);
    expect(deps.sideChatConversationLoop.refreshProvider).toHaveBeenCalledTimes(2);
    expect(rewire).toHaveBeenCalledTimes(2);
    expect(deps.refreshActiveLlmWildcard).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith(
      SETTINGS.updated,
      expect.objectContaining({
        llm: expect.objectContaining({ activeChatRuntime: { kind: "api" } }),
      }),
    );
    expect(send).toHaveBeenCalledWith(
      "ave:settings:subscription:status-updated",
      { provider: "codex", revision: expect.any(Number) },
    );
  });

  it("restores a subscription selection if API-key reviewer rewiring fails", async () => {
    const previousLlm: TestLlm = {
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "subscription", provider: "codex", model: "gpt-5" },
    };
    const state = makeStatefulSelectionDeps(previousLlm);
    const rewire = vi.fn()
      .mockImplementationOnce(() => { throw new Error("reviewer unavailable"); })
      .mockImplementationOnce(() => undefined);
    const deps = { ...state.deps, rewireReviewerAgent: rewire };
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const result = await invoke("ave:settings:subscription:use-api-for-chat");

    expect(result).toEqual({ ok: false, error: "subscription-operation-failed" });
    expect(deps.settingsService.replaceLlm).not.toHaveBeenCalled();
    expect(deps.settingsService.patch).toHaveBeenNthCalledWith(2, {
      llm: {
        activeChatRuntime: { kind: "subscription", provider: "codex", model: "gpt-5" },
      },
    });
    expect(state.currentLlm().activeChatRuntime).toEqual({
      kind: "subscription",
      provider: "codex",
      model: "gpt-5",
    });
    expect(deps.conversationLoop.refreshProvider).toHaveBeenCalledTimes(2);
    expect(deps.sideChatConversationLoop.refreshProvider).toHaveBeenCalledTimes(2);
    expect(rewire).toHaveBeenCalledTimes(2);
    expect(deps.refreshActiveLlmWildcard).toHaveBeenCalledOnce();
  });

  it("restores only the failed runtime selection while preserving an overlapping LLM update", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "api" },
    });
    const rewire = vi.fn()
      .mockImplementationOnce(() => {
        void state.deps.settingsService.patch({
          llm: { vendors: { openai: { model: "gpt-5.1" } } },
        });
        throw new Error("reviewer unavailable");
      })
      .mockImplementationOnce(() => undefined);
    const deps = { ...state.deps, rewireReviewerAgent: rewire };
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const result = await invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5");

    expect(result).toMatchObject({ ok: false, error: "subscription-operation-failed" });
    expect(deps.settingsService.replaceLlm).not.toHaveBeenCalled();
    expect(deps.settingsService.patch).toHaveBeenNthCalledWith(3, {
      llm: { activeChatRuntime: { kind: "api" } },
    });
    expect(state.currentLlm()).toMatchObject({
      activeChatRuntime: { kind: "api" },
      vendors: { openai: { model: "gpt-5.1", baseUrl: null } },
    });
  });

  it("does not let a failed older selection roll back a newer selection or publish stale status", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "api" },
    });
    const send = vi.fn();
    const rewire = vi.fn()
      .mockImplementationOnce(() => {
        void invoke("ave:settings:subscription:use-api-for-chat");
        throw new Error("reviewer unavailable");
      })
      .mockImplementationOnce(() => undefined);
    const deps = { ...state.deps, rewireReviewerAgent: rewire };
    deps.getAppWindows = vi.fn(() => [{
      isDestroyed: vi.fn(() => false),
      webContents: { isDestroyed: vi.fn(() => false), send },
    }]);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const first = await invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5");

    expect(first).toMatchObject({ ok: false, error: "subscription-operation-failed" });
    await vi.waitFor(() => expect(state.currentLlm().activeChatRuntime).toEqual({ kind: "api" }));
    expect(deps.settingsService.replaceLlm).not.toHaveBeenCalled();
    expect(deps.settingsService.patch).toHaveBeenCalledTimes(2);
    expect(deps.settingsService.patch).toHaveBeenNthCalledWith(1, {
      llm: { activeChatRuntime: { kind: "subscription", provider: "codex", model: "gpt-5" } },
    });
    expect(deps.settingsService.patch).toHaveBeenNthCalledWith(2, {
      llm: { activeChatRuntime: { kind: "api" } },
    });
    await vi.waitFor(() => {
      expect(send.mock.calls.filter(([channel]) => channel === SETTINGS.updated)).toHaveLength(1);
      expect(send.mock.calls.filter(([channel]) => channel === "ave:settings:subscription:status-updated"))
        .toHaveLength(2);
    });
  });

  it("suppresses stale selection effects when a newer selection persists while the older write is pending", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "api" },
    });
    const firstApplied = deferred<void>();
    const releaseFirstPersist = deferred<void>();
    let patchCalls = 0;
    const patch = vi.fn((value: unknown) => {
      const snapshot = state.applyLlmPatch(value);
      patchCalls += 1;
      if (patchCalls === 1) {
        firstApplied.resolve();
        return releaseFirstPersist.promise.then(() => snapshot);
      }
      return Promise.resolve(snapshot);
    });
    const send = vi.fn();
    const rewire = vi.fn();
    const deps = { ...state.deps, rewireReviewerAgent: rewire };
    deps.settingsService.patch = patch;
    deps.getAppWindows = vi.fn(() => [{
      isDestroyed: vi.fn(() => false),
      webContents: { isDestroyed: vi.fn(() => false), send },
    }]);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const older = invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5");
    await firstApplied.promise;
    await expect(invoke("ave:settings:subscription:use-api-for-chat")).resolves.toEqual({ ok: true });
    releaseFirstPersist.resolve();
    await expect(older).resolves.toMatchObject({ ok: true, status: { provider: "codex" } });

    expect(state.currentLlm().activeChatRuntime).toEqual({ kind: "api" });
    expect(rewire).toHaveBeenCalledTimes(2);
    expect(deps.conversationLoop.refreshProvider).toHaveBeenCalledTimes(2);
    expect(deps.sideChatConversationLoop.refreshProvider).toHaveBeenCalledTimes(2);
    expect(deps.refreshActiveLlmWildcard).toHaveBeenCalledTimes(2);
    const settingsSnapshots = send.mock.calls
      .filter(([channel]) => channel === SETTINGS.updated)
      .map(([, snapshot]) => snapshot as { llm: TestLlm });
    expect(settingsSnapshots).toEqual([
      expect.objectContaining({ llm: expect.objectContaining({ activeChatRuntime: { kind: "api" } }) }),
    ]);
    expect(send.mock.calls.filter(([channel]) => channel === "ave:settings:subscription:status-updated"))
      .toHaveLength(2);
  });

  it("does not let a late pre-selection verification override a newer API selection", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "subscription", provider: "codex", model: "gpt-5" },
    });
    const delayedVerify = deferred<SubscriptionRuntimeStatus>();
    runtime.verify.mockImplementationOnce(() => delayedVerify.promise);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(state.deps as never);

    // A newer valid runtime choice must win over an older selection still awaiting verification.
    const olderSubscription = invoke("ave:settings:subscription:use-for-chat", "kimi-code");
    await vi.waitFor(() => expect(runtime.verify).toHaveBeenCalledWith("kimi-code"));
    await expect(invoke("ave:settings:subscription:use-api-for-chat")).resolves.toEqual({ ok: true });

    delayedVerify.resolve(readyStatus("kimi-code"));
    await expect(olderSubscription).resolves.toMatchObject({
      ok: false,
      error: "subscription-operation-failed",
      status: { provider: "kimi-code" },
    });

    expect(state.currentLlm().activeChatRuntime).toEqual({ kind: "api" });
    expect(state.deps.settingsService.patch).toHaveBeenCalledTimes(1);
    expect(state.deps.settingsService.patch).toHaveBeenCalledWith({
      llm: { activeChatRuntime: { kind: "api" } },
    });
  });

  it.each([
    ["names the chat provider", { provider: "openai", vendors: { openai: { model: "gpt-5" } } }, false],
    ["names the chat provider's model", { vendors: { openai: { model: "gpt-5-mini" } } }, false],
    ["selects an installed gateway", { marketplaceProviderPresetId: "example-gateway" }, false],
    ["only stars a model", { pinnedModels: ["gpt-5"] }, true],
    ["only turns reasoning on", { vendors: { openai: { enableThinking: true } } }, true],
    ["names a model of a provider that does not serve the chat", { vendors: { claude: { model: "example-model" } } }, true],
  ])("a settings update made during a subscription selection: %s", async (_what, llm, subscriptionWins) => {
    const state = makeStatefulSelectionDeps({
      provider: "openai", vendors: { openai: { model: "gpt-5", baseUrl: null } }, activeChatRuntime: { kind: "api" },
    });
    const delayedVerify = deferred<SubscriptionRuntimeStatus>();
    runtime.verify.mockImplementationOnce(() => delayedVerify.promise);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(state.deps as never);

    const selection = invoke(CHANNELS.settings.subscriptionUseForChat, "kimi-code");
    await vi.waitFor(() => expect(runtime.verify).toHaveBeenCalledWith("kimi-code"));
    await invoke(CHANNELS.settings.update, { llm });
    delayedVerify.resolve(readyStatus("kimi-code"));

    await expect(selection).resolves.toMatchObject(subscriptionWins ? { ok: true } : { ok: false, superseded: true });
    expect(state.currentLlm().activeChatRuntime).toEqual(subscriptionWins ? { kind: "subscription", provider: "kimi-code" } : { kind: "api" });
  });

  it("marks a selection that failed after a newer choice as overtaken, and one that just failed as failed", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai", vendors: { openai: { model: "gpt-5", baseUrl: null } }, activeChatRuntime: { kind: "api" },
    });
    const release = deferred<void>();
    runtime.verify.mockImplementation(async () => {
      await release.promise;
      throw new runtimeServiceMock.RuntimeError("subscription-operation-failed");
    });
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(state.deps as never);
    const overtaken = invoke(CHANNELS.settings.subscriptionUseForChat, "kimi-code");
    await vi.waitFor(() => expect(runtime.verify).toHaveBeenCalledTimes(1));
    const latest = invoke(CHANNELS.settings.subscriptionUseForChat, "kimi-code");
    release.resolve();
    await expect(overtaken).resolves.toMatchObject({ ok: false, superseded: true });
    await expect(latest).resolves.not.toHaveProperty("superseded");
  });

  it("does not apply a stale locale, settings snapshot, or status after delayed selection broadcast", async () => {
    const state = makeStatefulSelectionDeps({
      provider: "openai",
      vendors: { openai: { model: "gpt-5", baseUrl: null } },
      activeChatRuntime: { kind: "api" },
    });
    const firstLocaleRequested = deferred<void>();
    const releaseFirstLocale = deferred<boolean>();
    let localeRequests = 0;
    localeMock.tryLoadLocaleMessages.mockImplementation(() => {
      localeRequests += 1;
      if (localeRequests === 1) {
        firstLocaleRequested.resolve();
        return releaseFirstLocale.promise;
      }
      return Promise.resolve(true);
    });
    const send = vi.fn();
    const rewire = vi.fn();
    const deps = { ...state.deps, rewireReviewerAgent: rewire };
    deps.getAppWindows = vi.fn(() => [{
      isDestroyed: vi.fn(() => false),
      webContents: { isDestroyed: vi.fn(() => false), send },
    }]);
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const older = invoke("ave:settings:subscription:use-for-chat", "codex", "gpt-5");
    await firstLocaleRequested.promise;
    await expect(invoke("ave:settings:subscription:use-api-for-chat")).resolves.toEqual({ ok: true });
    releaseFirstLocale.resolve(true);
    await expect(older).resolves.toMatchObject({ ok: true, status: { provider: "codex" } });

    expect(localeMock.setLocale).toHaveBeenCalledTimes(1);
    expect(localeMock.setLocale).toHaveBeenCalledWith("en");
    const settingsSnapshots = send.mock.calls
      .filter(([channel]) => channel === SETTINGS.updated)
      .map(([, snapshot]) => snapshot as { llm: TestLlm });
    expect(settingsSnapshots).toEqual([
      expect.objectContaining({ llm: expect.objectContaining({ activeChatRuntime: { kind: "api" } }) }),
    ]);
    expect(send.mock.calls.filter(([channel]) => channel === "ave:settings:subscription:status-updated"))
      .toHaveLength(2);
    expect(rewire).toHaveBeenCalledTimes(2);
  });

  it("selects Grok Build through the shared verified ACP path", async () => {
    const deps = makeDeps();
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const result = await invoke("ave:settings:subscription:use-for-chat", "grok-build");

    expect(result).toMatchObject({ ok: true, status: { provider: "grok-build", capabilities: READY_CAPABILITIES } });
    expect(runtime.verify).toHaveBeenCalledWith("grok-build");
    expect(deps.settingsService.patch).toHaveBeenCalledWith({
      llm: { activeChatRuntime: { kind: "subscription", provider: "grok-build" } },
    });
    expect(deps.conversationLoop.refreshProvider).toHaveBeenCalledOnce();
    expect(deps.sideChatConversationLoop.refreshProvider).toHaveBeenCalledOnce();
  });
  it("rejects an unlisted Codex model and a model supplied to an ACP runtime before persisting", async () => {
    const deps = makeDeps();
    runtime.listModels.mockResolvedValue({
      status: readyStatus("codex"),
      models: [{ id: "gpt-5", displayName: "GPT-5", isDefault: true }],
    });
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    expect(await invoke("ave:settings:subscription:use-for-chat", "codex", "not-listed")).toMatchObject({
      ok: false,
      error: "subscription-model-not-supported",
    });
    expect(await invoke("ave:settings:subscription:use-for-chat", "grok-build", "not-allowed")).toMatchObject({
      ok: false,
      error: "subscription-chat-unavailable",
    });
    expect(deps.settingsService.patch).not.toHaveBeenCalled();
    expect(runtime.verify).toHaveBeenCalledTimes(1);
  });

  it("selects ChatGPT plan usage only with a listed model, since it has no default", async () => {
    const deps = makeDeps();
    runtime.listModels.mockResolvedValue({
      status: readyStatus("chatgpt-plan"),
      models: [{ id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", isDefault: false }],
    });
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    expect(await invoke("ave:settings:subscription:use-for-chat", "chatgpt-plan")).toMatchObject({
      ok: false,
      error: "subscription-chat-unavailable",
    });
    expect(runtime.verify).not.toHaveBeenCalled();
    expect(deps.settingsService.patch).not.toHaveBeenCalled();
    expect(await invoke("ave:settings:subscription:use-for-chat", "chatgpt-plan", "gpt-6.1-sol")).toMatchObject({ ok: true });
    expect(deps.settingsService.patch).toHaveBeenCalledWith({
      llm: { activeChatRuntime: { kind: "subscription", provider: "chatgpt-plan", model: "gpt-6.1-sol" } },
    });
  });

  it.each(["codex", "claude-code"] as const)(
    "never opens a file picker for %s: Ave finds that CLI itself",
    async (provider) => {
      const deps = makeDeps();
      const { dialog } = await import("electron");
      const { registerSettingsHandlers } = await import("../settings.js");
      registerSettingsHandlers(deps as never);

      await expect(invoke("ave:settings:subscription:choose-runtime", provider))
        .resolves.toEqual({ ok: false, error: "subscription-provider-not-supported" });
      await expect(invoke("ave:settings:subscription:forget-runtime", provider))
        .resolves.toEqual({ ok: false, error: "subscription-provider-not-supported" });
      expect(dialog.showOpenDialog).not.toHaveBeenCalled();
      expect(runtime.chooseExecutable).not.toHaveBeenCalled();
      expect(runtime.forgetExecutable).not.toHaveBeenCalled();
    },
  );

  it("still lets the user point an ACP runtime at its executable (control)", async () => {
    const deps = makeDeps();
    const { dialog } = await import("electron");
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: ["/opt/tools/kimi"] });
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    await expect(invoke("ave:settings:subscription:choose-runtime", "kimi-code"))
      .resolves.toMatchObject({ ok: true, status: { provider: "kimi-code" } });
    expect(dialog.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({ title: "Select Kimi Code executable", properties: expect.arrayContaining(["noResolveAliases"]) }));
    expect(runtime.chooseExecutable).toHaveBeenCalledWith("kimi-code", "/opt/tools/kimi");
    await expect(invoke("ave:settings:subscription:forget-runtime", "kimi-code"))
      .resolves.toMatchObject({ ok: true, status: { provider: "kimi-code" } });
    expect(runtime.forgetExecutable).toHaveBeenCalledWith("kimi-code");
  });

  it("rejects invalid generic subscription inputs before the runtime service", async () => {
    const deps = makeDeps();
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    await expect(invoke("ave:settings:subscription:status", "not-a-provider")).resolves.toEqual({
      ok: false,
      error: "subscription-provider-not-supported",
    });
    await expect(invoke("ave:settings:subscription:start-login", "kimi-code", "browser")).resolves.toEqual({
      ok: false,
      error: "subscription-provider-not-supported",
    });

    expect(runtimeServiceMock.get).not.toHaveBeenCalled();
    expect(runtime.startLogin).not.toHaveBeenCalled();
  });

  it("validates a runtime-supplied verification URL before opening it", async () => {
    const deps = makeDeps();
    runtime.openPendingVerificationUrl.mockImplementation(
      async (_provider: SubscriptionRuntimeId, openAuthorizationUrl: (url: string) => Promise<void>) => {
        await openAuthorizationUrl("javascript:alert('unsafe')");
        return readyStatus("kimi-code");
      },
    );
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);

    const result = await invoke("ave:settings:subscription:open-login-browser", "kimi-code");

    expect(result).toEqual({
      ok: false,
      error: "subscription-verification-url-unavailable",
    });
    expect(shellOpenExternal).not.toHaveBeenCalled();
  });

  it("rejects a non-host frame before it reaches the common runtime service", async () => {
    const deps = makeDeps();
    const { registerSettingsHandlers } = await import("../settings.js");
    registerSettingsHandlers(deps as never);
    const handler = handlers.get("ave:settings:subscription:verify")!;

    const result = await handler(
      { senderFrame: { url: "https://untrusted.example/settings" } } as never,
      "codex",
    );

    expect(result).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(runtimeServiceMock.get).not.toHaveBeenCalled();
    expect(runtime.verify).not.toHaveBeenCalled();
  });
});
