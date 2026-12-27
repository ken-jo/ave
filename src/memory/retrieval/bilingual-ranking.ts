type ScoredNote = { filename: string; score: number };

// Match the default number of entries selected by MemoryManager.
const SELECTION_SIZE = 6;

/**
 * A translation can stand out among notes in its script but fall below a
 * global cosine cutoff. Use the median of each visible pool as background.
 * Scores are sorted best first, with no extra inference.
 */
export function balanceBilingualMatches(
  ranked: string[],
  lexical: readonly string[],
  scores: readonly ScoredNote[],
  korean: (filename: string) => boolean,
  floor: number,
  margin: number,
  queryKorean: boolean,
): string[] {
  const hangul: ScoredNote[] = [];
  const other: ScoredNote[] = [];
  for (const hit of scores) (korean(hit.filename) ? hangul : other).push(hit);
  // A handful of notes cannot establish a meaningful background distribution.
  if (hangul.length < 8 || other.length < 8) return ranked;
  const words = new Set(lexical);
  const supported = new Set<string>();
  const high = new Set<string>();
  function leading(pool: ScoredNote[]) {
    const median = pool[Math.floor(pool.length / 2)]?.score ?? 1;
    const threshold = Math.max(median + margin, floor - 2 * margin);
    for (const hit of pool) {
      if (hit.score < Math.min(floor, median + margin)) break;
      if (hit.score >= floor) high.add(hit.filename);
      if (hit.score - median >= margin && words.has(hit.filename)) supported.add(hit.filename);
    }
    return pool.slice(0, 2).filter(hit => hit.score >= threshold)
      .map(hit => ({ key: hit.filename, gap: hit.score - median }));
  }
  const ko = leading(hangul);
  const rest = leading(other);
  const [local, translated] = queryKorean ? [ko, rest] : [rest, ko];
  // When both scripts have distinctive matches, take one of each. Only
  // corroborated runners-up can spend the two remaining slots.
  if (lexical.length && local[0] && translated[0]) {
    const selected = new Set([local[0].key, translated[0].key]);
    const next = [...local.slice(1), ...translated.slice(1)].sort((a, b) => b.gap - a.gap);
    for (const { key } of next) if (high.has(key) || words.has(key)) selected.add(key);
    for (const key of lexical) {
      if (selected.size === 4) break;
      if (supported.has(key)) selected.add(key);
    }
    return [...selected];
  }
  const leaders = new Set([...ko, ...rest].map(hit => hit.key));
  // Keep the strongest literal hit, corroborated hits and top semantic
  // matches. Fill the remaining slots with distinctive candidates.
  const keep = new Set(leaders);
  if (lexical[0]) keep.add(lexical[0]);
  for (const [index, hit] of scores.entries()) {
    if (hit.score < floor - margin / 2) break;
    // A fourth semantic hit needs a stronger absolute score than the first three.
    const strong = index < 4 && hit.score >= (index < 3 ? floor : floor + margin / 2);
    if (words.has(hit.filename) || strong) keep.add(hit.filename);
  }
  const matches = [...new Set([...ranked.filter((key) => keep.has(key)), ...leaders])];
  // Don't turn a short result into a full page of speculative suggestions.
  // Allow one literal and up to two translations even on a sparse query.
  const sparseLimit = lexical.length ? 3 : 2;
  return matches.slice(0, Math.min(SELECTION_SIZE, Math.max(sparseLimit, ranked.length)))
    .filter((key, index) => index < 2 || leaders.has(key) || high.has(key));
}
