import { desktopNotice } from "../boot/desktop-loopback.js";
import { CHANNELS } from "../contract/app-contract.js";
import type { StateChangedParams } from "../core-protocol/messages.js";
import { WORK_APPROVALS, WORK_BOARD } from "../shared/ipc-channels.js";
import type { IpcDeps } from "./types.js";
import { broadcastToAppWindows } from "./window-fanout.js";
import { deliverWorkBoardFailure } from "./work-board-project-scope.js";

const CHANNEL_OF = {
  telegram: CHANNELS.telegramConnection.changed,
  tailnetSharing: CHANNELS.tailnetSharing.changed,
  ownComputers: CHANNELS.ownComputers.changed,
  prompts: CHANNELS.prompts.updated,
  sessionTasks: CHANNELS.sessionTasks.changed,
  sessionGoal: CHANNELS.sessionGoal.changed,
  workApprovals: WORK_APPROVALS.changed,
  workTemplates: WORK_BOARD.templatesChanged,
  workItem: WORK_BOARD.itemChanged,
  workRunStarted: WORK_BOARD.runStarted,
  workRunFinished: WORK_BOARD.runFinished,
} as const satisfies Record<Exclude<StateChangedParams["change"], "workRunFailed">, string>;

/** The core says what changed; main tells every app window. */
export function announceStateChange(windows: Pick<IpcDeps, "getMainWindow" | "getAppWindows">, change: StateChangedParams): void {
  desktopNotice("core", "state/changed", notice => {
    if (notice.change === "workRunFailed") {
      deliverWorkBoardFailure(windows.getAppWindows?.() ?? [windows.getMainWindow()], notice.payload, notice.projectRoot);
      return;
    }
    broadcastToAppWindows(windows, CHANNEL_OF[notice.change], "payload" in notice ? notice.payload : {});
  })(change);
}
