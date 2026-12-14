/** The approval dock card for an `egress-host` ask: a sandboxed shell call needs consent to connect to a host. It draws the one decision row every approval card shares (owner 2026-10-25, unified approval card): Deny ▾ | Allow for session ▾ | Allow once. An allow left as it is answers `allow-once` with the grant of that lifetime (This session, This project, Always, from the scopes the host offered); Always deny, and an allow whose rule the person edited, first saves a `Network(...)` host rule and then answers once. The host refuses any scope it did not offer. */
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "../../../../i18n/react.js";
import type { ApprovalChoice, ApprovalRequest } from "../../types.js";
import { useApprovalSurfaceNotice, type ApprovalDecisionExtras } from "../../hooks/use-approval.js";
import { canonicalStringify } from "../../../../shared/canonical-json.js";
import { HOME_FOLDER_REFUSED, resolveUserApprovalVerdict } from "../../../../shared/permissions-events.js";
import { ApprovalDecisionBar, committedAllowChoice, decisionSlotsDisabled, editedRuleFor, useApprovalDecisionState } from "./ApprovalDecisionBar.js";
import { ApprovalHelp } from "./ApprovalHelp.js";
import { conversationAskDecisionModel, networkAnswer, networkDecisionModel, oneShotDecisionModel, ruleSaveErrorText, type ApprovalCardChoice, type ApprovalDecisionModel } from "./approval-decision.js";

import { choiceOutcomeText, describeChoiceOutcome, egressTargetLabel } from "./approval-choice-outcome.js";

type Decide = (choice: ApprovalChoice, pattern?: string, extras?: ApprovalDecisionExtras) => void;

/** Answers a network ask from the decision row: saves the host rule a choice carries (through the same host-checked record as every card rule), then answers the gate. A refused save leaves the request pending and says why. */
function useNetworkAnswer(request: ApprovalRequest, decide: Decide, model: ApprovalDecisionModel): {
  readonly answer: (choice: ApprovalCardChoice, editedRule?: string) => void;
  readonly recording: boolean;
  readonly error: string | null;
  /** The host's warning on a saved rule (a wildcard host allow decides only sandboxed commands' connections). */
  readonly warning: string | null;
} {
  const { t } = useTranslation();
  const notice = useApprovalSurfaceNotice();
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const activeRequestId = useRef(request.id);
  const recordingRef = useRef(false);
  activeRequestId.current = request.id;
  useEffect(() => {
    setError(null);
    setWarning(null);
    setRecording(false);
    recordingRef.current = false;
  }, [request.id]);
  const answer = useCallback((choice: ApprovalCardChoice, editedRule?: string) => {
    const payload = request.egressHost;
    if (payload === undefined || recordingRef.current) return;
    if (request.explicitAskRule) {
      if (choice === "deny-once") decide(choice);
      if (choice === "allow-once" || choice === "allow-session") decide(choice, undefined, { egressScope: "once" });
      return;
    }
    const asked = networkAnswer(payload, choice, editedRule);
    // A refused home folder cannot keep a project or always grant: the card answers once and says why.
    const homeFolderRefused = request.homeFolderRefused === true && (asked.egressScope === "project" || asked.egressScope === "always");
    const plan = homeFolderRefused ? { ...asked, egressScope: "once" as const } : asked;
    const notifyHomeRefusal = () => {
      const outcome = describeChoiceOutcome({ model, request }, choice, { editedRule, homeFolderRefused: true });
      if (outcome !== null) notice?.(choiceOutcomeText(t, outcome, "notice"));
    };
    if (homeFolderRefused) notifyHomeRefusal();
    const respond = () => {
      if (activeRequestId.current !== request.id) return;
      if (plan.egressScope === undefined) decide(plan.choice);
      else decide(plan.choice, undefined, { egressScope: plan.egressScope });
    };
    const rule = plan.rule;
    if (rule === undefined) {
      respond();
      return;
    }
    const failure = t("toolApprovalDialog.ruleDecisionSaveFailed");
    recordingRef.current = true;
    setRecording(true);
    setError(null);
    void (async () => {
      try {
        const result = await window.ave?.userApproval?.record({
          requestId: request.id,
          toolName: request.toolName,
          args: canonicalStringify(request.args ?? {}),
          source: request.source ?? "builtin",
          decision: rule.action,
          scope: rule.scope === "session" ? "session" : "persistent",
          rule,
          verdictAtApproval: resolveUserApprovalVerdict(request),
          nlJustification: null,
          trustOrigin: request.trustOrigin,
          approvalCacheKey: request.approvalCacheKey,
        });
        if (!result?.ok && result?.error === HOME_FOLDER_REFUSED) {
          // A flagged durable allow already displayed the outcome for the invocation.
          if (!homeFolderRefused) {
            notifyHomeRefusal();
          }
          respond();
          return;
        }
        if (!result?.ok) {
          if (activeRequestId.current === request.id) setError(ruleSaveErrorText(result, failure));
          return;
        }
        // The rule is saved; the host's warning is shown with the row (the card said the same while the rule was edited).
        if (result.warning === "wildcard-allow-sandboxed-only" && activeRequestId.current === request.id) {
          const outcome = describeChoiceOutcome({ model, request }, choice, { editedRule });
          if (outcome?.rule?.warningKey !== undefined) setWarning(t(outcome.rule.warningKey));
        }
        respond();
      } catch {
        if (activeRequestId.current === request.id) setError(failure);
      } finally {
        recordingRef.current = false;
        if (activeRequestId.current === request.id) setRecording(false);
      }
    })();
  }, [request, decide, model, t, notice]);
  return { answer, recording, error, warning };
}

/** The shared decision row for a network ask, with its save error under it. */
function NetworkDecisionRow({
  request,
  locked,
  model,
  decide,
  compact = false,
}: {
  request: ApprovalRequest;
  locked: boolean;
  model: ApprovalDecisionModel;
  decide: Decide;
  compact?: boolean;
}): ReactElement | null {
  const { t } = useTranslation();
  const { answer, recording, error, warning } = useNetworkAnswer(request, decide, model);
  const state = useApprovalDecisionState(request.id);
  const [helpRequestId, setHelpRequestId] = useState<string | null>(null);
  const disabled = decisionSlotsDisabled(model, state, { locked: locked || recording });
  const outcomeFor = (choice: ApprovalCardChoice) => describeChoiceOutcome({ model, request }, choice, {
    editedRule: editedRuleFor(model, state, choice) ?? undefined,
  });
  const selection = state.selected === null ? null : outcomeFor(state.selected);
  const committed = committedAllowChoice(model, state.selected);
  const allowOutcome = committed === null ? null : outcomeFor(committed);
  const durableAllows = (["allow-project", "allow-everywhere"] as const).flatMap(choice => {
    const outcome = outcomeFor(choice);
    return outcome === null ? [] : [{ outcome, label: t(model.options[choice].labelKey) }];
  });
  const refusedAllows = durableAllows.filter(({ outcome }) => outcome.reason === "homeFolderRefused");
  const sameRefusal = refusedAllows[0]?.outcome;
  return (
    <div className="min-w-0 space-y-1">
      {request.homeFolderRefused === true ? (
        <ApprovalHelp
          model={model}
          personOnly={request.humanOnlyFloor === true}
          manualRerun={request.manualRerunApproval === true}
          askRule={request.explicitAskRule === true}
          outcomeFor={outcomeFor}
          showReviewDetails={false}
          open={helpRequestId === request.id}
          onOpenChange={(open) => setHelpRequestId(open ? request.id : null)}
        />
      ) : null}
      <ApprovalDecisionBar model={model} state={state} disabled={disabled} onCommit={answer} compact={compact} stackWhenNarrow={compact}
        outcome={selection} />
      {sameRefusal !== undefined ? (
        <p className="min-w-0 break-words text-micro text-muted-foreground" data-testid="egress-approval-scope-hint">
          {refusedAllows.map(({ label }) => label).join(" / ")}{" · "}{choiceOutcomeText(t, sameRefusal, "hint")}
        </p>
      ) : null}
      {allowOutcome?.subject.kind === "destination" && allowOutcome.subject.directAsk ? (
        <p className="text-micro text-muted-foreground" data-testid="egress-approval-scope-hint">{choiceOutcomeText(t, allowOutcome, "hint")}</p>
      ) : null}
      {selection?.action === "deny" && selection.reason === "homeFolderRefused" ? (
        <p className="text-micro text-muted-foreground" data-testid="approval-refused-deny-scope">{choiceOutcomeText(t, selection, "hint")}</p>
      ) : null}
      {error ? (
        <p className="text-dense text-destructive" role="alert" data-testid="egress-approval-save-error">{error}</p>
      ) : null}
      {warning ? (
        <p className="text-dense font-medium text-warning" role="note" data-testid="egress-approval-save-warning">{warning}</p>
      ) : null}
      {durableAllows.length > 0 && durableAllows.every(({ outcome }) => outcome.persisted && outcome.subject.kind === "destination") ? (
        <p className="min-w-0 break-words text-micro text-muted-foreground">{t("egressApprovalCard.revokeHint")}</p>
      ) : null}
    </div>
  );
}

/** An egress ask with no payload: the shared row, Deny only (its Always deny refused, since there is no host to name). */
function InvalidEgressRequest({ request, locked, onDecide }: { request: ApprovalRequest; locked: boolean; onDecide: Decide }): ReactElement {
  const { t } = useTranslation();
  const state = useApprovalDecisionState(request.id);
  const model = oneShotDecisionModel("toolApprovalDialog.networkRuleUnavailable");
  const disabled = decisionSlotsDisabled(model, state, { locked });
  return (
    <div className="space-y-2 p-3 text-micro" data-testid="egress-approval-card" role="alert">
      <p className="text-destructive">{t("egressApprovalCard.invalid")}</p>
      <ApprovalDecisionBar model={model} state={state} disabled={disabled} hideAllows
        onCommit={(choice) => { if (choice === "deny-once") onDecide("deny-once"); }} />
    </div>
  );
}

const TOOL_LABELS: Record<string, string> = { bash: "Bash", powershell: "PowerShell" };

export function EgressHostApprovalCard({
  request,
  conversationLabel,
  interactionLocked = false,
  onDecide,
}: {
  request: ApprovalRequest;
  conversationLabel: string;
  interactionLocked?: boolean;
  onDecide: (choice: ApprovalChoice, pattern?: string, extras?: ApprovalDecisionExtras) => void;
}): ReactElement {
  const { t } = useTranslation();
  const payload = request.egressHost;
  const tool = TOOL_LABELS[request.toolName] ?? request.toolName;
  if (payload === undefined) {
    // A request of this kind always carries its payload; one that does not can only be denied, from the same decision row with its allows hidden.
    return <InvalidEgressRequest request={request} locked={interactionLocked} onDecide={onDecide} />;
  }
  const target = egressTargetLabel(payload.host, payload.port);
  const model = request.explicitAskRule ? conversationAskDecisionModel(request.allowedChoices?.includes("allow-session") === true)
    : networkDecisionModel(payload, request.sessionId);
  const session = describeChoiceOutcome({ model, request }, "allow-session");
  const once = describeChoiceOutcome({ model, request }, "allow-once");
  const localNote = session?.lifetime === "conversation" ? "egressApprovalCard.localWarningConversation"
    : once?.lifetime === "one-connection" ? "egressApprovalCard.localWarningConnection" : "egressApprovalCard.localWarning";
  return (
    <section
      className="flex min-w-0 flex-col gap-3 px-3 py-2 sm:px-4 sm:py-3"
      data-testid="egress-approval-card"
      data-approval-request-id={request.id}
      data-egress-host={payload.host}
      data-egress-port={payload.port}
    >
      <div className="min-w-0 space-y-1">
        <h3 className="text-body-sm font-semibold">{t("egressApprovalCard.title")}</h3>
        <p className="min-w-0 break-words text-micro text-muted-foreground">
          {request.humanOnlyFloor ? t("approvalHelp.personOnly")
            : request.manualRerunApproval ? t("approvalHelp.manualRerun")
            : request.explicitAskRule ? t("approvalHelp.askRule")
            : t("egressApprovalCard.body", { tool })}
        </p>
        <code className="block min-w-0 break-all font-mono text-micro font-semibold" data-testid="egress-approval-target">
          {target}
        </code>
        {payload.network === "local" ? (
          <p role="note" className="min-w-0 break-words text-micro font-medium text-warning" data-testid="egress-approval-local-warning">
            {t(localNote)}
          </p>
        ) : null}
        {payload.network === "unverified" ? (
          <p role="note" className="min-w-0 break-words text-micro font-medium text-warning" data-testid="egress-approval-unverified-warning">
            {t("egressApprovalCard.unverifiedWarning")}
          </p>
        ) : null}
        <p className="min-w-0 break-words text-micro text-muted-foreground">
          {t("egressApprovalCard.conversation", { conversation: conversationLabel })}
        </p>
      </div>
      <NetworkDecisionRow request={request} model={model} locked={interactionLocked} decide={onDecide} />
    </section>
  );
}
