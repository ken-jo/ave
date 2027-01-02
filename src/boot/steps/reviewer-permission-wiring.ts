/** Wire reviewer policy, permission broadcasts, and integrity reporting; retain rewireReviewerAgent for settings and authentication changes. */
import { createSerialQueue } from "../../lib/serial-queue.js";
import { applyUnansweredCardCloseMinutes, DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES } from "../../shared/unanswered-card-close.js";
import { endWaitingShells } from "../../tools/waiting-shells.js";
import { sendToWindow } from "../../ipc/safe-send.js";
import { broadcastPermissionConfigChangedFromHost } from "../permission-config-broadcast.js";
import { PERMISSIONS } from "../../shared/ipc-channels.js";
import { createSystemSubagentProviderPlan, systemSubagentLlmSettings } from "../../engine/system-subagent-route.js";
import type { LLMProvider } from "../../engine/llm/types.js";
import type { SystemSubagentRouteIdentity } from "../../shared/system-subagent-model.js";
import {
  getLlmVendorSettings,
  llmRouteModel,
} from "../../shared/llm-vendor-defaults.js";
import { wireReviewerAgent } from "./reviewer-wiring.js";
import { inspectReviewerSettings, permissionSettingsPath } from "../../permissions/permission-settings-store.js";
import { formatJudgeModel, type JudgeModelRef } from "../../permissions/judge/judge-settings.js";
import { judgeModelCatalogFrom } from "../../permissions/judge/judge-model-catalog.js";
import { notifyPermissionSettingsUnreadable } from "./home-privacy-notice.js";
import { wireJudgeAgent } from "./judge-wiring.js";
import {
  bindManifestIntegrityLogging,
  manifestIntegrityState,
} from "../../permissions/manifest-integrity.js";
import { createLogger } from "../../lib/logger.js";
import { registerShutdownHook } from "../../main/app-shutdown.js";
import type { BootContext } from "../context.js";
import { createRecentlyDeniedReplayResolver } from "../../permissions/reviewer/recently-denied-replay.js";
import { errorMessage } from "../../shared/error-message.js";

const log = createLogger("ave");
const SETTINGS_RETRY_MS = 30_000;

export async function wireReviewerAndPermissions(ctx: BootContext): Promise<void> {
  const {
    toolRegistry,
    permissionManager,
    settingsService,
    providerFetch,
    singleHopNetworkFetch,
    getMainWindow,
    subscriptionProviderFactory,
  } = ctx;

  // One value for both kinds of card and for a command's waiting for answers. Each reads it when a card opens or a command
  // starts, so a change never touches an open card or a running command.
  const applyUnansweredCardClose = () => applyUnansweredCardCloseMinutes(
    settingsService.get("permissions")?.unansweredCardCloseMinutes ?? DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES,
  );
  applyUnansweredCardClose();
  settingsService.onChanged("permissions", applyUnansweredCardClose);

  // Apply visibility deny rules after the registry exists; permission services must already exist for plugin construction.
  toolRegistry.setDenyRules(permissionManager.getVisibilityDenyRules());

  // Bind the classifier, verdict cache, and denial history; streaming providers are adapted to one-shot review calls.
  // Secrets decrypt asynchronously while reviewer wiring is synchronous, so a plan names the credential to pre-read.
  const reviewerProviderPlan = (vendor: string, selectedModel?: string, route?: SystemSubagentRouteIdentity) => createSystemSubagentProviderPlan({
    settingsService, providerFetch, subscriptionProviderFactory,
  }, vendor, selectedModel, route);
  const readReviewerSecrets = async (
    targets: ReadonlyArray<{ vendor: string; model?: string; route?: SystemSubagentRouteIdentity }>,
  ): Promise<Map<string, string | null>> => {
    const secrets = new Map<string, string | null>();
    for (const { vendor, model, route } of targets) {
      const secretKey = reviewerProviderPlan(vendor, model, route)?.secretKey;
      if (secretKey !== undefined && !secrets.has(secretKey)) {
        secrets.set(secretKey, await settingsService.getSecret(secretKey));
      }
    }
    return secrets;
  };
  const reviewerStreamProviderFor = (
    secrets: ReadonlyMap<string, string | null>,
    vendor: string,
    selectedModel?: string,
    route?: SystemSubagentRouteIdentity,
  ): LLMProvider | null => {
    const plan = reviewerProviderPlan(vendor, selectedModel, route);
    if (!plan) return null;
    if (plan.secretKey === undefined) return plan.build(null);
    // A credential not pre-read means settings changed mid-rewire; stay unconfigured until the queued rewire runs.
    return secrets.has(plan.secretKey) ? plan.build(secrets.get(plan.secretKey) ?? null) : null;
  };
  const readActiveReviewerLlm = () => {
    const llm = settingsService.get("llm");
    const activeChatRuntime = llm.activeChatRuntime;
    if (activeChatRuntime?.kind === "subscription") {
      return {
        provider: `subscription:${activeChatRuntime.provider}` as `subscription:${typeof activeChatRuntime.provider}`,
        model: activeChatRuntime.model ?? "default",
      };
    }
    const provider = llm.provider;
    const block = getLlmVendorSettings(llm.vendors, provider);
    const activeMarketplaceProviderPreset =
      provider === "openai-compatible" && llm.marketplaceProviderPresetId
        ? (settingsService.get("marketplace").installedProviderPresets ?? [])
          .find((preset) => preset.providerId === llm.marketplaceProviderPresetId)
        : undefined;
    const providerBaseUrl = activeMarketplaceProviderPreset?.baseUrl ?? block.baseUrl;
    return {
      provider,
      ...(provider === "openai-compatible" && llm.marketplaceProviderPresetId
        ? { marketplaceProviderPresetId: llm.marketplaceProviderPresetId }
        : {}),
      model: llmRouteModel(block, activeMarketplaceProviderPreset?.providerId),
      ...(providerBaseUrl ? { baseUrl: providerBaseUrl } : {}),
      ...(block.vertexProject ? { vertexProject: block.vertexProject } : {}),
      ...(block.vertexLocation ? { vertexLocation: block.vertexLocation } : {}),
    };
  };
  const selectedReviewerIdentity = (model: JudgeModelRef) => {
    const scope = selectedModelCacheScope(model);
    return {
      provider: model.vendor,
      model: model.model,
      ...(typeof scope.marketplaceProviderPresetId === "string"
        ? { marketplaceProviderPresetId: scope.marketplaceProviderPresetId } : {}),
      ...(typeof scope.baseUrl === "string" ? { baseUrl: scope.baseUrl } : {}),
      ...(typeof scope.vertexProject === "string" ? { vertexProject: scope.vertexProject } : {}),
      ...(typeof scope.vertexLocation === "string" ? { vertexLocation: scope.vertexLocation } : {}),
    };
  };
  const selectedModelCacheScope = (model: JudgeModelRef): Record<string, unknown> => {
    const route = model.route;
    const preset = route?.marketplaceProviderPresetId
      ? (settingsService.get("marketplace").installedProviderPresets ?? [])
        .find((entry) => entry.providerId === route.marketplaceProviderPresetId)
      : undefined;
    return {
      provider: model.vendor,
      model: model.model,
      ...route,
      baseUrl: route?.baseUrl ?? null,
      credentialScope: route?.credentialScope ?? null,
      ...(preset ? {
        marketplaceProviderPresetId: preset.providerId,
        providerCapabilities: preset.capabilities ?? null,
        providerTrust: preset.trust ?? null,
        requiresApiKey: preset.requiresApiKey,
      } : {}),
      ...(model.vendor === "vertex-ai" ? {
        vertexProject: route?.vertexProject ?? null,
        vertexLocation: route?.vertexLocation ?? null,
      } : {}),
    };
  };
  // As last read. Nothing known yet counts as limited.
  let knownBlockReads = true;
  let settingsUnreadable = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let quitting = false;
  const stopRetry = () => {
    clearTimeout(retry);
    retry = undefined;
  };
  registerShutdownHook("permission-settings-retry", () => {
    quitting = true;
    stopRetry();
  });
  /** Wire again only once the file can be read: each rewire withdraws decisions in flight. */
  const retryWhenReadable = () => {
    stopRetry();
    if (quitting) return;
    const due = setTimeout(async () => {
      let readable = false;
      try {
        readable = !(await inspectReviewerSettings()).unreadable;
      } catch (err) {
        log.warn({ err: errorMessage(err) }, "Permission settings could not be read again");
      }
      // A newer read or the quit came first: this one says nothing any more.
      if (retry !== due) return;
      if (!readable) return retryWhenReadable();
      try {
        await rewireReviewerAgent();
      } catch (err) {
        log.warn({ err: errorMessage(err) }, "Permission settings could not be applied again");
        retryWhenReadable();
      }
    }, SETTINGS_RETRY_MS);
    due.unref?.();
    retry = due;
  };
  const settingsRead = (readable: boolean) => {
    stopRetry();
    if (!readable) {
      if (!settingsUnreadable) void notifyPermissionSettingsUnreadable(permissionSettingsPath(), ctx);
      retryWhenReadable();
    }
    settingsUnreadable = !readable;
  };
  const rewireReviewerAgentNow = async (): Promise<void> => {
    const reconfiguration = permissionManager.beginReviewerReconfiguration();
    // Do not expose the previous permissive policy while the new revision is in flight.
    permissionManager.setBlockReadsOutsideWorkingDirectories(true);
    const judgeSettings = await inspectReviewerSettings(
      undefined,
      judgeModelCatalogFrom({
        ...settingsService.get("llm"),
        installedProviderPresets: settingsService.get("marketplace").installedProviderPresets ?? [],
      }),
    ).catch((err: unknown) => {
      // The place of the file could not be trusted just now: the limit set above stays on.
      settingsRead(false);
      throw err;
    });
    knownBlockReads = judgeSettings.blockReads ?? knownBlockReads;
    permissionManager.setBlockReadsOutsideWorkingDirectories(knownBlockReads);
    settingsRead(judgeSettings.blockReads !== undefined);
    for (const issue of judgeSettings.issues) {
      log.warn({ issue }, "Permission judge configuration warning");
    }
    // An unset reviewer model follows chat; resolve again whenever settings change.
    const selectedReviewerModel = judgeSettings.settings.model;
    const reviewerModelSelection = judgeSettings.modelRejected === true
      ? { label: "configured in Settings", available: false }
      : selectedReviewerModel
        ? { label: formatJudgeModel(selectedReviewerModel), available: Boolean(reviewerProviderPlan(
          selectedReviewerModel.vendor, selectedReviewerModel.model, selectedReviewerModel.route,
        )) }
        : undefined;
    const secrets = await readReviewerSecrets([
      selectedReviewerModel
        ? selectedReviewerModel
        : { vendor: readActiveReviewerLlm().provider },
      ...judgeSettings.settings.chain.flatMap((stage) => stage.model
        ? [stage.model]
        : []),
    ]);
    const reviewerResult = wireReviewerAgent({
      permissionManager,
      networkFetch: singleHopNetworkFetch,
      readActiveLlm: selectedReviewerModel
        ? () => selectedReviewerIdentity(selectedReviewerModel)
        : readActiveReviewerLlm,
      streamProviderFor: selectedReviewerModel
        ? (vendor) => reviewerStreamProviderFor(secrets, vendor, selectedReviewerModel.model, selectedReviewerModel.route)
        : (vendor) => reviewerStreamProviderFor(secrets, vendor),
      ...(reviewerModelSelection ? { selectedModel: reviewerModelSelection } : {}),
      ...(selectedReviewerModel
        ? { selectedModelLlm: () => systemSubagentLlmSettings(settingsService, selectedReviewerModel) }
        : {}),
      onRecentlyDeniedChanged: (summary) => {
        for (const window of ctx.host.desktop?.getAppWindows() ?? [getMainWindow()]) {
          sendToWindow(window, PERMISSIONS.recentlyDeniedChanged, summary, log);
        }
      },
    });
    reviewerResult.recentlyDenied.setReplayResolver(createRecentlyDeniedReplayResolver({
      memoryManager: ctx.memoryManager, toolRegistry,
      executeAll: (...args) => ctx.conversationLoop.toolExecutor.executeAll(...args),
    }));
    wireJudgeAgent({
      permissionManager,
      reviewer: reviewerResult,
      settings: judgeSettings.settings,
      ...(judgeSettings.chainRejected === true ? { chainRejected: true } : {}),
      ...(judgeSettings.unreadable === true ? { settingsUnreadable: true } : {}),
      providerForModel: (model) => reviewerStreamProviderFor(secrets, model.vendor, model.model, model.route),
      llmForModel: (model) => systemSubagentLlmSettings(settingsService, model),
      selectedModelCacheScope,
      networkFetch: singleHopNetworkFetch,
      resolveRootSessionId: ctx.resolveRootSessionId,
    });
    ctx.rationaleScopeReviewer = reviewerResult.rationaleScopeReviewer;
    ctx.approvalSentenceSelector = reviewerResult.approvalSentenceSelector;
    // Broadcast configuration changes after rewiring so open settings views stop showing stale degradation.
    broadcastPermissionConfigChangedFromHost(ctx.host.desktop?.getAppWindows() ?? []);
    permissionManager.completeReviewerReconfiguration(reconfiguration);
  };
  // Serialized: an overlapping rewire would replace the reconfiguration token the earlier one must complete with.
  const rewireQueue = createSerialQueue();
  const rewireReviewerAgent = () => rewireQueue(rewireReviewerAgentNow);
  await rewireReviewerAgent();

  // Install one stable memory-hit broadcaster that resolves the current main window.
  permissionManager.setBroadcastUserApprovalHit((payload) => {
    sendToWindow(getMainWindow(), PERMISSIONS.userApprovalHit, payload, log);
  });

  permissionManager.setOnPolicyChanged(() => { endWaitingShells("policy"); });

  // Broadcast rule changes at the manager chokepoint so dialog, slash, and IPC mutations all reach every window.
  permissionManager.setBroadcastConfigChanged(() => {
    broadcastPermissionConfigChangedFromHost(ctx.host.desktop?.getAppWindows() ?? []);
  });

  // Audit integrity violations and notify through the live window getter so reloads do not strand events.
  bindManifestIntegrityLogging();
  manifestIntegrityState.onViolation((pluginId, toolName, attempted) => {
    try {
      getMainWindow()?.webContents.send(PERMISSIONS.manifestViolation, {
        pluginId,
        toolName,
        attempted,
      });
    } catch (err) {
      log.warn(
        "manifest-violation IPC emit failed (non-fatal): %s",
        errorMessage(err),
      );
    }
  });

  ctx.rewireReviewerAgent = rewireReviewerAgent;
}
