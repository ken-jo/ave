import { useBoardDropTarget } from "./BoardDragSurface.js";
import { useDroppable } from "@dnd-kit/core";
import { Segmented, type SegmentedOption } from "../../../../components/ui/segmented.js";
import { t } from "../../../../i18n/runtime.js";
import type { WorkBoardStage } from "../../../../shared/work-board-lifecycle.js";
import { BOARD_STAGE_LABELS } from "./BoardMoveDialog.js";
import { guideAnchor, type GuideAnchorName } from "../../onboarding/surface-guides.js";

/** The key a narrow board uses for its open stage, and the test id each tab carries. */
export type BoardStageKey = "planned" | "in-progress" | "review" | "completed";

const STAGE_OF: Record<BoardStageKey, WorkBoardStage> = {
  planned: "planned",
  "in-progress": "in_progress",
  review: "review",
  completed: "completed",
};

/** One stage tab's drop target: the droppable ref, the marks the drag surface reads, and the refusal a held card would meet. */
function useStageTab(key: BoardStageKey, count: number): SegmentedOption<BoardStageKey> {
  const stage = STAGE_OF[key];
  const { disabled, refusal } = useBoardDropTarget(stage);
  const { setNodeRef, isOver } = useDroppable({ id: `tab:${stage}`, data: { stage }, disabled });
  return {
    value: key,
    label: <>{t(BOARD_STAGE_LABELS[stage])} <span className="tabular-nums">{count}</span></>,
    testId: `work-board-tab-${key}`,
    title: refusal ? t(`workBoard.${refusal}`) : undefined,
    ref: setNodeRef,
    attributes: { "data-board-stage": stage, "data-drop-enabled": !disabled, "data-drop-target": (!disabled && isOver) || undefined },
    // The ring is the drop target's function while a card is held over the tab, keyed to the mark the drag surface reads.
    className: "data-drop-target:ring-2 data-drop-target:ring-ring",
  };
}

/**
 * A narrow board's stage tabs. They swap the column shown, so they are tabs; by owner decision on #876 they are the
 * segmented track in its tab semantics (docs/DESIGN.md, Depth rule 9): a sunken track, the open tab on the one raised
 * plate, the others flat. Each tab is also a drop target. A stage that refuses a held card stays selectable: refusing the
 * drop is not disabling the tab.
 */
export function BoardStageTabs({ value, onValueChange, counts, guide }: {
  value: BoardStageKey;
  onValueChange: (key: BoardStageKey) => void;
  counts: Readonly<Record<BoardStageKey, number>>;
  /** The surface guide anchor these tabs stand for. */
  guide?: GuideAnchorName;
}) {
  const planned = useStageTab("planned", counts.planned);
  const inProgress = useStageTab("in-progress", counts["in-progress"]);
  const review = useStageTab("review", counts.review);
  const completed = useStageTab("completed", counts.completed);
  return (
    <Segmented
      semantics="tabs"
      size="sm"
      aria-label={t("workBoard.panelTitle")}
      value={value}
      onValueChange={onValueChange}
      options={[planned, inProgress, review, completed]}
      className="shrink-0"
      data-testid="work-board-status-tabs"
      {...(guide ? guideAnchor(guide) : {})}
    />
  );
}
