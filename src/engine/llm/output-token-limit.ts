import type { ContextWindowSource } from "../../shared/context-budget.js";
import { LLM_VENDOR_DEFAULTS, type LLMVendor } from "../../shared/llm-vendor-defaults.js";
import { isLoopbackUrlHostname } from "../../shared/loopback-url.js";
import { estimateTokens } from "../../shared/token-estimate.js";

/** Bound background and plugin output only; foreground chat keeps the user-selected ceiling. */
export const MAX_BACKGROUND_OUTPUT_TOKEN_LIMIT = 16_384;

/** Validate positive integer shape without a transport-wide ceiling; callers apply their own limits. */
export function normalizeOutputTokenLimit(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isSafeInteger(value) || value < 1) return undefined;
  return value;
}

/** Clamp background and plugin work to the host ceiling after validating its shape. */
export function clampBackgroundOutputTokenLimit(
  value: number | undefined,
): number | undefined {
  const normalized = normalizeOutputTokenLimit(value);
  return normalized === undefined
    ? undefined
    : Math.min(normalized, MAX_BACKGROUND_OUTPUT_TOKEN_LIMIT);
}

/** A model that thinks spends its output limit on thoughts first, so a short answer is asked for with this much on top. */
export const BACKGROUND_OUTPUT_ROOM_TOKENS = 8_192;

/** Dense text can be this many times its estimate (see getSummaryOutputLimit), so room never uses the part it may need. */
const DENSE_INPUT_FACTOR = 1.6;

export interface OutputRoomRoute {
  readonly vendor: LLMVendor;
  readonly contextWindow: number;
  readonly source: ContextWindowSource;
  readonly baseUrl?: string;
  /** The model's own output limit where it is known, and the limit chat uses on this route, which the person can lower. */
  readonly output: { readonly ceiling?: number; readonly effective: number };
}

/**
 * The limit to send for a background answer of `wanted` tokens. Room is added only as far as chat's own output limit and
 * the context left after the input allow, and is never more than an eighth of the window. Without room the wanted length
 * is sent alone, held to the model's output limit.
 */
export function backgroundOutputTokenLimitWithRoom(
  wanted: number | undefined,
  route: OutputRoomRoute,
  inputTokens: number,
): number | undefined {
  const clamped = clampBackgroundOutputTokenLimit(wanted);
  if (clamped === undefined) return undefined;
  const { contextWindow, source, output } = route;
  const limit = Math.min(clamped, output.ceiling ?? clamped);
  // A local server often loads a model with a smaller window than the model has, and may then refuse the request or drop
  // its input. Only the window the person set says what fits there.
  if (source !== "vendor-setting" && isLocalServer(route.baseUrl || LLM_VENDOR_DEFAULTS[route.vendor].baseUrl)) return limit;
  const room = Math.min(BACKGROUND_OUTPUT_ROOM_TOKENS, Math.floor(contextWindow / 8));
  return Math.max(limit, Math.min(limit + room, output.effective, contextWindow - Math.ceil(inputTokens * DENSE_INPUT_FACTOR)));
}

/** The larger of the shared estimate and a quarter of the UTF-8 bytes, which counts other scripts higher than the estimate does. */
export function cautiousInputTokens(text: string): number {
  return Math.max(Math.ceil(Buffer.byteLength(text, "utf8") / 4), estimateTokens(text));
}

/** Cloud endpoints are always HTTPS; plain HTTP is this computer or the person's own network. */
function isLocalServer(baseUrl: string | undefined): boolean {
  if (baseUrl === undefined || !URL.canParse(baseUrl)) return false;
  const { protocol, hostname } = new URL(baseUrl);
  return protocol === "http:" || isLoopbackUrlHostname(hostname);
}
