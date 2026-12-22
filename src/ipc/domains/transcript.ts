import { z } from "zod";
import { randomId } from "../../memory/transcript-index-format.js";
import { expireTranscriptCopies, transferTranscript } from "../../main/transcript-copy.js";
import { isPiiRedactionEnabled } from "../../shared/dlp.js";
import { isValidSessionId } from "../../shared/session-id.js";
import { mainWindowForContents } from "../../main/app-state.js";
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
  const enabled = () => process.env.AVE_TRANSCRIPT_WINDOW === "1";
  if (enabled()) void expireTranscriptCopies().catch(() => {});
  const sessionId = z.string().max(128).refine(isValidSessionId);
  const transfer = z.union([
    z.strictObject({ action: z.enum(["copy", "save"]), sessionId, text: z.string().min(1) }),
    z.strictObject({ action: z.literal("show"), sessionId, receipt: z.uuid() }),
  ]);
  ipcMain.handle(CHANNELS.transcript.transfer, (event, input: unknown, group: unknown) => {
    const channel = CHANNELS.transcript.transfer;
    const refused = { ok: false, error: "transfer-failed" };
    if (!enabled()) return refused;
    if (!validateHostRendererSender(event) || event.senderFrame !== event.sender.mainFrame ||
      typeof group !== "string" || !group.trim() || group !== group.trim() || group.length > 1024) {
      auditUnauthorized(channel);
      return refused;
    }
    const parsed = transfer.safeParse(input);
    if (!parsed.success) return refused;
    try {
      const owner = capture(event, group, channel);
      const window = mainWindowForContents(event.sender);
      if (!owner || !window) return refused;
      const open = { sessionId: parsed.data.sessionId, surface: { kind: "live" }, requestId: randomId() } as const;
      const pii = isPiiRedactionEnabled();
      return transferTranscript(parsed.data, owner.document, window, () =>
        !!owner.admit(open) && pii === isPiiRedactionEnabled());
    } catch { return refused; }
  });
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
