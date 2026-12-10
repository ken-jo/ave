// `settings set` through the real Settings pipeline (`settings.update`'s own handler, called from main) and the real
// settings store: an allowlisted leaf lands, and nothing else in the stored settings moves.
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";

// A protected home with a committed configuration boundary, provisioned the way the host does it at boot: on Windows the
// configuration reads refuse a home whose protection is unverified, such as a bare temp folder.
setupCommittedAveHome("app-command-pipeline-");

import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsService } from "../../data/settings-store.js";
import { unavailableSecretEncryption } from "../../__tests__/support/host-runtime.js";
import { configureHostResources } from "../../main/host-resources.js";
import { applySettingsPatchFromMain, broadcastSettingsFromMain, registerSettingsHandlers } from "../../ipc/domains/settings.js";
import { judgeModelCatalogFrom } from "../../permissions/judge/judge-model-catalog.js";
import { selectedReviewerRouteState } from "../../permissions/judge/reviewer-route-identity.js";
import { readJudgeStoredModels, setJudgeSettingsPersist } from "../../permissions/permission-settings-store.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { getLlmVendorSettings } from "../../shared/llm-vendor-defaults.js";
import type { ConversationCommandPort } from "../../main/conversation-command-port.js";
import { createLocalApi } from "../local-api.js";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn() }, app: { isPackaged: false } }));

const conversationCommandPort: ConversationCommandPort = { execute: async () => ({ ok: false, error: "not-exercised" }) };

let settings: SettingsService;
let rewireReviewerAgent: ReturnType<typeof vi.fn>;

function api() {
  return createLocalApi({
    ipc: { settingsService: settings, conversationLoop: { getSessionId: () => "s" } } as never,
    conversationCommandPort,
    settings: { applyPatch: applySettingsPatchFromMain, broadcast: broadcastSettingsFromMain },
  });
}

beforeEach(() => {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  settings = new SettingsService({ userDataPath: process.env.AVE_HOME as string, encryption: unavailableSecretEncryption });
  rewireReviewerAgent = vi.fn(async () => undefined);
  registerSettingsHandlers({
    settingsService: settings,
    conversationLoop: { refreshProvider: vi.fn() },
    getAppWindows: () => [],
    rewireReviewerAgent,
  } as never);
});

/** The stored settings with one leaf taken out, to compare everything else. */
function without(snapshot: Record<string, unknown>, section: string, field: string): Record<string, unknown> {
  const copy = structuredClone(snapshot);
  delete (copy[section] as Record<string, unknown>)[field];
  return copy;
}

describe("settings set through the real Settings pipeline", () => {
  it("stores the allowlisted leaf and leaves every other setting as it was", async () => {
    const before = structuredClone(settings.getAll()) as unknown as Record<string, unknown>;
    expect((before.appearance as Record<string, unknown>).mode).not.toBe("dark");

    expect(await api().run({ command: "settings.set", args: { key: "appearance.mode", value: "dark" }, origin: "cli" }))
      .toEqual({ ok: true, data: { key: "appearance.mode", value: "dark" } });

    const after = structuredClone(settings.getAll()) as unknown as Record<string, unknown>;
    expect((after.appearance as Record<string, unknown>).mode).toBe("dark");
    expect(without(after, "appearance", "mode")).toEqual(without(before, "appearance", "mode"));
    // Persisted, not just held in memory.
    const reloaded = new SettingsService({ userDataPath: process.env.AVE_HOME as string, encryption: unavailableSecretEncryption });
    expect(reloaded.get("appearance").mode).toBe("dark");
  });

  it("changes only the chat model while a reviewer model is selected, and the reviewer's route stays the same", async () => {
    const catalog = (vendor: "claude" | "openai") => judgeModelCatalogFrom({ ...settings.get("llm"), installedProviderPresets: [] }).optionsFor(vendor);
    const reviewer = catalog("openai")[0] as string;
    // The Permissions page's own writer, through the configuration boundary.
    await setJudgeSettingsPersist({ model: `openai/${reviewer}` });
    settings = new SettingsService({ userDataPath: process.env.AVE_HOME as string, encryption: unavailableSecretEncryption });
    registerSettingsHandlers({ settingsService: settings, conversationLoop: { refreshProvider: vi.fn() }, getAppWindows: () => [], rewireReviewerAgent } as never);
    await settings.patch({ llm: { provider: "claude" } });
    const current = getLlmVendorSettings(settings.get("llm").vendors, "claude").model;
    const target = catalog("claude").find((model) => model !== current) as string;
    const reviewerState = () => canonicalStringify(selectedReviewerRouteState(settings.get("llm"), [], readJudgeStoredModels()));
    const before = { all: structuredClone(settings.getAll()), reviewer: reviewerState() };

    expect(await api().run({ command: "settings.set", args: { key: "llm.model", value: target }, origin: "cli" }))
      .toEqual({ ok: true, data: { key: "llm.model", value: target } });

    expect(getLlmVendorSettings(settings.get("llm").vendors, "claude").model).toBe(target);
    expect(reviewerState()).toBe(before.reviewer);
    expect(readJudgeStoredModels().reviewer).toEqual({ vendor: "openai", model: reviewer });
    const unchanged = (snapshot: unknown) => {
      const copy = structuredClone(snapshot) as { llm: { vendors: Record<string, { model?: string }> } };
      delete copy.llm.vendors.claude?.model;
      return copy;
    };
    expect(unchanged(settings.getAll())).toEqual(unchanged(before.all));
  });
});
