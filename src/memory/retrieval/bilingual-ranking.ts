import { hasMemoryContext } from "./memory-intent.js";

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
  query: string,
  refine?: (selection: string[], translations: string[]) => string[],
): string[] {
  const hangul: ScoredNote[] = [];
  const other: ScoredNote[] = [];
  for (const hit of scores) (korean(hit.filename) ? hangul : other).push(hit);
  // A handful of notes cannot establish a meaningful background distribution.
  if (hangul.length < 8 || other.length < 8) return ranked;
  const best = scores[0];
  if (!best) return ranked;
  const words = new Set(lexical);
  const strong = floor + margin / 2;
  const weak = floor - margin / 2;
  const supported = new Set<string>();
  function leading(pool: ScoredNote[]) {
    const median = pool[Math.floor(pool.length / 2)]?.score ?? 1;
    const threshold = Math.max(median + margin, floor - 2 * margin);
    return pool.slice(0, 2).filter(hit => hit.score >= threshold)
      .map(hit => ({ key: hit.filename, gap: hit.score - median, score: hit.score }));
  }
  const queryKorean = /[가-힣]/u.test(query);
  const [source, target] = queryKorean ? [hangul, other] : [other, hangul];
  const local = leading(source);
  const translated = leading(target);
  // A uniform local neighborhood alone can be misleadingly high. Without
  // a literal match or personal context, require a clear translation instead.
  if (!lexical.length && !local.length && source[0] === best
    && (!translated[0] || translated[0].score < strong)) {
    // Personal phrasing alone cannot resolve a crowd of interchangeable
    // guesses. Keep a sparse pair, a strong hit or a distinct translation.
    if (!hasMemoryContext(query) || (!translated.length && best.score < strong && source[2].score >= floor)) return [];
  }
  // When literal and semantic ranking agree on a clear winner, discard
  // weaker alternatives in its script. A translation can still be the
  // answer even when a same-language distractor leads both rankings.
  const winner = best.filename === lexical[0] && best.score >= strong
    && best.score - scores[1].score >= margin / 2 ? best.filename : undefined;
  function finalize(keys: string[]): string[] {
    if (winner && keys.includes(winner)) {
      const script = korean(winner);
      return keys.filter(key => key === winner || korean(key) !== script);
    }
    if (!refine || !keys.length || best.score >= floor + margin) return keys;
    const threshold = Math.max(target[0].score - margin / 2, target[Math.floor(target.length / 2)].score + margin / 2, floor - margin);
    return refine(keys, target.slice(0, 3).filter(hit => hit.score >= threshold).map(hit => hit.filename));
  }
  // A weak semantic tie needs either a distinctive script leader or a literal consensus.
  if (best.score < floor && lexical[0] !== best.filename && !local.length && !translated.length) return [];

  // A translation can sit below the global cutoff despite independent literal evidence.
  const page = ranked.slice(0, SELECTION_SIZE);
  for (const hit of target.slice(0, 2)) {
    if (hit.score >= weak && words.has(hit.filename) && page.includes(hit.filename)) supported.add(hit.filename);
  }
  if (lexical.length && local[0] && translated[0]) {
    // A strong winner in each script leaves room for two corroborated
    // runners-up. If the semantic near-tie is already represented, use
    // literal order to fill the remaining slot.
    const selected = new Set([local[0].key, translated[0].key]);
    const next = [...local.slice(1), ...translated.slice(1)].sort((a, b) => b.gap - a.gap);
    for (const { key, score } of next) if (score >= floor || words.has(key)) selected.add(key);
    if (words.has(best.filename) && best.score < floor + margin) {
      // When the winner is already strong, only its closest runner-up
      // can justify spending another slot on the same subject.
      for (const { filename, score } of scores.slice(0, best.score < strong ? 4 : 2)) {
        if (score >= floor && best.score - score <= margin / 2 && words.has(filename)) {
          supported.add(filename);
        }
      }
    }
    for (const key of selected.size > 2 ? lexical : supported) {
      if (selected.size === 4) break;
      if (supported.has(key)) selected.add(key);
    }
    return finalize([...selected]);
  }

  const leaders = new Set([...local, ...translated].map(hit => hit.key));
  if (!leaders.size && lexical[0]) supported.add(lexical[0]);
  // On sparse queries, protect the literal matches that survive near the top
  // of the fused list. Require stronger evidence deeper in the ranking.
  const sparse = lexical.length <= 2 ? ranked.slice(0, 3).filter(key => words.has(key)) : [];
  for (const [index, { filename, score }] of scores.entries()) {
    if (score < weak) break;
    const close = best.score - score <= margin;
    if (close && sparse.includes(filename)) supported.add(filename);
    if (index >= SELECTION_SIZE) continue;
    if (score >= strong && (index < 4 || words.has(filename))) supported.add(filename);
    if (close && index < 3 && (score >= floor || words.has(filename))) supported.add(filename);
    if (index < 4 && words.has(filename) && score >= floor && best.score - score <= margin / 2) supported.add(filename);
  }
  // Preserve fused order, then admit distinctive translations without expanding sparse results.
  const matches = [...new Set([...ranked.filter(key => supported.has(key) || leaders.has(key)), ...leaders])];
  const sparseLimit = lexical.length ? 3 : 2;
  return finalize(matches.slice(0, Math.min(SELECTION_SIZE, Math.max(sparseLimit, ranked.length))));
}
