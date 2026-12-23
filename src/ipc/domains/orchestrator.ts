import { apiChatRoute } from "../../engine/conversation-route.js";
import { isChatRouteRef, type ChatRouteRef } from "../../shared/chat-route.js";
import { sameDecisionModel, isDecisionModelRef } from "../../shared/decision-model.js";
import { SETTINGS } from "../../shared/ipc-channels.js";
import { activeLlmRouteModel } from "../../shared/llm-vendor-defaults.js";
import { resolveModelForComplexity } from "../../shared/model-complexity-map.js";
import { routeOfChoice } from "../handlers/conversation-model.js";
import type { ChatRouteResult, OrchestratorReadResult, OrchestratorSetResult, OrchestratorSettings } from "../../shared/orchestrator.js";
import { createCoreChannels } from "../core-command.js";
import type { IpcDeps } from "../types.js";
import { broadcastSettingsFromMain } from "./settings.js";

/** The middle model of the chat model's own provider, where Ave knows one and the chat model is not it already. */
function proposedEasy({ settingsService }: IpcDeps): ChatRouteRef | null {
  const llm = settingsService.get("llm");
  if (llm.activeChatRuntime?.kind === "subscription" || llm.marketplaceProviderPresetId) return null;
  const model = resolveModelForComplexity(llm.provider, "mid");
  return model && model !== activeLlmRouteModel(llm) ? apiChatRoute(settingsService, llm.provider, model) : null;
}

/** How a new conversation gets its model. Only the app's own window changes it; app control has no way in. */
export function registerOrchestratorHandlers(deps: IpcDeps): void {
  const { settingsService } = deps;
  const { handleRead, handleChange } = createCoreChannels();

  handleRead(SETTINGS.orchestrator, (): OrchestratorReadResult => ({
    ok: true, settings: settingsService.get("orchestrator"), proposedEasy: proposedEasy(deps),
  }));

  handleRead(SETTINGS.chatRoute, ({ choice }): ChatRouteResult => {
    const route = routeOfChoice(settingsService, choice)?.route;
    return route ? { ok: true, route } : { ok: false, error: "invalid-args" };
  });

  handleChange(SETTINGS.orchestratorSet, async ({ mode, easy, judge, raise }): Promise<OrchestratorSetResult> => {
    const known = isDecisionModelRef(judge) && settingsService.get("decisionModels").some(({ ref }) => sameDecisionModel(ref, judge));
    if ((mode !== "same" && mode !== "by-task") || typeof raise !== "boolean"
      || (easy !== undefined && !isChatRouteRef(easy)) || (judge !== undefined && !known)) {
      return { ok: false, error: "invalid-orchestrator" };
    }
    const settings: OrchestratorSettings = {
      mode, raise, ...(isChatRouteRef(easy) ? { easy } : {}), ...(isDecisionModelRef(judge) ? { judge } : {}),
    };
    await settingsService.set("orchestrator", settings);
    // Every open composer shows whether a model is chosen for it.
    await broadcastSettingsFromMain();
    return { ok: true, settings };
  });
}
