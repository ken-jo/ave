/**
 * How much text of installed extensions and servers a request carries before their tools are held back, in tokens of
 * `estimateTokens`, the measure a request is sized with. At either limit each tool gets a line instead of a definition.
 * Builtins have their own rule (`Tool.onDemand`).
 */
export const EXTENSION_TOOL_TOKEN_LIMIT = 8_000;
/** Keep even very short definitions from filling the provider's tool list. */
export const EAGER_TOOL_EXPOSURE_CEILING = 200;

/** How much the lines of held-back extension tools and of skills may take together, by the same measure. */
const ON_DEMAND_LINE_TOKEN_LIMIT = 8_000;

/** The line limit; a development run may set another to compare lines with names. */
export function onDemandLineLimit(env: NodeJS.ProcessEnv = process.env): number {
  const set = env.AVE_DEV_ON_DEMAND_LINE_LIMIT;
  if (set === undefined) return ON_DEMAND_LINE_TOKEN_LIMIT;
  if (!/^\d+$/.test(set)) throw new Error(`AVE_DEV_ON_DEMAND_LINE_LIMIT must be a number of tokens, not "${set}"`);
  return Number(set);
}

export const MAX_TOOL_SEARCH_PER_TURN = 4;
