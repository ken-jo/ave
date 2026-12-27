// Pairing the person's own computers: every change needs live local input, and main resolves computers and folders by id.
import { CHANNELS } from "../../contract/app-contract.js";
import type { OwnComputers } from "../../main/own-computers.js";
import { isValidSessionId } from "../../shared/session-id.js";
import type { GiveWorkResult, NgrokConnectResult, OwnComputerOpened } from "../../shared/own-computers.js";
import { hasUserKeyboardIntentPayload, USER_KEYBOARD_REQUIRED } from "../../shared/chat-origin.js";
import { createCoreChannels, createCoreCommands, type CommandBody } from "../core-command.js";
import { announceStateChange } from "../state-changes.js";
import type { IpcDeps } from "../types.js";

const failed = (error: "own-computers-unavailable" | "own-computers-rejected") => ({ ok: false as const, error });

export function registerOwnComputersHandlers(deps: IpcDeps): void {
  const { ownComputers } = deps;
  const { handleRead, handleChange } = createCoreChannels(createCoreCommands());
  ownComputers?.subscribe(() => announceStateChange(deps, { change: "ownComputers" }));
  const { snapshot, ask, cancel, allow, decline, cut, openNgrok, closeNgrok, newNgrokKey, dropNgrokKey, connectNgrok, noticedNgrok, open, allowEnvironment, declineEnvironment, allowWork, endWork, stopJob, undoJob, giveWork, givenJobs, stopGivenJob, closeGivenJob, leaveWork, askNow } = CHANNELS.ownComputers;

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
  change(allow, ({ receiver }, { id }) => isId(id) && (receiver?.allow(id) ?? false));
  change(decline, ({ receiver }, { id }) => isId(id) && (receiver?.decline(id) ?? false));
  change(cut, (computers, { id }) => isId(id) && computers.cut(id));

  change(openNgrok, (computers, { time }) => computers.openNgrok(time));
  change(closeNgrok, async ({ tunnel }) => {
    await tunnel?.close();
    return tunnel?.state().state === "closed";
  });
  change(newNgrokKey, ({ tunnel }, { folderIds }) => (folderIds === null || Array.isArray(folderIds) && folderIds.every(isId)) && (tunnel?.newKey(folderIds) ?? false));
  change(dropNgrokKey, ({ tunnel }) => {
    tunnel?.dropKey();
    return tunnel !== null;
  });
  handleChange(connectNgrok, async ({ line }: CommandBody): Promise<NgrokConnectResult> => {
    if (!ownComputers || typeof line !== "string") return { ok: false, error: "bad-key" };
    return ownComputers.connect(line).catch(() => ({ ok: false as const, error: "own-computers-rejected" as const }));
  }, undefined, needsGesture);
  change(noticedNgrok, ({ tunnel }, { id }) => isId(id) && (tunnel?.noticed(id) ?? false));

  handleChange(open, async ({ id }: CommandBody): Promise<OwnComputerOpened> => {
    if (!ownComputers?.views || !isId(id)) return { ok: false, error: "not-available" };
    return ownComputers.views.open(id).catch(() => ({ ok: false as const, error: "no-answer" as const }));
  }, undefined, needsGesture);
  change(allowEnvironment, ({ receiver }, { id }) => isId(id) && (receiver?.allowEnvironment(id) ?? false));
  change(declineEnvironment, ({ receiver }, { id }) => isId(id) && (receiver?.declineEnvironment(id) ?? false));

  change(allowWork, ({ work }, { computerId, folderIds }) => isId(computerId) && Array.isArray(folderIds) && folderIds.every(isId) && work.allow(computerId, folderIds));
  change(endWork, (computers, { computerId }) => isId(computerId) && computers.endWork(computerId));

  change(stopJob, (computers, { id }) => isId(id) && computers.stopJob(id));
  handleChange(undoJob, async ({ id }: CommandBody) => {
    const undone = await (isId(id) ? ownComputers?.undoJob(id) : undefined);
    return undone?.ok ? { ok: true as const } : { ok: false as const, error: undone?.error === "code-restore-conflict" ? "changed" as const : "own-computers-rejected" as const };
  }, undefined, needsGesture);
  change(stopGivenJob, ({ given }, { id }) => isId(id) && given.stop(id));
  change(closeGivenJob, ({ given }, { id }) => isId(id) && given.close(id));
  change(leaveWork, ({ given }, { computerId }) => isId(computerId) && given.leave(computerId));
  change(askNow, ({ given }, { computerId }) => isId(computerId) && given.askNow(computerId));

  handleChange(giveWork, async ({ conversationId, computerId, folderId, text }: CommandBody): Promise<GiveWorkResult> => {
    if (!ownComputers || !isValidSessionId(conversationId) || !isId(computerId) || !isId(folderId) || typeof text !== "string" || !text.trim()) return { ok: false, error: "own-computers-rejected" };
    try {
      return await ownComputers.given.give({ conversationId, computerId, folderId, text });
    } catch {
      return { ok: false, error: "own-computers-rejected" };
    }
  }, undefined, needsGesture);
  handleRead(givenJobs, async ({ conversationId }: CommandBody) => isId(conversationId) ? ownComputers?.given.jobs(conversationId) ?? [] : []);
}
