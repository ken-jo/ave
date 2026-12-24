import { ipcUserKeyboardIntent } from "./user-activation.js";
import { ipcRenderer } from "electron";
import { CHANNELS, SETTINGS } from "../contract/app-contract.js";
import type { AvePreloadApi } from "../ui/renderer/types.js";

/** Appearance operations for the main renderer, safe to bundle into its sandboxed preload. */
export const appearanceApiSurface = {
  getSettingsDefaults: async () => ipcRenderer.invoke(SETTINGS.defaults),
  openSettingsFile: async () => ipcRenderer.invoke(SETTINGS.openFile, { intent: ipcUserKeyboardIntent() }),
  pickSettingsDirectory: async () => ipcRenderer.invoke(SETTINGS.pickDirectory, { intent: ipcUserKeyboardIntent() }),
  decisionModels: async () => ipcRenderer.invoke(SETTINGS.decisionModels),
  decisionModelAdd: async (model: Parameters<AvePreloadApi["decisionModelAdd"]>[0]) => ipcRenderer.invoke(SETTINGS.decisionModelAdd, { ...model, intent: ipcUserKeyboardIntent() }),
  decisionModelCheck: async (ref: Parameters<AvePreloadApi["decisionModelCheck"]>[0]) => ipcRenderer.invoke(SETTINGS.decisionModelCheck, { ref, intent: ipcUserKeyboardIntent() }),
  decisionModelRemove: async (ref: Parameters<AvePreloadApi["decisionModelRemove"]>[0], use: Parameters<AvePreloadApi["decisionModelRemove"]>[1]) => ipcRenderer.invoke(SETTINGS.decisionModelRemove, { ref, use, intent: ipcUserKeyboardIntent() }),
  orchestrator: async () => ipcRenderer.invoke(SETTINGS.orchestrator),
  orchestratorSet: async (settings: Parameters<AvePreloadApi["orchestratorSet"]>[0]) => ipcRenderer.invoke(SETTINGS.orchestratorSet, { ...settings, intent: ipcUserKeyboardIntent() }),
  safetyFilter: async () => ipcRenderer.invoke(SETTINGS.safetyFilter),
  safetyFilterSet: async (settings: Parameters<AvePreloadApi["safetyFilterSet"]>[0]) => ipcRenderer.invoke(SETTINGS.safetyFilterSet, { ...settings, intent: ipcUserKeyboardIntent() }),
  agentSetupExport: async () => ipcRenderer.invoke(SETTINGS.agentSetupExport, { intent: ipcUserKeyboardIntent() }),
  agentSetupImport: async () => ipcRenderer.invoke(SETTINGS.agentSetupImport, { intent: ipcUserKeyboardIntent() }),
  heldResult: async (result: Parameters<AvePreloadApi["heldResult"]>[0]) => ipcRenderer.invoke(SETTINGS.heldResult, result),
  heldResultAnswer: async (result: Parameters<AvePreloadApi["heldResultAnswer"]>[0]) => ipcRenderer.invoke(SETTINGS.heldResultAnswer, { ...result, intent: ipcUserKeyboardIntent() }),
  chatRoute: async (choice: Parameters<AvePreloadApi["chatRoute"]>[0]) => ipcRenderer.invoke(SETTINGS.chatRoute, { choice }),
  getSettings: async () => ipcRenderer.invoke(CHANNELS.settings.get),
  updateSettings: async (partial: Parameters<AvePreloadApi["updateSettings"]>[0]) => ipcRenderer.invoke(CHANNELS.settings.update, partial),
  onSettingsUpdated: (handler: Parameters<AvePreloadApi["onSettingsUpdated"]>[0]) => {
    const listener = (_event: unknown, settings: Parameters<typeof handler>[0]) => handler(settings);
    ipcRenderer.on(SETTINGS.updated, listener);
    return () => ipcRenderer.removeListener(SETTINGS.updated, listener);
  },
  notifyPluginTheme: (payload: Parameters<AvePreloadApi["notifyPluginTheme"]>[0]) =>
    ipcRenderer.invoke(CHANNELS.host.pluginThemeNotify, payload),
} satisfies Pick<AvePreloadApi, "getSettingsDefaults" | "openSettingsFile" | "pickSettingsDirectory" | "orchestrator" | "orchestratorSet" | "safetyFilter" | "safetyFilterSet" | "agentSetupExport" | "agentSetupImport" | "heldResult" | "heldResultAnswer" | "chatRoute" | "decisionModels" | "decisionModelAdd" | "decisionModelCheck" | "decisionModelRemove" | "getSettings" | "updateSettings" | "onSettingsUpdated" | "notifyPluginTheme">;
