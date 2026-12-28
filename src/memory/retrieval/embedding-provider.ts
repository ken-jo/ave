/**
 * Optional note embeddings for memory retrieval.
 *
 * Embeddings are off unless the caller passes `{ isEnabled, load }` and `isEnabled()` is true. `load` is only called the first
 * time a vector is needed with embeddings on, so a disabled setting never loads a model. The provider is an interface: the
 * retriever stores its vectors as float32 BLOBs keyed by `id` and `dimensions`, and drops them when either changes.
 */

/** A turn's query, which a turn waits for, or the background note backfill, which nothing waits for. */
export type MemoryEmbeddingPurpose = "query" | "backfill";

export interface MemoryEmbeddingProvider {
  /** Stable id of the model and preprocessing; stored with the vectors. */
  readonly id: string;
  readonly dimensions: number;
  /**
   * The floor for the global cosine ranking before any script-relative adjustment. Cosine scales differ per model (e5 puts almost
   * every pair above 0.7), so the floor belongs to the model and is calibrated for it.
   */
  readonly minSimilarity: number;
  /** Optional model-calibrated distance below the best visible match for automatic injection. */
  readonly maxSimilarityGap?: number;
  /** Opt into script-relative retrieval with a margin calibrated for this model. */
  readonly languageMargin?: number;
  /**
   * One unit-length or raw vector per text, in order. Cosine similarity is computed by the caller. `purpose` lets a provider
   * that serializes requests serve a turn's query before queued background work.
   */
  embed(texts: readonly string[], signal?: AbortSignal, purpose?: MemoryEmbeddingPurpose): Promise<Float32Array[]>;
}

export interface MemoryEmbeddingsOption {
  /** Read on every use, so switching the setting off stops embedding without a restart. */
  readonly isEnabled: () => boolean;
  readonly load: () => Promise<MemoryEmbeddingProvider>;
  /** Release what the provider keeps between requests (a warm inference child), when it keeps anything. */
  readonly release?: () => void;
}

export function encodeVector(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

/** Borrow the row's bytes for immediate scoring only. An unaligned slice needs one aligned copy. */
export function decodeVector(blob: Buffer, dimensions: number): Float32Array {
  if (blob.byteLength !== dimensions * 4) throw new Error(`memory vector has ${blob.byteLength} bytes, expected ${dimensions * 4}`);
  if (blob.byteOffset % Float32Array.BYTES_PER_ELEMENT !== 0) return new Float32Array(new Uint8Array(blob).buffer);
  return new Float32Array(blob.buffer, blob.byteOffset, dimensions);
}

export function cosineSimilarity(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) throw new Error("memory vectors differ in dimensions");
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  return leftNorm === 0 || rightNorm === 0 ? 0 : dot / Math.sqrt(leftNorm * rightNorm);
}

/**
 * Reciprocal rank fusion: each ranking adds `weight / (k + rank)` for every key it lists. Keys absent from a ranking get
 * nothing from it. Ties keep the order of first appearance across the rankings, so the result is deterministic.
 */
export function reciprocalRankFusion(rankings: ReadonlyArray<{ keys: readonly string[]; weight?: number }>, k = 60): string[] {
  const scores = new Map<string, number>();
  for (const { keys, weight = 1 } of rankings) {
    keys.forEach((key, index) => {
      scores.set(key, (scores.get(key) ?? 0) + weight / (k + index + 1));
    });
  }
  return [...scores.entries()].sort((left, right) => right[1] - left[1]).map(([key]) => key);
}
