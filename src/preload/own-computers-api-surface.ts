import { ipcRenderer } from "electron";
import { CHANNELS } from "../contract/app-contract.js";
import type { OwnComputerOpened, OwnComputersApi, OwnComputersMutationResult, SentJobAnswer } from "../shared/own-computers.js";
import { ipcUserKeyboardIntent } from "./gesture-intent.js";

const change = <T = OwnComputersMutationResult>(channel: string, payload: object = {}): Promise<T> =>
  ipcRenderer.invoke(channel, { ...payload, intent: ipcUserKeyboardIntent() }) as Promise<T>;

export function buildOwnComputersApiSurface(): OwnComputersApi {
  const channels = CHANNELS.ownComputers;
  return Object.freeze<OwnComputersApi>({
    snapshot: () => ipcRenderer.invoke(channels.snapshot),
    ask: (nodeId) => change(channels.ask, { nodeId }),
    cancel: () => change(channels.cancel),
    allow: (id) => change(channels.allow, { id }),
    decline: (id) => change(channels.decline, { id }),
    cut: (id) => change(channels.cut, { id }),
    open: (id) => change<OwnComputerOpened>(channels.open, { id }),
    allowEnvironment: (id) => change(channels.allowEnvironment, { id }),
    declineEnvironment: (id) => change(channels.declineEnvironment, { id }),
    allowWork: (computerId, folderIds) => change(channels.allowWork, { computerId, folderIds }),
    endWork: (computerId) => change(channels.endWork, { computerId }),
    sendJob: (computerId, folderId, messageId, text) => change<SentJobAnswer>(channels.sendJob, { computerId, folderId, messageId, text }),
    readSentJob: (computerId, folderId, jobId) => ipcRenderer.invoke(channels.readSentJob, { computerId, folderId, jobId }),
    stopSentJob: (computerId, folderId, jobId) => change<SentJobAnswer>(channels.stopSentJob, { computerId, folderId, jobId }),
    onChanged(handler) {
      const listener = () => handler();
      ipcRenderer.on(channels.changed, listener);
      return () => ipcRenderer.removeListener(channels.changed, listener);
    },
  });
}
