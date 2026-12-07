import { writeSync } from "node:fs";
import type {
  BaseWindow, MessageBoxOptions, MessageBoxReturnValue, OpenDialogOptions,
  OpenDialogReturnValue, SaveDialogOptions, SaveDialogReturnValue,
} from "electron";
import { APPROVAL_REQUEST_CHANNEL, CHANNELS } from "../contract/app-contract.js";
import { type ApprovalCardPresenters, presentApproval, presentRequiredApproval } from "../permissions/approval-presentation.js";
import { createLogger } from "../lib/logger.js";
import { isBackgroundWindowRuntime } from "./e2e-window-presentation.js";

const log = createLogger("desktop-approval-presentation");

export const desktopApprovalCardPresenters: ApprovalCardPresenters = {
  presentApprovalCard(target, card) {
    presentRequiredApproval(() => target.send(APPROVAL_REQUEST_CHANNEL, card));
  },
  presentQuestionCard(target, card) {
    presentRequiredApproval(() => target.send(CHANNELS.askUserQuestion.request, card));
  },
};

type DialogArgs<Options> = [options: Options] | [parent: BaseWindow, options: Options];

function presentNativeDialog<T>(
  kind: string,
  present: () => T,
  reportInBackground?: () => void,
): T | undefined {
  return presentApproval(() => {
    if (!isBackgroundWindowRuntime()) return present();
    log.info({ kind }, "Native dialog skipped in background window mode");
    reportInBackground?.();
    return undefined;
  });
}

export async function pickNativeFiles(...args: DialogArgs<OpenDialogOptions>): Promise<OpenDialogReturnValue> {
  return presentNativeDialog("open", async () => {
    const { dialog } = await import("electron");
    return args.length === 1 ? dialog.showOpenDialog(args[0]) : dialog.showOpenDialog(args[0], args[1]);
  }) ?? { canceled: true, filePaths: [] };
}

export async function pickNativeSavePath(...args: DialogArgs<SaveDialogOptions>): Promise<SaveDialogReturnValue> {
  return presentNativeDialog("save", async () => {
    const { dialog } = await import("electron");
    return args.length === 1 ? dialog.showSaveDialog(args[0]) : dialog.showSaveDialog(args[0], args[1]);
  }) ?? { canceled: true, filePath: "" };
}

export async function showNativeMessage(...args: DialogArgs<MessageBoxOptions>): Promise<MessageBoxReturnValue | undefined> {
  return presentNativeDialog("message", async () => {
    const { dialog } = await import("electron");
    return args.length === 1 ? dialog.showMessageBox(args[0]) : dialog.showMessageBox(args[0], args[1]);
  });
}

export async function showNativeError(title: string, detail: string): Promise<void> {
  await presentNativeDialog("error", async () => {
    const { dialog } = await import("electron");
    dialog.showErrorBox(title, detail);
  }, () => {
    writeSync(2, `${title}\n${detail}\n`);
  });
}
