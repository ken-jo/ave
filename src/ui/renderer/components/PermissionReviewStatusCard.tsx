import { Loader } from "../../../components/ui/loader.js";
import { AlertTriangle, CheckCircle2, ShieldQuestion } from "lucide-react";
import type { ChatEntry } from "../../../lib/chat-stream-state.js";
import { t } from "../../../i18n/runtime.js";
import { useTranslation } from "../../../i18n/react.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip.js";
import { useStatusLiveRegion } from "./transcript-log-context.js";
import { useEntersLive } from "../../../components/ui/motion/enter-scope.js";
import { toolArrivalId } from "../utils/history.js";

type PermissionReviewEntry = Extract<ChatEntry, { kind: "permission_review" }>;

function statusLabel(entry: PermissionReviewEntry): string {
  if (entry.status === "reviewing") return t("permissionReviewStatusCard.reviewing");
  if (entry.status === "auto_approved") return t("permissionReviewStatusCard.autoApproved");
  if (entry.status === "failed") return t("permissionReviewStatusCard.failed");
  // No level: no reviewer ran for this request (a host-terminal card asks the person directly), so there is no review to call complete.
  if (entry.verdictLevel === undefined) return t("permissionReviewStatusCard.approvalRequiredPlain");
  const level =
    entry.verdictLevel === "high" ? t("permissionReviewStatusCard.riskHigh") :
    entry.verdictLevel === "medium" ? t("permissionReviewStatusCard.riskMedium") :
    t("permissionReviewStatusCard.riskLow");
  return t("permissionReviewStatusCard.approvalRequired", { level });
}

function toneClass(entry: PermissionReviewEntry): string {
  if (entry.status === "reviewing") {
    return "border-info/(--opacity-medium) bg-info/(--opacity-faint) text-info";
  }
  if (entry.status === "auto_approved") {
    return "border-success/(--opacity-medium) bg-success/(--opacity-faint) text-success";
  }
  if (
    entry.status === "failed" ||
    entry.verdictLevel === "high"
  ) {
    return "border-destructive/(--opacity-medium) bg-destructive/(--opacity-faint) text-destructive";
  }
  return "ave-warning-outline border-warning/(--opacity-medium) bg-warning/(--opacity-subtle) text-warning";
}

function StatusIcon({ entry }: { entry: PermissionReviewEntry }) {
  if (entry.status === "reviewing") return <Loader size={14} />;
  if (entry.status === "auto_approved") {
    return <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />;
  }
  if (
    entry.status === "failed" ||
    entry.verdictLevel === "high"
  ) {
    return <AlertTriangle className="h-3.5 w-3.5 shrink-0" />;
  }
  return <ShieldQuestion className="h-3.5 w-3.5 shrink-0" />;
}

/**
 * `attached` is the variant rendered inside the tool row that the verdict
 * belongs to (ToolGroupCard). Tool name and source are already on that row, so
 * the chip carries only the verdict — which is also the exact field set that
 * survives persistence, keeping live and reloaded transcripts identical. The
 * reviewer's one-line rationale (`reason`) rides on the chip as a tooltip;
 * without one the chip is a plain cell — nothing to hover, nothing to focus.
 */
export function PermissionReviewStatusCard({
  rowKey,
  entry,
  variant = "standalone",
}: {
  rowKey?: string;
  entry: PermissionReviewEntry;
  variant?: "standalone" | "attached";
}) {
  const { t: tComp } = useTranslation();
  const liveRegion = useStatusLiveRegion();
  // Attached to a tool row, the row carries the arrival; standalone, the card is its own transcript entry.
  const enter = useEntersLive(variant === "standalone" ? toolArrivalId(entry) : undefined);
  const source = entry.source === "plugin" ? tComp("permissionReviewStatusCard.sourcePlugin") :
    entry.source === "mcp" ? "MCP" :
    entry.source === "builtin" ? tComp("permissionReviewStatusCard.sourceBuiltin") :
    tComp("permissionReviewStatusCard.sourceUnknown");
  if (variant === "attached") {
    const reason = entry.reason;
    const chip = (
      <div
        data-testid="permission-review-status-card"
        data-status={entry.status}
        data-variant="attached"
        {...liveRegion}
        tabIndex={reason ? 0 : undefined}
        className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded border px-1.5 py-0.5 text-tiny [&_svg]:h-3 [&_svg]:w-3 ${toneClass(entry)}`}
      >
        <StatusIcon entry={entry} />
        <span className="min-w-0 truncate font-medium">{statusLabel(entry)}</span>
      </div>
    );
    if (!reason) return chip;
    return (
      <Tooltip>
        <TooltipTrigger asChild>{chip}</TooltipTrigger>
        <TooltipContent side="top" className="max-w-xs">{reason}</TooltipContent>
      </Tooltip>
    );
  }
  return (
    <div
      data-transcript-row={rowKey}
      data-testid="permission-review-status-card"
      data-status={entry.status}
      data-variant="standalone"
      {...liveRegion}
      className={`w-full max-w-full min-w-0 rounded-md border px-3 py-2 text-micro${enter ? " ave-anim-message-in" : ""} ${toneClass(entry)}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <StatusIcon entry={entry} />
        <span className="shrink-0 font-semibold">{statusLabel(entry)}</span>
        <span className="min-w-0 truncate text-muted-foreground">
          {entry.toolName} · {source}
        </span>
      </div>
      {entry.approvalPurpose?.confidence === "sufficient" && (
        <div className="mt-1 min-w-0 truncate pl-5 text-dense text-muted-foreground">
          {tComp("permissionReviewStatusCard.purposeLabel")} {entry.approvalPurpose.text}
        </div>
      )}
    </div>
  );
}
