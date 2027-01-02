import { unreadSettingsPath, whenSettingsRead } from "../../data/settings-read-state.js";
import { logPermissionEvent, permissionLogId, permissionLogReasonCode } from "../../lib/permission-log.js";
import { showNativeMessage, pickNativeFiles } from "../../main/desktop-approval-presentation.js";
import { securitySettingsGestures } from "../security-settings-gesture.js";
import { hasUserKeyboardIntent, USER_KEYBOARD_REQUIRED } from "../../shared/chat-origin.js";
import { isSubAgentMaxRounds } from "../../shared/subagent-policy.js";
import { telemetryPatchError } from "../../shared/telemetry-policy.js";
import { containsSecuritySettings } from "../../shared/security-settings.js";
import { refreshWindowsBackgroundAdmission } from "../../permissions/windows-background-features.js";
import { isWebSearchProvider } from "../../data/settings-normalization.js";
/** Settings domain IPC handlers. Covers: ave:settings:*, ave:shell:open-external */
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import { app, ipcMain, shell } from "electron";
import { getIsPackaged } from "../../boot/dev-flags.js";
import { desktopCalls, desktopNotice, wireObject } from "../../boot/desktop-loopback.js";
import type { JsonObject } from "../../core-protocol/json.js";
import { createCoreChannels, createCoreCommands } from "../core-command.js";
import { clearedSettings, restoreClearedSettings } from "../settings-clearing.js";
import { validateExternalUrl } from "../../shared/external-url.js";
import { openOAuthLogin, type OpenOAuthLogin } from "../../main/oauth-login.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { SETTINGS } from "../../shared/ipc-channels.js";
import { envForcedSettingsPaths } from "../../shared/env-backed-settings.js";
import { validateHostRendererSender, UNAUTHORIZED_FRAME, auditUnauthorized, admitHostRendererSender } from "../gated.js";
import { CHANNELS } from "../../contract/app-contract.js";
import { broadcastToAppWindows } from "../window-fanout.js";
import { normalizeLocale, setLocale, tryLoadLocaleMessages } from "../../i18n/index.js";
import { reconcileGlobalShortcuts } from "../../main/global-shortcuts.js";
import { withInstalledStateMutation } from "../../main/installed-state-mutation.js";
import { telemetryAllowedHosts } from "../../main/telemetry.js";
import {
  reconcileStartupLaunch,
  notifyStartupLaunchFailureIfNeeded,
} from "../../main/startup-launch.js";
import {
  isLLMVendor,
  llmRouteBaseUrlSignature,
} from "../../shared/llm-vendor-defaults.js";
import {
  MARKETPLACE_PROVIDER_MODEL_DISCOVERY_POLICIES,
  isMarketplaceProviderPresetId,
  marketplaceProviderPresetIdFromSecretId,
  marketplaceProviderPresetSecretKey,
  type MarketplaceInstalledProviderPreset,
  type MarketplaceProviderModelDiscoveryPolicy,
} from "../../shared/marketplace-package-assets.js";
import type { LlmModelListRequest } from "../../shared/llm-model-list.js";
import { customProviderWire } from "../../shared/custom-provider.js";
import type { IpcDeps } from "../types.js";
import type {
  LLMSettings,
  MarketplaceSettings,
  ShortcutSettings,
  AppSettings,
  SettingsService,
  SettingsWriteAdmission,
} from "../../data/settings-store.js";
import { SettingsWriteRefusedError } from "../../data/settings-store.js";
import type { ActiveChatModel } from "../../shared/active-chat-model.js";
import {
  noteSubscriptionConnection,
  resolveMainActiveChatModel,
  type ActiveChatModelSettingsReader,
  type SubscriptionConnectionReader,
} from "../../engine/turn/active-chat-model.js";
import {
  MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH,
  isSubscriptionRuntimeId,
  subscriptionRuntimeDescriptor,
  type SubscriptionLoginMethod,
  type SubscriptionRuntimeActionResult,
  type SubscriptionRuntimeErrorCode,
  type SubscriptionRuntimeId,
  type SubscriptionRuntimeModelsResult,
  type SubscriptionRuntimeStatus,
  type SubscriptionRuntimeStatusResult,
  type SubscriptionRuntimeStatusUpdatedEvent,
  isSubscriptionRuntimeUsable,
} from "../../shared/subscription-runtime.js";
import {
  getSubscriptionRuntimeService,
  onSubscriptionRuntimeStatusChanged,
  subscriptionRuntimeErrorCode,
  SubscriptionRuntimeServiceError,
  type SubscriptionRuntimeService,
} from "../../main/subscription-runtime-service.js";
import { errorMessage } from "../../shared/error-message.js";
import { isOwnerAwayAutoSkipMinutes } from "../../shared/owner-away-permission.js";
import { readJudgeStoredModels } from "../../permissions/permission-settings-store.js";
import { selectedReviewerRouteState } from "../../permissions/judge/reviewer-route-identity.js";
import { isProcessingDisplayLevel } from "../../shared/processing-display-level.js";
import { mainWindowForContents, getPrimaryMainWindow } from "../../main/app-state.js";
import { browserTabRegistry } from "../../main/browser/browser-tab-registry.js";
import { isValidFontFamilyOverride } from "../../shared/appearance-font.js";
import { parseMainLayout } from "../../shared/main-layout.js";
import { applyShortcutBindingsPatch, ShortcutBindingsPatchError, shortcutPlatformOf } from "../../shared/shortcuts.js";
import { createLogger } from "../../lib/logger.js";

const log = createLogger("settings-ipc");
let subscriptionRuntimeStatusRevision = 0;

function normalizeSubscriptionLoginMethod(value: unknown): SubscriptionLoginMethod | null {
  return value === "browser" || value === "device-code" ? value : null;
}

function normalizeSubscriptionModel(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return null;
  const model = value.trim();
  return model && model.length <= MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH && !/[\u0000-\u001f\u007f]/.test(model)
    ? model
    : null;
}

/** Whether a settings patch says which provider or model the chat uses; a subscription selection still on its way then gives way. */
function choosesChatModel(patch: Record<string, unknown> | undefined, saved: LLMSettings | undefined): boolean {
  if (!patch || typeof patch !== "object") return false;
  if (Object.hasOwn(patch, "provider") || Object.hasOwn(patch, "marketplaceProviderPresetId")) return true;
  const block = saved && (patch.vendors as Record<string, unknown> | undefined)?.[saved.provider];
  return typeof block === "object" && block !== null && (Object.hasOwn(block, "model") || Object.hasOwn(block, "presetModels"));
}

/** The settings shape the renderer sees. Authoritative remote route lineage (`a2aRemote`) is main-only and never projected to the renderer. The upstream proxy (`upstreamProxy`) crosses only through its own permissions channels; the validated local model location stays in main. The session indexing switch is projected only when applicable.
 * Main resolves the active model from the saved route and its connection. */
export type RendererSettingsSnapshot = Omit<AppSettings, "a2aRemote" | "upstreamProxy" | "memoryEmbedding" | "decisionModels" | "orchestrator" | "safetyFilter"> & {
  readonly activeChatModel: ActiveChatModel;
};

export async function rendererSettingsSnapshot(
  settingsService: ActiveChatModelSettingsReader & Pick<SettingsService, "getAll">,
  snapshot: AppSettings = settingsService.getAll(),
  isSubscriptionConnected?: SubscriptionConnectionReader,
): Promise<RendererSettingsSnapshot> {
  // `upstreamProxy` has its own channels (permissions upstreamProxyGet/Set).
  const { a2aRemote: _mainOnly, upstreamProxy: _ownChannel, memoryEmbedding: _embeddingConfig, decisionModels: _decisionModels, orchestrator: _orchestrator, safetyFilter: _safetyFilter, ...projected } = structuredClone(snapshot);
  const activeChatModel = await resolveMainActiveChatModel(settingsService, undefined, isSubscriptionConnected);
  if (process.platform === "win32") {
    if ((await refreshWindowsBackgroundAdmission("switches")).areSwitchesAvailable()) {
      projected.features = { ...projected.features, sessionIndexingWithoutContainment: projected.features?.sessionIndexingWithoutContainment ?? true };
    } else {
      delete projected.features?.sessionIndexingWithoutContainment;
    }
  }
  return { ...projected, activeChatModel };
}

/** Shared by every handler that mutates settings and must re-broadcast the projected snapshot to all windows. */
export async function broadcastSettingsSnapshot(
  deps: Pick<IpcDeps, "settingsService" | "getAppWindows" | "getMainWindow" | "isSubscriptionConnected">,
  shouldBroadcast: () => boolean = () => true,
): Promise<void> {
  const snapshot = deps.settingsService.getAll();
  // Publish plugin preference snapshots before locale awaits and outside renderer staleness guards so concurrent saves cannot drop changes.
  // The publisher compares allow-listed values before announcing.
  const snapshotSignature = canonicalStringify(snapshot);
  // Keep the main-process UI locale in sync with the persisted language so dialogs/menus/notifications shown after a language switch use it too. Optional-chain
  // `appearance`; a partial snapshot (e.g. a test double or a pre-migration settings file) must not crash the broadcast. setLocale coerces undefined to the English default.
  const nextLocale = normalizeLocale(snapshot.appearance?.language);
  const localeLoaded = await tryLoadLocaleMessages(nextLocale);
  const rendererSnapshot = await rendererSettingsSnapshot(deps.settingsService, snapshot, deps.isSubscriptionConnected);
  // Locale loading yields. Suppress stale snapshots (and their locale side effect) if any
  // settings mutation or a caller-specific ownership hand-off occurred while it was in flight.
  if (
    !shouldBroadcast()
    || snapshotSignature !== canonicalStringify(deps.settingsService.getAll())
  ) {
    return;
  }
  if (localeLoaded) setLocale(nextLocale);
  desktopNotice("core", "settings/changed", ({ snapshot: changed }) => broadcastToAppWindows(deps, SETTINGS.updated, changed))({
    snapshot: wireObject(rendererSnapshot),
  });
}

/** Stable signature of the shortcut + startup-launch inputs so the `settings.update` handler can detect when a patch actually changed them and only
 * then re-register the global shortcut / re-sync the OS login item. Mirrors the `activeLlmIdentity` change-detection pattern used for reviewer rewiring. */
function shortcutStartupSignature(
  shortcuts: ShortcutSettings,
  system: { launchAtStartup?: boolean; launchMinimized?: boolean },
): string {
  // NOTE: only the two launch-* fields of `system` are covered here on purpose; they are the sole `system` inputs the OS reconcilers (login item +
  // hidden start) consume. Other `system` fields must NOT gate the shortcut/startup reconcile, so they are deliberately excluded from this signature.
  return JSON.stringify({
    toggleWindow: shortcuts.toggleWindow,
    enabled: shortcuts.enabled,
    launchAtStartup: system.launchAtStartup ?? false,
    launchMinimized: system.launchMinimized ?? false,
  });
}

/** What the permission reviewer runs on, for re-wire detection: the active chat route, plus; when the user selected a reviewer model (`permissions.judge.model`); whether that model is in its provider's catalogue, and the route of that provider when
 * it is not the chat one. A synced catalogue can add or drop the selected model without the chat route changing, whichever provider it is on. Each chain stage's own model is tracked the same way, so a catalogue change re-evaluates a rejected chain. */
function activeLlmIdentity(
  llm: LLMSettings,
  installedProviderPresets: MarketplaceSettings["installedProviderPresets"],
): string {
  const provider = llm.provider;
  const block = llm.vendors?.[provider];
  return JSON.stringify({
    ...selectedReviewerRouteState(llm, installedProviderPresets, readJudgeStoredModels()),
    provider,
    retiredProvider: llm.retiredProvider ?? null,
    marketplaceProviderPresetId:
      provider === "openai-compatible"
        ? (llm.marketplaceProviderPresetId ?? null)
        : null,
    // The id outlives a removal, so what is installed under it counts too.
    marketplaceProviderPreset: provider === "openai-compatible"
      ? installedProviderPresets?.find(({ providerId }) => providerId === llm.marketplaceProviderPresetId) ?? null
      : null,
    model: block?.model ?? null,
    baseUrl: block?.baseUrl ?? null,
    wire: block?.wire ?? null,
    vertexProject: block?.vertexProject ?? null,
    vertexLocation: block?.vertexLocation ?? null,
  });
}

function isPanelWidthPatch(patch: { system?: unknown } | undefined): boolean {
  const system = patch?.system;
  if (!patch || Object.keys(patch).length !== 1 || !system || typeof system !== "object") return false;
  const [entry, ...rest] = Object.entries(system);
  return entry !== undefined && rest.length === 0 && Number.isFinite(entry[1])
    && ["sidebarWidth", "sidePanelWidth", "sidePanelFileTreeWidth"].includes(entry[0]);
}

function sameLlmSettings(left: LLMSettings, right: LLMSettings): boolean {
  return canonicalStringify(left) === canonicalStringify(right);
}

type ChatLoopDeps = Pick<IpcDeps, "conversationLoop" | "sideChatConversationLoop" | "paneChatLoops" | "listChatGroupLoops">;

/** Every open chat once: main, side, panes and chat groups. The group list names the main chat too. */
function chatLoops({ conversationLoop, sideChatConversationLoop, paneChatLoops, listChatGroupLoops }: ChatLoopDeps) {
  const loops = [conversationLoop, sideChatConversationLoop, ...(paneChatLoops?.all() ?? []), ...(listChatGroupLoops?.() ?? [])];
  return [...new Set(loops)].filter((loop) => loop !== undefined);
}

/** Keep the provider instances of every open chat on the same persisted settings. */
async function refreshChatRuntimeProviders(deps: ChatLoopDeps): Promise<void> {
  // Refresh each binding even if another one fails. ConversationLoop clears its provider before
  // rebuilding, so this leaves no stale API-key transport live under a subscription selection.
  const results = await Promise.allSettled(chatLoops(deps).map(async (loop) => {
    try {
      await loop.refreshProvider();
    } catch (error) {
      // A conversation on its own route does not run on these settings: its next turn reports the failure, the change stands.
      if (!loop.conversationRoute) throw error;
    }
  }));
  const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failure) throw failure.reason;
}
/** Run provider preset follow-ups for content activation and deactivation (reviewer rewire, chat providers, wildcard, sandbox endpoints, and the settings broadcast).
 * Report follow-up failures as `finishError` once `mutate` has saved. */
export async function mutateMarketplaceProviderPresets(
  deps: IpcDeps,
  mutate: () => Promise<AppSettings>,
): Promise<{ result: AppSettings; finishError: { ok: false; error: string; message: string } | null }> {
  return withInstalledStateMutation(async () => {
    const prevLlm = deps.settingsService.get("llm");
    const prevPresets = deps.settingsService.get("marketplace").installedProviderPresets;
    const result = await mutate();
    // The settings are saved: whatever fails from here is reported, never thrown, so no caller undoes a write that already landed.
    let finishError: { ok: false; error: string; message: string } | null;
    try {
      finishError = await finishProviderPresetMarketplaceMutation(deps, prevLlm, prevPresets);
    } catch (err) {
      finishError = { ok: false, error: "provider-preset-refresh-failed", message: errorMessage(err) };
    }
    return { result, finishError };
  });
}

async function finishProviderPresetMarketplaceMutation(
  deps: IpcDeps,
  prevLlm: LLMSettings,
  /** The preset registry as it stood BEFORE the mutation. A preset's address lives only in that registry, so reading the post-mutation list for both sides of the comparison makes an
   * uninstalled preset's host absent from both; the signatures match, no refresh fires, and the host it used to reach stays inside the sandbox's allow-list until something unrelated refreshes it. */
  prevInstalledProviderPresets: MarketplaceSettings["installedProviderPresets"],
): Promise<{ ok: false; error: string; message: string } | null> {
  const newLlm = deps.settingsService.get("llm");
  let rewireError: { ok: false; error: string; message: string } | null = null;
  const newInstalledProviderPresets = deps.settingsService.get("marketplace").installedProviderPresets;
  if (activeLlmIdentity(prevLlm, prevInstalledProviderPresets) !== activeLlmIdentity(newLlm, newInstalledProviderPresets)) {
    try {
      await deps.rewireReviewerAgent?.();
    } catch (err) {
      rewireError = {
        ok: false,
        error: "reviewer-rewire-failed",
        message: errorMessage(err),
      };
    }
  }
  await refreshChatRuntimeProviders(deps);
  deps.refreshActiveLlmWildcard?.();
  if (
    llmRouteBaseUrlSignature(prevLlm, prevInstalledProviderPresets)
    !== llmRouteBaseUrlSignature(
      newLlm,
      deps.settingsService.get("marketplace").installedProviderPresets,
    )
  ) {
    await deps.refreshSandboxNetworkConfig?.();
  }
  await broadcastSettingsSnapshot(deps);
  return rewireError;
}

function isMarketplaceProviderPresetInstalled(deps: IpcDeps, providerId: string): boolean {
  return marketplaceProviderPresetForId(deps, providerId) !== undefined;
}

function marketplaceProviderPresetForId(
  deps: IpcDeps,
  providerId: string,
): MarketplaceInstalledProviderPreset | undefined {
  const installedProviderPresets =
    deps.settingsService.get("marketplace").installedProviderPresets ?? [];
  return installedProviderPresets.find((preset) => preset.providerId === providerId);
}

function normalizeModelDiscoveryPolicy(value: unknown): MarketplaceProviderModelDiscoveryPolicy | undefined {
  return typeof value === "string" &&
    (MARKETPLACE_PROVIDER_MODEL_DISCOVERY_POLICIES as readonly string[]).includes(value)
    ? value as MarketplaceProviderModelDiscoveryPolicy
    : undefined;
}

function modelDiscoveryPolicyForListRequest(
  deps: IpcDeps,
  request: LlmModelListRequest,
  vendor: string,
  credentialScope?: string,
): MarketplaceProviderModelDiscoveryPolicy | undefined {
  if (vendor === "openai-compatible" && credentialScope && isMarketplaceProviderPresetId(credentialScope)) {
    const preset = marketplaceProviderPresetForId(deps, credentialScope);
    if (preset?.modelDiscoveryPolicy) return preset.modelDiscoveryPolicy;
  }
  if (vendor === "openai-compatible") {
    const llm = deps.settingsService.get("llm");
    if (llm.provider === "openai-compatible" && llm.marketplaceProviderPresetId) {
      const preset = marketplaceProviderPresetForId(deps, llm.marketplaceProviderPresetId);
      if (preset?.modelDiscoveryPolicy) return preset.modelDiscoveryPolicy;
    }
  }
  return normalizeModelDiscoveryPolicy(request?.modelDiscoveryPolicy);
}

function llmSecretKeyForInput(deps: IpcDeps, vendor?: unknown): string | undefined {
  if (typeof vendor === "string") {
    const providerPresetId = marketplaceProviderPresetIdFromSecretId(vendor);
    if (providerPresetId) {
      return isMarketplaceProviderPresetInstalled(deps, providerPresetId)
        ? marketplaceProviderPresetSecretKey(providerPresetId)
        : undefined;
    }
    return isLLMVendor(vendor)
      ? `llm.apiKey.${vendor}`
      : undefined;
  }

  const llm = deps.settingsService.get("llm");
  if (llm.provider === "openai-compatible" && llm.marketplaceProviderPresetId) {
    return isMarketplaceProviderPresetInstalled(deps, llm.marketplaceProviderPresetId)
      ? marketplaceProviderPresetSecretKey(llm.marketplaceProviderPresetId)
      : undefined;
  }
  return isLLMVendor(llm.provider)
    ? `llm.apiKey.${llm.provider}`
    : undefined;
}

function llmSecretKeyForDeleteInput(deps: IpcDeps, vendor: unknown): string | undefined {
  if (typeof vendor !== "string") return undefined;
  const providerPresetId = marketplaceProviderPresetIdFromSecretId(vendor);
  if (providerPresetId) {
    const llm = deps.settingsService.get("llm");
    const activePreset =
      llm.provider === "openai-compatible" &&
      llm.marketplaceProviderPresetId === providerPresetId;
    return activePreset || isMarketplaceProviderPresetInstalled(deps, providerPresetId)
      ? marketplaceProviderPresetSecretKey(providerPresetId)
      : undefined;
  }
  return isLLMVendor(vendor) ? `llm.apiKey.${vendor}` : undefined;
}

/** Main brings the global shortcut and the login item in line with what the core saved. */
const announceStartup = desktopNotice("core", "app/startup", ({ shortcuts, launchAtStartup, launchMinimized }) => {
  // Registration failure is surfaced inside reconcileGlobalShortcuts (No-Fallback: notified, not swallowed).
  reconcileGlobalShortcuts(shortcuts as unknown as ShortcutSettings);
  const launchInput = { launchAtStartup, launchMinimized };
  // A login-item registration the OS did not apply is surfaced to the user, mirroring the shortcut-conflict path, instead of the `applied:false` result being silently dropped.
  notifyStartupLaunchFailureIfNeeded(launchInput, reconcileStartupLaunch(launchInput));
});

export interface SettingsHandlerHooks {
  /** A `settings:update` wrote `marketplace`: update notices and skips apply from now, not the next tick. */
  marketplaceSettingsChanged(): void;
}

let settingsPatchApplier: ((partial: unknown) => Promise<unknown>) | undefined;
let settingsBroadcaster: (() => Promise<void>) | undefined;

/**
 * Apply a settings patch through the same pipeline as the renderer's `settings.update`, for main-side callers (the app-control
 * API). The caller builds the patch; nothing a caller sends is merged unchecked. Fails clearly when the settings handlers are
 * not registered, rather than writing around them.
 */
export async function applySettingsPatchFromMain(partial: unknown): Promise<unknown> {
  if (!settingsPatchApplier) throw new Error("settings handlers are not registered");
  return settingsPatchApplier(partial);
}

/** Send the settings snapshot to every window, for main-side writers that change settings without the pipeline. */
export async function broadcastSettingsFromMain(): Promise<void> {
  if (!settingsBroadcaster) throw new Error("settings handlers are not registered");
  await settingsBroadcaster();
}

/** Registers the settings IPC handlers. Returns the disposer for the subscription auto-verify listener, the one registration
 * here that outlives ipcMain's handler table. */
export function registerSettingsHandlers(deps: IpcDeps, hooks?: SettingsHandlerHooks): () => void {
  const { settingsService, conversationLoop } = deps;
  let activeChatRuntimeTransitionRevision = 0;
  // Handler-start ownership prevents a slow verify/model lookup from applying an older subscription choice after a newer provider/API selection.
  let activeChatRuntimeSelectionIntentRevision = 0;
  const announceSubscription = desktopNotice("core", "subscription/changed", event =>
    broadcastToAppWindows(deps, CHANNELS.settings.subscriptionRuntimeStatusUpdated, event));
  const publishSubscriptionRuntimeStatusUpdated = (provider: SubscriptionRuntimeId): void => {
    const event: SubscriptionRuntimeStatusUpdatedEvent = {
      provider,
      revision: ++subscriptionRuntimeStatusRevision,
    };
    announceSubscription(event);
  };
  const stopStatusChangedListener = onSubscriptionRuntimeStatusChanged(publishSubscriptionRuntimeStatusUpdated);

  const auditSubscriptionMutation = (
    action: string,
    provider: SubscriptionRuntimeId | "api" | "invalid",
    outcome: "succeeded" | "failed" | "cancelled" | "rejected",
    _error?: SubscriptionRuntimeErrorCode,
  ): void => {
    logPermissionEvent("subscription_runtime_outcome", { sessionId: permissionLogId("subscription-runtime"), action: permissionLogId(action), provider: permissionLogId(provider), outcome: permissionLogId(outcome) });
  };
  const openSubscriptionLogin: OpenOAuthLogin = async (url, options) => {
    const validated = validateExternalUrl(url);
    if (!validated.ok) {
      throw new SubscriptionRuntimeServiceError("subscription-verification-url-unavailable");
    }
    await openOAuthLogin(validated.url, options);
  };
  let knownSubscriptionRuntime: SubscriptionRuntimeService | null = null;
  // A chat-selection change also drops the settings-read cache, so the status refresh it announces is live.
  const publishSubscriptionSelectionChanged = (provider: SubscriptionRuntimeId): void => {
    knownSubscriptionRuntime?.invalidateCachedReads(provider);
    publishSubscriptionRuntimeStatusUpdated(provider);
  };
  const getSubscriptionRuntime = async (): Promise<SubscriptionRuntimeService> => {
    knownSubscriptionRuntime = await resolveSubscriptionRuntime();
    return knownSubscriptionRuntime;
  };
  const resolveSubscriptionRuntime = (): Promise<SubscriptionRuntimeService> =>
    getSubscriptionRuntimeService(openSubscriptionLogin, {
      audit: (event) => {
        logPermissionEvent("subscription_runtime_warning", { sessionId: permissionLogId("subscription-runtime"), provider: permissionLogId(event.provider), outcome: permissionLogId(event.outcome), reason: event.reason === undefined ? undefined : permissionLogReasonCode(event.reason) }, "warn");
      },
    });
  const runSubscriptionAction = async (
    provider: SubscriptionRuntimeId,
    operation: (
      runtime: SubscriptionRuntimeService,
      runtimeId: SubscriptionRuntimeId,
    ) => Promise<SubscriptionRuntimeStatus>,
  ): Promise<SubscriptionRuntimeActionResult> => {
    let runtime: SubscriptionRuntimeService | null = null;
    try {
      runtime = await getSubscriptionRuntime();
      return { ok: true, status: await operation(runtime, provider) };
    } catch (error) {
      const status = await runtime?.getCachedStatus(provider);
      return {
        ok: false,
        error: subscriptionRuntimeErrorCode(error),
        ...(status ? { status } : {}),
      };
    }
  };
  const connectionByProvider = new Map<SubscriptionRuntimeId, { connected: boolean; usable: boolean }>();
  const mutationsByProvider = new Map<SubscriptionRuntimeId, number>();
  const statusRequestByProvider = new Map<SubscriptionRuntimeId, number>();
  const startStatusRequest = (provider: SubscriptionRuntimeId): number => {
    const request = (statusRequestByProvider.get(provider) ?? 0) + 1;
    statusRequestByProvider.set(provider, request);
    return request;
  };
  const publishActiveSubscriptionStatus = (
    provider: SubscriptionRuntimeId,
    request: number | undefined,
    result: SubscriptionRuntimeActionResult,
    notify: boolean,
    choosingModel = false,
  ): boolean => {
    if (statusRequestByProvider.get(provider) !== request || mutationsByProvider.has(provider)) return false;
    const connected = result.ok && result.status.connection === "connected";
    const previous = connectionByProvider.get(provider);
    const usable = result.ok && isSubscriptionRuntimeUsable(result.status);
    if (previous?.connected === connected && previous.usable === usable) return true;
    const observation = { connected, usable };
    connectionByProvider.set(provider, observation);
    if (notify && previous) publishSubscriptionRuntimeStatusUpdated(provider);
    const route = settingsService.get("llm")?.activeChatRuntime;
    noteSubscriptionConnection(provider, connected);
    const servesChat = route?.kind === "subscription" && route.provider === provider;
    if (!servesChat && (connected ? !choosingModel : previous?.connected)) {
      // With no usable chat model, a sign-in turns "connect a provider" into "choose a model".
      void resolveMainActiveChatModel(settingsService, undefined, deps.isSubscriptionConnected).then((active) =>
        active.kind === "none" ? broadcastSettingsSnapshot(deps, () => connectionByProvider.get(provider) === observation) : undefined,
      ).catch((err) => { log.warn({ err }, "Could not publish subscription status"); });
      return true;
    }
    if (!servesChat) return true;
    const transition = activeChatRuntimeTransitionRevision;
    void broadcastSettingsSnapshot({
      ...deps,
      isSubscriptionConnected: async (candidate) => candidate === provider && usable,
    }, () => transition === activeChatRuntimeTransitionRevision
      && !mutationsByProvider.has(provider)
      && connectionByProvider.get(provider) === observation).catch((err) => {
      log.warn({ err }, "Could not publish subscription status");
    });
    return true;
  };
  const runSubscriptionMutation = async (
    provider: SubscriptionRuntimeId,
    operation: (
      runtime: SubscriptionRuntimeService,
      runtimeId: SubscriptionRuntimeId,
    ) => Promise<SubscriptionRuntimeStatus>,
    choosingModel = false,
  ): Promise<SubscriptionRuntimeActionResult> => {
    startStatusRequest(provider);
    mutationsByProvider.set(provider, (mutationsByProvider.get(provider) ?? 0) + 1);
    let result: SubscriptionRuntimeActionResult;
    try {
      result = await runSubscriptionAction(provider, operation);
    } finally {
      const remaining = (mutationsByProvider.get(provider) ?? 1) - 1;
      if (remaining > 0) mutationsByProvider.set(provider, remaining);
      else mutationsByProvider.delete(provider);
    }
    publishActiveSubscriptionStatus(provider, startStatusRequest(provider), result, false, choosingModel);
    publishSubscriptionRuntimeStatusUpdated(provider);
    return result;
  };
  const runSubscriptionModels = async (
    provider: SubscriptionRuntimeId,
  ): Promise<SubscriptionRuntimeModelsResult> => {
    let runtime: SubscriptionRuntimeService | null = null;
    try {
      runtime = await getSubscriptionRuntime();
      const result = await runtime.listModels(provider, { allowCached: true });
      return { ok: true, ...result };
    } catch (error) {
      const status = await runtime?.getCachedStatus(provider);
      return {
        ok: false,
        error: subscriptionRuntimeErrorCode(error),
        ...(status ? { status } : {}),
      };
    }
  };
  const sameActiveChatRuntime = (
    left: LLMSettings["activeChatRuntime"],
    right: LLMSettings["activeChatRuntime"],
  ): boolean => {
    if (left.kind !== right.kind) return false;
    if (left.kind === "api") return true;
    return right.kind === "subscription"
      && left.provider === right.provider
      && left.model === right.model;
  };
  /** Bind every execution consumer to the runtime in memory. Each step runs even when an earlier one fails: a
   * restored selection stays authoritative, and a reviewer that cannot be rewired stays on its fail-closed path. */
  const bindExecutionToSettings = async (): Promise<void> => {
    try {
      await refreshChatRuntimeProviders(deps);
    } catch {
      // Each loop was still cleared/rebuilt independently above.
    }
    try {
      await deps.rewireReviewerAgent?.();
    } catch {
      // Preserve the original selection error instead of masking it with a best-effort rewire error.
    }
    try {
      deps.refreshActiveLlmWildcard?.();
    } catch {
      // See reviewer rewire above.
    }
  };
  const rollbackActiveChatRuntime = async (
    previousActiveChatRuntime: LLMSettings["activeChatRuntime"],
    failedActiveChatRuntime: LLMSettings["activeChatRuntime"],
    transitionRevision: number,
    rebindSettledReviewer: () => Promise<void>,
  ): Promise<{ runtime: LLMSettings["activeChatRuntime"] } | null> => {
    // Only the request that still owns the active selection may undo it; a newer selection binds execution itself.
    if (transitionRevision !== activeChatRuntimeTransitionRevision) return null;
    // Memory is authoritative. A failed save has already put it back on the saved settings (SettingsService never runs on settings that are not on disk), which may be older than
    // `previousActiveChatRuntime` when that one was unsaved too. When memory no longer holds the failed runtime, only the bindings made for it must go, with no write; so an unrelated LLM update is preserved too.
    const current = settingsService.get("llm").activeChatRuntime;
    const restoredBySave = !sameActiveChatRuntime(current, failedActiveChatRuntime);
    const restoredRuntime = restoredBySave ? current : previousActiveChatRuntime;
    const persistRestoration = restoredBySave
      ? Promise.resolve()
      : settingsService.patch({ llm: { activeChatRuntime: previousActiveChatRuntime } });
    // SettingsService mutates memory before its first await. Restore every executable binding in that same
    // synchronous turn; waiting for disk here would leave the failed API/subscription provider reachable meanwhile.
    await bindExecutionToSettings();
    const ownsRestoration = (): boolean => (
      transitionRevision === activeChatRuntimeTransitionRevision
      && sameActiveChatRuntime(settingsService.get("llm").activeChatRuntime, restoredRuntime)
    );
    try {
      await persistRestoration;
    } catch {
      // The restoring save failed as well, so memory is back on the settings on disk. Bind execution to them rather than to the runtime that could not be saved.
      if (transitionRevision === activeChatRuntimeTransitionRevision) {
        await bindExecutionToSettings();
        await rebindSettledReviewer();
        await broadcastSettingsSnapshot(deps, () => transitionRevision === activeChatRuntimeTransitionRevision);
      }
      return null;
    }
    if (!ownsRestoration()) return null;

    await rebindSettledReviewer();
    await broadcastSettingsSnapshot(deps, ownsRestoration);
    return ownsRestoration() ? { runtime: restoredRuntime } : null;
  };
  const setActiveChatRuntime = async (
    activeChatRuntime: LLMSettings["activeChatRuntime"],
  ): Promise<void> => {
    const previousLlm = settingsService.get("llm");
    const previousSubscriptionProvider = previousLlm.activeChatRuntime?.kind === "subscription"
      ? previousLlm.activeChatRuntime.provider
      : null;
    const nextSubscriptionProvider = activeChatRuntime?.kind === "subscription"
      ? activeChatRuntime.provider
      : null;
    const routeChanged = !sameActiveChatRuntime(previousLlm.activeChatRuntime, activeChatRuntime);
    if (routeChanged) {
      // A provider selection is an authentication-boundary change. Abort every loop that follows Settings before
      // exposing the new selection so a prior API tool round cannot issue another request after subscription activation.
      // A turn on the conversation's own route does not use this selection and keeps running.
      const reason = new Error("active chat runtime changed");
      for (const loop of chatLoops(deps)) if (!loop.conversationRoute) loop.abortCurrentTurn?.(reason);
    }
    const permissionManager = conversationLoop.permissionManager;
    const reconfiguration = permissionManager?.beginChatRuntimeReviewerReconfiguration(routeChanged);
    const transitionRevision = ++activeChatRuntimeTransitionRevision;
    const rebindSettledReviewer = async (): Promise<void> => {
      if (reconfiguration === undefined || transitionRevision !== activeChatRuntimeTransitionRevision) return;
      permissionManager?.settleChatRuntimeReviewerReconfiguration(reconfiguration);
      for (let attempt = 0; attempt < 2 && transitionRevision === activeChatRuntimeTransitionRevision; attempt++) {
        try {
          await deps.rewireReviewerAgent?.();
          return;
        } catch {
          // Only a successful rewire of this settled generation can release the hold.
        }
      }
    };
    const persistSelection = settingsService.patch({ llm: { activeChatRuntime } });
    const ownsTransition = (): boolean => (
      transitionRevision === activeChatRuntimeTransitionRevision
      && sameActiveChatRuntime(settingsService.get("llm").activeChatRuntime, activeChatRuntime)
    );

    try {
      // SettingsService has synchronously applied the new active runtime at this point. Bind all execution
      // consumers before awaiting disk so no API-key provider can be observed while subscription is active.
      await refreshChatRuntimeProviders(deps);
      await deps.rewireReviewerAgent?.();
      deps.refreshActiveLlmWildcard?.();
      await persistSelection;
    } catch {
      // If a synchronous binding failed, wait for the in-flight write to settle before issuing the guarded restoration. This prevents an older write from racing the rollback on disk.
      await persistSelection.catch(() => undefined);
      let restored: { runtime: LLMSettings["activeChatRuntime"] } | null = null;
      try {
        restored = await rollbackActiveChatRuntime(
          previousLlm.activeChatRuntime,
          activeChatRuntime,
          transitionRevision,
          rebindSettledReviewer,
        );
      } catch {
        // The renderer must never be told that the new runtime became active when its exact persisted predecessor could not be restored.
      }
      // The runtime restored may be older than this switch's predecessor when that one failed to save
      // too. The subscription mutation announces the provider that failed; announce the one restored.
      const restoredProvider = restored?.runtime?.kind === "subscription" ? restored.runtime.provider : null;
      if (restoredProvider && restoredProvider !== nextSubscriptionProvider) {
        publishSubscriptionSelectionChanged(restoredProvider);
      }
      throw new SubscriptionRuntimeServiceError("subscription-operation-failed");
    }
    // A newer multi-window selection may have persisted while this write awaited disk. It owns all following
    // broadcast/status effects; its executable bindings were already applied synchronously by its own call.
    if (!ownsTransition()) return;

    await rebindSettledReviewer();
    await broadcastSettingsSnapshot(deps, ownsTransition);
    if (!ownsTransition()) return;
    if (previousSubscriptionProvider && previousSubscriptionProvider !== nextSubscriptionProvider) {
      publishSubscriptionSelectionChanged(previousSubscriptionProvider);
    }
    if (nextSubscriptionProvider) {
      publishSubscriptionSelectionChanged(nextSubscriptionProvider);
    }
  };

  const coreCommands = createCoreCommands();
  const authorizeSettingsEditorAction = (event: import("electron").IpcMainInvokeEvent, payload: unknown, channel: string) => {
    const windows = deps.getAppWindows?.() ?? [deps.getMainWindow?.()];
    const mainFrame = event.senderFrame !== null && event.senderFrame === event.sender?.mainFrame
      && windows.some((window) => window && !window.isDestroyed() && window.webContents === event.sender);
    if (!validateHostRendererSender(event) || !mainFrame) { auditUnauthorized(channel); return UNAUTHORIZED_FRAME; }
    const intent = typeof payload === "object" && payload !== null ? (payload as { intent?: unknown }).intent : undefined;
    if (!hasUserKeyboardIntent(intent) || !securitySettingsGestures.consume(event.sender, { channel, payload })) return USER_KEYBOARD_REQUIRED;
    return null;
  };

  const { command } = coreCommands;
  const { handleRead, handleCall } = createCoreChannels(coreCommands);
  handleRead(SETTINGS.defaults, () => rendererSettingsSnapshot(settingsService, DEFAULT_SETTINGS));

  const settingsFile = command(SETTINGS.openFile, () => settingsService.getSettingsFilePath());

  ipcMain.handle(SETTINGS.openFile, async (event, payload: unknown) => {
    const refused = authorizeSettingsEditorAction(event, payload, SETTINGS.openFile);
    if (refused) return refused;
    const { shell } = await import("electron");
    const error = await shell.openPath(await settingsFile({}));
    return error ? { ok: false, error: "settings-file-open-failed" } : { ok: true };
  });

  ipcMain.handle(SETTINGS.pickDirectory, async (event, payload: unknown) => {
    const refused = authorizeSettingsEditorAction(event, payload, SETTINGS.pickDirectory);
    if (refused) return refused;
    const result = await pickNativeFiles({ properties: ["openDirectory"] });
    if (!result.canceled && !result.filePaths[0]) return { ok: false, error: "directory-picker-empty-result" };
    return { ok: true, path: result.canceled ? null : result.filePaths[0] };
  });

  const readSettings = desktopCalls.request("main", "settings/get", async () => ({
    snapshot: wireObject(await rendererSettingsSnapshot(settingsService, undefined, deps.isSubscriptionConnected)),
  }));
  ipcMain.handle(CHANNELS.settings.get, async (event) => {
    if (!admitHostRendererSender(event, CHANNELS.settings.get)) return UNAUTHORIZED_FRAME;
    return (await readSettings({ deadlineMs: Number.MAX_SAFE_INTEGER })).snapshot;
  });

  // Read-only, and presence only: the answer is a list of settings paths the environment is forcing ON, never the value of any variable. A control that
  // showed the saved value alone would be describing a state the running app is not in, since every one of these gates resolves as `settings || env`.
  ipcMain.handle(CHANNELS.settings.envForcedSettings, (e) => {
    if (!admitHostRendererSender(e, CHANNELS.settings.envForcedSettings)) return UNAUTHORIZED_FRAME;
    return envForcedSettingsPaths();
  });

  let damagedCopyTold = false;
  handleCall(CHANNELS.settings.takeDamagedCopyNotice, [], () => {
    const tell = !damagedCopyTold && settingsService.getDamagedCopy() !== undefined;
    if (tell) damagedCopyTold = true;
    return tell;
  });
  // The page names no path: the core knows the one file this shows.
  const damagedCopy = command(CHANNELS.settings.revealDamagedCopy, () => settingsService.getDamagedCopy() ?? null);
  ipcMain.handle(CHANNELS.settings.revealDamagedCopy, async (e) => {
    if (!admitHostRendererSender(e, CHANNELS.settings.revealDamagedCopy)) return UNAUTHORIZED_FRAME;
    const path = await damagedCopy({});
    if (path !== null) shell.showItemInFolder(path);
  });

  // The whole update pipeline (main-owned refusals, validation, merge, LLM/reviewer rewire, OS reconcile, broadcast), shared by the
  // renderer channel and the app-control API so an outside write takes exactly the same path. `mainLayout` is what main checked and
  // bound for the asking window; the app-control API has none, and a layout inside the patch itself is refused.
  // biome-ignore lint/suspicious/noExplicitAny: the renderer patch is untyped until the checks below narrow it.
  const applySettingsPatch = async (partial: any, mainLayout?: JsonObject) => {
    if (partial?.chat?.subAgentMaxRounds !== undefined && !isSubAgentMaxRounds(partial.chat.subAgentMaxRounds)) return { ok: false, error: "invalid-subagent-max-rounds" };
    if (partial?.telemetry !== undefined) {
      const error = telemetryPatchError(partial.telemetry, { isPackaged: getIsPackaged(), allowlistEnv: process.env.AVE_TELEMETRY_ALLOWLIST });
      if (error) return { ok: false, error };
    }
    if (containsSecuritySettings(partial)) return { ok: false, error: "security-settings-main-owned" };
    if (partial && typeof partial === "object" && Object.hasOwn(partial, "pluginConfigs")) {
      return { ok: false, error: "plugin-config-settings-main-owned" };
    }
    if (partial && typeof partial === "object" && Object.prototype.hasOwnProperty.call(partial, "a2aRemote")) {
      return { ok: false, error: "a2a-remote-settings-main-owned" };
    }
    if (partial && typeof partial === "object" && Object.hasOwn(partial, "memoryEmbedding")) {
      return { ok: false, error: "invalid-input" };
    }
    // Written only by the decision-model channels, which test a model and record consent before it is saved.
    if (partial && typeof partial === "object" && Object.hasOwn(partial, "decisionModels")) {
      return { ok: false, error: "decision-model-settings-main-owned" };
    }
    // Decides which provider reads a conversation: changed only in the app's own window.
    if (partial && typeof partial === "object" && Object.hasOwn(partial, "orchestrator")) {
      return { ok: false, error: "orchestrator-settings-main-owned" };
    }
    // Decides who reads tool results and what is held back: its own channel checks the model and the consent.
    if (partial && typeof partial === "object" && Object.hasOwn(partial, "safetyFilter")) {
      return { ok: false, error: "safety-filter-settings-main-owned" };
    }
    // Where the sandbox egress proxy sends allowed connections: written only through the
    // permissions upstreamProxySet channel, which validates it and keeps credentials in the secret store.
    if (partial && typeof partial === "object" && Object.prototype.hasOwnProperty.call(partial, "upstreamProxy")) {
      return { ok: false, error: "upstream-proxy-settings-main-owned" };
    }
    // Readable in the renderer snapshot, written only by `loadSettings`: a patch naming it is refused whole, the same way as `a2aRemote`.
    if (partial && typeof partial === "object" && Object.prototype.hasOwnProperty.call(partial, "appliedMigrations")) {
      return { ok: false, error: "applied-migrations-main-owned" };
    }
    // Marketplace activation lists and selector fields are written by their owning transactions.
    const marketplacePatch = (partial as Record<string, unknown> | null | undefined)?.marketplace;
    if (marketplacePatch && typeof marketplacePatch === "object") {
      const mainOwned = ["installedThemeBundleIds", "installedLanguagePacks", "contentSelections", "contentProviderKeyRevisions"];
      if (process.platform === "win32") {
        mainOwned.push("installedProviderIds", "installedProviderPresets", "installedMessagingConnections");
      }
      if (mainOwned.some((field) => Object.hasOwn(marketplacePatch, field))) {
        return { ok: false, error: "legacy-marketplace-lists-main-owned" };
      }
    }
    const appearancePatch = (partial as Record<string, unknown> | null | undefined)?.appearance as Record<string, unknown> | undefined;
    const terminalFontPatch = appearancePatch?.terminalFont as Record<string, unknown> | undefined;
    if (terminalFontPatch && typeof terminalFontPatch === "object" && Object.prototype.hasOwnProperty.call(terminalFontPatch, "family") && !isValidFontFamilyOverride(terminalFontPatch.family)) {
      throw new Error("Invalid terminal font family");
    }
    const permissionsPatch = (partial as Record<string, unknown> | null | undefined)?.permissions;
    if (permissionsPatch !== undefined && (!permissionsPatch || typeof permissionsPatch !== "object" || Array.isArray(permissionsPatch) || Object.keys(permissionsPatch).some((key) => key !== "ownerAwayAutoSkipMinutes") || !isOwnerAwayAutoSkipMinutes((permissionsPatch as Record<string, unknown>).ownerAwayAutoSkipMinutes))) {
      return { ok: false, error: "invalid-owner-away-auto-skip", message: "Owner-away auto-skip must be a nonnegative integer." };
    }
    const shortcutsPatch = (partial as Record<string, unknown> | null | undefined)?.shortcuts as Record<string, unknown> | undefined;
    if (shortcutsPatch && typeof shortcutsPatch === "object" && shortcutsPatch.bindings !== undefined) {
      try {
        applyShortcutBindingsPatch(settingsService.get("shortcuts"), shortcutsPatch.bindings, shortcutPlatformOf(process.platform));
      } catch (err) {
        if (!(err instanceof ShortcutBindingsPatchError)) throw err;
        return { ok: false, error: "invalid-shortcut-binding", message: err.message };
      }
    }
    const llmPatch = (partial as Record<string, unknown> | null | undefined)
      ?.llm as Record<string, unknown> | undefined;
    const chatPatch = (partial as Record<string, unknown> | null | undefined)
      ?.chat as Record<string, unknown> | undefined;
    if (
      chatPatch
      && typeof chatPatch === "object"
      && !Array.isArray(chatPatch)
      && Object.prototype.hasOwnProperty.call(chatPatch, "processingDisplayLevel")
      && !isProcessingDisplayLevel(chatPatch.processingDisplayLevel)
    ) {
      return {
        ok: false,
        error: "invalid-processing-display-level",
        message: "chat.processingDisplayLevel must be one of: tools, reasoning, full.",
      };
    }
    if (llmPatch && Object.prototype.hasOwnProperty.call(llmPatch, "activeChatRuntime")) {
      auditSubscriptionMutation("direct-settings-update", "invalid", "rejected", "subscription-operation-failed");
      return {
        ok: false,
        error: "active-chat-runtime-requires-subscription-selection",
      };
    }
    if (llmPatch && Object.hasOwn(llmPatch, "modelListCache")) {
      return { ok: false, error: "model-list-cache-main-owned" };
    }
    if (llmPatch && Object.hasOwn(llmPatch, "dismissedModelDeprecations")
      && Object.keys(llmPatch).length === 1 && Object.keys(partial).length === 1) {
      const result = await settingsService.patch(partial);
      await broadcastSettingsSnapshot(deps);
      return rendererSettingsSnapshot(settingsService, result, deps.isSubscriptionConnected);
    }
    // LOW: validate vendors["azure-foundry"].baseUrl at write time so an invalid Foundry endpoint is rejected before it reaches the settings store.
    const foundryVendorPatch = (llmPatch?.vendors as Record<string, unknown> | undefined)
      ?.["azure-foundry"] as Record<string, unknown> | undefined;
    if (foundryVendorPatch?.baseUrl !== undefined) {
      // Reject non-string values explicitly before String() coercion.
      if (typeof foundryVendorPatch.baseUrl !== "string") {
        return { ok: false, error: "invalid-foundry-endpoint", message: "baseUrl must be a string" };
      }
      const { validateFoundryEndpoint } = await import(
        "../../permissions/reviewer/foundry-endpoint.js"
      );
      try {
        validateFoundryEndpoint(foundryVendorPatch.baseUrl);
      } catch (err) {
        return { ok: false, error: "invalid-foundry-endpoint", message: (err as Error).message };
      }
    }
    // The last await before the patch: the admission is decided here and nothing below yields until the merge is applied.
    const features = partial?.features;
    let switchAdmission: SettingsWriteAdmission | undefined;
    if (process.platform === "win32" && features && typeof features === "object" && Object.hasOwn(features, "sessionIndexingWithoutContainment")) {
      if (typeof features.sessionIndexingWithoutContainment !== "boolean") return { ok: false, error: "invalid-input" };
      const admission = await refreshWindowsBackgroundAdmission("switches");
      if (!admission.areSwitchesAvailable()) return { ok: false, error: "invalid-input" };
      // The same admission travels to the step that saves the switch.
      switchAdmission = { field: ["features", "sessionIndexingWithoutContainment"], canCommit: () => admission.areSwitchesAvailable() };
    }
    // Reviewer LLM follows the active chat provider/model. Capture the active identity before patching
    // so provider/model/baseUrl/Vertex changes can refresh reviewer wiring and cache scope immediately.
    const prevLlm = settingsService.get("llm");
    const prevPresets = settingsService.get("marketplace").installedProviderPresets;
    const prevActiveLlmIdentity = activeLlmIdentity(prevLlm, prevPresets);
    // Legacy guard: still detect Foundry baseUrl changes even when the active provider is not Foundry, preserving the prior explicit rewire.
    const prevBaseUrl = prevLlm.vendors?.["azure-foundry"]?.baseUrl ?? null;
    // The sandbox runtime dynamic-endpoint union: capture EVERY vendor baseUrl so a change to any user-configured endpoint (e.g.
    // the indexer's Azure OpenAI resource) triggers a sandbox network live-refresh, not just an active/Foundry change.
    const prevVendorBaseUrlSig = llmRouteBaseUrlSignature(prevLlm, prevPresets);
    // Capture shortcut/startup signature so we only re-register on change.
    const prevShortcutStartupSig = shortcutStartupSignature(
      settingsService.get("shortcuts"),
      settingsService.get("system"),
    );
    if (partial?.system?.mainLayout !== undefined) return { ok: false, error: "bad-request" };
    if (mainLayout) partial = { ...partial, system: { ...partial.system, mainLayout } };
    const widthOnly = isPanelWidthPatch(partial);
    if (choosesChatModel(llmPatch, prevLlm)) ++activeChatRuntimeSelectionIntentRevision;
    let switchRefused = false;
    const persistSettings = switchAdmission === undefined
      ? settingsService.patch(partial)
      : settingsService.patch(partial, { admission: switchAdmission }).catch((error: unknown) => {
        if (!(error instanceof SettingsWriteRefusedError)) throw error;
        // The rest of the patch is on disk and still needs its follow-up.
        switchRefused = true;
        return settingsService.getAll();
      });
    // SettingsService applies its merge before awaiting disk persistence. Capture this request's exact LLM snapshot before another renderer can supersede it.
    const appliedLlm = settingsService.get("llm");
    const result = await persistSettings;
    // Reconcile the OS-level global shortcut + login item when the shortcut/startup fields actually changed. Defined as a closure and invoked on BOTH the success path AND the reviewer-rewire failure early-return: the shortcuts/system fields
    // are already persisted by the `patch` above, so a subsequent rewire failure must NOT skip syncing the OS state to what is now on disk. Idempotent + gated by the signature, so calling it once per handler invocation is correct on either path.
    const marketplaceWritten = typeof partial === "object" && partial !== null && Object.prototype.hasOwnProperty.call(partial, "marketplace");
    // Contract (side-effect ordering): only that it runs AFTER `patch` commits.
    let reconciledShortcutStartup = false;
    const reconcileShortcutStartupIfChanged = (): void => {
      if (reconciledShortcutStartup) return;
      reconciledShortcutStartup = true;
      const newShortcuts = settingsService.get("shortcuts");
      const newSystem = settingsService.get("system");
      if (shortcutStartupSignature(newShortcuts, newSystem) === prevShortcutStartupSig) return;
      announceStartup({
        shortcuts: wireObject(newShortcuts),
        launchAtStartup: newSystem.launchAtStartup ?? false,
        launchMinimized: newSystem.launchMinimized ?? false,
      });
    };
    const newLlm = appliedLlm;
    const ownsAppliedLlm = sameLlmSettings(settingsService.get("llm"), appliedLlm);
    const currentPresets = settingsService.get("marketplace").installedProviderPresets;
    const newActiveLlmIdentity = activeLlmIdentity(newLlm, currentPresets);
    const newBaseUrl = newLlm.vendors?.["azure-foundry"]?.baseUrl ?? null;
    if (
      ownsAppliedLlm
      && (prevBaseUrl !== newBaseUrl || prevActiveLlmIdentity !== newActiveLlmIdentity)
    ) {
      try {
        await deps.rewireReviewerAgent?.();
      } catch (err) {
        const message = errorMessage(err);
        // A nested/parallel renderer mutation may have taken ownership while reviewer construction ran. Restore the full predecessor only
        // when this request's captured snapshot is still current; otherwise a full replacement would discard the newer window's LLM settings.
        let rollbackMessage: string | null = null;
        if (sameLlmSettings(settingsService.get("llm"), newLlm)) {
          try {
            await settingsService.replaceLlm(prevLlm);
          } catch (rollbackErr) {
            // The restoring save failed, so memory is back on the new LLM settings, which are on disk. The refreshes below bind to them.
            rollbackMessage = errorMessage(rollbackErr);
          }
          if (rollbackMessage === null) {
            try {
              await deps.rewireReviewerAgent?.();
            } catch {
              // The active LLM settings have been rolled back. Keep the IPC error focused on the original failing
              // rewire; a second failure leaves the app on the same fail-closed reviewer path it had before the patch.
            }
          }
        }
        await refreshChatRuntimeProviders(deps);
        deps.refreshActiveLlmWildcard?.();
        if (
          llmRouteBaseUrlSignature(
            settingsService.get("llm"),
            settingsService.get("marketplace").installedProviderPresets,
          ) !== prevVendorBaseUrlSig
        ) {
          void deps.refreshSandboxNetworkConfig?.();
        }
        // The shortcuts/system fields were already persisted by `patch`; reconcile the OS state to disk even though the reviewer
        // rewire failed, so a combined patch doesn't leave the accelerator / login item out of sync with what the user just saved.
        reconcileShortcutStartupIfChanged();
        if (marketplaceWritten) hooks?.marketplaceSettingsChanged();
        await broadcastSettingsSnapshot(deps);
        return {
          ok: false,
          error: "reviewer-rewire-failed",
          message: rollbackMessage === null ? message : `${message}; rollback failed: ${rollbackMessage}`,
        };
      }
    }
    // Resizing a panel leaves every chat's provider intact. A concurrent
    // selection or preset change still takes the normal refresh path.
    if (!widthOnly || !ownsAppliedLlm || prevActiveLlmIdentity !== newActiveLlmIdentity
      || !sameLlmSettings(prevLlm, newLlm) || canonicalStringify(prevPresets ?? []) !== canonicalStringify(currentPresets ?? [])) {
      await refreshChatRuntimeProviders(deps);
    }
    // #893; vendor/baseUrl may have changed; re-sync the plugin wildcard so `hostApi.config.get("hostApiKey")` stays consistent with the active vendor.
    deps.refreshActiveLlmWildcard?.();
    // The sandbox runtime dynamic-endpoint union: when any vendor baseUrl changed, recompute the shared strict-union and live-swap the sandbox network config so
    // the new endpoint host is enforced/allowed (and the old one dropped) without a restart. No-op inside the closure when the sandbox gate is OFF.
    if (
      llmRouteBaseUrlSignature(
        newLlm,
        settingsService.get("marketplace").installedProviderPresets,
      ) !== prevVendorBaseUrlSig
    ) {
      void deps.refreshSandboxNetworkConfig?.();
    }
    // Reconcile the OS-level global accelerator + login item to the newly persisted shortcut/startup fields (no-op when unchanged; see closure).
    reconcileShortcutStartupIfChanged();
    if (marketplaceWritten) hooks?.marketplaceSettingsChanged();
    await broadcastSettingsSnapshot(deps);
    if (switchRefused) return { ok: false, error: "invalid-input" };
    return rendererSettingsSnapshot(settingsService, result, deps.isSubscriptionConnected);
  };
  const patchSettings = desktopCalls.request("main", "settings/patch", async ({ patch, cleared, mainLayout }) => {
    const partial = restoreClearedSettings(patch, cleared);
    if (!partial) return { reply: { ok: false, error: "invalid-input" } };
    return { reply: wireObject(await applySettingsPatch(partial, mainLayout)) };
  });
  ipcMain.handle(CHANNELS.settings.update, async (e, partial) => {
    if (!admitHostRendererSender(e, CHANNELS.settings.update)) return UNAUTHORIZED_FRAME;
    const request = { deadlineMs: Number.MAX_SAFE_INTEGER, cleared: clearedSettings(partial) };
    const layoutPatch = partial?.system?.mainLayout;
    if (layoutPatch === undefined) return (await patchSettings({ ...request, patch: wireObject(partial) })).reply;
    const window = mainWindowForContents(e.sender);
    if (!window || getPrimaryMainWindow()?.id !== window.id) return { ok: false, error: "bad-request" };
    const parsed = parseMainLayout(layoutPatch);
    if (!parsed.ok) return { ok: false, error: "invalid-input" };
    const { mainLayout: _bound, ...system } = partial.system;
    const write = patchSettings({
      ...request, patch: wireObject({ ...partial, system }), mainLayout: wireObject(browserTabRegistry.prepareLayoutBindings(window.id, parsed.layout)),
    });
    browserTabRegistry.trackBindingWrite(write);
    return (await write).reply;
  });
  settingsPatchApplier = applySettingsPatch;
  settingsBroadcaster = () => broadcastSettingsSnapshot(deps);
  if (unreadSettingsPath() !== undefined) {
    const { llm, marketplace } = settingsService.getAll();
    whenSettingsRead(() => finishProviderPresetMarketplaceMutation(deps, llm, marketplace.installedProviderPresets));
  }

  handleCall(CHANNELS.settings.setApiKey, ["vendor", "apiKey"], async ({ vendor, apiKey }: { vendor: string; apiKey: string }) => {
    const secretKey = llmSecretKeyForInput(deps, vendor);
    if (!secretKey) {
      return {
        ok: false,
        error: "provider-not-installed",
        message: "Install this marketplace provider before saving its API key.",
      };
    }
    await settingsService.setSecret(secretKey, apiKey);
    await refreshChatRuntimeProviders(deps);
    // Rewire the reviewer when the provider key changes so cacheScope refreshes.
    await deps.rewireReviewerAgent?.();
    // #893; refresh plugin wildcard with the new key for the active vendor.
    deps.refreshActiveLlmWildcard?.();
    // Broadcast settings snapshot so reviewer tab can auto-unlock without a full reload.
    await broadcastSettingsSnapshot(deps);
    return { ok: true };
  });

  handleCall(CHANNELS.settings.hasApiKey, ["vendor"], async ({ vendor }: { vendor?: string }) => {
    const secretKey = llmSecretKeyForInput(deps, vendor);
    if (!secretKey) return false;
    // Presence only, never decrypted. A retired profile can still choose a provider with a saved key; the credential itself stays fenced.
    return await settingsService.hasStoredSecret(secretKey);
  });

  handleCall(CHANNELS.settings.deleteApiKey, ["vendor"], async ({ vendor }: { vendor: string }) => {
    const secretKey = llmSecretKeyForDeleteInput(deps, vendor);
    if (!secretKey) {
      return {
        ok: false,
        error: "unknown-provider",
        message: "Unknown LLM provider.",
      };
    }
    await settingsService.deleteSecret(secretKey);
    await refreshChatRuntimeProviders(deps);
    // Rewire the reviewer when the provider key is removed so cacheScope refreshes.
    await deps.rewireReviewerAgent?.();
    // #893; refresh plugin wildcard so the now-missing key is cleared.
    deps.refreshActiveLlmWildcard?.();
    await broadcastSettingsSnapshot(deps);
    return { ok: true };
  });

  handleCall(CHANNELS.settings.listLlmModels, ["request"], async ({ request }: { request: LlmModelListRequest }) => {
    const vendor = request && typeof request.vendor === "string"
      ? request.vendor
      : settingsService.get("llm").provider;
    if (!isLLMVendor(vendor)) {
      return {
        ok: false,
        error: "invalid-provider",
        message: "Unknown LLM provider.",
      };
    }
    const baseUrl = request && typeof request.baseUrl === "string"
      ? request.baseUrl
      : undefined;
    const credentialScope = request && typeof request.credentialScope === "string"
      ? request.credentialScope
      : undefined;
    const modelDiscoveryPolicy = modelDiscoveryPolicyForListRequest(
      deps,
      request,
      vendor,
      credentialScope,
    );
    const { listLlmModelsFromSettings, modelListCacheAddress, persistRouteModelList } = await import("../../engine/llm/model-list.js");
    const hostRequest = {
      vendor,
      baseUrl,
      ...(request?.wire !== undefined ? { wire: customProviderWire(request.wire) } : {}),
      credentialScope,
      ...(modelDiscoveryPolicy ? { modelDiscoveryPolicy } : {}),
    };
    const address = modelListCacheAddress(settingsService, vendor, hostRequest);
    const result = await listLlmModelsFromSettings(settingsService, hostRequest, {
      // Main owns Electron, so main supplies the transport. On Node's `fetch` this request ignores the machine's proxy configuration and goes direct;
      // `deps.singleHopNetworkFetch` is Chromium's stack, which follows it. It returns a 3xx rather than chasing it, so the SSRF guard still gets to re-validate every hop.
      fetchImpl: deps.singleHopNetworkFetch,
    });
    if (!result.ok) return result;

    const previous = settingsService.get("llm");
    const presets = settingsService.get("marketplace").installedProviderPresets;
    try {
      const saveStatus = await persistRouteModelList(settingsService, address, result);
      if (saveStatus === "route-mismatch") return { ...result, cacheSaveFailed: true as const };
      if (saveStatus !== "saved") return result;
    } catch (err) {
      log.warn({ err }, "could not save model listing");
      return { ...result, cacheSaveFailed: true as const };
    }

    const current = settingsService.get("llm");
    try {
      if (deps.rewireReviewerAgent && activeLlmIdentity(previous, presets) !== activeLlmIdentity(current, presets)) {
        await deps.rewireReviewerAgent();
      }
    } catch (err) {
      log.warn({ err }, "could not refresh the reviewer after model discovery");
    }
    if (canonicalStringify(previous.retiredProvider ?? null) !== canonicalStringify(current.retiredProvider ?? null)) {
      try {
        await refreshChatRuntimeProviders(deps);
      } catch (err) {
        log.warn({ err }, "could not refresh chat providers after model discovery");
      }
      deps.refreshActiveLlmWildcard?.();
    }
    await broadcastSettingsSnapshot(deps);
    return result;
  });

  // All providers pass through this host-only boundary. The renderer can name only a static provider
  // id; executable paths, verification URLs, credentials, and raw runtime output remain main-owned.
  handleCall(CHANNELS.settings.subscriptionRuntimeStatus, ["provider", "options"], async ({ provider: providerValue, options: optionsValue }: { provider: unknown; options?: unknown }) => {
    if (!isSubscriptionRuntimeId(providerValue)) {
      return { ok: false as const, error: "subscription-provider-not-supported" as const };
    }
    // Explicit refreshes re-run discovery; other card reads may reuse a settled status.
    const refresh = typeof optionsValue === "object" && optionsValue !== null
      && (optionsValue as { refresh?: unknown }).refresh === true;
    let request = refresh ? startStatusRequest(providerValue) : undefined;
    const result = await runSubscriptionAction(providerValue, (runtime, provider) => runtime.getStatus(provider, {
      allowCached: !refresh,
      onLiveRead: () => { request ??= startStatusRequest(provider); },
    }));
    const current = publishActiveSubscriptionStatus(providerValue, request, result, true);
    const reply: SubscriptionRuntimeStatusResult = refresh && !current ? { ...result, superseded: true } : result;
    return reply;
  });
  const chooseRuntime = command(CHANNELS.settings.subscriptionChooseRuntime, async ({ provider: chosen, executable }: { provider: SubscriptionRuntimeId; executable?: string }) => {
    const result = executable === undefined
      ? await runSubscriptionMutation(chosen, (runtime, provider) => runtime.getStatus(provider))
      : await runSubscriptionMutation(chosen, (runtime, provider) => runtime.chooseExecutable(provider, executable));
    auditSubscriptionMutation(
      "choose-runtime",
      chosen,
      executable === undefined && result.ok ? "cancelled" : result.ok ? "succeeded" : "failed",
      result.ok ? undefined : result.error,
    );
    return result;
  });
  ipcMain.handle(CHANNELS.settings.subscriptionChooseRuntime, async (e, providerValue: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.settings.subscriptionChooseRuntime)) return UNAUTHORIZED_FRAME;
    if (!isSubscriptionRuntimeId(providerValue)) {
      auditSubscriptionMutation("choose-runtime", "invalid", "rejected", "subscription-provider-not-supported");
      return { ok: false as const, error: "subscription-provider-not-supported" as const };
    }
    // A discovered CLI (codex, claude) is found by Ave, never picked: no dialog.
    if (subscriptionRuntimeDescriptor(providerValue).executable !== "user-selected") {
      auditSubscriptionMutation("choose-runtime", providerValue, "rejected", "subscription-provider-not-supported");
      return { ok: false as const, error: "subscription-provider-not-supported" as const };
    }
    const selected = await pickNativeFiles({
      title: `Select ${subscriptionRuntimeDescriptor(providerValue).label} executable`,
      // The link itself, not its target: macOS would answer with the version it points to now.
      properties: ["openFile", "dontAddToRecent", "noResolveAliases"],
      ...(process.platform === "win32"
        ? { filters: [{ name: "Executable", extensions: ["exe"] }] }
        : {}),
    });
    const executable = selected.canceled ? undefined : selected.filePaths[0] || undefined;
    return chooseRuntime({ provider: providerValue, executable });
  });
  handleCall(CHANNELS.settings.subscriptionForgetRuntime, ["provider"], async ({ provider: providerValue }: { provider: unknown }) => {
    if (!isSubscriptionRuntimeId(providerValue)) {
      auditSubscriptionMutation("forget-runtime", "invalid", "rejected", "subscription-provider-not-supported");
      return { ok: false as const, error: "subscription-provider-not-supported" as const };
    }
    if (subscriptionRuntimeDescriptor(providerValue).executable !== "user-selected") {
      auditSubscriptionMutation("forget-runtime", providerValue, "rejected", "subscription-provider-not-supported");
      return { ok: false as const, error: "subscription-provider-not-supported" as const };
    }
    const result = await runSubscriptionMutation(providerValue, (runtime, provider) => runtime.forgetExecutable(provider));
    auditSubscriptionMutation("forget-runtime", providerValue, result.ok ? "succeeded" : "failed", result.ok ? undefined : result.error);
    return result;
  });
  handleCall(CHANNELS.settings.subscriptionVerifyRuntime, ["provider"], async ({ provider: providerValue }: { provider: unknown }) => {
    if (!isSubscriptionRuntimeId(providerValue)) {
      auditSubscriptionMutation("verify-runtime", "invalid", "rejected", "subscription-provider-not-supported");
      return { ok: false as const, error: "subscription-provider-not-supported" as const };
    }
    const result = await runSubscriptionMutation(providerValue, (runtime, provider) => runtime.verify(provider));
    auditSubscriptionMutation("verify-runtime", providerValue, result.ok ? "succeeded" : "failed", result.ok ? undefined : result.error);
    return result;
  });
  handleCall(
    CHANNELS.settings.subscriptionStartLogin,
    ["provider", "method"],
    async ({ provider: providerValue, method: methodValue }: { provider: unknown; method: unknown }) => {
      if (!isSubscriptionRuntimeId(providerValue)) {
        auditSubscriptionMutation("start-login", "invalid", "rejected", "subscription-provider-not-supported");
        return { ok: false as const, error: "subscription-provider-not-supported" as const };
      }
      const method = normalizeSubscriptionLoginMethod(methodValue);
      if (!method || !subscriptionRuntimeDescriptor(providerValue).loginMethods.includes(method)) {
        auditSubscriptionMutation("start-login", providerValue, "rejected", "subscription-provider-not-supported");
        return { ok: false as const, error: "subscription-provider-not-supported" as const };
      }
      const result = await runSubscriptionMutation(
        providerValue,
        (runtime, provider) => runtime.startLogin(provider, method),
      );
      auditSubscriptionMutation("start-login", providerValue, result.ok ? "succeeded" : "failed", result.ok ? undefined : result.error);
      return result;
    },
  );
  handleCall(CHANNELS.settings.subscriptionOpenLoginBrowser, ["provider"], async ({ provider: providerValue }: { provider: unknown }) => {
    if (!isSubscriptionRuntimeId(providerValue)) {
      auditSubscriptionMutation("open-login-browser", "invalid", "rejected", "subscription-provider-not-supported");
      return { ok: false as const, error: "subscription-provider-not-supported" as const };
    }
    const result = await runSubscriptionMutation(
      providerValue,
      (runtime, provider) => runtime.openPendingVerificationUrl(provider, openSubscriptionLogin),
    );
    auditSubscriptionMutation("open-login-browser", providerValue, result.ok ? "succeeded" : "failed", result.ok ? undefined : result.error);
    return result;
  });
  handleCall(CHANNELS.settings.subscriptionCancelLogin, ["provider"], async ({ provider: providerValue }: { provider: unknown }) => {
    if (!isSubscriptionRuntimeId(providerValue)) {
      auditSubscriptionMutation("cancel-login", "invalid", "rejected", "subscription-provider-not-supported");
      return { ok: false as const, error: "subscription-provider-not-supported" as const };
    }
    const result = await runSubscriptionMutation(providerValue, (runtime, provider) => runtime.cancelLogin(provider));
    auditSubscriptionMutation("cancel-login", providerValue, result.ok ? "succeeded" : "failed", result.ok ? undefined : result.error);
    return result;
  });
  handleCall(CHANNELS.settings.subscriptionAcknowledgeNotice, ["provider"], async ({ provider: providerValue }: { provider: unknown }) => {
    if (!isSubscriptionRuntimeId(providerValue)) {
      return { ok: false as const, error: "subscription-provider-not-supported" as const };
    }
    // Dismissing a notice changes no credential or selection; it is not audited as a mutation.
    return runSubscriptionMutation(providerValue, (runtime, provider) => runtime.acknowledgeNotice(provider));
  });
  const logout = command(CHANNELS.settings.subscriptionLogout, async ({ provider: leaving, confirmed }: { provider: SubscriptionRuntimeId; confirmed: boolean }) => {
    const result = await runSubscriptionMutation(leaving, (runtime, provider) => confirmed ? runtime.logout(provider) : runtime.getStatus(provider));
    auditSubscriptionMutation("logout", leaving, !result.ok ? "failed" : confirmed ? "succeeded" : "cancelled", result.ok ? undefined : result.error);
    return result;
  });
  ipcMain.handle(CHANNELS.settings.subscriptionLogout, async (e, providerValue: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.settings.subscriptionLogout)) return UNAUTHORIZED_FRAME;
    if (!isSubscriptionRuntimeId(providerValue)) {
      auditSubscriptionMutation("logout", "invalid", "rejected", "subscription-provider-not-supported");
      return { ok: false as const, error: "subscription-provider-not-supported" as const };
    }
    if (!subscriptionRuntimeDescriptor(providerValue).supportsManagedLogout) {
      auditSubscriptionMutation("logout", providerValue, "rejected", "subscription-logout-not-supported");
      return { ok: false as const, error: "subscription-logout-not-supported" as const };
    }
    if (providerValue === "grok-build") {
      const confirmation = await showNativeMessage({
        type: "warning",
        buttons: ["Cancel", "Sign out"],
        defaultId: 0,
        cancelId: 0,
        message: "Sign out of Grok Build?",
        detail: "This clears only Ave's isolated Grok Build session. Other provider sessions are unchanged.",
      });
      if (confirmation?.response !== 1) return logout({ provider: providerValue, confirmed: false });
    }
    return logout({ provider: providerValue, confirmed: true });
  });
  handleCall(CHANNELS.settings.subscriptionListModels, ["provider"], async ({ provider: providerValue }: { provider: unknown }) => {
    if (!isSubscriptionRuntimeId(providerValue)) {
      return { ok: false as const, error: "subscription-provider-not-supported" as const };
    }
    return runSubscriptionModels(providerValue);
  });
  handleCall(
    CHANNELS.settings.subscriptionUseForChat,
    ["provider", "model"],
    async ({ provider: providerValue, model: modelValue }: { provider: unknown; model?: unknown }) => {
      if (!isSubscriptionRuntimeId(providerValue)) {
        auditSubscriptionMutation("use-for-chat", "invalid", "rejected", "subscription-provider-not-supported");
        return { ok: false as const, error: "subscription-provider-not-supported" as const };
      }
      const model = normalizeSubscriptionModel(modelValue);
      const descriptor = subscriptionRuntimeDescriptor(providerValue);
      if (
        model === null
        || (model !== undefined && !descriptor.supportsModelSelection)
        || (model === undefined && descriptor.requiresModelSelection === true)
      ) {
        auditSubscriptionMutation("use-for-chat", providerValue, "rejected", "subscription-chat-unavailable");
        return { ok: false as const, error: "subscription-chat-unavailable" as const };
      }
      const selectionIntentRevision = ++activeChatRuntimeSelectionIntentRevision;
      // Once a newer choice was made, this one not taking is no failure to show.
      const refused = (failure: SubscriptionRuntimeActionResult): SubscriptionRuntimeStatusResult =>
        selectionIntentRevision === activeChatRuntimeSelectionIntentRevision ? failure : { ...failure, superseded: true };
      // The switch below announces the chosen model itself.
      const verified = await runSubscriptionMutation(providerValue, (runtime, provider) => runtime.verify(provider), true);
      if (!verified.ok) {
        auditSubscriptionMutation("use-for-chat", providerValue, "failed", verified.error);
        return refused(verified);
      }
      let status = verified.status;
      if (model !== undefined) {
        const models = await runSubscriptionModels(providerValue);
        if (!models.ok) {
          const failure: SubscriptionRuntimeActionResult = {
            ok: false,
            error: models.error,
            ...(models.status ? { status: models.status } : {}),
          };
          auditSubscriptionMutation("use-for-chat", providerValue, "failed", failure.error);
          return refused(failure);
        }
        if (!models.models.some((candidate) => candidate.id === model)) {
          const failure: SubscriptionRuntimeActionResult = {
            ok: false,
            error: "subscription-model-not-supported",
            status: models.status,
          };
          auditSubscriptionMutation("use-for-chat", providerValue, "rejected", failure.error);
          return refused(failure);
        }
        status = models.status;
      }
      if (status.capabilities?.chat !== true) {
        const failure: SubscriptionRuntimeActionResult = {
          ok: false,
          error: "subscription-chat-unavailable",
          status,
        };
        auditSubscriptionMutation("use-for-chat", providerValue, "failed", failure.error);
        return refused(failure);
      }
      if (selectionIntentRevision !== activeChatRuntimeSelectionIntentRevision) {
        // Another chat selection began while this runtime was verifying or listing models. It must not revive this older selection afterwards.
        const failure: SubscriptionRuntimeActionResult = {
          ok: false,
          error: "subscription-operation-failed",
          status,
        };
        auditSubscriptionMutation("use-for-chat", providerValue, "cancelled", failure.error);
        return refused(failure);
      }
      try {
        await setActiveChatRuntime({
          kind: "subscription",
          provider: providerValue,
          ...(model ? { model } : {}),
        });
        auditSubscriptionMutation("use-for-chat", providerValue, "succeeded");
        return { ok: true as const, status };
      } catch (error) {
        const failure: SubscriptionRuntimeActionResult = {
          ok: false,
          error: subscriptionRuntimeErrorCode(error),
          status,
        };
        auditSubscriptionMutation("use-for-chat", providerValue, "failed", failure.error);
        return refused(failure);
      }
    },
  );
  handleCall(CHANNELS.settings.subscriptionUseApiForChat, [], async () => {
    // API and subscription selections share one handler-start intent order.
    ++activeChatRuntimeSelectionIntentRevision;
    try {
      await setActiveChatRuntime({ kind: "api" });
      auditSubscriptionMutation("use-api-for-chat", "api", "succeeded");
      return { ok: true as const };
    } catch (error) {
      const code = subscriptionRuntimeErrorCode(error);
      auditSubscriptionMutation("use-api-for-chat", "api", "failed", code);
      return { ok: false as const, error: code };
    }
  });

  ipcMain.handle(CHANNELS.shell.openExternal, async (e, url: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.shell.openExternal)) return UNAUTHORIZED_FRAME;
    const { shell } = await import("electron");
    const validated = validateExternalUrl(url);
    if (!validated.ok) return validated;
    try {
      await shell.openExternal(validated.url);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: "open-failed", message: (err as Error)?.message };
    }
  });

  handleCall(CHANNELS.settings.setWebApiKey, ["provider", "apiKey"], async ({ provider, apiKey }: { provider: string; apiKey: string }) => {
    if (!isWebSearchProvider(provider) || typeof apiKey !== "string" || apiKey.trim() === "") {
      return { ok: false, error: "invalid-input" };
    }
    await settingsService.setSecret(`web.apiKey.${provider}`, apiKey);
    await broadcastSettingsSnapshot(deps);
    return { ok: true };
  });

  handleCall(CHANNELS.settings.hasWebApiKey, ["provider"], async ({ provider }: { provider: string }) => {
    if (!isWebSearchProvider(provider)) throw new Error("Unsupported web search provider.");
    return settingsService.hasStoredSecret(`web.apiKey.${provider}`);
  });

  handleCall(CHANNELS.settings.deleteWebApiKey, ["provider"], async ({ provider }: { provider: string }) => {
    if (!isWebSearchProvider(provider)) return { ok: false, error: "invalid-input" };
    await settingsService.deleteSecret(`web.apiKey.${provider}`);
    await broadcastSettingsSnapshot(deps);
    return { ok: true };
  });

  // Read-only. The allowlist bounds `telemetry.endpoint`, which the renderer can already write; so it is shown, never set: a
  // control the same party could widen is not a bound. Host names only, which is exactly what the endpoint field needs the user to know.
  ipcMain.handle(CHANNELS.telemetry.allowedHosts, (event) => {
    if (!admitHostRendererSender(event, CHANNELS.telemetry.allowedHosts)) return UNAUTHORIZED_FRAME;
    return telemetryAllowedHosts(process.env, app.isPackaged);
  });

  return () => {
    settingsPatchApplier = undefined;
    settingsBroadcaster = undefined;
    stopStatusChangedListener();
  };
}
