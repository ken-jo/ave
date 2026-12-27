import { onDemandLineLimit } from "../shared/tool-exposure-policy.js";
import { estimateTokens } from "../shared/token-estimate.js";

/** What one extension, server or the person's own folder adds to the index: with descriptions, and by name alone. */
export interface SourceLines {
  source: string;
  lines: string;
  names: string;
}

/** The text of each source. While all of them together are over the limit, the largest goes to names only; no name is left out. */
export function fitSourceLines(sources: readonly SourceLines[], limit = onDemandLineLimit()): string[] {
  const sized = sources.map(({ lines, names }, index) => ({ index, text: lines, names, tokens: estimateTokens(lines) }));
  let total = sized.reduce((sum, { tokens }) => sum + tokens, 0);
  for (const each of [...sized].sort((a, b) => b.tokens - a.tokens || a.index - b.index)) {
    if (total <= limit) break;
    total += estimateTokens(each.names) - each.tokens;
    each.text = each.names;
  }
  return sized.map(({ text }) => text);
}
