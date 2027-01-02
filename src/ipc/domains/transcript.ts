import { z } from "zod";
import { expireTranscriptCopies, transferTranscript } from "../../main/transcript-copy.js";
import { isPiiRedactionEnabled } from "../../shared/dlp.js";
import { isValidSessionId } from "../../shared/session-id.js";
import { mainWindowForContents } from "../../main/app-state.js";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { CHANNELS } from "../../contract/app-contract.js";
import { auditUnauthorized, validateHostRendererSender } from "../gated.js";

export function registerTranscriptHandlers(
  capture: (event: IpcMainInvokeEvent, group: string, channel: string) => { document: AbortSignal; admit(sessionId: string): boolean } | undefined,
) {
  void expireTranscriptCopies().catch(() => {});
  const sessionId = z.string().max(128).refine(isValidSessionId);
  const transfer = z.union([
    z.strictObject({ action: z.literal("copy"), sessionId, text: z.string().min(1) }),
    z.strictObject({ action: z.literal("show"), sessionId, receipt: z.uuid() }),
  ]);
  ipcMain.handle(CHANNELS.transcript.transfer, (event, input: unknown, group: unknown) => {
    const channel = CHANNELS.transcript.transfer;
    const refused = { ok: false, error: "transfer-failed" };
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
      const pii = isPiiRedactionEnabled();
      return transferTranscript(parsed.data, owner.document, window, () =>
        owner.admit(parsed.data.sessionId) && pii === isPiiRedactionEnabled());
    } catch { return refused; }
  });
}
