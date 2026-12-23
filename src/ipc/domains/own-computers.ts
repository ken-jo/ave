// Pairing the person's own computers: every change needs live local input, and main resolves computers and folders by id.
import { CHANNELS } from "../../contract/app-contract.js";
import type { OwnComputers } from "../../main/own-computers.js";
import type { OwnComputerOpened, SentJobAnswer } from "../../shared/own-computers.js";
import { hasUserKeyboardIntentPayload, USER_KEYBOARD_REQUIRED } from "../../shared/chat-origin.js";
import { createCoreChannels, createCoreCommands, type CommandBody } from "../core-command.js";
import { announceStateChange } from "../state-changes.js";
import type { IpcDeps } from "../types.js";

const failed = (error: "own-computers-unavailable" | "own-computers-rejected") => ({ ok: false as const, error });

export function registerOwnComputersHandlers(deps: IpcDeps): void {
  const { ownComputers } = deps;
  const { handleRead, handleChange } = createCoreChannels(createCoreCommands());
  ownComputers?.subscribe(() => announceStateChange(deps, { change: "ownComputers" }));
  const { snapshot, ask, cancel, allow, decline, cut, open, allowEnvironment, declineEnvironment, allowWork, endWork, sendJob, readSentJob, stopSentJob } = CHANNELS.ownComputers;

  handleRead(snapshot, async () => {
    try {
      return ownComputers ? { ok: true as const, snapshot: await ownComputers.snapshot() } : failed("own-computers-unavailable");
    } catch {
      return failed("own-computers-unavailable");
    }
  });

  const needsGesture = (payload: unknown) => hasUserKeyboardIntentPayload(payload) ? undefined : USER_KEYBOARD_REQUIRED;
  const change = (channel: string, run: (computers: OwnComputers, body: CommandBody) => boolean | Promise<boolean>) =>
    handleChange(channel, async (body: CommandBody) => {
      if (!ownComputers) return failed("own-computers-unavailable");
      try {
        return await run(ownComputers, body) ? { ok: true as const } : failed("own-computers-rejected");
      } catch {
        return failed("own-computers-rejected");
      }
    }, undefined, needsGesture);
  const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;

  change(ask, (computers, { nodeId }) => {
    if (!isId(nodeId)) return false;
    computers.ask(nodeId);
    return true;
  });
  change(cancel, (computers) => {
    computers.cancel();
    return true;
  });
  change(allow, ({ receiver }, { id }) => isId(id) && receiver.allow(id));
  change(decline, ({ receiver }, { id }) => isId(id) && receiver.decline(id));
  change(cut, (computers, { id }) => isId(id) && computers.cut(id));

  handleChange(open, async ({ id }: CommandBody): Promise<OwnComputerOpened> => {
    if (!ownComputers?.views || !isId(id)) return { ok: false, error: "not-available" };
    return ownComputers.views.open(id).catch(() => ({ ok: false as const, error: "no-answer" as const }));
  }, undefined, needsGesture);
  change(allowEnvironment, ({ receiver }, { id }) => isId(id) && receiver.allowEnvironment(id));
  change(declineEnvironment, ({ receiver }, { id }) => isId(id) && receiver.declineEnvironment(id));

  change(allowWork, ({ work }, { computerId, folderIds }) => isId(computerId) && Array.isArray(folderIds) && folderIds.every(isId) && work.allow(computerId, folderIds));
  change(endWork, ({ work }, { computerId }) => isId(computerId) && work.end(computerId));

  const toOther = (run: (sent: OwnComputers["sent"], ids: [string, string, string], body: CommandBody) => Promise<SentJobAnswer>, last: "messageId" | "jobId") => async (body: CommandBody): Promise<SentJobAnswer> => {
    const { computerId, folderId, [last]: third } = body;
    if (!ownComputers || !isId(computerId) || !isId(folderId) || !isId(third)) return { ok: false, error: "refused" };
    return run(ownComputers.sent, [computerId, folderId, third], body).catch(() => ({ ok: false as const, error: "no-answer" as const }));
  };
  handleChange(sendJob, toOther(async (sent, ids, { text }) => typeof text === "string" && text.trim() ? sent.send(...ids, text) : { ok: false, error: "refused" }, "messageId"), undefined, needsGesture);
  handleRead(readSentJob, toOther((sent, ids) => sent.read(...ids), "jobId"));
  handleChange(stopSentJob, toOther((sent, ids) => sent.stop(...ids), "jobId"), undefined, needsGesture);
}
