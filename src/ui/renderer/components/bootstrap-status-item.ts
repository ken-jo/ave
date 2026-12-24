// Keep bootstrap results until dismissed or replaced by a retry event; clean completion reports nothing.
import { AlertTriangle, Info, RefreshCw } from "lucide-react";
import { BOOTSTRAP_SKIP_MESSAGE_KEY, type AppBootstrapStatus } from "../../../shared/bootstrap-status.js";
import type { ToolbarStatusItem } from "./ToolbarStatusIndicator.js";

export interface BootstrapStatusProps {
  status: AppBootstrapStatus | null;
  onDismiss: () => void;
  onRetry: () => void;
  /** Opens Settings > Permissions: its top reviews held files, its OS sandbox section installs isolation. */
  onOpenPermissions: (section?: "permissions-os-sandbox") => void;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

export function bootstrapStatusItem(t: Translate, { status, onDismiss, onRetry, onOpenPermissions }: BootstrapStatusProps): ToolbarStatusItem | null {
  if (!status) return null;
  const id = "bootstrap";
  if (status.phase === "start") {
    return { id, tone: "muted", icon: RefreshCw, busy: true, label: t("bootstrapStatusPill.pillInstalling"), message: t("bootstrapStatusPill.installing") };
  }

  const dismiss = { label: t("bootstrapStatusPill.dismissNotification"), onClick: onDismiss, testId: "bootstrap-status-dismiss" };
  if (status.phase === "complete" && status.skipped) {
    return { id, tone: "warning", icon: Info, label: t("bootstrapStatusPill.pillSkipped"), message: t(BOOTSTRAP_SKIP_MESSAGE_KEY[status.skipped.reason]), dismiss };
  }

  const problem = { id, tone: "destructive" as const, icon: AlertTriangle, dismiss };
  const tabs = { tabPermissions: t("settingsContent.tabPermissions"), homeTrustTitle: t("permissionsTab.homeTrustTitle") };
  const retry = { label: t("bootstrapStatusPill.retry"), onClick: onRetry, testId: "bootstrap-status-retry" };
  if (status.phase === "error") {
    if (status.reason !== "pending-review") {
      return { ...problem, label: t("bootstrapStatusPill.pillFailed"), message: t("bootstrapStatusPill.bootstrapError"), detail: { text: status.message, raw: true }, actions: [retry] };
    }
    // A retry fails again until the file is reviewed, so the action leads to the review instead.
    return {
      ...problem,
      label: t("bootstrapStatusPill.pillPendingReview"),
      message: t("bootstrapStatusPill.pendingReview"),
      detail: { text: t("bootstrapStatusPill.pendingReviewDetail", tabs), raw: false },
      actions: [{ label: t("bootstrapStatusPill.openReview"), onClick: () => onOpenPermissions(), testId: "bootstrap-status-open-permissions" }],
    };
  }

  const { failed } = status;
  if (failed.length === 0) return null;
  const consent = failed.map((item) => item.consentRequired);
  if (consent.every((item) => item !== undefined)) {
    // Retrying now cannot supply the approval; the next boot tries again. The fix is the home repair when the folder's privacy
    // is unverified, and OS isolation for this platform otherwise. Failures with different causes share one generic text.
    const keys = new Set(consent.map((item) => item?.cause === "home-privacy-unverified" ? "bootstrapStatusPill.consentRequiredHomePrivacy"
      : item?.cause === "readiness-deadline" ? "bootstrapStatusPill.consentRequiredReadinessDeadline"
        : item?.platform === "win32" ? "bootstrapStatusPill.consentRequiredNoBackendWindows"
          : item?.platform === "darwin" ? "bootstrapStatusPill.consentRequiredNoBackendMac" : "bootstrapStatusPill.consentRequiredNoBackendLinux"));
    const home = keys.has("bootstrapStatusPill.consentRequiredHomePrivacy");
    const names = failed.map((item) => item.id).join(", ");
    return {
      ...problem,
      label: t("bootstrapStatusPill.pillConsentRequired"),
      message: t("bootstrapStatusPill.consentRequired", { names }),
      detail: { text: t(keys.size === 1 ? [...keys][0] : "bootstrapStatusPill.consentRequiredMixed", { names, ...tabs }), raw: false },
      actions: [{
        label: t("bootstrapStatusPill.openPermissions"),
        onClick: () => (home ? onOpenPermissions() : onOpenPermissions("permissions-os-sandbox")),
        testId: "bootstrap-status-open-permissions",
      }],
    };
  }

  return {
    ...problem,
    label: t("bootstrapStatusPill.pillFailed"),
    message: failed.every((item) => item.reason === "check-timeout")
      ? t("bootstrapStatusPill.checkTimeout", { names: failed.map((item) => item.id).join(", ") })
      : failed.length === 1
      ? t("bootstrapStatusPill.singlePluginFailed", { id: failed[0].id })
      : t("bootstrapStatusPill.multiplePluginsFailed", { count: failed.length }),
    detail: { text: failed.length === 1 ? failed[0].error : failed.map((item) => `${item.id}: ${item.error}`).join("\n\n"), raw: true },
    actions: [retry],
  };
}
