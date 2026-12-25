/**
 * How much text of installed extensions and servers a request carries before their tools are held back, in tokens of
 * `estimateTokens`, the measure a request is sized with. Below it their definitions stand in the tool list, which spares the
 * lookup; from it on each tool has a line. Builtins have their own rule (`Tool.onDemand`).
 */
export const EXTENSION_TOOL_TOKEN_LIMIT = 8_000;

export const MAX_TOOL_SEARCH_PER_TURN = 4;
