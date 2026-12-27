import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { setupCommittedAveHome } from "../../../__tests__/support/committed-ave-home.js";
import { createBootHostFixture } from "../../../__tests__/support/host-runtime.js";
import { unusedNetworkFetch } from "../../../__tests__/support/network-fetch-stubs.js";
import { repairTestEncryption } from "../../../__tests__/support/package-repair-encryption.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import { SettingsService } from "../../../data/settings-store.js";
import { makeConversationLoopDeps } from "../../../engine/__tests__/conversation-loop-test-helpers.js";
import { ConversationLoop } from "../../../engine/conversation-loop.js";
import type { ProviderConfig } from "../../../engine/llm/types.js";
import { mutateMarketplaceProviderPresets } from "../../../ipc/domains/settings.js";
import type { IpcDeps } from "../../../ipc/types.js";
import { MemoryCaptureService } from "../../../memory/memory-capture-service.js";
import { MemoryReviewerService } from "../../../memory/memory-reviewer-service.js";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import { makeRiskClassifierContext } from "../../../permissions/__tests__/test-helpers.js";
import { marketplaceProviderPresetSecretKey } from "../../../shared/marketplace-package-assets.js";
import { ToolRegistry } from "../../../tools/registry.js";
import type { BootContext } from "../../context.js";
import { createCallLlm } from "../../conversation.js";
import { wireReviewerAndPermissions } from "../reviewer-permission-wiring.js";

const sent = vi.hoisted((): Array<{ baseUrl: string | undefined; apiKey: string }> => []);

// The address check resolves names; a test must not ask the real resolver.
vi.mock("node:dns", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:dns")>(),
  promises: { lookup: async () => [{ address: "93.184.216.34", family: 4 }] },
}));
vi.mock("../../../engine/llm/provider-factory.js", async (original) => ({
  ...await original<typeof import("../../../engine/llm/provider-factory.js")>(),
  createProvider: ({ vendor, baseUrl, apiKey }: ProviderConfig) => ({
    vendor,
    async *streamTurn() {
      sent.push({ baseUrl, apiKey });
      yield { type: "text_delta", text: "Done." };
      yield { type: "message_complete", stopReason: "end_turn" };
    },
  }),
}));

setupCommittedAveHome("removed-provider-clients-home-");

const PRESET = {
  providerId: "fixture-router", label: "Fixture Router", baseUrl: "https://router.example.test/v1",
  defaultModel: "fixture", modelOptions: ["fixture"], requiresApiKey: false,
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "removed-provider-clients-"));
  sent.length = 0;
});

afterEach(async () => {
  await cleanupTmpDir(dir);
});

async function selectedProvider() {
  const settingsService = new SettingsService({ userDataPath: dir, encryption: repairTestEncryption });
  await settingsService.installMarketplaceProviderPreset(PRESET);
  await settingsService.setSecret(marketplaceProviderPresetSecretKey(PRESET.providerId), "fixture-key");
  await settingsService.patch({
    llm: {
      provider: "openai-compatible",
      marketplaceProviderPresetId: PRESET.providerId,
      vendors: { "openai-compatible": { presetModels: { [PRESET.providerId]: "fixture" } } },
    },
  });
  const deps = { settingsService, getAppWindows: () => [] };
  return {
    settingsService,
    remove: (more: object) => mutateMarketplaceProviderPresets({ ...deps, ...more } as unknown as IpcDeps,
      () => settingsService.uninstallMarketplaceProviderPreset(PRESET.providerId)),
    install: (more: object) => mutateMarketplaceProviderPresets({ ...deps, ...more } as unknown as IpcDeps,
      () => settingsService.installMarketplaceProviderPreset(PRESET)),
  };
}

/** Start the reviewer that follows the chat model, as a start of the app does. */
async function startReviewer(settingsService: SettingsService) {
  const permissionManager = new PermissionManager(join(dir, "permissions.json"));
  const setReviewer = vi.spyOn(permissionManager, "setReviewer");
  const context = {
    host: createBootHostFixture(), toolRegistry: { setDenyRules: vi.fn() }, permissionManager,
    approvalGate: { setOwnerAwayAutoSkipMinutes: vi.fn() },
    settingsService, providerFetch: () => unusedNetworkFetch, singleHopNetworkFetch: unusedNetworkFetch,
    getMainWindow: () => null, subscriptionProviderFactory: () => null,
  } as unknown as BootContext;
  await wireReviewerAndPermissions(context);
  const review = async () => {
    sent.length = 0;
    const classifier = setReviewer.mock.lastCall?.[0].classifier;
    assert(classifier);
    // The stand-in's answer is no verdict; only what was sent counts here.
    await Promise.resolve().then(() => classifier.classify(makeRiskClassifierContext({
      toolName: "bash", source: "builtin", category: "shell", pathFields: [], finalInput: { command: "make deploy" },
    }))).catch(() => undefined);
    return sent[0];
  };
  const deps = {
    conversationLoop: { refreshProvider: vi.fn() },
    rewireReviewerAgent: () => context.rewireReviewerAgent(),
  };
  return { review, deps };
}

it("a permission reviewer that follows the chat stops sending to a removed provider", async () => {
  const { settingsService, remove } = await selectedProvider();
  const { review, deps } = await startReviewer(settingsService);
  expect(await review()).toEqual({ baseUrl: PRESET.baseUrl, apiKey: "fixture-key" });

  await remove(deps);
  expect(await review()).toBeUndefined();
});

it("a permission reviewer started without the chosen provider uses it after a reinstall", async () => {
  const { settingsService, remove, install } = await selectedProvider();
  await remove({});
  const { review, deps } = await startReviewer(settingsService);
  expect(await review()).toBeUndefined();

  await install(deps);
  expect(await review()).toMatchObject({ baseUrl: PRESET.baseUrl });
});

it("new turns and newly started runs do not use a removed provider, and an open chat group resumes after a reinstall", async () => {
  const { settingsService, remove, install } = await selectedProvider();
  const openLoop = async () => {
    const loop = new ConversationLoop(makeConversationLoopDeps({ settingsService, toolRegistry: new ToolRegistry() }));
    await loop.refreshProvider();
    return loop;
  };
  const [conversationLoop, group] = [await openLoop(), await openLoop()];
  const deps = { conversationLoop, listChatGroupLoops: () => [conversationLoop, group] };
  const ask = async (loop: ConversationLoop) => {
    sent.length = 0;
    await loop.runTurn("Hello.", undefined, undefined, userKeyboardTurn()).catch(() => undefined);
    return sent[0];
  };
  expect(await ask(group)).toEqual({ baseUrl: PRESET.baseUrl, apiKey: "fixture-key" });

  await remove(deps);
  expect(await ask(conversationLoop)).toBeUndefined();
  expect(await ask(group)).toBeUndefined();
  // A routine run and a sub-agent each start on a loop of their own.
  expect(await ask(await openLoop())).toBeUndefined();

  await install(deps);
  expect(await ask(group)).toMatchObject({ baseUrl: PRESET.baseUrl });
});

it("a finished turn's automatic memory note goes to no other provider after a removal, queued before it or made after a restart", async () => {
  const { settingsService, remove } = await selectedProvider();
  // Another provider is connected and could answer.
  await settingsService.setSecret("llm.apiKey.openai", "other-key");
  await settingsService.patch({ llm: { vendors: { openai: { model: "gpt-4o-mini" } } } });
  const start = async (settings: SettingsService) => {
    const loop = new ConversationLoop(makeConversationLoopDeps({ settingsService: settings, toolRegistry: new ToolRegistry() }));
    await loop.refreshProvider();
    const reviewer = new MemoryReviewerService({ resolveActiveChatOneShot: () => createCallLlm(loop) });
    const saveMemory = vi.fn();
    const capture = new MemoryCaptureService({
      memoryManager: { saveMemory }, notices: { saved: vi.fn(), skipped: vi.fn() }, memoryReviewer: reviewer, sessionStore: "main",
    });
    const finishTurn = (input: string) => capture.enqueueAutomatic({
      sessionId: "conversation", input, inputOrigin: "user-keyboard", stopReason: "end_turn",
    });
    return { loop, reviewer, capture, finishTurn, saveMemory };
  };
  const { loop, capture, finishTurn, saveMemory } = await start(settingsService);
  finishTurn("I prefer short answers.");
  await capture.runOnIdle();
  expect(sent).toEqual([{ baseUrl: PRESET.baseUrl, apiKey: "fixture-key" }]);

  sent.length = 0;
  finishTurn("I work in the mornings.");
  await remove({ conversationLoop: loop });
  await capture.runOnIdle();
  expect(sent).toEqual([]);
  expect(saveMemory).not.toHaveBeenCalled();

  const restarted = await start(new SettingsService({ userDataPath: dir, encryption: repairTestEncryption }));
  restarted.finishTurn("I like green tea.");
  await restarted.capture.runOnIdle();
  // Skill lessons are the memory work that waits on disk, so a start can review what an earlier run left.
  await expect(restarted.reviewer.review("skill-improvement", "{}")).rejects.toThrow();
  expect(sent).toEqual([]);
});
