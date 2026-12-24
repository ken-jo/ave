import { ipcRenderer } from "electron";
import { LOCAL_MODELS } from "../contract/app-contract.js";
import type { LocalModelsApi } from "../shared/local-models.js";
import { ipcUserKeyboardIntent } from "./user-activation.js";

export function buildLocalModelsApiSurface(): LocalModelsApi {
  return {
    status: () => ipcRenderer.invoke(LOCAL_MODELS.status),
    offers: (job, refresh) => ipcRenderer.invoke(LOCAL_MODELS.offers, { job, refresh }),
    download: (repo, job) => ipcRenderer.invoke(LOCAL_MODELS.download, { repo, job, intent: ipcUserKeyboardIntent() }),
    cancel: () => ipcRenderer.invoke(LOCAL_MODELS.cancel, { intent: ipcUserKeyboardIntent() }),
    remove: (name) => ipcRenderer.invoke(LOCAL_MODELS.remove, { name, intent: ipcUserKeyboardIntent() }),
  };
}
