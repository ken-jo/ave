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
    // A fourth semantic hit needs a stronger absolute score than the first three.
    const strong = index < 4 && hit.score >= (index < 3 ? floor : floor + margin / 2);
    if (words.has(hit.filename) || strong) keep.add(hit.filename);
  }
  const matches = [...new Set([...ranked.filter((key) => keep.has(key)), ...leaders])];
  // Don't turn a short result into a full page of speculative suggestions.
  // Allow one literal and up to two translations even on a sparse query.
  const sparseLimit = lexical.length ? 3 : 2;
  if (ranked.length < SELECTION_SIZE) return matches.slice(0, Math.max(sparseLimit, ranked.length));
  if (matches.length <= SELECTION_SIZE) return matches;

  // A strong translation can trail a full page of literal matches. Reserve
  // space only for qualifying leaders in the other script, keeping the
  // original order within the selected entries and within the overflow.
  const translations = new Set([...leaders].filter((key) => korean(key) !== queryKorean));
  if (!translations.size) return matches;
  const selected: string[] = [];
  const overflow: string[] = [];
  let remaining = SELECTION_SIZE - translations.size;
  for (const key of matches) {
    if (translations.has(key)) selected.push(key);
    else if (remaining > 0) {
      selected.push(key);
      remaining--;
    } else overflow.push(key);
  }
  return selected.concat(overflow);
}
