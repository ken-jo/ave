import { Loader } from "../../../components/ui/loader.js";
import { AlertTriangle, CheckCircle2, ShieldQuestion, Wrench } from "lucide-react";
import { Badge } from "../../../components/ui/badge.js";
import { getToolDisplayName } from "../utils/tool-display.js";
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
  return t("permissionReviewStatusCard.approvalRequired", { level: riskLabel(entry.verdictLevel) });
}

function riskLabel(level: NonNullable<PermissionReviewEntry["verdictLevel"]>): string {
  if (level === "high") return t("permissionReviewStatusCard.riskHigh");
  return level === "medium" ? t("permissionReviewStatusCard.riskMedium") : t("permissionReviewStatusCard.riskLow");
}

/** The chip on a tool row may be cut, so it names the risk first and never cuts that word. */
function ChipLabel({ entry }: { entry: PermissionReviewEntry }) {
  if (entry.status !== "needs_approval" || entry.verdictLevel === undefined) {
    return <span className="truncate font-medium">{statusLabel(entry)}</span>;
  }
  return (
    <>
      <span className="font-medium">{riskLabel(entry.verdictLevel)}</span>
      <span className="truncate font-medium"> · {t("permissionReviewStatusCard.approvalRequiredPlain")}</span>
    </>
  );
}

/** The whole verdict in words, for the opened part of the tool row whose chip may be cut. */
export function PermissionReviewDetail({ entry }: { entry: PermissionReviewEntry }) {
  return (
    <p className="font-sans text-tiny text-foreground" data-testid="permission-review-detail">
      {statusLabel(entry)}{entry.reason ? ` — ${entry.reason}` : ""}
    </p>
  );
}

function toneClass(entry: PermissionReviewEntry): string {
  if (entry.status === "reviewing") {
    return "border-info-fill bg-info-wash text-foreground [&>svg]:text-info-fill";
  }
  if (entry.status === "auto_approved") {
    return "border-success-fill bg-success-wash text-foreground [&>svg]:text-success-fill";
  }
  if (
    entry.status === "failed" ||
    entry.verdictLevel === "high"
  ) {
    return "border-destructive-fill bg-destructive-wash text-foreground [&>svg]:text-destructive-fill";
  }
  return "border-warning-fill bg-warning-wash text-foreground [&>svg]:text-warning-fill";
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
 * without one the chip is a plain cell with a title, nothing to focus.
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
  const reason = variant === "attached" ? entry.reason : undefined;
  // The chip is the same in both places; only the element that carries the entry's identity differs.
  // Its last column may shrink to nothing: on a narrow row the chip gives way before the name does, down to its icon and risk word.
  const columns = entry.status === "needs_approval" && entry.verdictLevel !== undefined ? "grid-cols-[auto_auto_minmax(0,auto)]" : "grid-cols-[auto_minmax(0,auto)]";
  const chipClass = `inline-grid max-w-full shrink-[999999] items-center gap-1 whitespace-nowrap rounded border px-1.5 py-0.5 text-tiny [&_svg]:h-3 [&_svg]:w-3 ${columns} ${toneClass(entry)}`;
  const chipBody = (
    <>
      <StatusIcon entry={entry} />
      <ChipLabel entry={entry} />
    </>
  );
  if (variant === "attached") {
    const chip = (
      <div
        data-testid="permission-review-status-card"
        data-status={entry.status}
        data-variant="attached"
        {...liveRegion}
        tabIndex={reason ? 0 : undefined}
        title={reason ? undefined : statusLabel(entry)}
        className={chipClass}
      >
        {chipBody}
      </div>
    );
    if (!reason) return chip;
    return (
      <Tooltip>
        <TooltipTrigger asChild>{chip}</TooltipTrigger>
        <TooltipContent side="top" className="max-w-xs">{statusLabel(entry)} — {reason}</TooltipContent>
      </Tooltip>
    );
  }
  // Until its call can be identified the verdict is a transcript row of its own. It is drawn as the tool row it will sit on: the
  // same row box, the tool's name and source first, then the chip. When the row arrives, the verdict is already where it stays.
  return (
    <div
      data-transcript-row={rowKey}
      data-testid="permission-review-status-card"
      data-status={entry.status}
      data-variant="standalone"
      {...liveRegion}
      className={`w-full max-w-full min-w-0 rounded-md text-dense text-muted-foreground${enter ? " ave-anim-message-in" : ""}`}
    >
      <div className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5">
        <span className="flex min-w-0 max-w-full items-center gap-2 overflow-hidden">
          <Wrench className="h-3 w-3 flex-shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate font-medium" title={entry.toolName}>{getToolDisplayName(entry.toolName)}</span>
          <Badge variant="outline" className="max-w-[160px] shrink-0 truncate px-1 py-0 text-tiny">{source}</Badge>
        </span>
        <span className={chipClass} title={statusLabel(entry)}>{chipBody}</span>
      </div>
      {entry.approvalPurpose?.confidence === "sufficient" && (
        <div className="min-w-0 truncate px-3 pb-1.5 text-dense text-muted-foreground">
          {tComp("permissionReviewStatusCard.purposeLabel")} {entry.approvalPurpose.text}
        </div>
      )}
    </div>
  );
}
