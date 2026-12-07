import type { PermissionEvaluationContext } from "../../types.js";
import { useTranslation } from "../../../../i18n/react.js";
import { t } from "../../../../i18n/runtime.js";
import { categoryLabel, ReviewRow } from "./PermissionDecisionCard.js";
import { displayHostPath, revealHiddenCharacters } from "../../../../shared/display-safe-text.js";

// One path per line: a hidden character or a line break inside a path is spelled, so a row is always one whole path.
function formatList(values: readonly string[], emptyText: string): string {
  return values.length > 0 ? values.map((value) => revealHiddenCharacters(value, { lineBreaks: true })).join("\n") : emptyText;
}

export function formatEvaluationLimits(context?: PermissionEvaluationContext): string {
  if (!context) return t("permissionEvaluationContextPanel.noContext");
  return [
    `policy=${context.policyMode}`,
    `headless=${context.headless ? "yes" : "no"}`,
    `cwd=${displayHostPath(context.executionCwd)}`,
    `allowedDirectories=${context.allowedDirectories.length}`,
  ].join(" · ");
}

export function PermissionEvaluationContextPanel({
  context,
}: {
  context?: PermissionEvaluationContext;
}) {
  const { t } = useTranslation();

  if (!context) {
    return (
      <section
        className="rounded-md border border-warning/(--opacity-medium) bg-warning/(--opacity-subtle) px-3 py-2 text-micro"
        data-testid="permission-evaluation-context-missing"
      >
        {t("permissionEvaluationContextPanel.missingPayload")}
      </section>
    );
  }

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
          {context.policyMode} · {context.headless ? "headless" : "foreground"} · {context.version}
        </ReviewRow>
        <ReviewRow label={t("permissionEvaluationContextPanel.labelSource")}>
          {context.source} · {categoryLabel(context.category)} · {context.trustOrigin}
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
              `framework=${context.reviewerFrameworkVersion}`,
              `pathFields=${context.pathFields.join(", ") || "(none)"}`,
              `sensitive=${context.sensitivePathsAdjacent.join(", ") || "(none)"}`,
            ].join("\n")}
          </pre>
        </ReviewRow>
      </div>
    </details>
  );
}
