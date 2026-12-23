import type { SubscriptionRuntimeErrorCode } from "../shared/subscription-runtime.js";
import { isRecord } from "../shared/is-record.js";
import { diagnosticStatus, diagnosticText, directRecords } from "./subscription-transport-error-diagnostics.js";

// Why the service behind a sign-in did not answer, for every program. Another attempt changes none of these.
// A short rate limit is not one of them: it stays repeatable, see projectSubscriptionTransportErrorDiagnostics.
export type SubscriptionServiceFailure = "sign-in" | "usage-limit" | "model" | "declined" | "too-long" | "request";

export const SUBSCRIPTION_SERVICE_FAILURE_CODES = Object.freeze({
  "sign-in": "subscription-sign-in-rejected",
  "usage-limit": "subscription-usage-limit",
  model: "subscription-model-not-supported",
  declined: "subscription-request-declined",
  "too-long": "subscription-input-too-long",
  request: "subscription-chat-unavailable",
} as const satisfies Record<SubscriptionServiceFailure, SubscriptionRuntimeErrorCode>);

const FAILURES_BY_NAME: ReadonlyMap<unknown, SubscriptionServiceFailure> = new Map<unknown, SubscriptionServiceFailure>([
  // Claude Code
  ["authentication_failed", "sign-in"], ["oauth_org_not_allowed", "sign-in"], ["account_on_hold", "sign-in"],
  ["rate_limit", "usage-limit"], ["billing_error", "usage-limit"],
  ["model_not_found", "model"],
  ["invalid_request", "request"], ["max_output_tokens", "request"],
  // Codex: codexErrorInfo
  ["unauthorized", "sign-in"],
  ["usageLimitExceeded", "usage-limit"], ["sessionBudgetExceeded", "usage-limit"],
  ["apiKeySpendLimitExceeded", "usage-limit"], ["projectSpendLimitExceeded", "usage-limit"],
  ["organizationSpendLimitExceeded", "usage-limit"], ["gatewaySpendLimitExceeded", "usage-limit"],
  ["modelNotFound", "model"],
  ["cyberPolicy", "declined"], ["bioPolicy", "declined"], ["misalignmentPolicyViolation", "declined"],
  ["contextWindowExceeded", "too-long"],
  ["badRequest", "request"],
  // Agent Client Protocol: "Authentication required". Kimi Code reports every sign-in error with it.
  [-32_000, "sign-in"],
  // Kimi Code: data.code
  ["model.not_found", "model"],
  ["provider.filtered", "declined"],
  ["context.overflow", "too-long"],
]);

const FAILURES_BY_STATUS: ReadonlyMap<number | undefined, SubscriptionServiceFailure> = new Map([
  [401, "sign-in"], [402, "usage-limit"],
]);

// Kimi Code and Grok Build name a spent plan only in the text of their service.
const PLAN_LIMIT_TEXT = /\breached (?:your|the|kimi) (?:[\w()-]+ ){0,4}usage limit\b|\bsubscription:free-usage-exhausted\b/iu;

export function subscriptionServiceFailureNamed(name: unknown): SubscriptionServiceFailure | undefined {
  return FAILURES_BY_NAME.get(name);
}

// Reads the error record of a program. Its text decides only when neither a name nor an HTTP status does.
export function subscriptionServiceFailure(error: unknown): SubscriptionServiceFailure | undefined {
  if (!isRecord(error)) return undefined;
  const records = directRecords(error);
  for (const { code, codexErrorInfo } of records) {
    const named = subscriptionServiceFailureNamed(codexErrorInfo) ?? subscriptionServiceFailureNamed(code);
    if (named) return named;
  }
  return FAILURES_BY_STATUS.get(diagnosticStatus(records))
    ?? (diagnosticText(records).some((text) => PLAN_LIMIT_TEXT.test(text)) ? "usage-limit" : undefined);
}
