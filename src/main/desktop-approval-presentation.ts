import { writeSync } from "node:fs";
import type {
  BaseWindow, MessageBoxOptions, MessageBoxReturnValue, OpenDialogOptions,
  OpenDialogReturnValue, SaveDialogOptions, SaveDialogReturnValue,
} from "electron";
import { APPROVAL_REQUEST_CHANNEL, CHANNELS } from "../contract/app-contract.js";
import { type ApprovalCardPresenters, presentApproval, presentRequiredApproval } from "../permissions/approval-presentation.js";
import { contentsForSurface } from "./approval-surfaces.js";

export const desktopApprovalCardPresenters: ApprovalCardPresenters = {
  retireApproval(target, requestId, resolvedBy) {
    contentsForSurface(target)?.send(CHANNELS.approval.settled, { requestId, ...(resolvedBy === undefined ? {} : { resolvedBy }) });
  },
  retireQuestion(target, requestId) {
    contentsForSurface(target)?.send(CHANNELS.askUserQuestion.timeout, { requestId });
  },
  waitForRecovery: (target, signal) => new Promise(resolve => {
    const contents = contentsForSurface(target);
    if (!contents || signal?.aborted) return resolve(false);
    const finish = (recovered: boolean) => {
      contents.off("responsive", recover);
      contents.off("destroyed", detach);
      contents.off("render-process-gone", detach);
      contents.off("did-navigate", detach);
      contents.off("did-fail-provisional-load", handleCommittedErrorPage);
      signal?.removeEventListener("abort", detach);
      resolve(recovered);
    };
    const detach = () => finish(false);
    const recover = () => finish(true);
    const handleCommittedErrorPage = (_event: unknown, _code: number, _description: string, _url: string, isMainFrame: boolean) => {
      if (isMainFrame) detach();
    };
    contents.once("responsive", recover);
    contents.once("destroyed", detach);
    contents.once("render-process-gone", detach);
    contents.once("did-navigate", detach);
    contents.on("did-fail-provisional-load", handleCommittedErrorPage);
    signal?.addEventListener("abort", detach, { once: true });
  }),
  presentApprovalCard(target, card) {
    presentRequiredApproval(() => {
      const contents = contentsForSurface(target);
      if (!contents) throw new Error("no approval surface");
      contents.send(APPROVAL_REQUEST_CHANNEL, card);
    });
  },
  presentQuestionCard(target, card) {
    presentRequiredApproval(() => {
      const contents = contentsForSurface(target);
      if (!contents) throw new Error("no approval surface");
      contents.send(CHANNELS.askUserQuestion.request, card);
    });
  },
};

type DialogArgs<Options> = [options: Options] | [parent: BaseWindow, options: Options];

/** For background window mode, before the first dialog: nobody can answer a native dialog there, and showing one would take the owner's
 * foreground. Each is answered as closed: a picker is cancelled and a question gets no button, so no caller can read it as consent. A test
 * may put its own answer in place. */
export async function closeNativeDialogs(): Promise<void> {
  const { dialog } = await import("electron");
  const skipped = (kind: string) => console.info(`Native ${kind} dialog skipped in background window mode`);
  dialog.showOpenDialog = async () => { skipped("open"); return { canceled: true, filePaths: [] }; };
  dialog.showSaveDialog = async () => { skipped("save"); return { canceled: true, filePath: "" }; };
  dialog.showMessageBox = async () => { skipped("message"); return { response: -1, checkboxChecked: false }; };
  dialog.showErrorBox = (title, detail) => { writeSync(2, `${title}\n${detail}\n`); };
}

export async function pickNativeFiles(...args: DialogArgs<OpenDialogOptions>): Promise<OpenDialogReturnValue> {
  return await presentApproval(async () => {
    const { dialog } = await import("electron");
    return args.length === 1 ? dialog.showOpenDialog(args[0]) : dialog.showOpenDialog(args[0], args[1]);
  }) ?? { canceled: true, filePaths: [] };
}

export async function pickNativeSavePath(...args: DialogArgs<SaveDialogOptions>): Promise<SaveDialogReturnValue> {
  return await presentApproval(async () => {
    const { dialog } = await import("electron");
    return args.length === 1 ? dialog.showSaveDialog(args[0]) : dialog.showSaveDialog(args[0], args[1]);
  }) ?? { canceled: true, filePath: "" };
}

export async function showNativeMessage(...args: DialogArgs<MessageBoxOptions>): Promise<MessageBoxReturnValue | undefined> {
  return presentApproval(async () => {
    const { dialog } = await import("electron");
    return args.length === 1 ? dialog.showMessageBox(args[0]) : dialog.showMessageBox(args[0], args[1]);
  });
}

export async function showNativeError(title: string, detail: string): Promise<void> {
  await presentApproval(async () => {
    const { dialog } = await import("electron");
    dialog.showErrorBox(title, detail);
  });
}
