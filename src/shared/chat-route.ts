import {
  isSubscriptionRuntimeId,
  MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH,
  type SubscriptionChatRuntimeSelection,
} from "./subscription-runtime.js";
import { isSystemSubagentModelRef, type SystemSubagentModelRef } from "./system-subagent-model.js";
import { hasControlChars } from "./display-safe-text.js";

/**
 * The model one conversation runs on, stored with its session: an API or local provider named with the destination it was
 * chosen for, or a subscription plan. A conversation without one follows the chat model in Settings.
 */
export type ChatRouteRef = ({ kind: "api" } & Required<SystemSubagentModelRef>) | SubscriptionChatRuntimeSelection;

export function isChatRouteRef(value: unknown): value is ChatRouteRef {
  if (!value || typeof value !== "object" || !("kind" in value)) return false;
  if (value.kind === "api") return isSystemSubagentModelRef(value) && value.route !== undefined;
  if (value.kind !== "subscription" || !("provider" in value) || !isSubscriptionRuntimeId(value.provider)) return false;
  if (!("model" in value) || value.model === undefined) return true;
  const { model } = value;
  return typeof model === "string" && model.trim() !== ""
    && model.length <= MAX_SUBSCRIPTION_RUNTIME_MODEL_ID_LENGTH && !hasControlChars(model);
}
