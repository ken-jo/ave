// Finds a tool or skill by its name or by a person's words. Lexical, so that it needs no model and no index.

/** What is searched: `searchWords` are other words people use for it, separated by spaces and never shown. */
export interface CatalogEntry {
  name: string;
  /** The name a person says, without the server or extension in front of it. */
  plainName?: string;
  description: string;
  searchWords?: string;
}

export const MIN_CATALOG_MATCH_TOKEN_LENGTH = 2;

/** They stand in any sentence, and begin or sit in many tool names ("me" in "memory_delete"). */
const FUNCTION_WORDS = new Set("a an and are as at be by do for from i in is it me my of on or our that the these this to up us we what with you your".split(" "));

// These describe a lookup or how precise it should be, not the capability sought.
// Resolve names before ignoring them so an installed tool or skill can still be called "tool".
const LOOKUP_WORDS = new Set("tool tools utility utilities function functions exact exactly 도구 도구를 도구로 정확한 정확히".split(" "));

export function tokenizeQuery(query: string): string[] {
  const normalized = query.toLowerCase().trim();
  if (normalized.length === 0) return [];
  return [...new Set([
    normalized,
    ...normalized.split(/[\s,.;:()[\]{}"'`/\\|]+/),
    ...normalized.split(/[\s,.;:()[\]{}"'`/\\|_-]+/),
  ].map((token) => token.trim()).filter((token) => token.length >= MIN_CATALOG_MATCH_TOKEN_LENGTH && !FUNCTION_WORDS.has(token)))];
}

const searchWordsOf = (entry: CatalogEntry): string[] => (entry.searchWords ?? "").toLowerCase().split(" ").filter(Boolean);

/** Korean puts particles and endings behind a word, English its plural or tense: either may be the longer form. */
function isWordForm(token: string, word: string): boolean {
  if (token === word) return true;
  const [short, long] = token.length < word.length ? [token, word] : [word, token];
  // A short English word begins many others: "for" is not "forget".
  return long.startsWith(short) && (/[가-힣]/.test(short) || (short.length >= 4 && long.length - short.length <= 3));
}

// Damp common tokens with catalog-normalized IDF in [0.2, 1] while retaining a positive match floor.
function computeIdfWeights(catalog: readonly CatalogEntry[], queryTokens: readonly string[]): Map<string, number> {
  const weights = new Map<string, number>();
  const total = catalog.length;
  if (total === 0) return weights;
  const texts = catalog.map((entry) => ({ text: `${entry.name} ${entry.description}`.toLowerCase(), words: searchWordsOf(entry) }));
  const denom = Math.log(1 + total) || 1;
  for (const token of queryTokens) {
    const frequency = texts.filter(({ text, words }) => text.includes(token) || words.some((word) => isWordForm(token, word))).length;
    const idf = frequency > 0 ? Math.log(1 + total / frequency) : Math.log(1 + total);
    weights.set(token, Math.min(1, Math.max(0.2, idf / denom)));
  }
  return weights;
}

function scoreCatalogEntry(query: string, tokens: readonly string[], entry: CatalogEntry, idfWeights?: ReadonlyMap<string, number>): number {
  const name = entry.name.toLowerCase();
  const description = entry.description.toLowerCase();
  const words = searchWordsOf(entry);
  const nameTokens = name.split(/[_\-\s.:]+/).filter((token) => token.length > 0);
  // Exact name matches stay unweighted but must meet the minimum query length.
  let score = name === query && query.length >= MIN_CATALOG_MATCH_TOKEN_LENGTH ? 1_000 : 0;
  for (const token of tokens) {
    // Reject short tokens here even if a caller bypasses tokenizer filtering.
    if (token.length < MIN_CATALOG_MATCH_TOKEN_LENGTH) continue;
    let tokenScore = 0;
    if (name === token) tokenScore = 700;
    else if (name.startsWith(token)) tokenScore = 350;
    else if (nameTokens.includes(token)) tokenScore = 300;
    else if (name.includes(token)) tokenScore = 120;
    if (description.includes(token)) tokenScore += 30;
    if (words.some((word) => isWordForm(token, word))) tokenScore += 100;
    // Missing weights default to one; common catalog tokens contribute less.
    score += tokenScore * (idfWeights?.get(token) ?? 1);
  }
  return score;
}

/** @internal Tests may exercise scorer guards independently of tokenizer filtering. */
export { scoreCatalogEntry as _scoreCatalogEntryForTest, computeIdfWeights as _computeIdfWeightsForTest };

const asWords = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** How much of the words is this entry's name, however it is separated; 0 when they do not name it. Korean may put a particle behind it. */
function namedLength(query: string, { name, plainName }: Pick<CatalogEntry, "name" | "plainName">): number {
  const said = asWords(query);
  return Math.max(...[name, plainName ?? ""].map(asWords).map((words) =>
    words.length >= MIN_CATALOG_MATCH_TOKEN_LENGTH && new RegExp(`(?:^| )${words}(?= |$|[가-힣])`, "u").test(said) ? words.length : 0));
}

/** The best matches, best first: what the words name, longest name first, before what is only near. An exact name is the only match. */
export function matchCatalog<T extends CatalogEntry>(query: string, catalog: readonly T[], max = 3): T[] {
  const normalized = query.toLowerCase().trim();
  // Models also quote the name or write "select:" before it.
  const asName = normalized.replace(/^select:|["'`]/g, "").trim();
  const plain = catalog.filter((entry) => entry.plainName?.toLowerCase() === asName);
  const exact = catalog.find((entry) => entry.name.toLowerCase() === asName) ?? (plain.length === 1 ? plain[0] : undefined);
  if (exact) return [exact];
  const tokens = tokenizeQuery(query).filter((token) => !LOOKUP_WORDS.has(token));
  const weights = computeIdfWeights(catalog, tokens);
  return catalog
    .map((entry) => ({ entry, score: scoreCatalogEntry(normalized, tokens, entry, weights), named: namedLength(query, entry) }))
    .filter((candidate) => candidate.score > 0 || candidate.named > 0)
    .sort((a, b) => b.named - a.named || b.score - a.score || a.entry.name.localeCompare(b.entry.name))
    .slice(0, max)
    .map((candidate) => candidate.entry);
}
