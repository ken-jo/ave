import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { createBootHostFixture } from "../../../__tests__/support/host-runtime.js";
import { unusedNetworkFetch } from "../../../__tests__/support/network-fetch-stubs.js";
import { readSecretsThrough } from "../../../__tests__/support/settings-secrets.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import { DEFAULT_SETTINGS } from "../../../data/settings-defaults.js";
import { makeConversationLoopDeps } from "../../../engine/__tests__/conversation-loop-test-helpers.js";
import { ConversationLoop } from "../../../engine/conversation-loop.js";
import type { ProviderConfig, StreamTurnParams } from "../../../engine/llm/types.js";
import { configureHostResources } from "../../../main/host-resources.js";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import { getLlmVendorSettings, llmVendorModelOptions } from "../../../shared/llm-vendor-defaults.js";
import { systemSubagentRouteIdentity } from "../../../shared/system-subagent-model.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { wireReviewerAndPermissions } from "../reviewer-permission-wiring.js";

const wired = vi.hoisted(() => ({
  sent: [] as Array<{ vendor: string; model: string }>,
  reviewer: vi.fn((_deps: unknown) => ({ recentlyDenied: { setReplayResolver: () => undefined } })),
  settingsPath: "",
}));

vi.mock("../../../engine/llm/provider-factory.js", async (original) => ({
  ...await original<typeof import("../../../engine/llm/provider-factory.js")>(),
  createProvider: ({ vendor }: ProviderConfig) => ({
    vendor,
    async *streamTurn({ model }: StreamTurnParams) {
      wired.sent.push({ vendor, model });
      yield { type: "text_delta", text: "Done." };
      yield { type: "message_complete", stopReason: "end_turn" };
    },
  }),
}));
vi.mock("../reviewer-wiring.js", () => ({ wireReviewerAgent: wired.reviewer }));
vi.mock("../judge-wiring.js", () => ({ wireJudgeAgent: () => undefined }));
vi.mock("../../../permissions/permission-settings-store.js", async (original) => {
  const actual = await original<typeof import("../../../permissions/permission-settings-store.js")>();
  return {
    ...actual,
    readJudgeSettings: (_path: string | undefined, catalog: Parameters<typeof actual.readJudgeSettings>[1]) =>
      actual.readJudgeSettings(wired.settingsPath, catalog),
  };
});

interface ReviewerDeps {
  readActiveLlm(): { provider: string; model: string };
  streamProviderFor(vendor: string): { vendor: string } | null;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "reviewer-conversation-route-"));
  vi.stubEnv("AVE_HOME", dir);
  wired.settingsPath = join(dir, "judge.json");
  wired.sent.length = 0;
  wired.reviewer.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupTmpDir(dir);
});

it.each(["the chat model in Settings", "its own configured model"] as const)(
  "keeps the permission reviewer on %s when the conversation's route changes", async (reviewerModel) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const llm = structuredClone(DEFAULT_SETTINGS.llm);
    llm.provider = "openai";
    llm.vendors.openai = { ...getLlmVendorSettings(llm.vendors, "openai"), model: "chat-in-settings" };
    const ownModel = llmVendorModelOptions("gemini")[0];
    const ownRoute = systemSubagentRouteIdentity(llm, "gemini");
    const conversationDestination = systemSubagentRouteIdentity(llm, "claude");
    assert(ownModel && ownRoute && conversationDestination);
    const own = reviewerModel === "its own configured model";
    writeFileSync(wired.settingsPath, JSON.stringify({
      permissions: { judge: { model: own ? { vendor: "gemini", model: ownModel, route: ownRoute } : null } },
    }));
    const getSecret = (key: string): string | null => `${key}-value`;
    const settingsService = {
      get: (key: string) => key === "llm" ? llm : key === "marketplace" ? { installedProviderPresets: [] }
        : key === "features" ? { suggestedRepliesEnabled: false } : {},
      getSecret,
      getSecrets: (keys: readonly string[]) => readSecretsThrough({ getSecret }, keys),
      onChanged: vi.fn(),
    };
    const context = {
      host: createBootHostFixture(), toolRegistry: { setDenyRules: vi.fn() },
      permissionManager: new PermissionManager(join(dir, "permissions.json")),
      approvalGate: { setOwnerAwayAutoSkipMinutes: vi.fn() },
      settingsService, providerFetch: () => unusedNetworkFetch, singleHopNetworkFetch: unusedNetworkFetch,
      getMainWindow: () => null, subscriptionProviderFactory: () => null,
    };
    await wireReviewerAndPermissions(context as never);
    const reviewer = () => wired.reviewer.mock.lastCall?.[0] as ReviewerDeps;
    const expected = own ? { provider: "gemini", model: ownModel } : { provider: "openai", model: "chat-in-settings" };
    expect(reviewer().readActiveLlm()).toMatchObject(expected);
    const wirings = wired.reviewer.mock.calls.length;
    const saved = structuredClone(llm);

    const loop = new ConversationLoop(makeConversationLoopDeps({
      settingsService: settingsService as unknown as ConstructorParameters<typeof ConversationLoop>[0]["settingsService"],
      toolRegistry: new ToolRegistry(), permissionManager: context.permissionManager,
    }));
    await loop.setConversationRoute({ kind: "api", vendor: "claude", model: "conversation-model", route: conversationDestination });
    await loop.runTurn("Hello.", undefined, undefined, userKeyboardTurn());
    expect(wired.sent).toEqual([{ vendor: "claude", model: "conversation-model" }]);

    expect(reviewer().readActiveLlm()).toMatchObject(expected);
    expect(reviewer().streamProviderFor(expected.provider)?.vendor).toBe(expected.provider);
    expect(wired.reviewer).toHaveBeenCalledTimes(wirings);
    // Any later rewire starts from the same Settings.
    expect(llm).toEqual(saved);
    await (context as unknown as { rewireReviewerAgent(): Promise<void> }).rewireReviewerAgent();
    expect(reviewer().readActiveLlm()).toMatchObject(expected);
  },
);
