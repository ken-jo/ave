/** Measure and mark oversized results without changing in-memory content; wire serialization bounds previews and session saves use stubs plus artifacts. */

import { estimateTokens } from "./token-estimate.js";

/**
 * The single source for how large one tool result may be.
 *
 * The ceiling follows Claude Code's Read default (25,000 tokens per call); Codex's per-model policy is 10,000 tokens
 * on the same windows. A model's own cap is the room its window leaves above the compaction threshold, so a result
 * that arrives just under that threshold still fits the usable window; {@link toolResultTokenCap} derives it.
 */
export const MAX_TOOL_RESULT_TOKENS = 25_000;
/**
 * The cap no model goes below, and a tool call's cap when no model round names a window. The recovery stub and every
 * recovery page are sized to fit under it, so a stubbed result stays readable on the smallest window.
 */
export const MIN_TOOL_RESULT_TOKENS = 2_000;
/** Browser read and script results keep headroom under the smallest cap for their escaped transport form. */
export const BROWSER_READ_RESULT_TOKENS = Math.floor(MIN_TOOL_RESULT_TOKENS * 0.8);

/** Skip exact scans above the byte ceiling so adversarial payloads cannot monopolize the event loop. */
export const HARD_BYTES_CEILING = 50_000_000;

/** The route's resolved budget: usable input and the request size at which a turn compacts first. */
export interface ToolResultBudget {
  readonly usableContext: number;
  readonly preflight: number;
}

/** One result may fill the room between the compaction threshold and the usable window, within the floor and ceiling. */
export function toolResultTokenCap(budget: ToolResultBudget): number {
  const room = Math.floor(budget.usableContext - budget.preflight);
  if (!Number.isFinite(room) || room < MIN_TOOL_RESULT_TOKENS) return MIN_TOOL_RESULT_TOKENS;
  return Math.min(room, MAX_TOOL_RESULT_TOKENS);
}

/** A cap must come from {@link toolResultTokenCap} or one of the bounds; anything else is a caller bug. */
export function assertToolResultTokenCap(capTokens: number): number {
  if (!Number.isSafeInteger(capTokens) || capTokens < MIN_TOOL_RESULT_TOKENS || capTokens > MAX_TOOL_RESULT_TOKENS) {
    throw new Error(
      `tool result cap must be an integer in ${MIN_TOOL_RESULT_TOKENS}..${MAX_TOOL_RESULT_TOKENS} tokens, got ${capTokens}`,
    );
  }
  return capTokens;
}

/** Undefined truncated means no metadata marking is needed. */
export interface TrimmedToolResult {
  truncated?: {
    originalLines: number;
    originalTokens: number;
    originalBytes: number;
    trimmedAt: string;
  };
}

export function trimOversizedToolResult(content: string, capTokens: number): TrimmedToolResult {
  assertToolResultTokenCap(capTokens);
  // Use originalLines:-1 to signal that the hard byte ceiling skipped exact scanning.
  if (content.length > HARD_BYTES_CEILING) {
    return {
      truncated: {
        originalLines: -1,
        originalTokens: -1,
        originalBytes: content.length,
        trimmedAt: new Date().toISOString(),
      },
    };
  }
  const originalTokens = estimateTokens(content);
  if (originalTokens <= capTokens) return {};
  return {
    truncated: {
      originalLines: countLines(content),
      originalTokens,
      originalBytes: content.length,
      trimmedAt: new Date().toISOString(),
    },
  };
}

export function countLines(s: string): number {
  if (s.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 10) count++;
  }
  return count;
}
