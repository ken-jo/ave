import type { PermissionEvaluationContext } from "../../types.js";
import { useTranslation } from "../../../../i18n/react.js";
import { t } from "../../../../i18n/runtime.js";
import { categoryLabel, ReviewRow } from "./PermissionDecisionCard.js";
import { displayHostPath, revealHiddenCharacters } from "../../../../shared/display-safe-text.js";
import { normalizeExecutionMode, type ExecutionModeDisplay } from "../../../../shared/permission-mode.js";
import { SOURCE_BADGE } from "../../constants.js";
import { trustOriginLabel } from "../../utils/trust-origin-label.js";

const MODE_LABEL_KEYS: Record<ExecutionModeDisplay, string> = {
  strict: "permissionModeBadge.labelStrict",
  auto: "permissionModeBadge.labelAuto",
  allow: "permissionModeBadge.labelAllow",
  unknown: "permissionModeBadge.labelUnknown",
};

/** The mode as the mode picker names it, with its noun. A value the picker does not know (a host with no mode) is shown as it is. */
function modeLabel(policyMode: string): string {
  const mode = normalizeExecutionMode(policyMode);
  return mode === "unknown" ? policyMode : t("permissionEvaluationContextPanel.mode", { mode: t(MODE_LABEL_KEYS[mode]) });
}

// One path per line: a hidden character or a line break inside a path is spelled, so a row is always one whole path.
function formatList(values: readonly string[], emptyText: string): string {
  return values.length > 0 ? values.map((value) => revealHiddenCharacters(value, { lineBreaks: true })).join("\n") : emptyText;
}

/** The limits a shell command runs under, as one sentence: the mode, the working folder and how many folders it may reach. */
export function formatEvaluationLimits(context?: PermissionEvaluationContext): string {
  if (!context) return t("permissionEvaluationContextPanel.noContext");
  const limits = t("permissionEvaluationContextPanel.limits", {
    mode: modeLabel(context.policyMode),
    cwd: displayHostPath(context.executionCwd),
    count: context.allowedDirectories.length,
  });
  return context.headless ? `${limits} · ${t("permissionEvaluationContextPanel.unattended")}` : limits;
}

export function PermissionEvaluationContextPanel({
  context,
}: {
  context?: PermissionEvaluationContext;
}) {
  const { t } = useTranslation();

  // A request made outside the tool pipeline carries no such record. There is nothing to read and nothing to do about
  // it, so the card shows no section; the limits row says it once.
  if (!context) return null;

  return (
    <details
      className="min-w-0 rounded-md border bg-muted/(--opacity-light)"
      data-testid="permission-evaluation-context"
    >
      <summary className="cursor-pointer px-3 py-2 text-micro font-semibold">
        {t("permissionEvaluationContextPanel.title")}
      </summary>
      <div className="border-t">
        <ReviewRow label={t("permissionEvaluationContextPanel.labelPolicy")}>
          {modeLabel(context.policyMode)} · {t(context.headless ? "permissionEvaluationContextPanel.unattended" : "permissionEvaluationContextPanel.attended")}
        </ReviewRow>
        <ReviewRow label={t("permissionEvaluationContextPanel.labelSource")}>
          {SOURCE_BADGE[context.source] ?? context.source} · {categoryLabel(context.category)} · {trustOriginLabel(context.trustOrigin)}
        </ReviewRow>
        <ReviewRow label={t("permissionEvaluationContextPanel.labelWorkingDir")}>
          <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono text-dense">
            {revealHiddenCharacters(context.executionCwd, { lineBreaks: true })}
          </pre>
        </ReviewRow>
        <ReviewRow label={t("permissionEvaluationContextPanel.labelAllowedPaths")}>
          <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono text-dense">
            {formatList(context.allowedDirectories, t("permissionEvaluationContextPanel.emptyAllowedPaths"))}
          </pre>
        </ReviewRow>
        <ReviewRow label={t("permissionEvaluationContextPanel.labelTargetPaths")}>
          <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono text-dense">
            {formatList(context.targetFilePaths, t("permissionEvaluationContextPanel.emptyTargetPaths"))}
          </pre>
        </ReviewRow>
        <ReviewRow label={t("permissionEvaluationContextPanel.labelReviewerInput")}>
          <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono text-dense">
            {[
              t("permissionEvaluationContextPanel.reviewerPathFields", { fields: context.pathFields.join(", ") || t("permissionEvaluationContextPanel.none") }),
              t("permissionEvaluationContextPanel.reviewerSensitive", { paths: context.sensitivePathsAdjacent.join(", ") || t("permissionEvaluationContextPanel.none") }),
            ].join("\n")}
          </pre>
        </ReviewRow>
      </div>
    </details>
  );
}
