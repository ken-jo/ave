import type { SettingsService } from '../../data/settings-store.js';
import type { MemoryEmbeddingPurpose, MemoryEmbeddingsOption } from '../../memory/retrieval/embedding-provider.js';

/** The memory map's local model as memory retrieval reaches it: embed through the runtime, and release its warm child. */
export interface MemoryRetrievalEmbedder {
  embed(texts: string[], signal: AbortSignal, purpose: MemoryEmbeddingPurpose): Promise<number[][]>;
  release(): void;
}

/**
 * Memory retrieval's optional embeddings over the memory map's local model. `embed` goes through the memory-map runtime,
 * which checks the inference route, verifies the model and runs it in the inference child, so main never loads the model.
 * Any refusal or failure there rejects, and the index keeps ranking by BM25 for that turn and logs why.
 */
export function localMemoryEmbeddings(settings: Pick<SettingsService, 'get'>, embedder: MemoryRetrievalEmbedder): MemoryEmbeddingsOption {
  return {
    release: () => embedder.release(),
    isEnabled: () => settings.get('features')?.memoryRetrievalEmbeddings === true,
    load: async () => {
      const { localModelProvider } = await import('./memory-retrieval-provider.js');
      return localModelProvider((texts, signal, purpose) => embedder.embed(texts, signal ?? new AbortController().signal, purpose ?? 'backfill'));
    },
  };
}
