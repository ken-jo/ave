import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { assert, describe, expect, it, vi } from "vitest";
import { installMockAveApi, makeMockAveNamespace, mockJudgeGet, type MockAveApi } from "../../../../../test/renderer/mock-ave-api.js";
import { DEFAULT_SETTINGS } from "../../../../data/settings-defaults.js";
import { t } from "../../../../i18n/runtime.js";
import { marketplaceProviderPresetSecretKey } from "../../../../shared/marketplace-package-assets.js";
import type { SystemSubagentModelRef } from "../../../../shared/system-subagent-model.js";
import { SettingsEditorProvider } from "../../context/SettingsEditorContext.js";
import { BackgroundModelSections } from "../BackgroundModelSection.js";

const SUMMARY_MODEL = {
  vendor: "claude", model: "summary-model",
  route: { vendor: "claude", baseUrl: "https://summary.example.test/v1", credentialScope: "llm.apiKey.claude" },
} satisfies SystemSubagentModelRef;

const PRESET_SUMMARY_MODEL = {
  vendor: "openai-compatible", model: "summary-model",
  route: {
    vendor: "openai-compatible", baseUrl: "https://preset.example.test/v1", credentialScope: marketplaceProviderPresetSecretKey("preset-summary"),
    marketplaceProviderPresetId: "preset-summary",
  },
} satisfies SystemSubagentModelRef;

/** The settings document, which publishes every write as the app does. */
function profileApi(llm: Record<string, unknown>) {
  const api = installMockAveApi();
  window.ave = makeMockAveNamespace().ns as unknown as Window["ave"];
  let settings = { ...DEFAULT_SETTINGS, activeChatModel: { kind: "none" }, llm: { ...DEFAULT_SETTINGS.llm, ...llm } };
  const listeners = new Set<(next: unknown) => void>();
  api.getSettings = vi.fn(async () => settings);
  api.getSettingsDefaults = vi.fn(async () => DEFAULT_SETTINGS);
  api.updateSettings = vi.fn(async (patch: { llm: Record<string, unknown> }) => {
    settings = { ...settings, llm: { ...settings.llm, ...patch.llm } };
    for (const listener of listeners) listener(settings);
    return settings;
  });
  api.onSettingsUpdated = vi.fn((listener: (next: unknown) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  return { api };
}

async function renderTab(api: MockAveApi) {
  render(
    <SettingsEditorProvider api={api as never} modifiedOnly={false}>
      <BackgroundModelSections api={api as never} onSaved={vi.fn()} onOpenProviders={vi.fn()} />
    </SettingsEditorProvider>,
  );
  await act(async () => undefined);
}

const openMenu = (trigger: HTMLElement) => fireEvent.click(trigger);

/** The option of the tab that has it. */
function onEachTab<T>(find: () => T | undefined): T | undefined {
  for (const tab of screen.getAllByRole("tab")) {
    fireEvent.click(tab);
    const found = find();
    if (found) return found;
  }
  return undefined;
}

describe("the models of background jobs", () => {
  async function pickCompactionModel(label: string) {
    const trigger = screen.getByTestId("compaction-model");
    await waitFor(() => expect(trigger).toBeEnabled());
    openMenu(trigger);
    await screen.findByTestId("model-picker-list");
    const option = onEachTab(() => screen.queryByRole("option", { name: new RegExp(label) }) ?? undefined);
    assert.exists(option);
    fireEvent.click(option);
  }

  function offerCompactionModels(models: SystemSubagentModelRef[] = [SUMMARY_MODEL]) {
    const readSnapshot = mockJudgeGet();
    window.ave.permission.judgeGet = vi.fn(async () => {
      const snapshot = await readSnapshot();
      return {
        ...snapshot,
        settings: { ...snapshot.settings, model: null },
        modelOptions: models,
      };
    });
  }

  it("refreshes compaction model choices after an independent evaluator change", async () => {
    const { api } = profileApi({});
    const listeners = new Set<() => void>();
    Object.assign(window.ave.permission, { onConfigChanged: vi.fn((listener: () => void) => {
      listeners.add(listener); return () => { listeners.delete(listener); };
    }) });
    offerCompactionModels();
    await renderTab(api);
    await waitFor(() => expect(screen.getByTestId("compaction-model")).toBeEnabled());
    offerCompactionModels([]);
    act(() => { for (const listener of listeners) listener(); });
    await waitFor(() => expect(window.ave.permission.judgeGet).toHaveBeenCalled());
    openMenu(screen.getByTestId("compaction-model"));
    await screen.findByRole("listbox");
    expect(screen.queryByRole("option", { name: /summary-model/ })).toBeNull();
  });

  it("saves a pick at once", async () => {
    const { api } = profileApi({});
    offerCompactionModels();
    await renderTab(api);
    await waitFor(() => expect(screen.getByTestId("compaction-model")).toBeEnabled());
    await pickCompactionModel("summary-model");
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ llm: { compactionModelSelection: SUMMARY_MODEL } }));
    expect(screen.queryByTestId("compaction-model-save")).toBeNull();
  });

  it("rolls back a failed immediate compaction selection and follows authoritative broadcasts", async () => {
    const { api } = profileApi({});
    offerCompactionModels();
    await renderTab(api);
    api.updateSettings.mockRejectedValueOnce(new Error("unavailable"));
    await pickCompactionModel("summary-model");
    await waitFor(() => expect(screen.getByText("압축 모델을 저장하지 못했습니다. 입력한 내용은 유지됩니다. 다시 시도하세요.")).toHaveAttribute("role", "alert"));
    expect(screen.getByTestId("compaction-model")).toHaveTextContent(t("compactionSettings.currentModel"));
    await act(async () => { await api.updateSettings({ llm: { pinnedModels: [] } }); });
    expect(screen.getByTestId("compaction-model")).toHaveTextContent(t("compactionSettings.currentModel"));
  });

  it("saves a separate provider model and clears it to follow the current model", async () => {
    const { api } = profileApi({});
    offerCompactionModels();
    await renderTab(api);
    expect(screen.getByTestId("compaction-model")).toHaveTextContent(t("compactionSettings.currentModel"));
    await pickCompactionModel("summary-model");
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ llm: { compactionModelSelection: SUMMARY_MODEL } }));
    await pickCompactionModel(t("compactionSettings.currentModel"));
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ llm: { compactionModelSelection: null } }));
  });

  it("keeps a disconnected compaction model visible with an unavailable warning", async () => {
    const { api } = profileApi({ compactionModelSelection: { vendor: "claude", model: "missing-summary" } });
    await renderTab(api);
    await waitFor(() => expect(screen.getByTestId("compaction-model")).toHaveTextContent("missing-summary"));
    expect(await screen.findByTestId("compaction-model-unavailable")).toHaveTextContent("선택한 압축 모델을 사용할 수 없습니다. 사용 가능한 모델을 고르거나 현재 채팅 모델 따르기로 바꾼 뒤 압축하세요.");
    expect(screen.queryByTestId("compaction-model-save")).toBeNull();
  });

  it("keeps the saved compaction destination when only the chat provider changes", async () => {
    const { api } = profileApi({ provider: "openai-compatible", compactionModelSelection: PRESET_SUMMARY_MODEL });
    offerCompactionModels([PRESET_SUMMARY_MODEL]);
    await renderTab(api);
    expect(await screen.findByTestId("compaction-model-destination")).toHaveTextContent("https://preset.example.test/v1");
    await act(async () => { await api.updateSettings({ llm: { provider: "openai" } }); });
    expect(screen.getByTestId("compaction-model")).toHaveTextContent("summary-model");
    expect(screen.getByTestId("compaction-model-destination")).toHaveTextContent("https://preset.example.test/v1");
    expect(screen.queryByTestId("compaction-model-unavailable")).toBeNull();
    expect(screen.queryByTestId("compaction-model-save")).toBeNull();
  });

  it("saves the exact destination when separate routes offer the same model", async () => {
    const alternate = {
      ...PRESET_SUMMARY_MODEL,
      route: {
        ...PRESET_SUMMARY_MODEL.route, baseUrl: "https://alternate.example.test/v1",
        marketplaceProviderPresetId: "alternate-summary", credentialScope: marketplaceProviderPresetSecretKey("alternate-summary"),
      },
    };
    const { api } = profileApi({});
    offerCompactionModels([PRESET_SUMMARY_MODEL, alternate]);
    await renderTab(api);
    await pickCompactionModel("alternate.example.test");
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ llm: { compactionModelSelection: alternate } }));
    expect(screen.getByTestId("compaction-model-destination")).toHaveTextContent("https://alternate.example.test/v1");
    expect(screen.queryByText(alternate.route.credentialScope)).toBeNull();
  });

  it("keeps a saved endpoint unavailable when another endpoint offers the same model", async () => {
    const changed = { ...PRESET_SUMMARY_MODEL, route: { ...PRESET_SUMMARY_MODEL.route, baseUrl: "https://changed.example.test/v1" } };
    const { api } = profileApi({ compactionModelSelection: PRESET_SUMMARY_MODEL });
    offerCompactionModels([changed]);
    await renderTab(api);
    expect(await screen.findByTestId("compaction-model-unavailable")).toBeVisible();
    expect(screen.getByTestId("compaction-model-destination")).toHaveTextContent("https://preset.example.test/v1");
    await pickCompactionModel("changed.example.test");
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ llm: { compactionModelSelection: changed } }));
    await waitFor(() => expect(screen.queryByTestId("compaction-model-unavailable")).toBeNull());
  });

  it("shows the endpoint without URL credentials or query parameters", async () => {
    const selected = {
      ...SUMMARY_MODEL,
      route: { ...SUMMARY_MODEL.route, baseUrl: "https://account:private-password@summary.example.test/v1?token=private-token#fragment" },
    };
    const { api } = profileApi({ compactionModelSelection: selected });
    offerCompactionModels([selected]);
    await renderTab(api);
    expect(await screen.findByTestId("compaction-model-destination")).toHaveTextContent("https://summary.example.test/v1");
    expect(document.body.textContent).not.toContain("private-password");
    expect(document.body.textContent).not.toContain("private-token");
  });

  it("shows the configured project and location for a project-authenticated route", async () => {
    const selected = {
      vendor: "vertex-ai" as const, model: "summary-model",
      route: {
        vendor: "vertex-ai" as const, baseUrl: "", credentialScope: "llm.apiKey.vertex-ai",
        vertexProject: "summary-project", vertexLocation: "us-central1",
      },
    };
    const { api } = profileApi({ compactionModelSelection: selected });
    offerCompactionModels([selected]);
    await renderTab(api);
    expect(await screen.findByTestId("compaction-model-destination")).toHaveTextContent("summary-project / us-central1");
  });

  it("keeps an unresolved legacy compaction choice visible until replaced", async () => {
    const { api } = profileApi({ compactionModelSelection: undefined, compactionModel: "legacy-summary", compactionModelRoute: '["subscription","codex"]' });
    await renderTab(api);
    await waitFor(() => expect(screen.getByTestId("compaction-model")).toHaveTextContent("legacy-summary"));
    expect(await screen.findByTestId("compaction-model-unavailable")).toBeVisible();
    await pickCompactionModel(t("compactionSettings.currentModel"));
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ llm: { compactionModelSelection: null } }));
  });

  it("saves the memory model on its own", async () => {
    const { api } = profileApi({});
    offerCompactionModels();
    await renderTab(api);
    const trigger = screen.getByTestId("memory-manager-model");
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);
    await screen.findByTestId("model-picker-list");
    const option = onEachTab(() => screen.queryByRole("option", { name: /summary-model/ }) ?? undefined);
    assert.exists(option);
    fireEvent.click(option);
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledExactlyOnceWith({ llm: { memoryManagerModelSelection: SUMMARY_MODEL } }));
    expect(screen.getByTestId("compaction-model")).toHaveTextContent(t("compactionSettings.currentModel"));
  });
});
