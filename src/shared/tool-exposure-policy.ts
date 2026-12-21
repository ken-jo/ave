/** Count only active-plugin and in-scope MCP tools; builtins and meta tools are always eager. Defer large surfaces to bound repeated schema cost without imposing discovery rounds on ordinary turns. */

/** At the ceiling, defer eligible tools; below it, expose full schemas without discovery round trips. */
export const EAGER_TOOL_EXPOSURE_CEILING = 200;

/** Bound estimated schema tokens as well as count: a few large schemas can exceed the request budget. Measure the same serialized eligible payload used by request projection. */
export const EAGER_TOOL_EXPOSURE_TOKEN_BUDGET = 48000;

export const MAX_TOOL_SEARCH_PER_TURN = 4;
export const MAX_TOOL_SEARCH_PER_SESSION = 20;

/** Discovery must be available without a separate cross-agent approval. */
export function canDeferBuiltins(turnSearches: number, sessionSearches: number, approvalReasonPrefix?: string): boolean {
  return !approvalReasonPrefix && turnSearches < MAX_TOOL_SEARCH_PER_TURN && sessionSearches < MAX_TOOL_SEARCH_PER_SESSION;
}
