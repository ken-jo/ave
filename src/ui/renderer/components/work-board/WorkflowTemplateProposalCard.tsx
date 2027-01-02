import { WORK_BOARD } from "../../../../shared/ipc-channels.js";
import { workBoardDecisionProps } from "../../../../shared/work-board-decision-intent.js";
import { WorkflowProjects, workflowProject } from "./workflow-projects.js";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../../../components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.js";
import { useTranslation } from "../../../../i18n/react.js";
import { revealHiddenCharacters } from "../../../../shared/display-safe-text.js";
import { WorkflowTemplateDetails } from "./workflow-template-details.js";
import { WorkflowDraftReview } from "./WorkflowDraftReview.js";
import { WorkflowUnattendedMark } from "./WorkflowUnattendedMark.js";
import { isRecord } from "../../../../shared/is-record.js";
import { isWorkflowTemplateProposalId, WORKFLOW_TEMPLATE_PROPOSE_TOOL, type UnattendedQualification, type WorkflowTemplateProposal } from "../../../../shared/workflow-template-types.js";

function proposalIdFromResult(result: unknown): string | undefined {
  if (typeof result !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(result);
    if (isRecord(value) && value.status === "pending-confirmation" && isWorkflowTemplateProposalId(value.proposalId)) {
      return value.proposalId;
    }
  } catch {
    return undefined;
  }
}

export function WorkflowTemplateProposalCard({ name, result, completed }: {
  name: string;
  result: unknown;
  completed: boolean;
}) {
  const id = completed && name === WORKFLOW_TEMPLATE_PROPOSE_TOOL ? proposalIdFromResult(result) : undefined;
  return id ? <Proposal key={id} id={id} /> : null;
}

function Proposal({ id }: { id: string }) {
  const projects = useContext(WorkflowProjects);
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [proposal, setProposal] = useState<WorkflowTemplateProposal>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<UnattendedQualification>();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<"workflowTemplates.unavailable" | "workflowTemplates.saveFailed" | undefined>();
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const savedStatus = useRef<HTMLParagraphElement>(null);
  const focusAtSave = useRef<Element | null>(null);

  const isSaved = saved !== undefined;
  useLayoutEffect(() => {
    if (!isSaved) return;
    const previousFocus = focusAtSave.current;
    focusAtSave.current = null;
    if (previousFocus && (document.activeElement === previousFocus || document.activeElement === document.body)) {
      savedStatus.current?.focus();
    }
  }, [isSaved]);

  const missing = proposal?.draft.scope.kind === "project" && !workflowProject(proposal.draft.scope, projects);

  async function openProposal(proposalId: string) {
    setProposal(undefined);
    setEditing(false);
    setError(undefined);
    setBusy(true);
    setOpen(true);
    try {
      const response = await window.aveApi.getWorkflowTemplateProposal(proposalId);
      if (response.ok && response.value.id === proposalId) setProposal(response.value);
      else setError("workflowTemplates.unavailable");
    } catch {
      setError("workflowTemplates.unavailable");
    } finally {
      setBusy(false);
    }
  }

  function handleSaved(qualification: UnattendedQualification) {
    const active = document.activeElement;
    focusAtSave.current = active === trigger.current || dialog.current?.contains(active) ? active : null;
    setSaved(qualification);
    setOpen(false);
  }

  async function handleConfirm() {
    if (!proposal || proposal.id !== id || busy || missing) return;
    setError(undefined);
    setBusy(true);
    try {
      const response = await window.aveApi.confirmWorkflowTemplate(proposal.id, {
        expectedGraphHash: proposal.graphHash,
        expectedDraftRevision: proposal.id,
      });
      if (response.ok) {
        handleSaved(response.value.unattended);
      } else if (response.error === "no-draft" || response.error === "stale-draft" || response.error === "scope-not-authorised") {
        setError("workflowTemplates.unavailable");
        setProposal(undefined);
      } else setError("workflowTemplates.saveFailed");
    } catch {
      setError("workflowTemplates.saveFailed");
    } finally {
      setBusy(false);
    }
  }

  if (saved) return <div className="px-3 text-body-sm">
    <p role="status" tabIndex={-1} ref={savedStatus}>{t("workflowTemplates.saved")}</p>
    <WorkflowUnattendedMark qualification={saved} />
  </div>;
  return (
    <>
      <Button ref={trigger} type="button" variant="outline" size="sm" className="m-2" disabled={busy} onClick={() => void openProposal(id)}>
        {t("workflowTemplates.review")}
      </Button>
      <Dialog open={open} onOpenChange={next => { if (!busy) setOpen(next); }}>
        <DialogContent ref={dialog} size={editing ? "2xl" : "lg"} onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }}>
          <DialogHeader>
            <DialogTitle>{proposal ? revealHiddenCharacters(proposal.draft.name, { lineBreaks: true }) : t("workflowTemplates.review")}</DialogTitle>
            <DialogDescription>{t(editing ? "workflowTemplates.editProposal" : "workflowTemplates.confirmationDescription")}</DialogDescription>
          </DialogHeader>
          {proposal && editing ? (
            <WorkflowDraftReview api={window.aveApi} templateId={null} initialDraft={proposal.draft} projects={projects}
              onBusyChange={setBusy} onSaved={({ unattended }) => handleSaved(unattended)} />
          ) : (
            <>
              {proposal && <WorkflowTemplateDetails projects={projects} {...proposal} />}
              {busy && <p role="status" className="text-body-sm">{t(proposal ? "workflowTemplates.saving" : "workBoard.loadingLabel")}</p>}
              {error && <p role="alert" className="text-body-sm ave-mark-destructive">{t(error)}</p>}
            </>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={busy}>{t("workBoard.cancelButton")}</Button>
            {!editing && <>
              {proposal && <Button type="button" variant="outline" disabled={busy} onClick={() => setEditing(true)}>{t("workflowTemplates.editProposal")}</Button>}
              <Button type="button" {...(proposal && workBoardDecisionProps(WORK_BOARD.templateConfirm, proposal.id, { expectedGraphHash: proposal.graphHash, expectedDraftRevision: proposal.id }))} onClick={() => void handleConfirm()} disabled={!proposal || busy || missing}>
                {t("workflowTemplates.confirmSave")}
              </Button>
            </>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
