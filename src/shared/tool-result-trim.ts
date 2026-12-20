/** Measure and mark oversized results without changing in-memory content; wire serialization bounds previews and session saves use stubs plus artifacts. */

import { estimateTokens } from "./token-estimate.js";
import { TOOL_RESULT_WIRE_MAX_CHARS } from "./bounded-tool-output.js";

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

/** One round's limits: what one result may hold, and what all of a round's results may hold together. */
export interface ToolResultCaps {
  readonly perResult: number;
  readonly perRound: number;
}

/** The room a round's results may fill: between the compaction threshold and the usable window. */
function roundRoom(budget: ToolResultBudget): number {
  const room = Math.floor(budget.usableContext - budget.preflight);
  return Number.isFinite(room) ? room : 0;
}

/** One result may fill the room between the compaction threshold and the usable window, within the floor and ceiling. */
export function toolResultTokenCap(budget: ToolResultBudget): number {
  const room = roundRoom(budget);
  if (room < MIN_TOOL_RESULT_TOKENS) return MIN_TOOL_RESULT_TOKENS;
  return Math.min(room, MAX_TOOL_RESULT_TOKENS);
}

/**
 * Both limits from the one room (never less than the floor). The history stubs a round's largest results over the
 * floor until the round fits the room, so a round of large results that starts under the compaction threshold ends
 * under the usable window. That alone is not a window guarantee: a round of results under the floor is not stubbed and
 * can pass the room, and rounds add up across a turn. The guarantee comes from compaction (when on), checked before
 * every request: at the threshold it summarizes, and when the protected recent rounds alone are still too large it
 * stubs the largest results, sub-floor ones included, until the request is under the threshold.
 */
export function toolResultCaps(budget: ToolResultBudget): ToolResultCaps {
  return {
    perResult: toolResultTokenCap(budget),
    perRound: Math.max(roundRoom(budget), MIN_TOOL_RESULT_TOKENS),
  };
}

/**
 * What a stubbed result costs on the wire, at most: the stub is bounded to `TOOL_RESULT_WIRE_MAX_CHARS`, and dense
 * Hangul is the heaviest text `estimateTokens` weighs.
 */
export const TOOL_RESULT_STUB_TOKENS = Math.ceil((TOOL_RESULT_WIRE_MAX_CHARS * 1.3) / 4) + 1;

/** Host notes appended after a tool returns (hook feedback, a pre-hook note) are short, fixed-size text. */
const HOST_NOTE_HEADROOM_TOKENS = 1_000;

/**
 * Room a fitted result leaves under its cap for what the host appends after the tool returns, so those notes do not
 * push a read just over the cap and get it stubbed whole: a tenth of the cap, at most the note headroom.
 */
export function toolOutputTokenBudget(capTokens: number): number {
  return assertToolResultTokenCap(capTokens) - Math.min(Math.floor(capTokens / 10), HOST_NOTE_HEADROOM_TOKENS);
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

/** Limits must come from {@link toolResultCaps}: a valid per-result cap and a round budget at least that large. */
export function assertToolResultCaps(caps: ToolResultCaps): ToolResultCaps {
  assertToolResultTokenCap(caps.perResult);
  if (!Number.isSafeInteger(caps.perRound) || caps.perRound < caps.perResult) {
    throw new Error(`tool result round budget must be an integer of at least the per-result cap, got ${caps.perRound}`);
  }
  return caps;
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
  if (content.length <= HARD_BYTES_CEILING && estimateTokens(content) <= capTokens) return {};
  return { truncated: measureToolResult(content) };
}

/** The size record a mark carries, for a result the host stubs whatever its cap (a round budget, a compaction fit). */
export function measureToolResult(content: string): NonNullable<TrimmedToolResult["truncated"]> {
  // Use originalLines:-1 to signal that the hard byte ceiling skipped exact scanning.
  if (content.length > HARD_BYTES_CEILING) {
    return { originalLines: -1, originalTokens: -1, originalBytes: content.length, trimmedAt: new Date().toISOString() };
  }
  return {
    originalLines: countLines(content),
    originalTokens: estimateTokens(content),
    originalBytes: content.length,
    trimmedAt: new Date().toISOString(),
  };
}

/** Stubbing a result saves context only when it is larger than the stub that replaces it. */
export function toolResultWorthStubbing(content: string): boolean {
  return content.length > HARD_BYTES_CEILING || estimateTokens(content) > TOOL_RESULT_STUB_TOKENS;
}

export function countLines(s: string): number {
  if (s.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 10) count++;
  }
  return count;
}
