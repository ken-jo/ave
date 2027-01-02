import { deliverNotice, postNotice } from "../desktop-loopback.js";
import { t } from "../../i18n/index.js";
import { basename } from "node:path";
import { createLogger } from "../../lib/logger.js";
import { acknowledgeHomeBoundaryRepair, AVE_HOME_RUNTIME_DIRECTORY, getAveHomePrivacyFailure, sealAveHomeHelperUnavailable, type AveHomePrivacy } from "../../shared/ave-home.js";
import { isWindowsPathKindHelperUnavailable } from "../../shared/windows-paths/path-kind-errors.js";
import type { AveHomeTrustVerdict } from "../../shared/ave-home-trust.js";
import { AGENTS_MD_REFRESH_MESSAGES } from "../../shared/agents-md-contract.js";
import { getAgentsRefreshStatus } from "../../main/seed-ave-home-docs.js";
import type { BootContext } from "../context.js";

const log = createLogger("ave");

export async function notifyHomeConfigurationPreserved(
  diagnostics: readonly string[],
  ctx: Pick<BootContext, "host" | "notificationService">,
): Promise<void> {
  if (!ctx.host.desktop) return;
  for (const diagnostic of diagnostics) {
    const prefix = "Legacy configuration preserved at ";
    if (!diagnostic.startsWith(prefix)) continue;
    const path = diagnostic.slice(prefix.length);
    await deliverNotice(ctx.notificationService, {
      kind: "system",
      title: t("homePrivacy.configurationPreservedTitle"),
      body: t("homePrivacy.configurationPreserved", { file: basename(path) }),
      file: path,
      bypassFocusGate: true,
    });
  }
}

export async function notifySettingsRead(
  notice: "unreadable" | "readAgain",
  path: string,
  ctx: Pick<BootContext, "host" | "notificationService">,
): Promise<void> {
  if (!ctx.host.desktop) return;
  await postNotice(ctx.notificationService, {
    kind: "system",
    title: t(notice === "unreadable" ? "homePrivacy.settingsNotReadTitle" : "homePrivacy.settingsReadAgainTitle"),
    body: notice === "unreadable" ? t("homePrivacy.settingsNotRead", { path }) : t("homePrivacy.settingsReadAgain"),
    ...(notice === "unreadable" ? { file: path } : {}),
    bypassFocusGate: true,
  });
}

export async function notifyPermissionSettingsUnreadable(
  path: string,
  ctx: Pick<BootContext, "host" | "notificationService">,
): Promise<void> {
  if (!ctx.host.desktop) return;
  await postNotice(ctx.notificationService, {
    kind: "system",
    title: t("homePrivacy.settingsUnreadableTitle"),
    body: t("homePrivacy.settingsUnreadable", { path }),
    file: path,
    bypassFocusGate: true,
  });
}

export async function notifyHomeBoundaryRepairs(
  privacy: AveHomePrivacy,
  ctx: Pick<BootContext, "host" | "notificationService">,
): Promise<void> {
  if (privacy.enforcement === "posix-mode") return;
  for (const path of privacy.repairs ?? []) {
    // The home root itself: a one-time repair of the inherited DACL. Its path names the user's profile, so the log names the role
    // instead, and nothing is acknowledged — a repaired root passes RootSafe on the next boot and is not reported again.
    if (path === privacy.home) {
      const body = t("homePrivacy.rootRepaired");
      log.warn("boot: AVE_HOME root repaired: %s", body);
      if (ctx.host.desktop) {
        await deliverNotice(ctx.notificationService, { kind: "system", title: t("homePrivacy.boundaryRepairedTitle"), body, bypassFocusGate: true });
      }
      continue;
    }
    // The runtime boundary is recreated empty rather than copied, so its notice says it will be rebuilt; it holds no credentials.
    const body = basename(path) === AVE_HOME_RUNTIME_DIRECTORY ? t("homePrivacy.runtimeReset") : t("homePrivacy.boundaryRepaired");
    log.warn("boot: %s: %s", path, body);
    if (ctx.host.desktop) {
      const delivery = await deliverNotice(ctx.notificationService, {
        kind: "system",
        title: t("homePrivacy.boundaryRepairedTitle"),
        body,
        // Boot can precede the renderer's toast subscription.
        bypassFocusGate: true,
      });
      if (delivery?.accepted) {
        try { acknowledgeHomeBoundaryRepair(privacy.home, path); }
        catch (error) {
          if (isWindowsPathKindHelperUnavailable(error)) {
            sealAveHomeHelperUnavailable(privacy.home);
            return;
          }
          log.warn("boot: repair notice remains pending: %s", String(error));
        }
      }
    }
  }
}

/** One notice when the boot found Ave folder content it cannot vouch for: nothing pending loads until the user reviews it. */
export async function notifyHomeTrustPending(
  verdict: AveHomeTrustVerdict,
  ctx: Pick<BootContext, "host" | "notificationService">,
): Promise<void> {
  const helperUnavailable = getAveHomePrivacyFailure()?.category === "helper-unavailable";
  if (!verdict.pending && !helperUnavailable) return;
  const body = verdict.unavailable === "recovery" ? t("homePrivacy.configurationRecovery")
    : verdict.unavailable === "permissions" ? t("homePrivacy.contentRefused")
      : getAgentsRefreshStatus() === "pending-review" ? t(AGENTS_MD_REFRESH_MESSAGES["pending-review"])
        : t("homePrivacy.contentPending");
  log.warn("boot: Ave folder content is not trusted until it is reviewed: %s", body);
  if (!ctx.host.desktop) return;
  const notice = helperUnavailable ? t("homePrivacy.helperUnavailableNotice")
    : process.platform === "win32" && verdict.unavailable === "permissions" ? t("homePrivacy.permissionsUnverifiedNotice") : body;
  await deliverNotice(ctx.notificationService, { kind: "system", title: t("homePrivacy.contentPendingTitle"), body: notice, bypassFocusGate: true });
}
