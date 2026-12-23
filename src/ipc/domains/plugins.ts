import { isMcpAccessScope } from "../../mcp/stdio-access.js";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
import { pickNativeSavePath } from "../../main/desktop-approval-presentation.js";
import { hasUserKeyboardIntent } from "../../shared/chat-origin.js";
import { Tickets } from "../../marketplace/app/tickets.js";
import { attestNativeInput, securitySettingsGestures, type SecuritySettingsDecision } from "../security-settings-gesture.js";
import { showMainWindowFromNotification } from "../../main/main-window-presentation.js";
import { stripMcpErrorCode } from "../../shared/mcp-error-code.js";
import { createPluginRetirementPort, type PluginConfigRetention } from "../../plugins/retired-config.js";
import { ContributionTrustReviewStaleError } from "../../plugins/plugin-contribution-trust.js";
import { LOCAL_AGENT_PLUGIN_OWNER_PREFIX } from "../../marketplace/content/local-content-origin.js";
import type { LocalContent } from "../../marketplace/content/local-content.js";
import { getAveAppVersion } from "../../shared/app-version.js";
import { localExtensionPrincipal } from "../../shared/local-extension-principal.js";
import { PLUGIN_CONFIG_SOURCE_CHANGED, sanitizePluginConfigPluginId, type PluginConfigSourceToken } from "../../shared/plugin-config.js";
import { ipcMain, type WebContents } from "electron";
import { t } from "../../i18n/index.js";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { emitEvent as emitHostEvent } from "../../boot/types.js";
import { PluginDeploymentDeniedError } from "../../plugins/deployment-guard.js";
import { compileConfigSchemaValidator, findInvalidConfigOption, listSecretKeys, stripSecretFields } from "../../plugins/config-schema.js";
import { shouldBlockPluginSecretRead, validateApiKeyLikeSecretValue } from "../../plugins/secret-shape.js";
import { emitPluginConfigChange, SECRET_REDACTED_SENTINEL } from "../../plugins/config-change-bus.js";
import { latestBootstrapStatus } from "../../boot/bootstrap-status.js";
import { isE2eTestRuntime } from "../../boot/dev-flags.js";
import {
  IPC_NOTIFICATION_CLICKED,
  NOTIFICATION_KINDS,
  type NotificationContextRef,
  type NotificationKind,
} from "../../main/notification-service.js";
import { validateHostRendererSender, UNAUTHORIZED_FRAME, auditUnauthorized, admitHostRendererSender } from "../gated.js";
import { CHANNELS } from "../../contract/app-contract.js";
import { registerPluginDirectoryReadGrants } from "./plugin-directory-read-grants-handler.js";
import type { IpcDeps } from "../types.js";
import { sendToWindow } from "../safe-send.js";
import { createCoreChannels, createCoreCommands } from "../core-command.js";
import { announceExtensionChange } from "../extension-changes.js";
import { loopbackRequest } from "../../core-protocol/loopback-method.js";
import { createLogger } from "../../lib/logger.js";
import {
  cloneThemePayload,
  getLastThemePayload,
  recordValidatedTheme,
  resetLastThemePayloadForTests,
  validateThemePayload,
  type SafeThemePayload,
} from "../../shared/host-theme-replay.js";
import {
  installMcpAppPartitionPolicy,
} from "../../main/html-preview-partition.js";
import { createMcpAppProxySession, disposeMcpAppProxySession } from "../../main/mcp-app-protocol.js";
import { resolveMcpUiBackend } from "../../mcp/mcp-ui-backend-resolver.js";
import {
  createExternalToolCallSource,
  createLoopbackToolCallSource,
} from "../../mcp/mcp-ui-tool-call.js";
import type { McpAuthErrorCode, McpServerConfig, McpSettingsRouteChange, McpUiResourceBundle, McpUiToolCallOutcome } from "../../mcp/types.js";

/** A settings-row id for a plugin-bundled server that is not running (see `bundledConfigId`). */
function isBundledMcpConfigId(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1024) return false;
  try { return parseBundledConfigId(value) !== null; }
  catch { return false; }
}

/** Authorization outcomes the renderer may see; anything else collapses to a generic failure. */
const MCP_AUTH_ERROR_CODES: ReadonlySet<McpAuthErrorCode> = new Set<McpAuthErrorCode>([
  "mcp-auth-device-unsupported", "mcp-auth-device-headless", "mcp-auth-device-denied",
  "mcp-auth-device-expired", "mcp-auth-device-canceled", "mcp-auth-dpop-unsupported", "mcp-auth-dpop-failed",
  "mcp-auth-required", "mcp-auth-failed", "mcp-auth-storage-unavailable",
  "mcp-auth-storage-unreadable", "mcp-auth-registration-unsupported", "mcp-auth-resource-mismatch",
  "mcp-auth-index-unreadable",
]);
import type { ClaudeDesktopImportFailure } from "../../mcp/claude-desktop-import.js";
import { parseUiMessageIntent, type McpUiMessageOutcome } from "../../mcp/mcp-ui-message.js";
import { parseMcpAppDownload, type McpUiDownloadOutcome } from "../../mcp/mcp-app-download.js";
import type { McpUiModelContextOutcome } from "../../mcp/mcp-app-model-context.js";
import { appMessageSource, formatAppMessageEnvelope, isAppMessageOrigin } from "../../shared/mcp-app-message-source.js";
import { formatStagedEnvelope, stagedOriginFor } from "../../shared/staged-origins.js";
import { renderMcpPrompt } from "../../mcp/mcp-prompt-render.js";
import { renderResourceAttachment } from "../../mcp/mcp-resource-attachment.js";
import { isUsableResourceUri } from "../../shared/mcp-resource-bounds.js";
import {
  isUsableResourceUriTemplate,
  isUsableTemplateVariableName,
  MCP_RESOURCE_TEMPLATE_MAX_VARIABLES,
  MCP_RESOURCE_TEMPLATE_VALUE_MAX_CHARS,
} from "../../shared/mcp-resource-template-bounds.js";
import { isUsableMcpServerId } from "../../shared/mcp-app-partition.js";
import { maskSensitiveData } from "../../shared/dlp.js";
import { parseBundledConfigId } from "../../mcp/bundled-credential.js";
import {
  isUsablePromptName,
  MCP_PROMPT_ARG_NAME_MAX_CHARS,
  MCP_PROMPT_ARG_VALUE_MAX_CHARS,
  MCP_PROMPT_NAME_MAX_CHARS,
} from "../../shared/mcp-prompt-bounds.js";
// App-message staging shares the plugin proposal rate limiter and overlay channel.
import {
  deriveOverlaySummaryForDisplay,
  triggerConversationRateLimiter,
  userPromptRateLimiter,
} from "../../boot/steps/plugin-runtime/trigger-gate.js";
import { OVERLAY_V1 } from "../../shared/ipc-channels.js";
import {
  drainPluginInstallLockOperations,
  withPluginInstallLock,
} from "../../plugins/install-lifecycle.js";
import { shouldRestartAfterPluginConfigWrite } from "../../plugins/config-restart-policy.js";
import {
  ensurePluginStateReadyForInstall,
  uninstallPluginWithLifecycle,
} from "../../plugins/uninstall-lifecycle.js";
import {
  handlePluginBundleE2eSnapshot,
  handlePluginCards,
} from "../handlers/plugins.js";
const log = createLogger("ave");

export {
  getLastThemePayload,
  recordValidatedTheme,
  validateThemePayload,
};
export type { SafeThemePayload };

function pluginConfigError(
  error: string,
  message: string,
): { ok: false; error: string; message: string } {
  return { ok: false, error, message };
}

// Report only refusals recorded by this restart; older failures cannot explain a newer attempt.
function runtimeReloadFailureMessage(
  pluginRuntime: Pick<IpcDeps["pluginRuntime"], "listPluginCards">,
  pluginId: string,
  saved: "config" | "secret",
  result: string | undefined,
  attemptedAt: string,
): string {
  const prefix = saved === "config" ? "Plugin config saved" : "Plugin secret saved";
  const refusal = pluginRuntime.listPluginCards()
    .find((card) => card.id === pluginId || card.installAliases?.includes(pluginId))
    ?.lastAttemptRefusal;
  if (result === "failed" && refusal?.attempt === "restart" && refusal.at >= attemptedAt) {
    // The refusal's message can hold text from the extension, which may already have read the new secret.
    return `${prefix} but runtime reload refused: ${saved === "secret" ? refusal.kind : refusal.message}`;
  }
  return `${prefix} but runtime reload returned ${result ?? "not-loaded"}`;
}

function asPlainRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function sanitizeNotificationContextRef(value: unknown): NotificationContextRef | undefined {
  const input = asPlainRecord(value);
  const contextRef: NotificationContextRef = {};
  for (const key of ["sessionId", "routineId", "questionId", "approvalId"] as const) {
    const candidate = input[key];
    if (typeof candidate === "string" && candidate.length > 0) {
      contextRef[key] = candidate.slice(0, 256);
    }
  }
  return Object.keys(contextRef).length > 0 ? contextRef : undefined;
}

function isMcpRouteChange(value: unknown): value is McpSettingsRouteChange {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "mode")) return false;
  const { mode, image, reviewId, access, accessRevision } = value as Record<string, unknown>;
  if (mode === "inherit") return Object.keys(value).length === 1;
  if (mode === "on") return Object.keys(value).length === 1 || (Object.keys(value).length === 3
    && isMcpAccessScope(access) && typeof accessRevision === "string" && /^[a-f0-9]{64}$/u.test(accessRevision));
  return mode === "off" && Object.keys(value).length === 3 && typeof reviewId === "string" && typeof image === "string" && /^[a-f0-9]{64}$/u.test(image);
}

const GESTURE_REQUIRED = "user-keyboard-required: A native user gesture is required";

function mcpServerLogId(serverId: unknown): string | undefined {
  return isUsableMcpServerId(serverId) && maskSensitiveData(serverId).detections.length === 0 ? serverId : undefined;
}

// Plugin callbacks may throw non-Error values; normalize them for logging.
function errMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

function validateSecretConfigValue(
  pluginId: string,
  key: string,
  value: string,
): { ok: false; error: string; message: string } | null {
  if (validateApiKeyLikeSecretValue({ key, value })) {
    return pluginConfigError(
      "plugin-config-secret-invalid-value",
      `Plugin '${pluginId}' secret field '${key}' looks like an endpoint URL. Save endpoint URLs in the matching URL/baseUrl field, not in the API key field.`,
    );
  }
  return null;
}
// Publish validated theme state for host-owned chrome only. App views receive standard host context.
export function publishHostThemeChanged(safe: SafeThemePayload): void {
  emitHostEvent("host.theme.changed", cloneThemePayload(safe));
}

export function __resetLastThemePayloadForTests(): void {
  resetLastThemePayloadForTests();
}

// Share install-state preparation and cleanup between IPC and marketplace lifecycles.
export function pluginLifecycleServices(deps: IpcDeps) {
  const retirement = createPluginRetirementPort({
    settings: deps.settingsService,
    marketplace: deps.pluginMarketplace,
    wildcard: () => deps.pluginRuntime.getWildcardConfigOverride(),
    appVersion: getAveAppVersion,
  });
  const {
    pluginRuntime,
    pluginMarketplace,
    settingsService,
    pluginPaths,
    pluginWindows,
    listPluginAuthPartitionsService,
    forgetPluginAuthPartitionsService,
  } = deps;
  const requireCleanupServices = () => {
    if (
      !pluginPaths
      || !pluginWindows
      || !listPluginAuthPartitionsService
      || !forgetPluginAuthPartitionsService
    ) {
      throw new Error("plugin lifecycle cleanup services are not fully wired");
    }
    return {
      pluginPaths,
      pluginWindows,
      listPluginAuthPartitionsService,
      forgetPluginAuthPartitionsService,
    };
  };
  const ensureInstallStateReady = (pluginId: string) => {
    const cleanupServices = requireCleanupServices();
    return ensurePluginStateReadyForInstall(pluginId, {
      pluginMarketplace,
      pluginRuntime,
      settingsService,
      retirement,
      ...cleanupServices,
      drainPluginInstallLockOperationsService:
        drainPluginInstallLockOperations,
      emitHostEvent,
      log,
    });
  };
  /** Uninstall through the runtime generation barrier with journaled cleanup (see the uninstall handler). */
  const uninstall = (pluginId: string, retain?: PluginConfigRetention) =>
    uninstallPluginWithLifecycle(pluginId, {
      pluginMarketplace,
      pluginRuntime,
      settingsService,
      ...requireCleanupServices(),
      retirement,
      drainPluginInstallLockOperationsService:
        drainPluginInstallLockOperations,
      emitHostEvent,
      // Its MCP sign-ins go the moment the registry stops naming it, whatever is reinstalled under the same id later.
      onRegistryRemovalCommitted: (removed) => {
        deps.pluginBundleLifecycle?.mcpTrust?.clearAccess(removed);
        void deps.mcpManager.reconcileBundledCredentials("plugin", { removed });
        // A reinstall under the same id, from any source, asks again.
        deps.pluginBackgroundEffects?.revoke(removed);
      },
      log,
    }, retain);
  return { ensureInstallStateReady, uninstall, retirement };
}

/**
 * Uninstall a plugin and tell every window how it went, as Settings › Plugins does. Marketplace state is removed inside the
 * generation barrier before journaled config, secret, and auth cleanup. A failure is broadcast, then thrown.
 */
export async function uninstallPluginAndBroadcast(
  deps: IpcDeps,
  pluginId: string,
  uninstall = pluginLifecycleServices(deps).uninstall,
) {
  const broadcastUninstallResult = (payload: { slug: string; success: boolean; error?: string }) => {
    announceExtensionChange(deps, { change: "uninstalled", payload }, log);
  };
  try {
    const result = await uninstall(pluginId);
    broadcastUninstallResult({ slug: pluginId, success: true });
    return result;
  } catch (err) {
    const message = (err as Error).message ?? "uninstall failed";
    broadcastUninstallResult({ slug: pluginId, success: false, error: message });
    throw err;
  }
}

/** Turn a plugin on or off. Disable drains the generation; re-enable verifies installed bytes before publishing a live pointer. */
export async function setPluginEnabledState(deps: IpcDeps, pluginId: unknown, enabled: unknown) {
  if (typeof pluginId !== "string" || pluginId.length === 0) {
    return pluginConfigError("invalid-plugin-id", "pluginId must be a non-empty string");
  }
  if (typeof enabled !== "boolean") {
    return pluginConfigError("invalid-enabled", "enabled must be a boolean");
  }
  try {
    await deps.pluginRuntime.setPluginEnabled(pluginId, enabled);
  } catch (err) {
    const message = errMessage(err);
    if (err instanceof PluginDeploymentDeniedError) {
      log.warn(`plugin enabled-state change denied (${pluginId}): %s`, message);
      return pluginConfigError(
        "disable-not-permitted",
        t("mainDialog.pluginDisableNotPermitted"),
      );
    }
    if (message.startsWith("Plugin not found")) {
      return pluginConfigError("no-such-plugin", `unknown plugin: ${pluginId}`);
    }
    if ((err as { code?: unknown }).code === "plugin-enable-deferred") {
      log.info(`plugin enabled-state change waits (${pluginId}): %s`, message);
      return pluginConfigError("enable-deferred", t("mainDialog.pluginEnableDeferred"));
    }
    log.error(`plugin enabled-state change failed (${pluginId}): %s`, message);
    return pluginConfigError("toggle-failed", "plugin enabled state could not be changed");
  }
  return { ok: true, pluginId, enabled } as const;
}

export function registerPluginsHandlers(deps: IpcDeps, revokeLocalComponent?: LocalContent["revokeComponent"]): void {
  registerPluginDirectoryReadGrants(deps);
  const {
    pluginRuntime,
    settingsService,
    getMainWindow,
  } = deps;
  const commands = createCoreCommands();
  const { command } = commands;
  const { handleCall } = createCoreChannels(commands);
  // A plugin's answer may be larger than one bounded frame.
  const { command: largeCommand } = createCoreCommands(loopbackRequest);
  pluginRuntime.subscribePluginStateChange((pluginId, enabled) => {
    emitHostEvent("plugin.enabled-changed", { pluginId, enabled });
    announceExtensionChange(deps, { change: "enabled", payload: { pluginId, enabled } }, log);
  });
  const { uninstall: uninstallPlugin } = pluginLifecycleServices(deps);
  // Retain bootstrap status for windows that miss events while the splash document is loaded.
  ipcMain.handle(CHANNELS.bootstrap.statusGet, (e) => {
    if (!admitHostRendererSender(e, CHANNELS.bootstrap.statusGet)) return null;
    return latestBootstrapStatus();
  });

  handleCall(CHANNELS.plugins.uninstall, ["pluginId"],
    ({ pluginId }: { pluginId: string }) => uninstallPluginAndBroadcast(deps, pluginId, uninstallPlugin));

  handleCall(CHANNELS.plugins.setEnabled, ["pluginId", "enabled"],
    ({ pluginId, enabled }: { pluginId: unknown; enabled: unknown }) => setPluginEnabledState(deps, pluginId, enabled));

  handleCall(CHANNELS.plugins.retryStart, ["pluginId"], async ({ pluginId }: { pluginId: unknown }) => {
    if (typeof pluginId !== "string" || !pluginId) return { ok: false, error: "invalid-plugin-id" };
    try {
      return { ok: true, status: await pluginRuntime.retryStartPlugin(pluginId) };
    } catch (error) {
      const code = (error as { code?: string })?.code;
      return {
        ok: false,
        error: code === "plugin-lifecycle-quarantined" || code === "plugin-retry-unavailable"
          ? code
          : "plugin-start-failed",
      };
    }
  });

  handleCall(CHANNELS.plugins.uiList, [], () => pluginRuntime.listUiExtensions());

  handleCall(CHANNELS.plugins.cards, [], () => handlePluginCards(deps));

  handleCall(CHANNELS.plugins.contributionTrustList, ["pluginId"], ({ pluginId }: { pluginId?: unknown }) => {
    if (pluginId !== undefined && (typeof pluginId !== "string" || pluginId.length === 0)) {
      return { ok: false, error: "invalid-plugin-id" };
    }
    const lifecycle = deps.pluginBundleLifecycle;
    if (!lifecycle) return { ok: false, error: "plugin-bundle-lifecycle-unavailable" };
    return {
      ok: true,
      rows: lifecycle.listContributionTrust(pluginId as string | undefined),
    };
  });

  handleCall(CHANNELS.plugins.contributionTrustSet, ["input"], async ({ input }: { input: unknown }) => {
    const value = asPlainRecord(input);
    const pluginId = value.pluginId;
    const localId = value.localId;
    const kind = value.kind;
    const approved = value.approved;
    if (
      typeof pluginId !== "string" || !pluginId ||
      typeof localId !== "string" || !localId ||
      (kind !== "hook" && kind !== "mcpServer") ||
      typeof approved !== "boolean"
    ) {
      return { ok: false, error: "invalid-contribution-trust-request" };
    }
    // Approval binds the reviewed generation and digest; revocation only narrows trust.
    const generationId = value.generationId;
    const approvalDigest = value.approvalDigest;
    const sha256 = /^[a-f0-9]{64}$/u;
    if (approved
      ? typeof generationId !== "string" || !sha256.test(generationId) || !(approvalDigest === null || (typeof approvalDigest === "string" && sha256.test(approvalDigest)))
      : generationId !== undefined || approvalDigest !== undefined) {
      return { ok: false, error: "invalid-contribution-trust-request" };
    }
    const local = pluginId.startsWith(LOCAL_AGENT_PLUGIN_OWNER_PREFIX);
    if (local && approved) return { ok: false, error: "invalid-contribution-trust-request" };
    const lifecycle = deps.pluginBundleLifecycle;
    try {
      if (local) {
        if (!revokeLocalComponent) return { ok: false, error: "contribution-trust-update-failed" };
        await revokeLocalComponent(pluginId, kind, localId);
        return { ok: true, pluginId, localId, kind, approved };
      }
      if (!lifecycle) return { ok: false, error: "plugin-bundle-lifecycle-unavailable" };
      const binding = approved ? { generationId: generationId as string, approvalDigest: approvalDigest as string | null } : null;
      if (kind === "hook") {
        if (binding) await lifecycle.approveHook(pluginId, localId, binding);
        else await lifecycle.revokeHook(pluginId, localId);
      } else if (binding) {
        await lifecycle.approveMcpServer(pluginId, localId, binding);
      } else {
        await lifecycle.revokeMcpServer(pluginId, localId);
      }
      return { ok: true, pluginId, localId, kind, approved };
    } catch (error) {
      if (error instanceof ContributionTrustReviewStaleError) return { ok: false, error: "contribution-trust-review-stale", message: errMessage(error) };
      return { ok: false, error: "contribution-trust-update-failed", message: errMessage(error) };
    }
  });

  handleCall(CHANNELS.plugins.backgroundEffectsGet, ["pluginId"], async ({ pluginId }: { pluginId: unknown }) => {
    if (typeof pluginId !== "string" || pluginId.length === 0) return { ok: false, error: "invalid-plugin-id" };
    const manifest = deps.pluginRuntime.getPluginManifest(pluginId);
    if (!manifest) return { ok: false, error: "no-such-plugin" };
    const store = deps.pluginBackgroundEffects;
    const subject = await store?.currentSubject(pluginId);
    if (!store || !subject) return { ok: false, error: "background-effects-unavailable" };
    return {
      ok: true, pluginId, name: manifest.name,
      reviewSha256: subject.declared && subject.source !== null ? store.reviewSha256(subject) : null,
      declared: subject.declared,
      approved: store.isApproved(subject),
      effects: subject.effects,
    };
  });

  // The renderer names the review it showed; approval binds only if the running plugin's source and scope still match it.
  handleCall(CHANNELS.plugins.backgroundEffectsApprove, ["input"], async ({ input }: { input: unknown }) => {
    const { pluginId, reviewSha256 } = asPlainRecord(input);
    if (typeof pluginId !== "string" || !pluginId || typeof reviewSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(reviewSha256)) {
      return { ok: false, error: "invalid-background-effects-request" };
    }
    const manifest = deps.pluginRuntime.getPluginManifest(pluginId);
    if (!manifest) return { ok: false, error: "no-such-plugin" };
    const store = deps.pluginBackgroundEffects;
    const subject = await store?.currentSubject(pluginId);
    if (!store || !subject) return { ok: false, error: "background-effects-unavailable" };
    if (store.reviewSha256(subject) !== reviewSha256) return { ok: false, error: "background-effects-review-stale" };
    // A second Allow (another window, the Review row) saves nothing new and must not restart the plugin again.
    const wasApproved = store.isApproved(subject);
    try {
      store.approve(subject);
    } catch (error) {
      log.error(`background effect approval failed (${pluginId}): %s`, errMessage(error));
      return { ok: false, error: "background-effects-update-failed" };
    }
    if (wasApproved || !deps.pluginRuntime.isPluginEnabled(pluginId)) return { ok: true, pluginId, reviewSha256 };
    // The card only shows once the plugin runs, so its startup work was already denied; restart it to run inside the approved scope.
    // Not awaited: a restart also waits for the plugin's startup work. Both failures (a local build, a queued all-plugin
    // mutation) repeat on retry, so the approval stays for the next start and a notice says so. A "deferred" restart runs
    // detached in the runtime once its lease is released; its later failure is only logged there.
    const name = manifest.name ?? pluginId;
    void Promise.resolve()
      .then(() => deps.pluginRuntime.restartPlugin(pluginId, { skipPreparation: true }))
      .then((result) => result !== "failed", (error: unknown) => {
        log.warn(`restart after background effect approval failed (${pluginId}): %s`, errMessage(error));
        return false;
      })
      .then((restarted) => {
        if (restarted) return;
        log.warn(`restart after background effect approval did not run (${pluginId})`);
        deps.notificationService?.fire({
          kind: "plugin",
          title: t("pluginBackgroundEffectsNotice.restartFailedTitle", { name }),
          body: t("pluginBackgroundEffectsNotice.restartFailedBody"),
        });
      });
    return { ok: true, pluginId, reviewSha256 };
  });

  // Boot starts installed plugins with no runtime event, so the first interactive launch lists every unapproved one at once.
  // The first window that lists the card holds it until that window goes away, so a second window shows no copy.
  let upgradeHolder: WebContents | undefined;
  const upgradeOwed = command("plugins.upgradeReviewOwed", () => deps.pluginBackgroundEffects?.upgradeReviewOwed());
  ipcMain.handle(CHANNELS.plugins.backgroundEffectsUpgradeGet, async (e) => {
    if (!admitHostRendererSender(e, CHANNELS.plugins.backgroundEffectsUpgradeGet)) return UNAUTHORIZED_FRAME;
    const owed = await upgradeOwed({});
    if (owed === undefined) return { ok: false, error: "background-effects-unavailable" };
    if (!owed) return { ok: true, reviews: [] };
    if (upgradeHolder && upgradeHolder.id !== e.sender.id && !upgradeHolder.isDestroyed()) {
      return { ok: false, error: "background-effects-upgrade-elsewhere" };
    }
    upgradeHolder = e.sender;
    return upgradeReviews({});
  });
  const upgradeReviews = command(CHANNELS.plugins.backgroundEffectsUpgradeGet, async () => {
    const store = deps.pluginBackgroundEffects;
    if (!store) return { ok: false, error: "background-effects-unavailable" };
    const reviews = [];
    // A plugin whose subject cannot be read is not known to need no card, so the renderer must not answer this list.
    let incomplete = false;
    for (const pluginId of deps.pluginRuntime.listPluginIds()) {
      const manifest = deps.pluginRuntime.getPluginManifest(pluginId);
      if (!manifest || !deps.pluginRuntime.isPluginEnabled(pluginId)) continue;
      const subject = await store.currentSubject(pluginId).catch(() => null);
      if (!subject) {
        incomplete = true;
        continue;
      }
      if (!subject.declared || store.isApproved(subject)) continue;
      reviews.push({
        pluginId, name: manifest.name,
        reviewSha256: subject.source === null ? null : store.reviewSha256(subject),
        effects: subject.effects,
      });
    }
    return { ok: true, reviews, ...(incomplete ? { incomplete: true } : {}) };
  });

  handleCall(CHANNELS.plugins.backgroundEffectsUpgradeDone, [], () => {
    const store = deps.pluginBackgroundEffects;
    if (!store) return { ok: false, error: "background-effects-unavailable" };
    store.finishUpgradeReview();
    return { ok: true };
  });

  handleCall(CHANNELS.runtime.counts, [], () => {
    return {
      // Count model-visible tools; registry size also includes app-only and auth tools.
      tools: deps.toolRegistry.getModelVisibleTools().length,
      plugins: pluginRuntime.listPluginIds().length,
      mcps: deps.mcpManager.listServers().filter((s) => s.status === "connected").length,
    };
  });

  handleCall(CHANNELS.agents.list, [], async () => {
    const agents = (await deps.agentProfileStore?.list(deps.conversationLoop?.getSessionProjectRoot?.() ?? undefined) ?? []).map((agent) => ({
      name: agent.name,
      description: agent.description,
      sourceTools: agent.sourceTools,
      triggers: agent.triggers,
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.mode ? { mode: agent.mode } : {}),
    }));
    return { agents };
  });

  handleCall(CHANNELS.skills.list, [], async () => {
    const skills = deps.skillStore?.listCatalogSync(deps.conversationLoop?.getSessionProjectRoot?.() ?? undefined) ?? [];
    return { skills };
  });

  const configTarget = (pluginId: string) => {
    const capture = pluginRuntime.getRuntimeGenerationProjection(pluginId)?.localCapture?.capture;
    const slot = capture ? localExtensionPrincipal(capture.receipt.sourceBinding) : pluginId;
    const sourceToken: PluginConfigSourceToken = capture ? `local:${slot}` : "installed";
    return {
      manifest: pluginRuntime.getPluginManifest(pluginId),
      slot,
      sourceToken,
      local: capture !== undefined,
    };
  };
  const sourceChanged = () => pluginConfigError(PLUGIN_CONFIG_SOURCE_CHANGED, "Extension source changed before saving settings.");
  const resolveConfigPluginId = (pluginId: string) => pluginRuntime.resolvePluginId(sanitizePluginConfigPluginId(pluginId));

  handleCall(CHANNELS.plugins.configGet, ["pluginId"], ({ pluginId }: { pluginId: string }) => {
    try {
      const { manifest, slot, sourceToken } = configTarget(resolveConfigPluginId(pluginId));
      return {
        ok: true as const,
        // An update can turn a saved option into a secret; its old plain value stays in the core.
        config: stripSecretFields(manifest?.configSchema, settingsService.getPluginConfig(slot)),
        schema: manifest?.configSchema ?? null,
        sourceToken,
      };
    } catch (err) {
      return pluginConfigError("invalid-plugin-config-request", (err as Error).message);
    }
  });

  handleCall(CHANNELS.plugins.configSet, ["pluginId", "sourceToken", "config"], async ({ pluginId, sourceToken, config }: { pluginId: string; sourceToken: unknown; config: unknown }) => {
    try {
      const canonicalId = resolveConfigPluginId(pluginId);
      const persisted = await withPluginInstallLock(canonicalId, async () => {
        const { manifest, slot, local, sourceToken: selectedSource } = configTarget(canonicalId);
        if (sourceToken !== selectedSource) return sourceChanged();
        if (!manifest) {
          throw new Error(`Plugin not found: ${pluginId}`);
        }
        const schema = manifest.configSchema;
        if (!config || typeof config !== "object" || Array.isArray(config)) {
          throw new Error("Plugin configuration must be an object.");
        }
        const stripped = stripSecretFields(schema, asPlainRecord(config));
        if (schema) {
          const secretKeys = listSecretKeys(schema);
          for (const key of schema.required ?? []) {
            if (!secretKeys.has(key)) continue;
            const storageKey = `plugin.${slot}.${key}`;
            const present = local ? await settingsService.getEncryptedSecret(storageKey) !== null
              : await settingsService.hasStoredSecret(storageKey);
            if (!present) {
              return pluginConfigError("plugin-config-secret-required", "Required secret must be stored before saving configuration.");
            }
          }
          const invalidOption = findInvalidConfigOption(schema, stripped);
          if (invalidOption) {
            return {
              ...pluginConfigError("plugin-config-save-failed", `Option '${invalidOption.key}' does not match the extension's schema.`),
              invalidOption,
            };
          }
        }
        const previous = settingsService.getPluginConfig(slot) ?? {};
        const savedConfig = await settingsService.setPluginConfig(slot, stripped);
        pluginRuntime.setConfigOverride(slot, savedConfig);
        const observed = new Set<string>([
          ...Object.keys(savedConfig ?? {}),
          ...Object.keys(previous ?? {}),
        ]);
        for (const k of observed) {
          emitPluginConfigChange(slot, k, savedConfig?.[k]);
        }
        return { manifest, savedConfig, local };
      });
      if ("ok" in persisted) return persisted;
      const stored = { ok: true as const, config: persisted.savedConfig };
      if (persisted.local) return stored;
      // The values are stored from here on, so a restart that does not happen is reported beside them, never as a failed save.
      try {
        // Host config writes may restart safely; see plugins/config-restart-policy.ts.
        if (pluginRuntime.getPluginManifest(canonicalId) !== persisted.manifest) {
          throw new Error(`Plugin instance changed before config reload: ${pluginId}`);
        }
        const restartAttemptedAt = new Date().toISOString();
        const restartResult = await pluginRuntime.restartPlugin(
          canonicalId,
          { skipPreparation: true },
        );
        if (restartResult !== "started") {
          throw new Error(runtimeReloadFailureMessage(pluginRuntime, canonicalId, "config", restartResult, restartAttemptedAt));
        }
      } catch (err) {
        const restartError = errMessage(err);
        log.warn(`plugin did not restart after its config save (${canonicalId}): %s`, restartError);
        return { ...stored, restartError };
      }
      return stored;
    } catch (err) {
      return pluginConfigError("plugin-config-save-failed", (err as Error).message);
    }
  });

  handleCall(CHANNELS.plugins.configSchemaGet, ["pluginId"], ({ pluginId }: { pluginId: string }) => {
    try {
      const { manifest, sourceToken } = configTarget(resolveConfigPluginId(pluginId));
      return { ok: true as const, schema: manifest?.configSchema ?? null, sourceToken };
    } catch (err) {
      return pluginConfigError("plugin-config-schema-load-failed", (err as Error).message);
    }
  });

  handleCall(CHANNELS.plugins.configSecretSet, ["pluginId", "sourceToken", "key", "value"], async ({ pluginId, sourceToken, key, value }: { pluginId: string; sourceToken: unknown; key: string; value: string }) => {
    try {
      const safePluginId = pluginId.trim();
      if (!/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(safePluginId)) {
        return pluginConfigError("plugin-config-secret-invalid-plugin-id", `Invalid pluginId: ${pluginId}`);
      }
      const canonicalId = resolveConfigPluginId(safePluginId);
      const persisted = await withPluginInstallLock(canonicalId, async () => {
        const { manifest, slot, local, sourceToken: selectedSource } = configTarget(canonicalId);
        if (sourceToken !== selectedSource) return sourceChanged();
        if (typeof value !== "string") {
          return pluginConfigError("plugin-config-secret-invalid-value", "Secret value must be a string.");
        }
        const validationError = validateSecretConfigValue(safePluginId, key, value);
        if (validationError) return validationError;
        const prop = manifest?.configSchema?.properties?.[key];
        if (!prop || prop.type !== "string" || prop.format !== "secret") {
          return pluginConfigError(
            "plugin-config-secret-invalid-key",
            `Plugin '${safePluginId}' configSchema does not declare a secret field '${key}'.`,
          );
        }
        const storageKey = `plugin.${slot}.${key}`;
        if (value === "") {
          if (manifest?.configSchema?.required?.includes(key)) {
            return pluginConfigError("plugin-config-secret-required", "Required secret cannot be deleted.");
          }
          await settingsService.deleteSecret(storageKey);
        } else {
          const validator = compileConfigSchemaValidator({ properties: { [key]: prop }, required: [key] });
          if (!validator?.({ [key]: value })) {
            throw new Error("Secret value does not match its schema.");
          }
          if (local) await settingsService.setSecret(storageKey, value, { requireEncrypted: true });
          else await settingsService.setSecret(storageKey, value);
        }
        const current = settingsService.getPluginConfig(slot) ?? {};
        // An update can mark an existing plaintext key secret, leaving a cleartext copy to remove.
        let mutatedCleartextConfig = false;
        if (key in current) {
          const next = { ...current };
          delete next[key];
          await settingsService.setPluginConfig(slot, next);
          pluginRuntime.setConfigOverride(slot, next);
          mutatedCleartextConfig = true;
        }
        emitPluginConfigChange(slot, key, SECRET_REDACTED_SENTINEL);
        return { ok: true as const, manifest, mutatedCleartextConfig, local };
      });
      if (!persisted.ok) return persisted;
      if (persisted.local || !persisted.mutatedCleartextConfig) return { ok: true as const };
      // Removing a cleartext secret invalidates the plugin's start-time config snapshot.
      if (
        !shouldRestartAfterPluginConfigWrite({
          mutatedCleartextConfig: true,
          restartUnsafe: false,
        })
      ) {
        return persisted;
      }
      // The secret is stored from here on, as in configSet. A thrown error is not passed on: its text can come from the extension.
      let restartError: string | undefined;
      if (pluginRuntime.getPluginManifest(canonicalId) !== persisted.manifest) {
        restartError = "Plugin instance changed before secret reload";
      } else {
        const restartAttemptedAt = new Date().toISOString();
        try {
          const restartResult = await pluginRuntime.restartPlugin(
            canonicalId,
            { skipPreparation: true },
          );
          if (restartResult !== "started") {
            restartError = runtimeReloadFailureMessage(pluginRuntime, canonicalId, "secret", restartResult, restartAttemptedAt);
          }
        } catch {
          restartError = "Plugin secret saved but runtime reload ended with an error";
        }
      }
      if (restartError === undefined) return { ok: true as const };
      log.warn(`plugin did not restart after its secret save (${canonicalId}): %s`, restartError);
      return { ok: true as const, restartError };
    } catch (err) {
      return pluginConfigError("plugin-config-secret-save-failed", (err as Error).message);
    }
  });

  handleCall(CHANNELS.plugins.configSecretListKeys, ["pluginId"], async ({ pluginId }: { pluginId: string }) => {
    try {
      const { manifest, slot, local, sourceToken } = configTarget(resolveConfigPluginId(pluginId));
      const schema = manifest?.configSchema;
      if (!schema?.properties) return { ok: true as const, keys: [] as string[], sourceToken };
      const presentKeys: string[] = [];
      for (const key of Object.keys(schema.properties)) {
        const prop = schema.properties[key];
        if (prop?.type === "string" && prop.format === "secret") {
          const storageKey = `plugin.${slot}.${key}`;
          const stored = local ? await settingsService.getEncryptedSecret(storageKey) : await settingsService.getSecret(storageKey);
          if (stored !== null && !shouldBlockPluginSecretRead({ pluginId: slot, storageKey, value: stored })) {
            presentKeys.push(key);
          }
        }
      }
      return { ok: true as const, keys: presentKeys, sourceToken };
    } catch (err) {
      return pluginConfigError("plugin-config-secret-list-failed", (err as Error).message);
    }
  });

  handleCall(CHANNELS.plugins.perfStats, [], () => {
    return pluginRuntime.getPerfStats();
  });

  const callPlugin = largeCommand(CHANNELS.plugins.call, ({ method, payload, ...options }: {
    method: string; payload?: unknown; userAction: boolean; appSessionId: string; operationGrantToken?: string;
  }) => pluginRuntime.callFromUi(method, payload, options));
  ipcMain.handle(CHANNELS.plugins.call, (
    e,
    method: string,
    payload?: unknown,
    options?: { userAction?: boolean; operationGrantToken?: string },
  ) => {
    if (!admitHostRendererSender(e, CHANNELS.plugins.call)) return UNAUTHORIZED_FRAME;
    return callPlugin({
      method,
      payload,
      userAction: options?.userAction === true,
      // Renderer cannot choose the authority-bearing session identity.
      appSessionId: `plugin-ui:${e.sender?.id ?? `${e.processId}:${e.frameId}`}`,
      ...(typeof options?.operationGrantToken === "string"
        ? { operationGrantToken: options.operationGrantToken }
        : {}),
    });
  });

  handleCall(CHANNELS.plugins.e2eBundleSnapshot, ["pluginId", "skillLocalId", "hookProbeToolName"],
    ({ pluginId, skillLocalId, hookProbeToolName }: { pluginId: unknown; skillLocalId: unknown; hookProbeToolName: unknown }) => isE2eTestRuntime()
      ? handlePluginBundleE2eSnapshot(deps, pluginId, skillLocalId, hookProbeToolName)
      : { ok: false as const, error: "production-disabled" });

  const setApiKeyRateBucket = new Map<string, { count: number; windowStart: number }>();
  const SET_API_KEY_MAX_CALLS = 5;
  const SET_API_KEY_WINDOW_MS = 60_000;

  function checkSetApiKeyRateLimit(serverId: string): boolean {
    // Wall-clock rollback can leave windowStart in the future and lock the bucket until time catches up.
    const now = Date.now();
    // Above the map threshold, evict expired windows to bound abandoned rate-limit entries.
    if (setApiKeyRateBucket.size > 64) {
      for (const [k, b] of setApiKeyRateBucket) {
        if (now - b.windowStart >= SET_API_KEY_WINDOW_MS) {
          setApiKeyRateBucket.delete(k);
        }
      }
    }
    const bucket = setApiKeyRateBucket.get(serverId);
    if (!bucket || now - bucket.windowStart >= SET_API_KEY_WINDOW_MS) {
      setApiKeyRateBucket.set(serverId, { count: 1, windowStart: now });
      return true;
    }
    if (bucket.count >= SET_API_KEY_MAX_CALLS) {
      return false;
    }
    bucket.count += 1;
    return true;
  }

  // Rendering and tool calls share one loopback-first backend resolver so server ownership cannot diverge.
  const mcpUiSources = {
    loopback: {
      has: (serverId: string) => deps.pluginLoopbackManager.has(serverId),
      assertCardGeneration: (serverId: string, generationId: string) =>
        deps.pluginLoopbackManager.assertCardGeneration(serverId, generationId),
      readUiResource: (serverId: string, uri: string) =>
        deps.pluginLoopbackManager.readUiResource(serverId, uri),
      ...createLoopbackToolCallSource({
        runtime: pluginRuntime,
        findTool: (name) => deps.toolRegistry.findByName(name),
      }),
    },
    mcpManager: {
      readUiResource: (serverId: string, uri: string) => deps.mcpManager.readUiResource(serverId, uri),
      ...createExternalToolCallSource({
        namespacedToolName: (serverId, toolName) => deps.mcpManager.namespacedToolName(serverId, toolName),
        findTool: (name) => deps.toolRegistry.findByName(name),
        // Resolve the tool executor per call; boot installs it after IPC registration.
        getInvoker: () => deps.getPluginToolInvoker(),
      }),
    },
  };

  handleCall(CHANNELS.mcp.servers, [], () => deps.mcpManager.listServers());
  handleCall(CHANNELS.mcp.kill, ["serverId"], ({ serverId }: { serverId: string }) => deps.mcpManager.killSwitch(serverId));
  handleCall(CHANNELS.mcp.authenticate, ["serverId"], async ({ serverId }: { serverId: unknown }) => {
    if (!isUsableMcpServerId(serverId) && !isBundledMcpConfigId(serverId)) {
      return { connected: false, errorCode: "mcp-auth-failed" };
    }
    try {
      const result = await deps.mcpManager.authenticate(serverId);
      if (result.connected) return { connected: true };
      const errorCode = MCP_AUTH_ERROR_CODES.has(result.errorCode as McpAuthErrorCode) ? result.errorCode : "mcp-auth-failed";
      return { connected: false, errorCode };
    } catch {
      return { connected: false, errorCode: "mcp-auth-failed" };
    }
  });
  handleCall(CHANNELS.mcp.configGet, [], () => deps.mcpManager.getConfigs());
  handleCall(CHANNELS.mcp.configPath, [], () => deps.mcpManager.getConfigPath());
  const offReviews = new Tickets<{
    sender: WebContents; frame: WebContents["mainFrame"]; current: () => boolean; serverId: string; fingerprint: string; image: string;
  }>("MCP host review", () => Date.now(), 60_000);
  const managementState = command(CHANNELS.mcp.managementState, () => deps.mcpManager.getManagementState());
  ipcMain.handle(CHANNELS.mcp.managementState, async (event, reviewOff?: unknown, intent?: unknown) => {
    if (!admitHostRendererSender(event, CHANNELS.mcp.managementState)) return UNAUTHORIZED_FRAME;
    if (reviewOff === undefined) return managementState({});
    const { sender, senderFrame: frame } = event;
    const operation = { channel: CHANNELS.mcp.managementState, payload: { serverId: reviewOff, mode: "off" } };
    if (!isUsableMcpServerId(reviewOff) || frame !== sender.mainFrame || !sender.isFocused() || !hasUserKeyboardIntent(intent)) {
      throw new Error("mcp-owner-required: Open the review from local Settings");
    }
    const proof = securitySettingsGestures.consume(sender, operation);
    if (!proof) throw new Error("user-keyboard-required: A native user gesture is required");
    const state = await managementState({});
    const launch = state.servers[reviewOff];
    if (sender.isDestroyed() || !sender.isFocused() || sender.mainFrame !== frame || !validateHostRendererSender(event)
      || !securitySettingsGestures.matches(sender, proof, operation) || !launch) {
      throw new Error("mcp-trust-stale: Reopen the server review");
    }
    if (launch.image) {
      const ticket = offReviews.issue({ sender, frame, current: securitySettingsGestures.bindSurface(sender), serverId: reviewOff, fingerprint: launch.fingerprint,
        image: launch.image.identity }, String(sender.id));
      launch.offReviewId = ticket.id;
    }
    return state;
  });
  /** The core spends main's record on exactly this change, before it does anything. */
  const spendGesture = (gesture: SecuritySettingsDecision | undefined, operation: { channel: string; payload: unknown }) => {
    if (securitySettingsGestures.redeemSurface(gesture, operation) instanceof Error) throw new Error(GESTURE_REQUIRED);
  };
  const startServer = command(CHANNELS.mcp.startServer, ({ gesture, ...payload }: {
    serverId: string; approvedFingerprint?: string; change?: McpSettingsRouteChange; gesture: SecuritySettingsDecision;
  }) => {
    const operation = { channel: CHANNELS.mcp.startServer, payload };
    spendGesture(gesture, operation);
    // Asked again when the choice is saved and right before the process is created.
    return deps.mcpManager.startServer(payload.serverId, payload.approvedFingerprint, payload.change, () => securitySettingsGestures.stands(gesture, operation));
  });
  ipcMain.handle(CHANNELS.mcp.startServer, async (event, serverId: unknown, approvedFingerprint?: unknown, intent?: unknown, change?: unknown) => {
    if (!validateHostRendererSender(event) || event.senderFrame !== event.sender.mainFrame) {
      auditUnauthorized(CHANNELS.mcp.startServer);
      return UNAUTHORIZED_FRAME;
    }
    if (change !== undefined && (!isMcpRouteChange(change) || approvedFingerprint === undefined)) {
      throw new Error("invalid-mcp-route: Invalid server confinement setting");
    }
    const operation = { channel: CHANNELS.mcp.startServer, payload: { serverId, approvedFingerprint, change } };
    const gesture = attestNativeInput(event.sender, intent, operation);
    if (change?.mode === "off") {
      const stale = new Error("mcp-trust-stale: Reopen the server review");
      let review: ReturnType<typeof offReviews.take>;
      try { review = offReviews.take(change.reviewId); }
      catch { throw stale; }
      if (review.sender !== event.sender || review.frame !== event.senderFrame || !review.current() || !event.sender.isFocused()
        || review.serverId !== serverId || review.fingerprint !== approvedFingerprint || review.image !== change.image) throw stale;
    }
    if (!gesture) {
      logPermissionEvent("mcp_server_start_refused", { sessionId: permissionLogId("mcp"), action: permissionLogId("mcp_server_start_refused") }, "warn");
      throw new Error(GESTURE_REQUIRED);
    }
    if (!isUsableMcpServerId(serverId) || approvedFingerprint !== undefined && (typeof approvedFingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(approvedFingerprint))) {
      throw new Error("invalid-mcp-start: Invalid server start request");
    }
    return startServer({ serverId, approvedFingerprint, change, gesture });
  });
  const undoRemove = command(CHANNELS.mcp.undoRemove, ({ serverId, gesture }: { serverId: string; gesture: SecuritySettingsDecision }) => {
    spendGesture(gesture, { channel: CHANNELS.mcp.undoRemove, payload: { serverId } });
    return deps.mcpManager.undoRemove(serverId);
  });
  ipcMain.handle(CHANNELS.mcp.undoRemove, async (event, serverId: unknown, intent?: unknown) => {
    if (!validateHostRendererSender(event) || event.senderFrame !== event.sender.mainFrame) {
      auditUnauthorized(CHANNELS.mcp.undoRemove);
      throw new Error("unauthorized-frame: Server restore requires the host main frame");
    }
    const gesture = attestNativeInput(event.sender, intent, { channel: CHANNELS.mcp.undoRemove, payload: { serverId } });
    if (!gesture) throw new Error(GESTURE_REQUIRED);
    if (!isUsableMcpServerId(serverId)) throw new Error("invalid-mcp-undo: Invalid server restore request");
    return undoRemove({ serverId, gesture });
  });
  const clearApiKey = command(CHANNELS.mcp.clearApiKey, async ({ serverId, gesture }: { serverId: string; gesture: SecuritySettingsDecision }) => {
    spendGesture(gesture, { channel: CHANNELS.mcp.clearApiKey, payload: { serverId } });
    const bundled = deps.mcpManager.bundledCredentialRefForConfigId(serverId);
    if (bundled) await deps.mcpManager.clearBundledApiKey(bundled.packageRef, bundled.server);
    else await deps.mcpManager.clearApiKey(serverId);
  });
  ipcMain.handle(CHANNELS.mcp.clearApiKey, async (event, serverId: unknown, intent?: unknown) => {
    if (!validateHostRendererSender(event) || event.senderFrame !== event.sender.mainFrame) {
      auditUnauthorized(CHANNELS.mcp.clearApiKey);
      throw new Error("unauthorized-frame: Credential changes require the host main frame");
    }
    const gesture = attestNativeInput(event.sender, intent, { channel: CHANNELS.mcp.clearApiKey, payload: { serverId } });
    if (!gesture) throw new Error(GESTURE_REQUIRED);
    if (!isUsableMcpServerId(serverId) && !isBundledMcpConfigId(serverId)) throw new Error("invalid-mcp-key-clear: Invalid server credential request");
    return clearApiKey({ serverId, gesture });
  });
  handleCall(CHANNELS.mcp.configAdd, ["config"], ({ config }: { config: unknown }) => deps.mcpManager.addConfig(config as McpServerConfig));
  handleCall(CHANNELS.mcp.configSetApiKey, ["serverId", "apiKey"], async ({ serverId, apiKey }: { serverId: string; apiKey: string }) => {
    if (!checkSetApiKeyRateLimit(String(serverId))) {
      throw new Error("Rate limit exceeded: ave:mcp:config:set-api-key (5/min per server)");
    }
    const bundled = deps.mcpManager.bundledCredentialRefForConfigId(serverId);
    return bundled
      ? deps.mcpManager.setBundledApiKey(bundled.packageRef, bundled.server, apiKey)
      : deps.mcpManager.setApiKey(serverId, apiKey);
  });
  handleCall(CHANNELS.mcp.configRemove, ["serverId"], ({ serverId }: { serverId: string }) => deps.mcpManager.removeConfig(serverId));
  // Rendering has no user-action rate bucket; legitimate card mounts must not starve prompt or attachment requests.
  // Proxy-session capacity and dispose-on-unmount own reclamation.
  const readUiResource = largeCommand(CHANNELS.mcp.uiResource, async ({ serverId, uri, generationId }: { serverId: string; uri: string; generationId?: string }) => {
    // Resolve bundled loopback servers first; they are absent from the external client map.
    const { html, csp, permissions, hostCapabilities } = await resolveMcpUiBackend(serverId, mcpUiSources, generationId).readUiResource(uri);
    return { html, csp, permissions, hostCapabilities };
  });
  ipcMain.handle(CHANNELS.mcp.uiResource, async (e, serverId: string, uri: string, generationId?: string) => {
    if (!admitHostRendererSender(e, CHANNELS.mcp.uiResource)) return UNAUTHORIZED_FRAME;
    // Install the server's deny-by-default network gate before reading its resource.
    installMcpAppPartitionPolicy(serverId);

    // Read CSP from the resource's own metadata, never from renderer input.
    const resource = await readUiResource({ serverId, uri, generationId });
    const proxyUrl = createMcpAppProxySession(serverId, resource.csp, resource.permissions);
    return { proxyUrl, html: resource.html, hostCapabilities: resource.hostCapabilities } satisfies McpUiResourceBundle;
  });

  // Require host-renderer identity and server-owned tools; backend visibility checks precede normal risk and consent gates.
  // Use mcp-app provenance without userAction so iframe claims cannot bypass governance.
  const callTool = largeCommand(CHANNELS.mcp.callTool, async ({ serverId, name, args, generationId, caller }: {
    serverId: unknown; name: unknown; args: unknown; generationId?: unknown; caller: string;
  }) => {
    if (typeof serverId !== "string" || !serverId.trim()) {
      return { ok: false, error: "invalid-server-id", message: "serverId must be a non-empty string" } satisfies McpUiToolCallOutcome;
    }
    if (typeof name !== "string" || !name.trim()) {
      return { ok: false, error: "invalid-tool-name", message: "tool name must be a non-empty string" } satisfies McpUiToolCallOutcome;
    }

    const backend = resolveMcpUiBackend(
      serverId,
      mcpUiSources,
      typeof generationId === "string" ? generationId : undefined,
    );

    // The bound server must own the requested tool.
    const owner = backend.resolveToolOwner(name);
    if (owner !== serverId) {
      logPermissionEvent("mcp_app_cross_server_denied", { sessionId: permissionLogId("mcp-app"), serverId: permissionLogId(serverId, "token") }, "warn");
      return {
        ok: false,
        error: "cross-server-call-denied",
        message: `Tool '${name}' is not owned by MCP server '${serverId}'`,
      } satisfies McpUiToolCallOutcome;
    }

    try {
      // The backend enforces app visibility before permission and consent.
      const input = asPlainRecord(args);
      // Mint session authority from host IPC identity and the bound server, never renderer input.
      const appSessionId = `mcp-app:${serverId}:${caller}`;
      const grantTarget = backend.resolveOperationGrantTarget(name, input);
      const grant = grantTarget
        ? await deps.requestPluginOperationGrant({
            pluginId: grantTarget.pluginId,
            toolName: grantTarget.toolName,
            input,
            appSessionId,
            origin: "mcp-app",
            ...(grantTarget.expectedGenerationId
              ? { expectedGenerationId: grantTarget.expectedGenerationId }
              : {}),
          })
        : undefined;
      const result = await backend.callTool(name, input, {
        appSessionId,
        ...(grant ? { operationGrantToken: grant.operationGrantToken } : {}),
      });
      return { ok: true, result } satisfies McpUiToolCallOutcome;
    } catch (err) {
      // Map visibility, permission, and execution failures to one error outcome for the app bridge.
      const message = errMessage(err);
      logPermissionEvent("mcp_app_tool_denied", { sessionId: permissionLogId("mcp-app"), serverId: permissionLogId(serverId, "token") }, "warn");
      return { ok: false, error: "tool-call-failed", message } satisfies McpUiToolCallOutcome;
    }
  });
  ipcMain.handle(CHANNELS.mcp.callTool, (e, serverId: unknown, name: unknown, args: unknown, generationId?: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.mcp.callTool)) return UNAUTHORIZED_FRAME;
    return callTool({ serverId, name, args, generationId, caller: String(e.sender?.id ?? `${e.processId}:${e.frameId}`) });
  });

  // App text retains untrusted provenance; active turns queue guidance atomically and idle turns require user confirmation.
  // Notifications share the existing focus, cooldown, and sanitization policy.
  const deliverMessage = command(CHANNELS.mcp.uiMessage, ({ serverId, cardSessionId, params }: { serverId: unknown; cardSessionId: unknown; params: unknown }) => {
    if (typeof serverId !== "string" || !isAppMessageOrigin(appMessageSource(serverId))) {
      return { ok: false, error: "invalid-server-id", message: "serverId must be a valid MCP server id" } satisfies McpUiMessageOutcome;
    }
    const source = appMessageSource(serverId);
    const logFields = { sessionId: "mcp-app", serverId: mcpServerLogId(serverId) };

    if (triggerConversationRateLimiter.isOverCap(serverId)) {
      logPermissionEvent("mcp_app_tool_decision", { ...logFields, outcome: "denied", reasonCode: "rate-limited" }, "warn");
      return { ok: false, error: "rate-limited", message: "too many messages from this app" } satisfies McpUiMessageOutcome;
    }
    triggerConversationRateLimiter.record(serverId);

    const intent = parseUiMessageIntent(params);
    if (intent.kind === "invalid") {
      logPermissionEvent("mcp_app_tool_decision", { ...logFields, outcome: "denied", reasonCode: intent.error }, "warn");
      return { ok: false, error: intent.error, message: intent.message } satisfies McpUiMessageOutcome;
    }

    // The host owns title attribution and delivery policy; app text cannot bypass focus gates or claim urgency.
    const notify = (title: string, body: string, reasonCode?: "session-mismatch"): McpUiMessageOutcome => {
      const notificationService = deps.notificationService;
      if (!notificationService) {
        logPermissionEvent("mcp_app_tool_decision", { ...logFields, outcome: "denied", reasonCode: "notification-unavailable" }, "warn");
        return { ok: false, error: "notification-unavailable", message: "notification service is not running" };
      }
      const appTitle = title.trim();
      notificationService.fire({
        kind: "plugin",
        title: appTitle ? `${source} · ${appTitle}` : source,
        body,
      });
      logPermissionEvent("mcp_app_tool_decision", { ...logFields, outcome: "notified", ...(reasonCode ? { reasonCode } : {}) });
      return { ok: true, disposition: "notified" };
    };

    if (intent.kind === "notification") {
      const { title, body } = intent.notification;
      return notify(title, body);
    }

    // Deliver only to a loop still holding the card's session; otherwise use notification delivery.
    const cardSession = typeof cardSessionId === "string" ? cardSessionId : "";
    const cardLoop = cardSession ? deps.findLoopBySessionId(cardSession) : undefined;
    if (cardSession && !cardLoop) {
      // No app-authored title on this path — the source tag IS the title.
      return notify("", intent.text, "session-mismatch");
    }

    const envelope = formatAppMessageEnvelope(intent.text, source);

    // queueGuidance is the atomic active-turn check.
    const queued = cardLoop ? cardLoop.queueGuidance(envelope) : "no-active-turn";
    if (queued === "queued") {
      logPermissionEvent("mcp_app_tool_decision", { ...logFields, outcome: "queued" });
      return { ok: true, disposition: "queued" } satisfies McpUiMessageOutcome;
    }
    if (queued !== "no-active-turn") {
      logPermissionEvent("mcp_app_tool_decision", { ...logFields, outcome: "denied", reasonCode: queued }, "warn");
      return { ok: false, error: queued, message: `guidance rejected: ${queued}` } satisfies McpUiMessageOutcome;
    }

    // Stage idle messages for confirmation; summary is bounded display text while pendingPrompt retains the full body.
    const eventId = randomUUID();
    const overlayItem = {
      id: `app:${serverId}:${eventId}`,
      source: { kind: "app" as const, serverId, eventId },
      // Address the staged card to its originating conversation so only its owning tile may confirm it.
      ...(cardSession ? { originSessionId: cardSession } : { composerDraft: true }),
      title: serverId,
      summary: deriveOverlaySummaryForDisplay({ prompt: intent.text }),
      running: false,
      pendingPrompt: envelope,
      createdAt: new Date().toISOString(),
    };
    return { staged: overlayItem };
  });
  ipcMain.handle(CHANNELS.mcp.uiMessage, async (e, serverId: unknown, cardSessionId: unknown, params: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.mcp.uiMessage)) return UNAUTHORIZED_FRAME;
    const outcome = await deliverMessage({ serverId, cardSessionId, params });
    if (!("staged" in outcome)) return outcome;
    const logFields = { sessionId: "mcp-app", serverId: mcpServerLogId(serverId) };
    const win = getMainWindow();
    if (!win || win.isDestroyed()) {
      logPermissionEvent("mcp_app_tool_decision", { ...logFields, outcome: "denied", reasonCode: "no-window" }, "warn");
      return { ok: false, error: "no-window", message: "host window is unavailable" } satisfies McpUiMessageOutcome;
    }
    sendToWindow(win, OVERLAY_V1.show, outcome.staged, log);
    logPermissionEvent("mcp_app_tool_decision", { ...logFields, outcome: "staged" });
    return { ok: true, disposition: "staged" } satisfies McpUiMessageOutcome;
  });

  // Return a provenance envelope without starting a turn; ordinary send revalidates it under prompt-emitted origin.
  handleCall(CHANNELS.mcp.getPrompt, ["serverId", "name", "args"], async ({ serverId, name, args }: { serverId: unknown; name: unknown; args: unknown }) => {
    // Bound prompt names using the shared discovery predicate.
    if (typeof serverId !== "string" || !isUsablePromptName(name, MCP_PROMPT_NAME_MAX_CHARS)) {
      return { ok: false, error: "invalid-request" };
    }
    // Validate server identity independently of staged-origin envelope syntax.
    if (!isUsableMcpServerId(serverId)) {
      return { ok: false, error: "invalid-server-id" };
    }
    const kind = stagedOriginFor("mcp-prompt-emitted");
    const source = `mcp-prompt:${serverId}`;
    // Fail closed if server-id and staged-tag validation ever disagree.
    if (!kind.sourcePattern.test(source)) {
      return { ok: false, error: "invalid-server-id" };
    }
    const logFields = { sessionId: "mcp-prompt", serverId: mcpServerLogId(serverId) };
    // User-initiated prompt requests need a separate budget from autonomous app proposals.
    if (userPromptRateLimiter.isOverCap(serverId)) {
      logPermissionEvent("mcp_prompt_decision", { ...logFields, outcome: "denied", reasonCode: "rate-limited" }, "warn");
      return { ok: false, error: "rate-limited" };
    }
    userPromptRateLimiter.record(serverId);
    // Keep only allowed string arguments in a null-prototype object so __proto__ cannot change inheritance.
    const promptArgs: Record<string, string> = Object.create(null) as Record<string, string>;
    if (args && typeof args === "object" && !Array.isArray(args)) {
      for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
        if (typeof value === "string" && isUsablePromptName(key, MCP_PROMPT_ARG_NAME_MAX_CHARS)) {
          promptArgs[key] = value.slice(0, MCP_PROMPT_ARG_VALUE_MAX_CHARS);
        }
      }
    }
    try {
      const result = await deps.mcpManager.getPrompt(serverId, name, promptArgs);
      const rendered = renderMcpPrompt(result.blocks, result.description);
      // Report clipping by either the client or renderer.
      const truncated = rendered.truncated || result.droppedBlocks > 0;
      if (rendered.text.length === 0) {
        logPermissionEvent("mcp_prompt_decision", { ...logFields, outcome: "denied", reasonCode: "empty-prompt" }, "warn");
        return { ok: false, error: "empty-prompt" };
      }
      logPermissionEvent("mcp_prompt_decision", { ...logFields, outcome: "accepted" });
      return {
        ok: true,
        envelope: formatStagedEnvelope(kind, rendered.text, source),
        truncated,
        omittedBlocks: rendered.omittedBlocks,
      };
    } catch {
      logPermissionEvent("mcp_prompt_decision", { ...logFields, outcome: "denied", reasonCode: "prompt-failed" }, "warn");
      return { ok: false, error: "prompt-failed" };
    }
  });

  // The host builds untrusted resource fences; attachments remain data under the user's turn origin.
  // Catalog reads use local declared-resource state and consume no server round-trip budget.
  handleCall(CHANNELS.mcp.listResources, [], () => {
    return { ok: true as const, servers: deps.mcpManager.listDeclaredResources() };
  });

  handleCall(CHANNELS.mcp.attachResource, ["serverId", "uri"], async ({ serverId, uri }: { serverId: unknown; uri: unknown }) => {
    if (typeof serverId !== "string" || !isUsableResourceUri(uri)) {
      return { ok: false, error: "invalid-request" };
    }
    // Bound server ids before allocating rate keys.
    if (!isUsableMcpServerId(serverId)) {
      return { ok: false, error: "invalid-server-id" };
    }
    const logFields = { sessionId: "mcp-resource", serverId: mcpServerLogId(serverId) };
    if (userPromptRateLimiter.isOverCap(serverId)) {
      logPermissionEvent("mcp_resource_decision", { ...logFields, outcome: "denied", reasonCode: "rate-limited" }, "warn");
      return { ok: false, error: "rate-limited" };
    }
    userPromptRateLimiter.record(serverId);
    try {
      const read = await deps.mcpManager.readDeclaredResource(serverId, uri);
      const rendered = renderResourceAttachment(serverId, uri, read);
      // Check the body, not the rendered fence; empty framing is not an attachment.
      if (rendered.bodyChars === 0) {
        logPermissionEvent("mcp_resource_decision", { ...logFields, outcome: "denied", reasonCode: "empty-resource" }, "warn");
        return { ok: false, error: "empty-resource" };
      }
      logPermissionEvent("mcp_resource_decision", { ...logFields, outcome: "attached" });
      return {
        ok: true,
        // Return the complete host-built user-content part; renderer code must not assemble the trust fence.
        attachment: { type: "text", text: rendered.text },
        truncated: rendered.truncated,
        omittedBlocks: rendered.omittedBlocks,
      };
    } catch {
      logPermissionEvent("mcp_resource_decision", { ...logFields, outcome: "denied", reasonCode: "resource-failed" }, "warn");
      return { ok: false, error: "resource-failed" };
    }
  });

  // Template listing reads host-held state without a server request or rate charge.
  handleCall(CHANNELS.mcp.listResourceTemplates, [], () => {
    return { ok: true as const, servers: deps.mcpManager.listDeclaredResourceTemplates() };
  });

  // Main expands the template from user values; renderer input cannot supply the final resource URI.
  handleCall(CHANNELS.mcp.attachResourceTemplate, ["serverId", "uriTemplate", "values"], async ({ serverId, uriTemplate, values }: { serverId: unknown; uriTemplate: unknown; values: unknown }) => {
      // Validate template syntax before rate limiting; legal braces differ from URI syntax.
      if (typeof serverId !== "string" || !isUsableResourceUriTemplate(uriTemplate)) {
        return { ok: false, error: "invalid-request" };
      }
      if (!isUsableMcpServerId(serverId)) {
        return { ok: false, error: "invalid-server-id" };
      }
      const logFields = { sessionId: "mcp-resource", serverId: mcpServerLogId(serverId) };
      // Use a Map through expansion so __proto__ and inherited method names remain ordinary variables.
      const templateValues = new Map<string, string>();
      if (values && typeof values === "object" && !Array.isArray(values)) {
        for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
          if (typeof value !== "string" || !isUsableTemplateVariableName(key)) continue;
          // Reject overlong path segments; clipping would silently read a different resource.
          if (value.length > MCP_RESOURCE_TEMPLATE_VALUE_MAX_CHARS) {
            logPermissionEvent("mcp_resource_subscription_decision", { ...logFields, outcome: "denied", reasonCode: "invalid-request" }, "warn");
            return { ok: false, error: "invalid-request" };
          }
          // Validate every value before applying the variable cap so entry order cannot hide an overlong value.
          if (templateValues.size >= MCP_RESOURCE_TEMPLATE_MAX_VARIABLES) break;
          templateValues.set(key, value);
        }
      }
      if (userPromptRateLimiter.isOverCap(serverId)) {
        logPermissionEvent("mcp_resource_subscription_decision", { ...logFields, outcome: "denied", reasonCode: "rate-limited" }, "warn");
        return { ok: false, error: "rate-limited" };
      }
      userPromptRateLimiter.record(serverId);
      try {
        const read = await deps.mcpManager.readDeclaredResourceTemplate(
          serverId,
          uriTemplate,
          templateValues,
        );
        // Reuse attachment authorization and accounting with the host-expanded URI.
        const rendered = renderResourceAttachment(serverId, read.uri, read);
        if (rendered.bodyChars === 0) {
          logPermissionEvent("mcp_resource_subscription_decision", { ...logFields, outcome: "denied", reasonCode: "empty-resource" }, "warn");
          return { ok: false, error: "empty-resource" };
        }
        logPermissionEvent("mcp_resource_subscription_decision", { ...logFields, outcome: "attached" });
        return {
          ok: true,
          attachment: { type: "text", text: rendered.text },
          truncated: rendered.truncated,
          omittedBlocks: rendered.omittedBlocks,
          // Returned URIs grant no authority: core reads require declared resources, while app reads accept only ui://.
          // Discovery rejects ui: resources and templates, so expanded core URIs cannot replay through the app path.
          uri: read.uri,
        };
      } catch {
        logPermissionEvent("mcp_resource_subscription_decision", { ...logFields, outcome: "denied", reasonCode: "resource-failed" }, "warn");
        return { ok: false, error: "resource-failed" };
      }
    },
  );

  // Save only validated inline bytes with bounded names and sizes; never fetch app-supplied resource links.
  // The user's save dialog authorizes each write; cancellation stops the remaining files without error.
  ipcMain.handle(CHANNELS.mcp.uiDownloadFile, async (e, serverId: unknown, params: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.mcp.uiDownloadFile)) return UNAUTHORIZED_FRAME;
    if (typeof serverId !== "string" || !serverId.trim()) {
      return { ok: false, error: "invalid-server-id", message: "serverId must be a non-empty string" } satisfies McpUiDownloadOutcome;
    }
    const logFields = { sessionId: "mcp-app", serverId: mcpServerLogId(serverId) };

    const parsed = parseMcpAppDownload(params);
    if (parsed.kind === "invalid") {
      logPermissionEvent("mcp_app_permission_event", { ...logFields, outcome: "denied", reasonCode: parsed.error }, "warn");
      return { ok: false, error: parsed.error, message: parsed.message } satisfies McpUiDownloadOutcome;
    }

    const win = getMainWindow();
    for (const file of parsed.files) {
      const extension = file.filename.includes(".") ? file.filename.split(".").pop() ?? "" : "";
      const dialogOptions = {
        title: "MCP 앱 파일 저장",
        defaultPath: file.filename,
        ...(extension ? { filters: [{ name: extension.toUpperCase(), extensions: [extension] }] } : {}),
      };
      const result = win && !win.isDestroyed()
        ? await pickNativeSavePath(win, dialogOptions)
        : await pickNativeSavePath(dialogOptions);
      if (result.canceled || !result.filePath) {
        logPermissionEvent("mcp_app_permission_event", { ...logFields, outcome: "cancelled" });
        return { ok: true, disposition: "cancelled" } satisfies McpUiDownloadOutcome;
      }
      await writeFile(result.filePath, file.bytes);
    }
    logPermissionEvent("mcp_app_permission_event", { ...logFields, outcome: "saved" });
    return { ok: true, disposition: "saved" } satisfies McpUiDownloadOutcome;
  });

  // Overwrite only the card's bound session/server slot with untrusted data for the next prompt; never start a turn.
  // Drop updates unless an open loop still holds the session.
  handleCall(CHANNELS.mcp.uiModelContext, ["serverId", "cardSessionId", "cardId", "params"], ({ serverId, cardSessionId, cardId, params }: { serverId: unknown; cardSessionId: unknown; cardId: unknown; params: unknown }) => {
      if (typeof serverId !== "string" || typeof cardId !== "string") {
        return { ok: false, error: "invalid-binding", message: "serverId and cardId must be strings" } satisfies McpUiModelContextOutcome;
      }
      const logFields = { sessionId: "mcp-app", serverId: mcpServerLogId(serverId) };
      // Any open tile may hold the card's session; primary-only checks would drop valid secondary updates.
      if (typeof cardSessionId !== "string" || !deps.findLoopBySessionId(cardSessionId)) {
        logPermissionEvent("mcp_app_permission_recheck", { ...logFields, outcome: "denied", reasonCode: "session-mismatch" }, "warn");
        return { ok: false, error: "session-mismatch", message: "the card's session is not an open conversation" } satisfies McpUiModelContextOutcome;
      }

      const record = asPlainRecord(params);
      const outcome = deps.mcpAppModelContext.update({
        sessionId: cardSessionId,
        serverId,
        cardId,
        content: record.content,
        structuredContent: record.structuredContent,
      });
      logPermissionEvent("mcp_app_permission_recheck", outcome.ok
        ? { ...logFields, outcome: outcome.disposition }
        : { ...logFields, outcome: "denied", reasonCode: outcome.error }, outcome.ok ? "info" : "warn");
      return outcome;
    },
  );

  // Dispose proxy tokens on unmount so reclaimed cards cannot evict still-mounted sessions.
  ipcMain.handle(CHANNELS.mcp.disposeUiSession, (e, token: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.mcp.disposeUiSession)) return UNAUTHORIZED_FRAME;
    if (typeof token === "string" && token.length > 0) disposeMcpAppProxySession(token);
    return { ok: true as const };
  });

  ipcMain.handle(CHANNELS.mcp.importClaudeDesktopPreview, async (e, raw: string) => {
    if (!admitHostRendererSender(e, CHANNELS.mcp.importClaudeDesktopPreview)) return UNAUTHORIZED_FRAME;
    if (typeof raw === "string" && raw.length > 1_000_000) {
      return {
        entries: [],
        errors: [{ id: "<root>", reason: "config exceeds 1MB size limit" }],
      };
    }
    const { parseClaudeDesktopConfig } = await import("../../mcp/claude-desktop-import.js");
    return parseClaudeDesktopConfig(typeof raw === "string" ? raw : "");
  });

  handleCall(
    CHANNELS.mcp.importClaudeDesktopApply, ["payload"],
    async ({ payload }: { payload: { raw: string; conflictPolicy?: "skip" | "overwrite" } }) => {
      const { importFailureKind, parseClaudeDesktopConfig } = await import("../../mcp/claude-desktop-import.js");
      const policy = payload?.conflictPolicy ?? "skip";
      const parsed = parseClaudeDesktopConfig(typeof payload?.raw === "string" ? payload.raw : "");
      const seenIds = new Set<string>();
      const dedupedEntries: typeof parsed.entries = [];
      for (const entry of parsed.entries) {
        if (seenIds.has(entry.id)) continue;
        seenIds.add(entry.id);
        dedupedEntries.push(entry);
      }

      const existing = await deps.mcpManager.getConfigs();
      const existingIds = new Set(existing.map((s) => s.id));
      const results: Array<
        | { id: string; action: "added" | "skipped-conflict" | "overwritten"; reason?: string; warning?: string }
        | { id: string; action: "failed"; failure: ClaudeDesktopImportFailure; reason: string; warning?: string }
      > = [];
      for (const entry of dedupedEntries) {
        const conflictedAtStart = existingIds.has(entry.id);
        if (conflictedAtStart) {
          if (policy === "skip") {
            results.push({ id: entry.id, action: "skipped-conflict" });
            continue;
          }
          try {
            await deps.mcpManager.removeConfig(entry.id);
            existingIds.delete(entry.id);
          } catch (err) {
            results.push({
              id: entry.id,
              action: "failed",
              failure: importFailureKind(err),
              reason: stripMcpErrorCode((err as Error).message ?? "remove failed"),
            });
            continue;
          }
        }
        try {
          const addResult = await deps.mcpManager.addConfig(entry.config);
          existingIds.add(entry.id);
          results.push({
            id: entry.id,
            action: conflictedAtStart ? "overwritten" : "added",
            reason: addResult.connected ? undefined : addResult.warning,
            warning: entry.warning,
          });
        } catch (err) {
          results.push({
            id: entry.id,
            action: "failed",
            failure: importFailureKind(err),
            reason: stripMcpErrorCode((err as Error).message ?? "addConfig failed"),
            warning: entry.warning,
          });
        }
      }
      return {
        ok: true as const,
        results,
        parseErrors: parsed.errors,
      };
    },
  );

  // Fan out theme updates to registered webviews and publish the same host event.
  handleCall(CHANNELS.host.pluginThemeNotify, ["payload"], ({ payload }: { payload: unknown }) => {
    const validated = recordValidatedTheme(payload);
    if (!validated.ok) return validated;
    const { safe } = validated;
    publishHostThemeChanged(safe);
    return { ok: true };
  });

  ipcMain.handle(CHANNELS.notification.toast, (e, payload: unknown) => {
    const win = getMainWindow();
    if (!validateHostRendererSender(e) || !win || win.isDestroyed()
      || e.sender !== win.webContents || e.senderFrame !== e.sender.mainFrame) {
      auditUnauthorized(CHANNELS.notification.toast);
      return UNAUTHORIZED_FRAME;
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)
      || Object.keys(payload).length !== 1 || !("ready" in payload) || typeof payload.ready !== "boolean") {
      return { ok: false, error: "invalid-payload" };
    }
    const accepted = deps.notificationService?.setHistorySubscriber(e.sender, payload.ready) ?? false;
    return accepted ? { ok: true } : { ok: false, error: "notification-unavailable" };
  });

  ipcMain.handle(CHANNELS.notification.clicked, (e, payload: unknown) => {
    if (!admitHostRendererSender(e, CHANNELS.notification.clicked)) return UNAUTHORIZED_FRAME;
    const kind = (payload as { kind?: unknown } | null | undefined)?.kind;
    if (typeof kind !== "string" || !NOTIFICATION_KINDS.has(kind as never)) {
      logPermissionEvent("notification_clear_refused", { sessionId: permissionLogId("ipc-bridge") }, "warn");
      return { ok: false, error: "invalid-payload" };
    }
    const clickPayload: { kind: NotificationKind; contextRef?: NotificationContextRef } = {
      kind: kind as NotificationKind,
    };
    const contextRef = sanitizeNotificationContextRef(
      (payload as { contextRef?: unknown } | null | undefined)?.contextRef,
    );
    if (contextRef) clickPayload.contextRef = contextRef;
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      try {
        showMainWindowFromNotification(win);
        win.webContents.send(IPC_NOTIFICATION_CLICKED, clickPayload);
      } catch (err) {
        log.warn(
          "notification:clicked focus failed: %s",
          (err as Error).message,
        );
      }
    }
    return { ok: true };
  });
}
