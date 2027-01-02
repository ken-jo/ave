import type { StreamEvent } from "./types.js";
import { isConnectionFailure, isPermanentProxyFailure, type ErrorCategory } from "./error-classifier.js";
import { isRecord } from "../../shared/is-record.js";
import { errorMessageOrSerialized } from "../../shared/error-message.js";
import { scrubDiagnosticSecrets } from "../../shared/dlp.js";

/** Only a structured first-event refusal can leave a suspended child eligible for an explicit retry. */
export function confirmedUnavailable(event: Extract<StreamEvent, { type: "error" }>, classification?: string) {
  const info = event.providerError;
  return !event.uncertainPriorAttempt && info?.origin === "provider" && info.statusCode === 503 && info.isRetryable === true
    && !event.usage && [classification, event.classification, info.classification].every(
      value => value === undefined || value === "network" || value === "unknown",
    );
}

// The last is the host's own word for an answer that broke off without its end.
const BROKEN_CONNECTION = /socket hang up|\bterminated\b|other side closed|\bepipe\b|etimedout|overloaded|stream ended without message_complete/i;

/** A failure that passes by itself: the service is down or busy, the connection broke, or a limit holds for a while. */
export function isPassingProviderFailure({ classification, providerError: info }: {
  classification?: string; providerError?: ProviderErrorDiagnostics;
}): boolean {
  if (info?.isRetryable === false || isPermanentProxyFailure(info?.messagePreview ?? "")) return false;
  const status = info?.statusCode, said = `${info?.providerCode ?? ""} ${info?.messagePreview ?? ""}`;
  return classification === "network" || classification === "rate-limit"
    || classification === "unknown" && (status === undefined ? isConnectionFailure(said) || BROKEN_CONNECTION.test(said) : status >= 500 || status === 408);
}

// Keep the structured event when the fallback chain exhausts its attempts.
export class RetryableStreamEventError extends Error {
  constructor(readonly event: Extract<StreamEvent, { type: "error" }>) {
    super(event.error);
    this.name = "RetryableStreamEventError";
  }
}

export interface ProviderRateLimitDiagnostics {
  kind: "tokens-per-minute" | "requests-per-minute" | "unknown";
  limit?: number;
  used?: number;
  requested?: number;
  retryAfterSeconds?: number;
}

/** Closed host-issued RPC labels; payload strings cannot add diagnostic operations. */
export const PROVIDER_RPC_OPERATIONS = Object.freeze([
  "initialize",
  "authenticate",
  "account/read",
  "windowsSandbox/readiness",
  "thread/start",
  "turn/start",
  "turn/interrupt",
  "session/new",
  "session/prompt",
] as const);

export type ProviderRpcOperation = typeof PROVIDER_RPC_OPERATIONS[number];

/** Diagnostic facts only: these fields do not select retries or recovery. */
export interface ProviderTransportDiagnostics {
  phase: "process-start" | "process-error" | "stdout-parse" | "stdout-frame" | "stdout-read"
    | "stdin-write" | "stderr-read" | "process-exit" | "rpc-write"
    | "rpc-timeout" | "rpc-response" | "turn-completion" | "native-request";
  kind: "process" | "protocol" | "network" | "timeout" | "authentication"
    | "rate-limit" | "server" | "model" | "unknown";
  /** The host's pending RPC method, never a method echoed by a remote payload. */
  operation?: ProviderRpcOperation;
  statusCode?: number;
  exitCode?: number | null;
  signal?: string | null;
}

/** The provider's own words for a failed call, for display only; never read by retry or recovery. */
export interface ProviderErrorReason {
  message: string;
  statusCode?: number;
}

export interface ProviderErrorDiagnostics {
  origin: "provider" | "ai-sdk" | "unknown";
  providerType?: string;
  providerCode?: string;
  statusCode?: number;
  isRetryable?: boolean;
  urlHost?: string;
  urlPath?: string;
  messagePreview: string;
  classification?: ErrorCategory;
  rateLimit?: ProviderRateLimitDiagnostics;
  transport?: ProviderTransportDiagnostics;
  providerReason?: ProviderErrorReason;
  /** The tool whose input schema the provider refused by its position in the request, read from that request's body. */
  refusedToolName?: string;
}

interface ApiCallErrorLike {
  message?: unknown;
  statusCode?: unknown;
  responseHeaders?: unknown;
  responseBody?: unknown;
  isRetryable?: unknown;
  url?: unknown;
  data?: unknown;
  requestBodyValues?: unknown;
}

// `tools.<n>.custom.input_schema…`; other fields (a cache mark, a message path) are not the tool author's definition.
const REFUSED_TOOL_SCHEMA_INDEX_RE = /^tools\.(\d+)\.(?:custom\.)?input_schema(?=[.:\s]|$)/;

const ORG_ID_RE = /\borg-[A-Za-z0-9_-]+\b/g;
const LONG_SECRETISH_TOKEN_RE = /\b[A-Za-z0-9_-]{48,}\b/g;
// Short key shapes below the shared scrubber's full-format lengths.
const SK_KEY_RE = /(?<![\w-])sk-[A-Za-z0-9_-]+/g;
const AIZA_KEY_RE = /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]+/g;
// A token-COUNT name (`max_tokens`, `input_tokens`, `token_count`, `token_limit`) with a number or a type word is a limit, not a
// credential; the shared scrubber reads any "token" name as one. Secret names (`access_token`, `id_token`) never match.
const TOKEN_COUNT_RE = /(?<![A-Za-z0-9_-])([A-Za-z0-9_]*tokens|token_(?:count|limit))(["']?\s*[:=]\s*["']?(?:\d[\d,_]*|integer|number)(?![A-Za-z0-9_.-]))/gi;
const COUNT_NAME_PLACEHOLDER = "avecountname";
const COUNT_NAME_RESTORE_RE = new RegExp(`${COUNT_NAME_PLACEHOLDER}(\\d+)`, "g");

function scrubKeepingTokenCounts(message: string): string {
  if (message.toLowerCase().includes(COUNT_NAME_PLACEHOLDER)) return scrubDiagnosticSecrets(message);
  const names: string[] = [];
  const shielded = message.replace(TOKEN_COUNT_RE, (_match: string, name: string, rest: string) =>
    `${COUNT_NAME_PLACEHOLDER}${names.push(name) - 1}${rest}`);
  return scrubDiagnosticSecrets(shielded).replace(COUNT_NAME_RESTORE_RE, (match: string, index: string) => names[Number(index)] ?? match);
}

export function extractProviderErrorDiagnostics(
  error: unknown,
): ProviderErrorDiagnostics {
  const apiError = asApiCallErrorLike(error);
  const nested = extractNestedProviderError(error);
  const responseBodyError = parseResponseBodyError(apiError?.responseBody);
  const providerError = responseBodyError ?? nested;
  const rawMessage =
    stringValue(providerError?.message) ??
    stringValue(apiError?.message) ??
    errorMessageOrSerialized(error);
  const responseHeaders = recordValue(apiError?.responseHeaders);
  const rateLimit = parseRateLimitDiagnostics(rawMessage, responseHeaders);
  const urlParts = parseUrlParts(stringValue(apiError?.url));
  const providerType =
    stringValue(providerError?.type) ??
    stringValue(nested?.type);
  const providerCode =
    stringValue(providerError?.code) ??
    stringValue(nested?.code);
  const statusCode = numberValue(apiError?.statusCode);
  const isRetryable =
    typeof apiError?.isRetryable === "boolean" ? apiError.isRetryable : undefined;
  const providerReason = providerReasonOf(error);
  const refusedToolName = statusCode === 400 ? refusedToolNameByIndex(rawMessage, apiError?.requestBodyValues) : undefined;

  return {
    origin: apiError ? "provider" : providerError ? "provider" : "unknown",
    ...(providerType ? { providerType } : {}),
    ...(providerCode ? { providerCode } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(isRetryable !== undefined ? { isRetryable } : {}),
    ...(urlParts?.host ? { urlHost: urlParts.host } : {}),
    ...(urlParts?.path ? { urlPath: urlParts.path } : {}),
    messagePreview: sanitizeMessage(rawMessage),
    ...(rateLimit ? { rateLimit } : {}),
    ...(providerReason ? { providerReason } : {}),
    ...(refusedToolName ? { refusedToolName } : {}),
  };
}

/** The refused request's own body gives the position its meaning, provider-side tools included. */
function refusedToolNameByIndex(message: string, requestBody: unknown): string | undefined {
  const index = REFUSED_TOOL_SCHEMA_INDEX_RE.exec(message)?.[1];
  const tools = recordValue(requestBody)?.tools;
  if (index === undefined || !Array.isArray(tools)) return undefined;
  return stringValue(recordValue(tools[Number(index)])?.name);
}

/**
 * The failed call's own reason: a gateway's upstream `metadata.raw` (OpenRouter puts the real cause there), else the
 * body's error message. Walks the SDK retry wrapper (`lastError`), `cause`, and an error that carries the stream's error
 * event after the fallback chain's retries; never returns the whole body.
 */
function providerReasonOf(error: unknown): ProviderErrorReason | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && isRecord(current); depth += 1) {
    const carried = recordValue(recordValue(recordValue(current.event)?.providerError)?.providerReason);
    const carriedMessage = stringValue(carried?.message);
    if (carriedMessage) {
      const statusCode = numberValue(carried?.statusCode);
      return { message: sanitizeMessage(carriedMessage), ...(statusCode !== undefined ? { statusCode } : {}) };
    }
    const apiError = asApiCallErrorLike(current);
    const body = parseResponseBodyError(apiError?.responseBody);
    const message = stringValue(recordValue(body?.metadata)?.raw) ?? stringValue(body?.message);
    if (message) {
      const statusCode = numberValue(apiError?.statusCode);
      return { message: sanitizeMessage(message), ...(statusCode !== undefined ? { statusCode } : {}) };
    }
    current = current.lastError ?? current.cause;
  }
  return undefined;
}

export function withProviderErrorClassification(
  diagnostics: ProviderErrorDiagnostics,
  classification: ErrorCategory,
): ProviderErrorDiagnostics {
  return { ...diagnostics, classification };
}

export function providerErrorMessage(error: unknown): string {
  const nested = extractNestedProviderError(error);
  return stringValue(nested?.message) ?? errorMessageOrSerialized(error);
}

function asApiCallErrorLike(error: unknown): ApiCallErrorLike | null {
  if (!isRecord(error)) return null;
  if (
    "statusCode" in error ||
    "responseHeaders" in error ||
    "responseBody" in error ||
    "isRetryable" in error ||
    "url" in error
  ) {
    return error as ApiCallErrorLike;
  }
  return null;
}

function extractNestedProviderError(error: unknown): Record<string, unknown> | null {
  if (!isRecord(error)) return null;
  const inner = error.error;
  if (isRecord(inner)) return inner;
  const hasProviderShape =
    typeof error.type === "string" &&
    (typeof error.code === "string" || typeof error.message === "string");
  return hasProviderShape ? error : null;
}

function parseResponseBodyError(responseBody: unknown): Record<string, unknown> | null {
  const raw = stringValue(responseBody);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return null;
    const inner = parsed.error;
    return isRecord(inner) ? inner : parsed;
  } catch {
    return null;
  }
}

function parseRateLimitDiagnostics(
  message: string,
  responseHeaders?: Record<string, unknown>,
): ProviderRateLimitDiagnostics | undefined {
  const lower = message.toLowerCase();
  const isRateLimit =
    /rate[_ -]?limit|too many requests|tokens per min|tokens per minute|\btpm\b|requests per minute|\brpm\b/.test(lower);
  if (!isRateLimit) return undefined;

  const retryAfterHeader = headerNumber(responseHeaders, "retry-after");
  const retryAfterText = numberFromRegex(message, /try again in\s*([\d.]+)\s*s/i);
  const limit = integerFromRegex(message, /\bLimit\s+([\d,]+)/i);
  const used = integerFromRegex(message, /\bUsed\s+([\d,]+)/i);
  const requested = integerFromRegex(message, /\bRequested\s+([\d,]+)/i);
  const kind = /tokens per min|tokens per minute|\btpm\b/i.test(message)
    ? "tokens-per-minute"
    : /requests per minute|\brpm\b/i.test(message)
      ? "requests-per-minute"
      : "unknown";

  return {
    kind,
    ...(limit !== undefined ? { limit } : {}),
    ...(used !== undefined ? { used } : {}),
    ...(requested !== undefined ? { requested } : {}),
    ...(retryAfterHeader !== undefined
      ? { retryAfterSeconds: retryAfterHeader }
      : retryAfterText !== undefined
        ? { retryAfterSeconds: retryAfterText }
        : {}),
  };
}

function parseUrlParts(rawUrl: string | undefined): { host: string; path: string } | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return { host: parsed.host, path: parsed.pathname };
  } catch {
    return null;
  }
}

function headerNumber(
  headers: Record<string, unknown> | undefined,
  name: string,
): number | undefined {
  if (!headers) return undefined;
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  if (!found) return undefined;
  const value = Number.parseFloat(String(found[1]));
  return Number.isFinite(value) ? value : undefined;
}

function integerFromRegex(message: string, re: RegExp): number | undefined {
  const match = message.match(re);
  if (!match?.[1]) return undefined;
  const value = Number.parseInt(match[1].replace(/,/g, ""), 10);
  return Number.isFinite(value) ? value : undefined;
}

function numberFromRegex(message: string, re: RegExp): number | undefined {
  const match = message.match(re);
  if (!match?.[1]) return undefined;
  const value = Number.parseFloat(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

function sanitizeMessage(message: string): string {
  return scrubKeepingTokenCounts(message)
    .replace(ORG_ID_RE, "org-***")
    .replace(SK_KEY_RE, "[redacted-key]")
    .replace(AIZA_KEY_RE, "[redacted-key]")
    .replace(LONG_SECRETISH_TOKEN_RE, "[redacted-token]")
    .slice(0, 500);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}
