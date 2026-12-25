import type { StreamEvent } from "../../llm/types.js";

type ErrorEvent = Extract<StreamEvent, { type: "error" }>;

/** The ways a provider says that a request is too long, one for each kind of source. */
export const TOO_LONG_REFUSALS = {
  code: {
    type: "error",
    error: "Provider returned error",
    providerError: { origin: "provider", providerCode: "context_length_exceeded", messagePreview: "Provider returned error" },
  },
  type: {
    type: "error",
    error: "Provider returned error",
    providerError: { origin: "provider", providerType: "request_too_large", messagePreview: "Provider returned error" },
  },
  "sign-in runtime": {
    type: "error",
    error: "subscription-input-too-long",
    providerError: {
      origin: "unknown", providerCode: "subscription-input-too-long", classification: "context-length", messagePreview: "input exceeds the model limit",
    },
  },
  "own byte limit": {
    type: "error",
    error: "Subscription runtime could not complete.",
    providerError: {
      origin: "unknown", providerCode: "subscription-input-too-large", classification: "context-length", messagePreview: "subscription input too large",
    },
  },
  wording: { type: "error", error: "This model's maximum context length is 65536 tokens." },
} as const satisfies Record<string, ErrorEvent>;
