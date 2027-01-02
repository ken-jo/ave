import { useEffect, useMemo, useState } from "react";
import { t } from "../../../../i18n/runtime.js";
import type { ApprovalRequest, AveApi } from "../../types.js";
import type { ProjectIdentity } from "../../../../shared/project-identity.js";
import type { ParkedToolApprovals } from "./WorkApprovalStack.js";
import { useApprovalSurface } from "../../hooks/use-approval.js";
import { ApprovalLaneCard } from "../permissions/ApprovalDock.js";
import { parkedApprovalsByItem, stageApprovalLanes } from "../work-board/use-board-approvals.js";

/**
 * A run's tool approvals, one lane per stage session: each stage's head card is drawn and answered on its own, through the
 * window's one decision path (the same request, the same signed decide, wherever the card is shown).
 */
export function ApprovalLanes({ title, requests }: { title: string; requests: readonly ApprovalRequest[] }) {
  const surface = useApprovalSurface();
  const lanes = stageApprovalLanes(requests);
  if (lanes.length === 0) return null;
  return lanes.map((lane) => {
    const head = lane.requests[0];
    if (!head) throw new Error("stageApprovalLanes: a lane without a request");
    return (
      <div key={lane.stage?.stageId ?? "run"} className="space-y-1" data-testid="work-board-approval-lane" data-stage-id={lane.stage?.stageId ?? ""}>
        {lane.stage ? (
          <p className="truncate text-dense text-muted-foreground" data-testid="work-board-approval-lane-stage">
            {t("toolApprovalDialog.runStage", { stage: lane.stage.stageName })}
          </p>
        ) : null}
        <ApprovalLaneCard
          queue={lane.requests}
          conversationLabel={title}
          conversationTitle={title}
          proposedChoice={surface.proposal?.requestId === head.id ? surface.proposal.choice : null}
          onDecide={(choice, pattern, extras) => { void surface.decide(head.id, choice, pattern, extras); }}
          onOpenPermanentDeny={surface.openPermanentDeny}
          interactionLocked={surface.lockedRequestId === head.id}
          reviewerSuggestion={surface.reviewerSuggestion}
        />
      </div>
    );
  });
}

/**
 * The parked tool approvals every host of the 확인 필요 stack (the board, the project home) draws, for the mode the stack is in: every
 * project's in all-projects mode, the stack's project's otherwise (`parkedApprovalsByItem`). The count covers every parked request;
 * the cards leave out the item whose run the host draws elsewhere (the board's open run). Titles come from the host when it lists
 * the item, else from the board's store; until one arrives the item is named as the board names an item it does not list.
 */
export function useParkedToolApprovals(
  api: Pick<AveApi, "getWorkBoardItem">,
  project: ProjectIdentity | undefined,
  options: { titleOf?: (itemId: number) => string | undefined; drawnElsewhere?: number } = {},
): (allProjects: boolean) => ParkedToolApprovals | undefined {
  const { queue } = useApprovalSurface();
  const all = useMemo(() => parkedApprovalsByItem(queue, { allProjects: true }), [queue]);
  const mine = useMemo(
    () => parkedApprovalsByItem(queue, { allProjects: false, scopeRoot: project?.projectRoot, isDefault: project?.isDefault === true }),
    [queue, project?.projectRoot, project?.isDefault],
  );
  const { titleOf, drawnElsewhere } = options;
  const unknown = [...all.keys()].filter((id) => titleOf?.(id) === undefined).sort((a, b) => a - b).join(",");
  const [fetched, setFetched] = useState<ReadonlyMap<number, string>>(() => new Map());
  useEffect(() => {
    if (unknown === "") return undefined;
    let cancelled = false;
    void Promise.all(unknown.split(",").map(async (id) => {
      // A title that cannot be read leaves the board's own name for an item it does not list; the card and its decision stand.
      const result = await api.getWorkBoardItem(Number(id)).catch(() => null);
      return result && "status" in result && result.status === "found" ? [Number(id), result.item.title] as const : null;
    })).then((found) => {
      if (cancelled) return;
      setFetched(new Map(found.filter((entry) => entry !== null)));
    });
    return () => { cancelled = true; };
  }, [api, unknown]);
  return (allProjects) => {
    const byItem = allProjects ? all : mine;
    if (byItem.size === 0) return undefined;
    const count = [...byItem.values()].reduce((total, requests) => total + requests.length, 0);
    const cards = [...byItem].filter(([id]) => id !== drawnElsewhere).map(([id, requests]) => (
      <div key={id} className="space-y-1">
        <ApprovalLanes title={titleOf?.(id) ?? fetched.get(id) ?? t("workApprovals.stageToolApprovals")} requests={requests} />
      </div>
    ));
    return { count, cards };
  };
}
