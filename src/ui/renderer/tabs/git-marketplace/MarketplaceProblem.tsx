/** Policy refusals offer no bypass; warnings require confirmation. Localize failure text and scrub credentials before
 * exposing raw host messages through Copy details. */
import { REPORTABLE_EXTENSION_CODES } from "../../../../shared/error-report.js";
import { ReportProblemButton } from "../../components/ReportProblem.js";
import { AlertCircle, AlertTriangle, Lock } from "lucide-react";
import { Button } from "../../../../components/ui/button.js";
import { useTranslation } from "../../../../i18n/react.js";
import { cn } from "../../../../lib/utils.js";
import { scrubDiagnosticSecrets } from "../../../../shared/dlp.js";
import type { GitMarketplaceErrorCode, GitMarketplaceFailure } from "../../../../shared/git-marketplace.js";
import { allowableWarning, allowRisk, duplicatedSourceId, failureCommand, failureText, type FailureSubject } from "./labels.js";

/** Codes the organization decided: shown as policy, never as the user's mistake. */
const POLICY_CODES: ReadonlySet<GitMarketplaceErrorCode> = new Set(["SOURCE_POLICY_BLOCKED", "PACKAGE_POLICY_BLOCKED", "PACKAGE_REQUIRED_BY_POLICY"]);

export type MarketplaceProblemProps =
  | {
      tone?: undefined;
      failure: GitMarketplaceFailure;
      /** What the failure is about, so the sentence offers only actions the user has there (`failureText`). */
      subject: FailureSubject;
      /** What *Copy details* copies instead of the code and main's message. */
      details?: string;
      /** Confirm what a failure that a confirmation resolves asks for (*Allow…*); shown only for such a failure. */
      onAllow?: () => void;
      /** The *Allow…* button's text, when the place names it more exactly. */
      allowLabel?: string;
      /** Open the source a refused add duplicates (*Show <id>*, §18.8); shown only for such a refusal. */
      onShowSource?: (id: string) => void;
      className?: string;
      testId?: string;
    }
  | {
      /** A failure outside the marketplace's codes (a settings write, an import), with its own sentence. */
      tone: "error";
      text: string;
      /** The raw text behind *Copy details*. */
      details: string;
      className?: string;
      testId?: string;
    }
  | {
      tone: "warning";
      /** What is being asked about, above the sentences (the Add dialog's "Before Ave connects"). */
      title?: string;
      /** The risk, as full sentences: one per warning when several are asked together. */
      text: string | readonly string[];
      onContinue: () => void;
      onCancel: () => void;
      className?: string;
      testId?: string;
    };

function failureDetails(failure: GitMarketplaceFailure): string {
  const reason = failure.detail ? ` · ${failure.detail.reason}` : "";
  return `${failure.code}${reason}\n${failure.message}`;
}

export function MarketplaceProblem(props: MarketplaceProblemProps) {
  const { t } = useTranslation();

  if (props.tone === "warning") {
    const texts = typeof props.text === "string" ? [props.text] : props.text;
    return (
      <div
        role="alert"
        className={cn("space-y-2 rounded-md border border-warning-fill bg-warning-wash px-3 py-2 text-body-sm text-foreground [&>svg]:text-warning-fill", props.className)}
        data-testid={props.testId}
        data-tone="warning"
      >
        {props.title && <p className="font-medium" data-testid={props.testId ? `${props.testId}:title` : undefined}>{props.title}</p>}
        {texts.map((text) => (
          <p key={text} className="flex gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{text}</span>
          </p>
        ))}
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={props.onCancel} data-testid={props.testId ? `${props.testId}:cancel` : undefined}>{t("common.cancel")}</Button>
          <Button size="sm" onClick={props.onContinue} data-testid={props.testId ? `${props.testId}:continue` : undefined}>{t("gitMarketplace.action.continue")}</Button>
        </div>
      </div>
    );
  }

  const failure = props.tone === "error" ? null : props.failure;
  const policy = failure !== null && POLICY_CODES.has(failure.code)
    && (failure.code !== "PACKAGE_POLICY_BLOCKED" || !failure.detail || failure.detail.reason === "organization-policy");
  const allowable = failure !== null && allowableWarning(failure) !== null;
  // Where Allow… is offered here, the risk it accepts is said here too.
  const risk = allowable && props.tone !== "error" && props.onAllow ? allowRisk(t, failure!) : null;
  const command = failure === null ? null : failureCommand(failure);
  const duplicated = failure === null ? null : duplicatedSourceId(failure);
  const showSource = duplicated !== null && props.tone !== "error" ? props.onShowSource : undefined;
  const text = props.tone === "error" ? props.text : failureText(t, props.failure, props.subject);
  const details = scrubDiagnosticSecrets(props.tone === "error" ? props.details : (props.details ?? failureDetails(props.failure)));
  return (
    <div
      role="alert"
      className={cn(
        "space-y-2 rounded-md border px-3 py-2 text-body-sm",
        policy
          ? "border-border bg-muted/(--opacity-light) text-foreground"
          : allowable
            ? "border-warning-fill bg-warning-wash text-foreground [&>svg]:text-warning-fill"
            : "border-destructive-fill bg-destructive-wash text-foreground [&>svg]:text-destructive-fill",
        props.className,
      )}
      data-testid={props.testId}
      data-tone={policy ? "policy" : allowable ? "warning" : "error"}
    >
      {policy && (
        <p className="flex items-center gap-1.5 text-micro font-medium text-muted-foreground">
          <Lock className="size-3.5" aria-hidden="true" />
          {t("gitMarketplace.policy.setByOrganization")}
        </p>
      )}
      <p className="flex gap-2">
        {allowable ? <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning-fill" aria-hidden="true" /> : !policy && <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive-fill" aria-hidden="true" />}
        <span className="break-words">{text}</span>
      </p>
      {risk !== null && (
        <p className="break-words font-medium" data-testid={props.testId ? `${props.testId}:risk` : undefined}>
          {risk}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {showSource && duplicated !== null && (
          <Button size="sm" className="max-w-full" title={duplicated} onClick={() => showSource(duplicated)} data-testid={props.testId ? `${props.testId}:show-source` : undefined}>
            <span className="truncate">{t("gitMarketplace.action.showSource", { id: duplicated })}</span>
          </Button>
        )}
        {allowable && props.tone !== "error" && props.onAllow && (
          <Button size="sm" onClick={props.onAllow} data-testid={props.testId ? `${props.testId}:allow` : undefined}>
            {props.allowLabel ?? t("gitMarketplace.action.allow")}
          </Button>
        )}
        {command !== null && (
          <Button size="sm" variant="outline" onClick={() => void navigator.clipboard?.writeText(command)}>
            {t("gitMarketplace.action.copyCommand")}
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={() => void navigator.clipboard?.writeText(details)}>
          {t("gitMarketplace.action.copyDetails")}
        </Button>
        {props.tone !== "error" && REPORTABLE_EXTENSION_CODES.has(props.failure.code) && (
          <ReportProblemButton problem={{ kind: "extension", code: props.failure.code }} />
        )}
      </div>
    </div>
  );
}
