import { useEffect, useMemo, useState, type ReactNode } from "react";
import { t } from "../../../../i18n/runtime.js";
import type { ApprovalRequest, AveApi } from "../../types.js";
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
 * The parked tool approvals of a project's board items, for a 확인 필요 stack hosted away from the board (the project home): the
 * same set the board counts (`parkedApprovalsByItem`), each item's lanes under its title. Titles are read from the board's store;
 * until one arrives the item is named as the board names an item it does not list.
 */
export function useParkedToolApprovals(
  api: Pick<AveApi, "getWorkBoardItem">, scopeRoot: string | undefined, isDefault: boolean,
): { count: number; cards: ReactNode } | undefined {
  const { queue } = useApprovalSurface();
  const byItem = useMemo(() => parkedApprovalsByItem(queue, scopeRoot, isDefault), [queue, scopeRoot, isDefault]);
  const ids = [...byItem.keys()].sort((a, b) => a - b).join(",");
  const [titles, setTitles] = useState<ReadonlyMap<number, string>>(() => new Map());
  useEffect(() => {
    if (ids === "") return undefined;
    let cancelled = false;
    void Promise.all(ids.split(",").map(async (id) => {
      // A title that cannot be read leaves the board's own name for an item it does not list; the card and its decision stand.
      const result = await api.getWorkBoardItem(Number(id)).catch(() => null);
      return result && "status" in result && result.status === "found" ? [Number(id), result.item.title] as const : null;
    })).then((found) => {
      if (cancelled) return;
      setTitles(new Map(found.filter((entry) => entry !== null)));
    });
    return () => { cancelled = true; };
  }, [api, ids]);
  if (byItem.size === 0) return undefined;
  const count = [...byItem.values()].reduce((total, requests) => total + requests.length, 0);
  const cards = [...byItem].map(([id, requests]) => (
    <div key={id} className="space-y-1">
      <ApprovalLanes title={titles.get(id) ?? t("workApprovals.stageToolApprovals")} requests={requests} />
    </div>
  ));
  return { count, cards };
}
