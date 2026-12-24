import { deliverNotice } from "../desktop-loopback.js";
import { getAgentsRefreshStatus } from "../../main/seed-ave-home-docs.js";
import { AGENTS_MD_REFRESH_MESSAGES } from "../../shared/agents-md-contract.js";
import { logPermissionEvent, permissionLogId } from "../../lib/permission-log.js";
/** Seed authentication partitions before plugin uninstall can run. */
import { NotificationService } from "../../main/notification-service.js";
import {
  readPersistedPluginAuthPartitions,
  writePersistedPluginAuthPartitions,
  deletePersistedPluginAuthPartitions,
  cleanupStaleTmpFiles,
} from "../../main/plugin-auth-partition-store.js";
import {
  wirePluginAuthPartitionPersistence,
  seedPluginAuthPartitions,
} from "../../main/plugin-auth-partition-tracker.js";
import { t } from "../../i18n/index.js";
import { createLogger } from "../../lib/logger.js";
import type { BootContext } from "../context.js";

const log = createLogger("ave");

export async function setupNotifications(ctx: BootContext): Promise<void> {
  const { getMainWindow, aveHomeDocUpgradeMarkers } = ctx;

  const isOsNotificationsEnabled = () => ctx.settingsService.get("alerts").osNotificationsEnabled;
  ctx.host.desktop?.gateSiteNotifications(isOsNotificationsEnabled);
  // Resolve the live main window after close and reopen.
  const notificationService = new NotificationService({
    getMainWindow,
    ...(ctx.host.desktop?.notificationOptions ?? {
      isReady: () => false,
      isAnyWindowFocused: () => false,
      notificationActivationRegistration: null,
    }),
    isOsNotificationsEnabled,
  });
  const agentsRefreshStatus = getAgentsRefreshStatus();
  if (agentsRefreshStatus !== null && agentsRefreshStatus !== "pending-review") {
    log.warn(t(AGENTS_MD_REFRESH_MESSAGES[agentsRefreshStatus]));
  }
  if (aveHomeDocUpgradeMarkers.length > 0) {
    const markerSummary =
      aveHomeDocUpgradeMarkers.length === 1
        ? `~/.ave/${aveHomeDocUpgradeMarkers[0].markerPath}`
        : t("be_boot.upgradeMarkersPlural", { count: String(aveHomeDocUpgradeMarkers.length) });
    await deliverNotice(notificationService, {
      kind: "system",
      title: t("be_boot.upgradeNotificationTitle"),
      body: t("be_boot.upgradeNotificationBody", { markerSummary }),
    });
  }
  // Pass notification service per call rather than retaining a process-global singleton.

  // Persist observed auth partitions so uninstall also wipes partitions from earlier sessions.
  // Sweep interrupted-write tombstones before loading state; sweep failure is non-fatal.
  await cleanupStaleTmpFiles().catch((err: unknown) => {
    log.warn(
      "boot: cleanupStaleTmpFiles failed (non-fatal): %s",
      (err as Error).message,
    );
  });
  // Corrupt partition state aborts startup and reports a warning.
  await readPersistedPluginAuthPartitions()
    .then((persisted) => {
      if (persisted !== null) seedPluginAuthPartitions(persisted);
    })
    .catch((err) => {
      logPermissionEvent("plugin_auth_partition_load_failed", { sessionId: permissionLogId("boot") }, "warn");
      throw err;
    });
  wirePluginAuthPartitionPersistence({
    write: writePersistedPluginAuthPartitions,
    delete: deletePersistedPluginAuthPartitions,
    onError: () => {
      logPermissionEvent("plugin_auth_partition_write_failed", { sessionId: permissionLogId("boot") }, "warn");
    },
  });

  ctx.notificationService = notificationService;
}
