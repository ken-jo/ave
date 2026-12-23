import type { SettingsService } from "../../data/settings-store.js";
import type { ConversationLoop } from "../../engine/conversation-loop.js";
import { apiChatRoute, chatRouteModelName, llmSettingsForRoute } from "../../engine/conversation-route.js";
import { mayMoveUp } from "../../engine/orchestrator.js";
import { resolveActiveChatModel } from "../../shared/active-chat-model.js";
import { projectChatModel, reasoningRoute } from "../../shared/chat-model-projection.js";
import { isChatRouteRef, type ChatRouteRef } from "../../shared/chat-route.js";
import type { ConversationModelView } from "../../shared/conversation-model.js";
import { isLLMVendor } from "../../shared/llm-vendor-defaults.js";
import { activeOrchestrator, type ConversationModelChoice } from "../../shared/orchestrator.js";

type Settings = Pick<SettingsService, "get">;

export function conversationModelView(settingsService: Settings, loop: ConversationLoop): ConversationModelView {
  const { nextConversationRoute: route, modelPick: pick } = loop;
  const orchestrator = activeOrchestrator(settingsService.get("orchestrator"), settingsService.get("decisionModels"));
  const awaitsFirst = orchestrator !== undefined && !route && !pick && loop.getHistory().length === 0;
  const { easy } = settingsService.get("orchestrator") ?? {};
  let own: ConversationModelView["own"] = null;
  if (route) {
    // The retirement marker is left to the turn, which names the model; the composer still shows what was chosen.
    const { retiredProvider: _retired, ...llm } = llmSettingsForRoute(settingsService, route);
    const active = resolveActiveChatModel(llm, true);
    if (active.kind !== "none") {
      own = {
        active,
        projection: projectChatModel(llm, settingsService.get("marketplace")?.installedProviderPresets),
        reasoning: active.kind === "api" ? reasoningRoute(llm) : null,
      };
    }
  }
  return {
    sessionId: loop.getSessionId(),
    own,
    pick: pick ?? null,
    automatic: awaitsFirst || (pick?.first !== undefined && !pick.pinned),
    movesUp: mayMoveUp(loop),
    auto: !orchestrator ? "setup" : pick?.first || loop.getHistory().length === 0 ? "ready" : "new-conversations",
    picksHere: route !== undefined || pick !== undefined || awaitsFirst || loop.getHistory().length > 0,
    hard: chatRouteModelName(settingsService, undefined),
    easy: easy ? chatRouteModelName(settingsService, easy) : null,
    subAgentsByTask: orchestrator && !pick?.pinned ? !loop.subAgentsOnHard : null,
  };
}

export const isSubAgentChoice = (choice: unknown): choice is Extract<ConversationModelChoice, { kind: "sub-agents" }> =>
  typeof choice === "object" && choice !== null && "kind" in choice && choice.kind === "sub-agents" && "byTask" in choice && typeof choice.byTask === "boolean";

/** The route a window's choice names. A choice that names no usable route is refused; `route: undefined` follows Settings. */
export function routeOfChoice(settingsService: Settings, choice: unknown): { route: ChatRouteRef | undefined } | null {
  if (!choice || typeof choice !== "object" || !("kind" in choice)) return null;
  if (choice.kind === "hard") return { route: undefined };
  if (choice.kind === "easy") {
    const { easy } = settingsService.get("orchestrator");
    return easy ? { route: easy } : null;
  }
  if (choice.kind === "subscription") return isChatRouteRef(choice) ? { route: choice } : null;
  if (choice.kind !== "api" || !("vendor" in choice) || !("model" in choice) || !isLLMVendor(choice.vendor)) return null;
  const presetId = "marketplaceProviderPresetId" in choice ? choice.marketplaceProviderPresetId : undefined;
  if (typeof choice.model !== "string" || (presetId !== undefined && typeof presetId !== "string")) return null;
  const route = apiChatRoute(settingsService, choice.vendor, choice.model, presetId);
  return isChatRouteRef(route) ? { route } : null;
}
