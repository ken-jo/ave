type ScoredNote = { filename: string; score: number };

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
): string[] {
  const hangul: ScoredNote[] = [];
  const other: ScoredNote[] = [];
  for (const hit of scores) (korean(hit.filename) ? hangul : other).push(hit);
  // A handful of notes cannot establish a meaningful background distribution.
  if (hangul.length < 8 || other.length < 8) return ranked;
  const leaders = new Set<string>();
  for (const pool of [hangul, other]) {
    const median = pool[Math.floor(pool.length / 2)]?.score ?? 1;
    const threshold = Math.max(median + margin, floor - 2 * margin);
    for (const hit of pool.slice(0, 2)) {
      if (hit.score >= threshold) leaders.add(hit.filename);
    }
  }
  // Keep the strongest literal hit, corroborated hits and top semantic
  // matches. Fill the remaining slots with distinctive candidates.
  const keep = new Set(leaders);
  if (lexical[0]) keep.add(lexical[0]);
  const words = new Set(lexical);
  for (const [index, hit] of scores.entries()) {
    if (hit.score < floor - margin / 2) break;
    if (words.has(hit.filename) || (index < 3 && hit.score >= floor)) keep.add(hit.filename);
  }
  return [...new Set([...ranked.filter((key) => keep.has(key)), ...leaders])];
}
