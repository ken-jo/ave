/**
 * Text normalization for memory retrieval: one interface, a registry, and the default multilingual implementation.
 *
 * Notes and queries go through the same normalizer, so the lexical index only ever compares normalized terms. The index
 * records the normalizer id and version it was built with and rebuilds when either changes, so an adapter (a
 * morphological analyser, for example) can be registered and selected without migrating stored text.
 */

export interface TextNormalizer {
  /** Stable id stored with the index; a different id means a different term space. */
  readonly id: string;
  /** Bump when the produced terms change for the same input; the index rebuilds on a mismatch. */
  readonly version: number;
  /**
   * Index terms for `text`, in reading order, duplicates kept (term frequency matters to BM25). A word may produce
   * more than one term (its surface form and its folded stem) so a stem match does not lose an exact match.
   */
  terms(text: string): string[];
}

const registry = new Map<string, () => TextNormalizer>();

export function registerTextNormalizer(id: string, create: () => TextNormalizer): void {
  if (registry.has(id)) throw new Error(`text normalizer already registered: ${id}`);
  registry.set(id, create);
}

export function createTextNormalizer(id: string): TextNormalizer {
  const create = registry.get(id);
  if (!create) throw new Error(`unknown text normalizer: ${id}`);
  const normalizer = create();
  if (normalizer.id !== id) throw new Error(`text normalizer ${id} reported id ${normalizer.id}`);
  return normalizer;
}

// Korean particles (josa) and copula/ending forms that attach to a noun, longest first so a compound ending wins over
// its tail. Stripping is light on purpose: it only removes a listed suffix and keeps a stem of at least two syllables, so
// short words such as 회의 or 결과 are never cut. Verb stems that change shape (돌려/돌린다) need a morphological adapter.
const KOREAN_SUFFIXES = [
  "했습니다", "합니다만", "하려면", "하려고", "했는데", "하는데", "해야", "해서", "하면", "하고", "하는", "하지", "했다",
  "했어", "해요", "한다", "합니다", "됩니다", "되는", "되면", "됐다", "된다",
  "에서는", "으로는", "에게는", "까지는", "부터는", "이라고", "이라는", "이란",
  "에서", "에게", "한테", "께서", "으로", "까지", "부터", "마다", "처럼", "보다", "이나", "이랑", "라고", "라는", "에는",
  "로는", "와는", "과는", "이야", "이다", "이에요", "예요", "인가", "인지", "입니다",
  "은", "는", "이", "가", "을", "를", "의", "에", "로", "와", "과", "도", "만", "랑", "야", "해", "할", "한", "된",
].sort((left, right) => right.length - left.length);

const HANGUL = /^[\p{Script=Hangul}]+$/u;
const LATIN_WORD = /^[a-z]+$/;
const HAN_OR_KANA = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function stripKoreanSuffix(word: string): string | undefined {
  const length = [...word].length;
  for (const suffix of KOREAN_SUFFIXES) {
    if (word.endsWith(suffix) && length - [...suffix].length >= 2) return word.slice(0, -suffix.length);
  }
  return undefined;
}

/** Surface form plus up to two successive particle/ending strips (휴가가 → 휴가, 언제부터야 → 언제부터 → 언제). */
function koreanForms(word: string): string[] {
  const forms = [word];
  let current = word;
  for (let pass = 0; pass < 2; pass += 1) {
    const stripped = stripKoreanSuffix(current);
    if (stripped === undefined) break;
    forms.push(stripped);
    current = stripped;
  }
  return forms;
}

const VOWELS = new Set(["a", "e", "i", "o", "u"]);

/**
 * Light English inflection folding: plural and third-person -s, -ed, -ing, a doubled final consonant, and a silent final
 * e, applied the same way to notes and queries so `meetings`, `meeting` and `meet` share a stem. It is not a full
 * stemmer: derivations (`approval`/`approve`) are left apart.
 */
function englishStem(word: string): string {
  let stem = word;
  if (stem.length > 4 && stem.endsWith("ies")) stem = `${stem.slice(0, -3)}y`;
  else if (stem.endsWith("sses")) stem = stem.slice(0, -2);
  else if (stem.length > 3 && stem.endsWith("s") && !/(ss|us|is)$/.test(stem)) stem = stem.slice(0, -1);

  let cut = false;
  if (stem.length > 4 && stem.endsWith("ied")) stem = `${stem.slice(0, -3)}y`;
  else if (stem.endsWith("ing") && stem.length - 3 >= 3) { stem = stem.slice(0, -3); cut = true; }
  else if (stem.endsWith("ed") && stem.length - 2 >= 3) { stem = stem.slice(0, -2); cut = true; }
  if (cut) {
    const last = stem.at(-1) ?? "";
    if (last === stem.at(-2) && !VOWELS.has(last) && !"lsz".includes(last)) stem = stem.slice(0, -1);
  }
  if (stem.length >= 4 && stem.endsWith("e") && stem.at(-2) !== "e") stem = stem.slice(0, -1);
  return stem;
}

/** Unicode NFKC, then case folding beyond lower-casing for the letters whose fold differs (ß, final sigma). */
function foldText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");
}

const WORD_PARTS = /[\p{L}\p{N}\p{M}_]+/gu;

/**
 * The default normalizer: `Intl.Segmenter` word segmentation (dictionary-based for Chinese and Japanese), NFKC plus case
 * folding, light Korean particle and ending stripping, and light English inflection folding. Word segments are split
 * again on non-word characters so runtimes whose ICU keeps `a:b` together still produce the same terms.
 */
class IntlLightNormalizer implements TextNormalizer {
  readonly id = "intl-light";
  readonly version = 1;
  private readonly segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

  terms(text: string): string[] {
    const terms: string[] = [];
    for (const segment of this.segmenter.segment(foldText(text))) {
      if (!segment.isWordLike) continue;
      for (const word of segment.segment.match(WORD_PARTS) ?? []) this.pushWordTerms(word, terms);
    }
    return terms;
  }

  private pushWordTerms(word: string, terms: string[]): void {
    if (HAN_OR_KANA.test(word)) {
      terms.push(word);
      return;
    }
    if ([...word].length < 2) return;
    if (HANGUL.test(word)) {
      terms.push(...koreanForms(word));
      return;
    }
    terms.push(word);
    if (LATIN_WORD.test(word)) {
      const stem = englishStem(word);
      if (stem !== word) terms.push(stem);
    }
  }
}

export const DEFAULT_TEXT_NORMALIZER_ID = "intl-light";
registerTextNormalizer(DEFAULT_TEXT_NORMALIZER_ID, () => new IntlLightNormalizer());
