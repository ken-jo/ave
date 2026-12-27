/**
 * The local embedder keeps only 512 tokens, so even text below the character
 * cap can lose a question at the end. Allow two characters per token as a
 * rough threshold without loading the tokenizer. Lexical search still sees
 * both earlier turns in full.
 */
export function embeddingQueryText(current: string, context: string, maxChars: number): string {
  if (context.length <= Math.min(1_024, maxChars)) return context;
  if (current.length >= maxChars) return current.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, "");
  if (context === current) return current;

  // Keep a hint for short follow-ups without letting the old topic dominate
  // the new question. The history ends just before the separating newline.
  const available = maxChars - current.length - 1;
  const tail = Math.min(available, 128, Math.max(32, current.length * 2));
  const end = context.length - current.length - 1;
  const hint = context.slice(Math.max(0, end - tail), end).replace(/^[\uDC00-\uDFFF]/, "");
  return hint ? `${current}\n${hint}` : current;
}

/** After rank fusion, require stronger evidence for vector-only hits from a shortened query. */
export function vectorOnlyFloor(best: number, minSimilarity: number, maxSimilarityGap: number, truncated: boolean): number {
  const gap = truncated ? Math.min(maxSimilarityGap, 0.01) : maxSimilarityGap;
  return Math.max(minSimilarity, best - gap);
}
