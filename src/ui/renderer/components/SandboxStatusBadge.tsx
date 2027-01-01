import { TriangleAlert } from "lucide-react";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../components/ui/tooltip.js";
import { useTranslation } from "../../../i18n/react.js";
import type { SandboxCapabilityInfo } from "../../../shared/sandbox-capability-info.js";

const EXTENSION_STATUS = {
  off: { label: "sandboxStatus.limited", detail: "sandboxStatus.extensionsOff" },
  ready: { label: null, detail: "sandboxStatus.extensionsOn" },
  checking: { label: "sandboxStatus.checking", detail: "sandboxStatus.extensionsChecking" },
  rejected: { label: "sandboxStatus.limited", detail: "sandboxStatus.extensionsRejected" },
  unavailable: { label: "sandboxStatus.limited", detail: "sandboxStatus.extensionsUnavailable" },
  partial: { label: null, detail: "sandboxStatus.extensionsPartial" },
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
  const holderReadiness = capability?.extensionHolderReadiness;
  const workerRuntime = capability?.workerRuntime;
  const extensionReadiness = extensionPlan?.readiness ?? holderReadiness
    ?? (!workerRuntime ? "unknown" : !workerRuntime.available ? "off" : workerRuntime.kind === "full" ? "ready" : "partial");
  const extension = EXTENSION_STATUS[statusQueryFailed ? "unknown" : extensionReadiness];
  const extensionWarning = (extensionPlan?.requestedBackend === "mxc" || holderReadiness !== undefined)
    && extensionReadiness !== "off"
    && extension.label !== null;

  const containerUnavailable = capability?.containerShell?.state === "unavailable";
  const shellOff = plan !== undefined && !plan.sandboxed;
  const shellBlocked = plan?.mode === "blocked" && plan.fallbackReason !== "sandbox-start-pending";
  const shellChecking = shellOff && plan.requestedSandbox && capability?.windowsSubstrate?.mxc.state === "checking";
  if (!showAllStates && !statusQueryFailed && !containerUnavailable && !shellOff && !extensionWarning) return null;

  const labelKey = statusQueryFailed ? "sandboxStatus.unknownLabel"
    : shellBlocked ? "sandboxStatus.blocked"
    : shellChecking ? "sandboxStatus.checking"
    : shellOff ? "sandboxStatus.off"
    : containerUnavailable && plan?.sandboxed ? "sandboxStatus.limited"
    : extension.label ?? (plan?.sandboxed
      ? extensionReadiness === "ready" ? "sandboxStatus.on" : "sandboxStatus.shellOnLabel"
      : "sandboxStatus.unknownLabel");
  const reasonText = containerUnavailable ? t("sandboxStatus.shellUnavailable")
    : plan?.fallbackReason === "platform-unsupported" ? t("sandboxStatus.unsupported")
    : plan?.fallbackReason === "disabled-for-conversation" ? t("commandRoute.reason.conversation-off")
    : plan?.fallbackReason === "disabled-by-setting" ? t("sandboxStatus.disabled")
    : plan?.fallbackReason === "active-sandbox-not-shell-contained"
      ? t("sandboxStatus.shellUnavailable")
      : t("sandboxStatus.unavailable");
  const shellDetail = statusQueryFailed ? t("sandboxStatus.queryFailed")
    : shellBlocked ? t("sandboxStatus.shellBlocked")
    : shellChecking ? t("sandboxStatus.shellChecking")
    : shellOff ? t("sandboxStatus.shellOff", { reason: reasonText })
    : containerUnavailable
      ? t(plan?.sandboxed ? "sandboxStatus.containerUnavailable" : "sandboxStatus.containerUnavailableUnknown")
    : plan?.sandboxed ? t("sandboxStatus.shellOn")
    : t("sandboxStatus.shellUnknown");
  const extensionStatusDetail = t(extension.detail);
  const extensionDetail = !statusQueryFailed && capability?.workerRestartPending
    ? `${extensionStatusDetail} ${t("sandboxStatus.extensionsRestart")}`
    : extensionStatusDetail;
  const details = `${shellDetail}\n${extensionDetail}`;
  const warning = statusQueryFailed || containerUnavailable || shellOff || extension.label !== null;
  const testId = statusQueryFailed ? "sandbox-status-query-failed"
    : labelKey === "sandboxStatus.checking" && shellChecking ? "sandbox-checking-status"
    : labelKey === "sandboxStatus.off" ? "sandbox-off-status"
    : "sandbox-status";
  const retryLabel = t("sandboxStatus.retry");

  return (
    <div className="inline-flex shrink-0 items-center gap-1">
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge
              variant="outline"
              role="status"
              tabIndex={0}
              data-testid={testId}
              className={warning ? "border-warning-fill text-foreground [&>svg]:text-warning-fill" : "text-muted-foreground"}
              aria-description={details}
            >
              {warning && labelKey !== "sandboxStatus.checking" && (
                <TriangleAlert aria-hidden="true" className="mr-1 size-3.5 shrink-0 text-warning-fill" />
              )}
              <span className="truncate">{t(labelKey)}</span>
            </Badge>
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-[min(24rem,calc(100vw-1.5rem))] whitespace-pre-line">
            {details}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      {statusQueryFailed && onRetry ? (
        <Button type="button" size="sm" variant="ghost" onClick={onRetry} className="h-6 min-w-0 px-1 text-caption" title={retryLabel}>
          <span className="truncate">{retryLabel}</span>
        </Button>
      ) : null}
    </div>
  );
}
