import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import type { SandboxCapabilityInfo } from "../../../shared/sandbox-capability-info.js";

const EXTENSION_STATUS = {
  off: { label: "sandboxStatus.extensionsOffLabel", detail: "sandboxStatus.extensionsOff" },
  ready: { label: null, detail: "sandboxStatus.extensionsOn" },
  checking: { label: "sandboxStatus.extensionsCheckingLabel", detail: "sandboxStatus.extensionsChecking" },
  rejected: { label: "sandboxStatus.extensionsRejectedLabel", detail: "sandboxStatus.extensionsRejected" },
  fallback: { label: "sandboxStatus.extensionsFallbackLabel", detail: "sandboxStatus.extensionsFallback" },
  unavailable: { label: "sandboxStatus.extensionsOffLabel", detail: "sandboxStatus.extensionsUnavailable" },
  unknown: { label: null, detail: "sandboxStatus.extensionsUnknown" },
} as const;

export function SandboxStatusBadge({
  capability,
  statusQueryFailed = false,
  showAllStates = false,
  onRetry,
}: {
  capability: SandboxCapabilityInfo | null | undefined;
  statusQueryFailed?: boolean;
  showAllStates?: boolean;
  onRetry?: () => void;
}) {
  const { t } = useTranslation();
  const plan = capability?.shellExecutionPlan;
  const extensionPlan = capability?.windowsSubstrate?.extensionPlan;
  const workerRuntime = capability?.workerRuntime;
  const extensionReadiness = extensionPlan?.readiness
    ?? (workerRuntime ? (workerRuntime.available ? "ready" : "off") : "unknown");
  const extension = EXTENSION_STATUS[statusQueryFailed ? "unknown" : extensionReadiness];
  const extensionWarning = extensionPlan?.requestedBackend === "mxc" && extensionReadiness !== "off"
    && extension.label !== null;

  const containerUnavailable = capability?.containerShell?.state === "unavailable";
  const shellOff = containerUnavailable || (plan !== undefined && !plan.sandboxed);
  const checking = plan !== undefined && !plan.sandboxed && plan.requestedSandbox
    && capability?.windowsSubstrate?.mxc.state === "checking";
  if (!showAllStates && !statusQueryFailed && !shellOff && !extensionWarning) return null;

  const shellLabel = statusQueryFailed ? "sandboxStatus.unknownLabel"
    : checking ? "sandboxStatus.checking"
    : shellOff ? "sandboxStatus.off"
    : null;
  const label = t(shellLabel ?? extension.label ?? (plan?.sandboxed ? "sandboxStatus.on" : "sandboxStatus.unknownLabel"));
  const reasonText = containerUnavailable ? t("sandboxStatus.shellUnavailable")
    : plan?.fallbackReason === "platform-unsupported" ? t("sandboxStatus.unsupported")
    : plan?.fallbackReason === "disabled-by-setting" ? t("sandboxStatus.disabled")
    : plan?.fallbackReason === "windows-partial-shell-acl-unsafe" || plan?.fallbackReason === "active-sandbox-not-shell-contained"
      ? t("sandboxStatus.shellUnavailable")
      : t("sandboxStatus.unavailable");
  const shellDetail = statusQueryFailed ? t("sandboxStatus.queryFailed")
    : plan?.mode === "blocked" ? t("sandboxStatus.shellBlocked")
    : checking ? t("sandboxStatus.shellChecking")
    : containerUnavailable && plan?.sandboxed ? t("sandboxStatus.containerUnavailable")
    : shellOff ? t("sandboxStatus.shellOff", { reason: reasonText })
    : plan?.sandboxed ? t("sandboxStatus.shellOn")
    : t("sandboxStatus.shellUnknown");
  const extensionDetail = !statusQueryFailed && capability?.workerRestartPending
    ? `${t(extension.detail)} ${t("sandboxStatus.extensionsRestart")}`
    : t(extension.detail);
  const details = `${shellDetail}\n${extensionDetail}`;
  const warning = statusQueryFailed || shellOff || extension.label !== null;
  const retryLabel = t("sandboxStatus.retry");

  return (
    <div className="inline-flex min-w-0 items-center gap-1">
      <Badge
        variant="outline"
        role="status"
        data-testid={statusQueryFailed ? "sandbox-status-query-failed" : checking ? "sandbox-checking-status" : shellOff ? "sandbox-off-status" : "sandbox-status"}
        className={warning ? "min-w-0 border-warning text-warning" : "min-w-0 text-muted-foreground"}
        title={details}
        aria-description={details}
      >
        <span className="min-w-0 truncate">{label}</span>
      </Badge>
      {statusQueryFailed && onRetry ? (
        <Button type="button" size="sm" variant="ghost" onClick={onRetry} className="h-6 min-w-0 px-1 text-caption" title={retryLabel}>
          <span className="truncate">{retryLabel}</span>
        </Button>
      ) : null}
    </div>
  );
}
