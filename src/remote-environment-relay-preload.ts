/** The window without a picture of a computer that opened this one: hands its calls to the usual handlers and what they send back to main. */
import { ipcRenderer } from "electron";
import { CHANNELS } from "./contract/app-contract.js";
import { REMOTE_EVENTS } from "./shared/remote-environment-access.js";
import { errorMessage } from "./shared/error-message.js";
import type { RemoteCall } from "./shared/remote-environment-wire.js";

const { call, result, event } = CHANNELS.remoteEnvironment;

ipcRenderer.on(call, (_event, { id, channel, args }: RemoteCall) => {
  ipcRenderer.invoke(channel, ...args).then(
    (value: unknown) => ipcRenderer.send(result, { id, value }),
    (error: unknown) => ipcRenderer.send(result, { id, error: errorMessage(error) }),
  );
});
for (const channel of REMOTE_EVENTS) ipcRenderer.on(channel, (_event, ...args: unknown[]) => ipcRenderer.send(event, channel, args));
