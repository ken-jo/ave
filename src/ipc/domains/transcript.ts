import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { CHANNELS } from "../../contract/app-contract.js";
import type { PageRequests } from "../../shared/transcript-pages.js";
import { auditUnauthorized, UNAUTHORIZED_FRAME, validateHostRendererSender } from "../gated.js";
import { type PageOwner, pagesEnabled, TranscriptPageService } from "../transcript-page-service.js";

export type PaneAdmission = (windowId: number, tabId: string, sessionId: string) => ReturnType<PageOwner["admit"]>;

export function registerTranscriptHandlers(
  capture: (event: IpcMainInvokeEvent, group: string, channel: string) => PageOwner | undefined,
) {
  const service = new TranscriptPageService();
  function bind(action: keyof PageRequests) {
    const channel = CHANNELS.transcript[action];
    ipcMain.handle(channel, (event, input: unknown, group: unknown) => {
      if (!pagesEnabled()) {
        service.invalidate();
        return { ok: false, error: "disabled" };
      }
      if (!validateHostRendererSender(event) || event.senderFrame !== event.sender.mainFrame ||
        typeof group !== "string" || !group.trim() || group !== group.trim() || group.length > 1024) {
        auditUnauthorized(channel);
        return UNAUTHORIZED_FRAME;
      }
      try {
        const owner = capture(event, group, channel);
        if (owner) return service.dispatch(owner, action, input);
      } catch { /* Sender may disappear between frame and document checks. */ }
      return UNAUTHORIZED_FRAME;
    });
  }
  bind("open");
  bind("read");
  bind("locate");
  bind("ack");
  bind("cancel");
  bind("close");
  return service;
}
