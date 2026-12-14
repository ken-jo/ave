/** The approval card's "Why am I seeing this?" help (onboarding scenario `approval-card-v1`). It explains the card from the card's own
 * decision model and never decides: it reads the choices the row offers (`allowMenuChoices`, `defaultAllowChoice`, each option's
 * `offered` and `labelKey`), so it names a remembered scope only when this card offers it. It has no key handler, takes no focus by
 * itself, and its toggle is an ordinary button, so the card's decision keys and answers are the same with it open or closed. */
import { useId, type Ref, type ReactElement } from "react";
import { ChevronDown, HelpCircle } from "lucide-react";
import { Button } from "../../../../components/ui/button.js";
import { useTranslation } from "../../../../i18n/react.js";
import {
  allowMenuChoices,
  DECISION_LABEL_KEYS,
  defaultAllowChoice,
  type ApprovalCardChoice,
  type ApprovalDecisionModel,
  type RememberingChoice,
} from "./approval-decision.js";
import { choiceOutcomeText, type ChoiceOutcome } from "./approval-choice-outcome.js";

/** The remembered choices this card offers, in the order its row lists them: Always deny first, then the allow menu's. */
function offeredScopes(model: ApprovalDecisionModel): readonly RememberingChoice[] {
  return (["deny-always", ...allowMenuChoices(model)] as const).filter((choice) => model.options[choice].offered);
}

export function ApprovalHelp({
  model,
  personOnly,
  manualRerun = false,
  askRule,
  showReviewDetails = true,
  outcomeFor,
  open,
  onOpenChange,
  reasonRef,
}: {
  model: ApprovalDecisionModel;
  /** The host's reason for this card is one only a present person answers (a 질문† floor). */
  personOnly: boolean;
  manualRerun?: boolean;
  /** The user's own ask rule sent this request to a person. */
  askRule: boolean;
  showReviewDetails?: boolean;
  outcomeFor: (choice: ApprovalCardChoice) => ChoiceOutcome | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reasonRef?: Ref<HTMLParagraphElement>;
}): ReactElement {
  const { t } = useTranslation();
  const bodyId = useId();
  const scopes = offeredScopes(model);
  const middle = defaultAllowChoice(model);
  const once = outcomeFor("allow-once");
  const scopeText = (choice: ApprovalCardChoice) => {
    const outcome = outcomeFor(choice);
    return outcome === null ? "" : choiceOutcomeText(t, outcome);
  };
  const term = (labelKey: string, text: string) => (
    <>
      <span className="font-semibold text-foreground">{t(labelKey)}</span>
      {" · "}
      {text}
    </>
  );
  return (
    <div className="min-w-0 rounded-md border" data-testid="approval-help-disclosure">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-auto w-full min-w-0 justify-start gap-1.5 px-3 py-1.5 text-micro font-medium text-muted-foreground"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        data-testid="approval-help-toggle"
        onClick={() => onOpenChange(!open)}
      >
        <HelpCircle className="size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 text-left">{t("approvalHelp.toggle")}</span>
        <ChevronDown className={`size-3.5 shrink-0 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
      </Button>
      {open ? (
        <section id={bodyId} aria-label={t("approvalHelp.toggle")} className="min-w-0 space-y-1.5 border-t px-3 py-2 text-micro leading-relaxed text-muted-foreground" data-testid="approval-help">
          {showReviewDetails ? <p>{t("approvalHelp.request", { details: t("toolApprovalDialog.reviewDetails") })}</p> : null}
          {personOnly ? <p ref={reasonRef} data-testid="approval-help-person-only">{t("approvalHelp.personOnly")}</p>
            : manualRerun ? <p ref={reasonRef} data-testid="approval-help-manual-rerun">{t("approvalHelp.manualRerun")}</p>
            : askRule ? <p ref={reasonRef} data-testid="approval-help-ask-rule">{t("approvalHelp.askRule")}</p>
            : <p ref={reasonRef} data-testid="approval-help-why">{t("approvalHelp.why")}</p>}
          <ul className="space-y-1">
            <li data-testid="approval-help-once" data-choice="allow-once">{term(DECISION_LABEL_KEYS["allow-once"], scopeText("allow-once"))}</li>
            <li data-testid="approval-help-once" data-choice="deny-once">{term(DECISION_LABEL_KEYS["deny-once"], scopeText("deny-once"))}</li>
          </ul>
          {scopes.length > 0 ? (
            <>
              {!scopes.some(choice => outcomeFor(choice)?.reason === "homeFolderRefused") ? <p>{t("approvalHelp.scopeIntro")}</p> : null}
              <ul className="space-y-1">
                {scopes.map((choice) => (
                  <li key={choice} data-testid="approval-help-scope" data-choice={choice}>
                    {term(model.options[choice].labelKey, scopeText(choice))}
                  </li>
                ))}
              </ul>
              {middle !== null ? (
                <p data-testid="approval-help-middle-default">
                  {t("approvalHelp.middleDefault", { choice: t(model.options[middle].labelKey) })}
                </p>
              ) : null}
            </>
          ) : (
            once?.subject.kind === "destination" && once.lifetime === "invocation" ? null : <p data-testid="approval-help-no-memory">{t("approvalHelp.noMemory")}</p>
          )}
        </section>
      ) : null}
    </div>
  );
}
