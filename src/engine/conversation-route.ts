import type { LLMSettings, SettingsService } from "../data/settings-store.js";
import type { ChatRouteRef } from "../shared/chat-route.js";
import { resolveRouteModelRetirement } from "../shared/context-budget.js";
import { activeLlmRouteModel, getLlmVendorSettings, isRetiredLlmModelMarker } from "../shared/llm-vendor-defaults.js";
import { subscriptionRuntimeDescriptor } from "../shared/subscription-runtime.js";
import { sameSystemSubagentRouteIdentity } from "../shared/system-subagent-model.js";
import { t } from "../i18n/index.js";
import { systemSubagentCurrentRouteIdentity } from "./system-subagent-route.js";

type RouteSettings = Pick<SettingsService, "get">;

/** What the engine reads a conversation's model from. */
export interface RoutedConversation {
  readonly conversationRoute?: ChatRouteRef;
  readonly deps: { readonly settingsService: RouteSettings; readonly modelOverride?: string };
}

/**
 * Settings as a conversation on `route` sees them; without a route, Settings unchanged. The address, key and limits stay the
 * provider's current ones (`chatRouteDestinationUnchanged` decides whether they are still the ones the route was chosen for),
 * and only the route's own listing decides whether its model is retired.
 */
export function llmSettingsForRoute(settingsService: RouteSettings, route: ChatRouteRef | undefined): LLMSettings {
  const llm = settingsService.get("llm");
  if (!route) return llm;
  const { retiredProvider: _settingsRetirement, ...base } = llm;
  if (route.kind === "subscription") return { ...base, activeChatRuntime: route };
  const { vendor, model, route: { marketplaceProviderPresetId: presetId } } = route;
  const block = getLlmVendorSettings(llm.vendors, vendor);
  const routed: LLMSettings = {
    ...base,
    activeChatRuntime: { kind: "api" },
    provider: vendor,
    marketplaceProviderPresetId: presetId,
    vendors: {
      ...llm.vendors,
      [vendor]: presetId
        ? { ...block, presetModels: { ...block.presetModels, [presetId]: model } }
        // The configured catalog entry describes only the block's own model.
        : { ...block, model, catalogModel: model === block.model.trim() ? block.catalogModel : undefined },
    },
  };
  return resolveRouteModelRetirement(routed, installedPresets(settingsService, presetId)) === "unlisted"
    ? { ...routed, retiredProvider: { vendor, model, reason: "unlisted" } }
    : routed;
}

/** The name a person knows a route's model by. */
export function chatRouteModelName(settingsService: RouteSettings, route: ChatRouteRef | undefined): string {
  const llm = llmSettingsForRoute(settingsService, route);
  if (llm.activeChatRuntime?.kind === "subscription") {
    return llm.activeChatRuntime.model ?? subscriptionRuntimeDescriptor(llm.activeChatRuntime.provider).label;
  }
  return activeLlmRouteModel(llm);
}

/** The one place the engine reads a conversation's model settings from. */
export function conversationLlmSettings(self: RoutedConversation): LLMSettings {
  return llmSettingsForRoute(self.deps.settingsService, self.conversationRoute);
}

/** A route names its own model, so a loop's model override applies only without one. */
export function conversationModelOverride(self: RoutedConversation): string | undefined {
  return self.conversationRoute ? undefined : self.deps.modelOverride;
}

/** Whether the provider still points where it did when the route was chosen: a changed address never gets the conversation. */
export function chatRouteDestinationUnchanged(settingsService: RouteSettings, route: ChatRouteRef): boolean {
  if (route.kind === "subscription") return true;
  const current = apiDestination(settingsService, route.vendor, route.route.marketplaceProviderPresetId);
  return current !== null && sameSystemSubagentRouteIdentity(route.route, current);
}

/** The conversation's present route with another model; null when its provider package is gone. */
export function conversationRouteWithModel(self: RoutedConversation, model: string): ChatRouteRef | null {
  const llm = conversationLlmSettings(self);
  if (llm.activeChatRuntime?.kind === "subscription") return { ...llm.activeChatRuntime, model };
  const presetId = llm.provider === "openai-compatible" ? llm.marketplaceProviderPresetId : undefined;
  return apiChatRoute(self.deps.settingsService, llm.provider, model, presetId);
}

/** A model of a connected provider at its present address; null when its provider package is gone. */
export function apiChatRoute(
  settingsService: RouteSettings, vendor: LLMSettings["provider"], model: string, presetId?: string,
): Extract<ChatRouteRef, { kind: "api" }> | null {
  const route = apiDestination(settingsService, vendor, presetId);
  return route && { kind: "api", vendor, model, route };
}

/** Why no turn can run on the present route. A conversation's own route is named, since Settings may look fine. */
export function chatRouteUnavailableMessage(self: RoutedConversation, buildError: string | null): string {
  const { conversationRoute: route } = self;
  const detail = buildError ? ` (${buildError})` : "";
  if (!route) return t("be_conversationLoop.llmProviderNotConfigured") + detail;
  const { retiredProvider } = conversationLlmSettings(self);
  if (isRetiredLlmModelMarker(retiredProvider)) {
    return t("be_conversationLoop.conversationModelRetired", { model: retiredProvider.model });
  }
  const provider = route.kind === "subscription" ? subscriptionRuntimeDescriptor(route.provider).label : route.vendor;
  return t("be_conversationLoop.conversationModelUnavailable", {
    model: route.model === undefined ? provider : `${provider}/${route.model}`,
  }) + detail;
}

function apiDestination(settingsService: RouteSettings, vendor: LLMSettings["provider"], presetId: string | undefined) {
  return systemSubagentCurrentRouteIdentity(settingsService.get("llm"), installedPresets(settingsService, presetId), vendor, presetId);
}

function installedPresets(settingsService: RouteSettings, presetId: string | undefined) {
  return presetId ? settingsService.get("marketplace").installedProviderPresets : undefined;
}
