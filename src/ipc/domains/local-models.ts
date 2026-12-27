import { isLocalModelJob, LocalModels } from "../../engine/llm/local-models.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { LOCAL_MODELS } from "../../shared/ipc-channels.js";
import { getLlmVendorSettings, LLM_VENDOR_DEFAULTS } from "../../shared/llm-vendor-defaults.js";
import type { LocalModelStatusResult, OfferedModelsResult } from "../../shared/local-models.js";
import { createCoreChannels } from "../core-command.js";
import type { IpcDeps } from "../types.js";
import { broadcastSettingsFromMain } from "./settings.js";

const INVALID = { ok: false, error: "invalid-args" } as const;

/** Takes a removed model out of the saved lists. Asking the server again would not: an empty answer leaves the old list in place. */
async function forgetListed(settingsService: IpcDeps["settingsService"], name: unknown): Promise<void> {
  const lists = Object.entries(settingsService.get("llm").modelListCache ?? {}).flatMap(([key, list]) => {
    if (list.vendor !== "ollama") return [[key, list] as const];
    const models = list.models.filter((model) => model !== name);
    const { modelEntries, ...rest } = list;
    return models.length === 0 ? []
      : [[key, { ...rest, models, ...(modelEntries ? { modelEntries: modelEntries.filter(({ id }) => id !== name) } : {}) }] as const];
  });
  await settingsService.patch({ llm: { modelListCache: Object.fromEntries(lists) } });
  await broadcastSettingsFromMain();
}

/** Only the app's own window downloads a model, and only at the person's click. */
export function registerLocalModelHandlers({ settingsService, singleHopNetworkFetch }: IpcDeps): void {
  const { handleRead, handleChange } = createCoreChannels();
  const models = new LocalModels({
    fetchImpl: singleHopNetworkFetch,
    baseUrl: () => getLlmVendorSettings(settingsService.get("llm").vendors, "ollama").baseUrl?.trim() || LLM_VENDOR_DEFAULTS.ollama.baseUrl || "",
    store: openFeatureNamespace("local-models", undefined, { role: "ordinary" }),
  });

  handleRead(LOCAL_MODELS.status, (): Promise<LocalModelStatusResult> => models.status());
  handleRead(LOCAL_MODELS.offers, async ({ job, refresh }): Promise<OfferedModelsResult> =>
    isLocalModelJob(job) ? await models.offers(job, refresh === true) : INVALID);
  handleChange(LOCAL_MODELS.download, async ({ repo, job }): Promise<LocalModelStatusResult> =>
    isLocalModelJob(job) ? await models.start(repo, job) : INVALID);
  handleChange(LOCAL_MODELS.cancel, (): Promise<LocalModelStatusResult> => models.cancel());
  handleChange(LOCAL_MODELS.remove, async ({ name }): Promise<LocalModelStatusResult> => {
    const result = await models.remove(name);
    if (result.ok) await forgetListed(settingsService, name);
    return result;
  });
}
