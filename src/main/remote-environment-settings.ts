/** The settings an opened screen gets. Everything starts as the default, and only what is named here is this computer's own:
 * no key, sign-in, address of a model or path of a store can get through by being added elsewhere. */
import { REMOTE_SECURITY_FEATURES } from "../shared/remote-environment-access.js";
import { DEFAULT_SETTINGS } from "../data/settings-defaults.js";
import type { RendererSettingsSnapshot } from "../ipc/domains/settings.js";
import type { LLMVendorSettingsMap } from "../shared/llm-vendor-defaults.js";
import type { MainLayoutSnapshot } from "../shared/main-layout.js";

function modelChoices(vendors: LLMVendorSettingsMap): LLMVendorSettingsMap {
  return Object.fromEntries(Object.entries(vendors).map(([vendor, { model, catalogModel, contextWindow, imageInput, enableThinking, thinkingBudgetTokens }]) =>
    [vendor, { model, catalogModel, contextWindow, imageInput, enableThinking, thinkingBudgetTokens }]));
}

export function settingsForRemoteScreen(settings: RendererSettingsSnapshot, layout: MainLayoutSnapshot | undefined): RendererSettingsSnapshot {
  const { a2aRemote: _peers, upstreamProxy: _proxy, memoryEmbedding: _embedding, ...defaults } = structuredClone(DEFAULT_SETTINGS);
  const { chat, llm, system } = settings;
  return {
    ...defaults,
    features: {
      ...defaults.features,
      ...Object.fromEntries(REMOTE_SECURITY_FEATURES.flatMap((key) => settings.features?.[key] === undefined ? [] : [[key, settings.features[key]]])),
    },
    appearance: settings.appearance,
    workBoard: settings.workBoard,
    ...(settings.permissions && { permissions: settings.permissions }),
    activeChatModel: settings.activeChatModel,
    chat: { ...defaults.chat, autoCompact: chat.autoCompact, processingDisplayLevel: chat.processingDisplayLevel, ...(chat.busyEnterMode && { busyEnterMode: chat.busyEnterMode }) },
    llm: {
      ...defaults.llm,
      activeChatRuntime: llm.activeChatRuntime,
      provider: llm.provider,
      ...(llm.marketplaceProviderPresetId !== undefined && { marketplaceProviderPresetId: llm.marketplaceProviderPresetId }),
      vendors: modelChoices(llm.vendors),
      streamSmoothing: llm.streamSmoothing,
      pinnedModels: llm.pinnedModels,
      ...(llm.retiredProvider && { retiredProvider: llm.retiredProvider }),
    },
    system: {
      ...defaults.system,
      ...(system.sidePanelWidth !== undefined && { sidePanelWidth: system.sidePanelWidth }),
      // The opened screen has a layout of its own.
      mainLayout: layout,
    },
  };
}
