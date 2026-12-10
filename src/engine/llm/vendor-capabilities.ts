// Refuse user-authored image sends without dropping parts; only stated image modality grants support.
// Tool-result images on a text-only route are replaced by a text marker for that request instead.
// File attachment support describes agent-readable paths, not model image input.
import type { GenericMessage, LLMVendor } from "./types.js";
import { isSelfHostedVllmVendor } from "../../shared/llm-vendor-defaults.js";
import { subscriptionRuntimeDescriptor, type SubscriptionChatRuntimeSelection } from "../../shared/subscription-runtime.js";
import { resolveInputModalities, type RouteInputModalities } from "../../shared/context-budget.js";
import type {
  MarketplaceInstalledProviderPreset,
  MarketplaceProviderPackageAsset,
} from "../../shared/marketplace-package-assets.js";

type ProviderPackageCapabilitySource =
  | Pick<MarketplaceInstalledProviderPreset, "capabilities">
  | Pick<MarketplaceProviderPackageAsset, "capabilities">
  | undefined;

/** Use resolved route modalities as authoritative; never infer missing support from a model name. */
export function supportsVision(
  vendor: LLMVendor,
  model: string,
  route?: RouteInputModalities,
): boolean {
  const m = model.trim();
  if (m.length === 0) return false;
  const stated = route ? route.inputModalities : resolveInputModalities({ vendor, model: m });
  return stated?.input.includes("image") === true;
}

/** Whether a subscription runtime's selected model refuses image input. A runtime whose image input follows an API
 * vendor's catalog (`imageInputFollowsModelOf`) takes images only for a model that catalog marks as vision, the same
 * predicate its transport applies on send. Other runtimes decide by their own negotiated capability, which a turn does not see. */
export function subscriptionModelRefusesImages(selection: Pick<SubscriptionChatRuntimeSelection, "provider" | "model">): boolean {
  const vendor = subscriptionRuntimeDescriptor(selection.provider).imageInputFollowsModelOf;
  if (vendor === undefined) return false;
  return selection.model === undefined || !supportsVision(vendor, selection.model);
}

/** Marker that replaces a tool-result image on a route that cannot take image input. */
export const TOOL_RESULT_IMAGE_WITHHELD_MARKER =
  "[Image omitted from this request: the selected model does not accept image input. Only the tool's text result is available.]";

/** Project tool-result images out of one text-only request without changing stored rows.
 * A tool image the model cannot read must not block every later text turn of the conversation. */
export function withholdToolResultImages(messages: GenericMessage[]): GenericMessage[] {
  if (!messages.some((message) => message.role === "tool_result" && message.image !== undefined)) return messages;
  return messages.map((message) => {
    if (message.role !== "tool_result" || message.image === undefined) return message;
    const { image: _image, ...rest } = message;
    return { ...rest, content: message.content.length > 0 ? `${message.content}\n${TOOL_RESULT_IMAGE_WITHHELD_MARKER}` : TOOL_RESULT_IMAGE_WITHHELD_MARKER };
  });
}

/** Continue truncated output only on routes supporting native assistant prefill.
 * Share the capability predicate with request shaping so advertised and sent behavior agree. */
export function vendorSupportsLengthContinuation(vendor: LLMVendor): boolean {
  return isSelfHostedVllmVendor(vendor);
}

export function providerPackageSupportsReviewerAdapter(
  metadata: ProviderPackageCapabilitySource,
): boolean {
  return metadata?.capabilities?.reviewerAdapter === true;
}
