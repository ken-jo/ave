import { useBoardDropTarget } from "./BoardDragSurface.js";
import { useDroppable } from "@dnd-kit/core";
import { t } from "../../../../i18n/runtime.js";
import type { WorkBoardStage } from "../../../../shared/work-board-lifecycle.js";
import { BOARD_STAGE_LABELS } from "./BoardMoveDialog.js";
import { SELECTED_ROW_RAISE } from "../sidebar/SelectionPlate.js";

/** A narrow board's stage tab. It swaps the column shown, so it is a tab, not a value track (docs/DESIGN.md, Depth rule 9):
 * the open tab stands on the raised selection plate, the others are flat. A tab is also a drop target; the ring it draws while
 * a card is held over it is that function, keyed to the same `data-drop-target` mark the drag surface reads. */

export function BoardStageTab({ stage, selected, count, onSelect }: { stage: WorkBoardStage; selected: boolean; count: number; onSelect: () => void }) {
  const { disabled, refusal } = useBoardDropTarget(stage);
  const { setNodeRef, isOver } = useDroppable({ id: `tab:${stage}`, data: { stage }, disabled });
  return (
    <button ref={setNodeRef} data-board-stage={stage} data-drop-enabled={!disabled} data-drop-target={!disabled && isOver || undefined} title={refusal ? t(`workBoard.${refusal}`) : undefined} type="button" role="tab" aria-selected={selected} onClick={onSelect}
      className={`rounded-md px-2.5 py-1 text-micro data-drop-target:ring-2 data-drop-target:ring-ring ${selected ? `${SELECTED_ROW_RAISE} font-semibold text-foreground` : "text-muted-foreground hover:bg-muted/(--opacity-half) hover:text-foreground"}`}
      data-testid={`work-board-tab-${stage === "in_progress" ? "in-progress" : stage}`}>
      {t(BOARD_STAGE_LABELS[stage])} <span className="tabular-nums">{count}</span>
    </button>
  );
}
