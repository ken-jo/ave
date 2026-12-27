import { t } from "../../i18n/index.js";

export type ErrorCategory =
  | "api-key"
  | "rate-limit"
  | "context-length"
  | "model"
  | "network"
  // A policy decline reported as a completed response; never retried or rerouted.
  | "refusal"
  | "unknown";

export interface ClassifiedError {
  category: ErrorCategory;
  userMessage: string;
  rawError: string;
}

// Deterministic schema or grammar rejection cannot recover by retrying identical input.
const DETERMINISTIC_REQUEST_REJECTION_RE =
  /failed to parse grammar|failed to initialize samplers|grammar error|json schema conversion failed|invalid[_ ]function[_ ]parameters|invalid schema for (?:function|tool)/i;

/** Classify request rejections narrowly; unknown failures remain eligible for transient recovery. */
export function isDeterministicProviderRequestRejection(raw: string): boolean {
  return DETERMINISTIC_REQUEST_REJECTION_RE.test(raw);
}

const CONFIGURED_PROXY_RE = /the configured proxy .*?(did not accept the user name or password|could not be reached|asks for a password|refused the connection|cannot be used)/;

/** A proxy that needs a password or is of an unsupported kind answers every attempt alike. */
export function isPermanentProxyFailure(raw: string): boolean {
  const cause = CONFIGURED_PROXY_RE.exec(raw.toLowerCase())?.[1];
  return cause === "did not accept the user name or password" || cause === "asks for a password" || cause === "cannot be used";
}

/** No connection to the server came about. Read before any status code: an address may hold the digits of one in its port. */
export function isConnectionFailure(raw: string): boolean {
  return /econnrefused|econnreset|enotfound|ehostunreach|cannot connect to api|fetch failed/i.test(raw) || classifyProviderError(raw).category === "network";
}

export function classifyProviderError(raw: string): ClassifiedError {
  const lower = raw.toLowerCase();

  // First, because a proxy's own status code would otherwise read as the provider's.
  const proxy = CONFIGURED_PROXY_RE.exec(lower)?.[1];
  if (proxy !== undefined) {
    return {
      category: "network",
      userMessage: lower.includes("did not accept the user name or password")
        ? t("be_errorClassifier.proxyPasswordRejected")
        : proxy === "asks for a password"
        ? t("be_errorClassifier.proxyPassword")
        : proxy === "cannot be used" ? t("be_errorClassifier.proxyUnusable") : t("be_errorClassifier.proxyUnreachable"),
      rawError: raw,
    };
  }

  if (/api_key|authentication|401|403|unauthorized/.test(lower)) {
    return {
      category: "api-key",
      userMessage: t("be_errorClassifier.invalidApiKey"),
      rawError: raw,
    };
  }

  if (/rate_limit|429|too many requests|requests per minute|tokens per minute|tpm|rpm|request too large|too large for/.test(lower)) {
    return {
      category: "rate-limit",
      userMessage: t("be_errorClassifier.rateLimitExceeded"),
      rawError: raw,
    };
  }

  if (/context_length|too many tokens|\b413\b|context window/.test(lower)) {
    return {
      category: "context-length",
      userMessage: t("be_errorClassifier.contextLengthExceeded"),
      rawError: raw,
    };
  }

  if (/model_not_found|404|invalid_model/.test(lower)) {
    return {
      category: "model",
      userMessage: t("be_errorClassifier.modelNotFound"),
      rawError: raw,
    };
  }

  if (/fetch|econnrefused|enotfound|timeout/.test(lower)) {
    return {
      category: "network",
      userMessage: t("be_errorClassifier.networkError"),
      rawError: raw,
    };
  }

  return {
    category: "unknown",
    userMessage: t("be_errorClassifier.unknownError", { raw }),
    rawError: raw,
  };
}
