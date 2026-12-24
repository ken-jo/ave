import { ipcRenderer } from "electron";
import { CHANNELS } from "../contract/app-contract.js";
import type { NgrokConnectResult, OwnComputerOpened, OwnComputersApi, OwnComputersMutationResult, GiveWorkResult } from "../shared/own-computers.js";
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
    openNgrok: (time) => change(channels.openNgrok, { time }),
    closeNgrok: () => change(channels.closeNgrok),
    newNgrokKey: (folderIds) => change(channels.newNgrokKey, { folderIds }),
    dropNgrokKey: () => change(channels.dropNgrokKey),
    connectNgrok: (line) => change<NgrokConnectResult>(channels.connectNgrok, { line }),
    noticedNgrok: (id) => change(channels.noticedNgrok, { id }),
    open: (id) => change<OwnComputerOpened>(channels.open, { id }),
    allowEnvironment: (id) => change(channels.allowEnvironment, { id }),
    declineEnvironment: (id) => change(channels.declineEnvironment, { id }),
    allowWork: (computerId, folderIds) => change(channels.allowWork, { computerId, folderIds }),
    endWork: (computerId) => change(channels.endWork, { computerId }),
    stopJob: (id) => change(channels.stopJob, { id }),
    undoJob: (id) => change<Awaited<ReturnType<OwnComputersApi["undoJob"]>>>(channels.undoJob, { id }),
    giveWork: (conversationId, computerId, folderId, text) => change<GiveWorkResult>(channels.giveWork, { conversationId, computerId, folderId, text }),
    givenJobs: (conversationId) => ipcRenderer.invoke(channels.givenJobs, { conversationId }),
    stopGivenJob: (id) => change(channels.stopGivenJob, { id }),
    closeGivenJob: (id) => change(channels.closeGivenJob, { id }),
    leaveWork: (computerId) => change(channels.leaveWork, { computerId }),
    askNow: (computerId) => change(channels.askNow, { computerId }),
    onChanged(handler) {
      const listener = () => handler();
      ipcRenderer.on(channels.changed, listener);
      return () => ipcRenderer.removeListener(channels.changed, listener);
    },
  });
}
