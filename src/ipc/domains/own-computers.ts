// Pairing the person's own computers: every change needs live local input, and main resolves computers and folders by id.
import { CHANNELS } from "../../contract/app-contract.js";
import type { OwnComputers } from "../../main/own-computers.js";
import { hasUserKeyboardIntentPayload, USER_KEYBOARD_REQUIRED } from "../../shared/chat-origin.js";
import { createCoreChannels, createCoreCommands, type CommandBody } from "../core-command.js";
import { announceStateChange } from "../state-changes.js";
import type { IpcDeps } from "../types.js";

const failed = (error: "own-computers-unavailable" | "own-computers-rejected") => ({ ok: false as const, error });

export function registerOwnComputersHandlers(deps: IpcDeps): void {
  const { ownComputers } = deps;
  const { handleRead, handleChange } = createCoreChannels(createCoreCommands());
  ownComputers?.subscribe(() => announceStateChange(deps, { change: "ownComputers" }));
  const { snapshot, ask, cancel, allow, decline, cut } = CHANNELS.ownComputers;

  handleRead(snapshot, async () => {
    try {
      return ownComputers ? { ok: true as const, snapshot: await ownComputers.snapshot() } : failed("own-computers-unavailable");
    } catch {
      return failed("own-computers-unavailable");
    }
  });

  const change = (channel: string, run: (computers: OwnComputers, body: CommandBody) => boolean | Promise<boolean>) =>
    handleChange(channel, async (body: CommandBody) => {
      if (!ownComputers) return failed("own-computers-unavailable");
      try {
        return await run(ownComputers, body) ? { ok: true as const } : failed("own-computers-rejected");
      } catch {
        return failed("own-computers-rejected");
      }
    }, undefined, (payload) => hasUserKeyboardIntentPayload(payload) ? undefined : USER_KEYBOARD_REQUIRED);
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
  change(allow, ({ receiver }, { id, folderIds }) => isId(id) && Array.isArray(folderIds) && folderIds.every(isId) && receiver.allow(id, folderIds));
  change(decline, ({ receiver }, { id }) => isId(id) && receiver.decline(id));
  change(cut, (computers, { id }) => isId(id) && computers.cut(id));
}
