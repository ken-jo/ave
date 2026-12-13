/** A read-only replay of the approval card's help for Getting Started: sample data, the real help and decision row, and nothing that
 * can decide. It is not a `ToolApprovalContent`, so no record or answer path exists here; the row's buttons are all disabled. */
import { useMemo, useState, type ReactElement } from "react";
import { useTranslation } from "../../../../i18n/react.js";
import { ApprovalDecisionBar, useApprovalDecisionState } from "./ApprovalDecisionBar.js";
import { ApprovalHelp } from "./ApprovalHelp.js";
import { exactDecisionModel } from "./approval-decision.js";

const SAMPLE_REQUEST_ID = "approval-help-sample";
const SAMPLE_DISABLED = [true, true, true] as const;

function sampleDecides(): never {
  throw new Error("The sample approval card decides nothing");
}

export function ApprovalHelpSample(): ReactElement {
  const { t } = useTranslation();
  // A web fetch card as an ordinary conversation shows it: its conversation allow is the site grant.
  const model = useMemo(() => exactDecisionModel({
    sessionOnly: false, hasSession: true, allowRefusalKey: null, denyRefusalKey: null, settingsEditing: false,
    sessionLabelKey: "toolApprovalDialog.siteAllow",
  }), []);
  const decision = useApprovalDecisionState(SAMPLE_REQUEST_ID);
  const target = t("approvalHelp.sampleTarget");
  const [helpOpen, setHelpOpen] = useState(true);
  return (
    <section aria-label={t("approvalHelp.sampleLabel")} className="min-w-0 space-y-2 rounded-lg border bg-card p-3" data-testid="approval-help-sample">
      <p className="text-body-sm font-semibold">{t("approvalHelp.sampleTitle")}</p>
      <pre className="whitespace-pre-wrap break-all text-micro">{target}</pre>
      <p className="rounded-md border-l-2 border-warning bg-warning/(--opacity-subtle) px-3 py-2 text-micro">{t("approvalHelp.sampleImpact")}</p>
      <ApprovalHelp model={model} session="conversation" personOnly={false} askRule={false} open={helpOpen} onOpenChange={setHelpOpen}
        scopeHints={{
          "allow-session": t("toolApprovalDialog.siteAllowScope", { site: "example.com" }),
          "allow-project": t("toolApprovalDialog.rememberScopeOrigin", { origin: "https://example.com", path: "sample-project" }),
          "allow-everywhere": t("toolApprovalDialog.rememberScopeOriginGlobal", { origin: "https://example.com" }),
        }} />
      <details>
        <summary className="text-micro">{t("toolApprovalDialog.reviewDetails")}</summary>
        <pre className="whitespace-pre-wrap break-all text-micro">{JSON.stringify({ url: target }, null, 2)}</pre>
      </details>
      <p className="text-tiny text-muted-foreground">{t("approvalHelp.sampleNote")}</p>
      <ApprovalDecisionBar model={model} state={decision} disabled={SAMPLE_DISABLED} onCommit={sampleDecides} />
    </section>
  );
}
