import { ipcRenderer } from "electron";
import { CHANNELS } from "../contract/app-contract.js";
import type { OwnComputersApi, OwnComputersMutationResult } from "../shared/own-computers.js";
import { ipcUserKeyboardIntent } from "./gesture-intent.js";

const change = (channel: string, payload: object = {}): Promise<OwnComputersMutationResult> =>
  ipcRenderer.invoke(channel, { ...payload, intent: ipcUserKeyboardIntent() }) as Promise<OwnComputersMutationResult>;

export function buildOwnComputersApiSurface(): OwnComputersApi {
  const channels = CHANNELS.ownComputers;
  return Object.freeze<OwnComputersApi>({
    snapshot: () => ipcRenderer.invoke(channels.snapshot),
    ask: (nodeId) => change(channels.ask, { nodeId }),
    cancel: () => change(channels.cancel),
    allow: (id, folderIds) => change(channels.allow, { id, folderIds }),
    decline: (id) => change(channels.decline, { id }),
    cut: (id) => change(channels.cut, { id }),
    onChanged(handler) {
      const listener = () => handler();
      ipcRenderer.on(channels.changed, listener);
      return () => ipcRenderer.removeListener(channels.changed, listener);
    },
  });
}
