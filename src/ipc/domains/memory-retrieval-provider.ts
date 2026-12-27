import type { MemoryEmbeddingProvider, MemoryEmbeddingPurpose } from '../../memory/retrieval/embedding-provider.js';
import { LOCAL_MODEL_ID, LOCAL_MODEL_REVISION, PREPROCESSING_REVISION } from '../../main/memory-map/model-manifest.js';

// Loaded on the first embedding request, like the memory-map runtime, so the main entry reaches no memory-map module.

/** Dimensions of the memory map's local model, multilingual-e5-small. */
const LOCAL_MODEL_DIMENSIONS = 384;

/**
 * Cosine floor for the local model. e5 puts almost every pair of texts between 0.75 and 0.90, so a floor above 0 admits
 * everything. Calibrated with the real model on the E1 recall fixture (`bench-memory-recall.ts --model= --floors=`):
 * the lowest floor in a 0.80–0.88 sweep at which cosine makes no off-topic control query inject anything that embeddings
 * off did not, and the irrelevant-injected share stays within 0.02 of embeddings off. 0.81 failed the first test (off-topic
 * non-empty 0.50 → 0.69). At 0.82 target notes sit at the 10th percentile of their cosine (0.815) and the best irrelevant
 * note at the 25th (0.824). Tuned and reported on the same 96 queries and 16 controls.
 */
const LOCAL_MODEL_MIN_SIMILARITY = 0.82;

/** The local model as a retrieval provider over any way of running it; the app runs it in the inference child. */
export function localModelProvider(embedTexts: (texts: string[], signal?: AbortSignal, purpose?: MemoryEmbeddingPurpose) => Promise<number[][]>): MemoryEmbeddingProvider {
  return {
    id: `${LOCAL_MODEL_ID}@${LOCAL_MODEL_REVISION}/${PREPROCESSING_REVISION}`,
    dimensions: LOCAL_MODEL_DIMENSIONS,
    minSimilarity: LOCAL_MODEL_MIN_SIMILARITY,
    // A high-confidence hit should not pull in the entire tail above the absolute
    // floor. A narrower 0.03 window lost a cross-language target in testing.
    maxSimilarityGap: 0.05,
    languageMargin: 0.04,
    embed: async (texts, signal, purpose) => (await embedTexts([...texts], signal, purpose)).map(vector => Float32Array.from(vector)),
  };
}
