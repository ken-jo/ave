import type { SettingsService } from '../../data/settings-store.js';
import type { MemoryEmbeddingsOption } from '../../memory/retrieval/embedding-provider.js';

export type EmbedForRetrieval = (texts: string[], signal: AbortSignal) => Promise<number[][]>;

/**
 * Memory retrieval's optional embeddings over the memory map's local model. `embed` goes through the memory-map runtime,
 * which checks the inference route, verifies the model and runs it in the inference child, so main never loads the model.
 * Any refusal or failure there rejects, and the index keeps ranking by BM25 for that turn and logs why.
 */
export function localMemoryEmbeddings(settings: Pick<SettingsService, 'get'>, embedForRetrieval: EmbedForRetrieval): MemoryEmbeddingsOption {
  return {
    isEnabled: () => settings.get('features')?.memoryRetrievalEmbeddings === true,
    load: async () => {
      const { localModelProvider } = await import('./memory-retrieval-provider.js');
      return localModelProvider((texts, signal) => embedForRetrieval(texts, signal ?? new AbortController().signal));
    },
  };
}
