/** Share an artifact by link. Acting calls carry the renderer's activation; main verifies the native input. */
import { ipcRenderer } from "electron";
import { CHANNELS } from "../contract/app-contract.js";
import type { ArtifactShareApi, ArtifactShareSnapshot, ArtifactShareStartResult } from "../shared/artifact-share.js";
import { ipcUserKeyboardIntent } from "./gesture-intent.js";

const channels = CHANNELS.artifactShare;

export function buildArtifactShareApiSurface(): ArtifactShareApi {
  const act = (channel: string, fields: Record<string, unknown> = {}): Promise<unknown> =>
    ipcRenderer.invoke(channel, { ...fields, intent: ipcUserKeyboardIntent() });
  return Object.freeze({
    snapshot: () => ipcRenderer.invoke(channels.snapshot) as Promise<ArtifactShareSnapshot>,
    start: (share) => act(channels.start, { share }) as Promise<ArtifactShareStartResult>,
    stop: async () => { await ipcRenderer.invoke(channels.stop); },
    stopOther: async () => { await act(channels.stopOther); },
    onChanged(handler) {
      const listener = () => handler();
      ipcRenderer.on(channels.changed, listener);
      return () => { ipcRenderer.removeListener(channels.changed, listener); };
    },
    ngrokInstalled: () => ipcRenderer.invoke(channels.ngrokInstalled) as Promise<boolean>,
  } satisfies ArtifactShareApi);
}
