/** Build before plugins start so registration and uninstall replay see the alert service; main starts expiry later. */
import { AlertsService } from "../../alerts/service.js";
import { predecessorBlocks } from "../../alerts/gate.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { revocationRegistry } from "../../plugins/revocation/revocation-registry.js";
import { getAveAppVersion } from "../../shared/app-version.js";
import { getLocale } from "../../i18n/index.js";
import { emitEvent, onEvent } from "../types.js";
import { unreadSettingsPath, whenSettingsRead } from "../../data/settings-read-state.js";
import { createLogger } from "../../lib/logger.js";
import { errorMessage } from "../../shared/error-message.js";
import type { BootContext } from "../context.js";
import { AsyncResource } from "node:async_hooks";
import { inheritedConfig } from "../../alerts/migration.js";
import { PluginUninstallCleanupJournal, pluginUninstallCleanupJournalPath } from "../../plugins/plugin-uninstall-cleanup-journal.js";
import { hasExclusivePluginLifecycleMutation, hasPluginInstallInFlight, isPluginInstallLockHeld, withPluginInstallLock } from "../../plugins/install-lifecycle.js";
import { readPluginRegistry } from "../../plugins/registry.js";
import { shouldRestartAfterPluginConfigWrite } from "../../plugins/config-restart-policy.js";
import { emitPluginConfigChange } from "../../plugins/config-change-bus.js";
import { stageInSuggestionsSession } from "../../main/suggestions-session.js";

const log = createLogger("alerts");

/** Keep the uninstall subscription for app lifetime; test hosts may dispose it. */
export async function setupAlerts(ctx: BootContext): Promise<() => void> {
  const { settingsService, pluginMarketplace, notificationService } = ctx;
  let disposed = false;
  const pendingConfigRetries = new Set<string>();
  // Acquire contended lifecycle locks outside the alert lane; inside it, allow only reentrant or reserved locks.
  const retryConfig = AsyncResource.bind((pluginId: string) => {
    if (disposed || pendingConfigRetries.has(pluginId)) return;
    pendingConfigRetries.add(pluginId);
    void withPluginInstallLock(pluginId, async () => {
      if (!disposed) await service.reconcileMigration();
    }).catch((err: unknown) => log.warn(`alert config migration failed: ${errorMessage(err)}`))
      .finally(() => pendingConfigRetries.delete(pluginId));
  });
  // Capture host context outside lifecycle hooks so config-migration restarts queue behind startup.
  const restartMigratedPlugin = AsyncResource.bind((pluginId: string) => {
    if (!shouldRestartAfterPluginConfigWrite({ mutatedCleartextConfig: true, restartUnsafe: false })) return;
    void ctx.pluginRuntime.restartPlugin(pluginId, { skipPreparation: true }).then((result) => {
      if (result !== "started") log.warn(`alert config migration restart for '${pluginId}' returned ${result}`);
    }).catch((err: unknown) => log.warn(`alert config migration restart failed: ${errorMessage(err)}`));
  });
  const service = new AlertsService({
    migration: {
      records: {
        get: () => settingsService.get("retiredPluginConfigs"),
        set: (records) => settingsService.set("retiredPluginConfigs", records),
      },
      installed: async () => (await pluginMarketplace.listInstalledPackages()).map((row) => ({ pluginId: row.name, sourceId: row.sourceId })),
      isInstalled: async (pluginId) => (await readPluginRegistry(ctx.pluginPaths.registryPath)).plugins.some((entry) => entry.id === pluginId),
      hasPendingCleanup: (pluginId) => new PluginUninstallCleanupJournal(pluginUninstallCleanupJournalPath(ctx.pluginPaths.cacheRoot)).has(pluginId),
      applyConfig: async (pluginId, entries, source, isCurrent) => {
        if (!isCurrent()) return null;
        if (!isPluginInstallLockHeld(pluginId) && (hasPluginInstallInFlight(pluginId) || hasExclusivePluginLifecycleMutation())) {
          retryConfig(pluginId);
          return null;
        }
        return withPluginInstallLock(pluginId, async () => {
          if (!isCurrent()) return null;
          const current = settingsService.getPluginConfig(pluginId);
          const next = inheritedConfig(current, entries, source);
          if (!next) return false;
          if (!isCurrent()) return null;
          await settingsService.setPluginConfig(pluginId, next);
          if (!isCurrent()) return true;
          ctx.pluginRuntime.setConfigOverride(pluginId, next);
          for (const key of Object.keys(next)) {
            if (!Object.hasOwn(current, key)) emitPluginConfigChange(pluginId, key, next[key]);
          }
          return true;
        });
      },
      configApplied: (pluginId) => { setImmediate(() => restartMigratedPlugin(pluginId)); },
      warn: (message) => log.warn(message),
    },
    dir: () => openFeatureNamespace("alerts", undefined, { role: "ordinary" }).dir,
    settings: {
      get: () => settingsService.get("alerts"),
      set: (next) => settingsService.set("alerts", next),
    },
    installedPluginIds: async () => (await pluginMarketplace.listInstalledPackages()).map((row) => row.name),
    appVersion: getAveAppVersion(),
    locale: getLocale,
    predecessorBlocks: async (name, sourceHint) => {
      const row = (await pluginMarketplace.listInstalledPackages()).find((entry) => entry.name === name) ?? null;
      // Unreadable manifests cannot be judged revoked and must keep blocking duplicate alerts.
      const revoked = row?.version != null
        && revocationRegistry.evaluate("plugin", name, row.version).kind === "block";
      return predecessorBlocks({
        installed: row === null ? null : { sourceId: row.sourceId, revoked },
        loaded: ctx.pluginRuntime.listPluginIds().includes(name),
        sourceHint,
      });
    },
    overlay: {
      // Create the Suggestions conversation before sending its alert card.
      prepare: () => stageInSuggestionsSession(ctx.memoryManager),
      show: (card) => {
        if (disposed) return;
        void ctx.host.desktop?.pluginWindows.alert({ card }).catch(() => log.warn("Alert delivery failed"));
      },
      dismiss: (cardId) => {
        void ctx.host.desktop?.pluginWindows.alert({ dismiss: cardId }).catch(() => log.warn("Alert dismissal failed"));
      },
    },
    notifications: notificationService,
    emit: emitEvent,
    kindsChanged: () => {
      void ctx.host.desktop?.pluginWindows.alert({ kindsChanged: true }).catch(() => log.warn("Alert settings notification failed"));
    },
  });
  // A locked ledger must not stop desktop startup. Keep the declarations
  // and retry on demand, before any alert can be delivered.
  await service.load().catch(() => log.warn("Alert storage unavailable. Retrying on next use."));
  // Nor must settings that cannot be saved, or not be read yet.
  await service.registerHostKinds()
    .catch((err: unknown) => log.warn(`Alert settings could not be saved. Retrying on next use: ${errorMessage(err)}`));
  if (unreadSettingsPath() !== undefined) whenSettingsRead(() => service.ready());
  const reconcileMigration = () => service.reconcileMigration()
    .catch((err: unknown) => log.warn(`alert inheritance failed: ${errorMessage(err)}`));
  const handleMigrationChanged = () => { void reconcileMigration(); };
  const unsubscribeRecords = settingsService.onChanged("retiredPluginConfigs", handleMigrationChanged);
  const unsubscribeChoices = settingsService.onChanged("alerts", handleMigrationChanged);
  await reconcileMigration();
  let revision = 0;
  const reconcileRevocations = async () => {
    const current = ++revision;
    const rows = await pluginMarketplace.listInstalledPackages();
    if (disposed || current !== revision) return;
    service.setRevokedPlugins(rows.filter((row) => row.version !== null
      && revocationRegistry.evaluate("plugin", row.name, row.version).kind === "block").map((row) => row.name));
    handleMigrationChanged();
  };
  const handleRevocationsUpdated = () => reconcileRevocations().catch((err: unknown) => {
    log.warn(`alert revocation reconciliation failed: ${errorMessage(err)}`);
  });
  const unsubscribeRevocations = revocationRegistry.onUpdated(handleRevocationsUpdated);
  const unsubscribeInstalled = onEvent("plugin.installed", handleRevocationsUpdated);
  // A list of installed extensions that cannot be read must not keep the app from opening.
  await handleRevocationsUpdated();
  const unsubscribe = onEvent("plugin.uninstalled", (data) => {
    const pluginId = (data as { pluginId?: unknown } | undefined)?.pluginId;
    if (typeof pluginId !== "string") return;
    service.pluginUninstalled(pluginId).catch((err: unknown) => {
      log.warn(`alerts cleanup for uninstalled plugin '${pluginId}' failed: ${errorMessage(err)}`);
    });
    void handleRevocationsUpdated();
  });
  ctx.alertsService = service;
  return () => {
    disposed = true;
    unsubscribe();
    unsubscribeInstalled();
    unsubscribeRevocations();
    unsubscribeRecords();
    unsubscribeChoices();
  };
}
